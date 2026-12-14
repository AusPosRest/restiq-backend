// Pure owner-report maths (issue #152): Sales Summary, GST/BAS, the
// end-of-day Z report, Menu Engineering, Operations, and the dashboard's
// "net sales today". Free of Prisma calls so every figure is unit-tested
// from plain rows (analytics.spec.ts); analytics.service.ts only loads them.
//
// Money rules, shared with the Payments report (reports.service.ts):
//  - a bill's total is pricesIncludeTax-aware (computeTotalMinor): AU's
//    subtotal already includes GST, IN's does not;
//  - a refund is a credit note worth its subtotal (+ tax when prices exclude
//    tax), and it counts in the period it was issued, not the period of the
//    bill it reverses - what a tax return and a till count both expect.
import type { Prisma } from '../../generated/prisma/client'
import type { TaxBreakdownLineView } from '../../pos/bills'

const DAY_MS = 86_400_000

/** yyyy-mm-dd for `date` in `timezone` - same one-liner as pos/clock/clock.util.ts, which the pos barrel doesn't export. */
function localDateKey(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

// Issue #103: the same pricesIncludeTax-aware total bill-core.ts's (private)
// computeTotalMinor derives - AU's subtotalMinor is already tax-inclusive
// (adding taxMinor again would double-charge GST), IN's is not.
export function computeTotalMinor(subtotalMinor: bigint, taxMinor: bigint, discountMinor: bigint, pricesIncludeTax: boolean): bigint {
  return pricesIncludeTax ? subtotalMinor - discountMinor : subtotalMinor + taxMinor - discountMinor
}

// The tax_breakdown JSONB column's on-disk shape is { lines, notes } (see
// bill-core.ts's StoredTaxBreakdown) - reports only ever surface the lines.
// [] for a bill that predates the column.
export function readTaxBreakdownLines(taxBreakdown: Prisma.JsonValue | null): TaxBreakdownLineView[] {
  const stored = taxBreakdown as { lines?: TaxBreakdownLineView[] } | null
  return stored?.lines ?? []
}

/** Same formula as bill-core.ts's buildInvoiceView: pricesIncludeTax comes from the bill the note reverses. */
export function creditNoteAmountMinor(subtotalMinor: bigint, taxMinor: bigint, pricesIncludeTax: boolean): bigint {
  return pricesIncludeTax ? subtotalMinor : subtotalMinor + taxMinor
}

export function currencyForCountry(country: string): string {
  return country === 'IN' ? 'INR' : 'AUD'
}

export type Priced<T> = T & { currency: string }

// --- Rows analytics.service.ts loads.

export interface BillFact {
  finalizedAt: Date
  subtotalMinor: bigint
  taxMinor: bigint
  discountMinor: bigint | null
  pricesIncludeTax: boolean
  taxBreakdown: Prisma.JsonValue | null
  source: 'pos' | 'qr'
  tableId: string | null
  orderCreatedAt: Date
  tenders: { method: string; amountMinor: bigint }[]
}

export interface CreditNoteFact {
  subtotalMinor: bigint
  taxMinor: bigint
  pricesIncludeTax: boolean
}

export interface LineFact {
  itemId: string
  itemName: string
  categoryName: string
  quantity: number
  unitPriceMinor: bigint
  modifierPricesMinor: bigint[]
}

export interface ShiftFact {
  id: string
  openedAt: Date
  closedAt: Date | null
  openedBy: string
  closedBy: string | null
  floatMinor: bigint
  expectedMinor: bigint | null
  countedMinor: bigint | null
  overShortMinor: bigint | null
  cashMovements: CashMovementFact[]
}

export interface CashMovementFact {
  type: 'paid_out' | 'bank_drop'
  amountMinor: bigint
}

export interface TicketFact {
  stationId: string | null
  firedAt: Date
  bumpedAt: Date | null
  recallCount: number
}

// --- Shared helpers.

export interface MethodTotal {
  method: string
  amountMinor: number
}

function billTotalMinor(bill: BillFact): bigint {
  return computeTotalMinor(bill.subtotalMinor, bill.taxMinor, bill.discountMinor ?? 0n, bill.pricesIncludeTax)
}

function sumMinor<T>(rows: readonly T[], amount: (row: T) => bigint): bigint {
  return rows.reduce((sum, row) => sum + amount(row), 0n)
}

function refundMinor(notes: readonly CreditNoteFact[]): bigint {
  return sumMinor(notes, (note) => creditNoteAmountMinor(note.subtotalMinor, note.taxMinor, note.pricesIncludeTax))
}

function nullableNumber(value: bigint | null): number | null {
  return value === null ? null : Number(value)
}

function methodTotals(bills: readonly BillFact[]): MethodTotal[] {
  const totals = new Map<string, bigint>()
  for (const bill of bills) {
    for (const tender of bill.tenders) totals.set(tender.method, (totals.get(tender.method) ?? 0n) + tender.amountMinor)
  }
  return [...totals].map(([method, amount]) => ({ method, amountMinor: Number(amount) })).sort((a, b) => b.amountMinor - a.amountMinor)
}

/** `part` as a percentage of `whole`, to one decimal place; 0 when whole is 0. */
function percentOf(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10
}

function average(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length)
}

