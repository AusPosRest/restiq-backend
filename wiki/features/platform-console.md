# Platform Console (Internal Operator Console) - backend

Backend for the `/ops` realm (AD-3): the internal operator console. This
file doesn't yet document Platform Console's full 7-story pipeline
(operator auth, tenant onboarding/directory, subscriptions, sync health,
dead-letter queue) - it exists today to carry one cross-reference note
that Tenant Admin's CAP-6 depends on. Expand it story-by-story if/when a
future change touches this realm's own docs.

## CAP-4 - Device fleet (`src/ops/devices/`)

- `GET /ops/v1/devices`, `POST /ops/v1/devices/enrolment-codes`,
  `POST /ops/v1/devices/enroll`, `PUT /ops/v1/devices/:id/hub`,
  `POST /ops/v1/devices/:id/revoke`, `POST /ops/v1/devices/:id/heartbeat` -
  `DevicesService` (`devices.service.ts`).
- **Also called from `/admin` (AD-12, added by tenant-admin story 6):**
  Tenant Admin's Devices & Printers screen (`src/admin/devices/`) calls
  this same `DevicesService` for its own outlet-scoped device list and
  enrolment-code generation - not a second implementation. `DevicesService`
  is now exported from `src/ops/index.ts` and `OpsModule` for that reuse.
  Two things changed here to support it, both backward-compatible for the
  existing `/ops` callers:
  - `list()` gained an optional `outletId` query filter (ops never passes
    one, so fleet/tenant-scoped ops reads are unaffected).
  - `enroll()` now flips the tenant's `checklist_progress.devicesAt` on the
    first device ever enrolled for that tenant, in the same transaction as
    the device row and its `audit_events` write. This lives here (not in
    `admin/checklist`) deliberately: `admin` already imports this module's
    barrel to reuse `DevicesService`, so the reverse import would be a
    circular module dependency. `checklist_progress` is a plain table on
    the same region plane, so the flip is a direct Prisma write, not a
    `ChecklistService` call.
  - See `wiki/features/tenant-admin.md`'s CAP-6 section for the `/admin`
    side of this reuse, and `test/admin-devices.e2e-spec.ts` for the
    cross-tenant isolation and shared-mechanism proof.
