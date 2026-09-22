// CAP-9 reports catalogue. RESTIQ's POS Core Loop has since shipped
// Order/Bill/Tender/CreditNote (pos/CAP-7, qr-self-order/CAP-5) - issue #104
// added the first report built on it, Payments History; issue #152 adds
// Sales Summary, GST/BAS, and Operations Summary the same way (whole-tenant
// CSV rollups over Bill/Order/CreditNote, no filters - the catalogue card
// grid has no date/outlet picker UI, so these export a report's full
// history same as Menu Catalogue/Staff Roster do). Menu Engineering and
// Labour Cost still depend on data no capability writes yet (a per-item
// cost/margin model, a wage-rate field) - Inventory Summary needs a whole
// new stock/ingredient subsystem. Those three stay honestly hasData:false
// with an explanatory message and no export formats - same "never present a
// fabricated number as current" posture as CAP-8's dashboard
// (dashboard.service.ts).
//
// Six report types CAN be built from real data that already exists: a menu
// catalogue export (CAP-4's menu_categories/menu_items/item_prices), a
// staff roster export (CAP-7's staff_users/roles), payments history
// (pos/CAP-7's bills/tenders/credit_notes), and (issue #152) sales summary,
// GST/BAS, and operations summary - all real, tenant-scoped reads/CSV
// exports backed by live tables, not samples.
//
// The accounting export destination list (Tally/Xero/MYOB/Zoho/QuickBooks)
// is static and every destination is honestly "not_connected" - no OAuth/API
// integration to any of these exists anywhere in the codebase yet.
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import type { Prisma } from '../../generated/prisma/client'
import { AdminPrincipal, RegionRegistryService } from '../../platform'
import type { TaxBreakdownLineView } from '../../pos/bills'
import { setTenantContext } from '../menu/tenant-context'
import { resolveCurrentPrice } from '../menu/pricing'
import { pinStatus } from '../staff/staff.service'
import { toCsv } from './csv'
import {
  ExportDestinationView,
  ListPaymentsQueryDto,
  PaymentCreditNoteRow,
  PaymentRow,
  PaymentsFilterDto,
  PaymentsListResult,
  PaymentsTotals,
  ReportCatalogueEntry,
} from './reports.dtos'

const PENDING_ON_POS_MESSAGE = 'Available once POS Core Loop is live'

// One entry per named report type from the SPEC/PRD (CAP-9). The two with
// hasData:true are backed by real tenant tables today; the rest depend on
// transactional order/bill data that doesn't exist yet.
const REPORT_CATALOGUE: ReportCatalogueEntry[] = [
  { key: 'sales-summary', name: 'Sales Summary', category: 'sales', hasData: true, message: 'Daily bill counts and totals from your live POS', exportFormats: ['csv'] },
  { key: 'gst-bas', name: 'GST/BAS Report', category: 'financial', hasData: true, message: 'GST collected by rate from your live POS (excludes input tax credits on purchases)', exportFormats: ['csv'] },
  { key: 'payments', name: 'Payments History', category: 'sales', hasData: true, message: 'Finalised bills, tenders, and credit notes from your live POS', exportFormats: ['csv'] },
  { key: 'menu-catalogue', name: 'Menu Catalogue', category: 'menu', hasData: true, message: 'Current categories, items, and prices from your live menu', exportFormats: ['csv'] },
  { key: 'menu-engineering', name: 'Menu Engineering', category: 'menu', hasData: false, message: PENDING_ON_POS_MESSAGE, exportFormats: [] },
  { key: 'operations-summary', name: 'Operations Summary', category: 'operations', hasData: true, message: 'Daily order volume by source, discounts, and voids from your live POS', exportFormats: ['csv'] },
  { key: 'inventory-summary', name: 'Inventory Summary', category: 'inventory', hasData: false, message: PENDING_ON_POS_MESSAGE, exportFormats: [] },
  { key: 'staff-roster', name: 'Staff Roster', category: 'labour', hasData: true, message: 'Current staff and their assigned roles', exportFormats: ['csv'] },
  { key: 'labour-cost', name: 'Labour Cost', category: 'labour', hasData: false, message: PENDING_ON_POS_MESSAGE, exportFormats: [] },
]

