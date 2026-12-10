// #282: one Stripe client for the platform account (Connect + subscription billing).
// Built on first use from STRIPE_SECRET_KEY; without a key every Stripe-backed
// route answers 503 payments_not_configured instead of failing at boot.
// #331: plus a second client on Stripe's sandbox (STRIPE_TEST_SECRET_KEY) for Test-mode restaurants.
import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common'
import Stripe from 'stripe'

export const STRIPE_API_VERSION = '2026-10-28.endive'

/** #331: which Stripe world a call goes to - live (STRIPE_SECRET_KEY) or the sandbox (STRIPE_TEST_SECRET_KEY). */
export type StripeMode = 'live' | 'test'

/**
 * #286: sandbox-only features (simulated readers, test-helper card taps) need a Stripe test key.
 * #331: the mode in play is the sandbox, or (as before) the main key is itself a test key.
 */
export function stripeTestKey(mode: StripeMode = 'live'): boolean {
  return mode === 'test' || process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_') === true
}

function notConfigured(): ServiceUnavailableException {
  return new ServiceUnavailableException({ code: 'payments_not_configured', message: 'Card payments are not set up on this server' })
}

@Injectable()
export class StripeService {
  private readonly clients = new Map<StripeMode, Stripe>()

  client(mode: StripeMode = 'live'): Stripe {
    const cached = this.clients.get(mode)
    if (cached) return cached
    const key = mode === 'test' ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY
    // #331: the sandbox client never holds a live key - a Test-mode restaurant must not move real money.
    if (!key || (mode === 'test' && !key.startsWith('sk_test_'))) throw notConfigured()
    const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION })
    this.clients.set(mode, stripe)
    return stripe
  }

  /**
   * Verifies a webhook delivery against its endpoint's signing secret (#282 platform: STRIPE_WEBHOOK_SECRET;
   * #284 Connect: STRIPE_CONNECT_WEBHOOK_SECRET; #331 sandbox Connect: STRIPE_TEST_CONNECT_WEBHOOK_SECRET).
   * 400 invalid_signature on a bad or missing signature.
   */
  constructEvent(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    secretName: 'STRIPE_WEBHOOK_SECRET' | 'STRIPE_CONNECT_WEBHOOK_SECRET' | 'STRIPE_TEST_CONNECT_WEBHOOK_SECRET' = 'STRIPE_WEBHOOK_SECRET',
  ): Stripe.Event {
    const secret = process.env[secretName]
    if (!secret) throw notConfigured()
    if (!rawBody || !signature) throw invalidSignature()
    try {
      return this.client(secretName === 'STRIPE_TEST_CONNECT_WEBHOOK_SECRET' ? 'test' : 'live').webhooks.constructEvent(rawBody, signature, secret)
    } catch (error) {
      if (error instanceof Stripe.errors.StripeSignatureVerificationError) throw invalidSignature()
      throw error
    }
  }
}

function invalidSignature(): BadRequestException {
  return new BadRequestException({ code: 'invalid_signature', message: 'Stripe signature check failed' })
}
