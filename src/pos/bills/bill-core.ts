// pos/CAP-7 bill & settle (AD-14), extracted for qr-self-order/CAP-5 (issue
// #80, AD-18: "one order pipeline, many writers" - here, one Bill/Tender
// money path, many writers). This file holds the framework-free pieces of
// bill creation/finalisation - no PosPrincipal, no NestJS decorators, no
// staff-ownership rule - so both bills.service.ts (staff path, below) and
// src/guest/bills (guest checkout) can call the exact same money-path code
// without duplicating it.
//
// Why a plain file instead of DI: PosModule already imports GuestModule
// (pos/tables' staff-side session close reuses GuestSessionsService), so
// GuestModule importing PosModule back for a real NestJS provider would
// cycle the DI graph - the same reason guest/orders/orders.service.ts's
// top comment gives for not calling into pos/orders' staff-gated services.
// These functions carry no such dependency (they take plain ids, never a
// PosPrincipal), so guest/bills imports them directly through this file's
// scoped barrel (src/pos/bills/index.ts - see eslint.config.mjs's
// '!**/pos/bills' exception to the pos-module-boundary rule) with no cycle.
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { fireOnSend } from '../../kitchen'
import type { PaymentIntent, Prisma, Tender } from '../../generated/prisma/client'
import { isTestSale, paymentsSimulatorFor, uuidv7 } from '../../platform'
import { BillView, InvoiceCreditNoteView, InvoiceLineView, InvoiceView, TaxBreakdownLineView, TenderView } from './bills.dtos'
import type { Replay } from '../sync/replay'
import { placeOfSupplyFromGstin, RESTAURANT_SAC } from './gst-place-of-supply'
import { computeTax, GstSplitRounding, TaxCountry, TaxResult } from './tax'

type Tx = Prisma.TransactionClient

export interface TenantTaxProfile {
  country: TaxCountry
  // '' when the tenant has no TenantTaxRegistration row yet (e.g. a tenant
  // provisioned before this story, or a test fixture that never seeded one) -
  // tax.ts's computeTax() treats that the same as any other non-IGST profile
  // (the CGST/SGST split), which is also the ordinary domestic-supply case.
  taxProfile: string
  compositionScheme: boolean
  gstRegistered: boolean
  gstRatePercent: number | null
  gstSplitRounding: GstSplitRounding
  legalEntityName: string | null
  registrationNumber: string | null
  fssaiLicense: string | null
  brandingTokens: Prisma.JsonValue
  contactPhone: string
  contactEmail: string
}

function readReceiptFooter(brandingTokens: Prisma.JsonValue): string | null {
  const map =
    typeof brandingTokens === 'object' && brandingTokens !== null && !Array.isArray(brandingTokens)
      ? (brandingTokens as Record<string, unknown>)
      : {}
  return typeof map.receiptFooter === 'string' ? map.receiptFooter : null
}

/**
 * Issue #103: the one place a Bill computation loads a tenant's country +
 * tax registration - called once per bill creation (and again, separately,
 * whenever the tax-invoice view is built, since that needs the seller
 * detail fields too). findFirst, not a unique lookup: the schema carries no
 * @@unique([tenantId]) on TenantTaxRegistration, but
 * TenantTaxRegistration.registrationNumber's own comment ("one legal entity,
 * one tenant per region") documents that only one row is ever expected.
 */
export async function loadTenantTaxProfile(tx: Tx, tenantId: string): Promise<TenantTaxProfile> {
  const [tenant, registration] = await Promise.all([
    tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { country: true, name: true, brandingTokens: true, contactPhone: true, contactEmail: true },
    }),
    tx.tenantTaxRegistration.findFirst({ where: { tenantId } }),
  ])
  return {
    country: tenant.country,
    taxProfile: registration?.taxProfile ?? '',
    compositionScheme: registration?.compositionScheme ?? false,
    gstRegistered: registration?.gstRegistered ?? true,
    gstRatePercent: registration?.gstRatePercent != null ? Number(registration.gstRatePercent) : null,
    gstSplitRounding: registration?.gstSplitRounding ?? 'exact_total',
    legalEntityName: registration?.legalEntityName ?? tenant.name,
    registrationNumber: registration?.registrationNumber ?? null,
    fssaiLicense: registration?.fssaiLicense ?? null,
    brandingTokens: tenant.brandingTokens,
    contactPhone: tenant.contactPhone,
    contactEmail: tenant.contactEmail,
  }
}

