# ShopKit remediation log

This document records the problems observed, the changes made, the resulting behavior, and the verification. It distinguishes completed changes from audit findings that still need approval.

Related documents:

- [Original endpoint audit](endpoint-audit.md)
- [Frontend integration guide](frontend-integration.md)
- [OpenAPI export](openapi.json)
- [Stripe workflow and setup](stripe.md)

## 1. Store-owner authorization — completed

### Observed problem

Most management routers used only `authenticate`. A valid JWT identified a user and tenant, but the routes did not establish that the user owned the store. An audit customer account could update branding, create blocks, edit products and list the store's orders.

The tested cross-tenant filters did reject another store's product/block/order IDs. The missing check was authorization within a tenant: being a customer of a store is not permission to administer it.

### Previous request flow

```text
Valid JWT → req.user.tenant_id → controller → tenant-filtered database operation
```

A customer with a token for the same tenant could reach the controller.

### Implemented solution

`src/api/middleware/authorize.js` now exports `authorizeStoreOwner`. Protected routers run:

```js
router.use(authenticate, authorizeStoreOwner);
```

The middleware checks token identity/role and valid UUIDs, then performs a database join verifying all of the following:

1. The user still exists.
2. The current database role is `store_owner`.
3. The user's current tenant membership matches the token's tenant.
4. The tenant's current `owner_id` is that user.

It protects tenant settings and template application, blocks, products, order management, uploads and Stripe management. Existing tenant filters remain in services. There is no implicit `super_admin` bypass; administrative access needs an explicit separate policy.

### Resulting behavior

| Request | Result |
| --- | --- |
| No/invalid access token | 401 from authentication |
| Customer, non-owner or stale owner claim | 403, `store_owner_required` |
| Valid current owner | Controller runs |
| Ownership verification database failure | 503, `store_authorization_unavailable` |
| Owner of another store requests a resource | Existing service tenant filtering still rejects access |

Role demotion and ownership changes take effect on the next management request, even when an old access JWT has not expired. Public storefront/template browsing, `/auth/me` and the signed Stripe webhook keep their existing access policy.

### Verification

Eight integration test cases passed with a disposable PostgreSQL database. They cover all 34 protected management endpoints for customer and missing-auth rejection, owner reads/writes, current role/membership checks, ownership transfer, cross-store access, public access and safe failure behavior. Twelve checks against the running backend confirmed the audit customer's requests were blocked and no forbidden writes took effect.

```bash
AUTHORIZATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_authorization_test npm run test:authorization
```

This must be a disposable database with that exact name. Without the variable the suite is skipped.

## 2. Refresh-token uniqueness and atomic rotation — completed

### Observed problem

Refresh JWTs contained deterministic claims and second-resolution timestamps. Rotating repeatedly within one second could produce the same token. The old row was deleted and an identical token/hash could be inserted again. The audit demonstrated that a token already used for refresh could still receive HTTP 200.

Rotation also performed lookup, deletion and insertion without a single transaction. Concurrent requests could both validate the same old token, and a failure between deletion and insertion could destroy a usable session.

Database and cookie expiration were hardcoded to seven days while the JWT lifetime came from environment configuration, creating inconsistent expiration rules.

### Implemented solution

**Unique tokens:** `generateRefreshToken` adds a fresh cryptographically random UUID `jti` to every token. Both initial issuance and rotation use minimal refresh claims (`user_id`, `type`, `jti`, JWT timestamps). Access tokens continue to carry current role and tenant information.

**Atomic consumption:** `refreshTokenService` verifies signature/type/expiry and `jti`, opens a Sequelize transaction, and locks the matching stored row with `FOR UPDATE`. It rejects an absent, expired or already revoked row. It reloads the user, issues a fresh pair, marks the old row revoked, inserts the replacement hash, then commits. Errors roll back consumption and replacement together.

**Database uniqueness:** migration `20261116010000-unique-refresh-token-hashes.cjs` removes all rows belonging to duplicate legacy token hashes, then creates the unique index `refresh_tokens_token_hash_unique`. Retaining one duplicate could revive a consumed token, so all ambiguous duplicates are revoked by deletion.

