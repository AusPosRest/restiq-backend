import { describe, expect, it } from 'vitest'
import {
  gstBas,
  localHourKey,
  menuEngineering,
  netSalesMinor,
  operations,
  percentile,
  salesSummary,
  seriesBuckets,
  zonedDayStart,
  zReport,
  type BillFact,
  type ShiftFact,
} from './analytics'

const KOLKATA = 'Asia/Kolkata'

// 06:30Z is 12:00 in Kolkata.
function bill(overrides: Partial<BillFact> = {}): BillFact {
  return {
    finalizedAt: new Date('2026-09-15T06:30:00Z'),
    subtotalMinor: 10000n,
    taxMinor: 500n,
    discountMinor: null,
    pricesIncludeTax: false,
    taxBreakdown: { lines: [{ label: 'CGST', ratePercent: 2.5, amountMinor: 250 }, { label: 'SGST', ratePercent: 2.5, amountMinor: 250 }] },
    source: 'pos',
    tableId: null,
    orderCreatedAt: new Date('2026-09-15T06:00:00Z'),
    tenders: [{ method: 'cash', amountMinor: 10500n }],
    ...overrides,
  }
}

describe('outlet-local time', () => {
  it('reads the hour in the outlet timezone', () => {
    expect(localHourKey(new Date('2026-09-15T06:30:00Z'), KOLKATA)).toBe('12')
  })

  it('finds the outlet-local midnight', () => {
    expect(zonedDayStart(new Date('2026-09-15T06:30:12.345Z'), KOLKATA).toISOString()).toBe('2026-09-14T18:30:00.000Z')
  })

  it('buckets one local day by hour and longer ranges by local date', () => {
    const oneDay = seriesBuckets(new Date('2026-09-14T18:30:00Z'), new Date('2026-09-15T18:29:59.999Z'), KOLKATA)
    expect(oneDay.granularity).toBe('hour')
    expect(oneDay.keys).toHaveLength(24)

    const threeDays = seriesBuckets(new Date('2026-09-13T18:30:00Z'), new Date('2026-09-16T18:29:59.999Z'), KOLKATA)
    expect(threeDays).toEqual({ granularity: 'day', keys: ['2026-09-14', '2026-09-15', '2026-09-16'] })
  })

  it('takes the nearest-rank percentile', () => {
    expect(percentile([100, 10, 20, 30, 40, 50, 60, 70, 80, 90], 90)).toBe(90)
    expect(percentile([], 90)).toBeNull()
  })
})

describe('salesSummary', () => {
  const bills = [
    bill(),
    bill({ source: 'qr', discountMinor: 500n, finalizedAt: new Date('2026-09-15T07:10:00Z'), tenders: [{ method: 'upi_manual', amountMinor: 10000n }] }),
  ]
  const refunds = [{ subtotalMinor: 10000n, taxMinor: 500n, pricesIncludeTax: false }]

  it('adds up totals, refunds, payment mix, source mix and the hourly series', () => {
    const buckets = seriesBuckets(new Date('2026-09-14T18:30:00Z'), new Date('2026-09-15T18:29:59.999Z'), KOLKATA)
    const view = salesSummary(bills, refunds, buckets, KOLKATA)

    expect(view).toMatchObject({
      billCount: 2,
      grossMinor: 20500,
      discountMinor: 500,
      taxMinor: 1000,
      refundCount: 1,
      refundMinor: 10500,
      netMinor: 10000,
      averageBillMinor: 10250,
      byMethod: [
        { method: 'cash', amountMinor: 10500 },
        { method: 'upi_manual', amountMinor: 10000 },
      ],
      bySource: [
        { source: 'pos', billCount: 1, grossMinor: 10500 },
        { source: 'qr', billCount: 1, grossMinor: 10000 },
      ],
      granularity: 'hour',
    })
    expect(view.series.find((b) => b.key === '12')).toEqual({ key: '12', billCount: 2, grossMinor: 20500 })
    expect(view.series.reduce((sum, b) => sum + b.billCount, 0)).toBe(2)
  })

  it('gives the dashboard the same net figure', () => {
    expect(netSalesMinor(bills, refunds)).toBe(10000)
  })
})

describe('gstBas', () => {
  it('fills the Australian BAS labels from tax-inclusive bills, net of refunds', () => {
    const auBill = bill({ pricesIncludeTax: true, subtotalMinor: 11000n, taxMinor: 1000n, taxBreakdown: { lines: [{ label: 'GST', ratePercent: 10, amountMinor: 1000 }] } })
    const view = gstBas([auBill], [{ subtotalMinor: 1100n, taxMinor: 100n, pricesIncludeTax: true }], 'AU')

    expect(view).toEqual({
      country: 'AU',
      billCount: 1,
      salesInclTaxMinor: 11000,
      taxableMinor: 10000,
      taxMinor: 1000,
      lines: [{ label: 'GST', ratePercent: 10, taxMinor: 1000 }],
      refundInclTaxMinor: 1100,
      refundTaxMinor: 100,
      netSalesInclTaxMinor: 9900,
      netTaxMinor: 900,
      bas: { g1Minor: 9900, gstOnSales1AMinor: 900 },
    })
  })

  it('splits Indian tax by line and keeps un-itemised tax visible', () => {
    const view = gstBas([bill(), bill({ taxBreakdown: null })], [], 'IN')
    expect(view.lines).toEqual([
      { label: 'CGST', ratePercent: 2.5, taxMinor: 250 },
      { label: 'SGST', ratePercent: 2.5, taxMinor: 250 },
      { label: 'Tax (not itemised)', ratePercent: 0, taxMinor: 500 },
    ])
    expect(view.taxMinor).toBe(1000)
    expect(view.bas).toBeNull()
  })
})

