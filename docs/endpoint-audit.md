# Endpoint audit — 16 November 2026

No application source code was changed during this audit. Fixes require approval, one part at a time. Dedicated test stores and Stripe sandbox fixtures were used; existing user stores were not modified.

## Scope and results

- 48 of 48 registered method/path combinations were exercised over HTTP.
- 124 HTTP/data/provider checks: 101 met their initial expectations; 23 did not. Several assertions describe the same underlying defect.
- Two initial non-passing checks were explained by normal conditions: Stripe verification was asynchronous and later became ready; Stripe rejected deletion of the current default bank. After adding a replacement default, the bank-deletion route passed.
- A signed upload could not be generated because the configured Supabase hostname returned ENOTFOUND. The real file upload/delete and product-image cleanup roundtrips remain blocked.
- The expected POST /api/v1/public/orders endpoint is missing at runtime. Owner order routes were tested using a new, explicitly seeded audit order, not an order created through public checkout.
- Google OAuth initiation and invalid-state rejection were tested. Interactive consent, valid authorization-code exchange, and real Google account linking were not tested.
- The valid additional-person token update branch passed. Company account onboarding and creation of a new company representative were not fully tested.
- The existing Stripe regression suite passed all five test cases with a separate disposable PostgreSQL database. Stripe calls in that suite are mocked; the HTTP sandbox payment tests described below used real Stripe API calls and CLI webhooks.
- Rate-limit exhaustion and production deployment behavior were not comprehensively exercised. Passing a route does not establish every input, role, concurrency condition, or external service state.

Machine-readable evidence and route coverage: [endpoint-audit-results.json](endpoint-audit-results.json).

## Confirmed findings and proposed fixes

### 1. High — customer accounts can manage store data and read store orders

With a valid customer-role token for the same tenant:

- PUT /tenants/me returned 200 and changed branding.
- POST /blocks returned 201 and created a store block.
- PUT /products/:id returned 200 and changed a product.
- GET /orders returned 200 and disclosed the store's order list.

Cross-tenant product/block/order reads and writes were rejected in the tested cases. This is a missing role/ownership policy within a tenant, not evidence that those cross-tenant filters failed.

Cause: management routers use authenticate but lack owner authorization. The Stripe router already checks both role and database ownership.

Proposed fix: introduce shared store-owner authorization that checks the current user, tenant membership, and tenant.owner_id in the database. Apply it to tenant settings, template application, blocks, products, order management and uploads. Define any super-admin exception explicitly. Add role and cross-tenant regression tests.

Relevant files: src/api/routes/v1/tenantRoutes.js, blockRoutes.js, productRoutes.js, orderRoutes.js, uploadRoutes.js; src/api/middleware/authorize.js.

### 2. High — refresh tokens can repeat and a used token can remain usable

Two rotations within one second returned the same refresh token. Reusing the consumed token returned HTTP 200 rather than rejection.

Cause: refresh JWTs have deterministic payloads and second-resolution timestamps with no unique token identifier. Rotation deletes and recreates rows in separate operations without atomic consumption.

Proposed fix: include a cryptographically random jti in every refresh token; rotate inside a database transaction with row locking or a conditional consume; enforce uniqueness on stored token hashes. Decide how to expire/revoke existing duplicate sessions during migration. Test replay and concurrent refresh requests.

Relevant files: src/utils/jwt.js, src/api/services/tokenService.js, src/database/models/RefreshToken.js.

### 3. High — browser requests cannot use required custom headers

OPTIONS preflights return Access-Control-Allow-Headers: Content-Type,Authorization. They omit:

- Idempotency-Key: browser recharges, bank linking, persons and withdrawals will be blocked.
- X-Tenant-Slug / X-Tenant-Domain: storefront tenant resolution through headers will be blocked.

Postman does not enforce browser CORS, which is why these requests can work there.

Proposed fix: allow the actual custom request headers, configure frontend origins from environment, and test both payment and storefront browser preflights. Review credentialed refresh-cookie behavior for the intended production domains separately.

Relevant file: src/config/cors.js:25.

### 4. High — public order creation is not mounted