// The tax_breakdown JSONB column's actual on-disk shape: the engine's
// breakdown lines AND its notes (e.g. the composition-scheme statutory
// wording) together, both snapshotted at bill-creation time - notes are
// exactly as tenant-configuration-dependent as the lines are (tax.ts derives
// both from the same country/taxProfile/compositionScheme triple), so an
// invoice built later must read the note that actually applied at billing
// time, not one freshly recomputed against whatever the tenant's tax
// registration says today.
// gstSplitRounding (restiq-backend#244) is the CGST/SGST rule the lines were
// computed with - snapshotted for the same reason, so a finalized bill keeps
// reporting the rule it was billed under after the tenant changes it.
interface StoredTaxBreakdown {
  lines: TaxBreakdownLineView[]
  notes: string[]
  gstSplitRounding: GstSplitRounding | null
}

function toStoredTaxBreakdown(tax: TaxResult): StoredTaxBreakdown {
  return {
    lines: tax.breakdown.map((l) => ({ label: l.label, ratePercent: l.ratePercent, amountMinor: Number(l.amountMinor) })),
    notes: tax.notes,
    gstSplitRounding: tax.gstSplitRounding,
  }
}

export function readStoredTaxBreakdown(taxBreakdown: Prisma.JsonValue | null): StoredTaxBreakdown {
  const stored = taxBreakdown as Partial<StoredTaxBreakdown> | null
  return { lines: stored?.lines ?? [], notes: stored?.notes ?? [], gstSplitRounding: stored?.gstSplitRounding ?? null }
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002'
}

/**
 * Issue #103: the customer-payable total, aware of pricesIncludeTax. For an
 * exclusive-tax bill (IN), tax sits on top of subtotalMinor, so the total is
 * subtotal + tax - discount, same formula this module always used - with
 * taxMinor already computed on the discounted value (SE-2, commitFinalize). For an
 * inclusive-tax bill (AU), subtotalMinor IS already the tax-inclusive figure
 * (computeSubtotal() sums the order lines' own menu prices unchanged - it
 * has no country awareness of its own) and taxMinor is only how much of that
 * subtotal is GST, not an amount owed on top of it - adding it again would
 * charge the GST twice. Shared by toBillView, commitFinalize's tender-sum
 * validation, and buildInvoiceView, so all three always agree on one number.
 */
function computeTotalMinor(subtotalMinor: bigint, taxMinor: bigint, discountMinor: bigint, pricesIncludeTax: boolean): bigint {
  return pricesIncludeTax ? subtotalMinor - discountMinor : subtotalMinor + taxMinor - discountMinor
}

export const BILL_INCLUDE = { tenders: { orderBy: { createdAt: 'asc' as const }, include: { paymentIntent: { select: { provider: true, livemode: true } } } } } satisfies Prisma.BillInclude
export type BillWithTenders = Prisma.BillGetPayload<{ include: typeof BILL_INCLUDE }>

/** web#594: the Stripe world a payment moved money in - true = real money; null = Stripe did not take it (cash, simulated). */
export function stripeLivemode(intent: Pick<PaymentIntent, 'provider' | 'livemode'> | null): boolean | null {
  return intent?.provider === 'stripe' ? intent.livemode : null
}

function toTenderView(t: BillWithTenders['tenders'][number]): TenderView {
  return {
    id: t.id,
    method: t.method,
    amountMinor: Number(t.amountMinor),
    paymentIntentId: t.paymentIntentId,
    riskAcknowledged: t.riskAcknowledged,
    reference: t.reference,
    tenderedMinor: t.tenderedMinor === null ? null : Number(t.tenderedMinor),
    changeMinor: t.tenderedMinor === null ? null : Number(t.tenderedMinor - t.amountMinor),
    livemode: stripeLivemode(t.paymentIntent),
    createdAt: t.createdAt.toISOString(),
  }
}

