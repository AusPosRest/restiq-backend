// pos/CAP-7 bill & settle (AD-14). Finalises an Order (built by pos/CAP-2's
// orders.service.ts and pos/CAP-3's order-lines.service.ts, both reused
// as-is - loadOrder/assertOwner are imported, not reimplemented) into an
// immutable Bill. See prisma/schema.prisma's Bill/Tender/BillNumberCounter
// comment block for the insert-only-past-finalisation and reserve-then-
// commit numbering invariants this service must uphold.
//
// The actual bill-creation/finalisation mechanics live in ./bill-core.ts
// (framework-free, no PosPrincipal) - qr-self-order/CAP-5 (issue #80)
// reuses that exact code from guest/bills for guest checkout, through
// bill-core's own scoped barrel (./index.ts). This file stays the
// staff-facing shell: owner-only creation, discount/manager-auth gating on
// finalise, refunds.
//
// Split types (SPEC CAP-7: seat/item/N-way/amount/percent): this story
// implements the backend as "finalise against an arbitrary list of tenders".
// N-way and amount/percent splits are structurally just multiple Tender rows
// whose amounts sum to the bill total - however a client computed each
// tender's amount, this endpoint doesn't need to know. Per-seat/per-item
// splits are a web-side UI concern (SPEC's own words) of grouping lines
// before computing those tender amounts; OrderLine has no seat column yet
// (pos/CAP-4 group ordering, a different story) for the backend to enforce
// against, so this module doesn't validate a split's shape - only that
// whatever tenders arrive sum to the total.
//
// Tax (issue #103): a real, country-aware engine - see ./tax.ts's
// computeTax() and bill-core.ts's loadTenantTaxProfile(). Replaces the old
// flat TAX_RATE_PLACEHOLDER_PERCENT this comment used to point to.
//
// Discount-above-threshold: routes through platform/manager-auth
// (ManagerAuthService), per stories.yaml's explicit instruction, rather than
// accepting a bare reason string. SPEC.md's Assumptions section has no
// concrete default threshold value (still an open question there); this
// story picks 20% of the bill's subtotal, the example the spec's own memlog
// floated ("any discount over 20%") - see DISCOUNT_THRESHOLD_FRACTION.
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import Stripe from 'stripe'
import { accountFor, ManagerApproval, ManagerAuthService, modeOf, PosPrincipal, RegionRegistryService, roleHasPermission, StripeService, uuidv7 } from '../../platform'
import type { Replay } from '../sync/replay'
import { setTenantContext } from '../tenant-context'
import { linkedPeripheral, queueFor } from '../device-routing'
import { localDateKey } from '../clock/clock.util'
import { assertOwner, loadOrder } from '../orders/orders.service'
import { buildInvoiceView, commitFinalize, createOrGetBillRecord, createTenderRecord, currencyForCountry, loadBill, loadTenantTaxProfile, lockBill, readStoredTaxBreakdown, refreshOpenBillTotals, stripeLivemode, toBillView } from './bill-core'
import { computeTax } from './tax'
import { BillView, CreditNoteLineView, CreditNoteView, FinalizeBillDto, InvoiceView, PaymentHistoryEntry, PaymentHistoryView, PaymentMethodTotal, PrintJobView, RefundBillDto, RefundDueDto, RefundDueEntry, RefundDueView } from './bills.dtos'
import { LATE_CAPTURE_REFUND_DUE, LATE_CAPTURE_REFUNDED } from '../payments'
import type { PaymentIntentView } from '../payments/intents.dtos'
import { PaymentIntentsService } from '../payments/intents.service'
import type { Prisma } from '../../generated/prisma/client'

// SPEC.md's Assumptions section defers the actual discount-above-threshold
// value to "a sane default...pending a real settings field" - this story's
// memlog names "any discount over 20%" as that default. TODO(tenant
// settings story): make this a real per-tenant configurable value.
const DISCOUNT_THRESHOLD_PERCENT = 20n

// #316: how long a refund-due card capture stays on the till's Payments screen.
const REFUNDS_DUE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

// The bill details a Payments-screen row shows - shared by tenders and refund-due captures (#316).
const PAYMENT_BILL_SELECT = {
  id: true,
  billNumber: true,
  orderId: true,
  finalizedByStaff: { select: { id: true, name: true } },
  order: { select: { tokenNumber: true, table: { select: { label: true } } } },
} satisfies Prisma.BillSelect

function paymentBillRef(bill: Prisma.BillGetPayload<{ select: typeof PAYMENT_BILL_SELECT }>) {
  return { billId: bill.id, billNumber: bill.billNumber, orderId: bill.orderId, tableLabel: bill.order.table?.label ?? null, tokenNumber: bill.order.tokenNumber }
}

const CREDIT_NOTE_INCLUDE = { lines: { orderBy: { id: 'asc' as const } } } satisfies Prisma.CreditNoteInclude
type CreditNoteWithLines = Prisma.CreditNoteGetPayload<{ include: typeof CREDIT_NOTE_INCLUDE }>

function toCreditNoteLineView(l: CreditNoteWithLines['lines'][number]): CreditNoteLineView {
  return { id: l.id, orderLineId: l.orderLineId, quantity: l.quantity, unitPriceMinor: Number(l.unitPriceMinor), amountMinor: Number(l.amountMinor) }
}