POST /api/v1/public/orders?slug=<audit-store> returned HTTP 404 for a valid cart.

Cause: publicRoutes checks publicController.createOrder, which is not exported; the implementation is in orderController. The imported createOrderSchema is never applied.

Proposed fix: register orderController.createOrder explicitly behind tenantResolver, publicOrderLimiter and validate(createOrderSchema). Test valid checkout, unavailable/foreign products, negative quantities and server-calculated totals. Review count-based order numbering for concurrent requests before enabling this path in production.

Relevant file: src/api/routes/v1/publicRoutes.js:18.

### 5. Blocker — Supabase storage endpoint does not resolve

POST /uploads/presign returned HTTP 500, Failed to create signed URL: fetch failed. An independent host connectivity check returned ENOTFOUND.

Proposed fix: verify the Supabase project URL and project availability, then recheck credentials/bucket access and DNS/network connectivity. Retest actual signed upload, public retrieval and deletion. Do not assume the service-role key is the cause of a DNS error.

Relevant files: .env (do not expose secrets), src/integrations/supabase.js, src/api/services/uploadService.js.

### 6. Medium — malformed input causes internal exceptions or leaks implementation details

- POST /auth/login with numeric email returned HTTP 500 and an HTML TypeError.
- POST /uploads/presign with object filename returned HTTP 500, filename.split is not a function.
- POST /uploads/delete with numeric path returned HTTP 500, path.startsWith is not a function.
- GET /products/not-a-uuid and GET /blocks/not-a-uuid returned HTTP 404 with PostgreSQL invalid-UUID messages.
- POST /tenants/me/apply-template without a JSON body exposed a destructuring exception.

Proposed fix: validate body presence, strings, MIME types, storage paths and path parameters before use; make rate-limiter email normalization type-safe; pass the IP string to ipKeyGenerator correctly. Return safe JSON validation errors with HTTP 400/415.

Relevant files: src/api/middleware/rateLimiter.js:35, src/api/controllers/uploadController.js, src/api/controllers/templateController.js, non-Stripe CRUD route parameter validation.

### 7. Medium — API error envelopes are inconsistent

Unknown API paths return HTML. Malformed JSON returns an HTML parser error/stack trace in development instead of the application's JSON envelope.

Proposed fix: mount a JSON not-found handler and centralized error handler after routes. Handle parser errors and known domain errors consistently; log safe diagnostic details server-side without returning SQL, stacks, credentials or KYC payloads.

Relevant files: server.js; src/api/middleware/errorHandler.js (currently empty).

### 8. Medium — template application does not persist onboarding completion

Template application returned HTTP 200 and created blocks, but the database has_seen_onboarding flag remained false.

Cause: the column exists in migrations and is written by templateService, but it is absent from the Tenant model.

Proposed fix: declare the attribute in the model, define its intended API representation, and verify persistence after template application.

Relevant files: src/database/models/Tenant.js, src/api/services/templateService.js:68.

### 9. Medium — password login for Google-only accounts returns an internal bcrypt error

A dedicated Google-only user fixture with password_hash=null received HTTP 401, but the response exposed Illegal arguments: string, object.

Proposed fix: handle accounts without a password before calling bcrypt and return a deliberate sign-in instruction or the normal generic invalid-credentials response. Fully exercise real Google login/account linking with browser consent later.

Relevant file: src/api/services/authService.js.

### 10. Low — product prices are silently rounded

POST /products accepted price 1.999 with HTTP 201 and PostgreSQL stored 2.00.

Proposed fix: decide whether the API rejects excess decimal places or deliberately rounds and communicates that behavior. For rejection, validate at most two decimal places before writing DECIMAL(10,2). Add a meaningful money-boundary test.

Relevant files: src/api/validations/productValidation.js, src/database/models/Product.js.

## Additional source-review concerns — not confirmed by a live storage roundtrip

Product deletion passes full public image URLs to Supabase remove(), which expects bucket-relative paths. Also, image_urls accepts arbitrary strings and product deletion does not enforce a tenant-owned path before its service-role storage call. This can leave orphaned media; accepting another tenant's relative path could also threaten media isolation. Real deletion tests were blocked by Supabase DNS, so these are source-review findings, not a claim of observed cross-tenant deletion.

