# ShopKit frontend integration guide

## Start with the API contract

Run the backend and visit:

- http://localhost:3000/api-docs/ — interactive Swagger UI
- http://localhost:3000/api-docs/openapi.json — downloadable specification

The same specification is committed as [openapi.json](openapi.json), which can be imported into Postman or used with an OpenAPI client generator. The spec uses the current origin and full paths such as `/api/v1/products`; do not add `/api/v1` twice.

Use a frontend environment variable for the backend origin, for example:

```js
const API_ORIGIN = 'http://localhost:3000';
const API = `${API_ORIGIN}/api/v1`;
```

All examples here omit real credentials and personal data. The Swagger examples for KYC and Stripe fixtures are sandbox-only.

## Authentication and session lifecycle

### Register or log in

POST `/auth/register` creates a store-owner user and a store. POST `/auth/login` signs in an existing user. The exact JSON schemas/examples are in Swagger.

```js
const response = await fetch(`${API}/auth/login`, {
  method: 'POST',
  credentials: 'include',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
const result = await response.json();
if (!response.ok) throw new Error(result.error);
let accessToken = result.data.accessToken;
```

The browser stores the HttpOnly refresh cookie automatically. Do not attempt to read it from JavaScript. Keep the access JWT out of URLs and logs; prefer in-memory storage with refresh on page reload.

Protected requests send:

```js
headers: { Authorization: `Bearer ${accessToken}` }
```

### Refresh once for concurrent failed requests

POST `/auth/refresh-token` has no body. Its response differs from login: the new access token is at `result.accessToken`, not `result.data.accessToken`.

```js
let refreshInFlight;
async function refreshAccessToken() {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const response = await fetch(`${API}/auth/refresh-token`, {
        method: 'POST',
        credentials: 'include',
      });
      const result = await response.json();
      if (response.status === 401) {
        accessToken = null;
        throw new Error('Sign in again');
      }
      if (!response.ok) throw new Error(result.error || 'Refresh temporarily unavailable');
      accessToken = result.accessToken;
      return accessToken;
    })().finally(() => { refreshInFlight = undefined; });
  }
  return refreshInFlight;
}
```

Retry a failed authenticated API request at most once after refresh. Preserve its original body and idempotency key. Avoid refreshing in response to login failures, arbitrary 403s or repeated refresh failures. A 503 from refresh means temporary service failure, not an automatic reason to erase a valid session.

This in-memory promise serializes one JavaScript application instance. Multiple tabs need coordination (for example a shared worker or browser lock/channel) to avoid simultaneous refresh of the same cookie. Concurrent consumption intentionally produces one success and remaining 401 responses. The server does not clear the winning cookie from the losing response.

Legacy refresh tokens require one fresh login after deployment. The cookie remains `SameSite=Strict` and `Secure` in production. `credentials: 'include'` does not override SameSite or CORS restrictions: deployment origins/domains still need configuration.

### Logout

POST `/auth/logout` with `credentials: 'include'`, then clear the in-memory access token and local UI state. The server revokes the presented refresh token. This is not an all-devices logout and does not immediately invalidate every existing access JWT.

### Google sign-in

Navigate the browser to `/auth/google?redirect=/dashboard`; do not fetch Google consent as JSON. Stripe KYC and Google authentication are different flows: Google uses redirects, while KYC uses API submission.

The current callback redirects to the frontend with an access token query parameter. Read and remove that parameter immediately, avoid logging it, and do not assume it is proof of current owner permissions. Full Google browser consent/account linking still needs end-to-end validation.

## Ownership and access errors

Management routes require a valid `store_owner` token plus current database membership and `tenant.owner_id` ownership. Customer accounts cannot administer stores. Hiding buttons is useful UI behavior but not the authorization boundary; the backend enforces it.

