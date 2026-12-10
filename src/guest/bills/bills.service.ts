// qr-self-order/CAP-5 (issue #80, AD-18): "one order pipeline, many writers"
// extended to money - guest checkout raises and settles a REAL Bill/Tender
// (the same rows pos/bills writes), never a parallel guest money model.
// Bill creation and finalisation reuse pos/bills' exact core (createOrGetBillRecord/
// commitFinalize/createTenderRecord, imported through its scoped barrel,
// src/pos/bills/index.ts - see bill-core.ts's top comment for why that barrel
// exists and why a full NestJS DI reuse of BillsService would cycle the
// module graph). This file adds only what's genuinely guest-shaped: the
// per-guest BillShare breakdown, and the simulated-payment step (SPEC
// qr-self-order CAP-5's explicit non-goal - no real payment gateway).
//
// UJ-5's failed-split invariant (this story's acceptance narrative): a
// simulated failure writes nothing - the targeted share simply stays
// `outstanding` (see BillShare's schema comment) - so every other guest's
// already-paid share (a real Tender row) is untouched, and the bill cannot
// finalise while any share remains outstanding. A retry that succeeds
// completes it exactly like any other share.
import { ConflictException, GoneException, Injectable, NotFoundException } from '@nestjs/common'
import type { Order, Prisma, TableSession } from '../../generated/prisma/client'
import { buildInvoiceView, commitFinalize, createOrGetBillRecord, createTenderRecord, loadBill, lockBill, refreshOpenBillTotals, toBillView } from '../../pos/bills'
import type { BillWithTenders, InvoiceView } from '../../pos/bills'
import { confirmIntent } from '../../pos/payments'
import { accountFor, GuestPrincipal, paymentsSimulatorFor, RegionRegistryService, stripeModeFor, uuidv7 } from '../../platform'
import { isSessionInactive } from '../sessions/sessions.service'
import { setTenantContext } from '../tenant-context'
import { BillShareView, CARD_PAYMENT_METHODS, CardPaymentsView, GuestBillView, SimulatedPaymentDto } from './bills.dtos'

type Tx = Prisma.TransactionClient

export async function loadOrderForSession(tx: Tx, tenantId: string, sessionId: string, orderId: string): Promise<Order> {
  const order = await tx.order.findUnique({ where: { id: orderId } })
  if (!order || order.tenantId !== tenantId || order.sessionId !== sessionId) {
    throw new NotFoundException({ code: 'not_found', message: 'No such order' })
  }
  return order
}

/**
 * Guards against a staff-side close racing a guest checkout in progress -
 * same 410 convention every other guest endpoint uses (guest/orders'
 * loadActiveSession, guest/cart's). Called only where the session being
 * inactive is a genuine abort, never on the normal completion path: callers
 * that can legitimately observe `status: 'settled'` (payShare/payAll, once
 * their own bill.status === 'finalized' check above has already returned)
 * never reach this.
 */
export async function assertSessionActive(tx: Tx, tenantId: string, sessionId: string): Promise<TableSession> {
  const session = await tx.tableSession.findUnique({ where: { id: sessionId } })
  if (!session || session.tenantId !== tenantId) {
    throw new NotFoundException({ code: 'not_found', message: 'No such session' })
  }
  if (isSessionInactive(session)) {
    throw new GoneException({ code: 'session_closed', message: 'This table session has ended' })
  }
  return session
}

/**
 * restiq-backend#208 (SE-14): the guest pay endpoints let the caller pick its
 * own outcome - a simulation, never money. With simulated payments off (any
 * production tenant) a guest must not be able to settle their own table.
 * restiq-backend#278: per tenant, like the POS paths (#213) - a Test-mode
 * tenant pays from the phone with the server switch off; a Live one never does.
 */
async function assertGuestPaymentsAvailable(tx: Tx, tenantId: string): Promise<void> {
  if (!(await paymentsSimulatorFor(tx, tenantId))) throw providerUnavailable()
}

export function providerUnavailable(): ConflictException {
  return new ConflictException({ code: 'provider_unavailable', message: 'Paying from your phone is not available here yet - please pay at the counter' })
}