**Consistent expiry:** stored `expires_at` and refresh cookie lifetime now derive from the signed JWT's `exp`. `JWT_REFRESH_TOKEN_EXPIRE` is the lifetime source. No separate hardcoded seven-day expiration is used for token storage or the cookie.

**Logout:** logout marks the presented token revoked instead of deleting its row. Rotated/revoked rows remain available to reject replays. Expired/revoked-row retention cleanup is not yet automated.

**Safe refresh errors:** invalid/replayed/legacy tokens return HTTP 401 with `invalid_refresh_token`. Unexpected database/service failures return HTTP 503 with `refresh_unavailable`, so the frontend can distinguish a temporary failure from an expired login. No failing concurrent request clears the winning request's new cookie.

### Concurrent request flow

```text
Two requests present refresh token A
                 ↓
First request locks row A
Second request waits
                 ↓
First revokes A, inserts unique token B, commits → 200 + new cookie
                 ↓
Second sees revoked A → 401
```

The frontend should serialize refresh requests and share one in-flight refresh promise. It must not treat a losing concurrent request as permission to create another session.

### API compatibility

Login/register responses keep the existing shape:

```json
{
  "success": true,
  "data": {
    "accessToken": "<access JWT>",
    "user": {},
    "tenant": {}
  },
  "error": null
}
```

Refresh intentionally retains its existing response shape:

```json
{
  "success": true,
  "accessToken": "<new access JWT>",
  "error": null
}
```

Refresh tokens are delivered only in an HttpOnly `refreshToken` cookie, not in response JSON. The cookie remains `SameSite=Strict`, has path `/api/v1/auth`, and is `Secure` in production.

### Rollout and migration effects

The migration was applied successfully to the current development database after its isolated tests passed. For another checkout/deployment, run:

```bash
npm run migrate
```

Legacy refresh JWTs have no random `jti` and are rejected by the new service. Users must sign in again when they next need refresh. Existing access JWTs remain valid until their configured expiry, subject to the new database owner checks on management routes.

The migration deletes ambiguous duplicate session rows. Rolling back the index does not restore those sessions; users can log in again. Uniqueness is guaranteed in application generation and enforced by PostgreSQL after migration.

This change does not implement token-family revocation, logout across all devices, or immediate access-JWT revocation. Logout revokes the presented refresh token. A separate policy is needed to invalidate a replacement token already issued before a concurrent logout using an older cookie. Do not advertise those unimplemented behaviors to users.

### Verification

Eight test cases, including their parent suite, passed. They cover rapid unique issuance, repeated same-second rotation, five concurrent consumers with one winner, replacement-insert rollback, logout, expired/malformed/wrong-type/legacy tokens, deleted-user sessions, current role loading, JWT/database expiry agreement, duplicate cleanup/index enforcement, and real HTTP cookie rotation/replay rejection.

```bash
REFRESH_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_refresh_test npm run test:refresh
```

This must be a disposable database with that exact name. Without the variable the suite is skipped.

## 3. Stripe wallet integration and corrections — completed earlier

### Workflow

The frontend sends `pm_...` identifiers for card recharge, `btok_...` tokens for bank linking, and local bank UUIDs for withdrawal requests. Raw card numbers/CVC do not pass through ShopKit. KYC is submitted through ShopKit to Stripe with US/USD defaults and explicit initial terms acceptance.

Recharge creates a pending payment; a verified Stripe success event matches local payment/tenant/currency/amount and writes a unique ledger credit. A frontend response or Stripe API HTTP 200 never independently credits the wallet.

Withdrawals atomically reserve the gross amount and write a ledger debit. The 5% fee is retained; the net amount is transferred to the connected account and paid out to its bank. Only Stripe-confirmed payout state completes the withdrawal. A wallet's recorded balance and Stripe's available liquidity are different.

### Problems encountered and resolved

