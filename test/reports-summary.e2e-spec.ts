// tenant-admin/CAP-9, issue #152: Sales Summary, GST/BAS, and Operations
// Summary exports - the three catalogue entries that flip from
// hasData:false to hasData:true by aggregating Bill/Order/CreditNote data
// that already exists (see reports.service.ts's file header). Same "drive
// it through the real API" seeding precedent as reports-payments.e2e-spec.ts
// (this file's seedTenant is a deliberate copy of that one's, not a shared
// import - same convention every other reports/*.e2e-spec.ts file follows).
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
  await prisma.bill.deleteMany()
  await prisma.billNumberCounter.deleteMany()
  await prisma.tokenNumberCounter.deleteMany()
  await prisma.invoice.deleteMany()
  await prisma.subscription.deleteMany()
  await prisma.appliedOp.deleteMany()
  await prisma.syncDeadLetter.deleteMany()
  await prisma.device.deleteMany()
  await prisma.enrolmentCode.deleteMany()
  await prisma.menuImportDraft.deleteMany()
  await prisma.itemOutletOverride.deleteMany()
  await prisma.comboSlotOption.deleteMany()
  await prisma.comboSlot.deleteMany()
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

async function createTenant(prisma: PrismaClient, name = 'Spice Route Hospitality'): Promise<string> {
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

function adminToken(tenantId: string): string {
  return signAdminToken({ id: uuidv7(), tenantId, email: `owner-${tenantId}@spiceroute.example` })
}

async function createOutlet(prisma: PrismaClient, tenantId: string, name = 'Indiranagar'): Promise<string> {
  const brand = await prisma.brand.create({ data: { tenantId, name: 'Spice Route' } })
  const outlet = await prisma.outlet.create({ data: { tenantId, brandId: brand.id, name, address: 'A1', type: 'dine_in', timezone: 'Asia/Kolkata' } })
  return outlet.id
}

async function createTable(prisma: PrismaClient, tenantId: string, outletId: string, label = 'T1'): Promise<string> {
  const floor = await prisma.floor.create({ data: { tenantId, outletId, name: 'Ground Floor' } })
  const table = await prisma.diningTable.create({ data: { tenantId, floorId: floor.id, label, x: 0, y: 0, width: 10, height: 10, shape: 'square', seatCapacity: 4 } })
  return table.id
}

async function createStaff(prisma: PrismaClient, tenantId: string, outletId: string, name: string): Promise<{ id: string; token: string }> {
  const role = await prisma.role.upsert({ where: { tenantId_name: { tenantId, name: 'Cashier' } }, update: {}, create: { tenantId, name: 'Cashier', isSystem: true, isManager: false } })
  const staff = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name } })
  const token = signPosToken({ sessionVersion: 0, id: staff.id, tenantId, outletId, name })
  return { id: staff.id, token }
}

async function createManagerPin(prisma: PrismaClient, tenantId: string, pin: string): Promise<void> {
  const role = await prisma.role.upsert({ where: { tenantId_name: { tenantId, name: 'Manager' } }, update: {}, create: { tenantId, name: 'Manager', isSystem: true, isManager: true } })
  await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name: 'Manager', pinHash: await argon2.hash(pin) } })
}

async function createItemWithPrice(prisma: PrismaClient, tenantId: string, priceMinor: number): Promise<string> {
  const category = await prisma.menuCategory.create({ data: { tenantId, name: 'Mains', sortOrder: 0 } })
  const item = await prisma.menuItem.create({ data: { tenantId, categoryId: category.id, name: `Item-${uuidv7()}`, shortName: 'Itm' } })
  await prisma.itemPrice.create({ data: { tenantId, itemId: item.id, priceMinor: BigInt(priceMinor), currency: 'INR', channel: 'dine_in' } })
  return item.id
}