/**
 * #284: what the phone needs to take a real card payment, or null. Only a Live tenant (Test mode
 * keeps the simulator) whose Stripe account last read as active, on a server with Stripe keys.
 * A kiosk (table-less) session never gets it - kiosk card is the reader's job.
 * #331: a Test-mode tenant gets the same on the Stripe sandbox (sandbox keys and account) when the
 * server has a sandbox key; without one it keeps the simulator, as before.
 */
export async function cardPaymentsFor(tx: Tx, guest: Pick<GuestPrincipal, 'tenantId' | 'tableId'>): Promise<CardPaymentsView | null> {
  if (guest.tableId === null) return null
  const mode = await stripeModeFor(tx, guest.tenantId)
  if (!mode) return null
  const publishableKey = mode === 'test' ? process.env.STRIPE_TEST_PUBLISHABLE_KEY : process.env.STRIPE_PUBLISHABLE_KEY
  if (!publishableKey || !(mode === 'test' ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY)) return null
  const account = await tx.tenantPaymentAccount.findUnique({ where: { tenantId: guest.tenantId } })
  const { accountId, cardPaymentsActive } = accountFor(account, mode)
  if (!account || !accountId || !cardPaymentsActive) return null
  const methods = account.allowedMethods.filter((m): m is CardPaymentsView['allowedMethods'][number] => (CARD_PAYMENT_METHODS as readonly string[]).includes(m))
  return { provider: 'stripe', publishableKey, stripeAccountId: accountId, allowedMethods: methods.includes('card') ? methods : ['card', ...methods] }
}

function toShareView(row: { guestId: string; guestName: string; amountMinor: bigint; status: BillShareView['status']; payerPhone: string | null; paidAt: Date | null }): BillShareView {
  return {
    guestId: row.guestId,
    guestName: row.guestName,
    amountMinor: Number(row.amountMinor),
    status: row.status,
    payerPhone: row.payerPhone,
    paidAt: row.paidAt?.toISOString() ?? null,
  }
}

@Injectable()
export class GuestBillsService {
  constructor(private readonly registry: RegionRegistryService) {}

  private plane() {
    return this.registry.planeFor(this.registry.homeRegion())
  }