const EXPORT_DESTINATIONS: ExportDestinationView[] = [
  { key: 'tally', name: 'Tally', status: 'not_connected' },
  { key: 'xero', name: 'Xero', status: 'not_connected' },
  { key: 'myob', name: 'MYOB', status: 'not_connected' },
  { key: 'zoho', name: 'Zoho Books', status: 'not_connected' },
  { key: 'quickbooks', name: 'QuickBooks', status: 'not_connected' },
]

function formatMinor(minor: bigint): string {
  return (Number(minor) / 100).toFixed(2)
}

// Buckets sales-summary/operations-summary rows by calendar day (UTC, same
// as every other timestamp these reports read) - a prototype-simple choice,
// not timezone-aware to the outlet's own locale.
function dateKey(finalizedAt: Date): string {
  return finalizedAt.toISOString().slice(0, 10)
}

// Both exports currently only produce CSV (see each catalogue entry's
// exportFormats) - a bad/missing format is a 400, not a silent fallback.
function assertCsvFormat(format: string): void {
  if (format !== 'csv') {
    throw new BadRequestException({ code: 'validation_failed', message: 'format must be csv' })
  }
}

const PAYMENTS_LIMIT_DEFAULT = 50
const PAYMENTS_LIMIT_MAX = 200

// Keyset cursor on (finalizedAt, id) - same base64url-JSON convention as
// ops/dlq's cursor (that one is private to its own file, so this is a small
// local copy rather than a cross-realm import).
interface PaymentsCursor {
  finalizedAt: string
  id: string
}

function encodePaymentsCursor(cursor: PaymentsCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodePaymentsCursor(raw: string): PaymentsCursor {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString())
    if (typeof parsed === 'object' && parsed !== null) {
      const { finalizedAt, id } = parsed as Partial<PaymentsCursor>
      if (typeof finalizedAt === 'string' && typeof id === 'string') return { finalizedAt, id }
    }
  } catch {
    // fall through
  }
  throw new BadRequestException({ code: 'validation_failed', message: 'cursor is not valid' })
}

// limit stays a string on the DTO (see reports.dtos.ts's PaymentsFilterDto
// comment - no `transform: true` on the global ValidationPipe), so its
// integer-range check happens here by hand, same as ops/dlq.
function parsePaymentsLimit(raw: string | undefined): number {
  if (raw === undefined) return PAYMENTS_LIMIT_DEFAULT
  const limit = Number(raw)
  if (!Number.isInteger(limit) || limit < 1 || limit > PAYMENTS_LIMIT_MAX) {
    throw new BadRequestException({ code: 'validation_failed', message: `limit must be an integer between 1 and ${PAYMENTS_LIMIT_MAX}` })
  }
  return limit
}

function parsePaymentsDateRange(filter: PaymentsFilterDto): { from: Date | undefined; to: Date | undefined } {
  return { from: filter.from ? new Date(filter.from) : undefined, to: filter.to ? new Date(filter.to) : undefined }
}

// Shared by the paginated list and its whole-range totals, and by the CSV
// export - one WHERE, three readers. tenantId always comes from the
// caller's own session (AD-5); outletId, once asserted to belong to that
// tenant, narrows it further.
function paymentsWhere(tenantId: string, filter: PaymentsFilterDto): Prisma.BillWhereInput {
  const { from, to } = parsePaymentsDateRange(filter)
  return {
    tenantId,
    status: 'finalized',
    ...(filter.outletId && { outletId: filter.outletId }),
    ...((from || to) && { finalizedAt: { ...(from && { gte: from }), ...(to && { lte: to }) } }),
  }
}

