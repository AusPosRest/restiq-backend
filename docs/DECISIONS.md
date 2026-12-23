# Architecture decisions

## 2026-12-16 - Staff PINs are also kept encrypted so the owner can view them - #344

**Decision:** issuing a staff PIN stores, beside the argon2 `pin_hash` used for sign-in, an AES-256-GCM copy in `staff_users.pin_encrypted`, which `POST /admin/v1/staff/:id/reveal-pin` opens for the owner or an operator in service mode.

**Why:**
- The product owner decided owners must be able to see a staff member's current PIN; resetting and handing out a new one every time someone forgets it was the only option before.
- Accepted trade-off: anyone who can open the Staff page (the owner, or an operator in service mode) can read every active PIN, and a 4-digit PIN is the only thing the POS asks for.
- Mitigations: every view is audited (`staff.pin_viewed`); the key (`STAFF_PIN_KEY`) lives in the app's secrets, never the database, so a database dump alone does not reveal PINs; the staff id is the GCM AAD, so a copy moved onto another row does not open; `pin_encrypted` is never synced to hub tills; revoking clears it.
- Sign-in is untouched and keeps using only the hash. PINs issued before this change stay unviewable (409 `pin_not_viewable`) until reset; changing the key does the same to every stored copy.

## 2026-12-14 - Rebrand to NiftyPOS (visible text only; identifiers stay) - #342

**Decision:** the product is called NiftyPOS (niftypos.com.au). Only text people can see changes: emails, mail sender default, Stripe product/invoice names, alert and error messages, OpenAPI title, README prose. Identifiers keep the old name: `RESTIQ_*` env vars, `X-Restiq-*` headers, Stripe idempotency-key prefixes (`restiq-...`), the `/health` service name, DB roles, repo, package and Fly app names, file names.

**Why:**
- Renaming an identifier breaks other systems at deploy time (the proxy and web send the headers, Stripe dedupes on the key prefix, Fly and secrets are addressed by name) and nobody sees it.
- A key prefix change mid-flight could let a retried Stripe call run twice.
- Known ceiling: Stripe products already created keep the old `Restiq ... plan` name; new ones read NiftyPOS.

## 2026-12-10 - Test-mode restaurants run on Stripe's sandbox - #331

**Decision:** with a sandbox key on the server (`STRIPE_TEST_SECRET_KEY`), a restaurant in Test mode uses Stripe's sandbox - a second connected account, Terminal Locations and readers - instead of the built-in fake terminal. Anything new takes the tenant's current mode (`stripeModeFor`); anything already made (a payment intent, a reader) keeps its row's `livemode`. Switching to Live deletes nothing.

**Why:**
- Owners need to try real Stripe flows (readers, phone payments, declines, refunds) before paying real money, and Stripe's sandbox and live are separate worlds (keys, accounts, readers, webhook secrets), so one account id per tenant cannot serve both.
- Keeping the row's mode for later calls means a sandbox payment in flight or refunded after going Live still reaches the sandbox.
- Known ceilings: the restaurant onboards with Stripe twice (sandbox, then live); a physical reader registered on the sandbox must be registered again when going Live. Sandbox readers and the sandbox account stay in the database, unused, after the switch.

## 2026-12-10 - A Stripe reader payment ends only when Stripe has stopped it (amends ADR-010) - #327

**Decision:** lazy expiry on read (ADR-010) no longer applies to a payment that reached a Stripe reader. It stays active past `expiresAt` until `syncReaderIntent` has cancelled the PaymentIntent and cleared the reader; a 30 s server sweep does this when no till is looking.