Proposed fix after storage connectivity is restored: normalize references to owned object paths, enforce tenant ownership inside the shared deletion service, reject arbitrary foreign paths, and verify both cleanup and cross-tenant rejection. Avoid deleting images that are still referenced by other products/blocks.

Other existing scaffolding: subscription/payment modules outside the Stripe wallet remain empty/unmounted; /tenants is mounted twice. These were not represented as successful implemented endpoints.

## Features that passed the tested flows

- Register/login/current user, unauthorized-access rejection, logout and refresh-after-logout rejection.
- Template listing/detail/application block creation; template completion flag is the separate failure above.
- Owner branding/domain updates and domain-conflict rejection.
- Block/product CRUD, reorder and tested cross-tenant restrictions.
- Public tenant lookup by slug, header and custom domain; hidden blocks and unavailable products excluded.
- Seeded order listing/detail, allowed transitions, rejected invalid transitions, delivered COD payment marking, and final-status immutability.
- Google redirect initiation and invalid-state callback rejection.
- Fresh sandbox Stripe recharge, real success webhook credit, duplicate recharge handling, KYC, bank linking, actual representative-token update, payout-readiness polling, actual withdrawal and payout completion, completed-withdrawal conflict JSON, wallet debit exactly once, overdraw rejection, retry behavior, unsigned-webhook rejection and real refund accounting.
- Non-default bank deletion passed after a replacement bank was made default. Stripe's default-bank restriction was not treated as a code failure.

## Test artifacts and limitations

Dedicated Endpoint Audit stores, test customer/Google-only fixtures, seeded order data and Stripe sandbox objects remain available for inspection. The payment audit charged $2, withdrew $1 gross ($0.95 bank payout), then refunded $0.50; the audit wallet finished at $0.50. A replacement default sandbox bank remains attached. Existing user stores were not used for these audit mutations.

One initial temporary test-harness reporting error interrupted the tenant-settings phase; those checks were completed in the follow-up run. The harness error is not counted as an application defect.

## Approval sequence

Recommended first part: fix issue 1 (store-owner authorization), then retest customer rejection and owner/cross-tenant behavior. Do not implement any part until the user approves. If declined, skip to issue 2, refresh-token rotation, for separate approval.

## Registered route coverage

| Method | Route | Recorded checks |
| --- | --- | --- |
| GET | `/health` | 1 |
| POST | `/api/v1/stripe/webhook` | 1 |
| POST | `/api/v1/auth/register` | 2 |
| POST | `/api/v1/auth/login` | 4 |
| POST | `/api/v1/auth/refresh-token` | 6 |
| POST | `/api/v1/auth/logout` | 2 |
| GET | `/api/v1/auth/me` | 3 |
| GET | `/api/v1/auth/google` | 1 |
| GET | `/api/v1/auth/google/callback` | 1 |
| GET | `/api/v1/templates` | 1 |
| GET | `/api/v1/templates/:slug` | 1 |
| GET | `/api/v1/tenants/me` | 1 |
| PUT | `/api/v1/tenants/me` | 3 |
| POST | `/api/v1/tenants/me/apply-template` | 3 |
| POST | `/api/v1/tenants/me/domain` | 3 |
| DELETE | `/api/v1/tenants/me/domain` | 1 |
| GET | `/api/v1/blocks` | 1 |
| GET | `/api/v1/blocks/:id` | 3 |
| POST | `/api/v1/blocks` | 3 |
| PUT | `/api/v1/blocks/reorder` | 2 |
| PUT | `/api/v1/blocks/:id` | 4 |
| DELETE | `/api/v1/blocks/:id` | 1 |
| GET | `/api/v1/products` | 1 |
| GET | `/api/v1/products/:id` | 3 |
| POST | `/api/v1/products` | 4 |
| PUT | `/api/v1/products/reorder` | 2 |
| PUT | `/api/v1/products/:id` | 7 |
| DELETE | `/api/v1/products/:id` | 1 |
| GET | `/api/v1/orders` | 2 |
| GET | `/api/v1/orders/:id` | 2 |
| PUT | `/api/v1/orders/:id/status` | 8 |
| GET | `/api/v1/public/tenant` | 4 |
| GET | `/api/v1/public/blocks` | 2 |
| GET | `/api/v1/public/products` | 2 |
| POST | `/api/v1/uploads/presign` | 3 |
| POST | `/api/v1/uploads/delete` | 3 |
| GET | `/api/v1/stripe/wallet` | 6 |
| GET | `/api/v1/stripe/payments` | 1 |
| POST | `/api/v1/stripe/wallet/recharge` | 4 |
| PUT | `/api/v1/stripe/onboarding` | 2 |
| GET | `/api/v1/stripe/onboarding` | 2 |
| POST | `/api/v1/stripe/onboarding/persons` | 2 |
| POST | `/api/v1/stripe/bank-accounts` | 2 |
| GET | `/api/v1/stripe/bank-accounts` | 1 |
| DELETE | `/api/v1/stripe/bank-accounts/:id` | 3 |
| POST | `/api/v1/stripe/withdrawals` | 5 |
| GET | `/api/v1/stripe/withdrawals` | 1 |
| POST | `/api/v1/stripe/withdrawals/:id/retry` | 2 |