| Problem | Cause | Implemented correction |
| --- | --- | --- |
| CLI events returned HTTP 400 | `.env` signing secret differed from the CLI listener secret | Matched the local listener secret and verified a harmless signed probe |
| New US account creation failed | New platform required Accounts v2; contact email was missing | Create through v2 with owner contact email; use supported v1 interoperability for subsequent operations |
| Onboarding gave misleading idempotency instructions | One generic error message was used for every operation | Return safe error code/request ID and contextual instructions |
| Valid consent appeared missing | Request formatting/defaulting hid malformed bodies | Require top-level JSON boolean and clear content-type/body validation |
| Insufficient transfer funds left wallet reduced | Reservation committed before a rejected Stripe transfer, without compensation | Release gross reservation once only on a definitive pre-transfer Stripe 4xx `balance_insufficient` rejection |
| `payout.paid` handler rolled back | `stripeAccount` passed as query parameters in SDK retrieval | Pass `{}` as parameters and connected-account options as the third argument |
| Completed-key retry looked like a new withdrawal | Existing completed record returned generic success | HTTP 409 `withdrawal_already_completed`, existing record identifiers, and explicit replay flags |

A network timeout or failure after a transfer may mean money has moved. Those cases keep reservations; they are not automatically refunded. Transfer reversals and old uncertain attempts can require reconciliation. Do not create a new withdrawal key automatically to bypass an uncertain result.

Test-mode `pm_card_bypassPending` / `tok_bypassPending` funds Stripe's available balance immediately. Ordinary test payments may increase pending funds instead. These fixtures must never be used as live identity/payment data.

Earlier real sandbox tests verified recharge, refund and payout flows. Current regression tests continue to cover integer cents, tenant matching, event replay, concurrency, failed-transfer compensation, timeout retention and connected-account payout retrieval.

## 4. Frontend Swagger/OpenAPI documentation — completed

- Interactive Swagger UI: `/api-docs/`
- Current JSON specification: `/api-docs/openapi.json`
- Portable generated artifact: `docs/openapi.json`
- Authoritative specification module: `src/config/openapi.js`

Request schemas are derived from current Joi definitions. Route descriptions explain ownership, cookies, tokenization, idempotency, cents, KYC readiness and current provider constraints. Public checkout was initially marked unavailable; it is now implemented and documented as a guest endpoint returning HTTP 201, with its limits and unpaid-order semantics. Empty subscription scaffolding is not presented as a working API.

Swagger runs from local installed assets, uses same-origin requests with credentials, does not persist Bearer authorization across reloads, and disables the remote schema validator. The specification contains examples/placeholders, not runtime keys or user data.

```bash
npm run docs:generate
npm run test:docs
```

Four tests validate the OpenAPI document, route coverage, generated-artifact freshness, security/payment contract details, and the actual local Swagger HTML/assets/JSON endpoints.

### Final verification for this change

- Refresh-token suite: 8 passing test cases, no skips in the database run.
- Authorization suite: 8 passing cases.
- Stripe regression suite: 5 passing cases.
- Swagger/OpenAPI suite: 4 passing cases.
- Live development check: login 200; concurrent refresh [200, 401]; old-cookie replay 401; logged-out cookie 401; Swagger HTML and JSON both 200.
- Only the new refresh uniqueness migration was pending and applied. No Stripe payment/withdrawal was created by the token/documentation verification.

## 5. Browser CORS headers and origins — completed

### Observed problem

The backend allowed only Content-Type and Authorization in preflight responses. Postman succeeded, but browsers could not send the required Idempotency-Key for payments or X-Tenant-Slug/X-Tenant-Domain for storefront resolution. Production origins were hardcoded to localhost while development accepted arbitrary origins.

### Implemented solution

`src/config/cors.js` now exports a configurable middleware factory and uses:

- `FRONTEND_URL` for the main frontend origin.
- `CORS_ORIGINS` for extra comma-separated exact HTTP(S) origins.
- Local development defaults on ports 3000, 4173, 5000, 5173 and 5500 for localhost and 127.0.0.1.
- No automatic development-origin allowance in production.
- Same-origin access for Swagger and normal requests without Origin for tools/webhooks.

The allowed headers include Content-Type, Authorization, Idempotency-Key, X-Tenant-Slug and X-Tenant-Domain. Credentials are supported; RateLimit, RateLimit-Policy and Retry-After are exposed. Preflights return 204 without running controllers and can be cached for 600 seconds. Allowed responses reflect the exact origin and include Vary: Origin.