| HTTP/code | Frontend action |
| --- | --- |
| 401 from protected API | Attempt one serialized refresh; otherwise sign in |
| 403 `store_owner_required` | Show access denied; do not keep refreshing |
| 503 `store_authorization_unavailable` | Show retryable service failure |
| 401 `invalid_refresh_token` | Sign in again |
| 503 `refresh_unavailable` | Retry later; do not assume credentials are invalid |
| 429 | Respect Retry-After; stop polling aggressively |

Current non-Stripe parser/unmatched-route errors can still be HTML. Until the JSON error-handler fix is approved, inspect `Content-Type` before assuming every response is JSON.

## Store builder and public storefront

1. GET `/templates` and `/templates/{slug}` to preview available templates and block blueprints.
2. POST `/tenants/me/apply-template` with `template_slug` to replace current blocks. This is destructive to existing block customizations, so the UI should make the effect clear before submission.
3. Use owner `/blocks` endpoints to edit/reorder blocks and `/products` endpoints to manage products.
4. Use `/tenants/me` for branding/contact details and `/tenants/me/domain` for the domain mapping.
5. Public pages read `/public/tenant`, `/public/blocks` and `/public/products`, resolving the store with `?slug=...`, `X-Tenant-Slug` or `X-Tenant-Domain`.

Public blocks exclude hidden blocks. Public products exclude unavailable products. Lists currently do not implement general pagination parameters. Store domains are stored mappings; these routes do not provision DNS/TLS or prove domain ownership.

Do not use `has_seen_onboarding` as a reliable persisted completion flag yet; the audit identified a missing model attribute.

### Guest checkout and card payment — implemented

The customer storefront and owner dashboard have different APIs and authentication:

- **Storefront:** public catalog, order creation, then private guest payment/status using `X-Checkout-Token`. Buyers do not need an owner account.
- **Dashboard:** owner Bearer JWT, product/order management, sales history, wallet, US KYC, bank linking and withdrawals.

Follow [Storefront payments: flow and Postman walkthrough](storefront-payments.md) for complete requests and responses.

1. Generate and save one checkout UUID. POST `/public/orders?slug=your-store` with `Idempotency-Key`, buyer details, `payment_method: "card"` and product IDs/quantities. COD is also supported; the creation key is optional for COD.
2. Save `data.order.id`, `data.checkout.token` and expiry. Repeating identical creation with the same key returns the same order and token. A changed body with the same key returns 409. The token expires in 23 hours; keep it out of URLs/logs.
3. Tokenize the card with Stripe.js on the platform publishable key. Generate/save a separate payment-attempt UUID. POST `/public/orders/{id}/payment?slug=your-store` with `X-Checkout-Token`, `Idempotency-Key` and `{ "paymentMethodId": "pm_..." }`. The server calculates the amount; the buyer cannot supply a charge amount or merchant ID.
4. If `stripeStatus` is `requires_action`, use Stripe.js `confirmCardPayment(clientSecret)` to complete authentication, then poll status. A decline can use another pm_... with a deliberately new attempt key on the same order. A timeout must retain the original key and body.
5. GET the same payment URL with the checkout token. Show success when `paymentStatus` is `paid`. A POST response with HTTP 200 or Stripe succeeded alone is not local confirmation. Verified signed webhooks mark paid and add the merchant's `order_sale` wallet entry exactly once.
6. Dashboard GET `/orders/payments` shows latest 100 card sale payments; GET `/orders/{id}/payment` shows one. GET `/stripe/transactions` shows latest 100 ledger entries. GET `/stripe/payments` remains recharge history.

Send 1–100 distinct product IDs with positive integer quantities. Delivery/courier requires an address; pickup does not. Prices come from the database, delivery_fee is currently zero, and online payment is USD only (0.50–99999.00). No inventory quantity reservation is implemented. Unknown client tenant/price/status/total fields are ignored by request validation. Card/JazzCash/Easypaisa are not interchangeable: new checkout accepts card or cod only; other providers require their own integration.