export function toBillView(bill: BillWithTenders): BillView {
  const discountMinor = bill.discountMinor ?? 0n
  return {
    id: bill.id,
    tenantId: bill.tenantId,
    outletId: bill.outletId,
    orderId: bill.orderId,
    billNumber: bill.billNumber,
    subtotalMinor: Number(bill.subtotalMinor),
    taxMinor: Number(bill.taxMinor),
    // [] rather than null for a pre-migration bill that predates this
    // column, so callers never need a null check on top of an array one.
    taxBreakdown: readStoredTaxBreakdown(bill.taxBreakdown).lines,
    gstSplitRounding: readStoredTaxBreakdown(bill.taxBreakdown).gstSplitRounding,
    pricesIncludeTax: bill.pricesIncludeTax,
    discountMinor: bill.discountMinor === null ? null : Number(bill.discountMinor),
    discountReason: bill.discountReason,
    totalMinor: Number(computeTotalMinor(bill.subtotalMinor, bill.taxMinor, discountMinor, bill.pricesIncludeTax)),
    roundOffMinor: bill.roundOffMinor === null ? null : Number(bill.roundOffMinor),
    status: bill.status,
    createdByStaffId: bill.createdByStaffId,
    createdAt: bill.createdAt.toISOString(),
    finalizedByStaffId: bill.finalizedByStaffId,
    finalizedAt: bill.finalizedAt?.toISOString() ?? null,
    tenders: bill.tenders.map(toTenderView),
  }
}

/**
 * SE-4/SE-6: takes the bill's row lock for the rest of the caller's
 * transaction, so two concurrent refunds/finalises of the same bill run one
 * after the other - the second then sees the first's committed credit note
 * or status, instead of both passing their checks (or deadlocking on the
 * tender/counter writes). Call it first, before anything reads the bill.
 * RLS still applies, so another tenant's bill id locks nothing.
 */
