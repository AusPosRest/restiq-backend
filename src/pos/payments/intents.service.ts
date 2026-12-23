// Payments, first slice (issue #130 / epic #129): payment intents for the
// simulated card terminal. A cashier sends an amount to the terminal
// (createIntent), the /pos/terminal device polls its outlet's pending
// intents (listPendingForOutlet) and taps Approve / Decline (simulate), and
// the settle screen polls the intent (getIntent) until it is over. The only
// place a Tender is written for an electronic method is intent-core's
// confirmIntent, inside simulate's transaction (ADR-001).
//
// Provider: `simulated` only. A real provider (epic #129 B2) plugs in where
// this file writes `provider: 'simulated'` / `clientPayload: { simulated:
// true }` and where simulate() is the confirmation trigger - a webhook
// handler (B6) calls the same confirmIntent.
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import Stripe from 'stripe'
import type { Prisma } from '../../generated/prisma/client'
import { applicationFeeMinor, GuestCardPaymentsService } from '../../guest'
import { CardReadersService, CardReaderView } from '../../ops'
import { accountFor, ManagerApproval, modeOf, paymentsSimulatorFor, PosPrincipal, RegionRegistryService, StripeMode, stripeModeFor, StripeService, stripeTestKey, uuidv7 } from '../../platform'
import { guestPaying, isUniqueViolation, loadBill, lockBill, refreshOpenBillTotals, toBillView } from '../bills'
import { setTenantContext } from '../tenant-context'
import { linkedPeripheral, queueFor } from '../device-routing'
import { ACTIVE_INTENT_STATUSES, confirmIntent, expireIfDue, failIntent, GUEST_CARD_INTENT, INTENT_INCLUDE, IntentRow, isIntentActive, LIVE_READER_INTENT, toPaymentIntentView } from './intent-core'
import { ActiveIntentView, CreatePaymentIntentDto, PaymentIntentView, SimulateIntentDto } from './intents.dtos'

type Tx = Prisma.TransactionClient
// A payment_intents row without its tender - what the cross-tenant sweep can read.
type IntentBase = Omit<IntentRow, 'tender'>

// How long a terminal request stays open before the read path expires it -
// the design's 5 minutes for a UPI QR, reused for the card terminal.
// TODO(epic #129 B8): a per-tenant setting only if a tenant asks.
const INTENT_TTL_MS = 5 * 60_000

async function loadIntent(tx: Tx, tenantId: string, intentId: string): Promise<IntentRow> {
  const intent = await tx.paymentIntent.findUnique({ where: { id: intentId }, include: INTENT_INCLUDE })
  if (!intent || intent.tenantId !== tenantId) {
    throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
  }
  return intent
}

/**
 * #286: Stripe card readers take this outlet's card_terminal payments when the tenant is Live, its
 * Stripe account last read active, the server has a key, and the outlet has at least one reader.
 * Otherwise null - the simulated terminal, unchanged. #331: a Test-mode tenant does the same on the
 * Stripe sandbox (its sandbox account and readers) when the server has a sandbox key.
 */
export async function stripeTerminalFor(tx: Tx, tenantId: string, outletId: string): Promise<{ mode: StripeMode; accountId: string; feePercentBps: number; feeFixedMinor: bigint } | null> {
  const mode = await stripeModeFor(tx, tenantId)
  if (!mode || (mode === 'live' && !process.env.STRIPE_SECRET_KEY)) return null
  const account = await tx.tenantPaymentAccount.findUnique({ where: { tenantId } })
  const { accountId, cardPaymentsActive } = accountFor(account, mode)
  if (!account || !accountId || !cardPaymentsActive) return null
  if ((await tx.cardReader.count({ where: { tenantId, outletId, livemode: mode === 'live' } })) === 0) return null
  return { mode, accountId, feePercentBps: account.feePercentBps, feeFixedMinor: account.feeFixedMinor }
}

const isStripeReaderIntent = (intent: Pick<IntentRow, 'provider' | 'rail'>): boolean => intent.provider === 'stripe' && intent.rail === 'card_terminal'

const isGuestCardIntent = (intent: Pick<IntentRow, 'provider' | 'rail'>): boolean => intent.provider === 'stripe' && intent.rail === 'card_online'

function cancelFailed(why: string): BadGatewayException {
  return new BadGatewayException({ code: 'cancel_failed', message: `${why} Nothing was changed - try again in a moment.` })
}