Owner status flow remains pending → confirmed → preparing → out_for_delivery → delivered. Card orders need webhook-confirmed paid status before advancing. Paid/disputed card orders must be refunded/resolved before cancellation. Unpaid cancellation also cancels an existing Stripe intent. Delivered/cancelled orders are final. COD delivery marks paid locally but adds no Stripe funds because cash was collected outside Stripe.

Checkout creation: 20 attempts/IP/hour. Payment attempts: 20/IP/15 minutes. Handle Retry-After and avoid aggressive status polling. Expired historical orders without a checkout session cannot be paid through the new public endpoint. See the walkthrough for rollout and refund details.

## Store subscription access

See [the full subscription guide](subscription-billing.md) for the five billing endpoints, exact Postman bodies, Stripe Elements invoice payments, explicit portal setup and access rules. This paid platform billing is separate from buyer purchases and merchant wallets.

- Starter trial: 14 days, 25 products, workspace access, status `trialing`.
- Growth: $12/month, 250 products plus custom domains.
- Pro: $29/month, unlimited products plus analytics permission.

GET `/billing/plans` is public. Owners use `/billing/subscription` for `data.access` and limits. POST `/billing/checkout-session` with a stable Idempotency-Key and `{ "plan": "pro_monthly" }` or `growth_monthly`. Use data.clientSecret to initialize the existing Elements/PaymentElement dialog, then stripe.confirmPayment with redirect if_required and a billing return_url. data.amountCents is the actual invoice amount_due. Refresh backend subscription state after confirmation; the browser must never activate a plan itself. No purchase Checkout URL is returned. POST `/billing/portal-session` opens billing management for the authenticated store, with no body needed.

Replace Pro-only/legacy `trial` UI gates with `access.canUseWorkspace` and individual feature flags. Keep billing/account and wallet access outside the workspace gate. Expired trials, past_due, unpaid and ended subscriptions cannot manage the store; paid-period cancellation keeps access until the paid period ends. No payment-failure grace applies. Handle 403 `subscription_required` and `plan_product_limit_reached` as billing/limit errors, not JWT refresh failures. Product caps are enforced atomically by the backend; excess existing data after a downgrade is retained. Public catalog/status stays readable while new order/payment attempts require an enabled store.

## Media uploads

1. POST `/uploads/presign` with filename, contentType and purpose.
2. Upload the binary directly to Supabase using the returned signed URL/token; do not send binary JSON to the presign route.
3. Save the returned publicUrl as the media reference and retain the bucket-relative path for deletion.
4. POST `/uploads/delete` with that path, not a full public URL.

The configured Supabase hostname failed DNS resolution during audit, so the full live upload roundtrip remains blocked. Input validation and product-image cleanup/ownership also need the pending fixes. Identity/KYC documents must go through Stripe's verification upload mechanisms, not public storefront media storage.

## Stripe wallet integration

### Amounts and readiness

Requests use dollar amounts as decimal strings, for example `"50.00"`. Wallet/payment/withdrawal accounting uses integer USD cents. Divide cents by 100 only for display.

```js
const formatted = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD',
}).format(balanceCents / 100);
```

A wallet balance is not the same as Stripe available liquidity. Successful card payments can still be pending in Stripe. Do not tell users a withdrawal completed until the withdrawal status is completed.

### Idempotency

Create one key per deliberate new payment/bank/person/withdrawal operation:

```js
const requestKey = crypto.randomUUID();
```

Retain it in the UI's operation state. Retries must send the same key and same payload. A new click to intentionally create another transaction gets a new key. Never create a new key merely because a request timed out or returned an uncertain result.

### Optional dashboard wallet recharge

This route funds the owner wallet directly. It does not pay a buyer order; use the storefront payment routes above for purchases.

Tokenize with Stripe.js/Elements using the publishable key. Send the resulting `pm_...` identifier to:

```http
POST /api/v1/stripe/wallet/recharge
Authorization: Bearer <access JWT>
Idempotency-Key: <operation UUID>
Content-Type: application/json
```