export async function lockBill(tx: Tx, billId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM bills WHERE id = ${billId}::uuid FOR UPDATE`
}

export async function loadBill(tx: Tx, tenantId: string, billId: string): Promise<BillWithTenders> {
  const bill = await tx.bill.findUnique({ where: { id: billId }, include: BILL_INCLUDE })
  if (!bill || bill.tenantId !== tenantId) {
    throw new NotFoundException({ code: 'not_found', message: 'No such bill' })
  }
  return bill
}

/** Sums an order's snapshotted lines (unit price + selected modifiers, times quantity) into subtotalMinor. */
export async function computeSubtotal(tx: Tx, orderId: string): Promise<bigint> {
  // restiq-backend#210: a voided line is no longer billed.
  const lines = await tx.orderLine.findMany({ where: { orderId, voidedAt: null }, include: { modifiers: true } })
  let subtotal = 0n
  for (const line of lines) {
    const modifiersTotal = line.modifiers.reduce((sum, m) => sum + m.priceMinor, 0n)
    subtotal += BigInt(line.quantity) * (line.unitPriceMinor + modifiersTotal)
  }
  return subtotal
}

export interface CreateBillParams {
  tenantId: string
  outletId: string
  orderId: string
  // null for a guest-checkout Bill (src/guest/bills) - see
  // Bill.createdByStaffId's schema comment.
  createdByStaffId: string | null
  // True when the caller's own Order row already carries status 'closed'.
  // Only enforced when no Bill exists yet for this order (below) - an order
  // closed by an EARLIER call finalising this exact bill (bill-core's
  // commitFinalize also flips Order to closed) must still return that
  // existing bill idempotently, not this error. What it does guard is
  // pos/CAP-2's direct staff status PATCH (orders.service.ts's
  // FORWARD_TRANSITIONS allows sent->closed on its own, no bill involved) -
  // an order closed that way, with no Bill ever created, must still be
  // rejected.
  orderClosed: boolean
  // Offline sync (restiq-backend#185): the hub's bill id and time.
  replay?: Replay
}

export interface CreateOrGetBillResult {
  bill: BillWithTenders
  created: boolean
}

/**
 * Issue #98: this POST is idempotent per orderId, not merged and never a
 * second row - if a Bill already exists for the order (open or finalized),
 * it's returned as-is with created:false so the caller can answer 200
 * instead of 201; only a genuinely new order gets a fresh Bill (created:true).
 * The schema's unique orderId constraint is still the real backstop for a
 * concurrent create race (AD-11/AD-14: never two Bill rows) - caught below
 * and turned into the same idempotent "return the existing bill" outcome
 * instead of a raw P2002 escaping.
 *
 * Caller-gated: bills.service.ts's createBill() checks owner-only
 * (pos/CAP-2's rule) before calling this; guest/bills has no ownership
 * concept (a guest order has no staff owner - see Order.ownerId's schema
 * comment) so it calls this directly after its own session/order-active
 * check.
 */
/** Tax on a taxable value (the subtotal, or the subtotal less a bill discount - SE-2) under the tenant's current tax registration. */
async function computeTaxOn(tx: Tx, tenantId: string, taxableMinor: bigint): Promise<TaxResult> {
  const taxContext = await loadTenantTaxProfile(tx, tenantId)
  return computeTax({
    country: taxContext.country,
    taxProfile: taxContext.taxProfile,
    compositionScheme: taxContext.compositionScheme,
    gstRegistered: taxContext.gstRegistered,
    gstRatePercent: taxContext.gstRatePercent,
    gstSplitRounding: taxContext.gstSplitRounding,
    subtotalMinor: taxableMinor,
  })
}

async function computeBillTotals(tx: Tx, tenantId: string, orderId: string): Promise<{ subtotalMinor: bigint; tax: TaxResult }> {
  const subtotalMinor = await computeSubtotal(tx, orderId)
  return { subtotalMinor, tax: await computeTaxOn(tx, tenantId, subtotalMinor) }
}

/**
 * Counter mode creates the Bill the moment the order opens (empty, subtotal
 * 0) and keeps adding lines afterwards, so an open Bill's stored totals are
 * only a snapshot of the lines at creation time. Re-derive them from the
 * current lines on every read/finalize of an open bill; a finalized bill is
 * immutable and returned as-is.
 */
export async function refreshOpenBillTotals(tx: Tx, bill: BillWithTenders): Promise<BillWithTenders> {
  if (bill.status !== 'open') return bill
  const { subtotalMinor, tax } = await computeBillTotals(tx, bill.tenantId, bill.orderId)
  // gstSplitRounding too (#244): a changed rule can leave taxMinor equal.
  if (subtotalMinor === bill.subtotalMinor && tax.taxMinor === bill.taxMinor && tax.gstSplitRounding === readStoredTaxBreakdown(bill.taxBreakdown).gstSplitRounding) return bill
  return tx.bill.update({
    where: { id: bill.id },
    data: {
      subtotalMinor,
      taxMinor: tax.taxMinor,
      taxBreakdown: toStoredTaxBreakdown(tax) as unknown as Prisma.InputJsonValue,
      pricesIncludeTax: tax.pricesIncludeTax,
    },
    include: BILL_INCLUDE,
  })
}

export async function createOrGetBillRecord(tx: Tx, params: CreateBillParams): Promise<CreateOrGetBillResult> {
  const existing = await tx.bill.findUnique({ where: { orderId: params.orderId }, include: BILL_INCLUDE })
  if (existing) {
    return { bill: await refreshOpenBillTotals(tx, existing), created: false }
  }

  if (params.orderClosed) {
    throw new ConflictException({ code: 'conflict', message: 'This order is already closed' })
  }

  const { subtotalMinor, tax } = await computeBillTotals(tx, params.tenantId, params.orderId)

  const savepoint = `sp_bill_${uuidv7().replace(/-/g, '')}`
  await tx.$executeRawUnsafe(`SAVEPOINT "${savepoint}"`)

  try {
    const bill = await tx.bill.create({
      data: {
        id: params.replay?.id ?? uuidv7(),
        ...(params.replay && { createdAt: params.replay.at }),
        tenantId: params.tenantId,
        outletId: params.outletId,
        orderId: params.orderId,
        subtotalMinor,
        taxMinor: tax.taxMinor,
        taxBreakdown: toStoredTaxBreakdown(tax) as unknown as Prisma.InputJsonValue,
        pricesIncludeTax: tax.pricesIncludeTax,
        createdByStaffId: params.createdByStaffId,
      },
      include: BILL_INCLUDE,
    })
    return { bill, created: true }
  } catch (error) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT "${savepoint}"`)

    if (!isUniqueViolation(error)) throw error
    const raced = await tx.bill.findUnique({ where: { orderId: params.orderId }, include: BILL_INCLUDE })
    if (!raced) throw error
    return { bill: raced, created: false }
  } finally {
    await tx.$executeRawUnsafe(`RELEASE SAVEPOINT "${savepoint}"`).catch(() => {})
  }
}