const PAYMENTS_INCLUDE = {
  outlet: { select: { name: true } },
  order: { select: { source: true, tokenNumber: true, table: { select: { label: true } } } },
  finalizedByStaff: { select: { name: true } },
  tenders: { orderBy: { createdAt: 'asc' as const } },
  creditNotes: { orderBy: { createdAt: 'asc' as const } },
} satisfies Prisma.BillInclude
type BillWithPaymentsInclude = Prisma.BillGetPayload<{ include: typeof PAYMENTS_INCLUDE }>

// Issue #103: the same pricesIncludeTax-aware total bill-core.ts's (private)
// computeTotalMinor derives - AU's subtotalMinor is already tax-inclusive
// (adding taxMinor again would double-charge GST), IN's is not. Duplicated
// here rather than exported/shared, same posture as bills.service.ts's own
// toCreditNoteView, which re-derives the sibling credit-note formula below
// rather than importing it.
function computeTotalMinor(subtotalMinor: bigint, taxMinor: bigint, discountMinor: bigint, pricesIncludeTax: boolean): bigint {
  return pricesIncludeTax ? subtotalMinor - discountMinor : subtotalMinor + taxMinor - discountMinor
}

// The tax_breakdown JSONB column's on-disk shape is { lines, notes } (see
// bill-core.ts's StoredTaxBreakdown) - this report only ever surfaces the
// lines. [] for a bill that predates the column, same "never null" posture
// PaymentRow.taxBreakdown documents.
function readTaxBreakdownLines(taxBreakdown: Prisma.JsonValue | null): TaxBreakdownLineView[] {
  const stored = taxBreakdown as { lines?: TaxBreakdownLineView[] } | null
  return stored?.lines ?? []
}

function toCreditNoteRow(note: BillWithPaymentsInclude['creditNotes'][number], pricesIncludeTax: boolean): PaymentCreditNoteRow {
  // CreditNote has no single amountMinor column, and pricesIncludeTax comes
  // from the originating Bill, not CreditNote itself - same formula as
  // bill-core.ts's buildInvoiceView and bills.service.ts's toCreditNoteView.
  const amountMinor = pricesIncludeTax ? note.subtotalMinor : note.subtotalMinor + note.taxMinor
  return { id: note.id, amountMinor: Number(amountMinor), reason: note.reason, createdAt: note.createdAt.toISOString() }
}

function toPaymentRow(bill: BillWithPaymentsInclude): PaymentRow {
  const discountMinor = bill.discountMinor ?? 0n
  return {
    billId: bill.id,
    // Non-null: paymentsWhere() only ever selects status:'finalized' bills,
    // and commitFinalize() (pos/bills/bill-core.ts) sets billNumber in the
    // same write that flips status to 'finalized'.
    billNumber: bill.billNumber as number,
    finalizedAt: (bill.finalizedAt as Date).toISOString(),
    outletId: bill.outletId,
    outletName: bill.outlet.name,
    orderId: bill.orderId,
    source: bill.order.source,
    tableLabel: bill.order.table?.label ?? null,
    tokenNumber: bill.order.tokenNumber,
    cashierName: bill.finalizedByStaff?.name ?? null,
    subtotalMinor: Number(bill.subtotalMinor),
    discountMinor: bill.discountMinor === null ? null : Number(bill.discountMinor),
    discountReason: bill.discountReason,
    taxMinor: Number(bill.taxMinor),
    taxBreakdown: readTaxBreakdownLines(bill.taxBreakdown),
    totalMinor: Number(computeTotalMinor(bill.subtotalMinor, bill.taxMinor, discountMinor, bill.pricesIncludeTax)),
    tenders: bill.tenders.map((t) => ({ method: t.method, amountMinor: Number(t.amountMinor), createdAt: t.createdAt.toISOString() })),
    creditNotes: bill.creditNotes.map((n) => toCreditNoteRow(n, bill.pricesIncludeTax)),
  }
}

@Injectable()
export class ReportsService {
  constructor(private readonly registry: RegionRegistryService) {}

  // Tenant-agnostic report definitions - no DB read, same list for every
  // caller (the guard already requires a valid owner session to reach it).
  catalogue(): ReportCatalogueEntry[] {
    return REPORT_CATALOGUE
  }