```json
{
  "amount": "100.00",
  "paymentMethodId": "pm_REPLACE_WITH_STRIPE_METHOD"
}
```

The backend does not accept raw card numbers/CVC. Handle `stripeStatus: requires_action` through Stripe.js using the returned clientSecret. Never log that secret. A JSON success response alone is not wallet credit; poll `/stripe/payments` and `/stripe/wallet` until the verified webhook updates local state. Stop polling on terminal failure and back off when rate-limited.

Sandbox-only shortcuts are documented in Swagger and [stripe.md](stripe.md). `pm_card_bypassPending` adds test funds to Stripe available balance rather than pending balance.

### KYC and bank linking

PUT `/stripe/onboarding` uses ShopKit form data or supported Stripe account/person tokens. Initial creation requires a boolean `acceptTerms: true` after the user explicitly accepts the Stripe agreement. Later updates may use false without recording acceptance again. No client idempotency header is required for account onboarding. Keep businessType consistent on company updates.

Poll GET `/stripe/onboarding`; render requirements, errors and pending verification. `detailsSubmitted` or HTTP 200 does not imply payouts are enabled. Resolve the external bank requirement by tokenizing US/USD bank details with Stripe.js and POSTing only `btok_...` to `/stripe/bank-accounts` with a stable key.

Save the response's local UUID `data.id` for withdrawals. Do not send Stripe's `ba_...` identifier as `bankAccountId`. Additional company representatives use `/stripe/onboarding/persons` with real person tokens. Further identity/risk checks can require embedded Stripe components; the API cannot promise every future requirement is a plain form field.

### Withdrawal

POST `/stripe/withdrawals` with a stable key:

```json
{
  "amount": "50.00",
  "bankAccountId": "11111111-1111-4111-8111-111111111111"
}
```

The gross wallet reservation is $50.00; the 5% fee is $2.50 and the bank payout is $47.50. GET `/stripe/withdrawals` reports up to 100 recent records.

| State/code | Meaning and UI behavior |
| --- | --- |
| reserved | Wallet funds held; transfer confirmation is pending |
| processing | Transfer/payout underway; do not display bank-paid |
| completed | Stripe confirmed payout paid |
| failed / balance_insufficient | Definite pre-transfer rejection; full gross reservation released |
| payout_failed | Payout failed after transfer; funds remain reserved for existing-withdrawal retry |
| needs_review | Reconciliation required; do not create an automatic replacement |
| 409 withdrawal_already_completed | Existing completed-key replay; show existing record, no new debit |
| 409 idempotency_key_conflict | Same key used for different details; correct operation state |

Successful request/retry data includes `idempotencyReplayed`, `newWithdrawalCreated` and `message`. A completed replay returns `success: false`, code `withdrawal_already_completed` and the existing withdrawal metadata in data. These are intentional operation-state signals, not a reason to auto-generate a new key.

POST `/stripe/withdrawals/{id}/retry` has no body/key and resumes the existing record without another gross debit. Timeouts can leave funds reserved because Stripe might have accepted the operation. A payout error after a successful transfer must not be treated as money returned to the wallet.

Deleting the current default bank requires another default bank first; unresolved withdrawals also block deletion. Do not delete the whole Connect account when removing a bank.

### Webhooks and history

`/stripe/webhook` is a server-to-server signed Stripe endpoint. The frontend must never call it to credit funds or mark payouts complete. Refunds/disputes update wallet accounting through Stripe events; no ShopKit refund-creation endpoint is currently mounted.

`/stripe/payments` is recharge history; `/stripe/withdrawals` is withdrawal history. There is no unified transaction-history endpoint yet. Displaying a merged timeline requires combining these separate lists with their actual timestamps and statuses.

## Swagger workflow