describe('/admin/v1/reports summary exports (e2e)', () => {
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

  function parseCsv(csv: string): string[][] {
    return csv
      .trim()
      .split('\r\n')
      .map((line) => line.split(','))
  }

  /** Opens a table order, adds `quantity` lines at priceMinor, sends, bills, and finalizes with a single cash tender for the exact total. */
  async function createBill(tenantId: string, outletId: string, tableId: string, cashierToken: string, priceMinor: number, quantity: number): Promise<{ billId: string }> {
    const itemId = await createItemWithPrice(prisma, tenantId, priceMinor)
    const opened = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), cashierToken).send()
    const orderId = (opened.body as { id: string }).id
    await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), cashierToken).send({ itemId, quantity })
    await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), cashierToken).send({ status: 'sent' })

    const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), cashierToken).send()
    const bill = created.body as { id: string; subtotalMinor: number; taxMinor: number }
    const totalMinor = bill.subtotalMinor + bill.taxMinor
    await authed(request(httpServer).post(`/pos/v1/bills/${bill.id}/finalize`), cashierToken).send({ tenders: [{ method: 'cash', amountMinor: totalMinor }] })
    return { billId: bill.id }
  }

  /**
   * Tenant with two outlets. Outlet 1: three finalized pos bills (10000x1,
   * 10000x2, 10000x3 subtotal), the third refunded in full. Outlet 2: one
   * finalized pos bill (8000x1). All finalize "now", so every bill lands in
   * the same UTC day bucket - `today` is that bucket's date key.
   */
  async function seedTenant(name: string) {
    const tenantId = await createTenant(prisma, name)
    const outlet1 = await createOutlet(prisma, tenantId, `${name} Main`)
    const outlet2 = await createOutlet(prisma, tenantId, `${name} Annex`)
    const table1 = await createTable(prisma, tenantId, outlet1, 'T1')
    const table2 = await createTable(prisma, tenantId, outlet2, 'T2')
    const cashier = await createStaff(prisma, tenantId, outlet1, 'Asha')
    const cashier2 = await createStaff(prisma, tenantId, outlet2, 'Vikram')
    const managerPin = '1234'
    await createManagerPin(prisma, tenantId, managerPin)

    await createBill(tenantId, outlet1, table1, cashier.token, 10000, 1) // subtotal 10000, tax 500
    await createBill(tenantId, outlet1, table1, cashier.token, 10000, 2) // subtotal 20000, tax 1000
    const b3 = await createBill(tenantId, outlet1, table1, cashier.token, 10000, 3) // subtotal 30000, tax 1500
    await authed(request(httpServer).post(`/pos/v1/bills/${b3.billId}/refund`), cashier.token).send({ managerPin, reason: 'Sent back' })

    await createBill(tenantId, outlet2, table2, cashier2.token, 8000, 1) // subtotal 8000, tax 400

    const today = new Date().toISOString().slice(0, 10)
    return { tenantId, outlet1Name: `${name} Main`, outlet2Name: `${name} Annex`, token: adminToken(tenantId), today }
  }

  describe('GET /admin/v1/reports/sales-summary/export', () => {
    it('rejects without an admin token', async () => {
      const res = await request(httpServer).get('/admin/v1/reports/sales-summary/export?format=csv')
      expect(res.status).toBe(401)
    })

    it('rejects an unsupported export format', async () => {
      const { token } = await seedTenant('Sales Bad Format')
      const res = await authed(request(httpServer).get('/admin/v1/reports/sales-summary/export?format=xlsx'), token)
      expect(res.status).toBe(400)
    })

    it('exports one row per (date, outlet) with real bill totals, discounts, and tax - refunds not netted out', async () => {
      const seed = await seedTenant('Sales Summary')
      const res = await authed(request(httpServer).get('/admin/v1/reports/sales-summary/export?format=csv'), seed.token)
      expect(res.status).toBe(200)
      expect(res.headers['content-type']).toContain('text/csv')
      expect(res.headers['content-disposition']).toContain('sales-summary.csv')

      const rows = parseCsv(res.text)
      expect(rows[0]).toEqual(['date', 'outlet', 'bills', 'subtotal', 'discount', 'tax', 'total'])
      const dataRows = rows.slice(1)
      expect(dataRows).toContainEqual([seed.today, seed.outlet1Name, '3', '600.00', '0.00', '30.00', '630.00'])
      expect(dataRows).toContainEqual([seed.today, seed.outlet2Name, '1', '80.00', '0.00', '4.00', '84.00'])
    })

    it('never returns another tenant\'s bills (cross-tenant isolation)', async () => {
      const seedA = await seedTenant('Tenant A')
      await seedTenant('Tenant B')
      const res = await authed(request(httpServer).get('/admin/v1/reports/sales-summary/export?format=csv'), seedA.token)
      const dataRows = parseCsv(res.text).slice(1)
      expect(dataRows.every((row) => row[1] === seedA.outlet1Name || row[1] === seedA.outlet2Name)).toBe(true)
    })
  })

  describe('GET /admin/v1/reports/operations-summary/export', () => {
    it('rejects without an admin token', async () => {
      const res = await request(httpServer).get('/admin/v1/reports/operations-summary/export?format=csv')
      expect(res.status).toBe(401)
    })

    it('exports order volume by source plus discount and credit-note (void) counts per (date, outlet)', async () => {
      const seed = await seedTenant('Operations Summary')
      const res = await authed(request(httpServer).get('/admin/v1/reports/operations-summary/export?format=csv'), seed.token)
      expect(res.status).toBe(200)
      expect(res.headers['content-disposition']).toContain('operations-summary.csv')

      const rows = parseCsv(res.text)
      expect(rows[0]).toEqual(['date', 'outlet', 'orders', 'pos', 'qr', 'kiosk', 'discounted_bills', 'discount_total', 'credit_notes', 'refunded_total'])
      const dataRows = rows.slice(1)
      // Outlet 1: 3 pos orders, none discounted, one refund (b3, subtotal 30000 + tax 1500).
      expect(dataRows).toContainEqual([seed.today, seed.outlet1Name, '3', '3', '0', '0', '0', '0.00', '1', '315.00'])
      // Outlet 2: 1 pos order, no discounts or refunds.
      expect(dataRows).toContainEqual([seed.today, seed.outlet2Name, '1', '1', '0', '0', '0', '0.00', '0', '0.00'])
    })
  })

  describe('GET /admin/v1/reports/gst-bas/export', () => {
    it('rejects without an admin token', async () => {
      const res = await request(httpServer).get('/admin/v1/reports/gst-bas/export?format=csv')
      expect(res.status).toBe(401)
    })

    it('exports tax collected by (outlet, label, rate) from each bill\'s own taxBreakdown snapshot', async () => {
      const seed = await seedTenant('GST BAS')
      const res = await authed(request(httpServer).get('/admin/v1/reports/gst-bas/export?format=csv'), seed.token)
      expect(res.status).toBe(200)
      expect(res.headers['content-disposition']).toContain('gst-bas.csv')

      const rows = parseCsv(res.text)
      expect(rows[0]).toEqual(['outlet', 'tax_label', 'rate_percent', 'bills', 'tax_collected'])
      const dataRows = rows.slice(1)
      // Default IN profile: 5% split CGST 2.5% + SGST 2.5%. Outlet 1's three
      // bills' tax (500 + 1000 + 1500 = 3000) splits evenly across both lines.
      expect(dataRows).toContainEqual([seed.outlet1Name, 'CGST', '2.5', '3', '15.00'])
      expect(dataRows).toContainEqual([seed.outlet1Name, 'SGST', '2.5', '3', '15.00'])
      expect(dataRows).toContainEqual([seed.outlet2Name, 'CGST', '2.5', '1', '2.00'])
      expect(dataRows).toContainEqual([seed.outlet2Name, 'SGST', '2.5', '1', '2.00'])
    })
  })
})
