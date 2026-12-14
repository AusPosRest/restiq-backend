// Issue #152: the analytics reports (Sales Summary, GST/BAS, Z report, Menu
// Engineering, Operations) and the dashboard's live sales, end to end.
// Bills and the refund go through the real POS endpoints - same "drive it
// through the real API" seeding as reports-payments.e2e-spec.ts, so the
// subtotal/tax/tender invariants are bill-core.ts's, not re-derived here.
// The shift and its cash movements are inserted directly: only their
// columns matter to the Z report, not how the till screen produced them.
//
// Seed (default IN tax: 5% as CGST 2.5% + SGST 2.5%):
//   b1  Dosa x1 @ 100.00, cash   -> total 105.00
//   b2  Dosa x2 @ 100.00, UPI    -> total 210.00
//   b3  Lassi x1 @ 50.00, cash   -> total 52.50, then fully refunded
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import * as argon2 from 'argon2'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module'
import { createPrismaClient, PrismaClient } from '../src/db/client'
import { signAdminToken, signPosToken, uuidv7 } from '../src/platform'

async function wipe(prisma: PrismaClient): Promise<void> {
  await prisma.cartLineModifier.deleteMany()
  await prisma.cartLine.deleteMany()
  await prisma.creditNoteLine.deleteMany()
  await prisma.creditNote.deleteMany()
  await prisma.orderLineModifier.deleteMany()
  await prisma.ticketLine.deleteMany()
  await prisma.orderLine.deleteMany()
  await prisma.billShare.deleteMany()
  await prisma.tender.deleteMany()
  await prisma.paymentIntent.deleteMany()
  await prisma.printJob.deleteMany()
  await prisma.bill.deleteMany()
  await prisma.billNumberCounter.deleteMany()
  await prisma.tokenNumberCounter.deleteMany()
  await prisma.cashMovement.deleteMany()
  await prisma.shift.deleteMany()
  await prisma.invoice.deleteMany()
  await prisma.subscription.deleteMany()
  await prisma.appliedOp.deleteMany()
  await prisma.syncDeadLetter.deleteMany()
  await prisma.device.deleteMany()
  await prisma.enrolmentCode.deleteMany()
  await prisma.menuImportDraft.deleteMany()
  await prisma.itemOutletOverride.deleteMany()
  await prisma.comboComponent.deleteMany()
  await prisma.combo.deleteMany()
  await prisma.itemAllergen.deleteMany()
  await prisma.allergen.deleteMany()
  await prisma.itemModifierGroup.deleteMany()
  await prisma.modifier.deleteMany()
  await prisma.modifierGroup.deleteMany()
  await prisma.itemPrice.deleteMany()
  await prisma.itemVariant.deleteMany()
  await prisma.menuItem.deleteMany()
  await prisma.menuCategory.deleteMany()
  await prisma.ticketEvent.deleteMany()
  await prisma.ticket.deleteMany()
  await prisma.order.deleteMany()
  await prisma.clockEvent.deleteMany()
  await prisma.staffUser.deleteMany()
  await prisma.role.deleteMany()
  await prisma.outletCapability.deleteMany()
  await prisma.station.deleteMany()
  await prisma.printer.deleteMany()
  await prisma.guest.deleteMany()
  await prisma.tableSession.deleteMany()
  await prisma.diningTable.deleteMany()
  await prisma.floor.deleteMany()
  await prisma.outlet.deleteMany()
  await prisma.brand.deleteMany()
  await prisma.ownerInvite.deleteMany()
  await prisma.ownerUser.deleteMany()
  await prisma.checklistProgress.deleteMany()
  await prisma.tenantCapability.deleteMany()
  await prisma.tenantTaxRegistration.deleteMany()
  await prisma.auditEvent.deleteMany()
  await prisma.tenant.deleteMany()
  await prisma.tenantRegistryEntry.deleteMany()
  await prisma.onboardingDraft.deleteMany()
}

