// #286: when the POS uses Stripe card readers, and the simulate guard on them. Lifecycle is e2e.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GuestCardPaymentsService } from '../../guest'
import type { CardReadersService } from '../../ops'
import type { PosPrincipal, RegionRegistryService, StripeService } from '../../platform'
import { PaymentIntentsService, stripeTerminalFor } from './intents.service'

const TENANT = '01900000-0000-7000-8000-000000000001'
const saved = process.env.STRIPE_SECRET_KEY

afterEach(() => {
  if (saved === undefined) delete process.env.STRIPE_SECRET_KEY
  else process.env.STRIPE_SECRET_KEY = saved
})

function fakeTx(opts: { live?: boolean; active?: boolean; readers?: number } = {}) {
  return {
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    tenant: { findUnique: vi.fn(() => Promise.resolve({ liveSince: opts.live === false ? null : new Date(0) })) },
    tenantPaymentAccount: { findUnique: vi.fn(() => Promise.resolve({ stripeAccountId: 'acct_1', cardPaymentsActive: opts.active ?? true, feePercentBps: 250, feeFixedMinor: 30n })) },
    cardReader: { count: vi.fn(() => Promise.resolve(opts.readers ?? 1)), findFirst: vi.fn(() => Promise.resolve({ stripeReaderId: 'tmr_1' })) },
  }
}

describe('stripeTerminalFor (the reader-required rule)', () => {
  beforeEach(() => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  })

  it('a Live tenant with an active account and a reader at the outlet uses Stripe readers', async () => {
    const tx = fakeTx()
    await expect(stripeTerminalFor(tx as never, TENANT, 'outlet-1')).resolves.toEqual({ mode: 'live', accountId: 'acct_1', feePercentBps: 250, feeFixedMinor: 30n })
    // #331: only readers of the tenant's current Stripe world count.
    expect(tx.cardReader.count).toHaveBeenCalledWith({ where: { tenantId: TENANT, outletId: 'outlet-1', livemode: true } })
  })

  it('Test mode, an inactive account, no readers or no Stripe key keep the simulated terminal', async () => {
    await expect(stripeTerminalFor(fakeTx({ live: false }) as never, TENANT, 'o')).resolves.toBeNull()
    await expect(stripeTerminalFor(fakeTx({ active: false }) as never, TENANT, 'o')).resolves.toBeNull()
    await expect(stripeTerminalFor(fakeTx({ readers: 0 }) as never, TENANT, 'o')).resolves.toBeNull()
    delete process.env.STRIPE_SECRET_KEY
    await expect(stripeTerminalFor(fakeTx() as never, TENANT, 'o')).resolves.toBeNull()
  })
})

describe('simulate on a Stripe reader intent', () => {
  const intent = { id: 'i-1', tenantId: TENANT, billId: 'b-1', rail: 'card_terminal', provider: 'stripe', status: 'pending', providerRef: 'pi_1', clientPayload: { readerId: 'r-1', readerLabel: 'Front' }, amountMinor: 1000n, currency: 'AUD', expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), succeededAt: null, failureReason: null, tender: null }
  const tx = { ...fakeTx(), paymentIntent: { findUnique: vi.fn(() => Promise.resolve({ ...intent })), findUniqueOrThrow: vi.fn(() => Promise.resolve({ ...intent })), updateMany: vi.fn() } }
  const registry = { homeRegion: () => 'x', planeFor: () => ({ $transaction: (fn: (t: unknown) => Promise<unknown>) => fn(tx) }) } as unknown as RegionRegistryService
  const stripeApi = {
    testHelpers: { terminal: { readers: { presentPaymentMethod: vi.fn() } } },
    paymentIntents: { retrieve: vi.fn(() => Promise.resolve({ id: 'pi_1', status: 'succeeded' })) },
  }
  const cards = { applyStripeIntent: vi.fn(() => Promise.resolve('applied')) }
  const service = new PaymentIntentsService(registry, { client: () => stripeApi } as unknown as StripeService, cards as unknown as GuestCardPaymentsService, {} as CardReadersService)
  const staff = { id: 's-1', tenantId: TENANT, outletId: 'outlet-1', name: 'A' } as PosPrincipal

  beforeEach(() => vi.clearAllMocks())

  it('404s with a live key - a real reader is only ever tapped by a real card', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_live_x'
    await expect(service.simulate(staff, 'i-1', { outcome: 'success' })).rejects.toMatchObject({ status: 404 })
    expect(stripeApi.testHelpers.terminal.readers.presentPaymentMethod).not.toHaveBeenCalled()
  })

  it('with a test key, taps 4242 (success) or 4000...0002 (failure) on the reader, then syncs', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    await service.simulate(staff, 'i-1', { outcome: 'success' })
    expect(stripeApi.testHelpers.terminal.readers.presentPaymentMethod).toHaveBeenLastCalledWith('tmr_1', { type: 'card_present', card_present: { number: '4242424242424242' } }, { stripeAccount: 'acct_1' })
    expect(cards.applyStripeIntent).toHaveBeenCalledWith(expect.objectContaining({ id: 'pi_1' }), 'acct_1')
    await service.simulate(staff, 'i-1', { outcome: 'failure' })
    expect(stripeApi.testHelpers.terminal.readers.presentPaymentMethod).toHaveBeenLastCalledWith('tmr_1', { type: 'card_present', card_present: { number: '4000000000000002' } }, { stripeAccount: 'acct_1' })
  })
})