/** Inserts one Tender row against an open Bill - a real payment (AD-14), never UPDATEd or DELETEd once written. Returns the created row (its id links a guest BillShare to the Tender that settled it). */
export async function createTenderRecord(
  tx: Tx,
  params: {
    tenantId: string
    billId: string
    method: BillWithTenders['tenders'][number]['method']
    amountMinor: bigint
    // Set only by src/pos/payments' confirmIntent (issue #130) - the DB
    // CHECK tenders_electronic_needs_intent rejects an electronic method
    // without it and a cash / manual one with it.
    paymentIntentId?: string
    riskAcknowledged?: boolean
    // External tenders only (issue #146) - the CHECK rejects it on any other method.
    reference?: string
    // Cash only, >= amountMinor (restiq-backend#241) - the CHECK rejects anything else.
    tenderedMinor?: bigint
    // Offline sync (restiq-backend#185): the hub's tender id and time.
    replay?: Replay
  },
): Promise<Tender> {
  return tx.tender.create({
    data: {
      id: params.replay?.id ?? uuidv7(),
      ...(params.replay && { createdAt: params.replay.at }),
      tenantId: params.tenantId,
      billId: params.billId,
      method: params.method,
      amountMinor: params.amountMinor,
      paymentIntentId: params.paymentIntentId ?? null,
      riskAcknowledged: params.riskAcknowledged ?? false,
      reference: params.reference ?? null,
      tenderedMinor: params.tenderedMinor ?? null,
    },
  })
}

/** #340: the bill is held by a card payment on a guest's phone - said the same way wherever staff run into it. */
export function guestPaying(): ConflictException {
  return new ConflictException({ code: 'payment_pending', message: 'A guest is paying by card on their phone - wait for them to finish, or ask a manager to cancel that payment' })
}

export interface CommitFinalizeParams {
  tenantId: string
  bill: BillWithTenders
  discountMinor: bigint | null
  discountReason: string | null
  // null for a guest-checkout completion (src/guest/bills) - a guest bill
  // finalizes itself once every share is paid, no staff involved.
  finalizedByStaffId: string | null
  // Offline sync (restiq-backend#185): when the hub settled the bill.
  finalizedAt?: Date
}

/**
 * The mechanical half of finalising a Bill, shared by the staff path
 * (bills.service.ts's finalize(), after its own discount/manager-auth
 * gating) and the guest path (guest/bills, once every BillShare is paid):
 * verifies the already-inserted Tenders sum to the bill total, reserves the
 * next gapless bill number, flips the Bill to finalized (CAS on status, so a
 * concurrent double-finalise affects zero rows instead of double-applying),
 * and closes the Order - all in the caller's own transaction.
 */
