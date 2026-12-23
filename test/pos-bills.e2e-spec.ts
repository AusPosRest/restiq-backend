// pos/CAP-7 success criteria, end to end (SPEC-pos-cashier-waiter, story 8):
//  - creating a bill from a real order's lines computes the correct
//    subtotal/tax
//  - finalising with a matching tender sum succeeds and is immutable after
//    (400/409 on a second finalise attempt)
//  - a mismatched tender sum is rejected
//  - a discount above the threshold without a valid manager PIN is rejected;
//    with one it succeeds and writes the audit row (platform/manager-auth's
//    real audit pattern)
//  - billNumber is gapless per outlet across multiple bills, including after
//    a rejected/failed finalise attempt
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import * as argon2 from 'argon2'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module'
import { createPrismaClient, PrismaClient } from '../src/db/client'
import { signAdminToken, signPosToken, uuidv7 } from '../src/platform'
import { confirmIntent, LATE_CAPTURE_REFUND_DUE } from '../src/pos/payments'

interface ErrorBody {
  error: { code: string; message: string }
}
interface TenderBody {
  id: string
  method: string
  amountMinor: number
  tenderedMinor: number | null
  changeMinor: number | null
  createdAt: string
}
interface TaxBreakdownLineBody {
  label: string
  ratePercent: number
  amountMinor: number
}
interface BillBody {
  id: string
  tenantId: string
  outletId: string
  orderId: string
  billNumber: number | null
  subtotalMinor: number
  taxMinor: number
  taxBreakdown: TaxBreakdownLineBody[]
  gstSplitRounding: 'exact_total' | 'equal_half_up' | 'equal_half_even' | null
  pricesIncludeTax: boolean
  discountMinor: number | null
  discountReason: string | null
  totalMinor: number
  roundOffMinor: number | null
  status: 'open' | 'finalized'
  createdByStaffId: string
  createdAt: string
  finalizedByStaffId: string | null
  finalizedAt: string | null
  tenders: TenderBody[]
}
interface OrderBody {
  id: string
  status: 'open' | 'sent' | 'closed'
}
interface InvoiceBody {
  status: 'open' | 'finalized'
  invoiceNumber: string | null
  title: string
  issuedAt: string | null
  currency: string
  seller: {
    legalEntityName: string
    phone: string
    email: string
    registrationLabel: 'GSTIN' | 'ABN'
    registrationNumber: string
    fssaiLicense: string | null
    outletName: string
    outletAddress: string
  }
  footerMessage: string | null
  lines: { name: string; quantity: number; unitPriceMinor: number; lineTotalMinor: number }[]
  sacCode: string | null
  placeOfSupply: string | null
  tokenNumber: number | null
  subtotalMinor: number
  discountMinor: number | null
  discountReason: string | null
  taxBreakdown: TaxBreakdownLineBody[]
  taxMinor: number
  totalMinor: number
  roundOffMinor: number | null
  pricesIncludeTax: boolean
  tenders: TenderBody[]
  creditNotes: { id: string; amountMinor: number; reason: string; createdAt: string }[]
  notes: string[]
}

async function wipe(prisma: PrismaClient): Promise<void> {
  await prisma.cartLineModifier.deleteMany()
  await prisma.cartLine.deleteMany()
  // pos/CAP-9 refunds: CreditNote FKs to bills/staff_users (RESTRICT) and
  // cascades to its own CreditNoteLine rows - deleted first so later
  // bill/order_line/staff_user deletes below never hit a live FK.
  await prisma.creditNote.deleteMany()
  await prisma.printJob.deleteMany()
  await prisma.orderLineModifier.deleteMany()
  await prisma.ticketLine.deleteMany()
  await prisma.orderLine.deleteMany()
  await prisma.billShare.deleteMany()
  await prisma.tender.deleteMany()
  await prisma.paymentIntent.deleteMany()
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
  await prisma.cashMovement.deleteMany()
  await prisma.shift.deleteMany()
  await prisma.staffUser.deleteMany()
  await prisma.role.deleteMany()
  await prisma.outletCapability.deleteMany()
  await prisma.station.deleteMany()
  await prisma.printer.deleteMany()
  // qr-self-order/CAP-1 (guest realm, issue #68): Guest FKs to table_sessions
  // (RESTRICT), and table_sessions FKs to dining_tables/outlets - both wiped
  // before diningTable.deleteMany() below for the same reason.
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

async function createAuTenant(prisma: PrismaClient, name = 'Sydney Harbour Bistro'): Promise<string> {
  const tenantId = uuidv7()
  await prisma.tenantRegistryEntry.create({ data: { tenantId, region: 'in-mumbai', lifecycle: 'active' } })
  await prisma.tenant.create({
    data: {
      id: tenantId,
      name,
      registeredAddress: '1 Test Street, Sydney',
      contactName: 'Test Contact',
      contactEmail: 'contact@test.example',
      contactPhone: '+61 2 9000 0000',
      country: 'AU',
      status: 'active',
      plan: 'standard',
      billingPeriod: 'monthly',
    },
  })
  return tenantId
}

async function createTaxRegistration(
  prisma: PrismaClient,
  tenantId: string,
  opts: {
    taxProfile: string
    registrationType: 'gstin' | 'abn'
    compositionScheme?: boolean
    legalEntityName?: string
    fssaiLicense?: string
    gstRegistered?: boolean
    registrationNumber?: string
  },
): Promise<void> {
  await prisma.tenantTaxRegistration.create({
    data: {
      tenantId,
      registrationType: opts.registrationType,
      registrationNumber: opts.registrationNumber ?? `REG-${uuidv7()}`,
      legalEntityName: opts.legalEntityName ?? 'Spice Route Hospitality Pvt Ltd',
      taxProfile: opts.taxProfile,
      compositionScheme: opts.compositionScheme ?? false,
      gstRegistered: opts.gstRegistered ?? true,
      fssaiLicense: opts.fssaiLicense ?? null,
    },
  })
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

async function createStaff(
  prisma: PrismaClient,
  tenantId: string,
  outletId: string,
  name: string,
  opts?: { isManager?: boolean; pin?: string },
): Promise<{ id: string; token: string }> {
  const role = await prisma.role.upsert({ where: { tenantId_name: { tenantId, name: opts?.isManager ? 'Manager' : 'Cashier' } }, update: {}, create: { tenantId, name: opts?.isManager ? 'Manager' : 'Cashier', isSystem: true, isManager: opts?.isManager ?? false } })
  const pinHash = opts?.pin ? await argon2.hash(opts.pin) : undefined
  const staff = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name, pinHash } })
  // restiq-backend#208 (PE-17): cash needs an open shift at the outlet - the
  // first staff member created for an outlet opens one.
  if (!(await prisma.shift.findFirst({ where: { outletId, closedAt: null } }))) {
    await prisma.shift.create({ data: { tenantId, outletId, openedByStaffId: staff.id, floatMinor: 0n } })
  }
  const token = signPosToken({ sessionVersion: 0, id: staff.id, tenantId, outletId, name })
  return { id: staff.id, token }
}

async function createItemWithPrice(prisma: PrismaClient, tenantId: string, priceMinor: number): Promise<string> {
  const category = await prisma.menuCategory.create({ data: { tenantId, name: 'Mains', sortOrder: 0 } })
  const item = await prisma.menuItem.create({ data: { tenantId, categoryId: category.id, name: `Item-${uuidv7()}`, shortName: 'Itm' } })
  await prisma.itemPrice.create({ data: { tenantId, itemId: item.id, priceMinor: BigInt(priceMinor), currency: 'INR', channel: 'dine_in' } })
  return item.id
}