describe('the reader sweep leaves an idle database alone (#348)', () => {
  const MINUTE = 60_000

  function setup(rows: () => unknown[] = () => []) {
    const findMany = vi.fn(() => Promise.resolve(rows()))
    const registry = { homeRegion: () => 'x', planeFor: () => ({ $transaction: (fn: (t: unknown) => Promise<unknown>) => fn({ $executeRaw: vi.fn(), paymentIntent: { findMany } }) }) } as unknown as RegionRegistryService
    const service = new PaymentIntentsService(registry, {} as StripeService, {} as GuestCardPaymentsService, {} as CardReadersService)
    service.onModuleInit()
    return { findMany, service }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubEnv('NODE_ENV', 'production')
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('looks every 30 s for 10 minutes after a start, then once an hour', async () => {
    const { findMany, service } = setup()
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    expect(findMany).toHaveBeenCalledTimes(20)
    await vi.advanceTimersByTimeAsync(59 * MINUTE)
    expect(findMany).toHaveBeenCalledTimes(20)
    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE)
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(45)
    expect(findMany.mock.calls.length).toBeGreaterThanOrEqual(43)
    service.onModuleDestroy()
  })

  it('a payment sent to a reader brings the 30 s sweep back until past its expiry', async () => {
    const { findMany, service } = setup()
    await vi.advanceTimersByTimeAsync(20 * MINUTE)
    findMany.mockClear()
    // startOnReader fails here (no Stripe); what matters is that sending to a reader starts the watch.
    await (service as unknown as { startOnReader: (...a: unknown[]) => Promise<unknown> }).startOnReader(TENANT, {}, {}).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(6 * MINUTE)
    expect(findMany).toHaveBeenCalledTimes(12)
    service.onModuleDestroy()
  })

  it('keeps looking while an overdue reader could not be stopped', async () => {
    const { findMany, service } = setup(() => [{ id: 'i-1', tenantId: TENANT, expiresAt: new Date() }])
    vi.spyOn(service as unknown as { syncQuietly: () => Promise<void> }, 'syncQuietly').mockResolvedValue()
    await vi.advanceTimersByTimeAsync(30 * MINUTE)
    expect(findMany).toHaveBeenCalledTimes(60)
    service.onModuleDestroy()
  })

  it('goes back to hourly when a reader still cannot be stopped an hour after its payment expired', async () => {
    const expiresAt = new Date()
    const { findMany, service } = setup(() => [{ id: 'i-1', tenantId: TENANT, expiresAt }])
    await vi.advanceTimersByTimeAsync(80 * MINUTE)
    findMany.mockClear()
    await vi.advanceTimersByTimeAsync(5 * 60 * MINUTE)
    expect(findMany.mock.calls.length).toBeLessThanOrEqual(5)
    expect(findMany.mock.calls.length).toBeGreaterThanOrEqual(4)
    service.onModuleDestroy()
  })
})
