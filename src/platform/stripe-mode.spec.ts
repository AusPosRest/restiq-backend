// #331: the Stripe sandbox for Test-mode restaurants - which world a tenant's new payments use, and the sandbox client's key guard.
import { afterEach, describe, expect, it } from 'vitest'
import { StripeService } from './stripe.service'
import { accountFor, modeOf, stripeModeFor } from './tenant-mode'

const KEYS = ['STRIPE_SECRET_KEY', 'STRIPE_TEST_SECRET_KEY'] as const
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

const tx = (liveSince: Date | null) => ({ tenant: { findUnique: () => Promise.resolve({ liveSince }) } }) as never

describe('StripeService.client(mode)', () => {
  it("'test' refuses a key that is not a test key (503), and builds one from STRIPE_TEST_SECRET_KEY", () => {
    process.env.STRIPE_TEST_SECRET_KEY = 'sk_live_oops'
    expect(() => new StripeService().client('test')).toThrow(expect.objectContaining({ status: 503 }) as Error)
    delete process.env.STRIPE_TEST_SECRET_KEY
    expect(() => new StripeService().client('test')).toThrow(expect.objectContaining({ status: 503 }) as Error)
    process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_sandbox'
    process.env.STRIPE_SECRET_KEY = 'sk_live_main'
    const stripe = new StripeService()
    expect(stripe.client('test')).not.toBe(stripe.client('live'))
    expect(stripe.client('test')).toBe(stripe.client('test'))
  })
})

describe('stripeModeFor', () => {
  it('Live -> live; Test with a sandbox key -> test; Test without one -> null (simulator, as before)', async () => {
    process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_sandbox'
    await expect(stripeModeFor(tx(new Date()), 't')).resolves.toBe('live')
    await expect(stripeModeFor(tx(null), 't')).resolves.toBe('test')
    delete process.env.STRIPE_TEST_SECRET_KEY
    await expect(stripeModeFor(tx(new Date()), 't')).resolves.toBe('live')
    await expect(stripeModeFor(tx(null), 't')).resolves.toBeNull()
  })
})

describe('accountFor / modeOf', () => {
  const row = { stripeAccountId: 'acct_live', cardPaymentsActive: true, testStripeAccountId: 'acct_sandbox', testCardPaymentsActive: false }
  it("picks the mode's account and its card-payments flag", () => {
    expect(accountFor(row, 'live')).toEqual({ accountId: 'acct_live', cardPaymentsActive: true })
    expect(accountFor(row, 'test')).toEqual({ accountId: 'acct_sandbox', cardPaymentsActive: false })
    expect(accountFor(null, 'test')).toEqual({ accountId: null, cardPaymentsActive: false })
  })
  it('a row is sandbox only when livemode is false', () => {
    expect(modeOf({ livemode: false })).toBe('test')
    expect(modeOf({ livemode: true })).toBe('live')
  })
})
