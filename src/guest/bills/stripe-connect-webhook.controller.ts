// #284: Stripe Connect webhook - events from restaurants' connected accounts (event.account).
// A separate Stripe endpoint from #282's platform one, with its own signing secret. Public by
// path like /webhooks/stripe, trusted only through the signature over the raw body.
// #331: the Stripe sandbox (Test-mode restaurants) has its own Connect endpoint and secret
// (STRIPE_TEST_CONNECT_WEBHOOK_SECRET) pointed at this same path. The secret that verifies decides the mode.
import { BadRequestException, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common'
import type { RawBodyRequest } from '@nestjs/common'
import type { Request } from 'express'
import type Stripe from 'stripe'
import { StripeMode, StripeService, stripeTestKey } from '../../platform'
import { GuestCardPaymentsService } from './card-payments.service'

@Controller('webhooks/stripe/connect')
export class StripeConnectWebhookController {
  constructor(
    private readonly stripe: StripeService,
    private readonly cards: GuestCardPaymentsService,
  ) {}

  @Post()
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('stripe-signature') signature: string | undefined): Promise<{ received: true; result: 'applied' | 'ignored' }> {
    const { event, mode } = this.verify(req.rawBody, signature)
    if (event.account && (event.type === 'payment_intent.succeeded' || event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled')) {
      return { received: true, result: await this.cards.applyStripeIntent(event.data.object, event.account, mode) }
    }
    return { received: true, result: 'ignored' }
  }

  /** Live secret first, then (if set) the sandbox one. The event's own livemode must agree with the secret that verified it. */
  private verify(rawBody: Buffer | undefined, signature: string | undefined): { event: Stripe.Event; mode: StripeMode } {
    let event: Stripe.Event
    let mode: StripeMode = 'live'
    try {
      event = this.stripe.constructEvent(rawBody, signature, 'STRIPE_CONNECT_WEBHOOK_SECRET')
    } catch (error) {
      if (!process.env.STRIPE_TEST_CONNECT_WEBHOOK_SECRET) throw error
      event = this.stripe.constructEvent(rawBody, signature, 'STRIPE_TEST_CONNECT_WEBHOOK_SECRET')
      mode = 'test'
    }
    // The main endpoint may itself be a sandbox one on a server whose main key is a test key (dev), as before.
    const agrees = mode === 'test' ? event.livemode === false : event.livemode !== false || stripeTestKey()
    if (!agrees) throw new BadRequestException({ code: 'validation_failed', message: `A ${event.livemode ? 'live' : 'sandbox'} event on the ${mode === 'test' ? 'sandbox' : 'live'} endpoint` })
    return { event, mode }
  }
}