1. Open `/api-docs/` on the same backend origin.
2. Execute login/register using sandbox credentials; the browser stores the refresh cookie.
3. Copy `data.accessToken` into Swagger's Authorize dialog as the raw JWT, without adding another `Bearer` prefix.
4. Use examples from the endpoint request sections. Generate new operation keys deliberately; static example keys are reused if you submit them unchanged.
5. Refresh from the same origin when needed; copy the new root-level accessToken back into Authorize. Swagger does not automatically replace its Bearer token from a refresh response.
6. Export `/api-docs/openapi.json` for Postman/client generation. Never put secret Stripe keys or real JWTs into the committed specification.

Swagger does not persist authorization across page reloads. It serves local assets and does not send the schema to a remote validator.

## Browser CORS configuration — implemented

Configure the backend environment, then restart it:

```dotenv
FRONTEND_URL=http://localhost:5173
CORS_ORIGINS=http://127.0.0.1:5173,https://preview.example.com
```

Use origins only: scheme, host and optional port. Do not include route paths, query strings, credentials or wildcards. A trailing slash is normalized. Production permits only configured cross-origin frontends. Development additionally permits localhost and 127.0.0.1 on ports 3000, 4173, 5000, 5173 and 5500; other ports/origins must be configured explicitly.

Preflight requests allow `Content-Type`, `Authorization`, `Idempotency-Key`, `X-Tenant-Slug` and `X-Tenant-Domain`. Supported methods are GET/POST/PUT/DELETE/PATCH/OPTIONS. OPTIONS returns 204 before controller execution and can be cached for 600 seconds. Responses expose `RateLimit`, `RateLimit-Policy` and `Retry-After` to the frontend.

Allowed responses reflect the exact origin, set `Access-Control-Allow-Credentials: true` and vary by Origin. Disallowed and opaque `Origin: null` requests receive HTTP 403 with code `cors_origin_denied` before reaching route handlers. A disallowed browser cannot read that error body because it also lacks CORS permission; inspect the Network panel/server response when diagnosing configuration.

Same-origin Swagger and No-Origin tools/webhooks remain usable, while the usual JWT/owner/signature checks still apply. CORS is a browser origin policy, not a replacement for authentication. Do not add `Cookie` or `Stripe-Signature` as frontend-controlled headers.

Continue to use `credentials: 'include'` for login/refresh/logout. The cookie remains `SameSite=Strict` and Secure in production. Use localhost consistently rather than mixing localhost and 127.0.0.1 for a cookie-based local flow. Separately hosted cross-site domains still need a deliberate deployment/cookie policy; CORS credentials do not override SameSite.

## Known integration blockers still awaiting approval

- Supabase connectivity and upload validation/cleanup need fixes.
- Non-Stripe JSON error handling, missing onboarding model field, Google-only password handling and product precision remain in the audit backlog.

See [endpoint-audit.md](endpoint-audit.md) and [remediation-log.md](remediation-log.md) for evidence and implementation details.

## Reliable operation verification and atomic builder saves

See [reliable-billing-and-draft-saves.md](reliable-billing-and-draft-saves.md) for the current additive APIs. After Elements confirmation, poll the owned /billing/operations/{id} with server backoff instead of waiting indefinitely on the store-wide snapshot. Workspace access still uses the canonical subscription flags.

The new /blocks/draft GET/PUT stores a separate unpublished draft using revision checks and idempotency. Replace the builder's sequential create/update/delete loop with one complete ordered batch. Omitted blocks are removed from the draft only; the existing single-block APIs still write live blocks. Do not mix those APIs into an atomic draft save. Stable clientId mappings, preserved page/name metadata, conflict examples, migration requirements and remaining limits are in the handoff.

## Offset pagination for infinite scroll

Supported GET paths: `/api/v1/orders`, `/api/v1/products`, `/api/v1/orders/payments`, `/api/v1/public/products`, `/api/v1/stripe/payments`, `/api/v1/stripe/transactions`, `/api/v1/stripe/withdrawals`, `/api/v1/stripe/bank-accounts`.

