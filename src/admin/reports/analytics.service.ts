// Issue #152: loads the rows analytics.ts turns into the five owner reports
// (and the dashboard's net sales today), and writes each report as CSV.
// Every report reads one outlet - its timezone buckets the series - over an
// explicit [from, to] range, capped at MAX_RANGE_DAYS so one request can't
// scan years of bills.
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import type { Prisma } from '../../generated/prisma/client'
import { AdminPrincipal, RegionRegistryService } from '../../platform'
import { setTenantContext } from '../menu/tenant-context'
import {
  currencyForCountry,
  gstBas,
  menuEngineering,
  operations,
  salesSummary,
  seriesBuckets,
  zReport,
  type BillFact,
  type CreditNoteFact,
  type GstBasView,
  type MenuEngineeringView,
  type MethodTotal,
  type OperationsView,
  type Priced,
  type SalesSummaryView,
  type ZReportView,
} from './analytics'
import { toCsv } from './csv'
import type { ReportRangeDto } from './reports.dtos'

const MAX_RANGE_DAYS = 366
const DAY_MS = 86_400_000

export type AnalyticsReportKey = 'sales-summary' | 'gst-bas' | 'z-report' | 'menu-engineering' | 'operations-summary'

interface ReportScope {
  tenantId: string
  outletId: string
  timezone: string
  country: string
  currency: string
  from: Date
  to: Date
}

const BILL_FACT_SELECT = {
  finalizedAt: true,
  subtotalMinor: true,
  taxMinor: true,
  discountMinor: true,
  pricesIncludeTax: true,
  taxBreakdown: true,
  order: { select: { source: true, tableId: true, createdAt: true } },
  tenders: { select: { method: true, amountMinor: true } },
} satisfies Prisma.BillSelect

/** Finalised bills at one outlet whose finalizedAt falls in [from, to]. */
export async function loadBillFacts(tx: Prisma.TransactionClient, tenantId: string, outletId: string, from: Date, to: Date): Promise<BillFact[]> {
  const bills = await tx.bill.findMany({ where: { tenantId, outletId, status: 'finalized', finalizedAt: { gte: from, lte: to } }, select: BILL_FACT_SELECT })
  return bills.map((bill) => ({
    // Non-null: only finalized bills are selected, and finalize sets finalizedAt in the same write.
    finalizedAt: bill.finalizedAt as Date,
    subtotalMinor: bill.subtotalMinor,
    taxMinor: bill.taxMinor,
    discountMinor: bill.discountMinor,
    pricesIncludeTax: bill.pricesIncludeTax,
    taxBreakdown: bill.taxBreakdown,
    source: bill.order.source,
    tableId: bill.order.tableId,
    orderCreatedAt: bill.order.createdAt,
    tenders: bill.tenders,
  }))
}

/** Credit notes issued in [from, to] against one outlet's bills. */
export async function loadCreditNoteFacts(tx: Prisma.TransactionClient, tenantId: string, outletId: string, from: Date, to: Date): Promise<CreditNoteFact[]> {
  const notes = await tx.creditNote.findMany({
    where: { tenantId, createdAt: { gte: from, lte: to }, originalBill: { is: { outletId } } },
    select: { subtotalMinor: true, taxMinor: true, originalBill: { select: { pricesIncludeTax: true } } },
  })
  return notes.map((note) => ({ subtotalMinor: note.subtotalMinor, taxMinor: note.taxMinor, pricesIncludeTax: note.originalBill.pricesIncludeTax }))
}

function money(minor: number | null): string {
  return minor === null ? '' : (minor / 100).toFixed(2)
}

function optional(value: number | null): string {
  return value === null ? '' : String(value)
}

function tendersCell(byMethod: readonly MethodTotal[]): string {
  return byMethod.map((m) => `${m.method}=${money(m.amountMinor)}`).join(';')
}

@Injectable()
export class ReportAnalyticsService {
  constructor(private readonly registry: RegionRegistryService) {}

  salesSummary(owner: AdminPrincipal, query: ReportRangeDto): Promise<Priced<SalesSummaryView>> {
    return this.inScope(owner, query, async (tx, scope) => {
      const [bills, creditNotes] = await Promise.all([
        loadBillFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
        loadCreditNoteFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
      ])
      return { currency: scope.currency, ...salesSummary(bills, creditNotes, seriesBuckets(scope.from, scope.to, scope.timezone), scope.timezone) }
    })
  }