export async function commitFinalize(tx: Tx, params: CommitFinalizeParams): Promise<BillWithTenders> {
  const { bill } = params
  if (bill.status === 'finalized') {
    throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
  }

  // Issue #130 (ADR-001): a bill cannot finalise while a payment is still
  // waiting on a provider - the tender that intent would write is neither
  // counted nor countable yet. An intent past its expiresAt no longer
  // blocks (the read path will flip it to expired on its next look) - #327:
  // except one on a Stripe reader (intent-core's LIVE_READER_INTENT), which
  // can still take a card until it is stopped at Stripe.
  const pendingIntents = await tx.paymentIntent.findMany({
    where: { billId: bill.id, status: { in: ['created', 'pending'] }, OR: [{ expiresAt: { gt: new Date() } }, { provider: 'stripe', rail: 'card_terminal', providerRef: { not: null } }] },
    select: { rail: true },
  })
  if (pendingIntents.some((intent) => intent.rail === 'card_online')) throw guestPaying()
  if (pendingIntents.length > 0) {
    throw new ConflictException({
      code: 'payment_pending',
      message: 'A payment is still waiting on the terminal - wait for it to complete or cancel it before finalising',
    })
  }

  // #170: a tender written by the simulated terminal (while it was on)
  // collected no money - with the simulator off it can't settle a bill.
  if (!(await paymentsSimulatorFor(tx, bill.tenantId))) {
    const simulated = await tx.tender.count({ where: { billId: bill.id, paymentIntent: { provider: 'simulated' } } })
    if (simulated > 0) {
      throw new ConflictException({
        code: 'simulated_tender',
        message: 'This bill has a simulated card payment that collected no money - it cannot be settled while simulated payments are off',
      })
    }
  }

  // SE-2: a discount given at the time of sale reduces the taxable value
  // (IN GST s.15(3)(a); for AU the GST share is backed out of the discounted
  // price), so the tax is recomputed on subtotal - discount and that figure
  // is what gets stored - the total, invoice and refunds all read it.
  const discountMinor = params.discountMinor ?? 0n
  if (discountMinor > bill.subtotalMinor) {
    throw new BadRequestException({ code: 'validation_failed', message: 'The discount cannot be more than the bill subtotal' })
  }
  const tax = discountMinor > 0n ? await computeTaxOn(tx, params.tenantId, bill.subtotalMinor - discountMinor) : null
  const taxMinor = tax?.taxMinor ?? bill.taxMinor
  const totalMinor = computeTotalMinor(bill.subtotalMinor, taxMinor, discountMinor, bill.pricesIncludeTax)
  // restiq-backend#241 (Q28): the tenders cover the exact total, or the
  // total with the cash part rounded per market rule - only the cash share
  // (what is left after every other tender) is rounded, and the round-off is
  // stored on the bill. The exact sum (round-off null) still settles, so an
  // older client that adds the round-off back onto the cash keeps working.
  const tenders = await tx.tender.findMany({ where: { billId: bill.id }, select: { method: true, amountMinor: true } })
  const tenderTotal = tenders.reduce((sum, t) => sum + t.amountMinor, 0n)
  const cashMinor = tenders.reduce((sum, t) => (t.method === 'cash' ? sum + t.amountMinor : sum), 0n)
  let roundOffMinor: bigint | null = null
  if (tenderTotal !== totalMinor) {
    const country = cashMinor > 0n ? (await tx.tenant.findUniqueOrThrow({ where: { id: params.tenantId }, select: { country: true } })).country : null
    const cashRoundOff = country ? cashRoundOffMinor(totalMinor - (tenderTotal - cashMinor), country) : 0n
    if (cashRoundOff === 0n || tenderTotal !== totalMinor + cashRoundOff) {
      throw new BadRequestException({
        code: 'tender_mismatch',
        message:
          cashRoundOff === 0n
            ? `Tenders sum to ${tenderTotal} but the bill total is ${totalMinor}`
            : `Tenders sum to ${tenderTotal} but the bill total is ${totalMinor} (${totalMinor + cashRoundOff} with the cash rounded)`,
      })
    }
    roundOffMinor = cashRoundOff
  }

  // Reserve-then-commit (AD-14): the counter is touched only now, after
  // every validation above has already passed, and only inside this same
  // transaction - a validation failure earlier never reserves a number, and
  // if anything below still fails, the whole transaction (counter increment
  // included) rolls back with it. Either way, no gap.
  const counter = await tx.billNumberCounter.upsert({
    where: { outletId: bill.outletId },
    create: { id: uuidv7(), tenantId: params.tenantId, outletId: bill.outletId, lastNumber: 1 },
    update: { lastNumber: { increment: 1 } },
  })

  // Compare-and-swap on status, not a plain update-by-id: if a concurrent
  // request already finalised this bill between the read above and here,
  // this affects zero rows instead of silently double-finalising it.
  const updated = await tx.bill.updateMany({
    where: { id: bill.id, status: 'open' },
    data: {
      billNumber: counter.lastNumber,
      discountMinor: params.discountMinor,
      discountReason: params.discountReason,
      roundOffMinor,
      ...(tax && {
        taxMinor: tax.taxMinor,
        taxBreakdown: toStoredTaxBreakdown(tax) as unknown as Prisma.InputJsonValue,
      }),
      status: 'finalized',
      finalizedByStaffId: params.finalizedByStaffId,
      finalizedAt: params.finalizedAt ?? new Date(),
    },
  })
  if (updated.count === 0) {
    throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
  }

  // Every finalize path sends unticketed lines in the settlement transaction.
  // A failure anywhere in the transaction rolls the kitchen writes back too.
  await fireOnSend(tx, { id: bill.orderId, tenantId: bill.tenantId, outletId: bill.outletId })

  // pos/CAP-2's comment on Order.status calls this out explicitly: "closed"
  // was a placeholder ahead of this exact story - finalising a Bill is what
  // actually closes the order, written directly (not through
  // orders.service.ts's FORWARD_TRANSITIONS-checked updateStatus) since that
  // guard is for staff-driven transitions, not this one.
  await tx.order.update({ where: { id: bill.orderId }, data: { status: 'closed' } })

  // issue #189: a restaurant that is taking real money is live. The first
  // finalised bill of a still-provisioning tenant flips it to active (the
  // owner's Go live and ops Activate stay as the other ways in), audited once
  // with the same action Go live writes.
  const wentLive = await tx.tenant.updateMany({ where: { id: params.tenantId, status: 'provisioning' }, data: { status: 'active' } })
  if (wentLive.count > 0) {
    await tx.auditEvent.create({
      data: {
        tenantId: params.tenantId,
        actorId: null,
        actorEmail: 'system:first-sale',
        action: 'tenant.went_live',
        reason: 'First sale',
        occurredAt: new Date(),
      },
    })
  }

  return loadBill(tx, params.tenantId, bill.id)
}