Enable with `?limit=5&offset=0`. Public products still require the existing tenant resolver input (for example `slug`). Authentication, ownership and subscription permissions are unchanged.

```json
{
  "success": true,
  "data": [],
  "error": null,
  "pagination": {
    "limit": 5,
    "offset": 0,
    "count": 5,
    "hasMore": true,
    "nextOffset": 5
  }
}
```

The `data` placeholder above represents five records. Append returned records and request the returned `nextOffset` when the scroll sentinel becomes visible. Allow one request at a time; retry a failed request at the same offset and deduplicate appended IDs. Stop when `hasMore` is false (`nextOffset` is null). Reset the list to offset zero when changing tenant or after mutations. Offset pagination can shift during concurrent inserts/deletes; it is not a snapshot. Responses deliberately omit total counts to avoid expensive count queries.

Passing either parameter enables pagination; omitted values default to limit 5 and offset 0. Limit must be 1–100 and offset 0–1,000,000, as decimal integers. Invalid/repeated parameters return HTTP 400 with code `invalid_pagination`. Stable ID tie-breakers apply to list ordering.

Omitting both parameters preserves legacy behavior: complete product/order lists and the existing 100-record financial history limits. Existing frontend analytics/customer calculations consume complete order lists: do not replace their input with a single paginated page. Infinite-scroll wiring is a frontend follow-up; this backend change alone does not reduce legacy requests.

Builder block lists and drafts remain complete documents. Stripe invoice history retains its existing Stripe cursor contract rather than mixing offset pagination into it. No migration is required.

## Product stock quantity

Owner and public product responses now include `stock`: a non-negative integer, or `null` for untracked/unknown quantities. Existing products initially have `null`. Create (`POST /api/v1/products`) and update (`PUT /api/v1/products/:id`) accept, for example, `{"stock": 150}` (include other required fields when creating). `0` means zero units; `null` clears tracking; omitting stock on update preserves its current value. Negative, fractional and values above 2147483647 return 400. `is_available` remains independent. This field is owner-maintained; orders do not reserve or deduct quantities automatically. Apply the product-stock migration using `npm run migrate` before starting the updated backend.

## Dashboard summary (database aggregates)

Use `GET /api/v1/dashboard/summary?range=month&month=2026-11&timezone=Asia%2FKarachi` with the usual owner Bearer token. The tenant comes exclusively from authentication and is checked against database ownership. Requires `canUseWorkspace`, matching the existing dashboard overview; it does not change the separate Pro analytics page policy. HTTP responses use `{success,data,error}` and `Cache-Control: no-store`.

The response has this structure (illustrative numbers; chart/calendar arrays contain every day):

```json
{
  "success": true,
  "data": {
    "period": {
      "range": "month", "timezone": "Asia/Karachi", "asOf": "2026-11-30T12:00:00.000Z",
      "startDate": "2026-11-01", "endDate": "2026-11-30", "previousStartDate": "2026-10-02", "days": 30, "month": "2026-11"
    },
    "totalRevenue": 1250.5, "totalOrders": 20, "paidOrders": 15,
    "averageOrderValue": 83.36666666666666, "fulfillmentRate": 75,
    "customers": 12, "returningCustomers": 5, "returningCustomerPercent": 42,
    "revenueChart": [{"date":"2026-11-01","revenue":100,"previousRevenue":80}],
    "ordersBreakdown": [{"status":"pending","count":5},{"status":"confirmed","count":0},{"status":"preparing","count":0},{"status":"out_for_delivery","count":0},{"status":"delivered","count":15},{"status":"cancelled","count":0}],
    "topProducts": [{"name":"Example product","revenue":500,"units":10,"productId":null,"description":null,"image":null}],
    "topCustomers": [{"name":"Example customer","orders":3,"revenue":250}],
    "calendar": {"month":"2026-11","days":[{"date":"2026-11-01","orders":2,"paidRevenue":100}]}
  },
  "error": null
}
```