/** Nearest-rank percentile; null when there are no values. */
export function percentile(values: readonly number[], p: number): number | null {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? null
}

// --- Outlet-local time.

export type Granularity = 'hour' | 'day'

export interface SeriesBuckets {
  granularity: Granularity
  keys: string[]
}

/** "00".."23": the outlet-local hour `date` falls in. */
export function localHourKey(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(date)
}

/**
 * The instant the outlet-local day containing `instant` began.
 * ponytail: subtracts the local wall-clock time, so it's an hour out on the two DST-change days in zones that have them (not India); step back through Intl offsets if that matters.
 */
export function zonedDayStart(instant: Date, timezone: string): Date {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(instant)
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0)
  const elapsedMs = ((get('hour') * 60 + get('minute')) * 60 + get('second')) * 1000 + instant.getUTCMilliseconds()
  return new Date(instant.getTime() - elapsedMs)
}

/** One outlet-local day -> 24 hourly buckets ("00".."23"); anything longer -> one bucket per local date. */
export function seriesBuckets(from: Date, to: Date, timezone: string): SeriesBuckets {
  const lastDay = localDateKey(to, timezone)
  if (localDateKey(from, timezone) === lastDay) {
    return { granularity: 'hour', keys: Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0')) }
  }
  // Half-day steps can't jump over a date even on a 23-hour DST day.
  const keys: string[] = []
  for (let t = from.getTime(); ; t += DAY_MS / 2) {
    const key = localDateKey(new Date(Math.min(t, to.getTime())), timezone)
    if (keys[keys.length - 1] !== key) keys.push(key)
    if (key === lastDay) return { granularity: 'day', keys }
  }
}

function bucketKey(date: Date, granularity: Granularity, timezone: string): string {
  return granularity === 'hour' ? localHourKey(date, timezone) : localDateKey(date, timezone)
}

// --- Sales Summary (and the dashboard's net sales).

export interface SalesSummaryView {
  billCount: number
  /** What guests were charged: bill totals, after discounts, including tax. */
  grossMinor: number
  discountMinor: number
  taxMinor: number
  refundCount: number
  refundMinor: number
  /** grossMinor less refunds issued in the range. */
  netMinor: number
  averageBillMinor: number
  byMethod: MethodTotal[]
  bySource: { source: 'pos' | 'qr'; billCount: number; grossMinor: number }[]
  granularity: Granularity
  series: { key: string; billCount: number; grossMinor: number }[]
}

export function netSalesMinor(bills: readonly BillFact[], creditNotes: readonly CreditNoteFact[]): number {
  return Number(sumMinor(bills, billTotalMinor) - refundMinor(creditNotes))
}

export function salesSummary(bills: readonly BillFact[], creditNotes: readonly CreditNoteFact[], buckets: SeriesBuckets, timezone: string): SalesSummaryView {
  const series = new Map(buckets.keys.map((key) => [key, { key, billCount: 0, gross: 0n }]))
  for (const bill of bills) {
    const bucket = series.get(bucketKey(bill.finalizedAt, buckets.granularity, timezone))
    if (bucket) {
      bucket.billCount += 1
      bucket.gross += billTotalMinor(bill)
    }
  }

  const gross = sumMinor(bills, billTotalMinor)
  const refunds = refundMinor(creditNotes)
  return {
    billCount: bills.length,
    grossMinor: Number(gross),
    discountMinor: Number(sumMinor(bills, (bill) => bill.discountMinor ?? 0n)),
    taxMinor: Number(sumMinor(bills, (bill) => bill.taxMinor)),
    refundCount: creditNotes.length,
    refundMinor: Number(refunds),
    netMinor: Number(gross - refunds),
    averageBillMinor: bills.length === 0 ? 0 : Math.round(Number(gross) / bills.length),
    byMethod: methodTotals(bills),
    bySource: (['pos', 'qr'] as const).map((source) => {
      const sourceBills = bills.filter((bill) => bill.source === source)
      return { source, billCount: sourceBills.length, grossMinor: Number(sumMinor(sourceBills, billTotalMinor)) }
    }),
    granularity: buckets.granularity,
    series: [...series.values()].map(({ key, billCount, gross: bucketGross }) => ({ key, billCount, grossMinor: Number(bucketGross) })),
  }
}

// --- GST/BAS.

export interface GstBasView {
  country: string
  billCount: number
  salesInclTaxMinor: number
  taxableMinor: number
  taxMinor: number
  lines: { label: string; ratePercent: number; taxMinor: number }[]
  refundInclTaxMinor: number
  refundTaxMinor: number
  netSalesInclTaxMinor: number
  netTaxMinor: number
  /** Australian BAS labels, null elsewhere: G1 total sales incl. GST and 1A GST on sales, both net of refunds issued in the period. */
  bas: { g1Minor: number; gstOnSales1AMinor: number } | null
}

export function gstBas(bills: readonly BillFact[], creditNotes: readonly CreditNoteFact[], country: string): GstBasView {
  const lines = new Map<string, { label: string; ratePercent: number; taxMinor: bigint }>()
  function addLine(label: string, ratePercent: number, amountMinor: bigint) {
    const key = `${label}|${ratePercent}`
    const line = lines.get(key) ?? { label, ratePercent, taxMinor: 0n }
    line.taxMinor += amountMinor
    lines.set(key, line)
  }
  for (const bill of bills) {
    const breakdown = readTaxBreakdownLines(bill.taxBreakdown)
    for (const line of breakdown) addLine(line.label, line.ratePercent, BigInt(line.amountMinor))
    // A bill from before tax_breakdown existed still carries its tax - kept visible, not dropped.
    if (breakdown.length === 0 && bill.taxMinor > 0n) addLine('Tax (not itemised)', 0, bill.taxMinor)
  }

  const salesInclTax = sumMinor(bills, billTotalMinor)
  const tax = sumMinor(bills, (bill) => bill.taxMinor)
  const refundInclTax = refundMinor(creditNotes)
  const refundTax = sumMinor(creditNotes, (note) => note.taxMinor)
  const netSalesInclTax = salesInclTax - refundInclTax
  const netTax = tax - refundTax
  return {
    country,
    billCount: bills.length,
    salesInclTaxMinor: Number(salesInclTax),
    taxableMinor: Number(salesInclTax - tax),
    taxMinor: Number(tax),
    lines: [...lines.values()]
      .sort((a, b) => a.label.localeCompare(b.label) || a.ratePercent - b.ratePercent)
      .map((line) => ({ label: line.label, ratePercent: line.ratePercent, taxMinor: Number(line.taxMinor) })),
    refundInclTaxMinor: Number(refundInclTax),
    refundTaxMinor: Number(refundTax),
    netSalesInclTaxMinor: Number(netSalesInclTax),
    netTaxMinor: Number(netTax),
    bas: country === 'AU' ? { g1Minor: Number(netSalesInclTax), gstOnSales1AMinor: Number(netTax) } : null,
  }
}

// --- End-of-day (Z) report.

export interface ZShiftView {
  shiftId: string
  openedAt: string
  closedAt: string | null
  openedBy: string
  closedBy: string | null
  floatMinor: number
  expectedMinor: number | null
  countedMinor: number | null
  overShortMinor: number | null
  paidOutMinor: number
  bankDropMinor: number
  billCount: number
  takingsMinor: number
  byMethod: MethodTotal[]
}

export interface ZReportView {
  shifts: ZShiftView[]
  totals: { billCount: number; takingsMinor: number; paidOutMinor: number; bankDropMinor: number; overShortMinor: number }
}

/**
 * ponytail: bills carry no shiftId, so a shift's takings are the bills finalised between its open and close (now, while still open).
 * Two overlapping shifts at one outlet would both count the same bill; add Bill.shiftId if outlets start running parallel tills.
 */
export function zReport(shifts: readonly ShiftFact[], bills: readonly BillFact[], now: Date): ZReportView {
  const views: ZShiftView[] = shifts.map((shift) => {
    const start = shift.openedAt.getTime()
    const end = (shift.closedAt ?? now).getTime()
    const shiftBills = bills.filter((bill) => bill.finalizedAt.getTime() >= start && bill.finalizedAt.getTime() <= end)
    const moved = (type: CashMovementFact['type']) => Number(sumMinor(shift.cashMovements.filter((m) => m.type === type), (m) => m.amountMinor))
    return {
      shiftId: shift.id,
      openedAt: shift.openedAt.toISOString(),
      closedAt: shift.closedAt?.toISOString() ?? null,
      openedBy: shift.openedBy,
      closedBy: shift.closedBy,
      floatMinor: Number(shift.floatMinor),
      expectedMinor: nullableNumber(shift.expectedMinor),
      countedMinor: nullableNumber(shift.countedMinor),
      overShortMinor: nullableNumber(shift.overShortMinor),
      paidOutMinor: moved('paid_out'),
      bankDropMinor: moved('bank_drop'),
      billCount: shiftBills.length,
      takingsMinor: Number(sumMinor(shiftBills, billTotalMinor)),
      byMethod: methodTotals(shiftBills),
    }
  })
  const total = (pick: (view: ZShiftView) => number) => views.reduce((sum, view) => sum + pick(view), 0)
  return {
    shifts: views,
    totals: {
      billCount: total((v) => v.billCount),
      takingsMinor: total((v) => v.takingsMinor),
      paidOutMinor: total((v) => v.paidOutMinor),
      bankDropMinor: total((v) => v.bankDropMinor),
      overShortMinor: total((v) => v.overShortMinor ?? 0),
    },
  }
}

// --- Menu Engineering (volume only: items carry no cost, so no margin axis yet).

export interface MenuItemRow {
  itemId: string
  name: string
  category: string
  quantity: number
  revenueMinor: number
  mixPercent: number
  revenuePercent: number
  /** Kasavana-Smith popularity rule: "high" when the item's share of units sold is at least 70% of an even share (100% / item count). */
  popularity: 'high' | 'low'
}

export interface MenuEngineeringView {
  totalQuantity: number
  totalRevenueMinor: number
  lineCount: number
  modifierAttachPercent: number
  popularityThresholdPercent: number
  items: MenuItemRow[]
  categories: { name: string; quantity: number; revenueMinor: number; revenuePercent: number }[]
}

export function menuEngineering(lines: readonly LineFact[]): MenuEngineeringView {
  const items = new Map<string, { itemId: string; name: string; category: string; quantity: number; revenue: bigint }>()
  let linesWithModifiers = 0
  for (const line of lines) {
    // Modifier prices are per unit, same as the line's own unit price (bill-core.ts's subtotal).
    const revenue = BigInt(line.quantity) * (line.unitPriceMinor + line.modifierPricesMinor.reduce((sum, price) => sum + price, 0n))
    const item = items.get(line.itemId) ?? { itemId: line.itemId, name: line.itemName, category: line.categoryName, quantity: 0, revenue: 0n }
    item.quantity += line.quantity
    item.revenue += revenue
    items.set(line.itemId, item)
    if (line.modifierPricesMinor.length > 0) linesWithModifiers += 1
  }

  const rows = [...items.values()]
  const totalQuantity = rows.reduce((sum, row) => sum + row.quantity, 0)
  const totalRevenue = Number(rows.reduce((sum, row) => sum + row.revenue, 0n))
  const threshold = rows.length === 0 ? 0 : (100 / rows.length) * 0.7

  const categories = new Map<string, { name: string; quantity: number; revenue: number }>()
  for (const row of rows) {
    const category = categories.get(row.category) ?? { name: row.category, quantity: 0, revenue: 0 }
    category.quantity += row.quantity
    category.revenue += Number(row.revenue)
    categories.set(row.category, category)
  }

  return {
    totalQuantity,
    totalRevenueMinor: totalRevenue,
    lineCount: lines.length,
    modifierAttachPercent: percentOf(linesWithModifiers, lines.length),
    popularityThresholdPercent: Math.round(threshold * 10) / 10,
    items: rows
      .map((row) => {
        const mix = totalQuantity === 0 ? 0 : (row.quantity / totalQuantity) * 100
        return {
          itemId: row.itemId,
          name: row.name,
          category: row.category,
          quantity: row.quantity,
          revenueMinor: Number(row.revenue),
          mixPercent: Math.round(mix * 10) / 10,
          revenuePercent: percentOf(Number(row.revenue), totalRevenue),
          popularity: mix >= threshold ? ('high' as const) : ('low' as const),
        }
      })
      .sort((a, b) => b.quantity - a.quantity || b.revenueMinor - a.revenueMinor),
    categories: [...categories.values()]
      .sort((a, b) => b.revenue - a.revenue)
      .map((category) => ({ name: category.name, quantity: category.quantity, revenueMinor: category.revenue, revenuePercent: percentOf(category.revenue, totalRevenue) })),
  }
}

// --- Operations.

export interface StationTimes {
  stationId: string | null
  station: string
  ticketCount: number
  bumpedCount: number
  /** Fired -> bumped, over bumped tickets only. */
  averageSeconds: number | null
  p90Seconds: number | null
  recalls: number
}

export interface OperationsView {
  kitchen: StationTimes
  stations: StationTimes[]
  /** Table orders: order opened -> bill finalised. */
  tables: { billCount: number; averageMinutes: number | null; p90Minutes: number | null }
  discounts: { count: number; amountMinor: number }
  refunds: { count: number; amountMinor: number }
  cash: { paidOutCount: number; paidOutMinor: number; bankDropCount: number; bankDropMinor: number }
}

export interface OperationsInput {
  tickets: readonly TicketFact[]
  stationNames: ReadonlyMap<string, string>
  bills: readonly BillFact[]
  creditNotes: readonly CreditNoteFact[]
  cashMovements: readonly CashMovementFact[]
}

function stationTimes(stationId: string | null, station: string, tickets: readonly TicketFact[]): StationTimes {
  const seconds = tickets.flatMap((ticket) => (ticket.bumpedAt ? [Math.round((ticket.bumpedAt.getTime() - ticket.firedAt.getTime()) / 1000)] : []))
  return {
    stationId,
    station,
    ticketCount: tickets.length,
    bumpedCount: seconds.length,
    averageSeconds: average(seconds),
    p90Seconds: percentile(seconds, 90),
    recalls: tickets.reduce((sum, ticket) => sum + ticket.recallCount, 0),
  }
}

export function operations({ tickets, stationNames, bills, creditNotes, cashMovements }: OperationsInput): OperationsView {
  const byStation = new Map<string | null, TicketFact[]>()
  for (const ticket of tickets) {
    const list = byStation.get(ticket.stationId)
    if (list) list.push(ticket)
    else byStation.set(ticket.stationId, [ticket])
  }

  const tableMinutes = bills.flatMap((bill) => (bill.tableId ? [Math.round((bill.finalizedAt.getTime() - bill.orderCreatedAt.getTime()) / 60_000)] : []))
  const discounted = bills.filter((bill) => (bill.discountMinor ?? 0n) > 0n)
  const movements = (type: CashMovementFact['type']) => cashMovements.filter((movement) => movement.type === type)
  const paidOut = movements('paid_out')
  const bankDrops = movements('bank_drop')

  return {
    kitchen: stationTimes(null, 'All stations', tickets),
    stations: [...byStation]
      .map(([stationId, stationTickets]) => stationTimes(stationId, stationId ? (stationNames.get(stationId) ?? 'Removed station') : 'No station', stationTickets))
      .sort((a, b) => b.ticketCount - a.ticketCount),
    tables: { billCount: tableMinutes.length, averageMinutes: average(tableMinutes), p90Minutes: percentile(tableMinutes, 90) },
    discounts: { count: discounted.length, amountMinor: Number(sumMinor(discounted, (bill) => bill.discountMinor ?? 0n)) },
    refunds: { count: creditNotes.length, amountMinor: Number(refundMinor(creditNotes)) },
    cash: {
      paidOutCount: paidOut.length,
      paidOutMinor: Number(sumMinor(paidOut, (m) => m.amountMinor)),
      bankDropCount: bankDrops.length,
      bankDropMinor: Number(sumMinor(bankDrops, (m) => m.amountMinor)),
    },
  }
}