**Why:**
- Our clock running out does not stop the reader: on Stripe's sandbox the reader was still asking for a card 30 s after expiry, and a tap after the bill was paid another way charged the customer twice.
- Stopping at Stripe first makes "expired" mean "can no longer take money"; a capture found while stopping becomes a tender instead.
- Known ceiling: while Stripe is unreachable the intent stays active, so that bill cannot take a new card payment or finalise, and its reader reads busy. Chosen over the risk of a double charge.
- The sweep is an in-process `setInterval` on every instance (Stripe's cancel is idempotent, row writes are CAS); move it to a job runner if one is ever added.

## 2026-12-16 - Tills may call the API directly from the app (CORS allow-list) - #346

**Decision:** CORS allows `WEB_ORIGIN` plus the origins in `APP_ORIGINS`. The Android app bundles the till, kitchen and enrolment screens (restiq-web#608, restiq-android#13) and calls `/pos/v1`, `/kitchen/v1` and `/device/v1` straight from its WebView origin instead of through the web app's proxy routes.

**Why:**
- The website was a single point of failure for tills: with its host down, a healthy API was unreachable. A bundled till needs only the API.
- CORS is not the access control on these routes. They take a bearer token only (no cookie), and `PosAuthGuard` re-checks staff, device, outlet and role on every request, so listing an origin grants a browser nothing a non-browser client did not already have.
- Direct calls carry no proxy secret, so the tenant-address check and the forwarded client IP do not apply to them: the tenant comes from the token, and PIN throttling uses the enrolled device's allowance or `req.ip` (`TRUST_PROXY_HOPS`).
- The app calls `restiq-backend.fly.dev`, so an outage at Cloudflare does not stop tills. `TRUST_PROXY_HOPS=2` is right for that path: Fly adds the caller and then the app's own address to `X-Forwarded-For`, so `req.ip` is the real caller and a header they write themselves is ignored. Known ceiling: a call through Cloudflare without the web app's proxy secret is keyed on Cloudflare's edge address, shared but not forgeable.
- New rule: app versions stay in the field after a release, so `/pos/v1`, `/kitchen/v1` and `/device/v1` changes must stay backward compatible (additive) or be versioned.

## 2026-11-21 - Operators may hold an admin-realm token in service mode (amends AD-10) - #314

**Decision:** an operator can open one restaurant's owner console through an audited, address-bound handoff: ops mints a 60 s code (admin secret, audience `admin-handoff`), the web server redeems it at `<slug>.<base domain>` for a 1 h admin token marked `svc` with the operator as subject.

**Why:**
- Support needs to see and fix what the owner sees without the owner's password; owner sessions are bound to the restaurant's address, so the ops console cannot set that cookie itself.
- The realms stay disjoint in signing: an ops token is still never accepted on `/admin/*`; the service token is an admin token, bound to one tenant and to the operator's own sessionVersion (ops logout ends it).
- Every start is audited with a reason on the tenant and in the control plane (a deliberate exception to AD-8's "never both": it is a tenant action and the operator taking on a session); work in the session is audited as the operator.
- Owner-only actions (signing, paying, ending the owner's sessions) are refused with `@OwnerOnly()`.
- The code is a signed token, not a stored row: replay inside 60 s is accepted as a known ceiling; add a table if that or a session list ever matters.

## 2026-11-14 - The offline hub runs this backend (option A) - #293

Restiq `docs/HUB-BUILD-PLAN.md` §1.

**Decision:** the Windows hub till runs a "hub mode" build of restiq-backend (`src/hub/`) on PGlite, bundled as `dist-hub/hub.cjs`, instead of a hand-written service in restiq-desktop (option B).

**Why:**
- The POS and KDS screens call about 50 routes whose services (orders, lines, bills, bill-core, tax, kitchen tickets, menu, shifts) are ~3,000 lines plus their view shapes; a port would be a second money path (breaks AD-18) and drift forever.
- The PGlite spike (restiq-desktop#3) ran every migration, RLS and Prisma 7 unchanged, so the hub runs the same code the cloud does; a backend PR that breaks the hub fails `pnpm test`.
- Every service already reaches the database through `RegionRegistryService` → `PrismaService` → `getPrisma()`, so one `setPrismaClient()` swaps in PGlite.
- Cost: a cross-repo build artifact for desktop CI, and an allowlist to keep the hub surface to POS and KDS.