// #328: an intent holding its reader - any active one, except a reservation that never reached Stripe and ran out.
const holdsReader = (): Prisma.PaymentIntentWhereInput => ({ provider: 'stripe', rail: 'card_terminal', status: { in: [...ACTIVE_INTENT_STATUSES] }, OR: [{ providerRef: { not: null } }, { expiresAt: { gt: new Date() } }] })
const onReader = (readerId: string): Prisma.PaymentIntentWhereInput => ({ clientPayload: { path: ['readerId'], equals: readerId } })

// #327: how often abandoned reader intents are looked for (they are stopped at Stripe once past expiresAt).
const READER_SWEEP_EVERY_MS = 30_000

// Stripe's test cards for the simulated reader (test key only).
const TEST_CARD = { success: '4242424242424242', failure: '4000000000000002' } as const

interface ReaderStart {
  mode: StripeMode
  accountId: string
  feeMinor: bigint
  stripeReaderId: string
}

@Injectable()
export class PaymentIntentsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PaymentIntentsService.name)
  private timer?: ReturnType<typeof setInterval>
  private sweeping = false

  constructor(
    private readonly registry: RegionRegistryService,
    private readonly stripe: StripeService,
    private readonly cards: GuestCardPaymentsService,
    private readonly readers: CardReadersService,
  ) {}

  private plane() {
    return this.registry.planeFor(this.registry.homeRegion())
  }

  // #327: same timer shape as SyncService's prune - a reader left asking for a card with no till watching is stopped.
  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || (!process.env.STRIPE_SECRET_KEY && !process.env.STRIPE_TEST_SECRET_KEY)) return
    this.timer = setInterval(() => {
      void this.sweepOverdueReaderIntents().catch((error: unknown) => this.logger.error('Reader intent sweep failed', error instanceof Error ? error.message : error))
    }, READER_SWEEP_EVERY_MS)
    this.timer.unref()
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer)
  }

  /**
   * #327: every tenant's overdue reader intents, each synced under its own tenant (stopped at Stripe, then
   * expired - or settled if the card went through). Safe on several instances at once: Stripe's cancel is
   * idempotent and every row write is a CAS on an active status.
   */
  async sweepOverdueReaderIntents(): Promise<void> {
    if (this.sweeping) return
    this.sweeping = true
    try {
      const rows = await this.plane().$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.operator_context', 'operator', true)`
        return tx.paymentIntent.findMany({ where: { ...LIVE_READER_INTENT, status: { in: [...ACTIVE_INTENT_STATUSES] }, expiresAt: { lte: new Date() } } })
      })
      for (const row of rows) await this.syncQuietly(row)
    } finally {
      this.sweeping = false
    }
  }

  /**
   * #327: brings this tenant's active reader intents matching `where` in step with Stripe (an overdue one is
   * stopped there). Never throws: one Stripe could not stop stays active, and the caller's own checks refuse.
   */
  async syncReaderIntents(tenantId: string, where: Prisma.PaymentIntentWhereInput): Promise<void> {
    const rows = await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, tenantId)
      return tx.paymentIntent.findMany({ where: { AND: [where, LIVE_READER_INTENT, { tenantId, status: { in: [...ACTIVE_INTENT_STATUSES] } }] } })
    })
    for (const row of rows) await this.syncQuietly(row)
  }

  private syncQuietly(intent: IntentBase): Promise<void> {
    return this.syncReaderIntent(intent.tenantId, intent).catch((error: unknown) => {
      this.logger.error(`Reader intent ${intent.id} not synced with Stripe: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * POST bills/:id/intents. Owner-unrestricted like finalize (a cashier
   * settling is often not the waiter who owns the order). Idempotent per
   * clientKey; one active intent per bill (409 intent_active, also the
   * partial unique index's answer to a concurrent race); the amount may
   * never exceed what is still due after every tender already on the bill.
   */
  async createIntent(staff: PosPrincipal, billId: string, dto: CreatePaymentIntentDto): Promise<{ view: PaymentIntentView; created: boolean }> {
    // #327/#328: reader intents on this bill or the chosen reader are synced first - an overdue one is stopped at Stripe.
    await this.syncReaderIntents(staff.tenantId, { OR: [{ billId }, ...(dto.readerId ? [onReader(dto.readerId)] : [])] })
    const plane = this.plane()
    const result = await plane.$transaction(async (tx): Promise<{ view: PaymentIntentView; created: boolean; start?: ReaderStart }> => {
      await setTenantContext(tx, staff.tenantId)
      // #170: the simulator is the only card provider so far - with it off there is nothing to send to.
      // #213: a tenant in Test mode always has it. #286: a Live outlet with Stripe card readers uses those.
      const simulator = await paymentsSimulatorFor(tx, staff.tenantId)
      await lockBill(tx, billId)
      const bill = await refreshOpenBillTotals(tx, await loadBill(tx, staff.tenantId, billId))
      const terminal = await stripeTerminalFor(tx, staff.tenantId, bill.outletId)
      if (!terminal && !simulator) {
        throw new ConflictException({
          code: 'provider_unavailable',
          message: 'Card terminal payments are not connected yet - take the card on your own terminal and record it as an external payment',
        })
      }
      if (bill.status === 'finalized') {
        throw new ConflictException({ code: 'already_finalized', message: 'This bill has already been finalised' })
      }

      const existing = await tx.paymentIntent.findUnique({ where: { tenantId_clientKey: { tenantId: staff.tenantId, clientKey: dto.clientKey } }, include: INTENT_INCLUDE })
      if (existing) {
        if (existing.billId !== billId) {
          throw new ConflictException({ code: 'client_key_reused', message: 'This clientKey was already used for a different bill' })
        }
        return { view: toPaymentIntentView(await expireIfDue(tx, existing)), created: false }
      }

      const tenderedMinor = bill.tenders.reduce((sum, t) => sum + t.amountMinor, 0n)
      const remainingMinor = BigInt(toBillView(bill).totalMinor) - tenderedMinor
      if (BigInt(dto.amountMinor) > remainingMinor) {
        throw new BadRequestException({
          code: 'amount_exceeds_remaining',
          message: `Only ${remainingMinor} is still due on this bill`,
        })
      }

      // A stale active intent no longer blocks - expire it first, then the
      // partial unique index is free for the new one.
      const active = await tx.paymentIntent.findFirst({ where: { billId, shareId: null, status: { in: [...ACTIVE_INTENT_STATUSES] } }, include: INTENT_INCLUDE })
      if (active && isIntentActive(await expireIfDue(tx, active))) {
        // #340: the guest is paying on their phone - there is nothing to cancel on the terminal.
        if (active.rail === 'card_online') throw guestPaying()
        // restiq-backend#210 (PE-22): staff-facing copy, no ids.
        throw new ConflictException({ code: 'intent_active', message: 'A card payment for this bill is already waiting on the terminal - cancel it there or wait for it to finish' })
      }

      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: staff.tenantId }, select: { country: true } })
      const currency = tenant.country === 'AU' ? 'AUD' : 'INR'

      if (terminal) {
        if (!dto.readerId) throw new BadRequestException({ code: 'reader_required', message: 'Choose the card reader to take this payment on' })
        // #331: only a reader of the tenant's current Stripe world (a sandbox reader is not used once Live).
        const reader = await tx.cardReader.findFirst({ where: { id: dto.readerId, tenantId: staff.tenantId, outletId: bill.outletId, livemode: terminal.mode === 'live' } })
        if (!reader) throw new NotFoundException({ code: 'not_found', message: 'No such card reader at this outlet' })
        // #328: one payment per reader - a second processPaymentIntent replaces the first on the reader while its till
        // keeps waiting. The reader row lock makes two tills sending to it at once take turns.
        await tx.$queryRaw`SELECT id FROM card_readers WHERE id = ${reader.id}::uuid FOR UPDATE`
        if ((await tx.paymentIntent.count({ where: { AND: [{ tenantId: staff.tenantId }, holdsReader(), onReader(reader.id)] } })) > 0) {
          throw new ConflictException({ code: 'reader_busy', message: `${reader.label} is taking another payment - wait for it to finish or cancel it on that till` })
        }
        try {
          // Reserved as `created` before Stripe is called (the partial unique index keeps it the bill's only active intent).
          const intent = await tx.paymentIntent.create({
            data: {
              id: uuidv7(),
              tenantId: staff.tenantId,
              outletId: bill.outletId,
              billId,
              rail: dto.rail,
              provider: 'stripe',
              amountMinor: BigInt(dto.amountMinor),
              currency,
              status: 'created',
              clientKey: dto.clientKey,
              clientPayload: { readerId: reader.id, readerLabel: reader.label },
              expiresAt: new Date(Date.now() + INTENT_TTL_MS),
              createdByStaffId: staff.id,
              livemode: terminal.mode === 'live',
            },
            include: INTENT_INCLUDE,
          })
          return {
            view: toPaymentIntentView(intent),
            created: true,
            start: { mode: terminal.mode, accountId: terminal.accountId, stripeReaderId: reader.stripeReaderId, feeMinor: applicationFeeMinor(BigInt(dto.amountMinor), terminal.feePercentBps, terminal.feeFixedMinor) },
          }
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw new ConflictException({ code: 'intent_active', message: 'A card payment for this bill is already waiting on the terminal - cancel it there or wait for it to finish' })
          }
          throw error
        }
      }

      // restiq-backend#210 (PE-22): never queue a payment no terminal will
      // pick up. It goes to this till's linked terminal, else the outlet-wide
      // queue - which only an active terminal not linked to another till drains.
      const targetDeviceId = await linkedPeripheral(tx, staff.tenantId, dto.deviceId, 'terminal')
      if (!targetDeviceId) {
        const outletTerminals = await tx.device.count({ where: { tenantId: staff.tenantId, outletId: bill.outletId, type: 'terminal', status: 'active', pairedPosId: null } })
        if (outletTerminals === 0) {
          throw new ConflictException({
            code: 'no_terminal',
            // #324: UPI is named only where it exists.
            message: `No card terminal is set up for this till. Take the card on your own machine and record it as External, or choose ${currency === 'INR' ? 'Cash or UPI' : 'Cash'}.`,
          })
        }
      }

      try {
        const intent = await tx.paymentIntent.create({
          data: {
            id: uuidv7(),
            tenantId: staff.tenantId,
            outletId: bill.outletId,
            billId,
            rail: dto.rail,
            provider: 'simulated',
            amountMinor: BigInt(dto.amountMinor),
            currency,
            status: 'pending',
            clientKey: dto.clientKey,
            clientPayload: { simulated: true },
            expiresAt: new Date(Date.now() + INTENT_TTL_MS),
            createdByStaffId: staff.id,
            // Issue #134: a POS with a linked terminal charges only there.
            targetDeviceId,
          },
          include: INTENT_INCLUDE,
        })
        return { view: toPaymentIntentView(intent), created: true }
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException({ code: 'intent_active', message: 'A card payment for this bill is already waiting on the terminal - cancel it there or wait for it to finish' })
        }
        throw error
      }
    })
    if (!result.start) return { view: result.view, created: result.created }
    return { view: await this.startOnReader(staff.tenantId, result.view, result.start), created: true }
  }

  /**
   * #286: a Stripe PaymentIntent on the connected account (card_present, automatic capture, the
   * platform fee), then the reader is told to collect it. Stripe is never called inside a transaction.
   * A Stripe refusal (reader offline or busy, ...) fails the intent with Stripe's message.
   */
  private async startOnReader(tenantId: string, view: PaymentIntentView, start: ReaderStart): Promise<PaymentIntentView> {
    const stripe = this.stripe.client(start.mode)
    const opts = { stripeAccount: start.accountId }
    let pi: Stripe.PaymentIntent | null = null
    try {
      pi = await stripe.paymentIntents.create(
        {
          amount: view.amountMinor,
          currency: view.currency.toLowerCase(),
          // API 2026-10-28.endive: payment_method_types is gone; allowed_payment_method_types narrows to in-person cards.
          allowed_payment_method_types: ['card_present'],
          capture_method: 'automatic',
          ...(start.feeMinor > 0n ? { application_fee_amount: Number(start.feeMinor) } : {}),
          metadata: { tenantId, billId: view.billId, intentId: view.id },
        },
        { ...opts, idempotencyKey: `restiq-pos-terminal-${view.id}` },
      )
      const piId = pi.id
      const saved = await this.plane().$transaction(async (tx) => {
        await setTenantContext(tx, tenantId)
        return tx.paymentIntent.updateMany({ where: { id: view.id, status: 'created' }, data: { status: 'pending', providerRef: piId } })
      })
      if (saved.count === 0) {
        // Cancelled (or expired) while Stripe answered - nothing goes to the reader.
        await stripe.paymentIntents.cancel(piId, {}, opts).catch(() => undefined)
      } else {
        await stripe.terminal.readers.processPaymentIntent(start.stripeReaderId, { payment_intent: piId }, { ...opts, idempotencyKey: `restiq-pos-terminal-process-${view.id}` })
      }
    } catch (error) {
      if (!(error instanceof Stripe.errors.StripeError)) throw error
      if (pi) await stripe.paymentIntents.cancel(pi.id, {}, opts).catch(() => undefined)
      await this.plane().$transaction(async (tx) => {
        await setTenantContext(tx, tenantId)
        await failIntent(tx, view.id, error.message)
      })
    }
    return this.readView(tenantId, view.id)
  }

  private readView(tenantId: string, intentId: string): Promise<PaymentIntentView> {
    return this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, tenantId)
      return toPaymentIntentView(await expireIfDue(tx, await loadIntent(tx, tenantId, intentId)))
    })
  }

  /** The Stripe account and reader behind a Stripe reader intent (the reader may since have been removed). #331: the account of the intent's own mode. */
  private async readerContext(tenantId: string, intent: IntentBase): Promise<{ accountId: string | null; stripeReaderId: string | null }> {
    const readerId = (intent.clientPayload as { readerId?: string } | null)?.readerId
    return this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, tenantId)
      const account = await tx.tenantPaymentAccount.findUnique({ where: { tenantId } })
      const reader = readerId ? await tx.cardReader.findFirst({ where: { id: readerId, tenantId } }) : null
      return { accountId: accountFor(account, modeOf(intent)).accountId, stripeReaderId: reader?.stripeReaderId ?? null }
    })
  }

  /**
   * #286: brings a Stripe reader intent in step with Stripe. Money and declines go through the guest
   * card path's applyStripeIntent (the same matching checks and confirmIntent CAS as the webhook). A
   * reader action that failed without a card decline (customer cancelled, timed out) fails the intent
   * with Stripe's message. #327: past its expiry it is stopped at Stripe and only then expired - the
   * read paths never expire it (intent-core's LIVE_READER_INTENT).
   */
  private async syncReaderIntent(tenantId: string, intent: IntentBase): Promise<void> {
    // An expired one is still read (a late capture is money - ADR-011), but never cancelled from here.
    if (!isStripeReaderIntent(intent) || !intent.providerRef || !(isIntentActive(intent) || intent.status === 'expired')) return
    const { accountId, stripeReaderId } = await this.readerContext(tenantId, intent)
    if (!accountId) return
    // #331: the intent's own mode, not the tenant's current one - a sandbox payment finishes on the sandbox after going Live.
    const stripe = this.stripe.client(modeOf(intent))
    const opts = { stripeAccount: accountId }
    const pi = await stripe.paymentIntents.retrieve(intent.providerRef, {}, opts)
    if ((await this.cards.applyStripeIntent(pi, accountId)) === 'applied') return
    // A card mid-charge (processing) is left for the next look; any other unpaid state can be stopped.
    if (pi.status === 'processing' || pi.status === 'succeeded' || !isIntentActive(intent)) return

    const reader = stripeReaderId ? await stripe.terminal.readers.retrieve(stripeReaderId, {}, opts).catch(() => null) : null
    const action = !reader || reader.deleted ? null : reader.action
    const failedHere = action?.type === 'process_payment_intent' && action.process_payment_intent?.payment_intent === pi.id && action.status === 'failed'
    if (!failedHere && intent.expiresAt > new Date()) return
    // Settled meanwhile? Then the cancel is refused and the capture is applied instead.
    if (await this.cards.cancelAtStripe(intent, accountId, stripeReaderId)) return
    await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, tenantId)
      if (failedHere) await failIntent(tx, intent.id, action?.failure_message ?? 'The card reader could not take the payment')
      else await tx.paymentIntent.updateMany({ where: { id: intent.id, status: { in: [...ACTIVE_INTENT_STATUSES] } }, data: { status: 'expired', failureReason: 'timed_out' } })
    })
  }

  /** GET payment-intents/:id - the settle screen's poll; expires lazily. #286: a Stripe reader intent syncs from Stripe first (#327: stopped there once overdue). */
  async getIntent(staff: PosPrincipal, intentId: string): Promise<PaymentIntentView> {
    const plane = this.plane()
    const intent = await plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      return loadIntent(tx, staff.tenantId, intentId)
    })
    await this.syncReaderIntent(staff.tenantId, intent)
    return this.readView(staff.tenantId, intentId)
  }

  /**
   * GET bills/:id/intents/active - the settle screen's resume after a reload: the bill's newest
   * still-open card terminal intent at this outlet (synced from Stripe for a reader intent, so it
   * may come back already settled), or null. #327: an overdue reader intent is found too - its sync stops it at Stripe.
   * #340: `guestPayments` are the card payments open on guests' phones, which hold the bill just the same.
   */
  async activeForBill(staff: PosPrincipal, billId: string): Promise<ActiveIntentView> {
    const { row, guestPayments } = await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const guests = await tx.paymentIntent.findMany({
        where: { tenantId: staff.tenantId, billId, outletId: staff.outletId, ...GUEST_CARD_INTENT, status: { in: [...ACTIVE_INTENT_STATUSES] }, expiresAt: { gt: new Date() } },
        orderBy: { createdAt: 'asc' },
      })
      const shares = await tx.billShare.findMany({ where: { id: { in: guests.flatMap((g) => g.shareId ?? []) } }, select: { id: true, guestName: true } })
      const guestPayments = guests.map((g) => ({
        id: g.id,
        guestName: shares.find((s) => s.id === g.shareId)?.guestName ?? null,
        amountMinor: Number(g.amountMinor),
        startedAt: g.createdAt.toISOString(),
      }))
      const row = await tx.paymentIntent.findFirst({
        where: { tenantId: staff.tenantId, billId, outletId: staff.outletId, rail: 'card_terminal', status: { in: [...ACTIVE_INTENT_STATUSES] }, OR: [{ expiresAt: { gt: new Date() } }, LIVE_READER_INTENT] },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      })
      return { row, guestPayments }
    })
    return { intent: row ? await this.getIntent(staff, row.id) : null, guestPayments }
  }

  /** GET outlets/:outletId/card-readers (#286) - the readers the POS can send a payment to; empty while the simulated terminal applies. */
  async listReaders(staff: PosPrincipal, outletId: string): Promise<{ readers: CardReaderView[] }> {
    if (outletId !== staff.outletId) throw new ForbiddenException({ code: 'outlet_mismatch', message: 'Not your outlet' })
    const { terminal, rows, busy } = await this.plane().$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const terminal = await stripeTerminalFor(tx, staff.tenantId, outletId)
      // #331: only readers of the tenant's current Stripe world.
      const rows = terminal ? await tx.cardReader.findMany({ where: { tenantId: staff.tenantId, outletId, livemode: terminal.mode === 'live' }, include: { outlet: { select: { name: true } } }, orderBy: { createdAt: 'asc' } }) : []
      // #328: readers another payment is waiting on.
      const busy = terminal ? await tx.paymentIntent.findMany({ where: { AND: [{ tenantId: staff.tenantId, outletId }, holdsReader()] }, select: { clientPayload: true } }) : []
      return { terminal, rows, busy }
    })
    const busyIds = new Set(busy.flatMap((intent) => (intent.clientPayload as { readerId?: string } | null)?.readerId ?? []))
    return { readers: terminal ? await this.readers.views(terminal.accountId, rows, busyIds, terminal.mode) : [] }
  }

  /** POST payment-intents/:id/cancel - idempotent on an already-over intent; refuses to cancel money that moved. */
  async cancelIntent(staff: PosPrincipal, intentId: string): Promise<PaymentIntentView> {
    const plane = this.plane()
    // #286: a Stripe reader intent is stopped at Stripe first (reader cleared, PaymentIntent cancelled);
    // if the card went through meanwhile, it is settled and the cancel below answers already_succeeded.
    const current = await plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      return loadIntent(tx, staff.tenantId, intentId)
    })
    // #340: a guest's phone payment is cancelled only by cancelGuestPayment - here its row would be released
    // with the card still payable at Stripe.
    if (isGuestCardIntent(current)) throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
    if (isStripeReaderIntent(current) && isIntentActive(current)) {
      const { accountId, stripeReaderId } = await this.readerContext(staff.tenantId, current)
      if (accountId) await this.cards.cancelAtStripe(current, accountId, stripeReaderId)
    }
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const intent = await expireIfDue(tx, await loadIntent(tx, staff.tenantId, intentId))
      if (intent.status === 'succeeded') {
        throw new ConflictException({ code: 'already_succeeded', message: 'This payment already went through - refund it instead' })
      }
      if (!isIntentActive(intent)) return toPaymentIntentView(intent)
      await tx.paymentIntent.updateMany({
        where: { id: intent.id, status: { in: [...ACTIVE_INTENT_STATUSES] } },
        data: { status: 'cancelled', failureReason: 'cancelled_by_staff' },
      })
      return toPaymentIntentView(await tx.paymentIntent.findUniqueOrThrow({ where: { id: intent.id }, include: INTENT_INCLUDE }))
    })
  }

  /**
   * #340: stops a card payment a guest left open on their phone, so staff can finish the bill. `approval` is the
   * manager PIN the caller checked. Stripe first: only once it says the payment is cancelled is our row released.
   * If the card already went through, cancelAtStripe has settled it (the tender is on the bill) - 409. If Stripe
   * can't be reached or is charging the card right now, nothing changes - 502. Idempotent on a payment already over.
   */
  async cancelGuestPayment(staff: PosPrincipal, intentId: string, approval: ManagerApproval): Promise<PaymentIntentView> {
    const plane = this.plane()
    const intent = await plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      return tx.paymentIntent.findFirst({ where: { id: intentId, tenantId: staff.tenantId, outletId: staff.outletId, ...GUEST_CARD_INTENT }, include: INTENT_INCLUDE })
    })
    if (!intent) throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
    if (intent.status === 'failed' || intent.status === 'cancelled') return toPaymentIntentView(intent)

    // `expired` too: our clock ran out, but the phone can still pay it (ADR-011).
    if (intent.status !== 'succeeded') {
      const { accountId } = await this.readerContext(staff.tenantId, intent)
      if (!accountId) throw cancelFailed('This restaurant has no card payment account to cancel it on.')
      let wentThrough: boolean
      try {
        wentThrough = await this.cards.cancelAtStripe(intent, accountId)
      } catch (error) {
        if (!(error instanceof Stripe.errors.StripeError)) throw error
        this.logger.error(`Guest payment ${intent.id} not cancelled at Stripe: ${error.message}`)
        throw cancelFailed(error instanceof Stripe.errors.StripeInvalidRequestError ? 'The card is being charged right now, so it could not be cancelled.' : 'Stripe could not be reached.')
      }
      if (!wentThrough) {
        return plane.$transaction(async (tx) => {
          await setTenantContext(tx, staff.tenantId)
          // CAS. Stripe's own "canceled" webhook may have closed the row first - still this cancel, so still audited, once.
          const released = await tx.paymentIntent.updateMany({
            where: { id: intent.id, OR: [{ status: { in: [...ACTIVE_INTENT_STATUSES, 'expired'] } }, { status: 'cancelled', failureReason: 'cancelled_at_provider' }] },
            data: { status: 'cancelled', failureReason: 'cancelled_by_staff' },
          })
          if (released.count > 0) {
            await tx.auditEvent.create({
              data: {
                tenantId: staff.tenantId,
                actorId: staff.id,
                actorEmail: staff.name,
                approverId: approval.approverId,
                approverName: approval.approverName,
                action: 'payment.guest_card_cancelled',
                reason: `Guest card payment ${intent.id} (${intent.amountMinor} ${intent.currency}) on bill ${intent.billId} cancelled before it was paid: ${approval.reason}`,
                occurredAt: new Date(),
              },
            })
          }
          return toPaymentIntentView(await loadIntent(tx, staff.tenantId, intent.id))
        })
      }
    }
    throw new ConflictException({ code: 'already_succeeded', message: 'The card payment had already gone through, so it was not cancelled' })
  }

  /** GET outlets/:outletId/payment-intents - the terminal device's poll: this outlet's still-open requests, oldest first. Staff only see their own outlet, like the print spool. */
  async listPendingForOutlet(staff: PosPrincipal, outletId: string, deviceId?: string): Promise<PaymentIntentView[]> {
    if (outletId !== staff.outletId) throw new ForbiddenException({ code: 'outlet_mismatch', message: 'Not your outlet' })
    const plane = this.plane()
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      // One sweep for the whole outlet rather than expireIfDue per row (#327: never a live reader intent, like expireIfDue).
      await tx.paymentIntent.updateMany({
        where: { tenantId: staff.tenantId, outletId, status: { in: [...ACTIVE_INTENT_STATUSES] }, expiresAt: { lte: new Date() }, NOT: LIVE_READER_INTENT },
        data: { status: 'expired', failureReason: 'timed_out' },
      })
      // Issue #134: a linked terminal drains only its own queue.
      const targetDeviceId = await queueFor(tx, staff.tenantId, deviceId, 'terminal')
      const rows = await tx.paymentIntent.findMany({
        // #284: a Stripe intent is paid on the guest's phone, never on a terminal.
        where: { tenantId: staff.tenantId, outletId, status: { in: [...ACTIVE_INTENT_STATUSES] }, targetDeviceId, provider: { not: 'stripe' } },
        include: INTENT_INCLUDE,
        orderBy: { createdAt: 'asc' },
      })
      return rows.map(toPaymentIntentView)
    })
  }

  /**
   * POST payment-intents/:id/simulate - the simulated provider's webhook
   * (ADR-004). 404 unless the intent's provider is `simulated`. Idempotent
   * on a repeat of the same outcome (a double tap on the terminal); any
   * other move out of a terminal state is 409.
   */
  async simulate(staff: PosPrincipal, intentId: string, dto: SimulateIntentDto): Promise<PaymentIntentView> {
    const plane = this.plane()
    const current = await plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      return loadIntent(tx, staff.tenantId, intentId)
    })
    if (isStripeReaderIntent(current)) return this.simulateOnReader(staff, current, dto)
    return plane.$transaction(async (tx) => {
      await setTenantContext(tx, staff.tenantId)
      const intent = await loadIntent(tx, staff.tenantId, intentId)
      // #170: with the simulator off the webhook does not exist, for old intents too.
      if (intent.provider !== 'simulated' || !(await paymentsSimulatorFor(tx, staff.tenantId))) {
        throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
      }

      if (dto.outcome === 'success') {
        if (intent.status === 'succeeded') return toPaymentIntentView(intent)
        if (intent.status === 'failed' || intent.status === 'cancelled') {
          throw new ConflictException({ code: 'already_terminal', message: `This payment is already ${intent.status}` })
        }
        // pending, created, or expired (ADR-011): money moved, record it.
        return toPaymentIntentView(await confirmIntent(tx, { tenantId: staff.tenantId, intentId: intent.id }))
      }

      const current = await expireIfDue(tx, intent)
      if (current.status === 'failed') return toPaymentIntentView(current)
      if (!isIntentActive(current)) {
        throw new ConflictException({ code: 'already_terminal', message: `This payment is already ${current.status}` })
      }
      return toPaymentIntentView(await failIntent(tx, current.id, 'declined'))
    })
  }

  /**
   * #286: with a Stripe test key only (404 otherwise), taps Stripe's test card on the simulated reader -
   * 4242... approves, 4000...0002 declines - then syncs like the settle screen's poll. #331: or on a sandbox intent.
   */
  private async simulateOnReader(staff: PosPrincipal, intent: IntentRow, dto: SimulateIntentDto): Promise<PaymentIntentView> {
    if (!stripeTestKey(modeOf(intent))) throw new NotFoundException({ code: 'not_found', message: 'No such payment intent' })
    if (intent.status === 'succeeded' && dto.outcome === 'success') return toPaymentIntentView(intent)
    if (intent.status === 'failed' && dto.outcome === 'failure') return toPaymentIntentView(intent)
    if (!isIntentActive(intent)) throw new ConflictException({ code: 'already_terminal', message: `This payment is already ${intent.status}` })
    const { accountId, stripeReaderId } = await this.readerContext(staff.tenantId, intent)
    if (!accountId || !stripeReaderId || !intent.providerRef) throw new ConflictException({ code: 'conflict', message: 'This payment is not on a card reader yet' })
    await this.stripe.client(modeOf(intent)).testHelpers.terminal.readers.presentPaymentMethod(
      stripeReaderId,
      { type: 'card_present', card_present: { number: TEST_CARD[dto.outcome] } },
      { stripeAccount: accountId },
    )
    return this.getIntent(staff, intent.id)
  }
}
