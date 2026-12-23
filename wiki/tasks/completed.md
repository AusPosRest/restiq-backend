# Completed

- **2026-12-23** - Staff can see and cancel a card payment left open on a guest's phone (issue #340): `activeForBill` returns `guestPayments[]`; `POST /pos/v1/payment-intents/:id/cancel-guest-payment` (`BillsService.cancelGuestPayment` checks the manager PIN, `PaymentIntentsService.cancelGuestPayment` cancels at Stripe first, then a CAS on the row, audit `payment.guest_card_cancelled`); `guestPaying()` wording in `commitFinalize` and `createIntent`; `cancelIntent` answers 404 for a guest's phone payment. Also `livemode` on bill tenders, `payments[]` and `refundsDue[]` (web #594, `stripeLivemode` in `bill-core.ts`). Tests in `test/guest-card-payments.e2e-spec.ts`. Docs: `docs/api/refunds.md`, `wiki/features/qr-self-order.md`, `wiki/features/pos-cashier-waiter.md`.
- **2026-12-16** - Extra CORS origins for the bundled Android app (issue #346, web #608, android #13): `appOrigins()` in `src/platform/production-config.ts` reads optional `APP_ORIGINS` (bare origins, https in production); `main.ts` passes `[WEB_ORIGIN, ...appOrigins]` to `enableCors`. Tests in `production-config.spec.ts`.
- **2026-12-16** - View a staff member's PIN (issue #344): migration `20261216100000_staff_pin_encrypted` (`staff_users.pin_encrypted`); `src/admin/staff/pin-cipher.ts` (AES-256-GCM, key from `STAFF_PIN_KEY`, staff id as AAD); `issuePin` writes the copy, `revokePin` clears it, new `revealPin` + `POST /admin/v1/staff/:id/reveal-pin` (audited `staff.pin_viewed`, 409 `conflict` / `pin_not_viewable`, 404 other tenant, service mode allowed); bootstrap and pull strip `pin_encrypted`. Unit `pin-cipher.spec.ts`; hub `import.spec.ts` imports staff rows without the key; e2e in `staff-roles.e2e-spec.ts` (5 new) and `sync.e2e-spec.ts` (bootstrap and pull omit it).
- **2026-12-14** - Rebrand to NiftyPOS, visible text only (issue #342): owner password-reset and tenant set-up emails, default `MAIL_FROM_NAME`, Stripe plan and card-reader names, sync-health alert text, device-clock error, guest cart OpenAPI title, README and package description. Identifiers (`RESTIQ_*`, `X-Restiq-*`, idempotency-key prefixes, `/health` service name) unchanged. Specs updated in `mail.service.spec.ts`, `subscriptions.service.spec.ts`, `card-readers.e2e-spec.ts`.
- **2026-12-10** - Stripe sandbox for Test-mode restaurants (issue #331): `StripeService.client('live' | 'test')` (sandbox client only on an `sk_test_` `STRIPE_TEST_SECRET_KEY`); `stripeModeFor` / `modeOf` / `accountFor` in `platform/tenant-mode.ts`; migration `20261210100000_stripe_sandbox` (sandbox account + flag, outlet sandbox location, `livemode` on `card_readers` and `payment_intents`); creation (POS reader intents, phone card payments, readers, connected account) uses the tenant's current mode, sync/cancel/simulate/sweep/refunds the row's; Connect webhook verifies with the live then the sandbox secret and checks `event.livemode`. E2e in `test/card-readers.e2e-spec.ts` (3 new, two fake Stripe clients) and `test/guest-card-payments.e2e-spec.ts` (1 new); unit `src/platform/stripe-mode.spec.ts`.
- **2026-12-10** - Refund-due and custom-amount refunds (issues #329, #330): `BillsService.refundDue` + `POST /pos/v1/payment-intents/:id/refund-due` (Stripe refund of what is left, `LATE_CAPTURE_REFUNDED` CAS, audit `payment.late_capture_refunded`; guest `settle()` no longer re-flags a refunded one); `RefundBillDto.amountMinor` in `refund()` (no lines, cumulative tax split over every note, `over_refund` cap, item refunds cut to the money left). E2e in `test/pos-refunds.e2e-spec.ts` (19 new, fake Stripe).
- **2026-12-10** - Card reader payment safety (issues #327, #328): `intent-core.ts` `LIVE_READER_INTENT` / `isLiveReaderIntent` keep `expireIfDue`, the terminal-queue sweep and `commitFinalize`'s `payment_pending` check from treating an overdue Stripe reader intent as over; `intents.service.ts` `syncReaderIntent` stops it at Stripe then writes `expired` (or settles a capture), called by `sweepOverdueReaderIntents` (30 s `setInterval`, operator context, skipped under `NODE_ENV=test` or without `STRIPE_SECRET_KEY`), `syncReaderIntents` (before `createIntent` and `BillsService.finalize`) and `getIntent`/`activeForBill`; `cancelAtStripe` clears the reader only when its action is this PaymentIntent; `createIntent` locks the `card_readers` row and answers 409 `reader_busy`; `CardReaderView.busy`. E2e in `test/card-readers.e2e-spec.ts` (9 new). Checked on Stripe's sandbox with simulated readers: timeout with no till watching, timeout then paid another way, second till on a busy reader.
- **2026-11-24** - POS minors, backend (issue #259): `bills.service.ts` `refund()` voids the ticket lines of fully refunded order lines on queued tickets and uses `computeTax` on the cumulative refunded amount for tax-inclusive bills (rate from `readStoredTaxBreakdown`, capped at the bill's tax); `tickets.service.ts` `expo()` ignores queued tickets with only voided lines; `orders.service.ts` `transfer()` refuses an ineligible new owner (400 `owner_not_eligible`: role, outlet, PIN; not on replay); `GET /pos/v1/shifts/current` answers 204 when no shift is open. E2e in `pos-refunds`, `pos-orders`, `shift-cash-management`.
- **2026-11-24** - Counter lines priced like the menu tile; market-aware `no_terminal` message (issue #324, web #391): `order-lines.service.ts` prices every POS line on `ORDER_PRICE_CHANNEL = 'dine_in'` (the takeaway-first lookup from #208 is gone, per decision Q11); `intents.service.ts` names UPI in the `no_terminal` message only for an INR tenant. E2e in `pos-counter-orders` and `pos-payment-intents`.
- **2026-11-23** - Kiosk heartbeat (issue #322, web #389): `GuestSessionsService.kioskHeartbeat` + `POST /guest/v1/kiosk/heartbeat` (public, 204 / 404 `not_found`), sharing the new `kioskOutlet()` lookup with `startKioskSession`. E2e in `test/guest-kiosk.e2e-spec.ts`.
- **2026-11-23** - Outlet type in the POS sign-in reply (issue #320, web #388): `OutletSummary` in `src/pos/auth/auth.dtos.ts` gains `type`, so `login` and `select-outlet` answer `{ id, name, type }` per outlet. E2e in `test/pos-auth-clock.e2e-spec.ts`.
- **2026-11-23** - Optional guest phone, dish description, POS veg marker (issue #318, web #385): `StartSessionDto.phone` optional (`''` on the session, `null` on the guest when absent); `MenuItem.description` + migration `20261123100000_menu_item_description`, admin create/update (trim, max 300, blank/null clears) and item view, guest menu `description`; POS menu `vegMarker`. E2e in `guest-session`, `menu-management`, `guest-menu`, `pos-menu`.
- **2026-11-23** - Refunds owed on the POS payments list (issue #316): `listPaymentsToday` also returns `refundsDue[]`, the outlet's `late_capture_refund_due` payment intents from the last 7 days (rolling), outside the tender totals. Web half: restiq-web#386.
- **2026-11-21** - Service mode (issue #314): `POST /ops/v1/tenants/:id/service-session` mints a 60 s `admin-handoff` code (audited on both planes); `POST /admin/v1/auth/service-session` redeems it at the restaurant's own address for a 1 h `svc` admin token bound to the operator's session; `@OwnerOnly()` (403 `service_mode_forbidden`) on agreement sign, reader orders and owner logout; `GET /admin/v1/tenant` adds `service`. E2e `test/service-session.e2e-spec.ts`.
- **2026-11-14** - Hub offline test matrix (issue #310, HUB-BUILD-PLAN T1): `test/hub-matrix.e2e-spec.ts` (7 cases: online, 50 offline sales drained, mid-push crash -> duplicate, two tills + KDS concurrently, O1 lock and unlock, rebuild after a broken store then drained, revoke with pending ops kept), `test/hub-cloud.ts` harness extracted from `test/hub-sync-worker.e2e-spec.ts`, `pnpm test:hub-matrix`. Fixed what it found: a rebuilt store lost acked open sales (open shift, orders, bills) - `hub_meta.open_sales_resync` set by `openOrRebuild`, re-import with open sales by the sync worker once drained, `openSalesResync` on hub status. Left: the window before that resync and the O1 clock reset on rebuild (docs/KNOWN_ISSUES.md).
- **2026-11-14** - Hub startup recovery (issue #306, HUB-BUILD-PLAN H5): `src/hub/recovery.ts` (`openOrRebuild` move-aside + rebuild from `bootstrap.json`, `reconcile` journal -> outbox with local `applyOp` replay, `hub_orphans`), `applyOp` extracted from `SyncPushService`, journal compaction keeps the last op, `repairJournal`. Vitest `src/hub/recovery.spec.ts`: random kill -9s (12, 8 on CI) of a child sale loop, each after its first finished sale, (`test/hub-sale-loop.ts` via `test/swc-register.cjs`) then reopen - seqs 1..N unique, outbox = journal, every finalized bill has its op or is an orphan, no doubled rows or tenders; corrupted `pg_control` and lost database files both rebuilt bill for bill; journal op missing from the outbox re-inserted / replayed / orphaned.
- **2026-11-14** - Hub status, O1 lock and Sync issues (issue #307, HUB-BUILD-PLAN H6): `src/hub/hub-status.controller.ts` (status, rejections, acknowledge), `src/hub/lock.guard.ts` (`HubContext` with a fakeable clock, `lockState`, `HubLockGuard`), `src/hub/desktop-port.ts` (parentPort listener with early device-key buffer, status message), `hub_rejections.ack_pending` + `SyncWorker.forwardAcks`/`onTick`. Vitest `src/hub/hub-status.spec.ts` (7 cases) and `src/hub/desktop-port.spec.ts` (3 cases).
- **2026-11-14** - Hub sync worker (issue #304, HUB-BUILD-PLAN H4): `src/hub/sync-worker.ts` (non-overlapping ticks on the policy interval + kick after each write, session-status / bootstrap / push / pull / rejections / heartbeat, backoff 1-60 s, revoke lock with PINs cleared, clock skew), `src/hub/signer.ts`, `hub_rejections` and new `hub_meta` columns, open-sales import in `importBootstrap`, parentPort device-key and shutdown messages in `hub-main.ts`. Vitest `src/hub/sync-worker.spec.ts` (backoff, signer vs the backend's verify); e2e `test/hub-sync-worker.e2e-spec.ts` (8 cases: bootstrap, drain, duplicate, seq gap, price pull, cursor_expired, unreachable cloud, revoked).
- **2026-11-14** - Hub op recorder (issue #300, HUB-BUILD-PLAN H3): `src/hub/op-recorder.interceptor.ts` (one write mutex, handler -> op -> fsynced journal -> outbox -> reply), `op-map.ts` (every allowlisted write: op builder, local or 409 `offline_unsupported`), `outbox.ts` (`hub_outbox`), `journal.ts` (`outbox.log` append + fsync, `outbox.ack`, startup compaction); `voidLine` and `finalize` check the manager PIN outside their transaction (deadlocked on PGlite); `order.line.update` keeps the hub's modifier prices on replay. Vitest `src/hub/op-recorder.spec.ts` (coverage of the allowlist, a whole sale's 23 ops, `Sync*Payload` validation, journal before reply, refund 409); e2e `test/hub-op-recorder.e2e-spec.ts` pushes the hub's ops through the real `SyncPushService`: all accepted, bill/tax/tenders/lines/shift equal.
- **2026-11-14** - Hub LAN address and open-sales bootstrap (issue #301, HUB-BUILD-PLAN B4 + B6): migration `20261114100000_device_lan_urls`, `isLanUrl` + `HubAddressDto` in `sync.dtos.ts`, `SyncService.setHubAddress`/`hubAddress`, `OPEN_SALES_TABLES` and `bootstrap(device, includeOpenSales)`. Vitest `src/pos/sync/lan-url.spec.ts`; e2e in `sync.e2e-spec.ts`: announce + lookup, other outlet 404, public IP / no port / empty / five URLs / non-hub refused, open sales with an open order, open bill, queued ticket and open shift, closed order left out, plain bootstrap keys unchanged.
- **2026-11-14** - Hub bootstrap import and pull applier (issue #296, HUB-BUILD-PLAN H2): `src/hub/meta.ts` (`hub_meta`, `readMeta`), `src/hub/import.ts` (`importBootstrap` with snapshot deletes + `bootstrap.json` written temp/fsync/rename, `applyPull` in version order with the cursor in the same transaction), store sets `TimeZone = 'UTC'`. Vitest `src/hub/import.spec.ts` (PGlite only); e2e `test/hub-import.e2e-spec.ts` against the real `SyncService` (row-for-row equal import, price change + delete via pull shown by hub `GET /pos/v1/menu`, idempotent re-import).
- **2026-11-14** - Sync op types for every hub write (issue #297, HUB-BUILD-PLAN B5a + B5b): eleven new op types in `SyncPushService` with `Sync*Payload` DTOs in `sync.dtos.ts` (exported from `src/pos`); `replay` on `OrderLinesService.addCombo`/`voidLine`, `OrdersService.transfer`/`discard`, `ShiftsService` open/cash movement/close, `ClockService.clockOut` + new `clockIn`, `recordClockInIfNeeded`, `KitchenTicketsService.bump`/`recall`. E2e in `sync.e2e-spec.ts`: accepted with hub ids/time/prices, re-send all `duplicate`, lapsed permission accepted and audited per op, unknown approver and bad payloads rejected.
- **2026-11-14** - Offline hub mode (issue #293, HUB-BUILD-PLAN H1 + H7): `src/hub/` (`store.ts` PGlite open + tracked migrations + app role, `hub.module.ts` POS/kitchen without PosModule's ops/guest imports, `allowlist.ts`, `hub-main.ts`), `setPrismaClient()`, `scripts/build-hub.ts` and `scripts/smoke-hub.ts`, CI job `hub-smoke` (ubuntu + windows-latest). Vitest `src/hub/hub.spec.ts` on in-memory PGlite: migrations, PIN login + menu, allowlist 404, RLS.
- **2026-11-13** - Hub-ready sync API (issue #292, HUB-BUILD-PLAN B1-B3): `DevicePrincipal.isHub` from the guard, `requireHub` on bootstrap/push (403 `not_hub`), `isHub` in session status; `tenants` + `brands` in `CLOUD_TABLES` and in the change-feed trigger (migration `20261113200000_sync_tenant_brand_feed`); line `note` passed through push; `SyncService.prune` (daily, 30 days, keeps each tenant's newest change, off when `RESTIQ_HUB=1`) and 410 `cursor_expired`; `POST /sync/v1/heartbeat` sharing `heartbeatData()` with the ops heartbeat. E2e in `sync.e2e-spec.ts`: non-hub 403, tenant row in bootstrap and pull, note kept, expired cursor then bootstrap, heartbeat in sync-health.

- **2026-10-08** - Sync guard names a wrong clock (issue #195). A well-formed `X-Device-Timestamp` more than 5 minutes off now gets 401 `clock_skew` with `serverTime`. It is checked before any DB read; every other failure stays the generic `invalid_signature`.
- **2026-11-13** - Card readers and reader orders (issue #286): `src/ops/card-readers/` (`CardReadersService`: reader prices, register/list/remove with the outlet's Terminal Location made on its first reader by compare-and-set, live status from one Stripe list call; `ReaderOrdersService`: owner overview and order charged now through a one-off platform invoice on the subscription card, forward-only ops PATCH with refund on cancel, `applyInvoice` for the platform webhook), `src/admin/card-readers/`, POS `stripeTerminalFor` + reader intents in `src/pos/payments/intents.service.ts` (create -> Stripe PaymentIntent + `processPaymentIntent`, sync/cancel/simulate), settlement through the guest path's `applyStripeIntent` (card_terminal rows go straight to `confirmIntent`). Unit tests for transitions, totals, card-on-file, the reader-required rule, simulated-code and simulate guards, webhook paths; e2e `card-readers.e2e-spec.ts` with a fake Stripe. Migration `20261113140000_card_readers`.
- **2026-11-13** - Stripe card payments on the guest's phone (issue #284): `src/guest/bills/card-payments.service.ts` (start with plan -> Stripe -> re-checked write, never holding the bill lock over a Stripe call; `applyStripeIntent` as the one settlement for sync and the Connect webhook; `applicationFeeMinor`), `stripe-connect-webhook.controller.ts`, `cardPaymentsFor` in `bills.service.ts`, `confirmIntent`'s `refundDue`, Stripe refund in pos `BillsService.refundToCard`, ops `cardPaymentsActive` refresh and the Card-required rule. Unit tests for fee, settlement (share, whole bill, finalized late capture, already-paid share, cancelled attempt, decline, mismatch), webhook signature, kiosk/test-mode gating and refunds; e2e `guest-card-payments.e2e-spec.ts` with a fake Stripe. Migration `20261113120000_stripe_card_payments`.
- **2026-11-13** - Stripe Connect + subscription card billing (issue #282): `src/ops/payments/` (connected account via Accounts v2, onboarding link, audited settings PATCH; status mapping `accountStatus` unit-tested), `SubscriptionsService.billingLink` (Checkout mode=subscription, inline price from PlanPrice via `periodAmountMinor`) and `applyStripeEvent`, `StripeWebhookController` at `POST /webhooks/stripe` (raw body enabled in `main.ts`), `StripeService` in platform. Unit tests for status/amount mapping, webhook events and signature checks; subscription-ops e2e covers cardBilling, billing-link 503/409s, a signed webhook write, and payments GET/PATCH validation. Migration `20261113100000_stripe_connect_billing`.
- **2026-10-28** - Guest pay per tenant mode (issue #278): `assertGuestPaymentsAvailable` in `src/guest/bills/bills.service.ts` now uses `paymentsSimulatorFor(tx, tenantId)` inside the transaction, like the POS paths (#213); `GuestBillView.paymentsAvailable` is filled on create/get/pay. Unit tests in `bills.service.spec.ts`; guest-checkout e2e covers a Test tenant paying with the switch off.
- **2026-10-28** - Production boot without Mailjet or a webhook (issue #274): `productionConfigProblems` accepts `MAIL_PROVIDER=simulator` and `ALERT_WEBHOOK_URL=off`; `WebhookAlertChannel` treats `off` as log-only. Unit test in `production-config.spec.ts`.
- **2026-10-19** - Per-tenant GST split rounding (issue #244): enum `GstSplitRounding` on `tenant_tax_registrations.gst_split_rounding` (default `exact_total`; also `equal_half_up`, `equal_half_even`), read and written via `GET`/`PUT /admin/v1/tax-registration`, passed to `computeTax`, snapshotted in the bill's tax breakdown and returned as `gstSplitRounding` on POS and guest bill views. Unit tests cover the three modes, an even case, and IGST/composition/AU. E2e covers setting -> preview/finalize, a 400 on an invalid value, and finalized bills unchanged after a setting change. Migration `20261019100000_gst_split_rounding`.
- **2026-10-19** - GST split rounding (issue #244, AP-cu-15): `computeTax` in `src/pos/bills/tax.ts` rounds total CGST+SGST once and splits it floor-half / remainder, so the lines always add up to the rounded total. Replaces the CU-11 rule of rounding each half up. Unit tests for the Rs 289 case and a discounted odd-paisa case; pos-bills and pos-refunds e2e updated.
- **2026-10-19** - Stale open orders stop blocking tables (issue #230, G6, stopgap): `isTableBusy` (guest sessions) and the POS table map ignore orders created more than 12 hours ago, using the KDS live window now shared as `LIVE_WINDOW_MS` / `liveSince()` in `src/platform/live-window.ts`. Orders are not auto-closed (Q26). Placing a new order on that table (QR place-order, POS open table) first calls `detachStaleTableOrder`: the stale order's `table_id` is set to null (status and lines unchanged, audited `order.detached_stale_table`) so `orders_one_active_per_table` lets the new order in. The stale order stays in Open orders for End of day (#251). E2E in `guest-session`, `pos-orders` and `guest-order-placement` covers 13 h (detached, 201/200) and 11 h (still 409). Also: `kitchen.e2e-spec` wipe now deletes guests before table sessions, which fixes an order-dependent failure.
- **2026-10-19** - Expo keeps paid orders as Ready (issue #243, AP-cu-5): `GET /kitchen/v1/outlets/:outletId/expo` also returns an order with a finalized, unrefunded bill whose tickets were all bumped inside the Done-tab window (`BUMPED_WINDOW_MS`). Kitchen e2e covers paid counter order ready after bump, gone after the window, refunded hidden, unpaid table order unchanged.
- **2026-10-19** - Cash round-off stored on the bill (issue #241, Q28, gap G8): new nullable `bills.round_off_minor` and `tenders.tendered_minor` (cash only, CHECK `tenders_tendered_cash_only`); one server-side rounding rule `cashRoundOffMinor` in `src/pos/bills/bill-core.ts`; `commitFinalize` accepts the exact total or the total with the cash share rounded; views/reports expose round-off, tendered and change. Unit test for the rule; pos-bills e2e covers the INR shift repro (expected 562.93, short 0.00), AU 5c, split cash+UPI and tendered validation; reports-payments e2e covers row/totals/CSV.
- **2026-10-19** - Fire kitchen on every finalize path (issue #228, G3): shared `commitFinalize` sends unticketed lines within the settlement transaction; POS no longer fires separately. E2E covers guest payment of staff-added lines, no duplicate POS tickets, and no kitchen writes on `shift_not_open`.
- **2026-10-12** - Cashier refund manager override (issue #240, AP-pe-2): refund guard accepts authenticated staff; shared PIN verification enforces the approver's `refunds` permission, active PIN, tenant and bill outlet access. Missing cashier approval stays 403; invalid PIN stays 401; managers still need a PIN. Existing credit-note/audit approver fields retained. E2e covers approval, no PIN, wrong/unprivileged/revoked/cross-tenant/outlet PINs and permission independent of `isManager`. No migration.
- **2026-10-12** - QR guest line notes (#231): nullable cart notes, trimmed 200-character validation on add/update, cart response and order placement propagation. Migration `20261012100100_cart_line_note`; end-to-end coverage includes kitchen visibility and separate lines.
- **2026-10-12** - Lock only this device (issue #242, AP-cu-1): unique POS token ids and tenant-scoped revocations preserve other device sessions while rejecting logout replay. Legacy logout, PIN reset/revoke and role changes retain all-device invalidation. Migration `20261012110000_revoked_pos_tokens` adds forced RLS and tenant/operator read policies.
- **2026-10-19** - Silent-device alert sweep (issue #233, G26): one-minute background sweep, shared per-device deduplication with page reads, recovery resets alerts, shutdown cleanup, and production webhook requirement. Unit tests cover scheduling, silent-period transitions and config validation; sync-health e2e covers background sweep plus page reads.
- **2026-10-12** - Bill row locking on guest-pay and card-intent paths (issue #227):
  - In `src/pos/payments/intent-core.ts` (`confirmIntent`), acquire `lockBill(tx, target.billId)` before checking `bill.status` and creating electronic tender, serializing with cash or other finalizations so late card captures do not write duplicate tenders.
  - In `src/guest/bills/bills.service.ts` (`payShare`, `payAll`), acquire `lockBill(tx, billId)` immediately inside transaction and refresh bill state under the lock so concurrent share payments, double-taps, or races with whole-bill settlement serialize cleanly.
  - Added concurrency e2e suite (`test/bill-concurrency.e2e-spec.ts`) covering parallel payShare on the last share, double-tap payShare, parallel distinct payShares, and confirmIntent racing cash finalize.

- **2026-10-11** - Sessions, devices, throttles and access - QA fixes (issue #209):
  - Owner logout: `POST /admin/v1/auth/logout` moves `owner_users.session_version` on (audited `owner.logout`); the signed-out token answers 401 `session_revoked` (SE-9).
  - Devices: enrolment returns a one-time `deviceSecret` (`devices.secret_hash` keeps its sha256). PIN login takes optional `deviceSecret`; only with it does `deviceId` get the till's own throttle bucket, otherwise the address limits apply (SE-12). Login on a revoked device answers 403 `device_revoked`; a session signed in on a till carries `did` and answers 401 `device_revoked` once the till is revoked (SE-11). Devices enrolled before this sign in as untrusted browsers until enrolled again.
  - Outlet-restricted staff (`outletIds`) get 403 `outlet_mismatch` on any POS/kitchen request reaching another outlet - by path, body or query `outletId`, or the outlet of the order/bill/shift/ticket/payment intent/print job named (SE-26).
  - Finalize with a discount needs `discounts`; refund needs `refunds` (was `settle_bills`); the manager PIN stays a second gate (SE-29).
  - Throttles: device enrolment uses `resolveClientIp` + the shared `AttemptLimiter` (SE-32); table join PIN counts per guest address (10/15 min) plus a per-table 30/15 min cap (SE-24).
  - Errors: every unexpected error answers `{ error: { code, message } }` - Prisma P2034/P2002 409 `conflict`, P2020 400 `validation_failed`, else 500 `internal_error` (SE-30).
  - Migration `20261011093000_database_timezone_utc` sets the database's default timezone to UTC so Prisma timestamps are stored correctly (SE-31).
- **2026-10-11** - POS till flows - QA fixes (issue #210):
  - Order lifecycle: lines added to a sent order wait for Send instead of firing on add (CU-15); a line already on a kitchen ticket is voided with `POST /pos/v1/orders/{orderId}/lines/{lineId}/void` (manager PIN + reason, audited; ticket line shows VOID); unsent lines are still deleted, sent ones answer 409 `line_sent`.
  - `DELETE /pos/v1/orders/{orderId}` discards an order with nothing on it, with its empty bill (audited `order.discarded`; 409 `order_not_empty` / `has_payments`) (PE-16, CU-27).
  - Line `note` (special instructions, max 200) reaches the bill, invoice and kitchen ticket; lines and orders carry staff display names, the table map carries `ownerName` and `guestSessionOpen` (CU-12, SE-22, CU-26).
  - Staff with `settle_bills` may open any order's bill - waiter takes, cashier settles (SE-23); a paid counter order always reaches the kitchen (CU-17).
  - Card-terminal intents answer 409 `no_terminal` when no terminal serves the outlet, with no ids in the message (PE-22, CU-13); print responses carry `printerAvailable` (CU-18); unlabelled devices get names like "Till 2".
  - Migration `20261011150000_order_line_note_void` adds `order_lines.note`, `voided_at`, `void_reason`.
- **2026-10-11** - Menu variants, kitchen and QR tables (issue #211):
  - `POST /admin/v1/menu/items/:id/variants` takes `priceMinor` + `currency` (the variant's price, audited) and `basePortionName`. An item's first variant keeps its existing base price on sale as a variant of that name (default "Regular"), copying the base price rows. `GET` item responses carry `priceMinor`/`currency` and per-variant `priceMinor` (dine-in, current) inline.
  - The guest menu leaves out unpriced variants and items with nothing purchasable, as the POS menu already did.
  - Kitchen: expo keeps a paid/closed order while any ticket is still queued; tickets fired over 12 hours ago leave station queues, expo and all-day counts; an item routed to another outlet's station goes to the same-named station at the order's outlet, else its default.
  - Guest sessions: `GET /guest/v1/outlets/:id/availability?tableId=` reports `table_busy` when a live order no open session owns is on the table; session start refuses it with 409 `table_has_active_order`; a session with no order and no activity for 30 minutes is replaced by the next start.
  - Menu import drafts flag `duplicate: on_menu | repeated` per row.
- **2026-10-11** - GST invoice, Australia, reporting and guest QR - QA fixes (issue #212):
  - Bill/invoice views carry what a GST tax invoice needs: "Tax Invoice" title, SAC 996331, place of supply, variant name on each line and the token number (PE-18, CU-10). Tax maths unchanged.
  - Owner dashboard: each outlet's `today` (bills, gross, refunded, net, average bill, open orders, by tender method) in the outlet's own calendar day; "Sales today" is net of refunds and matches Reports > Payments (PE-23, PE-33, CU-5, CU-7). Payments report carries net, currency and local CSV times.
  - Australian tenants keep the chosen timezone, get an AUD sample menu, and outlets carry the tenant currency (PE-9, PE-10, PE-28).
  - Public `GET /guest/v1/outlets/{outletId}/tables/{tableId}/welcome` names the restaurant, outlet and table for the QR welcome screen (CU-22, PE-24).
- **2026-10-12** - Import resume and early tax-number check (issue #222): `GET /admin/v1/menu-import/latest` answers the tenant's most recently edited uncommitted draft (with duplicate flags) or `{ draft: null }` (PE-11). `GET /ops/v1/tenants/tax-number-available?country=&number=` answers `{ available, reason: taken | invalid | null }` with the same format rule and unique registration number as submit, never naming the other tenant (PE-6). Tests: `test/menu-import`, `test/tenant-onboarding` e2e.
- **2026-10-11** - Per-tenant Test / Live mode and QA polish (issue #213):
  - `tenants.live_since` (migration `20261011100000_tenant_test_mode`; null = Test mode, existing tenants Live from creation). `platform/tenant-mode.ts`; `paymentsSimulatorFor(tx, tenantId)` (env on OR tenant in Test mode) replaces the env-only check in intent creation, the simulate webhook, `confirmIntent` and finalisation. `paymentsSimulatorEnabled()` stays exported for callers without a tenant.
  - `POST /ops/v1/tenants/:id/mode` `{ mode, reason }`, audited `tenant.switched_to_test` / `tenant.switched_to_live`; 409 `tenant_has_live_sales` once a bill was finalised since going Live. `POST /ops/v1/tenants` takes `testMode`. List and detail carry `testMode` (detail also `liveSince`); dashboard KPIs count Live tenants only.
  - Mail for a Test-mode tenant always goes to `simulated_messages`; the operator inbox no longer 404s with a real provider (it then holds only Test tenants' mail).
  - `GET /admin/v1/tenant` and `GET /pos/v1/tenant` (`name`, `country`, `testMode`) for console badges; invoices carry `testMode` (bill finalised before `live_since`).
  - Tenant list health is the worst device severity, filterable (PE-2); `GET /ops/v1/tenants/draft` answers `{ draft: null }` instead of 404 (PE-6); auto device labels use the random tail of the id (PE-25).
  - Tests: `test/tenant-directory`, `tenant-onboarding`, `pos-payment-intents`, `dev-inbox`, `tenant-admin-branding-capabilities` e2e; `src/ops/devices/default-label.spec.ts`.
- **2026-10-12** - Refund method and net credit-note lines (issue #221): `credit_notes.method` (TenderMethod, nullable for older notes; migration `20261012100000_credit_note_method`). `POST /pos/v1/bills/:id/refund` takes an optional `method` (any tender method, else 400 `validation_failed`); omitted, it defaults server-side to the bill's largest tender (earliest on a tie). `method` is on `CreditNoteView`, the invoice's `creditNotes` and the payments report's credit-note rows. Shift close subtracts only `cash` refunds; NULL-method notes keep the cash-first assumption. Each credit-note line's `amountMinor` is now its share of the note's discounted subtotal (last line takes the rounding), so the lines add up to `subtotalMinor`; `unitPriceMinor` stays the gross unit price.
- **2026-10-11** - Menu variants, kitchen and QR tables (issue #211):
  - `POST /admin/v1/menu/items/:id/variants` takes `priceMinor` + `currency` (the variant's price, audited) and `basePortionName`. An item's first variant keeps its existing base price on sale as a variant of that name (default "Regular"), copying the base price rows. `GET` item responses carry `priceMinor`/`currency` and per-variant `priceMinor` (dine-in, current) inline.
  - The guest menu leaves out unpriced variants and items with nothing purchasable, as the POS menu already did.
  - Kitchen: expo keeps a paid/closed order while any ticket is still queued; tickets fired over 12 hours ago leave station queues, expo and all-day counts; an item routed to another outlet's station goes to the same-named station at the order's outlet, else its default.
  - Guest sessions: `GET /guest/v1/outlets/:id/availability?tableId=` reports `table_busy` when a live order no open session owns is on the table; session start refuses it with 409 `table_has_active_order`; a session with no order and no activity for 30 minutes is replaced by the next start.
  - Menu import drafts flag `duplicate: on_menu | repeated` per row.
- **2026-10-08** - Platform admin login and mail audit fixes (issue #203): the dev inbox moved to `GET /ops/v1/dev-inbox` and needs an operator session (it was public and showed live reset links); operator logout bumps `operator_users.session_version`, so the logged-out token (and every other session of that operator) answers 401 `session_revoked`; the login email is trimmed before validation.
- **2026-10-08** - Configurable plan prices (issue #201): `plan_prices` (country x plan, monthly price in minor units or null for "on quote", annual discount percent), seeded A$49/129 and ₹499/999 at 20% off annual. `GET /ops/v1/plan-prices`; `PUT /ops/v1/plan-prices/:country/:plan` with a reason, audited as `plan_price.updated`.
- **2026-10-08** - Mail simulator and owner invite emails (issue #198):
  - `MAIL_PROVIDER=simulator` stores every outgoing email in `simulated_messages` instead of sending it. `GET /ops/v1/dev-inbox?to=` lists the newest 100 and answers 404 for any other provider. Production still refuses anything but `mailjet`.
  - Onboarding a tenant and regenerating its owner invite email the invite link to the owner (in the background, after the commit). The ops console still shows the copyable link.
- **2026-10-08** - Staff assigned to outlets (issue #197):
  - `staff_users.outlet_ids` (uuid[]). Empty means every outlet, so existing staff keep working.
  - The owner staff API (`POST`/`PATCH /admin/v1/staff`) takes `outletIds` (this tenant's live outlets only, else 400) and returns them. Changing them ends the person's open POS sessions.
  - POS PIN login offers only the assigned outlets and signs straight in when there is one. Picking another outlet is refused with 403 `outlet_not_assigned`.
  - On an enrolled till (`deviceId`), sign-in goes straight to that till's outlet, or 403 `outlet_not_assigned` if the person doesn't work there.
- **2026-10-08** - Owner invite details (issue #193). `POST /admin/v1/auth/invite-details { token }` returns `{ restaurantName, email, firstName }` for an unused, unexpired invite. It uses the same errors as accept and consumes nothing.
- **2026-10-08** - One capability list (issue #191):
  - `GET /ops/v1/tenants/:id` returns `outlets[].capabilities`, the real `outlet_capabilities` switches that guest QR, kiosk and menu photos read.
  - The tenant-level toggle (`PUT …/capabilities/:key`, `CAPABILITY_KEYS`, `CAPABILITY_DEFAULTS`, `ToggleCapabilityDto`) is removed. Nothing read `tenant_capabilities`. The table stays, unused.
- **2026-10-08** - Live status after the first sales (issue #189):
  - `commitFinalize` flips a `provisioning` tenant to `active` on its first finalised bill, audited as `tenant.went_live` with reason "First sale".
  - Ops KPI `devices_online` counts active devices heard from within the 1 h lagging threshold. `open_dlq` counts unresolved dead letters.
  - Owner dashboard `sales` is today's tenders per outlet, on the outlet's local day.
- **2026-10-08** - Device enrolment returns the restaurant and outlet names (issue #187).
  - `DevicesService.enrollWithActor` reads `tenantName` and `outletName` in the enrolment transaction and returns them next to `device` (`EnrollResult`).
  - This lets a till show "Binflow Indiranagar" instead of a UUID, and lets the PIN pad sign it into its own outlet.
  - `DeviceView` is unchanged.
- **2026-09-22** - Production readiness prep (issue #175, audit PROD-06..11):
  - `fly.toml` is always on (min 1 machine, auto-stop off) with 1 GB.
  - `enableShutdownHooks()`.
  - `assertProductionConfig()` refuses a production boot with a missing or unsafe HOME_REGION,
    JWT secrets, PROXY_SHARED_SECRET, PAYMENTS_SIMULATOR or WEB_ORIGIN.
  - `WebhookAlertChannel` posts silent-device alerts to `ALERT_WEBHOOK_URL`.
  - Runbooks in `wiki/ops/`: launch configuration, release, backup/restore, alerts,
    staging rehearsal.
  - None of it has been applied to live infrastructure yet.

- **2026-09-22** - Shared sign-in throttling (issue #171, audit PROD-03):
  - Atomic, database-backed counters in `auth_attempts` (additive migration
    `20260922130000_auth_attempts`), counted before the secret is checked.
  - Covers POS PIN, owner, operator, manager PIN and guest join.
  - The POS is keyed by trusted device or client IP (never the guessed PIN), plus a
    tenant cap for unbound browsers.
  - `TRUST_PROXY_HOPS` (1 on Fly) controls `req.ip`.
  - The in-memory lockout modules are removed.
  - e2e: new `test/login-throttle.e2e-spec.ts`; lockout tests in pos-auth-clock,
    admin-auth and guest-session updated.
  - pos-menu's wipe now clears guest sessions (an order-dependent FK failure).

- **2026-09-22** - Simulated card payments can't be used in production (issue #170, audit
  PROD-01):
  - The `PAYMENTS_SIMULATOR` flag defaults off, and `fly.toml` pins it off.
  - With it off, the services refuse creating, approving (route and `confirmIntent`) and
    settling any simulated payment, including intents or tenders made while it was on.
  - Cash and external-terminal tenders still work.
  - e2e: 4 new tests in `test/pos-payment-intents.e2e-spec.ts`.

- **2026-09-22** - POS/KDS sessions end when access changes, and the API enforces staff
  permissions (issue #169, audit PROD-02/PROD-04):
  - `staff_users.session_version` goes in the token as `sv`.
  - The guard re-reads staff + role on every request and refuses a token after a PIN
    revoke/reissue, role change or logout, and refuses any token without `sv`.
  - The permission catalog is enforced per route and fails closed.
  - Roles now return their `permissions`.
  - Migration `20260922120000_staff_session_version` is additive.
  - e2e: new `test/pos-sessions.e2e-spec.ts`; helpers moved to real system role names.
  - See [pos-cashier-waiter.md](../features/pos-cashier-waiter.md).

- **2026-09-19** - Combo menu, issue #160 (backend half of restiq-web#264). Combos are built
  from slots (`combo_slots`, `combo_slot_options`: pick N of these, or one fixed item, with
  per-option extra charges); `combos` gains `photo_url`, `available`, `archived_at` (live names
  unique via a partial index). Order and cart lines can be a combo parent (`combo_id`, no item)
  with child lines per pick (`parent_line_id`); cart children keep `combo_option_id` so
  placement re-checks the pick. Owner `PUT`/`DELETE /admin/v1/menu/combos/:id`; `combos` on the
  POS and guest menus; `POST /pos/v1/orders/:id/combos`, `POST /guest/v1/cart/combos`. Kitchen
  tickets carry `comboName`; invoice lines carry `components`; combo refunds are whole.
  Migration `20260919120000_combo_slots` (checked against a demo-DB copy with existing combo
  components). e2e: new `test/combos.e2e-spec.ts`, plus `menu-management` and `pos-bills` updates.
- **2026-09-16** - POS payment history, issue #158. `GET pos/v1/outlets/:outletId/payments`
  (today's tenders on finalized bills at the outlet in the outlet's local day, per-method totals,
  `takenBy`). `bills.service.ts#listPaymentsToday`; e2e cases in `pos-bills.e2e-spec.ts`.
  Web: restiq-web#253.
- **2026-09-16** - Product directory, issue #153. `catalog_products` (migration
  `20260916100000_catalog_products`, platform-wide, `TEXT[]` tags, currency as market);
  ops CRUD `ops/v1/catalog/products`; owner `admin/v1/menu/directory` list/tags/import.
  Menu-import commit loop extracted to `src/admin/menu/commit-items.ts` and shared.
  e2e in `product-directory.e2e-spec.ts`. Web: restiq-web#245.

- **2026-09-15** - External payment tender, issue #146. `TenderMethod.external` +
  `tenders.reference` (migration `20260915120000_external_tender`; CHECKs: external needs no
  intent and must carry a reference). `TenderDto.reference` required for external (1-64 chars,
  trimmed); `TenderView.reference` on bills and invoices. e2e in `pos-bills.e2e-spec.ts`.
- **2026-09-15** - Menu photos setting, issue #148 (backend half of restiq-web#230):
  `GET /pos/v1/menu` items carry `photoUrl`; new outlet capability key `menu_photos`
  (free-text key, no migration, **absent row = on**). When an owner turns it off, POS
  and guest menu reads (list + item) return `photoUrl: null`. New cases in
  `pos-menu.e2e-spec.ts` and `guest-menu.e2e-spec.ts`; typecheck/lint clean.

- **2026-09-12** - Kiosk ordering, issue #138 (backend half of restiq-web#214):
  `table_sessions.table_id` nullable, `OrderSource.kiosk`, nullable guest-principal
  `tableId`; `POST /guest/v1/kiosk/sessions { outletId, deviceId }` starts a table-less
  session bound to an active kiosk device behind the outlet's `kiosk` capability (404 /
  403 `kiosk_disabled`); a kiosk order reserves a gap-free token number and lands as
  `source: 'kiosk'` for the kitchen and POS. `test/guest-kiosk.e2e-spec.ts`; guest, RLS
  and payments-report suites green; typecheck/lint clean.

- **2026-09-12** - Device topology, issue #134. `devices.paired_pos_id`,
  `print_jobs.target_device_id`, `payment_intents.target_device_id`
  (migration `20260912120000_device_topology`, FKs `ON DELETE SET NULL`);
  owner `PATCH .../devices/:deviceId/pairing`; print and card-terminal
  routing to a POS's linked peripheral (`src/pos/device-routing.ts`); POS
  realm heartbeat `POST /pos/v1/devices/:id/heartbeat`. New e2e cases in
  `admin-devices`, `pos-bills` and `pos-payment-intents`. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md) (CAP-6).
- **2026-09-09** - Versioned platform agreement + owner digital signature, issue #132
  (backend half of restiq-web#192): `agreement_versions` (immutable, gap-free numbered,
  body sha256 fixed at publish, no RLS) and `agreement_signatures` (one per tenant per
  version, RLS mirroring `print_jobs`, typed signer name + sha256 evidence hash over
  body/tenant/signer/timestamp). `AgreementsService` in `src/ops/agreements/` serves
  `GET/POST ops/v1/agreements`, `GET ops/v1/agreements/:id`,
  `GET ops/v1/tenants/:id/agreements`, and - exported AD-12 style - the admin realm's
  `GET admin/v1/agreement` / `POST admin/v1/agreement/:versionId/sign` (409
  `stale_version` / `already_signed`). Publish audits on the control plane with the reason;
  signing audits on the tenant plane. `test/agreements.e2e-spec.ts` + an RLS probe case;
  typecheck/lint clean.

- **2026-09-09** - Print-job spool + `printer` DeviceType, issue #127 (backend half of
  restiq-web#172's simulated receipt printer): `DeviceType`/`DEVICE_TYPES` gain `printer`;
  new `print_jobs` table (`PrintJob` model, tenant/outlet scoped, RLS mirroring `bill_shares`,
  cascades with its bill) holding an `InvoiceView` snapshot as `payload`. Three POS-realm
  routes on `PosBillsController`: `POST bills/:id/print` (201, snapshots via
  `buildInvoiceView` so a later line change does not alter what was sent),
  `GET outlets/:outletId/print-jobs` (unprinted, oldest first, 403 `outlet_mismatch` for
  another outlet), `POST print-jobs/:id/printed` (idempotent, 404 unknown). One e2e case in
  `pos-bills.e2e-spec.ts` covers the whole lifecycle; typecheck/lint/e2e clean.

- **2026-09-09** - Pro-forma invoice for an open bill, issue #125:
  `buildInvoiceView` (`src/pos/bills/bill-core.ts`) no longer 409s
  `not_finalized` on a still-`open` bill - it first refreshes the bill's
  totals from the order's current lines (`refreshOpenBillTotals`, issue
  #123) and then returns the same `InvoiceView` with `status: "open"`,
  `invoiceNumber`/`issuedAt` both `null`, `tenders: []` and `creditNotes: []`,
  and `title: "Bill"` regardless of country; a finalized bill's behaviour
  (`"Invoice"`/`"Tax Invoice"`/`"Receipt"` title, real `invoiceNumber`,
  tenders) is unchanged. `InvoiceView` gains `status: BillStatus` and
  `invoiceNumber`/`issuedAt` are now `string | null`
  (`src/pos/bills/bills.dtos.ts`). This applies to the POS realm's `GET
  /pos/v1/bills/:id/invoice` only - the guest realm's `getInvoice`
  (`src/guest/bills/bills.service.ts`) still gates on `status === 'finalized'`
  itself (409 `not_finalized`, unchanged) since a guest only ever pays
  through `pay-all`/`payShare` and has no pro-forma use for this endpoint.
  Covered in `test/pos-bills.e2e-spec.ts`'s "GET .../invoice" describe block.
  See `wiki/features/pos-cashier-waiter.md`'s "Print bill before payment"
  note in the invoice section.

- **2026-09-09** - GST applicable + configurable rate for issue #121:
  `TenantTaxRegistration` gains a nullable `gstRatePercent`
  (`gst_rate_percent NUMERIC(5,2)`, migration
  `20260909000000_gst_rate_percent`) - `null` means "use `pos/bills/tax.ts`'s
  statutory default" (5% IN, 10% AU). The onboarding wizard's
  `TaxComplianceDto` (`src/ops/tenants/submit.dto.ts`) and
  `/admin/v1/tax-registration`'s `UpdateTaxRegistrationDto`
  (`src/admin/tax/tax-registration.dtos.ts`) both gain `gstRegistered` (wizard
  only - PUT already had it) and `gstRatePercent` (0-100), with both services
  rejecting `gstRatePercent` alongside `gstRegistered: false` as `400
  validation_failed`. `computeTax()` (`src/pos/bills/tax.ts`) takes an
  optional `gstRatePercent`: when set, IN splits it into CGST/SGST (or a
  single IGST line for an interstate profile) instead of the fixed 2.5%/2.5%,
  and AU replaces the fixed 10% inclusive rate - all rate math done in
  integer basis points so a two-decimal rate never hits floating-point
  division. `OpsTenantsService.detail()`'s `taxRegistrations[]` entries
  (`src/ops/tenants/directory.service.ts`) now also carry `gstRegistered` and
  `gstRatePercent`. See `wiki/features/tenant-admin.md`'s CAP-108 section and
  `wiki/features/platform-console.md`'s new GST section.

- **2026-09-06** - Owner password login for issue #118: `POST /admin/v1/auth/login`
  (`src/admin/auth.controller.ts`, `src/admin/auth.service.ts`) looks up
  `owner_users` by normalized email across every tenant (new RLS policy
  `owner_login_read`, migration `20260906000000_admin_owner_login_context`,
  same shape as accept-invite's cross-tenant invite lookup), argon2-verifies
  the password with a dummy-hash timing defence for unknown emails, and
  returns the same `{ token, owner }` shape as accept-invite. Unknown email
  and wrong password both 401 `invalid_credentials` with an identical body;
  an email matching more than one tenant's owner is `409 ambiguous_owner`;
  5 failed attempts for the same email locks it out for 30s (`429
  locked_out`, in-memory, `src/admin/login-lockout.ts`). Covered in
  `test/admin-auth.e2e-spec.ts`.
- **2026-09-06** - Tenant lifecycle management for issue #117: `TenantStatus`
  gains `inactive`, and `OpsTenantsController` gets
  `POST /ops/v1/tenants/:id/deactivate`, `POST /ops/v1/tenants/:id/reactivate`
  and `DELETE /ops/v1/tenants/:id` (soft delete via the existing `deletedAt`,
  refused with `409 tenant_has_open_activity` while any `Order` isn't
  `closed` or any `Bill` is still `open`) - all audited via the existing
  `mutate()` helper. `AdminAuthGuard`/`PosAuthGuard`/`GuestAuthGuard` now
  reject `403 tenant_inactive` for a blocked tenant's JWT via a new shared
  `isTenantBlocked()` (`src/platform/tenant-lifecycle.ts`), and the guest
  realm's pre-token `checkAvailability` carries the same check inline. See
  `wiki/features/platform-console.md`'s "Tenant lifecycle" section.

- **2026-09-05** - Fixed real concurrency races in two Postgres-backed POS flows by adding
  per-callpoint SAVEPOINT recovery around create-write/readback paths in:
  `src/pos/bills/bill-core.ts` (`createOrGetBillRecord`) and
  `src/pos/orders/orders.service.ts` (`openOrClaimTable`). Both now recover from
  `P2002` without aborting the interactive transaction by `ROLLBACK TO SAVEPOINT`
  and returning the preexisting row, preventing transient 500s under parallel
  requests.
  Added e2e coverage for:
  `POST /pos/v1/orders/:orderId/bill` (same order raced twice) and
  `POST /pos/v1/outlets/:outletId/tables/:tableId/order` (same table raced twice)
  so exactly one request creates and the other receives the same row (`201/200` split).
- **2026-09-05** - Fixed a stale idle-expired session blocking `startSession`
  (issue #113). Nothing flips a `TableSession`'s status when its idle TTL
  passes, so it stays `status: 'open'` with a past `expiresAt`. `startSession`
  now treats such a row as inactive (`isSessionInactive`) instead of an
  existing conflict, and closes it out (`status: 'closed'`, `closedAt`) inside
  the same transaction before creating the new session - required because
  `table_sessions_one_open_per_table` is a partial unique index on
  `status = 'open'` alone, so the insert would otherwise still fail even after
  the app-side check was fixed. A genuinely active open session still 409s
  `session_already_open` unchanged.

- **2026-09-05** - AU GST tax-registration path for issue #110: `TenantTaxRegistration`
  gains `gstRegistered` (default true). AU `gstRegistered:false` bills now
  calculate zero tax with `pricesIncludeTax=false`, `InvoiceView.title`
  switches to `Receipt`, and `InvoiceView.footerMessage` is now sourced from
  tenant branding `receiptFooter`; both POS and guest invoice flows include
  seller `phone`/`email`. `GET`/`PUT /admin/v1/tax-registration` now round-trip
  `gstRegistered`, with IN rejecting `gstRegistered:false` as `validation_failed`.

- **2026-09-05** - Admin tax-registration settings (`GET /admin/v1/tax-registration`
  and `PUT /admin/v1/tax-registration`) for issue #108. Owners can read
  tenant tax settings, merge-edit writable fields without cross-tenant leakage,
  create the missing registration row on `PUT`, and receive `409 conflict`
  when `registrationNumber` is already used by another tenant.

- **2026-09-05** - Fixed the flaky full e2e suite (issue #100). Root cause:
  `test/kitchen.e2e-spec.ts`'s `wipe()` deleted `dining_table` rows without
  first clearing `table_session` rows that FK to them with `RESTRICT`
  (added by qr-self-order/CAP-1, issue #68, after this spec's `wipe()` was
  written) - depending on incidental cross-file ordering within one
  sequential run, a `table_session` row left by another spec made this
  `wipe()` throw. Also added `test/global-setup-e2e.ts`: a session-scoped
  Postgres advisory lock on `TEST_DATABASE_URL` for the whole run, so a
  second concurrent `pnpm run test:e2e` against the same database fails
  fast with a clear error instead of silently racing this run's
  wipes/creates. Verified with a clean 40-file, 514-test run including the
  previously-flaky `subscription-ops`, `pos-auth-clock` and
  `owner-dashboard` specs. Issue AusPosRest/restiq-backend#100.

- **2026-09-03** - CAP-9's first real transactional report: Payments
  History. `GET /admin/v1/reports/payments?outletId&from&to&cursor&limit`
  returns finalised bills newest-first, keyset-paginated on
  `(finalizedAt, id)`, plus `totals` over the whole filtered range (not just
  the page) - built on pos/CAP-7's `Bill`/`Tender`/`CreditNote` tables via
  the real POS finalize/refund endpoints, no fabricated data. `GET
  .../payments/export` exports the same filtered range as CSV, tenders and
  credit notes flattened into `method=amount` cells. Each row's
  `totalMinor` (and a credit note's `amountMinor`) is aware of issue #103's
  `pricesIncludeTax` (AU's subtotal is already tax-inclusive, IN's isn't)
  and carries that engine's own `taxBreakdown` lines, snapshotted on the
  `Bill` at creation time. Both endpoints registered in the reports
  catalogue (`hasData: true`, `exportFormats: ['csv']`). 9 new e2e tests
  (`test/reports-payments.e2e-spec.ts`): only-finalized/newest-first,
  whole-range totals, cursor pagination with no gaps or repeats, outlet and
  date filtering, cross-tenant 404, and the CSV header/rows. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md#cap-9---reports-catalogue).
  Issue AusPosRest/restiq-backend#104.
- **2026-09-03** - Country-aware tax engine, bill tax snapshot, and
  tax-invoice view. New pure `src/pos/bills/tax.ts` (`computeTax()`,
  `bigint` minor units, deterministic round-half-up rounding) replaces the
  old flat 5% `TAX_RATE_PLACEHOLDER_PERCENT`: IN CGST 2.5% + SGST 2.5%
  (IGST profile: single IGST 5%; composition scheme: 0% + the statutory
  note), AU GST 10% tax-inclusive. `bills.tax_breakdown` (nullable JSONB)
  and `bills.prices_include_tax` (boolean, default false) snapshot the
  engine's result once at bill creation, never recomputed afterwards -
  `taxMinor` stays the authoritative total so existing readers keep
  working. New `GET /pos/v1/bills/:id/invoice` (and guest-realm
  `GET /guest/v1/bills/:id/invoice`) returns a read-only `InvoiceView`
  (seller detail, resolved order lines, tax breakdown, tenders, credit
  notes) for an already-finalized bill, `409 not_finalized` before that.
  CAP-9's refund tax reversal now derives its rate from the bill's own
  `subtotalMinor`/`taxMinor` ratio instead of the old fixed placeholder, so
  it stays correct under every tax regime. 20 new tests (`tax.spec.ts`'s
  unit coverage of every branch + rounding edge cases, and
  `pos-bills.e2e-spec.ts`'s IN/AU/composition/invoice/cross-tenant e2e
  cases). See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md#cap-7---bill-and-settle).
  Issue AusPosRest/restiq-backend#103.
- **2026-09-02** - Made seat assignment optional end to end: removed
  pos/CAP-4's `assertAllLinesSeated` fire gate, so `PATCH
  /pos/v1/orders/:orderId/status {status:'sent'}` no longer rejects
  `400 unseated_lines` - unseated lines fire normally and their tickets
  simply carry `seatNumber: null`. `seatNumber` itself is untouched: still
  optional metadata on `POST`/`PATCH` order lines, no schema/migration
  change (the column was already nullable). qr-self-order's guest
  auto-seat-by-join-order behaviour (issue #77) is unaffected, kept as-is.
  Product decision - the per-line seat requirement was too much ceremony
  for staff at send time. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md#cap-4---group-ordering-seats-and-covers).
  Issue AusPosRest/restiq-backend#101.
- **2026-09-02** - Made `POST /pos/v1/orders/:orderId/bill` (and its guest
  counterpart, `POST /guest/v1/orders/:orderId/bill`) idempotent per orderId:
  a call for an order that already has a Bill now returns it unchanged with
  200 (same `BillView`/`GuestBillView` shape, same id, no second row -
  never merged), instead of a bare `409 bill_already_exists` with no bill
  id to recover from. Fixes the web settle screen breaking in a fresh tab
  (its only prior way to find a bill was a `sessionStorage`-cached id, lost
  on a fresh tab). `bill-core.ts`'s `createBillRecord` became
  `createOrGetBillRecord`, returning `{ bill, created }`; the concurrent-
  create race is still caught by the schema's unique `orderId` (AD-11/
  AD-14: never a second Bill row), just turned into the same idempotent
  return instead of a raw constraint error. No new route added - the
  existing POST covers the fresh-tab case once it's idempotent. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md#cap-7---bill-and-settle).
  Issue AusPosRest/restiq-backend#98.
- **2026-09-02** - POS projections: `floorName` on `TableMapEntry` and
  `tableLabel` on `OrderView` (additive, non-breaking - no existing field
  renamed or removed). Fixes the POS web showing raw UUIDs instead of
  human-readable floor/table names. `floorName` is the owning `Floor.name`,
  added to `getTableMap()`'s table query; `tableLabel` is the `DiningTable
  .label` for a dine-in order (`null` for a counter order), resolved once
  inside `buildOrderView()` so every order read/mutation endpoint carries it.
  See [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md#name-projections-issue-94-additive).
  Issue AusPosRest/restiq-backend#94.
- **2026-08-24** - Tenant Admin story 1: owner invite acceptance (CAP-1) and
  go-live checklist API (CAP-2). `POST /admin/v1/auth/accept-invite`,
  `GET /admin/v1/checklist`, `PATCH /admin/v1/checklist/:step`,
  `POST /admin/v1/checklist/go-live`. New `/admin` auth realm (AD-10,
  `aud:"admin"`), `owner_users` and `checklist_progress` tables. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#26.
- **2026-08-24** - Tenant Admin story 2: AI-assisted menu import (CAP-3).
  `POST /admin/v1/menu-import/upload` (real CSV/XLSX parsing, stubbed
  image/PDF), `PATCH /admin/v1/menu-import/:importId` (review/edit),
  `POST /admin/v1/menu-import/:importId/commit` (atomic catalogue write +
  checklist flip). New `item_prices` table (AD-11, insert-only price
  history - binds every writer, including the story-1 sample-menu seed,
  which was updated to match) and `menu_import_drafts` table; `menu_items`
  gained `short_name` (PRD FR-10) and lost its price columns. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#28.
- **2026-08-24** - Tenant Admin story 3: menu management with versioned
  pricing (CAP-4). Full CRUD under `/admin/v1/menu` for categories, items
  (with variants, modifier groups, allergen tags nested), modifier groups,
  allergens, and combos; `item_prices` (story 2) extended with
  `variantId`/`outletId`/`channel`/`effectiveAt` dimensions and a
  well-tested current-price resolution query (`menu/pricing.ts`); the 86
  availability toggle and a per-outlet availability override; new tables
  `item_variants`, `modifier_groups`, `modifiers`, `item_modifier_groups`,
  `allergens`, `item_allergens`, `combos`, `combo_components`,
  `item_outlet_overrides`. Price edits are audited (`menu.item.price_changed`,
  reason required) per the SPEC's security-relevant list; routine content
  CRUD is not. See [wiki/features/tenant-admin.md](../features/tenant-admin.md).
  Issue AusPosRest/restiq-backend#30.
- **2026-08-24** - Tenant Admin story 4: branding & capability toggles, outlet
  listing (CAP-10). `GET /admin/v1/outlets` (the outlet-switcher endpoint
  story 3's web half needs - `{ id, name, address, type, timezone }`, no
  schema change, reads the existing `outlets` table), `GET`/`PUT
  /admin/v1/branding` (reads/merges into the existing
  `tenants.branding_tokens` JSON column), `GET /admin/v1/outlets/:id/capabilities`
  / `PATCH /admin/v1/outlets/:id/capabilities/:key` (new `outlet_capabilities`
  table, distinct from Platform Console's tenant-wide `tenant_capabilities`).
  All three are routine content edits per the SPEC - no audit reason
  required. See [wiki/features/tenant-admin.md](../features/tenant-admin.md).
  Issue AusPosRest/restiq-backend#32.
- **2026-08-24** - Tenant Admin story 5: floor plan & stations (CAP-5).
  Full CRUD under `/admin/v1/outlets/:outletId/floor-plan` for floors,
  tables (with 409 `table_overlap` on overlapping bounds - reject, not
  auto-adjust, this story's call on the SPEC's open question), printers,
  and stations (400 `printer_required` unless a printer is set or
  `noPrinterAcknowledged: true` is sent). New tables `floors`,
  `dining_tables`, `printers`, `stations` (stations carry
  `primaryPrinterId`/`fallbackPrinterId` directly, no join table). The
  first table created for an outlet flips the `floor_plan` checklist step.
  See [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#34.
- **2026-08-24** - Tenant Admin story 6: devices & printers (CAP-6).
  `GET /admin/v1/outlets/:outletId/devices`,
  `POST /admin/v1/outlets/:outletId/devices/enrolment-codes` - a thin
  tenant-scoped wrapper (`src/admin/devices/`) around Platform Console's
  `DevicesService` (AD-12: one enrolment implementation, two callers, now
  exported from `src/ops` for this reuse); no new device/enrolment-code
  logic. `GET`/`PATCH /admin/v1/outlets/:outletId/floor-plan/printers(/:id)`
  added to story 5's floor-plan module for printer render-mode (fallback was
  already covered by `Station.fallbackPrinterId`). The go-live checklist's
  `devices` step now flips inside the shared `enroll()` method itself, on
  the tenant's first device. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md) and
  [wiki/features/platform-console.md](../features/platform-console.md).
  Issue AusPosRest/restiq-backend#36.
- **2026-08-24** - Tenant Admin story 7: staff & roles (CAP-7). New
  `src/admin/staff/` module: `GET /admin/v1/roles` (the six seeded system
  roles), `GET`/`POST /admin/v1/staff`, `PATCH /admin/v1/staff/:id`,
  `POST /admin/v1/staff/:id/pin` (issues a random 4-digit PIN, argon2-hashed,
  returned once), `POST /admin/v1/staff/:id/revoke-pin` (`{ reason }`
  required, 400 without one, audited per AD-6, 409 if there's no active PIN
  to revoke). New `staff_users` table, FK'd to the existing `roles` table -
  `roleId` is checked against the tenant's own seeded `isSystem` roles
  before every create/update (400 otherwise), so no free-text role is ever
  assignable. Staff creation/editing is a routine content edit, not audited;
  only PIN revoke carries a reason and an `audit_events` row. The go-live
  checklist's `staff` step flips on the tenant's first staff member. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#38.
- **2026-08-24** - Tenant Admin story 8: owner dashboard (CAP-8). New
  `src/admin/dashboard/` module: `GET /admin/v1/dashboard` -> per-outlet
  `deviceCount` plus `sales`/`margin`/`labourCost`/`waste`, a tenant rollup
  (`outletCount`, `staffCount`, `menuItemCount`, `deviceCount`, `status`,
  `goLiveAt`), and a real `asOf` timestamp. **Deliberately ships no live
  sales/margin/labour/waste data** - grepping the schema confirmed RESTIQ's
  POS Core Loop (the Order/Bill/Payment surface) hasn't been built yet, so
  there is no transactional source to aggregate from. Every financial
  metric is an honest `{ amountMinor: 0, currency, hasData: false, message
  }` rather than a fabricated number or an omitted field. `staffCount`/
  `menuItemCount` are tenant-rollup-only, not per-outlet - `staff_users`
  has no outlet linkage and `menu_items` is one shared tenant catalog, so a
  per-outlet split would be fabricated; only `deviceCount` genuinely has
  outlet granularity. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#40.
- **2026-08-24** - Tenant Admin story 9: reports catalogue (CAP-9). New
  `src/admin/reports/` module: `GET /admin/v1/reports` (the report
  catalogue), `GET /admin/v1/reports/menu-catalogue/export?format=csv`,
  `GET /admin/v1/reports/staff-roster/export?format=csv`, and
  `GET /admin/v1/reports/export-destinations`. **Explicitly honest, not an
  oversight:** Sales, Financial (GST/BAS), Menu Engineering, Operations,
  Inventory, and Labour-cost reports all depend on transactional
  Order/Bill/Payment/Document data that doesn't exist yet (POS Core Loop
  unbuilt) - each is listed with `hasData: false`, "Available once POS Core
  Loop is live", and `exportFormats: []`, never fabricated content or a
  shadow transactional model. Two report types ARE real and export a real
  CSV: **Menu Catalogue** (CAP-4's live menu/prices) and **Staff Roster**
  (CAP-7's live staff/roles). The accounting export-destination picker
  (Tally/Xero/MYOB/Zoho/QuickBooks) is a static list, every destination
  honestly `"not_connected"` - no OAuth/API integration to any of them
  exists in this codebase. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#42.
- **2026-08-25** - POS Cashier & Waiter story 1: PIN login and shift clock
  (CAP-1). New fourth disjoint auth realm `pos` (AD-13, `aud:"pos"`, own
  secret `POS_JWT_SECRET`, principal `{ id: staffId, tenantId, outletId }`),
  `PosAuthGuard` registered globally alongside the ops/admin guards.
  `POST /pos/v1/auth/login` verifies a 4-digit PIN against active
  `StaffUser` rows for the tenant (reusing `pinStatus()`/argon2 verbatim);
  single-outlet tenants finalise immediately, multi-outlet tenants get a
  short-lived `pos-pending`-audience token plus an outlet list, finalised by
  `POST /pos/v1/auth/select-outlet`. 5 wrong attempts for the exact
  `(tenantId, pin)` pair locks it for 30s (`429 locked_out`, in-memory,
  documented single-instance tradeoff). New `ClockEvent` model
  (RLS-protected); a successful login records a clock-in unless one is
  already open for today in the outlet's own timezone;
  `POST /pos/v1/clock/out` ends it (`409 not_clocked_in` otherwise). See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#44.
- **2026-08-25** - POS Cashier & Waiter story 3: table map and order
  ownership/transfer (CAP-2). New `src/pos/` module (first `/pos` HTTP
  surface): `GET /pos/v1/outlets/:outletId/table-map` (reuses tenant-admin/
  CAP-5's `Floor`/`DiningTable` models, no second table model),
  `POST /pos/v1/outlets/:outletId/tables/:tableId/order` (open/claim, never
  a takeover), `GET /pos/v1/orders/:orderId` (view, any staff),
  `PATCH /pos/v1/orders/:orderId/status` (owner-only, `open -> sent ->
  closed`), `POST /pos/v1/orders/:orderId/transfer` (explicit handoff,
  callable by anyone, audited). New greenfield `orders` table (base fields
  only - no `OrderLine` yet) with a partial unique index enforcing at most
  one live order per table. Stubbed the `/pos` auth realm
  (`src/platform/pos-jwt.ts`, `pos-auth.guard.ts`, `aud:"pos"`) ahead of
  pos/CAP-1's real PIN login (issue #44, not yet merged) - flagged for
  reconciliation once that story lands. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#46.
- **2026-08-25** - POS Cashier & Waiter story 9: manager authorisation gate
  (CAP-8, AD-15). New `src/platform/manager-auth.service.ts`
  (`ManagerAuthService`, barrel-exported from `src/platform`) - one shared
  service for all six gated actions (void-after-fire, comp,
  discount-above-threshold, price override, refund, no-sale drawer-open),
  no per-action reimplementation. `authorize()` verifies a manager PIN
  (argon2, same convention as `staff_users.pin_hash`) against every
  manager-capable `StaffUser` in the tenant and returns the approver's
  identity; `recordApproval()` is a helper the caller invokes inside its own
  mutation transaction to write the `audit_events` row (AD-6). New
  `Role.isManager` column (seeded `true` for 'Owner'/'Manager' only - a flag,
  not a hardcoded role-name check) and new `audit_events.approverId`/
  `approverName` columns. No `/pos` HTTP surface yet - this is pure shared
  infrastructure with no caller in this codebase, tested directly
  (`test/manager-auth.e2e-spec.ts`, 6 tests). See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md)
  for the full "how to call this" contract the next four stories need.
  Issue AusPosRest/restiq-backend#47.
- **2026-08-25** - POS Cashier & Waiter story 2: shift open, cash
  management, and blind-count close (CAP-10). New `src/pos/` module and
  `/pos` auth realm (AD-13, `aud:"pos"` - stubbed pending issue #44's real
  PIN-login, which hadn't landed when this story started): `POST
  /pos/v1/shifts` (409 on a second open shift for the same outlet, backed by
  a partial unique index), `GET /pos/v1/shifts/current`, `GET
  /pos/v1/shifts/:id`, `POST /pos/v1/shifts/:id/cash-movements` (paid-out /
  bank-drop), `POST /pos/v1/shifts/:id/close`. The close endpoint is the one
  atomic call that computes and stores `expectedMinor`/`overShortMinor`
  together with the counted amount - **no endpoint or response field ever
  exposes an expected figure before that call**, proven directly in
  `test/shift-cash-management.e2e-spec.ts`. New `shifts`/`cash_movements`
  tables (AD-14, insert-only past finalisation). Expected-amount is
  `float - paid_outs - bank_drops` only for this story - `Order`/`Bill`/
  `Tender` don't exist yet; a TODO in `ShiftsService.closeShift()` marks
  where the Bill & Settle story folds in real cash-tender totals. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#45.
- **2026-08-25** - POS Cashier & Waiter story 6: open and held orders,
  outlet-wide (CAP-5). New `GET /pos/v1/outlets/:outletId/orders` on
  story 3/CAP-2's existing `OrdersService`/`PosOrdersController` - no new
  module. Returns every non-`closed` `Order` in the outlet, table-tied or
  counter (`tableId: null`) alike, unlike CAP-2's `GET .../table-map` which
  only shows table-tied orders. Take-over reuses CAP-2's real `POST
  /pos/v1/orders/:orderId/transfer` unchanged - no second ownership
  mechanism was added. pos/CAP-3 (order taking, issue #52) had not merged
  as of this story's build, so `OrderLine` doesn't exist yet; SPEC.md
  doesn't require an item-count/running-total summary for this screen, so
  it ships as plain `OrderView[]` with a `TODO(pos/CAP-3, issue #52)`
  comment on `listOpenOrders()` marking where to fold in a summary once
  `OrderLine` lands. `test/pos-open-held-orders.e2e-spec.ts`, 6 tests. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#53.
- **2026-08-25** - POS Cashier & Waiter story 11: device and staff
  attendance status (CAP-11). Pure read story, no new mutation model:
  `GET /pos/v1/outlets/:outletId/attendance` (new
  `src/pos/clock/attendance.controller.ts`/`attendance.service.ts`)
  derives "clocked in" from story 1's real `ClockEvent` rows - the latest
  event per staff member at the outlet being a `clock_in` with no later
  `clock_out`, scoped to today in the outlet's own timezone by reusing
  `clock.util.ts#localDateKey` verbatim rather than reimplementing
  local-day logic. Response also carries a static, honestly-labeled mocked
  printer status (`printerStatus: { status: 'connected', mocked: true }`)
  since this prototype has no real hardware - same honesty discipline as
  the owner dashboard's `hasData`/`message` convention. 9 new e2e tests
  (`test/pos-attendance.e2e-spec.ts`) cover clocked-in/out state,
  same-day-clock-in dedup, cross-outlet isolation, and the mocked field.
  See [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#54.
- **2026-08-25** - POS Cashier & Waiter story 4: order taking with
  modifiers, variants, combos (CAP-3). Extends story 3's `Order` with new
  `OrderLine`/`OrderLineModifier` tables, built against the real, already-
  shipped menu catalogue (tenant-admin/CAP-4's `MenuItem`/`ItemVariant`/
  `ModifierGroup`/`Modifier`). `POST /pos/v1/orders/:orderId/lines`
  (validates every modifier group attached to the item against min/max -
  including a required group with nothing selected, not just an
  over-selected optional one - and snapshots the item's current price plus
  each selected modifier's price at add-time), `PATCH
  /pos/v1/orders/:orderId/lines/:lineId` (quantity and/or modifier
  re-selection, owner-only, only while `open`), `DELETE
  /pos/v1/orders/:orderId/lines/:lineId` (owner-only, only while `open`).
  Adding a line is allowed even after the order is `sent` (AD-14: mutable
  pre-finalisation); editing/removing is not, once sent. `loadOrder`/
  `assertOwner` were lifted out of `OrdersService` into shared top-level
  functions so ownership enforcement is reused, not reimplemented.
  `admin/menu/pricing.ts#resolveCurrentPrice` is reused verbatim (now
  exported through the `admin` barrel) rather than re-picking prices.
  Combos are not built as an order-line type - out of this story's actual
  endpoint contract and screens. 20 new e2e tests
  (`test/pos-order-lines.e2e-spec.ts`), including a direct proof that a
  price change after a line is added never retroactively changes that
  line. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#52.
- **2026-08-25** - POS Cashier & Waiter story 5: group ordering, seats and
  covers (CAP-4). Extends story 4's real `OrderLine` in place - one nullable
  `seatNumber Int?` column (migration `20260825300000_pos_order_line_seat_number`)
  plus an optional `seatNumber` field on both
  `POST /pos/v1/orders/:orderId/lines` and
  `PATCH /pos/v1/orders/:orderId/lines/:lineId` (additive to story 4's DTOs,
  no new endpoint). The gate is entirely application-level, at send time:
  `PATCH /pos/v1/orders/:orderId/status { status: 'sent' }` now rejects `400
  unseated_lines` if any line on the order has no seat assigned, checked in
  `orders.service.ts#assertAllLinesSeated` inside the same transaction as the
  status update, so a failed check never flips the order to `sent`. Orders
  that don't use group ordering are unaffected - the add/edit/remove line
  paths never require a seat number, only the send transition does. 6 new
  e2e tests added to `test/pos-order-lines.e2e-spec.ts` (now 26 total); two
  pre-existing tests there were updated to seat their line before sending,
  since they test story 4's send-freezes-lines rule, not this gate. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#58.
- **2026-08-25** - POS Cashier & Waiter story 8: bill and settle (CAP-7).
  Greenfield `Bill`/`Tender`/`BillNumberCounter` models (AD-14). New
  `src/pos/bills/`: `POST /pos/v1/orders/:orderId/bill` (owner-only,
  snapshots the order's lines into subtotal/tax on an `open` Bill; order
  must be `open` or `sent`), `POST /pos/v1/bills/:id/finalize`
  (validates the tender sum against the bill total, routes a discount above
  a 20%-of-subtotal threshold through the real `platform/manager-auth`
  service per AD-15, reserves a gapless per-outlet bill number via a
  transactional counter row - not a `SEQUENCE`, whose `nextval()` would not
  roll back on a failed attempt - and writes Bill/Tenders/the manager-auth
  audit row/the order's `closed` status in one transaction), `GET
  /pos/v1/bills/:id`. Split types (seat/item/N-way/amount/percent) are
  implemented as "finalise against an arbitrary list of tenders" - N-way and
  amount/percent splits are structurally just multiple `Tender` rows;
  per-seat/per-item splits are left to the web client to compute (story 5's
  `OrderLine.seatNumber` exists by the time this story rebased onto it, but
  this endpoint deliberately doesn't validate a split's tender amounts
  against seat assignment - SPEC treats that grouping as a web-side concern,
  and validating it here would mean re-deriving a per-seat subtotal this
  module has no other use for). No per-item/tenant tax-rate field exists
  anywhere in the schema, so a flat, clearly-commented 5% placeholder is
  applied pending a real tax-configuration story. Also completes a TODO
  CAP-10 left behind: `ShiftsService.closeShift()`'s expected-amount formula
  now folds in real cash-tender bill totals, not just float minus
  paid-outs/bank-drops. 12 new e2e tests (`test/pos-bills.e2e-spec.ts`) plus
  2 more added to `test/shift-cash-management.e2e-spec.ts` for the
  expected-amount formula. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#59.
- **2026-08-25** - POS Cashier & Waiter story 10: refunds and adjustments
  (CAP-9). Greenfield `CreditNote`/`CreditNoteLine` models (AD-14 - the
  third insert-only money-path table pair after `Bill`/`Tender`), extending
  `src/pos/bills/` (no new module): `POST /pos/v1/bills/:id/refund`
  `{ managerPin, reason, lines?: [{ orderLineId, quantity }] }` - `lines`
  omitted refunds every order line's full remaining quantity. `409
  bill_not_finalized` against a still-open bill. Unconditionally gated by
  the real `platform/manager-auth` service's `'refund'` action (same
  `authorize()`/`recordApproval()` call shape story 8's discount gate
  already uses), never mutates the original `Bill` (no `UPDATE` against
  `bills`/`tenders` anywhere in `refund()`). Itemizes against `OrderLine`,
  not a `Bill` line - `Bill` stores only whole-bill aggregates, no lines of
  its own, so `CreditNoteLine` snapshots each refunded `OrderLine`'s real
  `unitPriceMinor`+modifiers and `quantity`, with an over-refund guard
  summing prior credit notes per line. Tax is reversed at the exact same
  `TAX_RATE_PLACEHOLDER_PERCENT` story 8 computed the original bill's tax
  with (now exported from `bills.service.ts`, not re-derived). 7 new e2e
  tests (`test/pos-refunds.e2e-spec.ts`): full refund, partial refund with
  proportional tax, over-refund rejection, missing/wrong manager PIN,
  missing reason, refund-against-open-bill rejection, cross-tenant
  isolation. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#63.
- **2026-08-25** - POS Cashier & Waiter story 7: QSR counter and token mode
  (CAP-6). A composition story, not a parallel implementation: the only
  genuine gap was that no endpoint existed to create a `tableId: null`
  (counter) order, since story 3's `openOrClaimTable` always requires a
  table. New `POST /pos/v1/outlets/:outletId/counter-orders` (extends the
  existing `src/pos/orders/` module) creates that order and reserves the
  next gapless-per-outlet token number in one transaction, via a new
  `TokenNumberCounter` model following the exact reserve-then-commit
  convention story 8's `BillNumberCounter` established (a separate table
  rather than a second column, since token numbers and bill numbers are
  reserved at different moments by different services). New nullable
  `orders.token_number` column, returned on every `OrderView`. The rest of
  the flow - add lines, create a bill, finalise it - reuses story 4's and
  story 8's real endpoints completely unchanged; `bills.service.ts`'s
  `createBill` already accepted an `open` (not just `sent`) order in
  anticipation of exactly this story, so a counter order never needs a
  kitchen-fire hop. 6 new e2e tests
  (`test/pos-counter-orders.e2e-spec.ts`), including gapless-numbering and
  survives-a-failed-attempt cases mirroring story 8's bill-numbering test,
  plus a full create -> add-lines -> bill -> finalize sequence against the
  real endpoints. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md).
  Issue AusPosRest/restiq-backend#62.
- **2026-08-29** - Customer QR Self-Order story 1: guest realm, table
  session, and QR entry gate (CAP-1). The fifth disjoint auth realm
  (AD-17, `aud:"guest"`, `GUEST_JWT_SECRET`) - the first whose principal is
  not staff, minted only from a `TableSession` join. Greenfield
  `TableSession`/`Guest` models (one open session per table via a partial
  unique index, same convention as `shifts_one_open_per_outlet`); the
  4-digit `sessionPin` is deliberately plain-stored and rate-limited, not
  argon2-hashed (SPEC/AD-17: it gates a shared cart, not money or an
  account). New public `POST /guest/v1/sessions` (start),
  `POST /guest/v1/sessions/join` (PIN join, rate-limited 5/30s), and
  `GET /guest/v1/outlets/:outletId/availability`, plus authenticated
  `GET /guest/v1/session` and staff-side
  `POST /pos/v1/tables/:tableId/close-session`. The `qr_ordering`
  `OutletCapability` gate is enforced server-side on every entry point, not
  just the availability check. A new `guest_entry_read` RLS policy on
  `outlets`/`dining_tables` lets a pre-auth guest request resolve its
  tenant from a scanned outlet+table pair, mirroring
  `owner_invites`' `invite_accept_read`. 22 new e2e tests
  (`test/guest-session.e2e-spec.ts`, `test/guest-realm.e2e-spec.ts`, plus
  RLS coverage added to `test/rls.e2e-spec.ts`) and 5 new unit tests
  (`src/guest/sessions/join-lockout.spec.ts`). See
  [wiki/features/qr-self-order.md](../features/qr-self-order.md). Issue
  AusPosRest/restiq-backend#68.
- **2026-08-29** - Kitchen Display story 1: ticket domain, item-station
  routing, and fire-on-send (CAP-1, the KDS surface's keystone story - every
  other KDS screen story and two QR self-order stories consume this API).
  Nullable `menu_items.station_id` (additive, `PATCH
  /admin/v1/menu/items/:itemId/station`, one schema owner). Greenfield
  `Ticket`/`TicketLine`/`TicketEvent` tables (insert-only past bump, RLS per
  AD-5). The `open -> sent` transition
  (`pos/orders/orders.service.ts#updateStatus`) now fires real tickets in
  the same transaction, grouped per resolved station (unrouted items fall
  back to the outlet's oldest station, or a synthetic "unrouted" grouping
  if the outlet has none); adding a line to an already-"sent" order
  (`pos/order-lines/order-lines.service.ts#addLine`) appends an ADD-ON
  batch to the target station's existing queued ticket, or opens a new one
  only if the prior ticket there was already bumped. New `src/kitchen`
  module (`KitchenTicketsService`, exported for pos/orders and
  pos/order-lines to call into) serving `bump`/`recall`/`refire` actions
  (no actor attribution, shared station screen) and the station-queue/expo/
  bumped/all-day-summary/stations-picker reads, all under `/kitchen/v1`,
  riding the existing `pos` realm unchanged (`PosAuthGuard`'s route match
  extended to `^/(pos|kitchen)(/|$)`). 13 new e2e tests
  (`test/kitchen.e2e-spec.ts`): two-station fire, unrouted-item fallback
  (both with and without an outlet default station), add-on batching on
  re-fire, new-ticket-after-bump edge, bump/recall/conflict cases, expo
  consolidation with partial-bump waiting-on, all-day summary decrementing
  on bump, and cross-tenant isolation. Every existing e2e spec's `wipe()`
  helper updated to clear the three new tables. See
  [wiki/features/kitchen-display.md](../features/kitchen-display.md). Issue
  AusPosRest/restiq-backend#67.
- **2026-08-29** - Customer QR Self-Order story 2: guest menu browse and
  item detail (CAP-2). A read-only projection of the real catalogue
  (`admin/menu`'s `MenuCategory`/`MenuItem`/`ItemVariant`/`ModifierGroup`/
  `Modifier`/`Allergen`/`ItemOutletOverride`) scoped to the authenticated
  guest's own outlet - never a copy. New `GET /guest/v1/menu` (categories
  with items, each carrying its current `qr`-channel price resolved through
  `admin/menu/pricing`'s `resolveCurrentPrice`, reused verbatim through the
  admin barrel; variants and modifier groups with min/max; allergen tags;
  an `available` flag combining the item's tenant-wide 86 toggle with any
  per-outlet `ItemOutletOverride`, override winning when present) and
  `GET /guest/v1/menu/items/:itemId` for the Q4 item-detail screen. Both
  routes require a guest token - no capability check needed beyond the
  existing guard, since the outlet is read from the principal, not a
  client-supplied param. **Schema gap found and reported, not
  fabricated:** the SPEC and stories.yaml both want photos, veg/non-veg
  markers, and bilingual (Hindi) names on menu items; `MenuItem` has none
  of those columns today, so this projection omits them rather than
  inventing data - flagged in
  [wiki/features/qr-self-order.md](../features/qr-self-order.md) for a
  future menu-schema story. 9 new e2e tests
  (`test/guest-menu.e2e-spec.ts`): outlet scoping, price resolution
  matching the real resolver (including an outlet-specific override
  beating the unscoped price), a tenant-wide 86'd item included but marked
  unavailable, a per-outlet override marking an item unavailable at one
  outlet only, cross-tenant isolation, item-detail read, and guest-token
  enforcement (401 without one, 401 for a pos-realm token - the existing
  `guest-realm.e2e-spec.ts` already proves this generally for every
  `/guest` route). Issue AusPosRest/restiq-backend#71.
- **2026-08-29** - qr-self-order story 3: shared group cart (CAP-3). New
  `src/guest/cart/` (`CartService`/`CartController`) under `/guest/v1/cart`
  - `GET` (combined table cart grouped by guest with per-guest and combined
  totals, resolved prices), `POST /lines` (add), `PATCH /lines/:id`
  (quantity/modifiers, owning guest only), `DELETE /lines/:id` (owning
  guest only). Greenfield `CartLine`/`CartLineModifier` tables (session
  state, not an `Order` - see the feature doc) with RLS (AD-5). Item
  availability (tenant-wide 86 + per-outlet override) and modifier min/max
  validation mirror `pos/orders/order-lines.service.ts`'s real rules
  exactly. 16 new e2e tests (`test/guest-cart.e2e-spec.ts`): cross-guest
  attribution and visibility, per-guest/combined totals, ownership
  enforcement (403 on editing/removing another guest's line), min/max and
  86'd-item rejection, closed-session 410s, and cross-tenant/cross-realm
  isolation. `test/rls.e2e-spec.ts` gained a `cart_lines`/
  `cart_line_modifiers` probe. Every existing e2e spec's `wipe()` helper
  updated to clear the two new tables. See
  [wiki/features/qr-self-order.md](../features/qr-self-order.md). Issue
  AusPosRest/restiq-backend#72.
- **2026-08-29** - qr-self-order story 4: order placement into the real
  pipeline (CAP-4). New `POST /guest/v1/orders` (`src/guest/orders/`)
  atomically converts the caller's session cart into a real `Order`/
  `OrderLine` set - source `'qr'`, `sessionId` set, no staff owner (see
  below) - and fires it through the exact same open->sent kitchen
  transition (`KitchenTicketsService.fireOnSend`, AD-16) a staff order uses,
  in the same transaction, so real `Ticket`/`TicketLine` rows exist,
  correctly station-routed. The cart is deleted on success. Purely additive
  schema (no new tables): `Order` gains `source` (`OrderSource` enum,
  default `pos`) and nullable `sessionId`; `Order.ownerId` and
  `OrderLine.addedByStaffId` both became **nullable** (a guest order/line
  has no staff owner/adder - a documented decision against faking one, see
  the feature doc); `OrderLine` gains nullable `guestId`/`guestName`,
  carried straight from `CartLine`. `pos/orders`'s `assertOwner` now treats
  a null `ownerId` as unclaimed (any staff may act, or take it over via the
  existing `transfer()` action); `OrderView`/`OrderLineView` and kitchen's
  `TicketLineView` extended additively with the new fields so POS and KDS
  render guest orders/tickets with their labels, zero other special-casing
  (AD-18). Each distinct guest in the session is auto-assigned a seat
  number by join order so the existing all-lines-seated fire gate is
  satisfied by construction - documented in `guest/orders/orders.service.ts`
  rather than re-deriving or bypassing that gate. 7 new e2e tests
  (`test/guest-order-placement.e2e-spec.ts`): guest-attributed lines with
  correct station-routed tickets, the order appearing in the POS
  open-orders list, cart consumption, empty-cart rejection, closed-session
  410, and cross-tenant isolation. See
  [wiki/features/qr-self-order.md](../features/qr-self-order.md). Issue
  AusPosRest/restiq-backend#77.
- **2026-08-29** - qr-self-order story 5: guest checkout and split payment,
  simulated (CAP-5), the last money-path story of the build. New
  `src/guest/bills/` (`GuestBillsService`/`GuestBillsController`):
  `POST /guest/v1/orders/:orderId/bill` (creates the REAL Bill and splits it
  into one `BillShare` per distinct guest, proportional to their own
  `OrderLine` attribution, summing exactly to the total), `GET .../bill`
  (bill + live share breakdown), `POST /guest/v1/bills/:id/shares/:guestId/pay`
  `{ simulatedOutcome: 'success' | 'failure', payerPhone? }` (the
  demo-marked simulated payment step - a failure writes nothing at all, so
  UJ-5's invariant holds structurally: every other guest's paid share is
  untouched and only the failed one stays outstanding), and
  `POST /guest/v1/bills/:id/pay-all` (one-payment mode, one Tender for the
  total). The bill finalises itself - same gapless reserve-then-commit
  numbering pos/bills' staff finalize uses - exactly when the last
  outstanding share is paid, and the table session settles
  (`status: 'settled'`) in the same transaction. Bill creation/finalisation
  is ONE implementation, not two: extracted into framework-free
  `src/pos/bills/bill-core.ts` and exposed through a second, narrowly-scoped
  barrel (`src/pos/bills/index.ts`, exporting only that core - never
  `BillsService`); both the staff path (`pos/bills/bills.service.ts`,
  refactored to call the same functions) and the guest path call into it, as
  plain functions rather than a NestJS-injected provider, specifically to
  avoid the `pos`<->`guest` module DI cycle CAP-4's placement story already
  reasoned through. `eslint.config.mjs` gained one boundary exception
  (`!**/pos/bills`) for this scoped barrel. Schema: `Bill.createdByStaffId`
  became nullable (a guest bill has no staff creator, same posture as
  `Order.ownerId`'s story-4 change), and a new greenfield `BillShare` table
  (migration `20260829080000_guest_checkout_split_payment`) tracks the
  per-guest breakdown - deliberately no `'failed'` status, since a failed
  simulated payment has zero effect on any row. 9 new e2e tests
  (`test/guest-checkout.e2e-spec.ts`): the UJ-5 five-guest scenario end to
  end (four successes, one simulated failure leaving exactly that share
  outstanding with the other four Tenders intact, a rejected double-pay, a
  successful retry that finalises the bill/closes the order/settles the
  session with a gapless bill number), one-payment mode (success, simulated
  failure, and refusing to run over a bill with a share already paid
  individually), a staff close 410ing bill creation, missing-token 401s, and
  cross-tenant isolation. Every existing e2e spec's `wipe()` helper updated
  for the new `bill_shares` table. See
  [wiki/features/qr-self-order.md](../features/qr-self-order.md). Issue
  AusPosRest/restiq-backend#80.
- **2026-08-29** - qr-self-order story 6: order status tracking (CAP-6). New
  `GET /guest/v1/orders/:orderId/status` and `GET /guest/v1/session/orders`
  (`src/guest/orders/`), pure reads - no schema change. Server-derives a
  `placed`/`accepted`/`preparing`/`ready` stepper off the real `Order`/
  `Ticket` rows: `placed` at `Order.createdAt`; `accepted` and `preparing`
  both reach at the earliest fired `Ticket.firedAt` (the real ticket model
  has no separate "started cooking" state, so this collapse is documented
  rather than papered over with an invented time-in-queue heuristic);
  `ready` only once every one of the order's tickets is bumped, at the
  latest `bumpedAt`. The top-level `step` reports the furthest reached stage
  (`'preparing'` once tickets exist but aren't all bumped, `'ready'` once
  they are) - never a state the ticket data doesn't support, per CAP-6's
  success criterion. Both endpoints require the caller's session to be
  active (410 `session_closed`) and the order to belong to that same
  session, not merely the same tenant (404 `not_found` otherwise, whether
  the order doesn't exist, belongs to another tenant, or another session -
  one response for all three). 7 new e2e tests
  (`test/guest-order-status.e2e-spec.ts`): the full lifecycle walk (placed ->
  preparing on fire -> still preparing with one of two tickets bumped ->
  ready once both are, with a real `reachedAt`), the session-orders list
  across two orders on the same table (closing the first to satisfy
  `orders_one_active_per_table` before placing the second), another
  session's order id 404s, a nonexistent order id 404s, a closed session
  410s both endpoints, no token 401s, and cross-tenant isolation. See
  [wiki/features/qr-self-order.md](../features/qr-self-order.md) for the
  full step-mapping write-up. Issue AusPosRest/restiq-backend#81.
- **2026-09-02** - Public device-side enrolment endpoint (device realm,
  AD-12/AD-13). New `POST /device/v1/enroll` (`src/device/`, unauthenticated
  by construction - no guard matches the `/device` prefix) lets a device
  redeem its own one-time enrolment code directly, as the product intends;
  the existing `POST /ops/v1/devices/enroll` still requires an operator
  token and is unchanged for the internal console. Both now call
  `DevicesService.enrollWithActor()`, extracted from the ops-only `enroll()`
  (same one-time-use/expiry/code checks, same `Device` row shape) so the
  two callers can't drift - they differ only in the `audit_events` actor: an
  ops operator's `{ id, email }`, or `{ actorId: null, actorEmail:
  'device:<hardwareKeyFingerprint prefix>' }` for a device with no operator
  identity. No schema change. **Known risk:** enrolment codes are short and
  this route has no application-level rate limiting - no throttling
  package/pattern exists elsewhere in the repo to reuse, so none was
  invented here; noted in the PR as an infra-level (reverse proxy/WAF)
  followup rather than shipped ad hoc. 7 new e2e tests
  (`test/device-enroll.e2e-spec.ts`): the public happy path (audited with a
  device actor), `code_invalid`/`code_expired`/`code_already_used`, that any
  `Authorization` header sent is simply ignored on this route, body
  validation, and that the ops-realm enroll endpoint keeps working
  unchanged. See
  [wiki/features/platform-console.md](../features/platform-console.md).
  Issue AusPosRest/restiq-backend#89.
- **2026-09-02** - CAP-5 floor plan: `DELETE
  /admin/v1/outlets/:outletId/floor-plan/floors/:floorId` (204, or 409
  `floor_has_tables` if the floor still has any dining tables - deletion
  never cascades to tables, so an owner must move or delete them first).
  Mirrors `deleteTable`'s RLS/tenant scoping and owner auth exactly; no
  audit event, matching `deleteTable`'s precedent. 4 new e2e tests in
  `test/floor-plan.e2e-spec.ts`: deleting an empty floor, refusing a floor
  with a table (floor and table both survive), a nonexistent floor 404s,
  and cross-tenant isolation. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md). Issue
  AusPosRest/restiq-backend#92.
- **2026-09-02** - Rate-limit the public `POST /device/v1/enroll` endpoint
  (closes the known risk noted in issue #89): new `EnrollRateLimitGuard`
  (`src/device/enroll/enroll-rate-limit.guard.ts`), applied only to that
  route, throttles it to `ENROLL_RATE_LIMIT_ATTEMPTS` (10) attempts per
  `ENROLL_RATE_LIMIT_WINDOW_MS` (5 minutes) per client IP, returning `429
  rate_limited` in the standard `{ error: { code, message } }` shape once
  exceeded. No `@nestjs/throttler`-style package exists in this repo, so
  this is a small hand-rolled `CanActivate` (an in-memory
  `Map<ip, { count, windowStart }>`, lazily evicting an IP's expired window
  on its next lookup) rather than a new dependency - single-process by
  design, with a Redis followup called out in the file header if this API
  ever runs multi-instance. Client IP is read from `X-Forwarded-For`
  (first entry) falling back to `req.ip`. 3 new e2e tests in
  `test/device-enroll.e2e-spec.ts`: 10 bad-code attempts succeed as
  `400 code_invalid` and the 11th is `429 rate_limited`, a different
  client IP is unaffected once one is limited, and a valid code still
  redeems within the limit. See
  [wiki/features/platform-console.md](../features/platform-console.md).
  Issue AusPosRest/restiq-backend#95.
- **2026-09-09** - Payments, first slice: `terminal` DeviceType + payment
  intents for a simulated card terminal (issue #130, epic #129).
  `payment_intents` table with RLS and a one-active partial unique index,
  `tenders.payment_intent_id` / `risk_acknowledged`, `TenderMethod` widened,
  the `tenders_electronic_needs_intent` CHECK, and `src/pos/payments/`
  (create / get / cancel / simulate / outlet poll) with `intent-core.ts`'s
  `confirmIntent` as the only writer of an electronic Tender.
  `commitFinalize` refuses with 409 `payment_pending` while an intent is
  open; `FinalizeBillDto.tenders` may be empty. 12 new e2e tests in
  `test/pos-payment-intents.e2e-spec.ts`; bills / refunds / guest-checkout /
  counter-orders suites green. See
  [wiki/features/pos-cashier-waiter.md](../features/pos-cashier-waiter.md)
  (Payments, first slice).
- **2026-09-12** - Admin devices: owner-scoped revoke (issue #140).
  `POST admin/v1/outlets/:outletId/devices/:deviceId/revoke { reason }` on
  `AdminDevicesService` - status → revoked with `revokedAt`, peripherals
  linked to a revoked POS fall back to the outlet, queued print jobs /
  payment intents for the device go to the outlet-wide queue, audit row
  `device.revoked` with the owner as actor; 404 cross-tenant/outlet, 409 on a
  second revoke, 400 without a reason. 3 new e2e tests in
  `test/admin-devices.e2e-spec.ts`. See
  [wiki/features/tenant-admin.md](../features/tenant-admin.md) CAP-6.
- **2026-10-07 - Starter setup per outlet type (D2) and two 500 fixes.**
  `src/admin/outlets/starter-setup.ts` holds the starting stations, tables and
  switches for `dine_in`, `qsr`, `cloud_kitchen` and `food_court`. It is applied
  to every outlet when a tenant is provisioned and on demand through
  `POST /admin/v1/outlets/:outletId/starter-setup`; running it again adds only
  what is missing and never overrides the owner. New
  `DELETE /admin/v1/outlets/:outletId/floor-plan/stations/:stationId` removes a
  station (its menu items go back to no station). F-1: counter and kiosk token
  numbers now move past tokens already in use (`reserveTokenNumber`). F-2: a guest
  order on a table that already has a live order answers 409
  `table_has_active_order`. Tests: `test/floor-plan.e2e-spec.ts`,
  `test/tenant-onboarding.e2e-spec.ts`, `test/pos-counter-orders.e2e-spec.ts`,
  `test/guest-order-placement.e2e-spec.ts`.
- **2026-10-07 - Agreements are an uploaded PDF (#179).** `POST /ops/v1/agreements`
  is multipart (title, reason, PDF up to 5 MB, checked by its `%PDF-` bytes) and
  the file is stored with its SHA-256; `GET /ops/v1/agreements/:id/file` and
  `GET /admin/v1/agreement/:versionId/file` stream it inline; the text `body` is
  gone from the API. Signing sends the `fileSha256` the owner was shown (409
  `file_changed` otherwise) and the evidence hash covers it; versions published
  as text before this have no file and answer 409 `no_file`. Migration
  `20261007100000_agreement_pdf`. Tests: `test/agreements.e2e-spec.ts`.
- **2026-10-07 - Owner password reset by email, revocable owner sessions (#181).**
  `POST /admin/v1/auth/forgot-password` always answers 202 (never says whether the
  email is registered; 3 per email and 10 per address in 15 minutes) and emails a
  single-use, one-hour link through `MailService` (`MAIL_PROVIDER=mailjet`, or `log`
  in development). `POST /admin/v1/auth/reset-password` sets the password (10+
  characters), uses the link up and moves `owner_users.session_version` on, so every
  older owner token answers 401 `session_revoked`. Tokens issued before this carry no
  version and expire as before. Production start refuses to run without Mailjet
  settings. Migration `20261007200000_owner_password_reset`. Tests:
  `test/owner-password-reset.e2e-spec.ts`, `src/platform/mail.service.spec.ts`.
- **2026-10-07 - Tenant subdomain addressing (D14).** `tenants.slug` (unique, 3-32
  lowercase letters, digits, hyphens; reserved names refused; set at creation, never
  changed). `POST /ops/v1/tenants` takes an optional `slug`, otherwise one is made
  from the company name and numbered on a clash (409 `slug_taken`, 400 `slug_invalid`
  / `slug_reserved`). `GET /ops/v1/tenant-slugs/:slug` reports free, taken, reserved
  or invalid. `GET /public/v1/tenant` (`host` query or Host header, under
  `BASE_DOMAIN`, default idelta.com.au) returns what a sign-in page needs, 404
  `tenant_not_found` otherwise. The web server forwards the visitor's address in
  `X-Restiq-Tenant-Host`, believed only with the proxy secret; the admin, POS and
  guest guards then refuse a token for another tenant (403 `tenant_mismatch`).
  Migration `20261007300000_tenant_slug`. Tests: `test/tenant-address.e2e-spec.ts`,
  `src/platform/tenant-slug.spec.ts`.
- **2026-10-07 - Offline sync API for the Windows hub till (#185, D15).** Device
  ed25519 key at enrolment; `/sync/v1/*` device realm with signed requests
  (`DeviceSyncGuard`); `sync_changes` change feed filled by a trigger on the 19
  cloud-owned tables; bootstrap, pull, push (idempotent per opId through the AD-7
  `applied_ops` ledger, seq-ordered, ops applied through the existing order and bill
  services keeping the hub's ids, time and prices; lapsed permission accepted and
  audited), session status and rejections. `tenants.max_offline_hours` (default 24).
  Migration `20261113180000_offline_sync` (renamed from `20261008100000` when main was merged in). Tests: `test/sync.e2e-spec.ts`. See
  `wiki/features/offline-sync.md`.

## 2026-10-12 — #234 / AP-se-1: Protect paid bill lines

Refuse removals, quantity/modifier price reductions and manager voids with `409 bill_has_payments` after payment starts. The shared transactional guard and payment-intent creation lock the bill row. E2E coverage includes unpaid controls, pending intents, partial/full captures, and allowed additions/increases.

## 2026-10-12 — #234 follow-up: Allow edits after declined payments

Filter the shared line guard to active intents and paid shares while retaining all tenders. Added declined-card reduction/removal regression coverage; pending and captured payment protections remain covered.
- 2026-12-11 - restiq-backend #333: guest phone payment that settles a bill also stops any POS reader payment on it at Stripe; guest card start ignores reader intents.