// pricesIncludeTax comes from the original Bill, not CreditNote itself (no
// such column there) - same issue #103 reasoning as bill-core.ts's
// computeTotalMinor: for an AU/inclusive bill, the refunded subtotal already
// contains its own tax, so the payable total is the subtotal alone, not
// subtotal + tax again.
function toCreditNoteView(note: CreditNoteWithLines, pricesIncludeTax: boolean): CreditNoteView {
  return {
    id: note.id,
    tenantId: note.tenantId,
    originalBillId: note.originalBillId,
    reason: note.reason,
    approvedByStaffId: note.approvedByStaffId,
    createdByStaffId: note.createdByStaffId,
    subtotalMinor: Number(note.subtotalMinor),
    taxMinor: Number(note.taxMinor),
    totalMinor: pricesIncludeTax ? Number(note.subtotalMinor) : Number(note.subtotalMinor + note.taxMinor),
    method: note.method,
    createdAt: note.createdAt.toISOString(),
    lines: note.lines.map(toCreditNoteLineView),
  }
}

@Injectable()
export class BillsService {
  constructor(
    private readonly registry: RegionRegistryService,
    private readonly managerAuth: ManagerAuthService,
    private readonly stripe: StripeService,
    private readonly intents: PaymentIntentsService,
  ) {}

  private plane() {
    return this.registry.planeFor(this.registry.homeRegion())
  }

  /**
   * Creates an open Bill snapshotting the order's current lines into
   * subtotal/tax. Owner-only (CAP-2's rule, reused). The order must not
   * already be closed with no Bill yet: "sent" is the usual dine-in path
   * (fired to the kitchen already), but "open" is accepted too so a future
   * QSR/counter flow (pos/CAP-6, which the architecture map composes
   * directly over this module) can bill an order that never needed a
   * kitchen-fire step.
   *
   * Issue #98: idempotent per orderId - a fresh tab that lost its cached
   * bill id (the web settle screen's only prior way to find it) can just
   * POST again and get the same Bill back with 200, instead of a bare 409
   * with no id to recover from. `created` tells the controller which status
   * code to answer with; the BillView body is identical either way.
   */
  async createBill(staff: PosPrincipal, orderId: string, replay?: Replay): Promise<{ view: BillView; created: boolean }> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const order = await loadOrder(tx, staff.tenantId, orderId)
      // restiq-backend#210 (SE-23): waiter takes, cashier settles. Anyone who
      // may settle bills can open the bill for someone else's order (finalize
      // is not owner-gated either); everyone else still needs to own it.
      if (!roleHasPermission(staff.role, 'settle_bills')) await assertOwner(tx, order, staff)