async function createTenant(prisma: PrismaClient, name: string): Promise<string> {
  const tenantId = uuidv7()
  await prisma.tenantRegistryEntry.create({ data: { tenantId, region: 'in-mumbai', lifecycle: 'active' } })
  await prisma.tenant.create({
    data: {
      id: tenantId,
      name,
      registeredAddress: '1 Test Street',
      contactName: 'Test Contact',
      contactEmail: 'contact@test.example',
      contactPhone: '+91 90000 00000',
      country: 'IN',
      status: 'active',
      plan: 'standard',
      billingPeriod: 'monthly',
    },
  })
  return tenantId
}

describe('/admin/v1/reports analytics (e2e)', () => {
  let app: INestApplication
  let prisma: PrismaClient
  let httpServer: Parameters<typeof request>[0]

  beforeAll(async () => {
    prisma = createPrismaClient()
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile()
    app = moduleRef.createNestApplication()
    await app.init()
    httpServer = app.getHttpServer() as Parameters<typeof request>[0]
  })

  afterAll(async () => {
    await app.close()
    await prisma.$disconnect()
  })

  beforeEach(async () => {
    await wipe(prisma)
  })

  function authed(req: request.Test, token: string): request.Test {
    return req.set('Authorization', `Bearer ${token}`)
  }

  async function createItem(tenantId: string, categoryName: string, name: string, priceMinor: number): Promise<string> {
    const category = await prisma.menuCategory.create({ data: { tenantId, name: categoryName, sortOrder: 0 } })
    const item = await prisma.menuItem.create({ data: { tenantId, categoryId: category.id, name, shortName: name } })
    await prisma.itemPrice.create({ data: { tenantId, itemId: item.id, priceMinor: BigInt(priceMinor), currency: 'INR', channel: 'dine_in' } })
    return item.id
  }

  /** Opens a table order, adds `quantity` of the item, sends, bills and finalizes it with one exact tender. */
  async function createBill(outletId: string, tableId: string, token: string, itemId: string, quantity: number, method: 'cash' | 'upi_manual'): Promise<string> {
    const opened = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), token).send()
    const orderId = (opened.body as { id: string }).id
    await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), token).send({ itemId, quantity })
    await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), token).send({ status: 'sent' })
    const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), token).send()
    const bill = created.body as { id: string; subtotalMinor: number; taxMinor: number }
    const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${bill.id}/finalize`), token).send({
      tenders: [{ method, amountMinor: bill.subtotalMinor + bill.taxMinor }],
    })
    expect(finalized.status).toBeLessThan(300)
    return bill.id
  }

  async function seed() {
    const tenantId = await createTenant(prisma, 'Analytics Kitchen')
    const brand = await prisma.brand.create({ data: { tenantId, name: 'Analytics' } })
    const outlet = await prisma.outlet.create({ data: { tenantId, brandId: brand.id, name: 'Indiranagar', address: 'A1', type: 'dine_in', timezone: 'Asia/Kolkata' } })
    const floor = await prisma.floor.create({ data: { tenantId, outletId: outlet.id, name: 'Ground' } })
    const table = await prisma.diningTable.create({ data: { tenantId, floorId: floor.id, label: 'T1', x: 0, y: 0, width: 10, height: 10, shape: 'square', seatCapacity: 4 } })

    const role = await prisma.role.create({ data: { tenantId, name: 'Cashier', isSystem: false } })
    const cashier = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name: 'Asha' } })
    const token = signPosToken({ id: cashier.id, tenantId, outletId: outlet.id, name: 'Asha' })
    const managerRole = await prisma.role.create({ data: { tenantId, name: 'Manager', isSystem: false, isManager: true } })
    await prisma.staffUser.create({ data: { tenantId, roleId: managerRole.id, name: 'Manager', pinHash: await argon2.hash('1234') } })

    const now = Date.now()
    const shift = await prisma.shift.create({
      data: { tenantId, outletId: outlet.id, openedByStaffId: cashier.id, floatMinor: 50000n, openedAt: new Date(now - 3 * 3600_000) },
    })
    await prisma.cashMovement.createMany({
      data: [
        { tenantId, shiftId: shift.id, type: 'paid_out', amountMinor: 2000n, reason: 'Milk', createdByStaffId: cashier.id },
        { tenantId, shiftId: shift.id, type: 'bank_drop', amountMinor: 10000n, reason: 'Safe', createdByStaffId: cashier.id },
      ],
    })

    const dosa = await createItem(tenantId, 'Mains', 'Dosa', 10000)
    const lassi = await createItem(tenantId, 'Drinks', 'Lassi', 5000)
    await createBill(outlet.id, table.id, token, dosa, 1, 'cash')
    await createBill(outlet.id, table.id, token, dosa, 2, 'upi_manual')
    const refunded = await createBill(outlet.id, table.id, token, lassi, 1, 'cash')
    const refund = await authed(request(httpServer).post(`/pos/v1/bills/${refunded}/refund`), token).send({ managerPin: '1234', reason: 'Sent back' })
    expect(refund.status).toBeLessThan(300)

    const range = `outletId=${outlet.id}&from=${new Date(now - 6 * 3600_000).toISOString()}&to=${new Date(now + 60_000).toISOString()}`
    return { tenantId, outletId: outlet.id, adminToken: signAdminToken({ id: uuidv7(), tenantId, email: 'owner@analytics.example' }), range, shiftId: shift.id }
  }

  it('Sales Summary adds up bills, refunds, payment mix and the series', async () => {
    const { adminToken, range } = await seed()
    const res = await authed(request(httpServer).get(`/admin/v1/reports/sales-summary?${range}`), adminToken)
    expect(res.status).toBe(200)
    const body = res.body as { series: { billCount: number }[] }

    expect(res.body).toMatchObject({
      currency: 'INR',
      billCount: 3,
      grossMinor: 36750,
      discountMinor: 0,
      taxMinor: 1750,
      refundCount: 1,
      refundMinor: 5250,
      netMinor: 31500,
      averageBillMinor: 12250,
      byMethod: [
        { method: 'upi_manual', amountMinor: 21000 },
        { method: 'cash', amountMinor: 15750 },
      ],
      bySource: [
        { source: 'pos', billCount: 3, grossMinor: 36750 },
        { source: 'qr', billCount: 0, grossMinor: 0 },
      ],
    })
    expect(body.series.reduce((sum, bucket) => sum + bucket.billCount, 0)).toBe(3)
  })

  it('GST/BAS splits tax by line and nets off the refund', async () => {
    const { adminToken, range } = await seed()
    const res = await authed(request(httpServer).get(`/admin/v1/reports/gst-bas?${range}`), adminToken)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      currency: 'INR',
      country: 'IN',
      billCount: 3,
      salesInclTaxMinor: 36750,
      taxableMinor: 35000,
      taxMinor: 1750,
      lines: [
        { label: 'CGST', ratePercent: 2.5, taxMinor: 875 },
        { label: 'SGST', ratePercent: 2.5, taxMinor: 875 },
      ],
      refundInclTaxMinor: 5250,
      refundTaxMinor: 250,
      netSalesInclTaxMinor: 31500,
      netTaxMinor: 1500,
      bas: null,
    })
  })

  it('the Z report gives the open shift its float, cash movements and takings', async () => {
    const { adminToken, range, shiftId } = await seed()
    const res = await authed(request(httpServer).get(`/admin/v1/reports/z-report?${range}`), adminToken)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      currency: 'INR',
      shifts: [{ shiftId, openedBy: 'Asha', closedAt: null, floatMinor: 50000, paidOutMinor: 2000, bankDropMinor: 10000, billCount: 3, takingsMinor: 36750 }],
      totals: { billCount: 3, takingsMinor: 36750, paidOutMinor: 2000, bankDropMinor: 10000, overShortMinor: 0 },
    })
  })

  it('Menu Engineering ranks items by units sold', async () => {
    const { adminToken, range } = await seed()
    const res = await authed(request(httpServer).get(`/admin/v1/reports/menu-engineering?${range}`), adminToken)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      totalQuantity: 4,
      totalRevenueMinor: 35000,
      items: [
        { name: 'Dosa', category: 'Mains', quantity: 3, revenueMinor: 30000, mixPercent: 75, popularity: 'high' },
        { name: 'Lassi', category: 'Drinks', quantity: 1, revenueMinor: 5000, mixPercent: 25, popularity: 'low' },
      ],
    })
  })

  it('Operations counts every kitchen ticket, table visits, the refund and cash movements', async () => {
    const { adminToken, range, outletId } = await seed()
    const res = await authed(request(httpServer).get(`/admin/v1/reports/operations-summary?${range}`), adminToken)
    expect(res.status).toBe(200)
    const body = res.body as { kitchen: { ticketCount: number }; tables: { billCount: number } }
    expect(body.kitchen.ticketCount).toBe(await prisma.ticket.count({ where: { outletId } }))
    expect(body.tables.billCount).toBe(3)
    expect(res.body).toMatchObject({
      discounts: { count: 0, amountMinor: 0 },
      refunds: { count: 1, amountMinor: 5250 },
      cash: { paidOutCount: 1, paidOutMinor: 2000, bankDropCount: 1, bankDropMinor: 10000 },
    })
  })

  it('the dashboard shows the same net sales today', async () => {
    const { adminToken, outletId } = await seed()
    const res = await authed(request(httpServer).get('/admin/v1/dashboard'), adminToken)
    expect(res.status).toBe(200)
    const outlet = (res.body as { outlets: { outletId: string; sales: unknown }[] }).outlets.find((o) => o.outletId === outletId)
    expect(outlet?.sales).toMatchObject({ hasData: true, amountMinor: 31500, currency: 'INR' })
  })

  it('exports each report as CSV', async () => {
    const { adminToken, range } = await seed()
    for (const key of ['sales-summary', 'gst-bas', 'z-report', 'menu-engineering', 'operations-summary']) {
      const res = await authed(request(httpServer).get(`/admin/v1/reports/${key}/export?${range}&format=csv`), adminToken)
      expect(res.status, key).toBe(200)
      expect(res.headers['content-type'], key).toContain('text/csv')
      expect(res.headers['content-disposition'], key).toContain(`${key}.csv`)
    }
    const menu = await authed(request(httpServer).get(`/admin/v1/reports/menu-engineering/export?${range}&format=csv`), adminToken)
    expect(menu.text.split('\r\n')[0]).toBe('item,category,quantity,revenue,mix_percent,revenue_percent,popularity')
  })

  it('rejects a bad format, a missing outlet, a backwards or over-long range, and no token', async () => {
    const { adminToken, range, outletId } = await seed()
    const base = '/admin/v1/reports/sales-summary'
    expect((await authed(request(httpServer).get(`${base}/export?${range}&format=pdf`), adminToken)).status).toBe(400)
    expect((await authed(request(httpServer).get(`${base}?from=2026-09-01T00:00:00Z&to=2026-09-02T00:00:00Z`), adminToken)).status).toBe(400)
    expect((await authed(request(httpServer).get(`${base}?outletId=${outletId}&from=2026-09-02T00:00:00Z&to=2026-09-01T00:00:00Z`), adminToken)).status).toBe(400)
    expect((await authed(request(httpServer).get(`${base}?outletId=${outletId}&from=2024-01-01T00:00:00Z&to=2026-09-01T00:00:00Z`), adminToken)).status).toBe(400)
    expect((await request(httpServer).get(`${base}?${range}`)).status).toBe(401)
  })

  it("404s another tenant's outlet", async () => {
    const { range } = await seed()
    const otherTenant = await createTenant(prisma, 'Someone Else')
    const otherToken = signAdminToken({ id: uuidv7(), tenantId: otherTenant, email: 'other@else.example' })
    const res = await authed(request(httpServer).get(`/admin/v1/reports/sales-summary?${range}`), otherToken)
    expect(res.status).toBe(404)
  })
})
