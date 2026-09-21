// kitchen-display/CAP-6 success criteria, end to end (issue #162):
//  - no tickets -> kitchenState 'none'
//  - sent to the kitchen -> 'cooking'
//  - every ticket bumped -> 'ready'
//  - POST .../served -> 'served', idempotently on a repeat call
//  - an add-on line fired after served re-queues a ticket -> back to 'cooking'
//  - a closed order rejects the served call
//  - tenant-isolated, same discipline as every other pos/kitchen action
//  - the outlet-wide order list carries servedAt/kitchenState too
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module'
import { createPrismaClient, PrismaClient } from '../src/db/client'
import { signPosToken, uuidv7 } from '../src/platform'

interface ErrorBody {
  error: { code: string; message: string }
}
interface OrderBody {
  id: string
  status: 'open' | 'sent' | 'closed'
  servedAt: string | null
  kitchenState: 'none' | 'cooking' | 'ready' | 'served'
}
async function wipe(prisma: PrismaClient): Promise<void> {
  await prisma.cartLineModifier.deleteMany()
  await prisma.cartLine.deleteMany()
  await prisma.creditNote.deleteMany()
  await prisma.orderLineModifier.deleteMany()
  await prisma.ticketEvent.deleteMany()
  await prisma.ticketLine.deleteMany()
  await prisma.orderLine.deleteMany()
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
  await prisma.billShare.deleteMany()
  await prisma.tender.deleteMany()
  await prisma.bill.deleteMany()
  await prisma.billNumberCounter.deleteMany()
  await prisma.tokenNumberCounter.deleteMany()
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

async function createOutlet(prisma: PrismaClient, tenantId: string, name = 'Indiranagar'): Promise<string> {
  const brand = await prisma.brand.create({ data: { tenantId, name: 'Spice Route' } })
  const outlet = await prisma.outlet.create({
    data: { tenantId, brandId: brand.id, name, address: 'A1', type: 'dine_in', timezone: 'Asia/Kolkata' },
  })
  return outlet.id
}

async function createTable(prisma: PrismaClient, tenantId: string, outletId: string, label = 'T1'): Promise<string> {
  const floor = await prisma.floor.create({ data: { tenantId, outletId, name: 'Ground Floor' } })
  const table = await prisma.diningTable.create({
    data: { tenantId, floorId: floor.id, label, x: 0, y: 0, width: 10, height: 10, shape: 'square', seatCapacity: 4 },
  })
  return table.id
}

async function createStaff(prisma: PrismaClient, tenantId: string, outletId: string, name: string): Promise<{ id: string; token: string }> {
  const role = await prisma.role.upsert({ where: { tenantId_name: { tenantId, name: 'Cashier' } }, update: {}, create: { tenantId, name: 'Cashier', isSystem: true, isManager: false } })
  const staff = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name } })
  const token = signPosToken({ sessionVersion: 0, id: staff.id, tenantId, outletId, name })
  return { id: staff.id, token }
}

async function createStation(prisma: PrismaClient, tenantId: string, outletId: string, name: string): Promise<string> {
  const station = await prisma.station.create({ data: { tenantId, outletId, name, ageingThresholdMinutes: 10 } })
  return station.id
}

async function createItem(prisma: PrismaClient, tenantId: string, stationId: string): Promise<string> {
  const category = await prisma.menuCategory.create({ data: { tenantId, name: 'Mains', sortOrder: 0 } })
  const item = await prisma.menuItem.create({ data: { tenantId, categoryId: category.id, name: `Item-${uuidv7()}`, shortName: 'Itm', stationId } })
  await prisma.itemPrice.create({ data: { tenantId, itemId: item.id, priceMinor: 19000n, currency: 'INR', channel: 'dine_in' } })
  return item.id
}