## Remediation progress — Part 1 approved and completed

Store-owner authorization is now shared by tenant settings/template application, blocks, products, order management, uploads and Stripe management routes. It verifies current database role, membership and tenant ownership. Customers and non-owner accounts receive HTTP 403 with code store_owner_required; unavailable ownership verification receives safe HTTP 503 JSON. There is no implicit super-admin bypass. Public storefront/template routes, authentication routes and the signed webhook retain their existing access policy.

Verification: eight integration test cases passed against a disposable PostgreSQL database, including customer and missing-auth rejection across all 34 protected management routes, owner reads/writes, stale roles, ownership transfers, cross-tenant filters, public access and database failure behavior. Twelve additional checks against the running backend passed using the audit owner/customer fixtures; forbidden writes had no effect. No payment transactions were created for this remediation test.

Run the dedicated suite with:

```bash
AUTHORIZATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_authorization_test npm run test:authorization
```

The database must be disposable and named shopkit_authorization_test. The suite creates tables and fixtures there. Without the variable, the integration suite is skipped.

Part 2 (refresh-token rotation) has now also been implemented and tested; see the next progress entry and the detailed remediation log. Other audit findings remain pending.

## Remediation progress — Part 2 and frontend documentation completed

Refresh tokens now receive a random jti; rotation locks/consumes the old row and inserts the replacement in one transaction. The unique-hash migration was applied to the development database after passing the isolated migration tests. Ambiguous legacy duplicate sessions were removed; legacy refresh JWTs require a fresh login. Database and cookie expiration now follow JWT exp. Invalid refresh returns 401, while transient refresh service failure returns safe 503 JSON.

Verification: eight refresh-suite cases passed, including concurrent consumption and rollback; eight authorization cases and five Stripe cases also passed. A live audit-account check confirmed fresh login, exactly one winner from two concurrent refresh requests, old-cookie rejection and logout rejection.

Swagger UI is available at /api-docs/ and the live contract at /api-docs/openapi.json. Four documentation tests passed for OpenAPI validation, artifact freshness, full route coverage, security semantics and local HTML/assets/JSON serving. The contract describes 48 business routes, two documentation routes and one clearly marked unavailable checkout operation.

Detailed documentation: [remediation-log.md](remediation-log.md) and [frontend-integration.md](frontend-integration.md). CORS was subsequently approved and implemented; see the next progress entry.

## Remediation progress — Part 3 CORS approved and implemented

Payment/tenant custom headers are now allowed in browser preflights. Frontend origins are configured through FRONTEND_URL and CORS_ORIGINS, with local development defaults and an explicit production allowlist. Credentials, readable retry/rate-limit headers, safe origin rejection and same-origin Swagger support are implemented. Cookie SameSite/Secure behavior is unchanged. See the remediation log and frontend guide for configuration and tests. Verification: seven CORS tests, four documentation tests and the live payment/storefront preflight plus authentication/signature checks passed. Public checkout was subsequently approved and implemented; see the next progress entry.