// Same IN->INR/AU->AUD rule ops/tenants/tenants.service.ts uses at
// provisioning to price the tenant's seed menu - Tenant carries no currency
// column of its own, so this is the one place that rule is re-derived rather
// than read back.
export function currencyForCountry(country: TaxCountry): string {
  return country === 'IN' ? 'INR' : 'AUD'
}

/**
 * restiq-backend#241 (Q28): the one server-side cash rounding rule - cash due
 * is settled to the nearest Rs 1 (IN) or 5c (AU), halves rounding up (same as
 * restiq-web's src/lib/money.ts cashRoundOffMinor for INR). Returns the
 * adjustment to add to what is due: -46 for 24046 paise, +4 for 8296.
 */
export function cashRoundOffMinor(dueMinor: bigint, country: TaxCountry): bigint {
  if (dueMinor <= 0n) return 0n
  const unit = country === 'IN' ? 100n : 5n
  return ((dueMinor * 2n + unit) / (2n * unit)) * unit - dueMinor
}

/**
 * Issue #103: GET .../bills/:id/invoice's read model - built fresh on every
 * call (never persisted) from the Bill's own immutable snapshot
 * (subtotalMinor/taxMinor/taxBreakdown, discountMinor/discountReason,
 * billNumber/finalizedAt) plus the order's lines and the tenant's CURRENT
 * seller detail (legalEntityName/registrationNumber/fssaiLicense, outlet
 * name/address) - the seller's own registered details are a live legal fact,
 * unlike the tax breakdown, which is frozen at bill-creation time (see
 * StoredTaxBreakdown's comment).
 *
 * Issue #125: also servable pre-finalize as a pro-forma "Bill" - the caller
 * decides whether an open bill should 404/409 instead (see e.g.
 * guest/bills/bills.service.ts's getInvoice, which still gates guests on
 * 'finalized' itself); this function no longer gates on status. An open
 * bill's totals are refreshed the same way GET .../bills/:id does (issue
 * #123) so the pro-forma subtotal/tax reflect the order's current lines, and
 * it's rendered with no invoiceNumber/issuedAt/tenders yet (those don't
 * exist until finalize) - a guest's partial pre-finalize tenders included in
 * this figure would look like a paid pro-forma bill, which it isn't.
 */