Invalid environment origin values fail clearly instead of enabling a wildcard. Arbitrary and opaque null origins are denied with safe HTTP 403 JSON (`cors_origin_denied`) before controller execution. Browser access to the denied body is intentionally not granted. Changing `.env` requires restarting the server.

This does not change the Strict/Secure refresh-cookie policy or grant any authenticated role access. Cross-site production deployments still need a deliberate cookie/domain setup.

### Verification

The dedicated HTTP suite covers payment and tenant preflights, exact production origin matching, origin-spoof suffixes, development restrictions, No-Origin and same-origin requests, credentials/exposed headers, non-reflection of unapproved headers, invalid configuration and rejection before side effects. All seven CORS HTTP tests and four OpenAPI/Swagger tests passed. Live payment and storefront preflights returned 204 with all requested headers and credential support. An unconfigured origin returned 403 cors_origin_denied. An allowed origin still needed authentication (401 without a token); an unsigned No-Origin webhook still returned 400; Swagger remained available with HTTP 200. No payment or database mutations were made by the live CORS checks.

```bash
npm run test:cors
```

## 6. Public storefront checkout — completed

### Observed problem

POST /api/v1/public/orders returned HTML 404. The public router tested an absent publicController.createOrder export instead of registering the existing orderController.createOrder. Its imported validation schema was not used.

The existing order service also generated numbers from COUNT+1, allowing concurrent requests to choose the same number, and calculated prices with floating-point multiplication. Enabling the public route without addressing those details would expose avoidable order consistency problems.

### Implemented solution

The router now explicitly runs tenant resolution, the public order limiter, createOrderSchema validation and orderController.createOrder. Guests do not need an owner token. Owner management endpoints keep their authorization guard.

The order schema requires a JSON object, customer name/phone and 1–100 unique normalized product IDs with positive integer quantities. Delivery/courier requires an address; pickup does not. Unknown client tenant/price/status/total fields are not used. Addresses and notes have explicit size limits.

The service reads products from the resolved tenant under shared row locks inside a transaction, rejects unavailable/foreign/missing products, snapshots their names/prices, calculates exact integer minor-unit totals, and inserts the order plus items atomically. Totals must fit DECIMAL(10,2). Free products remain valid. Each new order uses SK-<order UUID> rather than the old count-derived sequence. Historical numbers are unchanged and no database migration is required for this change.

Successful creation returns HTTP 201 with an order summary and items. The order starts pending, payment_status pending and delivery_fee zero. A selected online payment method is a preference, not proof of payment; this route does not charge Stripe or a wallet. Unexpected write failures roll back and return safe HTTP 500 JSON rather than SQL or internal exception text.

### Verification and integration limits

All 12 checkout test cases passed: guest creation, ignored price/tenant/payment-status tampering, exact totals, invalid/duplicate/fractional/negative carts, product ownership/availability, delivery addresses, maximum totals, free products, UUID normalization, missing body, concurrent unique numbers, rollback, owner-only retrieval and JSON rate-limit rejection. The four Swagger tests passed with checkout now marked implemented.

A live request in the dedicated audit store returned HTTP 201, calculated 4.00 from database prices despite a submitted 0.01 total, remained unpaid, was readable by the correct owner and returned 404 to the other audit owner. No card/wallet transaction was created.

```bash
CHECKOUT_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_checkout_test npm run test:checkout
```

Use the exact disposable database name. At this earlier stage, no checkout idempotency/public order status API, shipping-rate calculation, card charging or inventory quantity tracking was introduced. Section 7 below supersedes the idempotency/card-payment limitations. Frontend must prevent repeat submission and avoid blindly retrying unknown outcomes. Public order rate limiting is 20 attempts per IP per hour.

## 7. Customer card purchases → merchant earnings → withdrawals — completed

### Observed problem

The public storefront and owner dashboard served different users but lacked a shared sale-payment flow. Checkout saved unpaid orders, and the only charging endpoint recharged an authenticated owner's wallet. Consequently, a customer's card purchase could not pay its order or generate the correct merchant earnings. Treating order creation, a frontend success message or a dashboard recharge as payment proof would produce incorrect accounting.

### Implemented solution