describe('/pos/v1 order kitchen state and served flag (e2e)', () => {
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
    await wipe(prisma)
    await app.close()
    await prisma.$disconnect()
  })

  beforeEach(async () => {
    await wipe(prisma)
  })

  function authed(req: request.Test, token: string): request.Test {
    return req.set('Authorization', `Bearer ${token}`)
  }

  async function getOrder(orderId: string, token: string): Promise<OrderBody> {
    return (await authed(request(httpServer).get(`/pos/v1/orders/${orderId}`), token)).body as OrderBody
  }

  async function addLine(orderId: string, itemId: string, token: string): Promise<void> {
    const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), token).send({ itemId, quantity: 1 })
    expect(res.status).toBe(201)
  }

  async function fire(orderId: string, token: string): Promise<void> {
    const res = await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), token).send({ status: 'sent' })
    expect(res.status).toBe(200)
  }

  async function bumpAll(orderId: string, token: string): Promise<void> {
    const tickets = await prisma.ticket.findMany({ where: { orderId } })
    for (const ticket of tickets) {
      const res = await authed(request(httpServer).post(`/kitchen/v1/tickets/${ticket.id}/bump`), token).send()
      expect(res.status).toBe(200)
    }
  }

  it('walks the whole state machine: none -> cooking -> ready -> served, an add-on re-cooking it, then a repeat serve staying idempotent', async () => {
    const tenantId = await createTenant(prisma)
    const outletId = await createOutlet(prisma, tenantId)
    const tableId = await createTable(prisma, tenantId, outletId)
    const waiter = await createStaff(prisma, tenantId, outletId, 'Asha')
    const station = await createStation(prisma, tenantId, outletId, 'Tandoor')
    const item = await createItem(prisma, tenantId, station)

    const orderRes = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), waiter.token).send()
    const orderId = (orderRes.body as OrderBody).id

    expect((await getOrder(orderId, waiter.token)).kitchenState).toBe('none')

    await addLine(orderId, item, waiter.token)
    await fire(orderId, waiter.token)
    expect((await getOrder(orderId, waiter.token)).kitchenState).toBe('cooking')

    await bumpAll(orderId, waiter.token)
    const ready = await getOrder(orderId, waiter.token)
    expect(ready.kitchenState).toBe('ready')
    expect(ready.servedAt).toBeNull()

    const servedRes = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/served`), waiter.token).send()
    expect(servedRes.status).toBe(200)
    const served = servedRes.body as OrderBody
    expect(served.kitchenState).toBe('served')
    expect(served.servedAt).not.toBeNull()

    // Idempotent: a repeat call overwrites servedAt but stays 'served'.
    const secondServedRes = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/served`), waiter.token).send()
    expect(secondServedRes.status).toBe(200)
    expect((secondServedRes.body as OrderBody).kitchenState).toBe('served')

    // An add-on line re-queues a ticket at the station -> back to cooking.
    await addLine(orderId, item, waiter.token)
    expect((await getOrder(orderId, waiter.token)).kitchenState).toBe('cooking')
  })

  it('rejects marking a closed order served', async () => {
    const tenantId = await createTenant(prisma)
    const outletId = await createOutlet(prisma, tenantId)
    const tableId = await createTable(prisma, tenantId, outletId)
    const waiter = await createStaff(prisma, tenantId, outletId, 'Asha')

    const orderRes = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), waiter.token).send()
    const orderId = (orderRes.body as OrderBody).id
    await fire(orderId, waiter.token)
    await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), waiter.token).send({ status: 'closed' })

    const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/served`), waiter.token).send()
    expect(res.status).toBe(409)
    expect((res.body as ErrorBody).error.code).toBe('conflict')
  })

  it('never lets another tenant\'s staff mark an order served', async () => {
    const tenantId = await createTenant(prisma)
    const outletId = await createOutlet(prisma, tenantId)
    const tableId = await createTable(prisma, tenantId, outletId)
    const waiter = await createStaff(prisma, tenantId, outletId, 'Asha')
    const orderRes = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), waiter.token).send()
    const orderId = (orderRes.body as OrderBody).id

    const otherTenantId = await createTenant(prisma, 'Curry Leaf Kitchens')
    const otherOutletId = await createOutlet(prisma, otherTenantId, 'Koramangala')
    const outsider = await createStaff(prisma, otherTenantId, otherOutletId, 'Vikram')

    const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/served`), outsider.token).send()
    expect(res.status).toBe(404)
  })

  it('carries servedAt and kitchenState on the outlet-wide order list', async () => {
    const tenantId = await createTenant(prisma)
    const outletId = await createOutlet(prisma, tenantId)
    const tableId = await createTable(prisma, tenantId, outletId)
    const waiter = await createStaff(prisma, tenantId, outletId, 'Asha')

    const orderRes = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), waiter.token).send()
    const orderId = (orderRes.body as OrderBody).id

    const listRes = await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/orders`), waiter.token)
    expect(listRes.status).toBe(200)
    const listed = (listRes.body as OrderBody[]).find((o) => o.id === orderId)
    expect(listed?.kitchenState).toBe('none')
    expect(listed?.servedAt).toBeNull()
  })
})