      const { bill, created } = await createOrGetBillRecord(tx, {
        tenantId: staff.tenantId,
        outletId: order.outletId,
        orderId,
        createdByStaffId: staff.id,
        orderClosed: order.status === 'closed',
        replay,
      })
      return { view: toBillView(bill), created }
    })
  }

  async getBill(staff: PosPrincipal, billId: string): Promise<BillView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, staff.tenantId, billId))
      return toBillView(bill)
    })
  }

  /**
   * GET .../outlets/:outletId/payments (issue #158): every tender taken at
   * this outlet today, newest first, with per-method totals. "Today" is the
   * outlet's local calendar day - the same 48 h lookback + localDateKey rule
   * attendance.service.ts uses, so a payment just before local midnight
   * lands on the right day. Tenders only; refunds (credit notes) are a
   * separate ledger and stay out of this list.
   */
  async listPaymentsToday(staff: PosPrincipal, outletId: string): Promise<PaymentHistoryView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const outlet = await tx.outlet.findUnique({ where: { id: outletId }, select: { tenantId: true, timezone: true } })
      if (!outlet || outlet.tenantId !== staff.tenantId) {
        throw new NotFoundException({ code: 'not_found', message: 'No such outlet' })
      }

      const now = new Date()
      const todayKey = localDateKey(now, outlet.timezone)
      const since = new Date(now.getTime() - 48 * 60 * 60 * 1000)
      const rows = await tx.tender.findMany({
        where: { tenantId: staff.tenantId, createdAt: { gte: since }, bill: { outletId, status: 'finalized' } },
        orderBy: { createdAt: 'desc' },
        include: { bill: { select: PAYMENT_BILL_SELECT }, paymentIntent: { select: { provider: true, livemode: true } } },
      })

      const payments: PaymentHistoryEntry[] = rows
        .filter((row) => localDateKey(row.createdAt, outlet.timezone) === todayKey)
        .map((row) => ({
          id: row.id,
          ...paymentBillRef(row.bill),
          method: row.method,
          amountMinor: Number(row.amountMinor),
          reference: row.reference,
          takenBy: row.bill.finalizedByStaff ? { staffId: row.bill.finalizedByStaff.id, name: row.bill.finalizedByStaff.name } : null,
          livemode: stripeLivemode(row.paymentIntent),
          createdAt: row.createdAt.toISOString(),
        }))

      const totals = new Map<PaymentMethodTotal['method'], PaymentMethodTotal>()
      for (const payment of payments) {
        const total = totals.get(payment.method) ?? { method: payment.method, count: 0, amountMinor: 0 }
        total.count += 1
        total.amountMinor += payment.amountMinor
        totals.set(payment.method, total)
      }
      const byMethod = [...totals.values()].sort((a, b) => b.amountMinor - a.amountMinor)

      // #316: captures owed back to the customer. A rolling window, not the
      // outlet's day, so a capture at closing time still shows next morning.
      // A capture on a cancelled/failed intent has no succeededAt - updatedAt
      // is when it was flagged.
      const refundSince = new Date(now.getTime() - REFUNDS_DUE_WINDOW_MS)
      const intents = await tx.paymentIntent.findMany({
        where: {
          tenantId: staff.tenantId,
          failureReason: LATE_CAPTURE_REFUND_DUE,
          bill: { outletId },
          OR: [{ succeededAt: { gte: refundSince } }, { succeededAt: null, updatedAt: { gte: refundSince } }],
        },
        include: { bill: { select: PAYMENT_BILL_SELECT } },
      })
      const refundsDue: RefundDueEntry[] = intents
        .map((intent) => ({
          id: intent.id,
          ...paymentBillRef(intent.bill),
          method: intent.rail,
          amountMinor: Number(intent.amountMinor),
          livemode: stripeLivemode(intent),
          flaggedAt: (intent.succeededAt ?? intent.updatedAt).toISOString(),
        }))
        .sort((a, b) => b.flaggedAt.localeCompare(a.flaggedAt))

      const { country } = await loadTenantTaxProfile(tx, staff.tenantId)
      return {
        outletId,
        date: todayKey,
        asOf: now.toISOString(),
        currency: currencyForCountry(country),
        totalMinor: payments.reduce((sum, p) => sum + p.amountMinor, 0),
        count: payments.length,
        byMethod,
        payments,
        refundsDue,
      }
    })
  }

  /** GET .../bills/:id/invoice - see bill-core.ts's buildInvoiceView for the 404 rule and the open/finalized pro-forma split (issue #125). */
  async getInvoice(staff: PosPrincipal, billId: string): Promise<InvoiceView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      return buildInvoiceView(tx, staff.tenantId, billId)
    })
  }

  // --- Simulated printer spool (issue #127). The web's /pos/printer screen
  // polls listPendingPrintJobs and acks each rendered job via markPrinted.

  /** POST .../bills/:id/print - snapshots the bill's current InvoiceView into a spooled job for the outlet's printer device. */
  async printBill(staff: PosPrincipal, billId: string, sourceDeviceId?: string): Promise<PrintJobView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const bill = await loadBill(tx, staff.tenantId, billId)
      const payload = await buildInvoiceView(tx, staff.tenantId, billId)
      // Issue #134: a POS with a linked printer prints only there.
      const targetDeviceId = await linkedPeripheral(tx, staff.tenantId, sourceDeviceId, 'printer')
      const job = await tx.printJob.create({
        data: { id: uuidv7(), tenantId: staff.tenantId, outletId: bill.outletId, billId, targetDeviceId, payload: payload as unknown as Prisma.InputJsonValue },
      })
      // restiq-backend#210 (CU-18): the outlet-wide queue is drained only by an active printer not linked to another till.
      const printerAvailable =
        targetDeviceId !== null || (await tx.device.count({ where: { tenantId: staff.tenantId, outletId: bill.outletId, type: 'printer', status: 'active', pairedPosId: null } })) > 0
      return { ...toPrintJobView(job), printerAvailable }
    })
  }

  /** GET .../outlets/:outletId/print-jobs - unprinted jobs, oldest first. Staff only see their own outlet's spool. */
  async listPendingPrintJobs(staff: PosPrincipal, outletId: string, deviceId?: string): Promise<PrintJobView[]> {
    if (outletId !== staff.outletId) throw new ForbiddenException({ code: 'outlet_mismatch', message: 'Not your outlet' })
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const targetDeviceId = await queueFor(tx, staff.tenantId, deviceId, 'printer')
      const jobs = await tx.printJob.findMany({ where: { tenantId: staff.tenantId, outletId, printedAt: null, targetDeviceId }, orderBy: { createdAt: 'asc' } })
      return jobs.map(toPrintJobView)
    })
  }

  /** POST .../print-jobs/:id/printed - idempotent: a second ack returns the job unchanged. */
  async markPrinted(staff: PosPrincipal, jobId: string): Promise<PrintJobView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      await tx.printJob.updateMany({ where: { id: jobId, tenantId: staff.tenantId, printedAt: null }, data: { printedAt: new Date() } })
      const job = await tx.printJob.findFirst({ where: { id: jobId, tenantId: staff.tenantId } })
      if (!job) throw new NotFoundException({ code: 'not_found', message: 'No such print job' })
      return toPrintJobView(job)
    })
  }

  /**
   * Validates discount/tender inputs, routes a discount above
   * DISCOUNT_THRESHOLD_PERCENT through platform/manager-auth (AD-15),
   * writes the tenders, then hands off to bill-core's commitFinalize for the
   * reserve-then-commit numbering and the CAS status flip - all in one
   * transaction. Not owner-only, unlike createBill: a cashier settling at a
   * register is frequently not the waiter who owns the order, and
   * SPEC-CAP-7 names no ownership restriction for this step.
   *
   * `replay` (restiq-backend#185): a bill the hub till already settled. It
   * keeps the hub's tender ids and settle time. The hub checked the manager
   * PIN for a large discount itself - a PIN never travels in the outbox - so
   * here the gate is recorded as an audit event instead of asked again.
   */
  async finalize(staff: PosPrincipal, billId: string, dto: FinalizeBillDto, replay?: { tenderIds: string[]; at: Date }): Promise<BillView> {
    if ((dto.discountMinor === undefined) !== (dto.discountReason === undefined)) {
      throw new BadRequestException({ code: 'validation_failed', message: 'discountMinor and discountReason must be given together' })
    }

    // restiq-backend#300: the PIN is verified before the transaction, not inside it - authorize runs its own
    // queries, which on the hub's single PGlite connection would wait behind this transaction until it timed out.
    // Its outcome (approval or error) is only used below if the discount turns out to be above the threshold.
    const preApproval: ManagerApproval | Error | null =
      !replay && dto.discountMinor !== undefined && dto.managerPin
        ? await this.managerAuth
            .authorize('discount_above_threshold', staff.tenantId, staff.outletId, dto.managerPin, dto.discountReason as string, staff.id)
            .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))))
        : null

    // #327: a card reader still holding this bill is synced with Stripe first - a capture is a tender before what is
    // due is checked, an overdue one is stopped at Stripe. One still genuinely waiting keeps commitFinalize's payment_pending.
    await this.intents.syncReaderIntents(staff.tenantId, { billId })

    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      // SE-6: a double-tapped Finalize waits here and then gets 409
      // already_finalized, instead of deadlocking on the tender/counter writes.
      await lockBill(tx, billId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, staff.tenantId, billId))
      if (bill.status === 'finalized') {
        throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
      }

      const discountMinor = dto.discountMinor !== undefined ? BigInt(dto.discountMinor) : null
      const discountReason = dto.discountReason ?? null

      let approval: ManagerApproval | null = null
      if (discountMinor !== null) {
        const thresholdMinor = (bill.subtotalMinor * DISCOUNT_THRESHOLD_PERCENT) / 100n
        if (discountMinor > thresholdMinor && replay) {
          await tx.auditEvent.create({
            data: { tenantId: staff.tenantId, actorId: staff.id, actorEmail: staff.name, action: 'sync.discount_approved_offline', reason: discountReason as string, occurredAt: replay.at },
          })
        } else if (discountMinor > thresholdMinor) {
          if (!dto.managerPin || !preApproval) {
            throw new BadRequestException({ code: 'manager_pin_required', message: 'A manager PIN is required for a discount above the threshold' })
          }
          if (preApproval instanceof Error) throw preApproval
          approval = preApproval
        }
      }

      // restiq-backend#208 (PE-17): cash goes into a drawer, so it needs an
      // open shift at this outlet - otherwise the cash-up can never reconcile it.
      // Not on a replay (restiq-backend#185): the hub already took the cash
      // offline, and shifts are not synced ops yet, so refusing it loses a real sale.
      if (!replay && dto.tenders.some((t) => t.method === 'cash')) {
        const openShift = await tx.shift.findFirst({ where: { outletId: bill.outletId, closedAt: null }, select: { id: true } })
        if (!openShift) {
          throw new ConflictException({ code: 'shift_not_open', message: 'Open a shift with your starting cash float before taking cash' })
        }
      }

      for (const [i, tender] of dto.tenders.entries()) {
        if (tender.tenderedMinor !== undefined && (tender.method !== 'cash' || tender.tenderedMinor < tender.amountMinor)) {
          throw new BadRequestException({
            code: 'validation_failed',
            message: tender.method === 'cash' ? 'The cash handed over cannot be less than the cash tender' : 'Only a cash tender records the cash handed over',
          })
        }
        await createTenderRecord(tx, {
          replay: replay && { id: replay.tenderIds[i], at: replay.at },
          tenantId: staff.tenantId,
          billId,
          method: tender.method,
          amountMinor: BigInt(tender.amountMinor),
          riskAcknowledged: tender.riskAcknowledged,
          reference: tender.method === 'external' ? tender.reference?.trim() : undefined,
          tenderedMinor: tender.tenderedMinor !== undefined ? BigInt(tender.tenderedMinor) : undefined,
        })
      }

      const final = await commitFinalize(tx, {
        tenantId: staff.tenantId,
        bill,
        discountMinor,
        discountReason,
        finalizedByStaffId: staff.id,
        finalizedAt: replay?.at,
      })

      if (approval) {
        await this.managerAuth.recordApproval(tx, approval, { actorId: staff.id, actorEmail: staff.name, occurredAt: new Date() })
      }

      return toBillView(final)
    })
  }

  /**
   * pos/CAP-9 refunds & adjustments (AD-14, AD-15). Refunds one or more
   * items - or, with no `lines` given, every item's full remaining quantity -
   * against an already-finalized Bill, gated by platform/manager-auth's
   * 'refund' action exactly like finalize()'s discount-above-threshold gate
   * above. Writes a brand-new CreditNote (+ CreditNoteLine rows) and the
   * manager-auth audit row in one transaction; the original Bill is never
   * read for a write here - no UPDATE statement touches "bills" or "tenders"
   * anywhere in this method, satisfying AD-14's "never mutates the original
   * Bill" success criterion structurally, not just by convention.
   */
  async refund(staff: PosPrincipal, billId: string, dto: RefundBillDto): Promise<CreditNoteView> {
    const managerPin = requirePin(staff, dto.managerPin)
    // #330: a refund is either items or a custom amount, never both.
    if (dto.amountMinor !== undefined && dto.lines !== undefined) {
      throw new BadRequestException({ code: 'validation_failed', message: 'Give either lines or amountMinor, not both' })
    }
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      // SE-4: concurrent refunds of one bill are serialised on its row lock,
      // so each one sees every earlier credit note before checking what is
      // still refundable.
      await lockBill(tx, billId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, staff.tenantId, billId))
      if (bill.status !== 'finalized') {
        throw new ConflictException({ code: 'bill_not_finalized', message: 'Only a finalized bill can be refunded' })
      }

      const orderLines = await tx.orderLine.findMany({ where: { orderId: bill.orderId, voidedAt: null }, include: { modifiers: true } })
      const orderLineById = new Map(orderLines.map((l) => [l.id, l]))

      // Sum every earlier credit note's lines for this bill so a line can
      // never be refunded past its original quantity across multiple
      // refunds - CreditNoteLine has no other guard against double-refunding
      // the same units.
      const priorLines = await tx.creditNoteLine.findMany({ where: { creditNote: { originalBillId: billId } } })
      const refundedSoFar = new Map<string, number>()
      let priorGrossMinor = 0n
      for (const l of priorLines) {
        refundedSoFar.set(l.orderLineId, (refundedSoFar.get(l.orderLineId) ?? 0) + l.quantity)
        // Gross, not amountMinor - a line's amount is net of the discount (#221).
        priorGrossMinor += l.unitPriceMinor * BigInt(l.quantity)
      }

      // #330: a custom-amount refund names no items - nothing below touches an order line or the kitchen.
      const targets =
        dto.amountMinor !== undefined
          ? []
          : (dto.lines ?? orderLines.map((l) => ({ orderLineId: l.id, quantity: l.quantity - (refundedSoFar.get(l.id) ?? 0) })).filter((t) => t.quantity > 0))

      if (targets.length === 0 && dto.amountMinor === undefined) {
        throw new BadRequestException({ code: 'nothing_to_refund', message: 'There is nothing left to refund on this bill' })
      }

      // restiq-backend#160: a combo is refunded whole - naming its parent line
      // brings its chosen items along; naming one item inside it is refused.
      if (dto.lines) {
        for (const target of [...targets]) {
          const line = orderLineById.get(target.orderLineId)
          if (line?.parentLineId) {
            throw new BadRequestException({ code: 'combo_refund_whole', message: 'Refund the whole combo, not one item in it' })
          }
          if (line?.comboId) {
            for (const child of orderLines.filter((c) => c.parentLineId === line.id)) {
              targets.push({ orderLineId: child.id, quantity: (target.quantity * child.quantity) / line.quantity })
            }
          }
        }
      }

      let grossMinor = 0n
      const lineData: { orderLineId: string; quantity: number; unitPriceMinor: bigint; amountMinor: bigint }[] = []
      for (const target of targets) {
        const line = orderLineById.get(target.orderLineId)
        if (!line) {
          throw new BadRequestException({ code: 'validation_failed', message: `Order line ${target.orderLineId} is not part of this bill` })
        }
        const remaining = line.quantity - (refundedSoFar.get(target.orderLineId) ?? 0)
        if (target.quantity > remaining) {
          throw new BadRequestException({
            code: 'over_refund',
            message: `Cannot refund ${target.quantity} of order line ${target.orderLineId} - only ${remaining} remain refundable`,
          })
        }

        // Same per-unit figure bill-core's computeSubtotal() folds into a
        // Bill's subtotal: unit price plus every selected modifier's price.
        const modifiersTotal = line.modifiers.reduce((sum, m) => sum + m.priceMinor, 0n)
        const unitPriceMinor = line.unitPriceMinor + modifiersTotal
        const amountMinor = unitPriceMinor * BigInt(target.quantity)
        grossMinor += amountMinor
        // SE-3: count this target against the line before the next one is
        // checked, so naming the same line twice can't refund it twice.
        refundedSoFar.set(target.orderLineId, (refundedSoFar.get(target.orderLineId) ?? 0) + target.quantity)
        lineData.push({ orderLineId: target.orderLineId, quantity: target.quantity, unitPriceMinor, amountMinor })
      }

      // SE-1: refund what was actually paid. The lines above are priced
      // gross (before the bill discount); the credit note's subtotal is that
      // gross pro-rated by the bill's discount. Its tax on a tax-exclusive
      // (IN) bill is pro-rated by the bill's own stored tax (already on the
      // discounted value - SE-2), so composition's 0% needs no special case.
      // Both are allocated cumulatively - everything refunded so far,
      // including this note, minus what earlier notes already took, each
      // rounded down - so partial refunds never add up to more than was
      // paid, and refunding the whole bill returns exactly what was paid.
      // #259 (AP-se-22): on a tax-inclusive (AU) bill the cumulative tax is
      // instead GST's 1/11 rule (computeTax) on the cumulative money going
      // back, at the rate the bill was taxed at (its stored breakdown, not the
      // tenant's rate today), capped at the bill's tax; refunding the last
      // unit takes exactly the bill's tax, so the notes always add up to it.
      const billNetMinor = bill.subtotalMinor - (bill.discountMinor ?? 0n)
      const prorate = (cumGross: bigint, of: bigint) => (bill.subtotalMinor === 0n ? 0n : (cumGross * of) / bill.subtotalMinor)
      // #330: the item-based maths below runs over earlier item-based notes only (a custom-amount note
      // has no lines, so no gross to count); every note counts toward the money left on the bill.
      const [prior, all] = await Promise.all([
        tx.creditNote.aggregate({ where: { originalBillId: billId, lines: { some: {} } }, _sum: { subtotalMinor: true, taxMinor: true }, _count: true }),
        tx.creditNote.aggregate({ where: { originalBillId: billId }, _sum: { subtotalMinor: true, taxMinor: true }, _count: true }),
      ])
      const cumGrossMinor = priorGrossMinor + grossMinor
      const maxZero = (n: bigint) => (n > 0n ? n : 0n)
      const gstRatePercent = readStoredTaxBreakdown(bill.taxBreakdown).lines[0]?.ratePercent
      // The bill's tax already owed back once `cumNetMinor` of tax-inclusive money has gone back in total.
      const cumGstMinor = (cumNetMinor: bigint, whole: boolean) => {
        const gstMinor = computeTax({ country: 'AU', taxProfile: '', compositionScheme: false, gstRegistered: true, gstRatePercent, subtotalMinor: cumNetMinor }).taxMinor
        return whole || gstMinor > bill.taxMinor ? bill.taxMinor : gstMinor
      }
      let subtotalMinor = maxZero(prorate(cumGrossMinor, billNetMinor) - (prior._sum.subtotalMinor ?? 0n))
      let cumTaxMinor = prorate(cumGrossMinor, bill.taxMinor)
      if (bill.pricesIncludeTax) cumTaxMinor = cumGstMinor((prior._sum.subtotalMinor ?? 0n) + subtotalMinor, cumGrossMinor === bill.subtotalMinor)
      let taxMinor = maxZero(cumTaxMinor - (prior._sum.taxMinor ?? 0n))

      // #330: a custom amount, and an item refund on a bill that already has a custom-amount note (or
      // that would go past the money left), is split by money rather than by items: everything refunded
      // so far plus this, its tax share of the bill's tax (IN: amount * tax / total; AU: the same GST
      // rule as above), minus the tax earlier notes already took - so the notes' tax never adds up to
      // more than the bill's. Same convention as above: AU subtotal includes its tax, IN's does not.
      const moneyOf = (sub: bigint, tax: bigint) => (bill.pricesIncludeTax ? sub : sub + tax)
      const billTotalMinor = moneyOf(billNetMinor, bill.taxMinor)
      const priorMoneyMinor = moneyOf(all._sum.subtotalMinor ?? 0n, all._sum.taxMinor ?? 0n)
      const leftMinor = billTotalMinor - priorMoneyMinor
      let moneyMinor = dto.amountMinor !== undefined ? BigInt(dto.amountMinor) : moneyOf(subtotalMinor, taxMinor)
      if (moneyMinor > leftMinor) {
        if (dto.amountMinor !== undefined) {
          throw new BadRequestException({ code: 'over_refund', message: `Cannot refund ${moneyMinor} - only ${maxZero(leftMinor)} is left on this bill` })
        }
        if (leftMinor <= 0n) throw new BadRequestException({ code: 'nothing_to_refund', message: 'There is nothing left to refund on this bill' })
        moneyMinor = leftMinor
      }
      if (dto.amountMinor !== undefined || all._count > prior._count || moneyMinor !== moneyOf(subtotalMinor, taxMinor)) {
        const cumMoneyMinor = priorMoneyMinor + moneyMinor
        const cumTax = bill.pricesIncludeTax
          ? cumGstMinor(cumMoneyMinor, cumMoneyMinor === billTotalMinor)
          : billTotalMinor === 0n
            ? 0n
            : (cumMoneyMinor * bill.taxMinor) / billTotalMinor
        const tax = maxZero(cumTax - (all._sum.taxMinor ?? 0n))
        taxMinor = tax < moneyMinor ? tax : moneyMinor
        subtotalMinor = bill.pricesIncludeTax ? moneyMinor : moneyMinor - taxMinor
      }

      // restiq-backend#221: each line's amount is its share of that net
      // subtotal (gross-weighted, rounded down), the last line taking the
      // remainder, so the lines always add up to the note's subtotal.
      let allocatedMinor = 0n
      lineData.forEach((l, i) => {
        l.amountMinor = i === lineData.length - 1 ? subtotalMinor - allocatedMinor : grossMinor === 0n ? 0n : (subtotalMinor * l.amountMinor) / grossMinor
        allocatedMinor += l.amountMinor
      })

      // Default: the bill's main tender - its largest, earliest on a tie.
      const mainTender = bill.tenders.reduce<(typeof bill.tenders)[number] | null>((best, t) => (!best || t.amountMinor > best.amountMinor ? t : best), null)
      const method = dto.method ?? mainTender?.method ?? null

      // Refund is unconditionally gated (unlike finalize()'s above-threshold
      // discount) - validate the refund request itself first (cheap), then
      // spend a manager-PIN check only on a request that's actually valid.
      const approval = await this.managerAuth.authorize('refund', staff.tenantId, bill.outletId, managerPin, dto.reason, staff.id)

      const created = await tx.creditNote.create({
        data: {
          id: uuidv7(),
          tenantId: staff.tenantId,
          originalBillId: billId,
          reason: dto.reason,
          approvedByStaffId: approval.approverId,
          createdByStaffId: staff.id,
          subtotalMinor,
          taxMinor,
          method,
          lines: {
            create: lineData.map((l) => ({
              id: uuidv7(),
              tenantId: staff.tenantId,
              orderLineId: l.orderLineId,
              quantity: l.quantity,
              unitPriceMinor: l.unitPriceMinor,
              amountMinor: l.amountMinor,
            })),
          },
        },
        include: CREDIT_NOTE_INCLUDE,
      })

      // #259 (AP-se-8): a dish now refunded in full (every unit, across all
      // credit notes - combo items come along with their parent) is struck
      // through as VOID on a ticket the kitchen is still cooking, exactly as
      // voidLine() does; a bumped ticket is finished food and is left alone.
      const fullyRefunded = targets.map((t) => t.orderLineId).filter((id) => refundedSoFar.get(id) === orderLineById.get(id)?.quantity)
      if (fullyRefunded.length > 0) {
        await tx.ticketLine.updateMany({ where: { orderLineId: { in: fullyRefunded }, ticket: { status: 'queued' } }, data: { voided: true } })
      }

      const view = toCreditNoteView(created, bill.pricesIncludeTax)
      // #284/#286: a card refund on a bill paid through Stripe (on the guest's phone, or on a card reader)
      // goes back through Stripe. Inside this transaction on purpose - if Stripe refuses, the credit note
      // above is rolled back.
      if (method === 'card_online' || method === 'card_terminal') await this.refundToCard(tx, staff.tenantId, billId, created.id, BigInt(view.totalMinor))

      await this.managerAuth.recordApproval(tx, approval, { actorId: staff.id, actorEmail: staff.name, occurredAt: new Date() })

      return view
    })
  }

  /**
   * #329: POST payment-intents/:id/refund-due - gives a late-captured card payment (listPaymentsToday's
   * refundsDue) back to the customer from the till. Same Refunds permission, manager PIN and reason as
   * refund() above. Like refund(), the Stripe refund runs inside the transaction: if Stripe refuses, the
   * row stays refund-due. Idempotent: the Stripe refund is keyed on our intent id, and a repeat on an
   * already refunded intent answers the same body without refunding again.
   */
  async refundDue(staff: PosPrincipal, intentId: string, dto: RefundDueDto): Promise<RefundDueView> {
    const managerPin = requirePin(staff, dto.managerPin)
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const intent = await tx.paymentIntent.findFirst({ where: { id: intentId, tenantId: staff.tenantId, outletId: staff.outletId } })
      if (!intent) throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
      if (intent.failureReason !== LATE_CAPTURE_REFUND_DUE && intent.failureReason !== LATE_CAPTURE_REFUNDED) {
        throw new ConflictException({ code: 'not_refund_due', message: 'This payment is not owed back to the customer' })
      }
      const view: RefundDueView = { id: intent.id, billId: intent.billId, amountMinor: Number(intent.amountMinor), refunded: true }

      const approval = await this.managerAuth.authorize('refund', staff.tenantId, intent.outletId, managerPin, dto.reason, staff.id)
      if (intent.failureReason === LATE_CAPTURE_REFUNDED) return view

      if (intent.provider === 'stripe' && intent.providerRef) {
        // #331: the payment's own Stripe world - a sandbox payment refunds on the sandbox after going Live.
        const stripeAccount = accountFor(await tx.tenantPaymentAccount.findUnique({ where: { tenantId: staff.tenantId } }), modeOf(intent)).accountId
        if (!stripeAccount) throw refundFailed('This restaurant has no card payment account to refund from')
        try {
          const stripe = this.stripe.client(modeOf(intent))
          const pi = await stripe.paymentIntents.retrieve(intent.providerRef, { expand: ['latest_charge'] }, { stripeAccount })
          const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null
          const remaining = pi.amount_received - (charge?.amount_refunded ?? 0)
          // Nothing left at Stripe (e.g. refunded from the dashboard already): just record it.
          if (remaining > 0) {
            await stripe.refunds.create(
              { payment_intent: pi.id, amount: remaining, ...((pi.application_fee_amount ?? 0) > 0 ? { refund_application_fee: true } : {}), metadata: { paymentIntentId: intent.id, reason: dto.reason.slice(0, 500) } },
              { stripeAccount, idempotencyKey: `refund-due:${intent.id}` },
            )
          }
        } catch (error) {
          if (error instanceof Stripe.errors.StripeError) throw refundFailed(error.message)
          throw error
        }
      }

      // CAS: a concurrent call that got here first already marked and audited it.
      const marked = await tx.paymentIntent.updateMany({ where: { id: intent.id, failureReason: LATE_CAPTURE_REFUND_DUE }, data: { failureReason: LATE_CAPTURE_REFUNDED } })
      if (marked.count === 0) return view
      await tx.auditEvent.create({
        data: {
          tenantId: staff.tenantId,
          actorId: staff.id,
          actorEmail: staff.name,
          approverId: approval.approverId,
          approverName: approval.approverName,
          action: 'payment.late_capture_refunded',
          reason: `Payment intent ${intent.id} (${intent.amountMinor} ${intent.currency}) on bill ${intent.billId} refunded to the customer: ${dto.reason}`,
          occurredAt: new Date(),
        },
      })
      return view
    })
  }

  /**
   * #340: POST payment-intents/:id/cancel-guest-payment - a manager stops a card payment a guest left open on their
   * phone. Same Refunds permission, manager PIN and reason as a refund, so it works from the cashier's till without
   * losing the bill on screen. The PIN is checked before Stripe is asked; the rest is PaymentIntentsService's.
   */
  async cancelGuestPayment(staff: PosPrincipal, intentId: string, dto: RefundDueDto): Promise<PaymentIntentView> {
    const approval = await this.managerAuth.authorize('refund', staff.tenantId, staff.outletId, requirePin(staff, dto.managerPin), dto.reason, staff.id)
    return this.intents.cancelGuestPayment(staff, intentId, approval)
  }

  /**
   * #284: refunds `amountMinor` to the card(s) this bill was paid with through Stripe - on the guest's
   * phone (card_online) or on a card reader (card_terminal, #286). Both rails count whichever card method
   * the refund names: the till's one "Card" choice sends card_online for a reader-paid bill too. Nothing to
   * do for a bill with none (e.g. a Test-mode or simulated-terminal card).
   * ponytail: what each payment can still give back is read live from Stripe and the refund goes to the
   * fullest first, split over several only when one can't cover it. Ceiling: a split refund is several
   * Stripe refunds - if a later one fails, the earlier ones stand while this credit note is not written
   * (a retry sees the smaller refundable balance). Record refunds per tender if that ever bites.
   * #331: each payment refunds in its own Stripe world (its row's livemode) - a sandbox payment stays
   * refundable on the sandbox after the restaurant goes Live.
   */
  private async refundToCard(tx: Prisma.TransactionClient, tenantId: string, billId: string, creditNoteId: string, amountMinor: bigint): Promise<void> {
    const intents = (await tx.paymentIntent.findMany({ where: { billId, provider: 'stripe', rail: { in: ['card_online', 'card_terminal'] }, tender: { isNot: null } }, orderBy: { createdAt: 'asc' } })).filter((i) => i.providerRef)
    if (intents.length === 0 || amountMinor <= 0n) return
    const account = await tx.tenantPaymentAccount.findUnique({ where: { tenantId } })
    const targets = intents.map((i) => {
      const stripeAccount = accountFor(account, modeOf(i)).accountId
      if (!stripeAccount) throw refundFailed('This restaurant has no card payment account to refund from')
      return { ref: i.providerRef!, mode: modeOf(i), stripeAccount }
    })
    try {
      const payments = await Promise.all(
        targets.map(async ({ ref, mode, stripeAccount }) => {
          const stripe = this.stripe.client(mode)
          const pi = await stripe.paymentIntents.retrieve(ref, { expand: ['latest_charge'] }, { stripeAccount })
          const charge = typeof pi.latest_charge === 'object' ? pi.latest_charge : null
          // Stripe refuses refund_application_fee on a charge that carried no platform fee (fee 0).
          return { id: pi.id, stripe, stripeAccount, refundable: BigInt(pi.amount_received - (charge?.amount_refunded ?? 0)), hadFee: (pi.application_fee_amount ?? 0) > 0 }
        }),
      )
      payments.sort((a, b) => (b.refundable > a.refundable ? 1 : b.refundable < a.refundable ? -1 : 0))
      const available = payments.reduce((sum, p) => sum + p.refundable, 0n)
      if (available < amountMinor) throw refundFailed(`Only ${available} can still go back to the card`)
      let due = amountMinor
      for (const [i, payment] of payments.entries()) {
        if (due === 0n) break
        const part = payment.refundable < due ? payment.refundable : due
        if (part === 0n) continue
        await payment.stripe.refunds.create(
          { payment_intent: payment.id, amount: Number(part), ...(payment.hadFee ? { refund_application_fee: true } : {}), metadata: { creditNoteId } },
          { stripeAccount: payment.stripeAccount, idempotencyKey: i === 0 ? creditNoteId : `${creditNoteId}:${payment.id}` },
        )
        due -= part
      }
    } catch (error) {
      if (error instanceof Stripe.errors.StripeError) throw refundFailed(error.message)
      throw error
    }
  }
}

/** The PIN approver supplies the Refunds permission (#240): without a PIN a role lacking it gets 403, a manager the usual 400. */
function requirePin(staff: PosPrincipal, managerPin: string | undefined): string {
  if (managerPin) return managerPin
  if (!roleHasPermission(staff.role, 'refunds')) throw new ForbiddenException({ code: 'forbidden', message: 'Your role cannot do this' })
  throw new BadRequestException({ code: 'validation_failed', message: 'managerPin must be longer than or equal to 1 characters; managerPin must be a string' })
}

function refundFailed(message: string): BadGatewayException {
  return new BadGatewayException({ code: 'refund_failed', message })
}

function toPrintJobView(job: { id: string; billId: string; payload: unknown; createdAt: Date; printedAt: Date | null }): PrintJobView {
  return { id: job.id, billId: job.billId, payload: job.payload as InvoiceView, createdAt: job.createdAt.toISOString(), printedAt: job.printedAt?.toISOString() ?? null }
}