New card checkout creates an order/payment atomically using database product prices. Creation requires a client-generated stable idempotency key, stores a normalized payload fingerprint and returns the same order/private token on identical retries. Changed payloads fail with 409. Tokens are scoped to one store/order, expire in 23 hours, use X-Checkout-Token and are distinct from dashboard access JWTs. COD supports optional creation idempotency.

POST /public/orders/:id/payment accepts pm_... and a separate stable payment-attempt key. One Stripe intent is bound to each local payment; different retry keys cannot create another charge for that order. A repeated attempt key cannot switch payment methods. Authentication is completed through Stripe.js; declines can deliberately retry another card with another attempt key. Attempt bindings/known Stripe IDs are retained across uncertain requests when the transaction can commit, and stable provider keys recover a lost response. Token expiry prevents blindly starting an uncertain intent beyond provider idempotency retention.

The signed raw-body webhook verifies platform context, metadata, tenant/order/payment bindings, amount, currency and full amount_received. In one transaction it locks the merchant wallet, marks the payment completed/order paid and writes unique order_sale credit. Event IDs and ledger keys prevent double accounting. The payment API itself cannot mark paid or credit. GET /public/orders/:id/payment exposes minimal private status. Wallet locking follows the same ordering across webhook, payment and order operations.

Dashboard owners get latest-100 card sales at GET /orders/payments, one order's payment at GET /orders/:id/payment and latest-100 signed accounting entries at GET /stripe/transactions. Existing /stripe/payments remains recharge-only. Existing bank withdrawal, reservation and payout-webhook semantics are preserved; US KYC is required for payout readiness. Customer charges are held on the platform; withdrawals transfer net funds to the connected account and bank. Gross earnings credit the wallet, and the existing 5% withdrawal fee applies. Stripe processing fees affect platform liquidity and are not separately passed to merchants by this change.

Refund/dispute webhook events adjust sale earnings, preserve terminal refund state against late success events and cap combined refund/dispute debits at the original sale amount. Refund before success establishes the original credit once and applies the adjustment. A won dispute releases its hold. These adjustments can produce a negative wallet if already withdrawn. There is no new refund HTTP route; operators can refund through Stripe Dashboard.

Card orders cannot be fulfilled before webhook-confirmed payment. Paid/disputed orders cannot be cancelled until refunded/resolved; unpaid cancellation also cancels any active Stripe intent. COD delivery marks paid locally without generating Stripe money. New checkout only accepts card/cod; unsupported payment-provider labels remain in the database for historical rows.

Migration 20261116020000-storefront-order-payments.cjs adds checkout binding/expiry, payment cents/refund/dispute accounting, unique payment/intent indexes and attempt records, plus refunded/disputed order status labels. It was tested and applied to development. Existing rows are retained; ambiguous duplicate bindings stop migration for reconciliation. Historical orders without sessions cannot use the new guest payment route, and historic payment rows are not inferred/credited. Deploy before enabling new routes. Checkout signing can use optional CHECKOUT_TOKEN_SECRET, otherwise the access signing secret; rotation invalidates outstanding guest sessions.

### Verification

All 55 cases across seven suites passed with no skips. New coverage includes creation replay/body conflicts, private token/store/order binding and rejection of access JWTs, webhook-only earnings, replay/concurrent events, tampered amounts/connected context, partial/full refunds and disputes, late events, owner-only sales, COD exclusion, card declines, authentication-required cancellation, lost Stripe create responses, expiry, and additive migration preservation. Existing authorization, refresh, checkout, wallet/payout and Swagger/CORS suites passed. The named disposable authorization/refresh/checkout/order-payment databases reset model tables; they must never point at real data.

A real sandbox audit-store flow passed: wallet 50 cents → $2 sale credited by signed webhook → 250 cents; same/different payment-key retries left one sale entry; $0.50 Stripe refund webhook → 200 cents; $1 withdrawal → 95-cent connected bank payout completed by signed webhook → wallet 100 cents. The initial payment response was pending locally despite Stripe succeeded, proving the webhook controls credit. The primary merchant wallet was not used. Migration and full frontend/Swagger contracts are documented in [storefront-payments.md](storefront-payments.md).

## 8. Findings still awaiting approval