describe('/pos/v1 bill and settle (e2e)', () => {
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
    // Leave no shifts behind (PE-17 fixtures open them): other spec files'
    // wipe() helpers predate them and would trip their FK on staff_users.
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

  /** Opens a table order, adds one line at priceMinor, sends it to the kitchen. Returns the order id and the owner's token. */
  async function setUpSentOrder(tenantId: string, outletId: string, priceMinor: number, send = true): Promise<{ orderId: string; ownerToken: string; ownerId: string }> {
    const tableId = await createTable(prisma, tenantId, outletId)
    const owner = await createStaff(prisma, tenantId, outletId, 'Asha')
    const itemId = await createItemWithPrice(prisma, tenantId, priceMinor)

    const opened = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), owner.token).send()
    const orderId = (opened.body as OrderBody).id
    await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), owner.token).send({ itemId, quantity: 2 })
    if (send) await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), owner.token).send({ status: 'sent' })

    return { orderId, ownerToken: owner.token, ownerId: owner.id }
  }

  describe('creating a bill', () => {
    it('computes subtotal and the placeholder tax from the order\'s real lines', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000) // 2 x 10000 = 20000 subtotal

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      expect(res.status).toBe(201)
      const bill = res.body as BillBody
      expect(bill.orderId).toBe(orderId)
      expect(bill.status).toBe('open')
      expect(bill.subtotalMinor).toBe(20000)
      expect(bill.taxMinor).toBe(1000) // 5% documented placeholder rate
      expect(bill.totalMinor).toBe(21000)
      expect(bill.billNumber).toBeNull()
    })

    it('rejects a non-owner who cannot settle bills, naming the current owner', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId } = await setUpSentOrder(tenantId, outletId, 10000)
      const waiterRole = await prisma.role.create({ data: { tenantId, name: 'Waiter', isSystem: true, isManager: false } })
      const waiter = await prisma.staffUser.create({ data: { tenantId, roleId: waiterRole.id, name: 'Vikram' } })
      const token = signPosToken({ sessionVersion: 0, id: waiter.id, tenantId, outletId, name: 'Vikram' })

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), token).send()
      expect(res.status).toBe(403)
      expect((res.body as { error: { message: string } }).error.message).toMatch(/^This order belongs to .+\. Take it over first/)
    })

    it('lets a cashier open and settle the bill of a waiter-owned order without a transfer (SE-23)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId } = await setUpSentOrder(tenantId, outletId, 10000)
      const cashier = await createStaff(prisma, tenantId, outletId, 'Vikram')

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), cashier.token).send()
      expect(res.status).toBe(201)
      const bill = res.body as BillBody
      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${bill.id}/finalize`), cashier.token).send({ tenders: [{ method: 'cash', amountMinor: bill.totalMinor }] })
      expect(finalized.status).toBe(200)
    })

    it('is idempotent: a second POST for the same order returns 200 with the same bill id and writes no second row (issue #98)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)

      const first = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      expect(first.status).toBe(201)
      const firstBill = first.body as BillBody

      const second = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      expect(second.status).toBe(200)
      const secondBill = second.body as BillBody
      expect(secondBill.id).toBe(firstBill.id)
      expect(secondBill).toEqual(firstBill)

      const rows = await prisma.bill.findMany({ where: { orderId } })
      expect(rows).toHaveLength(1)
    })

    it('a repeat POST after the order changed returns the recomputed totals, not the ones from when the bill was first made', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const tableId = await createTable(prisma, tenantId, outletId)
      const owner = await createStaff(prisma, tenantId, outletId, 'Asha')
      const itemId = await createItemWithPrice(prisma, tenantId, 10000)
      const opened = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), owner.token).send()
      const orderId = (opened.body as OrderBody).id
      await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), owner.token).send({ itemId, quantity: 2 }).expect(201)

      const first = (await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), owner.token).send()).body as BillBody
      // The order is still open, so the cashier can keep editing it after the bill exists.
      const added = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), owner.token).send({ itemId, quantity: 3 }).expect(201)
      const addedLineId = (added.body as { lines: Array<{ id: string }> }).lines.at(-1)!.id
      await authed(request(httpServer).delete(`/pos/v1/orders/${orderId}/lines/${addedLineId}`), owner.token).expect(200)
      await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), owner.token).send({ itemId, quantity: 1 }).expect(201)
      const orderNow = await authed(request(httpServer).get(`/pos/v1/orders/${orderId}`), owner.token)
      const stepLine = (orderNow.body as { lines: Array<{ id: string }> }).lines[0].id
      await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/lines/${stepLine}`), owner.token).send({ quantity: 5 }).expect(200)

      const again = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), owner.token).send()
      expect(again.status).toBe(200)
      const live = await authed(request(httpServer).get(`/pos/v1/bills/${first.id}`), owner.token)
      expect((again.body as BillBody).subtotalMinor).toBe((live.body as BillBody).subtotalMinor)
      expect((again.body as BillBody).subtotalMinor).toBe(60000)
    })

    it('is safe under concurrent POST for the same order: one created, one returned from the existing row (same id)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)

      const [first, second] = await Promise.all([
        authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send(),
        authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send(),
      ])

      expect([first.status, second.status].sort()).toEqual([200, 201])
      const firstBill = first.body as BillBody
      const secondBill = second.body as BillBody
      expect(firstBill.id).toBe(secondBill.id)

      const rows = await prisma.bill.findMany({ where: { orderId } })
      expect(rows).toHaveLength(1)
    })

    it('returns a finalized bill with 200 (not 409) on a repeat POST', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect(finalized.status).toBe(200)

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      expect(res.status).toBe(200)
      const bill = res.body as BillBody
      expect(bill.id).toBe(billId)
      expect(bill.status).toBe('finalized')
      expect(bill.tenders).toHaveLength(1)

      const rows = await prisma.bill.findMany({ where: { orderId } })
      expect(rows).toHaveLength(1)
    })

    it('rejects billing an order that is already closed with no bill ever created', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const tableId = await createTable(prisma, tenantId, outletId)
      const owner = await createStaff(prisma, tenantId, outletId, 'Asha')
      const opened = await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), owner.token).send()
      const orderId = (opened.body as OrderBody).id
      await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), owner.token).send({ status: 'sent' })
      // The status route can no longer close it (restiq-backend#208, SE-5) - legacy data can still hold one.
      await prisma.order.update({ where: { id: orderId }, data: { status: 'closed' } })

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), owner.token).send()
      expect(res.status).toBe(409)
      expect((res.body as ErrorBody).error.code).toBe('conflict')

      const rows = await prisma.bill.findMany({ where: { orderId } })
      expect(rows).toHaveLength(0)
    })
  })

  describe('finalising a bill', () => {
    it('succeeds with a matching single tender, closes the order, and is immutable after (409 on a second finalise)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect(res.status).toBe(200)
      const bill = res.body as BillBody
      expect(bill.status).toBe('finalized')
      expect(bill.billNumber).toBe(1)
      expect(bill.tenders).toHaveLength(1)
      expect(bill.finalizedAt).not.toBeNull()

      const order = await authed(request(httpServer).get(`/pos/v1/orders/${orderId}`), ownerToken)
      expect((order.body as OrderBody).status).toBe('closed')

      const second = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect(second.status).toBe(409)
      expect((second.body as ErrorBody).error.code).toBe('already_finalized')
    })

    it('fires unsent POS lines exactly once and fires nothing when shift_not_open (#228)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000, false)
      await prisma.shift.updateMany({ where: { outletId }, data: { closedAt: new Date() } })
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id
      const finalize = () => authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })

      const refused = await finalize()
      expect(refused.status).toBe(409)
      expect((refused.body as ErrorBody).error.code).toBe('shift_not_open')
      expect(await prisma.ticket.count({ where: { orderId } })).toBe(0)
      expect(await prisma.ticketLine.count({ where: { orderLine: { orderId } } })).toBe(0)
      await authed(request(httpServer).post('/pos/v1/shifts'), ownerToken).send({ outletId, floatMinor: 100000 }).expect(201)
      await finalize().expect(200)
      expect(await prisma.ticket.count({ where: { orderId } })).toBe(1)
      expect(await prisma.ticketLine.count({ where: { orderLine: { orderId } } })).toBe(1)
      await finalize().expect(409)
      expect(await prisma.ticket.count({ where: { orderId } })).toBe(1)
      expect(await prisma.ticketLine.count({ where: { orderLine: { orderId } } })).toBe(1)
      expect(await prisma.ticketEvent.count({ where: { ticket: { orderId }, type: 'add_on_fired' } })).toBe(0)
    })

    it('takes a provisioning tenant live on its first finalised bill, audited once (issue #189)', async () => {
      const tenantId = await createTenant(prisma)
      await prisma.tenant.update({ where: { id: tenantId }, data: { status: 'provisioning' } })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })
      expect(res.status).toBe(200)
      expect((await prisma.tenant.findUnique({ where: { id: tenantId } }))?.status).toBe('active')
      const audits = await prisma.auditEvent.findMany({ where: { tenantId, action: 'tenant.went_live' } })
      expect(audits).toHaveLength(1)
      expect(audits[0].reason).toBe('First sale')
    })

    it('succeeds with a split multi-tender settlement summing to the total', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [
          { method: 'cash', amountMinor: 10000 },
          { method: 'upi_manual', amountMinor: 11000 },
        ],
      })
      expect(res.status).toBe(200)
      expect((res.body as BillBody).tenders).toHaveLength(2)
    })

    it('refuses cash while no shift is open at the outlet, and takes it once one is (restiq-backend#208, PE-17)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      await prisma.shift.updateMany({ where: { outletId }, data: { closedAt: new Date() } })
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

      const refused = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })
      expect(refused.status).toBe(409)
      expect((refused.body as ErrorBody).error.code).toBe('shift_not_open')
      expect(await prisma.tender.count({ where: { billId } })).toBe(0)

      const opened = await authed(request(httpServer).post('/pos/v1/shifts'), ownerToken).send({ outletId, floatMinor: 100000 })
      expect(opened.status).toBe(201)
      const paid = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })
      expect(paid.status).toBe(200)
    })

    it('records an external tender with its reference, and rejects one without (issue #146)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const missing = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'external', amountMinor: 21000 }],
      })
      expect(missing.status).toBe(400)

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [
          { method: 'cash', amountMinor: 1000 },
          { method: 'external', amountMinor: 20000, reference: ' EFT-004512 ' },
        ],
      })
      expect(res.status).toBe(200)
      const tenders = (res.body as { tenders: { method: string; reference: string | null }[] }).tenders
      expect(tenders.map((t) => [t.method, t.reference])).toEqual([
        ['cash', null],
        ['external', 'EFT-004512'],
      ])
    })

    it('rejects a mismatched tender sum', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 19000 }],
      })
      expect(res.status).toBe(400)
      expect((res.body as ErrorBody).error.code).toBe('tender_mismatch')

      const fetched = await authed(request(httpServer).get(`/pos/v1/bills/${billId}`), ownerToken)
      expect((fetched.body as BillBody).status).toBe('open')
    })

    it('a double-tapped finalise settles once and answers the second with 409, not a 500 deadlock (SE-6)', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

      const finalize = () => authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })
      const results = await Promise.all([finalize(), finalize(), finalize()])
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409])
      for (const r of results.filter((x) => x.status === 409)) expect((r.body as ErrorBody).error.code).toBe('already_finalized')
      expect(await prisma.tender.count({ where: { billId } })).toBe(1)
    })

    describe('tax on a discounted bill (SE-2)', () => {
      it('IN: GST is charged on subtotal - discount, CGST + SGST equal the rounded total, and the invoice agrees (#244)', async () => {
        const tenantId = await createTenant(prisma)
        await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin' })
        const outletId = await createOutlet(prisma, tenantId)
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 28900) // subtotal 57800
        const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

        // The old pre-discount total (57800 + 2890 - 5780 = 54910) is no longer what's owed.
        const stale = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 5780,
          discountReason: '10 pct',
          tenders: [{ method: 'cash', amountMinor: 54910 }],
        })
        expect(stale.status).toBe(400)
        expect((stale.body as ErrorBody).error.code).toBe('tender_mismatch')

        // Taxable 52020; 5% = 2601, split 1300 + 1301; total 52020 + 2601 = 54621.
        const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 5780,
          discountReason: '10 pct',
          tenders: [{ method: 'cash', amountMinor: 54621 }],
        })
        expect(res.status).toBe(200)
        const bill = res.body as BillBody
        expect(bill.taxMinor).toBe(2601)
        expect(bill.taxBreakdown).toEqual([
          { label: 'CGST', ratePercent: 2.5, amountMinor: 1300 },
          { label: 'SGST', ratePercent: 2.5, amountMinor: 1301 },
        ])
        expect(bill.totalMinor).toBe(54621)

        const invoice = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
        expect(invoice.body).toMatchObject({ subtotalMinor: 57800, discountMinor: 5780, taxMinor: 2601, totalMinor: 54621 })
      })

      it('AU: the GST share is backed out of the discounted price', async () => {
        const tenantId = await createAuTenant(prisma)
        await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn', legalEntityName: 'Sydney Harbour Bistro Pty Ltd' })
        const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 5500) // subtotal 11000 inc. GST
        const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

        const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 1100,
          discountReason: 'Staff meal',
          tenders: [{ method: 'cash', amountMinor: 9900 }],
        })
        expect(res.status).toBe(200)
        const bill = res.body as BillBody
        expect(bill.totalMinor).toBe(9900)
        expect(bill.taxMinor).toBe(900) // 9900 - round(9900 * 10 / 11)
      })
    })

    describe('discount above threshold (platform/manager-auth, AD-15)', () => {
      it('rejects a discount above the threshold with no manager PIN, and with a wrong one', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000) // subtotal 20000, tax 1000, total 21000
        await createStaff(prisma, tenantId, outletId, 'Meera Manager', { isManager: true, pin: '1234' })
        const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
        const billId = (created.body as BillBody).id

        // 20% of subtotal (20000) is 4000 - 5000 clears the threshold.
        const noPin = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 5000,
          discountReason: 'Regular customer',
          tenders: [{ method: 'cash', amountMinor: 15750 }],
        })
        expect(noPin.status).toBe(400)
        expect((noPin.body as ErrorBody).error.code).toBe('manager_pin_required')

        const wrongPin = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 5000,
          discountReason: 'Regular customer',
          managerPin: '9999',
          tenders: [{ method: 'cash', amountMinor: 15750 }],
        })
        expect(wrongPin.status).toBe(401)

        expect(await prisma.bill.findUnique({ where: { id: billId } }).then((b) => b?.status)).toBe('open')
      })

      it('succeeds with a valid manager PIN, writing the audit_events row', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
        await createStaff(prisma, tenantId, outletId, 'Meera Manager', { isManager: true, pin: '1234' })
        const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
        const billId = (created.body as BillBody).id

        const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 5000,
          discountReason: 'Regular customer',
          managerPin: '1234',
          tenders: [{ method: 'cash', amountMinor: 15750 }],
        })
        expect(res.status).toBe(200)
        const bill = res.body as BillBody
        expect(bill.discountMinor).toBe(5000)
        // SE-2: tax on the discounted 15000 (750), not on 20000 (1000).
        expect(bill.taxMinor).toBe(750)
        expect(bill.totalMinor).toBe(15750)

        const auditRow = await prisma.auditEvent.findFirst({ where: { tenantId, action: 'discount_above_threshold' } })
        expect(auditRow).toMatchObject({ approverName: 'Meera Manager', reason: 'Regular customer' })
      })

      it('allows a discount below the threshold with no manager PIN at all', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000) // subtotal 20000; 20% threshold = 4000
        const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
        const billId = (created.body as BillBody).id

        const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 1000,
          discountReason: 'Loyalty rounding',
          tenders: [{ method: 'cash', amountMinor: 19950 }], // 19000 + 5% tax on the discounted value
        })
        expect(res.status).toBe(200)
        expect((res.body as BillBody).discountMinor).toBe(1000)
      })

      it('rejects a discountMinor given without a discountReason', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
        const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
        const billId = (created.body as BillBody).id

        const res = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
          discountMinor: 1000,
          tenders: [{ method: 'cash', amountMinor: 20000 }],
        })
        expect(res.status).toBe(400)
        expect((res.body as ErrorBody).error.code).toBe('validation_failed')
      })
    })
  })

  // restiq-backend#241 (Q28): the cash round-off is stored on the bill and
  // the cash tender holds what went into the drawer, so shift close balances.
  describe('cash round-off (restiq-backend#241)', () => {
    /** A finalisable bill with one line per [priceMinor, quantity], rung up by the given cashier. */
    async function billWithLines(tenantId: string, outletId: string, token: string, lines: Array<[number, number]>): Promise<{ billId: string; orderId: string }> {
      const tableId = await createTable(prisma, tenantId, outletId, `T-${uuidv7()}`)
      const orderId = ((await authed(request(httpServer).post(`/pos/v1/outlets/${outletId}/tables/${tableId}/order`), token).send()).body as OrderBody).id
      for (const [priceMinor, quantity] of lines) {
        const itemId = await createItemWithPrice(prisma, tenantId, priceMinor)
        await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), token).send({ itemId, quantity })
      }
      await authed(request(httpServer).patch(`/pos/v1/orders/${orderId}/status`), token).send({ status: 'sent' })
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), token).send()).body as BillBody).id
      return { billId, orderId }
    }

    function finalize(billId: string, token: string, tenders: object[]): request.Test {
      return authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), token).send({ tenders })
    }

    it('IN repro: rupee-rounded cash bills and a cash refund leave expected cash at 562.93, short 0.00', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const outletId = await createOutlet(prisma, tenantId)
      const cashier = await createStaff(prisma, tenantId, outletId, 'Asha')
      const manager = await createStaff(prisma, tenantId, outletId, 'Meera Manager', { isManager: true, pin: '1234' })
      await prisma.shift.updateMany({ where: { outletId, closedAt: null }, data: { floatMinor: 1000n } })

      const a = await billWithLines(tenantId, outletId, cashier.token, [[24046, 1]])
      const paidA = await finalize(a.billId, cashier.token, [{ method: 'cash', amountMinor: 24000, tenderedMinor: 50000 }])
      expect(paidA.status).toBe(200)
      const billA = paidA.body as BillBody
      expect(billA.totalMinor).toBe(24046)
      expect(billA.roundOffMinor).toBe(-46)
      expect(billA.tenders[0]).toMatchObject({ amountMinor: 24000, tenderedMinor: 50000, changeMinor: 26000 })

      const b = await billWithLines(tenantId, outletId, cashier.token, [[22993, 1], [7007, 1]])
      const paidB = await finalize(b.billId, cashier.token, [{ method: 'cash', amountMinor: 30000 }])
      expect((paidB.body as BillBody).roundOffMinor).toBeNull()

      const c = await billWithLines(tenantId, outletId, cashier.token, [[8296, 1]])
      const paidC = await finalize(c.billId, cashier.token, [{ method: 'cash', amountMinor: 8300 }])
      expect((paidC.body as BillBody).roundOffMinor).toBe(4)

      const refund = await authed(request(httpServer).post(`/pos/v1/bills/${b.billId}/refund`), manager.token).send({
        managerPin: '1234',
        reason: 'Dish sent back',
        method: 'cash',
        lines: [{ orderLineId: (await prisma.orderLine.findFirstOrThrow({ where: { orderId: b.orderId, unitPriceMinor: 7007n } })).id, quantity: 1 }],
      })
      expect(refund.status).toBe(201)

      // The invoice keeps the GST figures exact and shows the round-off, tendered and change.
      const invoice = (await authed(request(httpServer).get(`/pos/v1/bills/${a.billId}/invoice`), cashier.token)).body as InvoiceBody
      expect(invoice.totalMinor).toBe(24046)
      expect(invoice.taxMinor).toBe(0)
      expect(invoice.roundOffMinor).toBe(-46)
      expect(invoice.tenders[0]).toMatchObject({ amountMinor: 24000, tenderedMinor: 50000, changeMinor: 26000 })

      const payments = (await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`), cashier.token)).body as { byMethod: { method: string; amountMinor: number }[] }
      expect(payments.byMethod.find((m) => m.method === 'cash')?.amountMinor).toBe(62300)

      const shift = await prisma.shift.findFirstOrThrow({ where: { outletId, closedAt: null } })
      const closed = await authed(request(httpServer).post(`/pos/v1/shifts/${shift.id}/close`), cashier.token).send({ countedMinor: 56293 })
      expect(closed.status).toBe(200)
      expect(closed.body).toMatchObject({ expectedMinor: 56293, overShortMinor: 0 })
    })

    it('AU: cash rounds to the nearest 5c, GST stays on the exact total, and any other sum is refused', async () => {
      const tenantId = await createAuTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn', legalEntityName: 'Sydney Harbour Bistro Pty Ltd' })
      const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
      const cashier = await createStaff(prisma, tenantId, outletId, 'Asha')

      const bill = await billWithLines(tenantId, outletId, cashier.token, [[1234, 1]])
      const wrong = await finalize(bill.billId, cashier.token, [{ method: 'cash', amountMinor: 1240 }])
      expect(wrong.status).toBe(400)
      expect((wrong.body as ErrorBody).error.code).toBe('tender_mismatch')

      const paid = await finalize(bill.billId, cashier.token, [{ method: 'cash', amountMinor: 1235, tenderedMinor: 2000 }])
      expect(paid.status).toBe(200)
      const body = paid.body as BillBody
      expect(body).toMatchObject({ totalMinor: 1234, taxMinor: 112, roundOffMinor: 1 })
      expect(body.tenders[0]).toMatchObject({ amountMinor: 1235, tenderedMinor: 2000, changeMinor: 765 })

      const down = await billWithLines(tenantId, outletId, cashier.token, [[1232, 1]])
      expect(((await finalize(down.billId, cashier.token, [{ method: 'cash', amountMinor: 1230 }])).body as BillBody).roundOffMinor).toBe(-2)
    })

    it('split cash + UPI: only the cash share is rounded, never the whole bill', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const outletId = await createOutlet(prisma, tenantId)
      const cashier = await createStaff(prisma, tenantId, outletId, 'Asha')
      const bill = await billWithLines(tenantId, outletId, cashier.token, [[24046, 1]])

      // Whole-bill rounding (24000) would make the cash 139.50 - refused.
      const wholeBill = await finalize(bill.billId, cashier.token, [{ method: 'upi_manual', amountMinor: 10050 }, { method: 'cash', amountMinor: 13950 }])
      expect(wholeBill.status).toBe(400)
      expect((wholeBill.body as ErrorBody).error.code).toBe('tender_mismatch')

      // Cash share 139.96 rounds to 140.00.
      const paid = await finalize(bill.billId, cashier.token, [{ method: 'upi_manual', amountMinor: 10050 }, { method: 'cash', amountMinor: 14000 }])
      expect(paid.status).toBe(200)
      expect((paid.body as BillBody).roundOffMinor).toBe(4)
    })

    it('refuses tenderedMinor on a non-cash tender or below the cash amount', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

      const upi = await finalize(billId, ownerToken, [{ method: 'upi_manual', amountMinor: 21000, tenderedMinor: 21000 }])
      expect(upi.status).toBe(400)
      expect((upi.body as ErrorBody).error.code).toBe('validation_failed')
      const short = await finalize(billId, ownerToken, [{ method: 'cash', amountMinor: 21000, tenderedMinor: 20000 }])
      expect(short.status).toBe(400)
      expect((short.body as ErrorBody).error.code).toBe('validation_failed')
      expect(await prisma.tender.count({ where: { billId } })).toBe(0)
    })
  })

  describe('gapless bill numbering per outlet (AD-14)', () => {
    it('numbers bills 1, 2, 3... with no gap even after a failed finalise attempt', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)

      const first = await setUpSentOrder(tenantId, outletId, 10000)
      const firstBill = await authed(request(httpServer).post(`/pos/v1/orders/${first.orderId}/bill`), first.ownerToken).send()
      const firstBillId = (firstBill.body as BillBody).id

      // A finalise attempt that fails validation (tender mismatch) BEFORE the
      // gapless counter is ever touched - proves the failure leaves no gap.
      const failedAttempt = await authed(request(httpServer).post(`/pos/v1/bills/${firstBillId}/finalize`), first.ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 1 }],
      })
      expect(failedAttempt.status).toBe(400)

      const firstFinalized = await authed(request(httpServer).post(`/pos/v1/bills/${firstBillId}/finalize`), first.ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect(firstFinalized.status).toBe(200)
      expect((firstFinalized.body as BillBody).billNumber).toBe(1)

      const second = await setUpSentOrder(tenantId, outletId, 5000)
      const secondBill = await authed(request(httpServer).post(`/pos/v1/orders/${second.orderId}/bill`), second.ownerToken).send()
      const secondFinalized = await authed(request(httpServer).post(`/pos/v1/bills/${(secondBill.body as BillBody).id}/finalize`), second.ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 10500 }],
      })
      expect(secondFinalized.status).toBe(200)
      expect((secondFinalized.body as BillBody).billNumber).toBe(2)
    })

    it('numbers independently per outlet - a second outlet also starts at 1', async () => {
      const tenantId = await createTenant(prisma)
      const outletA = await createOutlet(prisma, tenantId, 'Outlet A')
      const outletB = await createOutlet(prisma, tenantId, 'Outlet B')

      const a = await setUpSentOrder(tenantId, outletA, 10000)
      const aBill = await authed(request(httpServer).post(`/pos/v1/orders/${a.orderId}/bill`), a.ownerToken).send()
      const aFinalized = await authed(request(httpServer).post(`/pos/v1/bills/${(aBill.body as BillBody).id}/finalize`), a.ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect((aFinalized.body as BillBody).billNumber).toBe(1)

      const b = await setUpSentOrder(tenantId, outletB, 10000)
      const bBill = await authed(request(httpServer).post(`/pos/v1/orders/${b.orderId}/bill`), b.ownerToken).send()
      const bFinalized = await authed(request(httpServer).post(`/pos/v1/bills/${(bBill.body as BillBody).id}/finalize`), b.ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })
      expect((bFinalized.body as BillBody).billNumber).toBe(1)
    })
  })

  describe('country-aware tax engine (issue #103)', () => {
    it('IN + CGST/SGST profile: splits 5% into CGST 2.5% + SGST 2.5%, summing to taxMinor', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000) // 2 x 10000 = 20000 subtotal

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const bill = res.body as BillBody
      expect(bill.pricesIncludeTax).toBe(false)
      expect(bill.taxMinor).toBe(1000)
      expect(bill.taxBreakdown).toEqual([
        { label: 'CGST', ratePercent: 2.5, amountMinor: 500 },
        { label: 'SGST', ratePercent: 2.5, amountMinor: 500 },
      ])
      expect(bill.taxBreakdown.reduce((sum, l) => sum + l.amountMinor, 0)).toBe(bill.taxMinor)
      expect(bill.totalMinor).toBe(21000)
    })

    it('IN + IGST profile: a single IGST 5% line', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Interstate supply - IGST', registrationType: 'gstin' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const bill = res.body as BillBody
      expect(bill.taxMinor).toBe(1000)
      expect(bill.taxBreakdown).toEqual([{ label: 'IGST', ratePercent: 5, amountMinor: 1000 }])
    })

    it('IN + compositionScheme: zero tax, empty breakdown', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const bill = res.body as BillBody
      expect(bill.taxMinor).toBe(0)
      expect(bill.taxBreakdown).toEqual([])
      expect(bill.totalMinor).toBe(bill.subtotalMinor)
    })

    it('AU: a single inclusive 10% GST line - subtotal already includes tax, so the total is just the subtotal', async () => {
      const tenantId = await createAuTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn', legalEntityName: 'Sydney Harbour Bistro Pty Ltd' })
      const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 5500) // 2 x 5500 = 11000 subtotal

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const bill = res.body as BillBody
      expect(bill.subtotalMinor).toBe(11000)
      expect(bill.pricesIncludeTax).toBe(true)
      expect(bill.taxMinor).toBe(1000) // 11000 - round(11000 * 10 / 11)
      expect(bill.taxBreakdown).toEqual([{ label: 'GST', ratePercent: 10, amountMinor: 1000 }])
      expect(bill.totalMinor).toBe(11000)
    })

    it('AU + not GST-registered: zero tax, no GST-inclusive total math, title should be "Receipt" on invoice', async () => {
      const tenantId = await createAuTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn', gstRegistered: false })
      const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 5500) // 2 x 5500 = 11000 subtotal

      const res = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const bill = res.body as BillBody
      expect(bill.subtotalMinor).toBe(11000)
      expect(bill.pricesIncludeTax).toBe(false)
      expect(bill.taxMinor).toBe(0)
      expect(bill.taxBreakdown).toEqual([])
      expect(bill.totalMinor).toBe(11000)
    })
  })

  describe('per-tenant GST split rounding (#244)', () => {
    const adminToken = (tenantId: string): string => signAdminToken({ id: uuidv7(), tenantId, email: 'owner@spiceroute.example' })
    const split = (bill: BillBody): number[] => bill.taxBreakdown.map((l) => l.amountMinor)

    it.each([
      ['exact_total', [722, 723], 1445],
      ['equal_half_up', [723, 723], 1446],
      ['equal_half_even', [722, 722], 1444],
    ] as const)('%s set through the owner tax settings drives the Rs 289 bill preview and finalize', async (mode, lines, taxMinor) => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin' })
      const put = await authed(request(httpServer).put('/admin/v1/tax-registration'), adminToken(tenantId)).send({ gstSplitRounding: mode })
      expect(put.status).toBe(200)
      expect((put.body as { gstSplitRounding: string }).gstSplitRounding).toBe(mode)

      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 14450) // 2 x 14450 = 28900
      const preview = (await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody
      expect(split(preview)).toEqual([...lines])
      expect(preview.taxMinor).toBe(taxMinor)
      expect(preview.gstSplitRounding).toBe(mode)

      const res = await authed(request(httpServer).post(`/pos/v1/bills/${preview.id}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 28900 + taxMinor }],
      })
      expect(res.status).toBe(200)
      const final = res.body as BillBody
      expect(split(final)).toEqual([...lines])
      expect(final.totalMinor).toBe(28900 + taxMinor)
      expect(final.gstSplitRounding).toBe(mode)
    })

    it('an open bill follows a changed setting; a finalized bill keeps its stored lines', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 14450)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id

      // No tax registration row yet: PUT creates it with the chosen rule.
      expect((await authed(request(httpServer).put('/admin/v1/tax-registration'), adminToken(tenantId)).send({ gstSplitRounding: 'equal_half_up' })).status).toBe(200)
      const open = (await authed(request(httpServer).get(`/pos/v1/bills/${billId}`), ownerToken)).body as BillBody
      expect(split(open)).toEqual([723, 723])
      expect(open.gstSplitRounding).toBe('equal_half_up')

      expect((await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 30346 }] })).status).toBe(200)

      expect((await authed(request(httpServer).put('/admin/v1/tax-registration'), adminToken(tenantId)).send({ gstSplitRounding: 'equal_half_even' })).status).toBe(200)
      const after = (await authed(request(httpServer).get(`/pos/v1/bills/${billId}`), ownerToken)).body as BillBody
      expect(split(after)).toEqual([723, 723])
      expect(after.taxMinor).toBe(1446)
      expect(after.gstSplitRounding).toBe('equal_half_up')
      const invoice = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(invoice.body).toMatchObject({ taxMinor: 1446, totalMinor: 30346 })
    })

    it('IGST and composition bills report gstSplitRounding null', async () => {
      const igstTenant = await createTenant(prisma)
      await createTaxRegistration(prisma, igstTenant, { taxProfile: 'Interstate supply - IGST', registrationType: 'gstin' })
      const igst = await setUpSentOrder(igstTenant, await createOutlet(prisma, igstTenant), 14450)
      const igstBill = (await authed(request(httpServer).post(`/pos/v1/orders/${igst.orderId}/bill`), igst.ownerToken).send()).body as BillBody
      expect(igstBill.taxBreakdown).toEqual([{ label: 'IGST', ratePercent: 5, amountMinor: 1445 }])
      expect(igstBill.gstSplitRounding).toBeNull()

      const compTenant = await createTenant(prisma, 'Composition Cafe')
      await createTaxRegistration(prisma, compTenant, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const comp = await setUpSentOrder(compTenant, await createOutlet(prisma, compTenant), 14450)
      const compBill = (await authed(request(httpServer).post(`/pos/v1/orders/${comp.orderId}/bill`), comp.ownerToken).send()).body as BillBody
      expect(compBill.taxMinor).toBe(0)
      expect(compBill.gstSplitRounding).toBeNull()
    })
  })

  describe('simulated printer spool (issue #127)', () => {
    it('spools a bill snapshot, lists it for the outlet until acked, and acks idempotently', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin', legalEntityName: 'Spice Route Hospitality Pvt Ltd' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const printed = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/print`), ownerToken).send()
      expect(printed.status).toBe(201)
      const job = printed.body as { id: string; billId: string; printedAt: string | null; payload: InvoiceBody }
      expect(job.billId).toBe(billId)
      expect(job.printedAt).toBeNull()
      expect(job.payload.title).toBe('Bill')
      expect(job.payload.totalMinor).toBe(21000)
      // CU-18: no printer at this outlet yet - the till is told, so it can show the bill on screen.
      expect((printed.body as { printerAvailable: boolean }).printerAvailable).toBe(false)
      await prisma.device.create({
        data: { id: uuidv7(), tenantId, outletId, label: 'Receipt printer', type: 'printer', hardwareKeyFingerprint: `fp-${uuidv7()}`, enrolledAt: new Date() },
      })
      expect(((await authed(request(httpServer).post(`/pos/v1/bills/${billId}/print`), ownerToken).send()).body as { printerAvailable: boolean }).printerAvailable).toBe(true)
      await prisma.printJob.deleteMany({ where: { billId, id: { not: job.id } } })

      // The snapshot is what was sent - a line added afterwards does not change it.
      const itemId = await createItemWithPrice(prisma, tenantId, 5000)
      await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), ownerToken).send({ itemId, quantity: 1 })

      const pending = await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/print-jobs`), ownerToken)
      expect(pending.status).toBe(200)
      expect((pending.body as { id: string; payload: InvoiceBody }[]).map((j) => [j.id, j.payload.totalMinor])).toEqual([[job.id, 21000]])

      // Another outlet's staff cannot read this spool.
      const otherOutletId = await createOutlet(prisma, tenantId, 'Koramangala')
      const outsider = await createStaff(prisma, tenantId, otherOutletId, 'Ravi')
      expect((await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/print-jobs`), outsider.token)).status).toBe(403)

      const acked = await authed(request(httpServer).post(`/pos/v1/print-jobs/${job.id}/printed`), ownerToken).send()
      expect(acked.status).toBe(200)
      const firstPrintedAt = (acked.body as { printedAt: string | null }).printedAt
      expect(firstPrintedAt).not.toBeNull()
      const again = await authed(request(httpServer).post(`/pos/v1/print-jobs/${job.id}/printed`), ownerToken).send()
      expect((again.body as { printedAt: string | null }).printedAt).toBe(firstPrintedAt)

      expect((await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/print-jobs`), ownerToken)).body).toEqual([])
      expect((await authed(request(httpServer).post(`/pos/v1/print-jobs/${uuidv7()}/printed`), ownerToken).send()).status).toBe(404)
    })

    it('routes to a linked printer (issue #134): it drains only its POS\'s jobs; every other printer keeps the outlet-wide queue', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin', legalEntityName: 'Spice Route Hospitality Pvt Ltd' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id
      const device = (type: 'pos' | 'printer', pairedPosId: string | null = null) =>
        prisma.device.create({
          data: { id: uuidv7(), tenantId, outletId, label: `${type}-${uuidv7().slice(-6)}`, type, hardwareKeyFingerprint: `fp-${uuidv7()}`, enrolledAt: new Date(), pairedPosId },
          select: { id: true },
        })
      const pos = await device('pos')
      const otherPos = await device('pos')
      const linkedPrinter = await device('printer', pos.id)
      const sharedPrinter = await device('printer')

      const fromLinkedPos = (await authed(request(httpServer).post(`/pos/v1/bills/${billId}/print`), ownerToken).send({ deviceId: pos.id })).body as { id: string }
      const fromOtherPos = (await authed(request(httpServer).post(`/pos/v1/bills/${billId}/print`), ownerToken).send({ deviceId: otherPos.id })).body as { id: string }
      const queue = async (deviceId?: string): Promise<string[]> =>
        ((await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/print-jobs${deviceId ? `?deviceId=${deviceId}` : ''}`), ownerToken)).body as { id: string }[]).map((j) => j.id)

      expect(await queue(linkedPrinter.id)).toEqual([fromLinkedPos.id])
      expect(await queue(sharedPrinter.id)).toEqual([fromOtherPos.id])
      expect(await queue()).toEqual([fromOtherPos.id])
      expect((await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/print-jobs?deviceId=nope`), ownerToken)).status).toBe(400)
    })
  })

  describe('GET /pos/v1/bills/:id/invoice (issue #103)', () => {
    it('200s with a pro-forma "Bill" before finalize (issue #125), then 200s with the exact InvoiceView shape and real tenders after', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin', legalEntityName: 'Spice Route Hospitality Pvt Ltd' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000) // 2 x 10000 = 20000 subtotal
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      // Issue #123: an open bill's totals are re-derived from the order's
      // current lines on every read - a line added after bill creation must
      // show up on the pro-forma invoice's subtotal/tax too.
      const itemId = await createItemWithPrice(prisma, tenantId, 5000)
      await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/lines`), ownerToken).send({ itemId, quantity: 1 })

      const proforma = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(proforma.status).toBe(200)
      const proformaInvoice = proforma.body as InvoiceBody
      expect(proformaInvoice.title).toBe('Bill')
      expect(proformaInvoice.invoiceNumber).toBeNull()
      expect(proformaInvoice.issuedAt).toBeNull()
      expect(proformaInvoice.subtotalMinor).toBe(25000)
      expect(proformaInvoice.taxMinor).toBe(1250)
      expect(proformaInvoice.totalMinor).toBe(26250)
      expect(proformaInvoice.tenders).toEqual([])
      expect(proformaInvoice.creditNotes).toEqual([])

      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 26250 }],
      })
      expect(finalized.status).toBe(200)

      const res = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(res.status).toBe(200)
      const invoice = res.body as InvoiceBody
      expect(invoice.footerMessage).toBeNull()
      expect(invoice.invoiceNumber).toBe(String((finalized.body as BillBody).billNumber))
      expect(invoice.title).toBe('Tax Invoice')
      expect(invoice.currency).toBe('INR')
      expect(invoice.seller).toMatchObject({
        legalEntityName: 'Spice Route Hospitality Pvt Ltd',
        phone: '+91 90000 00000',
        email: 'contact@test.example',
        registrationLabel: 'GSTIN',
        outletName: 'Indiranagar',
        outletAddress: 'A1',
      })
      expect(invoice.lines).toEqual([
        { name: expect.any(String) as string, quantity: 2, unitPriceMinor: 10000, lineTotalMinor: 20000, components: [] },
        { name: expect.any(String) as string, quantity: 1, unitPriceMinor: 5000, lineTotalMinor: 5000, components: [] },
      ])
      expect(invoice.subtotalMinor).toBe(25000)
      expect(invoice.taxMinor).toBe(1250)
      expect(invoice.taxBreakdown.reduce((sum, l) => sum + l.amountMinor, 0)).toBe(invoice.taxMinor)
      expect(invoice.totalMinor).toBe(26250)
      expect(invoice.pricesIncludeTax).toBe(false)
      expect(invoice.tenders).toEqual([{ id: expect.any(String) as string, method: 'cash', amountMinor: 26250, paymentIntentId: null, riskAcknowledged: false, reference: null, tenderedMinor: null, changeMinor: null, livemode: null, createdAt: expect.any(String) as string }])
      expect(invoice.creditNotes).toEqual([])
      expect(invoice.notes).toEqual([])
    })

    it('AU: an inclusive-GST bill invoices with title "Tax Invoice"', async () => {
      const tenantId = await createAuTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn' })
      const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 5500)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 11000 }],
      })
      expect(finalized.status).toBe(200)

      const res = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(res.status).toBe(200)
      const invoice = res.body as InvoiceBody
      expect(invoice.title).toBe('Tax Invoice')
      expect(invoice.currency).toBe('AUD')
      expect(invoice.seller.registrationLabel).toBe('ABN')
      expect(invoice.sacCode).toBeNull()
      expect(invoice.placeOfSupply).toBeNull()
      expect(invoice.pricesIncludeTax).toBe(true)
      expect(invoice.totalMinor).toBe(11000)
    })

    it('AU: unregistered tenant invoices with title "Receipt", zero tax, and no total uplift', async () => {
      const tenantId = await createAuTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'Australia GST', registrationType: 'abn', gstRegistered: false })
      await prisma.tenant.update({ where: { id: tenantId }, data: { brandingTokens: { receiptFooter: 'Tax-free receipt footer' } } })
      const outletId = await createOutlet(prisma, tenantId, 'Darling Harbour')
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 5500) // 2 x 5500 = 11000 subtotal
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 11000 }],
      })
      expect(finalized.status).toBe(200)

      const res = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(res.status).toBe(200)
      const invoice = res.body as InvoiceBody
      expect(invoice.title).toBe('Receipt')
      expect(invoice.footerMessage).toBe('Tax-free receipt footer')
      expect(invoice.currency).toBe('AUD')
      expect(invoice.seller.phone).toBe('+61 2 9000 0000')
      expect(invoice.seller.email).toBe('contact@test.example')
      expect(invoice.taxMinor).toBe(0)
      expect(invoice.taxBreakdown).toEqual([])
      expect(invoice.notes).toEqual(['Not registered for GST - this is a receipt, not a tax invoice'])
      expect(invoice.totalMinor).toBe(11000)
    })

    it('IN (PE-18/CU-10): a GST "Tax Invoice" with SAC 996331, place of supply from the GSTIN, the variant on the line and the token number', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST - CGST/SGST split', registrationType: 'gstin', registrationNumber: '29ABCDE1234F1Z5' })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const plain = await prisma.orderLine.findFirstOrThrow({ where: { orderId }, include: { item: true } })
      const variant = await prisma.itemVariant.create({ data: { tenantId, itemId: plain.itemId!, name: 'Half', sortOrder: 0 } })
      await prisma.orderLine.update({ where: { id: plain.id }, data: { variantId: variant.id } })
      await prisma.order.update({ where: { id: orderId }, data: { tokenNumber: 23 } })
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id
      await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] })

      const invoice = (await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)).body as InvoiceBody
      expect(invoice.title).toBe('Tax Invoice')
      expect(invoice.seller.registrationNumber).toBe('29ABCDE1234F1Z5')
      expect(invoice.sacCode).toBe('996331')
      expect(invoice.placeOfSupply).toBe('Karnataka (29)')
      expect(invoice.tokenNumber).toBe(23)
      expect(invoice.lines[0].name).toBe(`${plain.item!.name} (Half)`)
      // Tax maths untouched.
      expect(invoice.taxMinor).toBe(1000)
    })

    it('IN composition tenant: titled "Bill of Supply" - a composition dealer cannot issue a tax invoice', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id
      await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 20000 }] })
      const invoice = (await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)).body as InvoiceBody
      expect(invoice.title).toBe('Bill of Supply')
      expect(invoice.placeOfSupply).toBeNull()
    })

    it('composition tenant: the statutory note carries through to the invoice', async () => {
      const tenantId = await createTenant(prisma)
      await createTaxRegistration(prisma, tenantId, { taxProfile: 'India GST', registrationType: 'gstin', compositionScheme: true })
      const outletId = await createOutlet(prisma, tenantId)
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id

      const finalized = await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 20000 }],
      })
      expect(finalized.status).toBe(200)

      const res = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), ownerToken)
      expect(res.status).toBe(200)
      const invoice = res.body as InvoiceBody
      expect(invoice.taxMinor).toBe(0)
      expect(invoice.taxBreakdown).toEqual([])
      expect(invoice.notes).toEqual(['Composition taxable person, not eligible to collect tax on supplies'])
    })

    it('enforces cross-tenant isolation - a bill from another tenant 404s, not a leaked invoice', async () => {
      const tenantA = await createTenant(prisma, 'Tenant A')
      const outletA = await createOutlet(prisma, tenantA)
      const { orderId, ownerToken } = await setUpSentOrder(tenantA, outletA, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id
      await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({
        tenders: [{ method: 'cash', amountMinor: 21000 }],
      })

      const tenantB = await createTenant(prisma, 'Tenant B')
      const outletB = await createOutlet(prisma, tenantB)
      const otherStaff = await createStaff(prisma, tenantB, outletB, 'Other Staff')

      const res = await authed(request(httpServer).get(`/pos/v1/bills/${billId}/invoice`), otherStaff.token)
      expect(res.status).toBe(404)
    })
  })
  // issue #158: today's payment history at the outlet.
  describe('GET /pos/v1/outlets/:outletId/payments', () => {
    interface PaymentsBody {
      outletId: string
      date: string
      currency: string
      totalMinor: number
      count: number
      byMethod: Array<{ method: string; count: number; amountMinor: number }>
      payments: Array<{ id: string; billNumber: number | null; tableLabel: string | null; method: string; amountMinor: number; reference: string | null; takenBy: { name: string } | null; createdAt: string }>
    }

    async function finalizedBill(tenantId: string, outletId: string, tenders: Array<Record<string, unknown>>): Promise<{ orderId: string; ownerToken: string; billId: string }> {
      const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
      const created = await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()
      const billId = (created.body as BillBody).id
      await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders }).expect(200)
      return { orderId, ownerToken, billId }
    }

    it('lists only today\'s tenders on finalized bills at this outlet, newest first, with per-method totals', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const otherOutletId = await createOutlet(prisma, tenantId, 'Koramangala')

      const first = await finalizedBill(tenantId, outletId, [{ method: 'cash', amountMinor: 21000 }])
      const second = await finalizedBill(tenantId, outletId, [
        { method: 'upi_manual', amountMinor: 11000, riskAcknowledged: true },
        { method: 'external', amountMinor: 10000, reference: 'EFT-1' },
      ])
      // Elsewhere: another outlet's bill, a still-open bill here, and a two-day-old tender here.
      await finalizedBill(tenantId, otherOutletId, [{ method: 'cash', amountMinor: 21000 }])
      const open = await setUpSentOrder(tenantId, outletId, 10000)
      await authed(request(httpServer).post(`/pos/v1/orders/${open.orderId}/bill`), open.ownerToken).send()
      const stale = await finalizedBill(tenantId, outletId, [{ method: 'cash', amountMinor: 21000 }])
      await prisma.tender.updateMany({ where: { billId: stale.billId }, data: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } })

      const res = await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`), first.ownerToken).expect(200)
      const body = res.body as PaymentsBody
      expect(body.outletId).toBe(outletId)
      expect(body.currency).toBe('INR')
      expect(body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(body.count).toBe(3)
      expect(body.totalMinor).toBe(42000)
      // The two tenders of one bill are written in one transaction, so their order is a tie; newest-first holds across bills.
      expect(body.payments.map((p) => p.method).slice(0, 2).sort()).toEqual(['external', 'upi_manual'])
      expect(body.payments[2]?.method).toBe('cash')
      expect(body.payments[2]?.amountMinor).toBe(21000)
      expect(body.payments[2]?.takenBy?.name).toBe('Asha')
      expect(body.payments[2]?.tableLabel).toBe('T1')
      expect(body.payments[2]?.billNumber).toBe(1)
      expect(body.payments.find((p) => p.method === 'external')?.reference).toBe('EFT-1')
      expect(body.byMethod).toEqual([
        { method: 'cash', count: 1, amountMinor: 21000 },
        { method: 'upi_manual', count: 1, amountMinor: 11000 },
        { method: 'external', count: 1, amountMinor: 10000 },
      ])
      void second
    })

    // #316: card payments captured after the bill was settled another way are owed back - listed so staff refund them.
    describe('refundsDue', () => {
      interface RefundDueBody { id: string; billId: string; billNumber: number | null; orderId: string; tableLabel: string | null; tokenNumber: number | null; method: string; amountMinor: number; flaggedAt: string }
      const DAY_MS = 24 * 60 * 60 * 1000

      // Expired, so it does not hold the bill open for a cash settle; confirmIntent still captures it (ADR-011).
      async function pendingIntent(bill: { tenantId: string; outletId: string; billId: string }, rail: 'card_online' | 'card_terminal' | 'upi_qr', amountMinor: number): Promise<string> {
        const intent = await prisma.paymentIntent.create({
          data: { tenantId: bill.tenantId, outletId: bill.outletId, billId: bill.billId, rail, provider: 'simulated', amountMinor: BigInt(amountMinor), currency: 'INR', status: 'expired', clientKey: uuidv7(), clientPayload: { simulated: true }, expiresAt: new Date(Date.now() - 1000) },
        })
        return intent.id
      }

      /** A bill paid in cash, then a card capture lands on it - the real confirmIntent late-capture path. */
      async function lateCapture(tenantId: string, outletId: string, amountMinor: number): Promise<{ intentId: string; billId: string; orderId: string; ownerToken: string }> {
        const { orderId, ownerToken } = await setUpSentOrder(tenantId, outletId, 10000)
        const billId = ((await authed(request(httpServer).post(`/pos/v1/orders/${orderId}/bill`), ownerToken).send()).body as BillBody).id
        const intentId = await pendingIntent({ tenantId, outletId, billId }, 'card_online', amountMinor)
        await authed(request(httpServer).post(`/pos/v1/bills/${billId}/finalize`), ownerToken).send({ tenders: [{ method: 'cash', amountMinor: 21000 }] }).expect(200)
        const row = await prisma.$transaction((tx) => confirmIntent(tx, { tenantId, intentId }))
        expect(row.failureReason).toBe(LATE_CAPTURE_REFUND_DUE)
        return { intentId, billId, orderId, ownerToken }
      }

      it('lists late captures at this outlet from the last 7 days, newest first, outside the tender totals', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const otherOutletId = await createOutlet(prisma, tenantId, 'Koramangala')
        const otherTenant = await createTenant(prisma, 'Other')
        const otherTenantOutlet = await createOutlet(prisma, otherTenant)

        const late = await lateCapture(tenantId, outletId, 21000)
        // Stripe succeeded after staff cancelled the attempt: flagged on a cancelled intent, no succeededAt.
        const cancelledBill = await finalizedBill(tenantId, outletId, [{ method: 'cash', amountMinor: 21000 }])
        const cancelledId = await pendingIntent({ tenantId, outletId, billId: cancelledBill.billId }, 'card_terminal', 5000)
        await prisma.paymentIntent.update({ where: { id: cancelledId }, data: { status: 'cancelled', failureReason: LATE_CAPTURE_REFUND_DUE } })
        // Yesterday's flag still shows; one 8 days old does not.
        const yesterday = await lateCapture(tenantId, outletId, 3000)
        await prisma.paymentIntent.update({ where: { id: yesterday.intentId }, data: { succeededAt: new Date(Date.now() - DAY_MS) } })
        const old = await lateCapture(tenantId, outletId, 4000)
        await prisma.paymentIntent.update({ where: { id: old.intentId }, data: { succeededAt: new Date(Date.now() - 8 * DAY_MS) } })
        // Not refunds: an ordinary card payment, and refund-due captures at another outlet / tenant.
        const { orderId: paidOrderId, ownerToken: paidToken } = await setUpSentOrder(tenantId, outletId, 10000)
        const paidBillId = ((await authed(request(httpServer).post(`/pos/v1/orders/${paidOrderId}/bill`), paidToken).send()).body as BillBody).id
        const paidIntentId = await pendingIntent({ tenantId, outletId, billId: paidBillId }, 'card_online', 21000)
        await prisma.$transaction((tx) => confirmIntent(tx, { tenantId, intentId: paidIntentId }))
        await authed(request(httpServer).post(`/pos/v1/bills/${paidBillId}/finalize`), paidToken).send({ tenders: [] }).expect(200)
        await lateCapture(tenantId, otherOutletId, 21000)
        await lateCapture(otherTenant, otherTenantOutlet, 21000)

        const body = (await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`), late.ownerToken).expect(200)).body as PaymentsBody & { refundsDue: RefundDueBody[] }
        expect(body.refundsDue.map((r) => r.id)).toEqual([cancelledId, late.intentId, yesterday.intentId])
        const lateBill = await prisma.bill.findUniqueOrThrow({ where: { id: late.billId } })
        const lateOrder = await prisma.order.findUniqueOrThrow({ where: { id: late.orderId } })
        const { flaggedAt, ...lateEntry } = body.refundsDue[1]
        expect(Number.isNaN(Date.parse(flaggedAt))).toBe(false)
        expect(lateEntry).toEqual({
          id: late.intentId,
          billId: late.billId,
          billNumber: lateBill.billNumber,
          orderId: late.orderId,
          tableLabel: 'T1',
          tokenNumber: lateOrder.tokenNumber,
          method: 'card_online',
          amountMinor: 21000,
          livemode: null,
        })
        expect(body.refundsDue[0]).toMatchObject({ billId: cancelledBill.billId, method: 'card_terminal', amountMinor: 5000 })
        // Tenders only: the late captures added nothing - four cash bills here plus the one ordinary card payment.
        expect(body.count).toBe(5)
        expect(body.totalMinor).toBe(4 * 21000 + 21000)
        expect(body.payments.map((p) => p.method).sort()).toEqual(['card_online', 'cash', 'cash', 'cash', 'cash'])
        expect(body.byMethod).toEqual([
          { method: 'cash', count: 4, amountMinor: 84000 },
          { method: 'card_online', count: 1, amountMinor: 21000 },
        ])
      })

      it('is an empty list when nothing is owed', async () => {
        const tenantId = await createTenant(prisma)
        const outletId = await createOutlet(prisma, tenantId)
        const staff = await createStaff(prisma, tenantId, outletId, 'Asha')
        const body = (await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`), staff.token).expect(200)).body as { refundsDue: unknown[] }
        expect(body.refundsDue).toEqual([])
      })
    })

    it('404s for an outlet outside the tenant', async () => {
      const tenantId = await createTenant(prisma)
      const outletId = await createOutlet(prisma, tenantId)
      const otherTenant = await createTenant(prisma, 'Other')
      const otherOutlet = await createOutlet(prisma, otherTenant)
      const staff = await createStaff(prisma, tenantId, outletId, 'Asha')
      await authed(request(httpServer).get(`/pos/v1/outlets/${otherOutlet}/payments`), staff.token).expect(404)
      await request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`).expect(401)
    })
  })
})