- **Also called from the new public `/device` realm (issue #89, AD-12/AD-13):**
  `POST /device/v1/enroll` (`src/device/enroll/`) lets a device redeem its
  own one-time enrolment code with no operator session at all - the product
  intent for a real device, unlike `POST /ops/v1/devices/enroll` which
  exists for the internal console and stays operator-token-gated. It calls
  the same `DevicesService`, through a new `enrollWithActor()` extracted
  from `enroll()` (the request/expiry/one-time-use checks and the `Device`
  row shape are identical - `enroll()` itself is now a one-line wrapper
  around it for the ops-token case). The two callers differ only in who is
  accountable for the `audit_events` row: an `EnrollActor` carries either
  the ops operator's `{ id, email }`, or, for a device with no operator
  identity at all, `{ actorId: null, actorEmail: 'device:<hardwareKeyFingerprint
  prefix>' }` (`actorId` is nullable on `audit_events` for exactly this
  case; `actorEmail` is not, hence the synthetic label).
  - `/device/*` carries no auth guard at all (there's nothing to check - the
    one-time code is the only credential a device presents), unlike
    `/ops`/`/admin`/`/pos`/`/guest` which each get their own `APP_GUARD`
    early-returning true outside its own path prefix; `/device` simply
    isn't matched by any of the four, so no guard changes were needed to
    exempt it.
  - **Rate limited (issue #95):** enrolment codes are short (`AAA-AAA`,
    ~33^6 space), so this route carries `EnrollRateLimitGuard`
    (`src/device/enroll/enroll-rate-limit.guard.ts`) - 10 attempts per 5
    minutes per client IP (`ENROLL_RATE_LIMIT_ATTEMPTS`/
    `ENROLL_RATE_LIMIT_WINDOW_MS`), a hit over the limit returning `429
    rate_limited` in the usual `{ error: { code, message } }` shape. No
    throttling package exists anywhere else in this repo, so this is a
    small hand-rolled `CanActivate` rather than a new dependency. It's an
    in-memory `Map<ip, window>`, single-process by design - a
    multi-instance deploy gives each instance its own budget instead of a
    shared one; move to a shared store (Redis) if/when this API scales out.
    Client IP comes from `X-Forwarded-For` (first entry) falling back to
    `req.ip`, so the reverse proxy in front of this route must set that
    header.
  - See `test/device-enroll.e2e-spec.ts` for the public happy path,
    `code_invalid`/`code_expired`/`code_already_used` error coverage, proof
    that the ops-realm enroll endpoint keeps working unchanged, and the
    `rate limiting (issue #95)` block for the 429 behaviour and per-IP
    isolation.

## Tenant lifecycle (issue #117)

Three new mutations on `TenantDirectoryService`/`OpsTenantsController`
(`src/ops/tenants/`), all operator-auth, all requiring `reason` and audited
via the existing `mutate()` helper - the same shape as `activate()`:

- `POST /ops/v1/tenants/:id/deactivate` - `active` -> `inactive`
  (`tenant.deactivated`). `409 conflict` if the tenant is already `inactive`
  or still `provisioning`.
- `POST /ops/v1/tenants/:id/reactivate` - `inactive` -> `active`
  (`tenant.reactivated`). `409 conflict` if the tenant isn't `inactive`.
- `DELETE /ops/v1/tenants/:id` - soft delete: sets `deletedAt`, leaves
  `status` untouched (`tenant.deleted`). Refused with
  `409 { code: 'tenant_has_open_activity' }` if the tenant has any `Order`
  not `closed` or any `Bill` still `open`. A deleted tenant disappears from
  the directory list/detail (`404`) and the `active_tenants`/`outlets` KPIs -
  every directory read already filters `deletedAt: null`.

**Guard enforcement, every realm:** `AdminAuthGuard`, `PosAuthGuard` and
`GuestAuthGuard` (`src/platform/*-auth.guard.ts`) each resolve a `tenantId`
from their own JWT; after verifying the token they now also call
`isTenantBlocked()` (`src/platform/tenant-lifecycle.ts`) - one `set_config` +
`Tenant` select on the tenant's plane - and reject with
`403 { code: 'tenant_inactive' }` when the tenant is `inactive` or
soft-deleted. This is the one place a blocked tenant is rejected regardless
of realm, so the helper lives once in `platform` rather than being
duplicated per guard. The guest realm's pre-token entry point
(`GuestSessionsService.checkAvailability`, `src/guest/sessions/`) carries the
same check inline, since it resolves a tenant from an `outletId` before any
guest token exists and is `@Public()` - it reports the same `not_found`
reason a missing outlet does, never revealing tenant lifecycle state to an
unauthenticated QR scan.

See `test/tenant-lifecycle.e2e-spec.ts` for the deactivate/reactivate
round-trip, the soft-delete/open-activity conflict, and the
admin/pos-realm 403 proof.

## GST applicable + configurable rate (issue #121)

The onboarding wizard's tax step (`TaxComplianceDto`, `src/ops/tenants/
submit.dto.ts`) gains two optional fields alongside the existing
`compositionScheme`:

- `gstRegistered` (`boolean`) - persisted onto the new
  `TenantTaxRegistration` row at `POST /ops/v1/tenants` submit, defaulting to
  `true` when omitted. Mirrors the field `/admin/v1/tax-registration` (see
  `wiki/features/tenant-admin.md`'s CAP-108 section) already exposed to
  owners post-onboarding.
- `gstRatePercent` (`number`, 0-100) - `TenantTaxRegistrationService.provision()`
  (`src/ops/tenants/tenants.service.ts`) rejects it with `400
  validation_failed` when `gstRegistered` is explicitly `false`, since a rate
  with nothing to apply it to is a wizard-input error, not a silently-dropped
  field. Stored as `tenant_tax_registrations.gst_rate_percent NUMERIC(5,2)`,
  nullable - `null` (the omitted case) means "use `pos/bills/tax.ts`'s
  statutory default" (5% IN, 10% AU).

`OpsTenantsService.detail()`'s (`src/ops/tenants/directory.service.ts`)
`taxRegistrations[]` entries now also carry `gstRegistered` and
`gstRatePercent` for the console's tenant-detail read.

See `wiki/features/tenant-admin.md`'s CAP-108 section for the
`/admin/v1/tax-registration` GET/PUT side of the same two fields, and
`src/pos/bills/tax.ts` for how a configured rate changes bill tax math.

## Agreements - versioned platform agreement, owner-signed (issue #132, `src/ops/agreements/`)

- **Intent:** the platform publishes numbered, immutable agreement versions;
  each tenant owner signs the current one from the owner console; operators
  see per-tenant standing (signed / pending) and the signature record.
- **Data:** `agreement_versions` (no `tenant_id`, no RLS - every tenant reads
  the same text; `version` unique, `body_sha256` fixed at publish) and
  `agreement_signatures` (one row per tenant per version, RLS mirrors
  `print_jobs`, cascades with its tenant, RESTRICT on its version). A
  signature stores the typed `signer_name` (the signature itself), signer
  owner id/email, `signed_at`, and `evidence_sha256` = sha256 of
  `bodySha256 \n tenantId \n ownerId \n ownerEmail \n signerName \n signedAt`
  - tamper-evident proof of exactly what was accepted, by whom, when. No
  update or delete route exists for either table.
- **Routes (ops realm):** `GET ops/v1/agreements` (newest first, with
  `signatureCount`), `POST ops/v1/agreements` `{ title, body, reason }` → 201
  with the next gap-free version (a `pg_advisory_xact_lock` serialises
  concurrent publishes) and a control-plane audit row `agreement.published`
  carrying the reason; `GET ops/v1/agreements/:id` (full body);
  `GET ops/v1/tenants/:tenantId/agreements` → `{ current, status:
  'signed' | 'pending' | 'no_agreement', signatures[] }`.
- **Routes (admin realm, `src/admin/agreement/`):** `GET admin/v1/agreement`
  → `{ current (with body) | null, signature | null, history[] }`;
  `POST admin/v1/agreement/:versionId/sign` `{ signerName, accepted: true }`
  → 201 `{ signature }`. `accepted` must be literally `true`; a blank name
  is 400; signing a non-current version is 409 `stale_version`; a second
  signature on the same version is 409 `already_signed`; an unknown version
  is 404. Signing writes a tenant `audit_events` row `agreement.signed`.
- **One service, two callers (AD-12):** `AgreementsService` lives in the ops
  module and is exported for `AdminAgreementController`, the same shape as
  `DevicesService`.
- **Tests:** `test/agreements.e2e-spec.ts` (publish/list/audit, sign/repeat/
  stale/new-version reopen, cross-tenant isolation, unauthenticated) and an
  `agreement_signatures` probe case in `test/rls.e2e-spec.ts`.
- **Not built (by design):** platform countersignature, gating go-live on a
  signature, PDF export, third-party e-sign. The typed-name-plus-hash record
  is the evidence; swap in a provider if a legal review asks for one.

## Product directory - platform catalog tenants copy from (issue #153, `src/ops/catalog/`)

- **Intent:** operators curate one platform-wide list of products (name,
  short name, Hindi name, veg marker, photo URL, category, suggested price,
  free-form tags). An owner searches it and imports a selection as copies
  into their own menu, then edits freely - nothing links back, so tenant
  edits never touch the directory and directory edits never touch a tenant.
- **Data:** `catalog_products` (migration `20260916100000_catalog_products`).
  No `tenant_id`, no RLS (same shape as `agreement_versions`). `tags` is a
  native `TEXT[]`, normalised to trimmed lower-case on write. `currency`
  (`INR` | `AUD`) doubles as the market: a tenant only sees products priced
  in the currency its country maps to.
- **Routes (ops realm):** `GET ops/v1/catalog/products?q=&tag=&currency=`
  (`q` matches name, category or an exact tag, case-insensitive);
  `GET ops/v1/catalog/products/tags?currency=` → distinct sorted tags;
  `POST ops/v1/catalog/products` → 201 `{ product }`; `PATCH .../:id`;
  `DELETE .../:id` → 204. Each write records a control-plane audit row
  (`catalog.product.created|updated|deleted`).
- **Routes (admin realm, `src/admin/menu/directory.controller.ts`):**
  `GET admin/v1/menu/directory?q=&tag=` and `GET .../tags` (currency-scoped
  to the tenant); `POST admin/v1/menu/directory/import { productIds[] }` →
  201 `{ categories[], items[] }` - the same shape as the menu-import commit.
  A product outside the tenant's currency is 400; a copy that collides with
  an existing item name in the same category is 409 `conflict`; the whole
  import is one transaction plus a tenant `audit_events` row `menu.imported`.
- **Shared write path:** `src/admin/menu/commit-items.ts#commitItems` is the
  one find-or-create-category + insert-item + insert-first-price loop, used
  by both the CAP-3 menu-import commit and the directory import.
- **Tests:** `test/product-directory.e2e-spec.ts`.
- **Not built (by design):** a link from an imported item back to its
  product (add when "already imported" badges or push-updates are wanted),
  allergens/modifier groups on products (tags cover dietary labels), bulk
  CSV upload into the directory, a GIN index on `tags`.

## #282 - Stripe Connect and card billing

- `src/ops/payments/` - `GET`/`PATCH /ops/v1/tenants/:tenantId/payments`, `POST .../payments/onboarding-link`.
  The connected account is created with Stripe Accounts v2, Standard-style since #312: dashboard `full`
  (the restaurant has its own Stripe login), Stripe collects fees and carries losses. Accounts made before
  #312 keep dashboard `none`. Its status is read live from Stripe on
  every view (`accountStatus`), never stored. Wallet list and platform fee live in `tenant_payment_accounts`.
- `SubscriptionsService.billingLink` - Stripe Checkout (mode=subscription) on the platform account; the
  amount is inline from PlanPrice at link time, so a price edit applies to the next link only.
- `POST /webhooks/stripe` (`subscriptions/stripe-webhook.controller.ts`) - public by path (no realm guard
  matches `/webhooks`), trusted only by signature. Unknown events and unknown tenants are acknowledged (200).

## #286 - Card readers (Stripe Terminal) and reader orders

Contract: `stripe-readers-contract.md` (web #429). Stacked on #282 (connected accounts, subscription card) and #284 (Stripe settlement).

- **Readers** (`src/ops/card-readers/card-readers.service.ts`) live on the restaurant's connected account
  (server-driven smart readers). `card_readers` keeps id, outlet, Stripe reader id, label, device type and
  serial; online/offline is read from Stripe (one `terminal.readers.list` per account) on every view and
  shows `unknown` if Stripe can't be reached. An outlet's first registration needs a street address and
  creates its Terminal Location, saved with a compare-and-set on `outlets.stripe_terminal_location_id`
  (a racing duplicate is deleted at Stripe). `simulated-*` codes (Stripe's sandbox readers, e.g.
  `simulated-wpe`, `simulated-s700`) only with a `sk_test_` key. Register/remove are audited on the tenant.
- **Prices** (`reader_prices`, platform-level like `plan_prices`, no RLS): one row per country x model,
  seeded with no price (not for sale). Changes go to the control-plane audit log with the reason.
- **Orders** (`reader-orders.service.ts`): the row is written first as `payment_failed` with the
  placeholder "Payment not completed", then a one-off invoice is created on the platform customer
  (`collection_method: charge_automatically`, `default_payment_method` = the subscription's card,
  `pending_invoice_items_behavior: exclude` so subscription items are never swept in, idempotency keys
  from the order id), an invoice item added, finalized and paid. Success -> `paid`; a Stripe error ->
  stays `payment_failed` with Stripe's message (no retry). `invoice.paid`/`invoice.payment_failed` with
  `metadata.readerOrderId` are routed by `StripeWebhookController` to `applyInvoice`, which only moves a
  `payment_failed` order whose invoice id, amount and currency match. Ops PATCH is forward-only
  (`NEXT_STATUS`); the same status again only edits tracking ref / note; cancel from paid/ordered
  refunds the invoice's PaymentIntent first (idempotency key per order), then a compare-and-set write.
- **POS** (`src/pos/payments/intents.service.ts`): `stripeTerminalFor` = Live tenant + active Stripe
  account + server key + >=1 reader at the outlet. Then a card_terminal intent requires `readerId`, is
  reserved as `created` (the partial unique index keeps one active intent per bill), then the
  PaymentIntent is created (`allowed_payment_method_types: ['card_present']` - API 2026-10-28.endive no
  longer takes `payment_method_types`), saved as `pending` with its id, and sent with
  `processPaymentIntent`. A Stripe refusal fails the intent with Stripe's message. `GET` syncs:
  money/declines through `GuestCardPaymentsService.applyStripeIntent` (same matching checks as the
  Connect webhook; card_terminal rows go straight to `confirmIntent`); a reader action that failed
  without a decline fails the intent; past expiry it is cancelled at Stripe first. Cancel = `cancelAction`
  + PaymentIntent cancel (if Stripe says it already succeeded, it is settled and cancel answers
  `already_succeeded`). `simulate` (`success`/`failure`) taps 4242... / 4000...0002 through
  `testHelpers.terminal.readers.presentPaymentMethod`, test key only (404 otherwise).
- Known ceiling: the POS has no per-bill "active intent" read, so a reloaded till can't resume a waiting
  reader payment; it sees 409 `intent_active` until the intent ends or is cancelled.

## #331 - Stripe sandbox for Test-mode restaurants

- **Keys:** `STRIPE_TEST_SECRET_KEY` (`sk_test_` only - `StripeService.client('test')` refuses anything else),
  `STRIPE_TEST_PUBLISHABLE_KEY` (phone), `STRIPE_TEST_CONNECT_WEBHOOK_SECRET` (sandbox Connect endpoint, same path).
- **Which mode** (`platform/tenant-mode.ts`): `stripeModeFor` = `live` when Live, `test` in Test mode with the
  sandbox key, `null` in Test mode without it (simulator, as before; ops Payments and readers then use the live
  account, as before). New things take it: POS reader intents (`stripeTerminalFor`), phone card payments
  (`cardPaymentsFor`), reader register/list, the connected account and onboarding link. Existing rows keep
  theirs (`modeOf(row)`): sync, cancel, simulate, the overdue sweep, late captures, `refund` / `refund-due`,
  reader removal. `accountFor(row, mode)` picks `stripe_account_id` or `test_stripe_account_id`.
- **Webhook:** live Connect secret first, then the sandbox one; the secret that verified is the mode, and
  `event.livemode` must agree (a sandbox event on the live secret passes only when the main key is itself a test key, as in dev).
- **Going Live** (operator, `POST /ops/v1/tenants/:id/mode`) deletes nothing: sandbox readers drop out of the
  lists, the restaurant onboards its live account and registers readers again.


## #314 - Service mode (operator opens a restaurant's owner console)

- **Mint** `POST /ops/v1/tenants/:id/service-session` (`{ reason }`, 200) ->
  `{ code, slug, expiresInSeconds: 60 }` (`TenantDirectoryService.startServiceSession`). 404 `not_found` for an
  unknown/deleted tenant, 409 `tenant_inactive` for an inactive one. Audited on the tenant
  (`tenant.service_session_started`, actor = operator, with the reason) and in the control plane.
- **Code** (`src/platform/admin-jwt.ts`): admin secret, audience `admin-handoff`, 60 s; `sub` = operator,
  `tenantId`, `email`, `sv` (operator sessionVersion when the ops token had one). Never a session.
- **Redeem** `POST /admin/v1/auth/service-session` (`@Public()`, `{ code }`) at the restaurant's own address
  -> `{ token, expiresInSeconds: 3600 }`. 401 `handoff_invalid`
  (bad/expired/wrong audience), 403 `tenant_mismatch` (another restaurant's address), 403
  `tenant_inactive`, 401 `session_revoked` (operator gone or logged out since).
- **Token**: admin audience, 1 h, `sub`/`email` = operator, `svc: true`, `osv`. `verifyAdminToken` fills
  `service`, `operatorSessionVersion`, `expiresAt` only for `svc`; never the owner `sessionVersion`.
  `AdminAuthGuard` checks the operator row instead of the owner row (ops logout ends it); tenant-blocked and
  address checks apply as for owners. Audit rows written in the session carry the operator's id and email.
- **`@OwnerOnly()`** (guard metadata) -> 403 `service_mode_forbidden`: agreement sign (records
  `signer_owner_id`), reader orders (charges the owner's card), owner logout (updates the owner row).
  The only FK to `owner_users` is `owner_password_resets.owner_id`, written only by the public
  forgot-password flow.
- `GET /admin/v1/tenant` adds `service: { operatorEmail, expiresAt } | null`.
- Known ceiling: the code is a signed 60 s token, not a stored one-time row, so it can be replayed inside
  those 60 s and there is no list of past service sessions beyond the audit rows.