describe('zReport', () => {
  const shift = (overrides: Partial<ShiftFact>): ShiftFact => ({
    id: 's1',
    openedAt: new Date('2026-09-15T06:00:00Z'),
    closedAt: new Date('2026-09-15T07:00:00Z'),
    openedBy: 'Asha',
    closedBy: 'Asha',
    floatMinor: 50000n,
    expectedMinor: 60500n,
    countedMinor: 60000n,
    overShortMinor: -500n,
    cashMovements: [
      { type: 'paid_out', amountMinor: 200n },
      { type: 'bank_drop', amountMinor: 1000n },
    ],
    ...overrides,
  })

  it("gives each shift the bills finalised while it was open, and an open shift everything up to now", () => {
    const bills = [bill(), bill({ finalizedAt: new Date('2026-09-15T07:10:00Z') })]
    const view = zReport([shift({}), shift({ id: 's2', openedAt: new Date('2026-09-15T07:05:00Z'), closedAt: null, cashMovements: [], overShortMinor: null })], bills, new Date('2026-09-15T08:00:00Z'))

    expect(view.shifts[0]).toMatchObject({ shiftId: 's1', billCount: 1, takingsMinor: 10500, paidOutMinor: 200, bankDropMinor: 1000, overShortMinor: -500 })
    expect(view.shifts[1]).toMatchObject({ shiftId: 's2', closedAt: null, billCount: 1, takingsMinor: 10500 })
    expect(view.totals).toEqual({ billCount: 2, takingsMinor: 21000, paidOutMinor: 200, bankDropMinor: 1000, overShortMinor: -500 })
  })
})

describe('menuEngineering', () => {
  it('ranks items by units, prices modifiers per unit, and flags popularity', () => {
    const view = menuEngineering([
      { itemId: 'a', itemName: 'Dosa', categoryName: 'Mains', quantity: 3, unitPriceMinor: 100n, modifierPricesMinor: [20n] },
      { itemId: 'b', itemName: 'Lassi', categoryName: 'Drinks', quantity: 1, unitPriceMinor: 500n, modifierPricesMinor: [] },
    ])

    expect(view).toMatchObject({ totalQuantity: 4, totalRevenueMinor: 860, lineCount: 2, modifierAttachPercent: 50, popularityThresholdPercent: 35 })
    expect(view.items).toEqual([
      { itemId: 'a', name: 'Dosa', category: 'Mains', quantity: 3, revenueMinor: 360, mixPercent: 75, revenuePercent: 41.9, popularity: 'high' },
      { itemId: 'b', name: 'Lassi', category: 'Drinks', quantity: 1, revenueMinor: 500, mixPercent: 25, revenuePercent: 58.1, popularity: 'low' },
    ])
    expect(view.categories.map((c) => c.name)).toEqual(['Drinks', 'Mains'])
  })
})

describe('operations', () => {
  it('times tickets per station, table visits, discounts, refunds and cash movements', () => {
    const at = (time: string) => new Date(`2026-09-15T${time}:00Z`)
    const view = operations({
      tickets: [
        { stationId: 's1', firedAt: at('06:00'), bumpedAt: at('06:05'), recallCount: 0 },
        { stationId: 's1', firedAt: at('06:10'), bumpedAt: at('06:20'), recallCount: 1 },
        { stationId: 's2', firedAt: at('06:10'), bumpedAt: null, recallCount: 0 },
      ],
      stationNames: new Map([
        ['s1', 'Grill'],
        ['s2', 'Bar'],
      ]),
      bills: [bill({ tableId: 't1' }), bill({ discountMinor: 300n })],
      creditNotes: [{ subtotalMinor: 1000n, taxMinor: 50n, pricesIncludeTax: false }],
      cashMovements: [
        { type: 'paid_out', amountMinor: 200n },
        { type: 'paid_out', amountMinor: 300n },
        { type: 'bank_drop', amountMinor: 5000n },
      ],
    })

    expect(view.stations[0]).toEqual({ stationId: 's1', station: 'Grill', ticketCount: 2, bumpedCount: 2, averageSeconds: 450, p90Seconds: 600, recalls: 1 })
    expect(view.stations[1]).toMatchObject({ station: 'Bar', ticketCount: 1, bumpedCount: 0, averageSeconds: null })
    expect(view.kitchen).toMatchObject({ station: 'All stations', ticketCount: 3, bumpedCount: 2 })
    expect(view.tables).toEqual({ billCount: 1, averageMinutes: 30, p90Minutes: 30 })
    expect(view.discounts).toEqual({ count: 1, amountMinor: 300 })
    expect(view.refunds).toEqual({ count: 1, amountMinor: 1050 })
    expect(view.cash).toEqual({ paidOutCount: 2, paidOutMinor: 500, bankDropCount: 1, bankDropMinor: 5000 })
  })
})