  exportDestinations(): ExportDestinationView[] {
    return EXPORT_DESTINATIONS
  }

  // Real CSV of the live menu: category, item, short name, variant (if any),
  // current price, currency, and 86 status. "Current price" uses the same
  // resolution rule as CAP-4's live read (menu/pricing.ts), taken for the
  // dine-in channel with no outlet override, since a report needs one
  // representative price per row rather than a per-channel/per-outlet
  // matrix. An item/variant with no priced row yet exports an empty price
  // rather than a fabricated one.
  async exportMenuCatalogueCsv(owner: AdminPrincipal, format: string): Promise<string> {
    assertCsvFormat(format)
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const items = await tx.menuItem.findMany({
        where: { tenantId: owner.tenantId },
        include: { category: true, variants: { orderBy: { sortOrder: 'asc' } } },
        orderBy: [{ category: { sortOrder: 'asc' } }, { name: 'asc' }],
      })

      const rows: string[][] = []
      for (const item of items) {
        const lines: { id: string | null; name: string | null }[] = item.variants.length > 0 ? item.variants.map((v) => ({ id: v.id, name: v.name })) : [{ id: null, name: null }]
        for (const line of lines) {
          const price = await resolveCurrentPrice(tx, { tenantId: owner.tenantId, itemId: item.id, variantId: line.id, channel: 'dine_in', outletId: null })
          rows.push([item.category.name, item.name, item.shortName, line.name ?? '', price ? formatMinor(price.priceMinor) : '', price ? price.currency : '', item.available ? 'yes' : 'no'])
        }
      }

      return toCsv(['category', 'item', 'short_name', 'variant', 'price', 'currency', 'available'], rows)
    })
  }

  // Real CSV of current staff: name, email, assigned role, PIN status.
  async exportStaffRosterCsv(owner: AdminPrincipal, format: string): Promise<string> {
    assertCsvFormat(format)
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const staff = await tx.staffUser.findMany({
        where: { tenantId: owner.tenantId },
        include: { role: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      })
      const rows = staff.map((s) => [s.name, s.email ?? '', s.role.name, pinStatus(s)])
      return toCsv(['name', 'email', 'role', 'pin_status'], rows)
    })
  }

  // Issue #152: one row per (day, outlet) across every finalised bill ever
  // - no filters, same whole-history posture as the menu/staff exports
  // above (the catalogue card has no date/outlet picker).
  async exportSalesSummaryCsv(owner: AdminPrincipal, format: string): Promise<string> {
    assertCsvFormat(format)
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const bills = await tx.bill.findMany({
        where: { tenantId: owner.tenantId, status: 'finalized' },
        select: { finalizedAt: true, subtotalMinor: true, discountMinor: true, taxMinor: true, pricesIncludeTax: true, outlet: { select: { name: true } } },
        orderBy: [{ finalizedAt: 'asc' }],
      })

      interface Bucket {
        outlet: string
        bills: number
        subtotalMinor: bigint
        discountMinor: bigint
        taxMinor: bigint
        totalMinor: bigint
      }
      const buckets = new Map<string, Bucket>()
      for (const bill of bills) {
        const date = dateKey(bill.finalizedAt as Date)
        const key = `${date}|${bill.outlet.name}`
        const discount = bill.discountMinor ?? 0n
        const bucket = buckets.get(key) ?? { outlet: bill.outlet.name, bills: 0, subtotalMinor: 0n, discountMinor: 0n, taxMinor: 0n, totalMinor: 0n }
        bucket.bills += 1
        bucket.subtotalMinor += bill.subtotalMinor
        bucket.discountMinor += discount
        bucket.taxMinor += bill.taxMinor
        bucket.totalMinor += computeTotalMinor(bill.subtotalMinor, bill.taxMinor, discount, bill.pricesIncludeTax)
        buckets.set(key, bucket)
      }

      const rows = [...buckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, b]) => [key.split('|')[0], b.outlet, b.bills.toString(), formatMinor(b.subtotalMinor), formatMinor(b.discountMinor), formatMinor(b.taxMinor), formatMinor(b.totalMinor)])

      return toCsv(['date', 'outlet', 'bills', 'subtotal', 'discount', 'tax', 'total'], rows)
    })
  }

  // Issue #152: one row per (day, outlet) - order volume by source
  // (pos/qr/kiosk), how many bills carried a discount and for how much, and
  // how many credit notes (voids/refunds) were issued against that day's
  // bills. Same whole-history, no-filter posture as exportSalesSummaryCsv.
  async exportOperationsSummaryCsv(owner: AdminPrincipal, format: string): Promise<string> {
    assertCsvFormat(format)
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const bills = await tx.bill.findMany({
        where: { tenantId: owner.tenantId, status: 'finalized' },
        select: {
          id: true,
          finalizedAt: true,
          discountMinor: true,
          pricesIncludeTax: true,
          outlet: { select: { name: true } },
          order: { select: { source: true } },
        },
        orderBy: [{ finalizedAt: 'asc' }],
      })

      const pricesIncludeTaxByBillId = new Map(bills.map((b) => [b.id, b.pricesIncludeTax]))
      const creditNotes = await tx.creditNote.findMany({
        where: { originalBillId: { in: bills.map((b) => b.id) } },
        select: { originalBillId: true, subtotalMinor: true, taxMinor: true },
      })
      const creditByBill = new Map<string, { count: number; refundedMinor: bigint }>()
      for (const note of creditNotes) {
        // Same per-bill pricesIncludeTax formula as totalsFor()'s refundedMinor above.
        const pricesIncludeTax = pricesIncludeTaxByBillId.get(note.originalBillId) ?? false
        const amount = pricesIncludeTax ? note.subtotalMinor : note.subtotalMinor + note.taxMinor
        const entry = creditByBill.get(note.originalBillId) ?? { count: 0, refundedMinor: 0n }
        entry.count += 1
        entry.refundedMinor += amount
        creditByBill.set(note.originalBillId, entry)
      }

      interface Bucket {
        outlet: string
        orders: number
        pos: number
        qr: number
        kiosk: number
        discountedBills: number
        discountMinor: bigint
        creditNotes: number
        refundedMinor: bigint
      }
      const buckets = new Map<string, Bucket>()
      for (const bill of bills) {
        const date = dateKey(bill.finalizedAt as Date)
        const key = `${date}|${bill.outlet.name}`
        const bucket = buckets.get(key) ?? { outlet: bill.outlet.name, orders: 0, pos: 0, qr: 0, kiosk: 0, discountedBills: 0, discountMinor: 0n, creditNotes: 0, refundedMinor: 0n }
        bucket.orders += 1
        if (bill.order.source === 'pos') bucket.pos += 1
        else if (bill.order.source === 'qr') bucket.qr += 1
        else bucket.kiosk += 1
        if (bill.discountMinor && bill.discountMinor > 0n) {
          bucket.discountedBills += 1
          bucket.discountMinor += bill.discountMinor
        }
        const credit = creditByBill.get(bill.id)
        if (credit) {
          bucket.creditNotes += credit.count
          bucket.refundedMinor += credit.refundedMinor
        }
        buckets.set(key, bucket)
      }

      const rows = [...buckets.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, b]) => [
          key.split('|')[0],
          b.outlet,
          b.orders.toString(),
          b.pos.toString(),
          b.qr.toString(),
          b.kiosk.toString(),
          b.discountedBills.toString(),
          formatMinor(b.discountMinor),
          b.creditNotes.toString(),
          formatMinor(b.refundedMinor),
        ])

      return toCsv(['date', 'outlet', 'orders', 'pos', 'qr', 'kiosk', 'discounted_bills', 'discount_total', 'credit_notes', 'refunded_total'], rows)
    })
  }

  // Issue #152: GST collected by (outlet, tax label, rate) from each bill's
  // own taxBreakdown snapshot (issue #103) - "collected" only, not a filed
  // BAS return, since there's no purchase/expense model to source input tax
  // credits from (see the file header comment above and the catalogue
  // entry's message).
  async exportGstBasCsv(owner: AdminPrincipal, format: string): Promise<string> {
    assertCsvFormat(format)
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const bills = await tx.bill.findMany({
        where: { tenantId: owner.tenantId, status: 'finalized' },
        select: { taxBreakdown: true, outlet: { select: { name: true } } },
        orderBy: [{ finalizedAt: 'asc' }],
      })

      interface Bucket {
        outlet: string
        label: string
        ratePercent: number
        bills: number
        taxMinor: bigint
      }
      const buckets = new Map<string, Bucket>()
      for (const bill of bills) {
        const lines = readTaxBreakdownLines(bill.taxBreakdown)
        const seenThisBill = new Set<string>()
        for (const line of lines) {
          const key = `${bill.outlet.name}|${line.label}|${line.ratePercent}`
          const bucket = buckets.get(key) ?? { outlet: bill.outlet.name, label: line.label, ratePercent: line.ratePercent, bills: 0, taxMinor: 0n }
          bucket.taxMinor += BigInt(Math.round(line.amountMinor))
          if (!seenThisBill.has(key)) {
            bucket.bills += 1
            seenThisBill.add(key)
          }
          buckets.set(key, bucket)
        }
      }

      const rows = [...buckets.values()]
        .sort((a, b) => a.outlet.localeCompare(b.outlet) || a.label.localeCompare(b.label))
        .map((b) => [b.outlet, b.label, b.ratePercent.toString(), b.bills.toString(), formatMinor(b.taxMinor)])

      return toCsv(['outlet', 'tax_label', 'rate_percent', 'bills', 'tax_collected'], rows)
    })
  }

  private async assertOutlet(tx: Prisma.TransactionClient, tenantId: string, outletId: string): Promise<void> {
    const outlet = await tx.outlet.findUnique({ where: { id: outletId } })
    if (!outlet || outlet.tenantId !== tenantId) {
      throw new NotFoundException({ code: 'not_found', message: 'No such outlet' })
    }
  }

  // totalMinor/refundedMinor can't be a plain _sum aggregate: each bill's
  // (and each of its credit notes') contribution depends on that bill's own
  // pricesIncludeTax (computeTotalMinor above), and Prisma can't group a
  // CreditNote aggregate by its related Bill's column. So this pulls the
  // scalar columns needed for that per-bill formula and reduces them in JS -
  // the same "no cap on range size" posture exportPaymentsCsv already has.
  private async totalsFor(tx: Prisma.TransactionClient, where: Prisma.BillWhereInput): Promise<PaymentsTotals> {
    const bills = await tx.bill.findMany({ where, select: { id: true, subtotalMinor: true, discountMinor: true, taxMinor: true, pricesIncludeTax: true } })
    const billIds = bills.map((b) => b.id)
    const pricesIncludeTaxByBillId = new Map(bills.map((b) => [b.id, b.pricesIncludeTax]))

    const [tenderAgg, creditNotes] = await Promise.all([
      tx.tender.aggregate({ where: { billId: { in: billIds } }, _sum: { amountMinor: true } }),
      tx.creditNote.findMany({ where: { originalBillId: { in: billIds } }, select: { subtotalMinor: true, taxMinor: true, originalBillId: true } }),
    ])

    let subtotalMinor = 0n
    let discountMinor = 0n
    let taxMinor = 0n
    let totalMinor = 0n
    for (const bill of bills) {
      const billDiscount = bill.discountMinor ?? 0n
      subtotalMinor += bill.subtotalMinor
      discountMinor += billDiscount
      taxMinor += bill.taxMinor
      totalMinor += computeTotalMinor(bill.subtotalMinor, bill.taxMinor, billDiscount, bill.pricesIncludeTax)
    }

    let refundedMinor = 0n
    for (const note of creditNotes) {
      const pricesIncludeTax = pricesIncludeTaxByBillId.get(note.originalBillId) ?? false
      refundedMinor += pricesIncludeTax ? note.subtotalMinor : note.subtotalMinor + note.taxMinor
    }

    return {
      count: bills.length,
      subtotalMinor: Number(subtotalMinor),
      discountMinor: Number(discountMinor),
      taxMinor: Number(taxMinor),
      totalMinor: Number(totalMinor),
      tenderedMinor: Number(tenderAgg._sum.amountMinor ?? 0n),
      refundedMinor: Number(refundedMinor),
    }
  }

  /**
   * Issue #104: finalised bills only, newest finalizedAt first, keyset-
   * paginated on (finalizedAt, id). `totals` always covers the whole
   * filtered range (every matching bill), never just the returned page -
   * computed by totalsFor() against the same paymentsWhere(), with no
   * cursor/limit applied.
   */
  async listPayments(owner: AdminPrincipal, query: ListPaymentsQueryDto): Promise<PaymentsListResult> {
    const limit = parsePaymentsLimit(query.limit)
    const cursor = query.cursor === undefined || query.cursor === '' ? undefined : decodePaymentsCursor(query.cursor)

    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      if (query.outletId) await this.assertOutlet(tx, owner.tenantId, query.outletId)

      const where = paymentsWhere(owner.tenantId, query)
      const pageWhere: Prisma.BillWhereInput = cursor
        ? { ...where, OR: [{ finalizedAt: { lt: new Date(cursor.finalizedAt) } }, { finalizedAt: new Date(cursor.finalizedAt), id: { lt: cursor.id } }] }
        : where

      const [rows, totals] = await Promise.all([
        tx.bill.findMany({ where: pageWhere, orderBy: [{ finalizedAt: 'desc' }, { id: 'desc' }], take: limit + 1, include: PAYMENTS_INCLUDE }),
        this.totalsFor(tx, where),
      ])

      const page = rows.slice(0, limit)
      const last = page[page.length - 1]
      const nextCursor = rows.length > limit && last?.finalizedAt ? encodePaymentsCursor({ finalizedAt: last.finalizedAt.toISOString(), id: last.id }) : null

      return { items: page.map(toPaymentRow), nextCursor, totals }
    })
  }

  // Same filters as listPayments, no pagination - one row per bill, tenders
  // and credit notes flattened into "method=amount;method=amount" cells so
  // a variable number of either never needs a variable number of columns.
  async exportPaymentsCsv(owner: AdminPrincipal, filter: PaymentsFilterDto): Promise<string> {
    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      if (filter.outletId) await this.assertOutlet(tx, owner.tenantId, filter.outletId)

      const where = paymentsWhere(owner.tenantId, filter)
      const bills = await tx.bill.findMany({ where, orderBy: [{ finalizedAt: 'desc' }, { id: 'desc' }], include: PAYMENTS_INCLUDE })

      const rows = bills.map((bill) => {
        const row = toPaymentRow(bill)
        const tenders = row.tenders.map((t) => `${t.method}=${formatMinor(BigInt(t.amountMinor))}`).join(';')
        const creditNotes = row.creditNotes.map((c) => `${c.reason}=${formatMinor(BigInt(c.amountMinor))}`).join(';')
        return [
          row.billNumber.toString(),
          row.finalizedAt,
          row.outletName,
          row.source,
          row.tableLabel ?? '',
          row.tokenNumber === null ? '' : row.tokenNumber.toString(),
          row.cashierName ?? '',
          formatMinor(BigInt(row.subtotalMinor)),
          formatMinor(BigInt(row.discountMinor ?? 0)),
          row.discountReason ?? '',
          formatMinor(BigInt(row.taxMinor)),
          formatMinor(BigInt(row.totalMinor)),
          tenders,
          creditNotes,
        ]
      })

      return toCsv(
        ['bill_number', 'finalized_at', 'outlet', 'source', 'table', 'token_number', 'cashier', 'subtotal', 'discount', 'discount_reason', 'tax', 'total', 'tenders', 'credit_notes'],
        rows,
      )
    })
  }
}