Query contract:

- `range`: `week` (7 calendar days), `month` (rolling 30 days), `90days` (90 days), or `year` (year to date). Defaults to `month`. Existing frontend labels `Week`, `Month`, `Year`, `This year`, `Last 90 days` are also accepted.
- `timezone`: valid IANA time zone, default `UTC`. Send `Intl.DateTimeFormat().resolvedOptions().timeZone` to match the browser's previous local-date calculations, including daylight saving transitions.
- `month`: `YYYY-MM`, years 2000–2099. Defaults to current month in the requested time zone. It selects the calendar independently of the report range. Future calendar days are zero-filled; no future-created orders are counted.

Calculation rules preserve `src/lib/store-reports.ts` in the frontend:

- Date attribution uses order creation, not payment time. Include orders from local midnight on the start date through the request's `asOf` timestamp.
- Revenue sums complete `total_amount` (including delivery fees) only when the order's **current** `payment_status` is `paid`. Pending, failed, refunded and disputed orders contribute zero. This is the existing dashboard's paid-order measure, not a Stripe settlement/net-revenue report. Wallet and subscription payments are excluded.
- Total orders includes every status, fulfillment is delivered divided by all orders, rounded to one decimal. Average order value uses paid orders only. Empty stores return zeros rather than null/NaN.
- Customers group by nonempty phone, falling back to name. Count distinct groups in the selected range; this is not the registered-users/customer-table count. Returning customers have more than one order in that range. The latest order supplies each group's display name.
- Top products: four highest sums of paid order-item subtotals, grouped by product name (matching the frontend, including historical/deleted products). Also includes unit totals and current catalog details where available. Missing catalog entries have null IDs/images. Top customers: four groups ranked by paid order revenue, with all-status order count. Stable name/customer-key ordering resolves equal revenues.
- `revenueChart` includes every range day with zero fill; `previousRevenue` is the corresponding day in the preceding equal-length range. The frontend can map `revenue` to its chart's `desktop` field and `previousRevenue` to `mobile`.
- `ordersBreakdown` always includes all six statuses. Calendar includes every day of the selected month, all-status order counts and paid revenue, independent of the main range.

Frontend integration: replace the dashboard overview's `/orders` + `/products` report downloads with this one request. Display the explicit `totalOrders`; do not use `orders.length`. Use `calendar.days` to find the selected date rather than filtering individual orders. Format money/labels in the frontend. Use the previous response during refresh if desired and retry a failed request; no mutation or billing operation is performed. The Orders API remains unchanged for order browsing. This backend change does not modify the frontend project itself.

Errors: 400 `invalid_dashboard_query`; existing 401 authentication, 403 ownership/subscription and 429 rate-limit responses; 503 `dashboard_summary_unavailable` for query failures/timeouts (no internal SQL returned). Existing authorization/subscription availability errors also apply. No individual orders, order items, phone numbers, addresses, or payment identifiers are returned.

Deploy: run `npm run migrate` for `20261130000000-dashboard-aggregation-indexes.cjs`, then restart the backend. Indexes were applied to the configured development database. Queries use tenant-scoped SQL aggregates within a consistent repeatable-read snapshot and a five-second timeout per statement. Response size is bounded to at most 366 chart days, 31 calendar days, six statuses and four products/customers each. No cache is used, so refreshed summaries reflect current payment/status data. Index creation is concurrent; run the migration outside an enclosing transaction.

Verification: `node --test tests/dashboard.test.js tests/openapi.test.js`. To enable read-only seeded-data comparisons, set `DASHBOARD_READ_TEST_TENANT_ID` to an existing seeded tenant ID. The integration test compares all supported ranges with a complete-order reference calculation, verifies revenue/ranking/customer grouping, empty tenants, date buckets and response exclusions; it makes no payment or order mutations.