The following are documented, not silently fixed by the authorization/token/documentation work:

- Supabase hostname/connectivity blocks live upload roundtrips.
- Several non-Stripe routes need stronger body/UUID validation and consistent JSON error handling.
- Template application does not persist `has_seen_onboarding` because the model attribute is missing.
- Password login for a Google-only account returns an internal bcrypt error.
- Product precision and media path ownership/cleanup need a deliberate policy and tests.

See the original audit for evidence, priority, and proposed fixes before approving the next part.

## 9. Recurring store billing and backend subscription enforcement — implemented

### Problem

Tenants had plan/status labels but no recurring Stripe integration. Registration used trial while the frontend expected trialing, and a Pro-only frontend gate incorrectly excluded Starter workspace trials. There were no subscription Checkout/portal routes, verified invoice lifecycle, deduplication or backend plan/limit guards. Owner wallet recharge was unrelated to platform subscription billing.

### Solution

Added all five /billing endpoints, canonical tenant subscription fields/statuses, reusable standalone billing customer, stable Checkout operations and subscription event records. The agreed catalog is a 14-day Starter trial (25 products), Growth $12/month (250 products/custom domains), Pro $29/month (unlimited products/analytics permission). Backend picks and validates configured recurring prices, derives ownership, checks Stripe for existing subscriptions and reuses open Checkout sessions. Success redirects cannot activate a plan. Stripe's customer portal manages invoices/cards/plan changes and cancellation at period end.

Raw signed webhooks fetch current subscription/latest invoice while holding the tenant lock, deduplicate event IDs, bind customer/metadata/Checkout and reject stale/cross-store/unknown-price activation. Active paid periods and verified trials produce explicit access flags. Expired/unpaid/past_due/ended subscriptions restrict store management with no grace period. A verified successful payment restores access without deleting data. Billing/account reads and wallet/withdrawals remain accessible. New public orders/payments require an enabled workspace; public catalog and existing private status remain readable. Product creation locks/counts/inserts atomically to enforce plan limits. Future customer/analytics endpoints must use the exported guards; no new reporting or customer module is claimed.

Migration 20261116030000-store-subscription-billing.cjs was applied to development. Legacy trial statuses are normalized and expire from original tenant creation, not migration day. Historical active labels do not imply verified paid access. The sandbox setup script configured actual $12/$29 prices and a period-end-cancellation portal; only resource IDs were saved to .env. Production setup remains environment-specific. Billing does not write wallet ledger/payment records.

See [subscription-billing.md](subscription-billing.md) for complete setup, API bodies, frontend gates, error/retry behavior, rollout effects and validation evidence.

### Billing verification results

68 automated cases passed across eight suites, with no skips. Real sandbox owner API checks confirmed configured catalog amounts, subscription Checkout, customer reuse, same/different-key session reuse, changed-plan conflict, private portal URL creation, no plan activation from Checkout creation, and zero wallet entries. The unused session was explicitly expired. Paid recurring lifecycle tests used mocked Stripe current state plus actual database/signature enforcement; no browser-paid subscription was completed during the live smoke test.

## 10. Embedded invoice-backed subscription purchase — implemented

### Problem

The themed frontend already used Elements/PaymentElement, while POST /billing/checkout-session returned a hosted URL. That URL could not initialize the form. Simply creating one-time PaymentIntents or recreating subscriptions on retries would disconnect recurring invoice billing or risk double subscriptions. Open hosted operations also had to be resolved safely before switching workflows.

### Solution

The same owner-authenticated route/body/idempotency header now creates or resumes a default_incomplete subscription using the backend recurring Price. It saves the successful payment method on the subscription for renewals, expands latest_invoice.confirmation_secret on the explicitly pinned 2026-08-26.dahlia API, and returns subscriptionId/status/clientSecret/amountCents/currency plus invoiceId/requiresPayment/replay fields. amountCents is invoice.amount_due, including adjustments. Responses are no-store; secrets are not persisted or logged. No standalone PaymentIntent is created.