  /**
   * Creates the real Bill for a placed order (through pos/bills' shared
   * core, createdByStaffId null - see Bill.createdByStaffId's schema
   * comment) and splits its subtotal+tax across every distinct guest
   * attributed on the order's lines (OrderLine.guestId), proportional to
   * each guest's own line total - amounts sum EXACTLY to the bill total
   * (the last guest, in line order, absorbs any rounding remainder, so
   * nothing is dropped or double-counted).
   *
   * Issue #98: idempotent per orderId, same as the staff path
   * (bills.service.ts's createBill) - a second call for an order that
   * already has a Bill returns it (200, created:false) instead of 409,
   * shares included, rather than forcing a caller who got a stale 409 into
   * a second round-trip through GET orders/:orderId/bill below.
   */
  async createBill(guest: GuestPrincipal, orderId: string): Promise<{ view: GuestBillView; created: boolean }> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, guest.tenantId)
      await assertSessionActive(tx, guest.tenantId, guest.sessionId)
      const order = await loadOrderForSession(tx, guest.tenantId, guest.sessionId, orderId)

      const { bill, created } = await createOrGetBillRecord(tx, {
        tenantId: guest.tenantId,
        outletId: order.outletId,
        orderId,
        createdByStaffId: null,
        orderClosed: order.status === 'closed',
      })
      await this.syncShares(tx, guest.tenantId, bill)
      return { view: await this.buildView(tx, guest, bill.id), created }
    })
  }

  async getBill(guest: GuestPrincipal, orderId: string): Promise<GuestBillView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, guest.tenantId)
      const order = await loadOrderForSession(tx, guest.tenantId, guest.sessionId, orderId)
      const billRow = await tx.bill.findUnique({ where: { orderId: order.id } })
      if (!billRow) {
        throw new NotFoundException({ code: 'not_found', message: 'No bill exists yet for this order' })
      }
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, guest.tenantId, billRow.id))
      await this.syncShares(tx, guest.tenantId, bill)
      return this.buildView(tx, guest, bill.id)
    })
  }

  /**
   * Issue #103: GET .../bills/:id/invoice - the same ownership check as
   * payShare/payAll below (loadBill by id, then confirm the bill's order
   * belongs to this guest's own session), not getBill's orderId-scoped
   * lookup, since the invoice is addressed by billId like those two.
   *
   * Issue #125: buildInvoiceView itself now serves a pro-forma view for an
   * open bill (staff use this for a "print bill before payment" pro-forma),
   * but a guest still only pays through pay-all/payShare below and has no
   * pro-forma use for this endpoint - kept gated on 'finalized' here, at the
   * caller, rather than in buildInvoiceView.
   */
  async getInvoice(guest: GuestPrincipal, billId: string): Promise<InvoiceView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, guest.tenantId)
      const bill = await loadBill(tx, guest.tenantId, billId)
      await loadOrderForSession(tx, guest.tenantId, guest.sessionId, bill.orderId)
      if (bill.status !== 'finalized') {
        throw new ConflictException({ code: 'not_finalized', message: 'This bill has not been finalized yet' })
      }
      return buildInvoiceView(tx, guest.tenantId, billId)
    })
  }

  /**
   * The simulated payment step for one guest's share (SPEC qr-self-order
   * CAP-5's non-goal - see SimulatedPaymentDto). `success` records a real
   * Tender for exactly this share's amount and marks it paid; `failure`
   * writes nothing (UJ-5). Once every share on the bill is paid, the bill
   * finalises itself through the exact same commitFinalize the staff path
   * uses, and the table session settles (its lifecycle's normal end).
   */
  async payShare(guest: GuestPrincipal, billId: string, guestId: string, dto: SimulatedPaymentDto): Promise<GuestBillView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, guest.tenantId)
      await assertGuestPaymentsAvailable(tx, guest.tenantId)
      // restiq-backend#227 (G2): take the bill's row lock first so concurrent
      // share payments or finalizes serialize on locked bill data.
      await lockBill(tx, billId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, guest.tenantId, billId))
      const order = await loadOrderForSession(tx, guest.tenantId, guest.sessionId, bill.orderId)
      if (bill.status === 'finalized') {
        throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
      }
      // Checked only after the finalized short-circuit above: a session that
      // legitimately reached 'settled' via this bill's own completion is not
      // an abort and must never mask 'already_finalized' with a 410 - only a
      // genuine staff close (or idle expiry) reaches this line.
      await assertSessionActive(tx, guest.tenantId, guest.sessionId)
      await this.syncShares(tx, guest.tenantId, bill)

      const share = await tx.billShare.findUnique({ where: { billId_guestId: { billId, guestId } } })
      if (!share || share.tenantId !== guest.tenantId) {
        throw new NotFoundException({ code: 'not_found', message: 'No such share on this bill' })
      }
      if (share.status === 'paid') {
        throw new ConflictException({ code: 'share_already_paid', message: 'This share has already been paid' })
      }

      if (dto.simulatedOutcome === 'success') {
        const tender = await createTenderRecord(tx, { tenantId: guest.tenantId, billId, method: 'upi_manual', amountMinor: share.amountMinor })
        await tx.billShare.update({
          where: { id: share.id },
          data: { status: 'paid', payerPhone: dto.payerPhone ?? null, tenderId: tender.id, paidAt: new Date() },
        })

        const stillOutstanding = await tx.billShare.count({ where: { billId, status: 'outstanding' } })
        if (stillOutstanding === 0) {
          await this.completeBill(tx, guest.tenantId, bill, order)
        }
      }
      // simulatedOutcome === 'failure': nothing written - the share stays
      // outstanding, every other guest's paid share (and its real Tender)
      // is untouched, and the bill cannot finalise (UJ-5).

      return this.buildView(tx, guest, billId)
    })
  }

  /**
   * One-payment mode (Q6's alternative to per-guest split): a single
   * simulated payment for the bill's full total, one Tender, every share
   * marked paid together. Rejected if any share was already paid
   * individually - one-payment mode is a whole-bill choice, not a way to
   * mop up whatever a partial per-share flow left outstanding.
   */
  async payAll(guest: GuestPrincipal, billId: string, dto: SimulatedPaymentDto): Promise<GuestBillView> {
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, guest.tenantId)
      await assertGuestPaymentsAvailable(tx, guest.tenantId)
      // restiq-backend#227 (G2): take the bill's row lock first so concurrent
      // payments or whole-bill settlements serialize on locked bill data.
      await lockBill(tx, billId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, guest.tenantId, billId))
      const order = await loadOrderForSession(tx, guest.tenantId, guest.sessionId, bill.orderId)
      if (bill.status === 'finalized') {
        throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
      }
      const session = await assertSessionActive(tx, guest.tenantId, guest.sessionId)

      await this.syncShares(tx, guest.tenantId, bill)
      const shares = await tx.billShare.findMany({ where: { billId } })
      if (shares.some((s) => s.status === 'paid')) {
        throw new ConflictException({
          code: 'partial_payment_exists',
          message: 'One or more shares on this bill are already paid - pay the remaining shares individually',
        })
      }

      if (dto.simulatedOutcome === 'success') {
        // The bill's real total, as POS card intents charge it - subtotal + tax
        // overcharges a tax-inclusive (AU GST) menu and finalise then refuses
        // the tenders (issue #144).
        const totalMinor = BigInt(toBillView(bill).totalMinor)
        // Issue #144: a kiosk (table-less) session pays on the kiosk's own card
        // reader; a table's QR checkout stays a manual UPI tender.
        const tenderId =
          session.tableId === null
            ? await this.payByKioskCard(tx, guest.tenantId, bill, totalMinor)
            : (await createTenderRecord(tx, { tenantId: guest.tenantId, billId, method: 'upi_manual', amountMinor: totalMinor })).id
        await tx.billShare.updateMany({
          where: { billId },
          data: { status: 'paid', payerPhone: dto.payerPhone ?? null, tenderId, paidAt: new Date() },
        })
        await this.completeBill(tx, guest.tenantId, bill, order)
      }

      return this.buildView(tx, guest, billId)
    })
  }

  /**
   * Issue #144: card money needs a payment intent - the tenders CHECK
   * constraint (tenders_electronic_needs_intent) requires one on every
   * electronic tender - so the kiosk's card goes through the same intent +
   * confirmIntent path as the POS card terminal. The kiosk's reader is
   * simulated, so the intent is raised and confirmed in this one transaction
   * (it never sits in a terminal queue). Returns the card_terminal tender id.
   */
  private async payByKioskCard(tx: Tx, tenantId: string, bill: BillWithTenders, amountMinor: bigint): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { country: true } })
    const intent = await tx.paymentIntent.create({
      data: {
        id: uuidv7(),
        tenantId,
        outletId: bill.outletId,
        billId: bill.id,
        rail: 'card_terminal',
        provider: 'simulated',
        amountMinor,
        currency: tenant.country === 'AU' ? 'AUD' : 'INR',
        status: 'pending',
        // One whole-bill payment per bill: pay-all finalises it, so this key never repeats.
        clientKey: `kiosk:${bill.id}`,
        clientPayload: { simulated: true },
        expiresAt: new Date(Date.now() + 60_000),
      },
    })
    const confirmed = await confirmIntent(tx, { tenantId, intentId: intent.id })
    if (!confirmed.tender) throw new Error(`confirmIntent wrote no tender for intent ${intent.id}`)
    return confirmed.tender.id
  }

  /**
   * Keeps the open bill's shares summing EXACTLY to its current total
   * (restiq-backend#208, SE-15). Staff may add lines to a guest order (no
   * guestId) and lines may land after the bill was raised, which raises the
   * total - so shares are re-derived on every read/pay of an open bill, not
   * written once. Paid shares never change; whatever is still due (total
   * minus paid) is split across the outstanding guests in proportion to
   * their own line totals, the last absorbing any rounding remainder.
   */
  async syncShares(tx: Tx, tenantId: string, bill: BillWithTenders): Promise<void> {
    if (bill.status !== 'open') return
    const lines = await tx.orderLine.findMany({ where: { orderId: bill.orderId, voidedAt: null }, include: { modifiers: true }, orderBy: { createdAt: 'asc' } })
    const weights = new Map<string, { guestName: string; lineTotal: bigint }>()
    for (const line of lines) {
      // Staff-added lines carry no guestId - their cost is spread below, not dropped.
      if (!line.guestId) continue
      const modifiersTotal = line.modifiers.reduce((sum, m) => sum + m.priceMinor, 0n)
      const lineTotal = BigInt(line.quantity) * (line.unitPriceMinor + modifiersTotal)
      const existing = weights.get(line.guestId)
      if (existing) existing.lineTotal += lineTotal
      else weights.set(line.guestId, { guestName: line.guestName ?? 'Guest', lineTotal })
    }

    const shares = await tx.billShare.findMany({ where: { billId: bill.id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
    for (const [guestId, { guestName }] of weights) {
      if (shares.some((s) => s.guestId === guestId)) continue
      shares.push(await tx.billShare.create({ data: { id: uuidv7(), tenantId, billId: bill.id, guestId, guestName, amountMinor: 0n } }))
    }

    const paidMinor = shares.filter((s) => s.status === 'paid').reduce((sum, s) => sum + s.amountMinor, 0n)
    const dueMinor = BigInt(toBillView(bill).totalMinor) - paidMinor
    const outstanding = shares.filter((s) => s.status === 'outstanding')
    if (dueMinor < 0n || (dueMinor > 0n && outstanding.length === 0)) {
      throw new ConflictException({ code: 'bill_changed', message: 'This bill changed after it was paid - please ask the staff to settle it' })
    }

    const weightOf = (guestId: string) => weights.get(guestId)?.lineTotal ?? 0n
    const totalWeight = outstanding.reduce((sum, s) => sum + weightOf(s.guestId), 0n)
    let allocated = 0n
    for (const [i, share] of outstanding.entries()) {
      const isLast = i === outstanding.length - 1
      const amountMinor = isLast ? dueMinor - allocated : totalWeight === 0n ? 0n : (dueMinor * weightOf(share.guestId)) / totalWeight
      allocated += amountMinor
      if (amountMinor !== share.amountMinor) {
        await tx.billShare.update({ where: { id: share.id }, data: { amountMinor } })
      }
    }
  }

  private async loadShareViews(tx: Tx, billId: string): Promise<BillShareView[]> {
    const rows = await tx.billShare.findMany({ where: { billId }, orderBy: { createdAt: 'asc' } })
    return rows.map(toShareView)
  }

  async buildView(tx: Tx, guest: GuestPrincipal, billId: string): Promise<GuestBillView> {
    const bill = await loadBill(tx, guest.tenantId, billId)
    const shares = await this.loadShareViews(tx, billId)
    const cardPayments = await cardPaymentsFor(tx, guest)
    return { ...toBillView(bill), shares, cardPayments, paymentsAvailable: (await paymentsSimulatorFor(tx, guest.tenantId)) || cardPayments !== null }
  }

  /**
   * Every outstanding share just reached paid - finalise the bill through
   * the exact reserve-then-commit path pos/bills' staff finalize() uses (no
   * discount, no staff finalizer), then settle the table session per its
   * lifecycle (qr-self-order CAP-1's "expires on bill settlement" end).
   */
  async completeBill(tx: Tx, tenantId: string, bill: BillWithTenders, order: Order): Promise<void> {
    const freshBill = await loadBill(tx, tenantId, bill.id)
    await commitFinalize(tx, { tenantId, bill: freshBill, discountMinor: null, discountReason: null, finalizedByStaffId: null })
    if (order.sessionId) {
      await tx.tableSession.update({ where: { id: order.sessionId }, data: { status: 'settled', closedAt: new Date() } })
    }
  }
}