  gstBas(owner: AdminPrincipal, query: ReportRangeDto): Promise<Priced<GstBasView>> {
    return this.inScope(owner, query, async (tx, scope) => {
      const [bills, creditNotes] = await Promise.all([
        loadBillFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
        loadCreditNoteFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
      ])
      return { currency: scope.currency, ...gstBas(bills, creditNotes, scope.country) }
    })
  }

  /** Shifts opened in the range, each with the bills finalised while it was open. */
  zReport(owner: AdminPrincipal, query: ReportRangeDto): Promise<Priced<ZReportView>> {
    return this.inScope(owner, query, async (tx, scope) => {
      const shifts = await tx.shift.findMany({
        where: { tenantId: scope.tenantId, outletId: scope.outletId, openedAt: { gte: scope.from, lte: scope.to } },
        orderBy: { openedAt: 'asc' },
        include: {
          openedByStaff: { select: { name: true } },
          closedByStaff: { select: { name: true } },
          cashMovements: { select: { type: true, amountMinor: true } },
        },
      })
      const now = new Date()
      const first = shifts[0]
      const lastEnd = new Date(Math.max(...shifts.map((shift) => (shift.closedAt ?? now).getTime())))
      const bills = first ? await loadBillFacts(tx, scope.tenantId, scope.outletId, first.openedAt, lastEnd) : []
      const facts = shifts.map((shift) => ({
        id: shift.id,
        openedAt: shift.openedAt,
        closedAt: shift.closedAt,
        openedBy: shift.openedByStaff.name,
        closedBy: shift.closedByStaff?.name ?? null,
        floatMinor: shift.floatMinor,
        expectedMinor: shift.expectedMinor,
        countedMinor: shift.countedMinor,
        overShortMinor: shift.overShortMinor,
        cashMovements: shift.cashMovements,
      }))
      return { currency: scope.currency, ...zReport(facts, bills, now) }
    })
  }

  /** Lines on orders whose bill was finalised in the range. */
  menuEngineering(owner: AdminPrincipal, query: ReportRangeDto): Promise<Priced<MenuEngineeringView>> {
    return this.inScope(owner, query, async (tx, scope) => {
      const lines = await tx.orderLine.findMany({
        where: {
          tenantId: scope.tenantId,
          order: { is: { outletId: scope.outletId, bill: { is: { status: 'finalized', finalizedAt: { gte: scope.from, lte: scope.to } } } } },
        },
        select: {
          itemId: true,
          quantity: true,
          unitPriceMinor: true,
          item: { select: { name: true, category: { select: { name: true } } } },
          modifiers: { select: { priceMinor: true } },
        },
      })
      const facts = lines.map((line) => ({
        itemId: line.itemId,
        itemName: line.item.name,
        categoryName: line.item.category.name,
        quantity: line.quantity,
        unitPriceMinor: line.unitPriceMinor,
        modifierPricesMinor: line.modifiers.map((modifier) => modifier.priceMinor),
      }))
      return { currency: scope.currency, ...menuEngineering(facts) }
    })
  }

  operations(owner: AdminPrincipal, query: ReportRangeDto): Promise<Priced<OperationsView>> {
    return this.inScope(owner, query, async (tx, scope) => {
      const range = { gte: scope.from, lte: scope.to }
      const [bills, creditNotes, tickets, stations, cashMovements] = await Promise.all([
        loadBillFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
        loadCreditNoteFacts(tx, scope.tenantId, scope.outletId, scope.from, scope.to),
        tx.ticket.findMany({ where: { tenantId: scope.tenantId, outletId: scope.outletId, firedAt: range }, select: { stationId: true, firedAt: true, bumpedAt: true, recallCount: true } }),
        tx.station.findMany({ where: { outletId: scope.outletId }, select: { id: true, name: true } }),
        tx.cashMovement.findMany({ where: { tenantId: scope.tenantId, createdAt: range, shift: { is: { outletId: scope.outletId } } }, select: { type: true, amountMinor: true } }),
      ])
      const stationNames = new Map(stations.map((station) => [station.id, station.name]))
      return { currency: scope.currency, ...operations({ tickets, stationNames, bills, creditNotes, cashMovements }) }
    })
  }