Subscription/customer/invoice bindings and retry aliases persist before success is returned. Same/different keys resume the same pending subscription/invoice and cannot later restart an ended operation. Provider creation keys and 23-hour uncertainty checks protect lost responses. Known hosted sessions are expired first; racing completion is re-read and its pending invoice adopted. Missing/uncertain hosted requests fail closed for operator reconciliation. Already-active subscribers receive a conflict with explicit Manage billing guidance; purchase never changes plans/proration or opens a portal implicitly.

The signed webhook entitlement flow remains authoritative. A pending upgrade preserves the remaining original Starter trial, grants no paid features, and cannot inherit stale verification from an ended subscription. The additive Elements migration preserves legacy attempts. Swagger and frontend/Postman documentation now describe the invoice client-secret contract and stripe.confirmPayment with redirect if_required, including methods/authentication that still need redirects and zero-due invoices. The frontend publishable key belongs in NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY; secrets and recurring Price IDs stay on the backend.

See [subscription-billing.md](subscription-billing.md) for the current contract, migration and reconciliation procedure. Section 9 describes the prior hosted implementation and is superseded for new purchases.

### Embedded-payment verification

74 backend tests passed without skips, including a real SQL rollback injected after Stripe creation: the durable operation survived and retry recovered the same subscription instead of creating another. Real sandbox checks verified invoice confirmation secrets and retry reuse for Growth, safe open-hosted-to-Elements migration for Pro, zero wallet entries and cleanup of unpaid test subscriptions. The Next.js frontend's matching publishable key was verified; unused secret/Price ID values were removed there. Small adapter fixes preserve pending-form resume, handle already-paid/zero-due invoices, retain backend error codes and label adjusted totals as due today. Eleven frontend tests and TypeScript verification passed.

A final real sandbox purchase/retry check through the running Next.js /api/v1 proxy also passed; its unpaid audit subscription was canceled. The portal return was aligned to the active Next.js frontend on port 3001. Frontend lint remains blocked by the pre-existing Next/ESLint config/dependency mismatch; dependencies were not changed for this billing task. Eleven frontend tests and TypeScript passed.

## 11. Reliable subscription verification and transactional unpublished drafts

Observed problems: polling only the subscription snapshot could wait indefinitely for missing webhooks, and the existing shared upload limiter was unsuitable for repeated verification. The builder saved live blocks sequentially, risking partial writes and duplicate creates after lost responses. Live block storage also meant calling those routes from a draft save implicitly changed the public storefront.

Added an owner-scoped operation status endpoint accepting a local operation UUID or owned Stripe subscription/legacy Checkout ID. It reads authoritative subscription/invoice/PaymentIntent state, distinguishes processing from synchronization pending, returns stable success/failure/review reasons and the canonical current access snapshot, and reuses the webhook entitlement synchronizer. Durable tenant/operation cooldowns, bounded read budgets and exponential failure backoff prevent provider floods. Status checks perform no Stripe mutations. Stale/replaced operations cannot overwrite newer subscriptions, pending operations cannot downgrade valid paid access, and historical paid invoices keep their ownership binding. Delivery attempts/errors/recovery are persisted independently of processed-event deduplication; signature verification remains unchanged.

Added GET/PUT /blocks/draft with separate unpublished snapshot storage, stable tenant-namespaced client identifiers, full ordered replacement, recursive JSON preservation, revision conflicts and payload-bound idempotency receipts. Omitted blocks are deleted only from the draft. Snapshot, revision and receipt commit atomically. Key replay returns the latest canonical draft and original saved revision/mappings without restoring older content. Existing live single-block APIs remain compatible; page/element names remain in flexible configuration.

The additive migration and exact frontend contracts, polling/backoff, deletion/revision rules, operational queries, limits and verification are documented in [reliable-billing-and-draft-saves.md](reliable-billing-and-draft-saves.md). No discounts, inventory, upload or unrelated feature behavior is introduced.

### Reliability verification

103 backend regression cases passed without skips across ten test files, including 21 new reliability cases (parent included). Swagger/route coverage/export checks passed. The additive migration was applied to development on 2026-11-17. Tests used only dedicated disposable PostgreSQL databases, mocked provider state and Stripe mutation traps; no real payment/customer-subscription mutations were performed. See the frontend handoff for payloads, outcomes, migration instructions, bounds and remaining limits.