export async function buildInvoiceView(tx: Tx, tenantId: string, billId: string): Promise<InvoiceView> {
  const bill = await refreshOpenBillTotals(tx, await loadBill(tx, tenantId, billId))
  const isFinalized = bill.status === 'finalized'

  const [orderLines, outlet, taxContext, creditNotes, order, mode] = await Promise.all([
    tx.orderLine.findMany({
      where: { orderId: bill.orderId, voidedAt: null },
      include: { item: true, variant: true, combo: true, modifiers: { include: { modifier: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    tx.outlet.findUniqueOrThrow({ where: { id: bill.outletId }, select: { name: true, address: true } }),
    loadTenantTaxProfile(tx, tenantId),
    tx.creditNote.findMany({ where: { originalBillId: bill.id }, orderBy: { createdAt: 'asc' } }),
    tx.order.findUniqueOrThrow({ where: { id: bill.orderId }, select: { tokenNumber: true } }),
    tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { liveSince: true } }),
  ])

  const unitOf = (line: (typeof orderLines)[number]) => line.unitPriceMinor + line.modifiers.reduce((sum, m) => sum + m.priceMinor, 0n)
  // restiq-backend#160: a combo prints as one line - its price plus every
  // chosen item's extra charge - with the items listed underneath.
  const lines: InvoiceLineView[] = orderLines
    .filter((line) => !line.parentLineId)
    .map((line) => {
      const children = orderLines.filter((c) => c.parentLineId === line.id)
      const qty = BigInt(line.quantity)
      const lineTotal = children.reduce((sum, c) => sum + unitOf(c) * BigInt(c.quantity), unitOf(line) * qty)
      const components = children.map((c) => {
        const perCombo = c.quantity / line.quantity
        const extras = [c.variant?.name, ...c.modifiers.map((m) => m.modifier.name)].filter(Boolean)
        return `${perCombo > 1 ? `${perCombo}× ` : ''}${c.item?.name ?? ''}${extras.length ? ` (${extras.join(', ')})` : ''}`
      })
      return {
        // PE-18/CU-10: "Biryani (Half)" - two portions at two prices must not print as two identical names.
        name: line.combo?.name ?? `${line.item?.name ?? ''}${line.variant ? ` (${line.variant.name})` : ''}`,
        quantity: line.quantity,
        unitPriceMinor: Number(lineTotal / qty),
        lineTotalMinor: Number(lineTotal),
        components,
      }
    })

  const creditNoteViews: InvoiceCreditNoteView[] = creditNotes.map((note) => ({
    id: note.id,
    // pricesIncludeTax comes from the original Bill (no such column on
    // CreditNote) - same reasoning as computeTotalMinor above and
    // bills.service.ts's toCreditNoteView: an AU/inclusive bill's refunded
    // subtotal already contains its own tax.
    amountMinor: Number(bill.pricesIncludeTax ? note.subtotalMinor : note.subtotalMinor + note.taxMinor),
    method: note.method,
    reason: note.reason,
    createdAt: note.createdAt.toISOString(),
  }))

  const { lines: taxBreakdown, notes } = readStoredTaxBreakdown(bill.taxBreakdown)
  const discountMinor = bill.discountMinor ?? 0n
  const isIndia = taxContext.country === 'IN'
  // PE-18: a GST-registered Indian restaurant issues a "Tax Invoice"; a
  // composition dealer may not, and issues a "Bill of Supply" instead.
  const finalTitle = isIndia ? (taxContext.compositionScheme ? 'Bill of Supply' : 'Tax Invoice') : taxContext.gstRegistered ? 'Tax Invoice' : 'Receipt'
  const chargesGst = isIndia && !taxContext.compositionScheme

  return {
    status: bill.status,
    invoiceNumber: isFinalized ? String(bill.billNumber) : null,
    // #213: rung up while the tenant was in Test mode - not a valid tax invoice.
    testMode: isTestSale(mode.liveSince, bill.finalizedAt),
    title: isFinalized ? finalTitle : 'Bill',
    issuedAt: isFinalized ? bill.finalizedAt!.toISOString() : null,
    currency: currencyForCountry(taxContext.country),
    seller: {
      legalEntityName: taxContext.legalEntityName ?? '',
      phone: taxContext.contactPhone,
      email: taxContext.contactEmail,
      registrationLabel: taxContext.country === 'AU' ? 'ABN' : 'GSTIN',
      registrationNumber: taxContext.registrationNumber ?? '',
      fssaiLicense: taxContext.fssaiLicense,
      outletName: outlet.name,
      outletAddress: outlet.address,
    },
    footerMessage: readReceiptFooter(taxContext.brandingTokens),
    lines,
    sacCode: chargesGst ? RESTAURANT_SAC : null,
    placeOfSupply: chargesGst ? placeOfSupplyFromGstin(taxContext.registrationNumber) : null,
    tokenNumber: order.tokenNumber,
    subtotalMinor: Number(bill.subtotalMinor),
    discountMinor: bill.discountMinor === null ? null : Number(bill.discountMinor),
    discountReason: bill.discountReason,
    taxBreakdown,
    taxMinor: Number(bill.taxMinor),
    totalMinor: Number(computeTotalMinor(bill.subtotalMinor, bill.taxMinor, discountMinor, bill.pricesIncludeTax)),
    roundOffMinor: bill.roundOffMinor === null ? null : Number(bill.roundOffMinor),
    pricesIncludeTax: bill.pricesIncludeTax,
    tenders: isFinalized ? bill.tenders.map(toTenderView) : [],
    creditNotes: creditNoteViews,
    notes,
  }
}