  async exportCsv(owner: AdminPrincipal, key: AnalyticsReportKey, query: ReportRangeDto): Promise<string> {
    if (query.format !== 'csv') {
      throw new BadRequestException({ code: 'validation_failed', message: 'format must be csv' })
    }
    switch (key) {
      case 'sales-summary': {
        const report = await this.salesSummary(owner, query)
        return toCsv([report.granularity, 'bills', 'gross'], report.series.map((bucket) => [bucket.key, String(bucket.billCount), money(bucket.grossMinor)]))
      }
      case 'gst-bas': {
        const report = await this.gstBas(owner, query)
        const rows: [string, number][] = [
          ['Sales incl. tax', report.salesInclTaxMinor],
          ['Taxable value', report.taxableMinor],
          ...report.lines.map((line): [string, number] => [`${line.label} ${line.ratePercent}%`, line.taxMinor]),
          ['Tax collected', report.taxMinor],
          ['Refunds incl. tax', report.refundInclTaxMinor],
          ['Tax on refunds', report.refundTaxMinor],
          ['Net sales incl. tax', report.netSalesInclTaxMinor],
          ['Net tax', report.netTaxMinor],
          ...(report.bas
            ? ([
                ['BAS G1 total sales', report.bas.g1Minor],
                ['BAS 1A GST on sales', report.bas.gstOnSales1AMinor],
              ] as [string, number][])
            : []),
        ]
        return toCsv(['line', 'amount'], rows.map(([line, amount]) => [line, money(amount)]))
      }
      case 'z-report': {
        const report = await this.zReport(owner, query)
        return toCsv(
          ['opened_at', 'closed_at', 'opened_by', 'closed_by', 'float', 'expected_cash', 'counted_cash', 'over_short', 'paid_out', 'bank_drop', 'bills', 'takings', 'tenders'],
          report.shifts.map((shift) => [
            shift.openedAt,
            shift.closedAt ?? '',
            shift.openedBy,
            shift.closedBy ?? '',
            money(shift.floatMinor),
            money(shift.expectedMinor),
            money(shift.countedMinor),
            money(shift.overShortMinor),
            money(shift.paidOutMinor),
            money(shift.bankDropMinor),
            String(shift.billCount),
            money(shift.takingsMinor),
            tendersCell(shift.byMethod),
          ]),
        )
      }
      case 'menu-engineering': {
        const report = await this.menuEngineering(owner, query)
        return toCsv(
          ['item', 'category', 'quantity', 'revenue', 'mix_percent', 'revenue_percent', 'popularity'],
          report.items.map((item) => [item.name, item.category, String(item.quantity), money(item.revenueMinor), String(item.mixPercent), String(item.revenuePercent), item.popularity]),
        )
      }
      case 'operations-summary': {
        const report = await this.operations(owner, query)
        return toCsv(
          ['station', 'tickets', 'bumped', 'avg_seconds', 'p90_seconds', 'recalls'],
          [report.kitchen, ...report.stations].map((s) => [s.station, String(s.ticketCount), String(s.bumpedCount), optional(s.averageSeconds), optional(s.p90Seconds), String(s.recalls)]),
        )
      }
    }
  }

  private inScope<T>(owner: AdminPrincipal, query: ReportRangeDto, read: (tx: Prisma.TransactionClient, scope: ReportScope) => Promise<T>): Promise<T> {
    const from = new Date(query.from)
    const to = new Date(query.to)
    const spanMs = to.getTime() - from.getTime()
    if (!(spanMs > 0) || spanMs > MAX_RANGE_DAYS * DAY_MS) {
      throw new BadRequestException({ code: 'validation_failed', message: `to must be after from, and at most ${MAX_RANGE_DAYS} days later` })
    }

    const plane = this.registry.planeFor(this.registry.homeRegion())
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, owner.tenantId)
      const [outlet, tenant] = await Promise.all([
        tx.outlet.findUnique({ where: { id: query.outletId } }),
        tx.tenant.findUnique({ where: { id: owner.tenantId }, select: { country: true } }),
      ])
      if (!outlet || outlet.tenantId !== owner.tenantId || !tenant) {
        throw new NotFoundException({ code: 'not_found', message: 'No such outlet' })
      }
      return read(tx, {
        tenantId: owner.tenantId,
        outletId: outlet.id,
        timezone: outlet.timezone,
        country: tenant.country,
        currency: currencyForCountry(tenant.country),
        from,
        to,
      })
    })
  }
}
