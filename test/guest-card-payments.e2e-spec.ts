// #284: card payments on the guest's phone (Stripe direct charges on the restaurant's
// connected account), end to end against the real database. Stripe itself is a fake
// (StripeService overridden) - nothing here reaches Stripe.
import { INestApplication } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import * as argon2 from 'argon2'
import Stripe from 'stripe'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AppModule } from '../src/app.module'
import { createPrismaClient, PrismaClient } from '../src/db/client'
import { signPosToken, StripeService, uuidv7 } from '../src/platform'

interface BillBody {
  id: string
  status: 'open' | 'finalized'
  totalMinor: number
  tenders: { method: string; amountMinor: number }[]
  shares: { guestId: string; amountMinor: number; status: 'outstanding' | 'paid'; payerPhone: string | null }[]
  paymentsAvailable: boolean
  cardPayments: { provider: string; publishableKey: string; stripeAccountId: string; allowedMethods: string[] } | null
}
interface StartBody {
  intentId: string
  clientSecret: string
  amountMinor: number
  currency: string
}
interface ErrorBody {
  error: { code: string; message: string }
}

type FakePi = { id: string; object: 'payment_intent'; amount: number; currency: string; status: Stripe.PaymentIntent.Status; client_secret: string; metadata: Record<string, string>; last_payment_error: null }

/** Just enough of the Stripe client for #284, recording every call. */
class FakeStripe {
  readonly intents = new Map<string, FakePi>()
  readonly calls: { method: string; params: unknown; options: unknown }[] = []
  /** Set: Stripe can't be reached. */
  down = false
  readonly paymentIntents = {
    create: (params: { amount: number; currency: string; metadata: Record<string, string> }, options: unknown) => {
      this.calls.push({ method: 'create', params, options })
      const id = `pi_e2e_${this.intents.size + 1}`
      const pi: FakePi = { id, object: 'payment_intent', amount: params.amount, currency: params.currency, status: 'requires_payment_method', client_secret: `${id}_secret`, metadata: params.metadata, last_payment_error: null }
      this.intents.set(id, pi)
      return Promise.resolve(pi)
    },
    retrieve: (id: string, _params: unknown, options: unknown) => {
      this.calls.push({ method: 'retrieve', params: id, options })
      if (this.down) return Promise.reject(new Stripe.errors.StripeConnectionError({ message: 'connection refused', type: 'api_error' }))
      return Promise.resolve(this.intents.get(id))
    },
    cancel: (id: string, _params: unknown, options: unknown) => {
      this.calls.push({ method: 'cancel', params: id, options })
      if (this.down) return Promise.reject(new Stripe.errors.StripeConnectionError({ message: 'connection refused', type: 'api_error' }))
      const pi = this.intents.get(id)
      // Like Stripe: a payment that went through, or is being charged, can't be cancelled.
      if (pi?.status === 'succeeded' || pi?.status === 'processing') return Promise.reject(new Stripe.errors.StripeInvalidRequestError({ message: `status is ${pi.status}`, type: 'invalid_request_error' }))
      if (pi) pi.status = 'canceled'
      return Promise.resolve(pi)
    },
  }
}

const ACCOUNT = 'acct_e2e_restaurant'
const SANDBOX_ACCOUNT = 'acct_e2e_restaurant_sandbox'
const CONNECT_SECRET = 'whsec_connect_e2e'

async function wipe(prisma: PrismaClient): Promise<void> {
  await prisma.cartLineModifier.deleteMany()
  await prisma.cartLine.deleteMany()
  await prisma.creditNote.deleteMany()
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
  await prisma.shift.deleteMany()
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
  await prisma.tenantPaymentAccount.deleteMany()
  await prisma.tenant.deleteMany()
  await prisma.tenantRegistryEntry.deleteMany()
  await prisma.onboardingDraft.deleteMany()
}