## Remediation progress — Part 4 public checkout completed

POST /api/v1/public/orders is now mounted with tenant resolution, rate limiting and body validation. Exact server-derived totals, store/product isolation, transactional order/item writes, UUID-backed order numbers, delivery address checks and safe creation errors are implemented. New orders are pending and unpaid; card charging and checkout idempotency are not introduced.

All 12 checkout cases and four documentation tests passed. A live labeled audit-store order confirmed HTTP 201, correct database pricing, pending payment, correct owner access and cross-owner rejection. Swagger now describes 49 implemented business routes plus its two documentation endpoints; the previously unavailable checkout placeholder is now a working operation. See frontend-integration.md and remediation-log.md for requests, behavior and limits.

Next proposed remediation is Supabase storage connectivity and upload handling; it remains unmodified by the checkout work.

## Remediation progress — Part 5 card purchases and merchant earnings completed

The subsequent authorized storefront/dashboard flow now connects customer card purchases to order payments and merchant wallet earnings. Private guest tokens, creation/payment idempotency, one Stripe intent per order, signed webhook-only sale credit, refund/dispute adjustments, payment-aware fulfillment/cancellation and owner sales/ledger endpoints are implemented. Prior progress entries about absent card charging/status/idempotency describe earlier stages and are superseded here.

All 55 automated cases passed without skips. A real sandbox audit-store sale, refund and bank withdrawal passed end-to-end; the additive migration was applied to development. Swagger now covers 54 business operations plus its two documentation endpoints. Detailed problem/solution evidence is in [remediation-log.md](remediation-log.md); full Postman/frontend integration is in [storefront-payments.md](storefront-payments.md). Remaining storage, generic validation/error-handling and other audit findings stay pending.

## Remediation progress — recurring platform billing completed

Added all five /billing endpoints, canonical trialing status, stored recurring subscription state, verified current-state webhooks, Checkout idempotency/duplicate prevention, customer portal and backend plan/product-limit enforcement. Starter trials allow workspace access; Growth $12/month and Pro $29/month implement the agreed limits/features. Billing/account/wallet remain accessible after workspace restriction. Subscription payments are separate from merchant funds. The migration and real sandbox price/portal setup were applied.

All 68 tests passed without skips. Live sandbox Checkout/replay/portal checks passed and the unused Checkout was expired; browser-paid recurring activation/renewal was not claimed by that smoke test. Swagger now covers 59 business operations plus its two documentation endpoints. See [subscription-billing.md](subscription-billing.md) and the remediation log for full evidence, frontend access changes and rollout effects. Other pending storage/input-validation findings remain separate.

## Subscription purchase follow-up — Elements invoice contract

POST /billing/checkout-session now returns an invoice PaymentIntent client secret for the existing themed PaymentElement instead of a hosted URL. Default-incomplete recurring subscriptions and durable operation/key mappings prevent duplicate billing; open/uncertain legacy hosted Checkouts are reconciled before switching. Signed webhook access and separate wallet accounting remain. Migration 20261116040000-elements-subscription-payments.cjs was applied to development. Current Swagger and subscription-billing.md supersede earlier hosted-purchase descriptions. Verification: 74 backend tests, 11 frontend tests, frontend TypeScript, and real sandbox invoice/retry/hosted-migration smoke checks. Browser-paid/3DS interaction remains an acceptance check.

## Follow-up — reliable subscription reconciliation and atomic unpublished drafts

Added owner-scoped billing operation verification with explicit pending/completed/unsuccessful reason codes, bounded authoritative reconciliation, durable backoff and observable webhook retries. New private draft GET/PUT performs a complete ordered batch atomically with idempotency, revision conflicts and ID mapping; public blocks are unchanged. Existing routes remain compatible. Swagger and the generated contract were updated.

103 backend regression cases passed without skips. Additive migration 20261117000000-billing-reconciliation-and-builder-drafts.cjs was applied to development. No real payments or customer Stripe subscription changes were made during testing. Full contracts and frontend adoption guidance: [reliable-billing-and-draft-saves.md](reliable-billing-and-draft-saves.md).