describe('/guest/v1 card payments via Stripe (#284, e2e)', () => {
  let app: INestApplication
  let prisma: PrismaClient
  let httpServer: Parameters<typeof request>[0]
  let stripe: FakeStripe
  // #331: the sandbox client (StripeService.client('test')).
  let sandbox: FakeStripe
  const saved = { pk: process.env.STRIPE_PUBLISHABLE_KEY, sk: process.env.STRIPE_SECRET_KEY, wh: process.env.STRIPE_CONNECT_WEBHOOK_SECRET }

  beforeAll(async () => {
    prisma = createPrismaClient()
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_e2e'
    process.env.STRIPE_SECRET_KEY = 'sk_test_never_called'
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = CONNECT_SECRET
    const real = new StripeService()
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(StripeService)
      .useValue({ client: (mode?: string) => (mode === 'test' ? sandbox : stripe), constructEvent: real.constructEvent.bind(real) })
      .compile()
    // rawBody: as main.ts - the Connect webhook verifies its signature over the raw bytes.
    app = moduleRef.createNestApplication({ rawBody: true })
    await app.init()
    httpServer = app.getHttpServer() as Parameters<typeof request>[0]
  })

  afterAll(async () => {
    await wipe(prisma)
    await app.close()
    await prisma.$disconnect()
    for (const [name, value] of [['STRIPE_PUBLISHABLE_KEY', saved.pk], ['STRIPE_SECRET_KEY', saved.sk], ['STRIPE_CONNECT_WEBHOOK_SECRET', saved.wh]] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  beforeEach(async () => {
    stripe = new FakeStripe()
    sandbox = new FakeStripe()
    await wipe(prisma)
  })

  afterEach(() => {
    process.env.PAYMENTS_SIMULATOR = 'on'
  })

  const authed = (req: request.Test, token: string) => req.set('Authorization', `Bearer ${token}`)

  /** A Live AU tenant whose Stripe account is active, a table, and an order placed by `guests` guests at 1000 each. */
  async function liveTable(opts: { guests: number; live?: boolean; active?: boolean; kiosk?: boolean; sandbox?: boolean; account?: string }) {
    const tenantId = uuidv7()
    await prisma.tenantRegistryEntry.create({ data: { tenantId, region: 'in-mumbai', lifecycle: 'active' } })
    await prisma.tenant.create({
      data: {
        id: tenantId,
        name: 'Card Co',
        registeredAddress: '1 Test Street',
        contactName: 'Test',
        contactEmail: 'contact@test.example',
        contactPhone: '+61 400 000 000',
        country: 'AU',
        status: 'active',
        plan: 'standard',
        billingPeriod: 'monthly',
        liveSince: opts.live === false ? null : new Date(Date.now() - 60_000),
      },
    })
    await prisma.tenantPaymentAccount.create({
      data: { tenantId, stripeAccountId: opts.account ?? ACCOUNT, cardPaymentsActive: opts.active ?? true, feePercentBps: 250, feeFixedMinor: 30n, ...(opts.sandbox ? { testStripeAccountId: SANDBOX_ACCOUNT, testCardPaymentsActive: true } : {}) },
    })
    const brand = await prisma.brand.create({ data: { tenantId, name: 'Card Brand' } })
    const outlet = await prisma.outlet.create({ data: { tenantId, brandId: brand.id, name: 'Main', address: 'A1', type: 'dine_in', timezone: 'Australia/Sydney' } })
    await prisma.outletCapability.create({ data: { tenantId, outletId: outlet.id, key: opts.kiosk ? 'kiosk' : 'qr_ordering', enabled: true } })
    const category = await prisma.menuCategory.create({ data: { tenantId, name: 'Mains', sortOrder: 0 } })
    const item = await prisma.menuItem.create({ data: { tenantId, categoryId: category.id, name: 'Dish', shortName: 'D', available: true } })
    await prisma.itemPrice.create({ data: { tenantId, itemId: item.id, priceMinor: 1000n, currency: 'AUD' } })

    let tokens: string[]
    if (opts.kiosk) {
      const device = await prisma.device.create({
        data: { tenantId, outletId: outlet.id, label: 'KIOSK-1', type: 'kiosk', status: 'active', hardwareKeyFingerprint: `fp-${uuidv7()}`, enrolledAt: new Date() },
      })
      const res = await request(httpServer).post('/guest/v1/kiosk/sessions').send({ outletId: outlet.id, deviceId: device.id })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
      tokens = [(res.body as { token: string }).token]
    } else {
      const floor = await prisma.floor.create({ data: { tenantId, outletId: outlet.id, name: 'Ground' } })
      const table = await prisma.diningTable.create({ data: { tenantId, floorId: floor.id, label: 'T1', x: 0, y: 0, width: 10, height: 10, shape: 'square', seatCapacity: 8 } })
      const start = await request(httpServer).post('/guest/v1/sessions').send({ outletId: outlet.id, tableId: table.id, name: 'Guest 1', phone: '+61 400 000 001' })
      expect(start.status, JSON.stringify(start.body)).toBe(201)
      const { token, pin } = start.body as { token: string; pin: string }
      tokens = [token]
      for (let i = 2; i <= opts.guests; i++) {
        const join = await request(httpServer).post('/guest/v1/sessions/join').send({ outletId: outlet.id, tableId: table.id, pin, name: `Guest ${i}` })
        tokens.push((join.body as { token: string }).token)
      }
    }
    for (const token of tokens) {
      expect((await authed(request(httpServer).post('/guest/v1/cart/lines'), token).send({ itemId: item.id, quantity: 1 })).status).toBe(201)
    }
    const placed = await authed(request(httpServer).post('/guest/v1/orders'), tokens[0]).send({})
    expect(placed.status, JSON.stringify(placed.body)).toBe(201)
    const orderId = (placed.body as { orderId: string }).orderId
    const bill = await authed(request(httpServer).post(`/guest/v1/orders/${orderId}/bill`), tokens[0]).send()
    expect(bill.status, JSON.stringify(bill.body)).toBe(201)
    return { tenantId, outletId: outlet.id, tokens, bill: bill.body as BillBody }
  }

  function succeed(intentId: string) {
    const pi = [...stripe.intents.values()].find((p) => p.metadata.intentId === intentId)
    if (!pi) throw new Error('no such fake PaymentIntent')
    pi.status = 'succeeded'
    return pi
  }

  it('a Live tenant with an active account offers card payments in the bill view', async () => {
    process.env.PAYMENTS_SIMULATOR = 'off'
    const { bill } = await liveTable({ guests: 1 })
    expect(bill.cardPayments).toEqual({ provider: 'stripe', publishableKey: 'pk_test_e2e', stripeAccountId: ACCOUNT, allowedMethods: ['card', 'apple_pay', 'google_pay'] })
    expect(bill.paymentsAvailable).toBe(true)
  })

  it('Test mode, an inactive account, or a kiosk session: no cardPayments and card-payment is 409 provider_unavailable', async () => {
    process.env.PAYMENTS_SIMULATOR = 'off'
    for (const opts of [{ guests: 1, live: false }, { guests: 1, active: false }, { guests: 1, kiosk: true }]) {
      await wipe(prisma)
      const { tokens, bill } = await liveTable(opts)
      expect(bill.cardPayments, JSON.stringify(opts)).toBeNull()
      // Test mode keeps the simulator; a Live tenant without card payments has nothing.
      expect(bill.paymentsAvailable, JSON.stringify(opts)).toBe(opts.live === false)
      const res = await authed(request(httpServer).post(`/guest/v1/bills/${bill.id}/card-payment`), tokens[0]).send({})
      expect(res.status, JSON.stringify(opts)).toBe(409)
      expect((res.body as ErrorBody).error.code).toBe('provider_unavailable')
    }
    expect(stripe.calls).toHaveLength(0)
  })

  it('#331 a Test-mode tenant on a server with a sandbox key pays on the Stripe sandbox, settled by sync there', async () => {
    process.env.PAYMENTS_SIMULATOR = 'off'
    process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_sandbox_never_called'
    process.env.STRIPE_TEST_PUBLISHABLE_KEY = 'pk_test_sandbox'
    try {
      const { tokens, bill } = await liveTable({ guests: 1, live: false, sandbox: true })
      expect(bill.cardPayments).toMatchObject({ publishableKey: 'pk_test_sandbox', stripeAccountId: SANDBOX_ACCOUNT })
      const res = await authed(request(httpServer).post(`/guest/v1/bills/${bill.id}/card-payment`), tokens[0]).send({})
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const started = res.body as StartBody
      expect(sandbox.calls[0]).toMatchObject({ method: 'create', options: { stripeAccount: SANDBOX_ACCOUNT } })
      expect(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: started.intentId } })).toMatchObject({ livemode: false })
      const pi = [...sandbox.intents.values()][0]
      pi.status = 'succeeded'
      const synced = await authed(request(httpServer).post(`/guest/v1/card-payments/${started.intentId}/sync`), tokens[0]).send({})
      expect((synced.body as BillBody).tenders).toEqual([expect.objectContaining({ method: 'card_online', amountMinor: bill.totalMinor })])
      expect(stripe.calls).toHaveLength(0)
    } finally {
      delete process.env.STRIPE_TEST_SECRET_KEY
      delete process.env.STRIPE_TEST_PUBLISHABLE_KEY
    }
  })

  it('a share: direct charge with the platform fee, reused on a retry, settled by sync', async () => {
    const { tokens, bill } = await liveTable({ guests: 2 })
    const share = bill.shares[0]
    const url = `/guest/v1/bills/${bill.id}/card-payment`
    const first = await authed(request(httpServer).post(url), tokens[0]).send({ guestId: share.guestId, payerPhone: '+61 411 111 111' })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const started = first.body as StartBody
    expect(started).toMatchObject({ amountMinor: share.amountMinor, currency: 'AUD', clientSecret: 'pi_e2e_1_secret' })
    expect(stripe.calls[0]).toMatchObject({
      method: 'create',
      params: { amount: share.amountMinor, currency: 'aud', automatic_payment_methods: { enabled: true }, application_fee_amount: Math.round((share.amountMinor * 250) / 10_000) + 30, metadata: { billId: bill.id, intentId: started.intentId, guestId: share.guestId } },
      options: { stripeAccount: ACCOUNT, idempotencyKey: `restiq-card-payment-${started.intentId}` },
    })
    expect(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: started.intentId } })).toMatchObject({ provider: 'stripe', rail: 'card_online', status: 'pending', providerRef: 'pi_e2e_1' })

    const again = await authed(request(httpServer).post(url), tokens[1]).send({ guestId: share.guestId })
    expect((again.body as StartBody).intentId).toBe(started.intentId)
    expect(stripe.intents.size).toBe(1)

    // Not paid yet: sync changes nothing.
    const early = await authed(request(httpServer).post(`/guest/v1/card-payments/${started.intentId}/sync`), tokens[0]).send({})
    expect(early.status).toBe(200)
    expect((early.body as BillBody).shares[0].status).toBe('outstanding')

    succeed(started.intentId)
    for (let i = 0; i < 2; i++) {
      const synced = await authed(request(httpServer).post(`/guest/v1/card-payments/${started.intentId}/sync`), tokens[0]).send({})
      expect(synced.status).toBe(200)
      const view = synced.body as BillBody
      expect(view.shares.find((s) => s.guestId === share.guestId)).toMatchObject({ status: 'paid', payerPhone: '+61 411 111 111' })
      expect(view.status).toBe('open')
      expect(view.tenders).toEqual([expect.objectContaining({ method: 'card_online', amountMinor: share.amountMinor })])
    }

    const paidAgain = await authed(request(httpServer).post(url), tokens[0]).send({ guestId: share.guestId })
    expect((paidAgain.body as ErrorBody).error.code).toBe('share_already_paid')
    const whole = await authed(request(httpServer).post(url), tokens[0]).send({})
    expect((whole.body as ErrorBody).error.code).toBe('partial_payment_exists')
  })

  it('the whole bill, settled by a signed Connect webhook, completes the bill', async () => {
    const { tokens, bill } = await liveTable({ guests: 2 })
    const res = await authed(request(httpServer).post(`/guest/v1/bills/${bill.id}/card-payment`), tokens[0]).send({})
    const started = res.body as StartBody
    expect(started.amountMinor).toBe(bill.totalMinor)

    const pi = succeed(started.intentId)
    const payload = JSON.stringify({ id: 'evt_e2e', object: 'event', type: 'payment_intent.succeeded', account: ACCOUNT, data: { object: pi } })
    const signer = new Stripe('sk_test_never_called')
    const bad = await request(httpServer).post('/webhooks/stripe/connect').set('Content-Type', 'application/json').set('Stripe-Signature', signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_wrong' })).send(payload)
    expect(bad.status).toBe(400)

    const wrongAccount = JSON.stringify({ id: 'evt_e2e_x', object: 'event', type: 'payment_intent.succeeded', account: 'acct_someone_else', data: { object: pi } })
    const ignored = await request(httpServer).post('/webhooks/stripe/connect').set('Content-Type', 'application/json').set('Stripe-Signature', signer.webhooks.generateTestHeaderString({ payload: wrongAccount, secret: CONNECT_SECRET })).send(wrongAccount)
    expect(ignored.body).toEqual({ received: true, result: 'ignored' })

    const ok = await request(httpServer).post('/webhooks/stripe/connect').set('Content-Type', 'application/json').set('Stripe-Signature', signer.webhooks.generateTestHeaderString({ payload, secret: CONNECT_SECRET })).send(payload)
    expect(ok.body).toEqual({ received: true, result: 'applied' })

    const final = await prisma.bill.findUniqueOrThrow({ where: { id: bill.id }, include: { tenders: true, shares: true } })
    expect(final.status).toBe('finalized')
    expect(final.tenders).toHaveLength(1)
    expect(final.tenders[0]).toMatchObject({ method: 'card_online', amountMinor: BigInt(bill.totalMinor) })
    expect(final.shares.every((s) => s.status === 'paid')).toBe(true)

    // Late: a second whole-bill attempt that somehow captured is flagged for a refund, never a second tender.
    const late = await prisma.paymentIntent.create({
      data: { tenantId: final.tenantId, outletId: final.outletId, billId: bill.id, rail: 'card_online', provider: 'stripe', amountMinor: BigInt(bill.totalMinor), currency: 'AUD', status: 'pending', clientKey: 'stripe:pi_late', providerRef: 'pi_late', clientPayload: {}, expiresAt: new Date() },
    })
    stripe.intents.set('pi_late', { ...pi, id: 'pi_late', metadata: { ...pi.metadata, intentId: late.id } })
    const lateEvent = JSON.stringify({ id: 'evt_late', object: 'event', type: 'payment_intent.succeeded', account: ACCOUNT, data: { object: stripe.intents.get('pi_late') } })
    await request(httpServer).post('/webhooks/stripe/connect').set('Content-Type', 'application/json').set('Stripe-Signature', signer.webhooks.generateTestHeaderString({ payload: lateEvent, secret: CONNECT_SECRET })).send(lateEvent)
    expect(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ status: 'succeeded', failureReason: 'late_capture_refund_due' })
    expect(await prisma.tender.count({ where: { billId: bill.id } })).toBe(1)
  })

  it('a bill changed after the attempt started: the old PaymentIntent is cancelled at Stripe and a new one made', async () => {
    const { tenantId, tokens, bill } = await liveTable({ guests: 1 })
    const url = `/guest/v1/bills/${bill.id}/card-payment`
    const first = (await authed(request(httpServer).post(url), tokens[0]).send({})).body as StartBody
    // Staff add a line to the order - the total rises.
    const order = await prisma.bill.findUniqueOrThrow({ where: { id: bill.id }, select: { orderId: true } })
    const line = await prisma.orderLine.findFirstOrThrow({ where: { orderId: order.orderId } })
    await prisma.orderLine.create({ data: { ...line, id: uuidv7(), tenantId, guestId: null, guestName: null, createdAt: new Date() } })
    const second = (await authed(request(httpServer).post(url), tokens[0]).send({})).body as StartBody
    expect(second.intentId).not.toBe(first.intentId)
    expect(second.amountMinor).toBeGreaterThan(first.amountMinor)
    expect(stripe.calls.some((c) => c.method === 'cancel' && c.params === 'pi_e2e_1')).toBe(true)
    expect(await prisma.paymentIntent.findUniqueOrThrow({ where: { id: first.intentId } })).toMatchObject({ status: 'cancelled', failureReason: 'superseded' })
  })

  // #340: a guest opened card payment on the phone and left - staff see it, and a manager's PIN releases the bill.
  describe('staff cancel a guest\'s phone card payment (#340)', () => {
    const PIN = '2468'

    async function staffAt(tenantId: string, outletId: string, roleName: string, pin?: string): Promise<string> {
      const role = await prisma.role.create({ data: { tenantId, name: roleName, isSystem: true, isManager: roleName === 'Manager' } })
      const staff = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name: `${roleName} One`, pinHash: pin ? await argon2.hash(pin) : undefined } })
      return signPosToken({ sessionVersion: 0, id: staff.id, tenantId, outletId, name: staff.name })
    }

    async function held(opts: { guests?: number; share?: boolean } = {}) {
      const t = await liveTable({ guests: opts.guests ?? 1 })
      const guestId = opts.share ? t.bill.shares[0].guestId : undefined
      const res = await authed(request(httpServer).post(`/guest/v1/bills/${t.bill.id}/card-payment`), t.tokens[0]).send({ guestId })
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      const cashier = await staffAt(t.tenantId, t.outletId, 'Cashier')
      const manager = await staffAt(t.tenantId, t.outletId, 'Manager', PIN)
      await prisma.shift.create({ data: { tenantId: t.tenantId, outletId: t.outletId, openedByStaffId: (await prisma.staffUser.findFirstOrThrow({ where: { tenantId: t.tenantId } })).id, floatMinor: 0n } })
      return { ...t, cashier, manager, intentId: (res.body as StartBody).intentId }
    }

    const cancel = (id: string, token: string, body: Record<string, unknown> = { managerPin: PIN, reason: 'Guest left' }) => authed(request(httpServer).post(`/pos/v1/payment-intents/${id}/cancel-guest-payment`), token).send(body)
    const waiting = async (billId: string, token: string) => (await authed(request(httpServer).get(`/pos/v1/bills/${billId}/intents/active`), token).expect(200)).body as { intent: unknown; guestPayments: unknown[] }
    const payCash = (bill: BillBody, token: string) => authed(request(httpServer).post(`/pos/v1/bills/${bill.id}/finalize`), token).send({ tenders: [{ method: 'cash', amountMinor: bill.totalMinor }] })
    const row = (id: string) => prisma.paymentIntent.findUniqueOrThrow({ where: { id }, include: { tender: true } })
    const audits = (tenantId: string) => prisma.auditEvent.findMany({ where: { tenantId, action: 'payment.guest_card_cancelled' } })

    it('staff see who holds the bill and since when; the cancel stops it at Stripe, is audited, and the bill closes with cash', async () => {
      const { tenantId, bill, cashier, intentId, tokens } = await held({ guests: 2, share: true })
      const share = bill.shares[0]
      const before = await row(intentId)
      const blocked = await payCash(bill, cashier)
      expect(blocked.status).toBe(409)
      expect((blocked.body as ErrorBody).error).toMatchObject({ code: 'payment_pending', message: expect.stringContaining('A guest is paying by card on their phone') as string })
      expect(await waiting(bill.id, cashier)).toEqual({ intent: null, guestPayments: [{ id: intentId, guestName: 'Guest 1', amountMinor: share.amountMinor, startedAt: before.createdAt.toISOString() }] })

      const res = await cancel(intentId, cashier)
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body).toMatchObject({ id: intentId, status: 'cancelled', failureReason: 'cancelled_by_staff' })
      expect(stripe.calls.at(-1)).toEqual({ method: 'cancel', params: 'pi_e2e_1', options: { stripeAccount: ACCOUNT } })
      const [audit, ...more] = await audits(tenantId)
      expect(more).toEqual([])
      expect(audit).toMatchObject({ actorEmail: 'Cashier One', approverName: 'Manager One' })
      expect(audit.reason).toContain('Guest left')
      expect((await waiting(bill.id, cashier)).guestPayments).toEqual([])

      // A repeat changes nothing and asks Stripe nothing.
      const calls = stripe.calls.length
      expect((await cancel(intentId, cashier)).status).toBe(200)
      expect(stripe.calls).toHaveLength(calls)
      expect(await audits(tenantId)).toHaveLength(1)

      // The guest's phone: the share is simply unpaid again.
      const synced = await authed(request(httpServer).post(`/guest/v1/card-payments/${intentId}/sync`), tokens[0]).send({})
      expect(synced.status).toBe(200)
      expect((synced.body as BillBody).shares[0].status).toBe('outstanding')

      expect((await payCash(bill, cashier)).status).toBe(200)
    })

    it('a whole-bill phone payment also stops a card reader send with the same words, not "cancel it on the terminal"', async () => {
      const { bill, cashier } = await held()
      const res = await authed(request(httpServer).post(`/pos/v1/bills/${bill.id}/intents`), cashier).send({ rail: 'card_terminal', amountMinor: bill.totalMinor, clientKey: uuidv7() })
      expect(res.status).toBe(409)
      expect((res.body as ErrorBody).error).toMatchObject({ code: 'payment_pending', message: expect.stringContaining('on their phone') as string })
      expect((await waiting(bill.id, cashier)).guestPayments).toEqual([expect.objectContaining({ guestName: null, amountMinor: bill.totalMinor })])
    })

    it('the card already went through: the tender is recorded, nothing is cancelled, 409 already_succeeded', async () => {
      const { tenantId, bill, cashier, intentId } = await held()
      succeed(intentId)
      const res = await cancel(intentId, cashier)
      expect(res.status).toBe(409)
      expect((res.body as ErrorBody).error.code).toBe('already_succeeded')
      const after = await row(intentId)
      expect(after.status).toBe('succeeded')
      expect(after.tender).toMatchObject({ method: 'card_online', amountMinor: BigInt(bill.totalMinor) })
      expect((await prisma.bill.findUniqueOrThrow({ where: { id: bill.id } })).status).toBe('finalized')
      expect(await audits(tenantId)).toEqual([])
      expect((await cancel(intentId, cashier)).status).toBe(409)
      expect(await prisma.tender.count({ where: { billId: bill.id } })).toBe(1)
    })

    it('Stripe unreachable, or the card being charged right now: 502 cancel_failed, nothing changes and the bill stays held', async () => {
      const { tenantId, bill, cashier, intentId } = await held()
      stripe.down = true
      const down = await cancel(intentId, cashier)
      expect(down.status).toBe(502)
      expect((down.body as ErrorBody).error).toMatchObject({ code: 'cancel_failed', message: expect.stringContaining('Nothing was changed') as string })
      stripe.down = false
      const pi = [...stripe.intents.values()][0]
      pi.status = 'processing'
      const charging = await cancel(intentId, cashier)
      expect(charging.status).toBe(502)
      expect((charging.body as ErrorBody).error.message).toContain('being charged')
      expect(await row(intentId)).toMatchObject({ status: 'pending', failureReason: null })
      expect(await audits(tenantId)).toEqual([])
      expect((await payCash(bill, cashier)).status).toBe(409)
    })

    it('Stripe\'s own "canceled" webhook landing first still leaves one audited staff cancel', async () => {
      const { tenantId, cashier, intentId } = await held()
      const original = stripe.paymentIntents.cancel
      stripe.paymentIntents.cancel = async (id, params, options) => {
        const pi = await original(id, params, options)
        await prisma.paymentIntent.update({ where: { id: intentId }, data: { status: 'cancelled', failureReason: 'cancelled_at_provider' } })
        return pi
      }
      expect((await cancel(intentId, cashier)).status).toBe(200)
      expect((await row(intentId)).failureReason).toBe('cancelled_by_staff')
      expect(await audits(tenantId)).toHaveLength(1)
    })

    it('needs a PIN that holds Refunds, at this tenant and outlet; the plain terminal cancel cannot touch it', async () => {
      const { tenantId, outletId, cashier, manager, intentId } = await held()
      const waiter = await staffAt(tenantId, outletId, 'Waiter', '1357')
      expect((await cancel(intentId, cashier, { reason: 'x' })).status).toBe(403)
      expect((await cancel(intentId, manager, { reason: 'x' })).status).toBe(400)
      expect((await cancel(intentId, cashier, { managerPin: PIN })).status).toBe(400)
      expect((await cancel(intentId, waiter, { managerPin: '1357', reason: 'x' })).status).toBe(401)
      const brand = await prisma.brand.findFirstOrThrow({ where: { tenantId } })
      const other = await prisma.outlet.create({ data: { tenantId, brandId: brand.id, name: 'Other', address: 'A2', type: 'dine_in', timezone: 'Australia/Sydney' } })
      const managerRow = await prisma.staffUser.findFirstOrThrow({ where: { tenantId, name: 'Manager One' } })
      const elsewhere = signPosToken({ sessionVersion: 0, id: managerRow.id, tenantId, outletId: other.id, name: managerRow.name })
      expect((await cancel(intentId, elsewhere)).status).toBe(404)
      const outsider = await liveTable({ guests: 1, account: 'acct_e2e_outsider' })
      const outsiderManager = await staffAt(outsider.tenantId, outsider.outletId, 'Manager', PIN)
      expect((await cancel(intentId, outsiderManager)).status).toBe(404)

      // The settle_bills cancel would have released the row with the card still payable at Stripe.
      const plain = await authed(request(httpServer).post(`/pos/v1/payment-intents/${intentId}/cancel`), cashier).send()
      expect(plain.status).toBe(404)
      expect(await row(intentId)).toMatchObject({ status: 'pending' })
      expect(stripe.calls.map((c) => c.method)).toEqual(['create'])
    })
  })

  // web#594: what the till needs to say "this refunds real money".
  it('payments and bill tenders carry the Stripe payment\'s own mode; null when Stripe did not take it', async () => {
    const { tenantId, outletId, bill, tokens } = await liveTable({ guests: 1 })
    const res = await authed(request(httpServer).post(`/guest/v1/bills/${bill.id}/card-payment`), tokens[0]).send({})
    const { intentId } = res.body as StartBody
    succeed(intentId)
    const paid = await authed(request(httpServer).post(`/guest/v1/card-payments/${intentId}/sync`), tokens[0]).send({})
    expect((paid.body as BillBody).status).toBe('finalized')
    const intent = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } })
    const base = { tenantId, outletId, billId: bill.id, rail: 'card_terminal' as const, amountMinor: 500n, currency: 'AUD', status: 'succeeded' as const, clientPayload: {}, expiresAt: new Date(), succeededAt: new Date(), failureReason: 'late_capture_refund_due' }
    await prisma.paymentIntent.create({ data: { ...base, provider: 'stripe', providerRef: 'pi_sandbox', livemode: false, clientKey: 'sandbox' } })
    await prisma.paymentIntent.create({ data: { ...base, provider: 'simulated', clientKey: 'simulated' } })

    const role = await prisma.role.create({ data: { tenantId, name: 'Cashier', isSystem: true, isManager: false } })
    const staff = await prisma.staffUser.create({ data: { tenantId, roleId: role.id, name: 'Asha' } })
    const token = signPosToken({ sessionVersion: 0, id: staff.id, tenantId, outletId, name: staff.name })
    const list = (await authed(request(httpServer).get(`/pos/v1/outlets/${outletId}/payments`), token).expect(200)).body as { payments: { livemode: boolean | null }[]; refundsDue: { livemode: boolean | null }[] }
    expect(intent.livemode).toBe(true)
    expect(list.payments.map((p) => p.livemode)).toEqual([true])
    expect(list.refundsDue.map((r) => r.livemode).sort()).toEqual([false, null])
    const view = (await authed(request(httpServer).get(`/pos/v1/bills/${bill.id}`), token).expect(200)).body as { tenders: { livemode: boolean | null }[] }
    expect(view.tenders.map((t) => t.livemode)).toEqual([true])
  })
})
