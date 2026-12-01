# Frontend handoff: reliable billing verification and atomic builder drafts

Implemented 2026-11-17. Business base URL: `/api/v1`. Standard responses retain `{ success, data, error }`; error responses also include a stable `code` where specified. Owner calls require `Authorization: Bearer <access JWT>` and current database tenant ownership. No frontend-supplied tenant/customer/payment-success field grants access.

## Endpoints

| Method/path | Purpose | Access |
| --- | --- | --- |
| `GET /api/v1/billing/operations/{id}` | Read operation outcome and perform bounded, read-only Stripe reconciliation | Owner; available after workspace expiry |
| `GET /api/v1/billing/subscription` | Existing canonical subscription/access snapshot | Owner; unchanged |
| `POST /api/v1/billing/checkout-session` | Existing Elements subscription purchase/resume | Owner; unchanged body/header; additive operationId response |
| `GET /api/v1/billing/invoices` | Existing owned paid-invoice history | Owner; available after expiry/replacement |
| `GET /api/v1/billing/invoices/{id}` | Existing owned paid invoice | Owner; unchanged ownership rules |
| `GET /api/v1/blocks/draft` | Initialize/read private builder draft and revision | Owner with workspace access |
| `PUT /api/v1/blocks/draft` | Atomic full-draft save | Same access plus stable Idempotency-Key |

Existing single-block routes and response shapes remain compatible. They still operate on live/public blocks. New draft clients must load/save through the draft endpoints rather than mixing sequential live writes into a draft operation. This implementation does not add a publish endpoint.

## 1. Payment operation verification

### Identify the operation

The existing purchase request remains:

```http
POST /api/v1/billing/checkout-session
Authorization: Bearer <owner JWT>
Idempotency-Key: <saved operation UUID>
Content-Type: application/json
```

```json
{ "plan": "growth_monthly" }
```

Its Elements response retains subscriptionId, clientSecret, amountCents, currency, status, invoiceId, requiresPayment and replay fields. It now also returns **operationId**, a local UUID. Save it alongside the existing subscriptionId and key. Existing frontend clients with only a `sub_...` ID can use that ID directly in the new status path. A known legacy `cs_...` Checkout ID is also accepted. Keys/client secrets are not status URL parameters.

After Elements confirmation (including a processing result or authentication return), call:

```http
GET /api/v1/billing/operations/11111111-1111-4111-8111-111111111111
Authorization: Bearer <owner JWT>
```

Equivalent when only the subscription ID is available:

```http
GET /api/v1/billing/operations/sub_example
Authorization: Bearer <owner JWT>
```

Foreign valid identifiers return 404 before Stripe access. Bad identifier syntax returns 400 invalid_billing_operation. The endpoint does not consume the existing 50/hour upload/invoice management limiter.

### Example: payment processing

```json
{
  "success": true,
  "data": {
    "operationId": "11111111-1111-4111-8111-111111111111",
    "subscriptionId": "sub_example",
    "invoiceId": "in_example",
    "outcome": "pending",
    "reason": "payment_processing",
    "terminal": false,
    "canRetryPayment": false,
    "subscriptionStatus": "incomplete",
    "invoiceStatus": "open",
    "paymentStatus": "processing",
    "subscription": {
      "plan": "starter",
      "status": "trialing",
      "access": { "canUseWorkspace": true, "canUseAnalytics": false },
      "limits": { "products": 25 }
    },
    "checkedAt": "2026-11-17T08:00:00.000Z",
    "nextCheckAt": "2026-11-17T08:00:10.000Z",
    "pollAfterSeconds": 10,
    "synchronization": "synced"
  },
  "error": null
}
```

The subscription object above is abbreviated; the real response includes the complete existing canonical access snapshot. `synced` means the observed state was reconciled, not that a payment succeeded. No client secret, card data or invoice URL is returned by status checks.

### Outcomes and frontend actions

| outcome / reason | Meaning | Frontend action |
| --- | --- | --- |
| pending / payment_required | Existing invoice needs confirmation/payment method | Show/resume the same Elements operation |
| pending / payment_requires_action | Stripe requires interactive authentication | Continue Stripe confirmation; canRetryPayment is true |
| pending / payment_processing | Stripe is processing payment/capture | Wait; do not create or submit another purchase |
| pending / backend_sync_pending | Payment succeeded or invoice state is advancing, but confirmed invoice/subscription/access conditions are not all satisfied | Keep verification UI pending and poll with backoff |
| pending / verification_pending | No authoritative check has run yet, for example because another operation used the store cooldown | Wait until the recommended next check |
| completed / subscription_verified | Verified invoice/subscription state has produced current canonical access | Refresh/use the returned access snapshot; stop polling |
| unsuccessful / payment_failed | Stripe reports a failed current payment attempt | Stop automatic polling, display failure, let owner retry the same invoice; terminal is false and canRetryPayment true |
| unsuccessful / payment_canceled | Stripe PaymentIntent canceled | Stop; payment attempt is terminal |
| unsuccessful / subscription_canceled | Stripe subscription canceled | Stop; use explicit billing management or a deliberately new purchase operation when appropriate |
| unsuccessful / subscription_expired | Stripe incomplete_expired | Stop; deliberate new operation required |
| unsuccessful / checkout_expired | Stripe confirms legacy Checkout expired | Stop; no failure inferred from a local timer |
| unsuccessful / subscription_replaced | A newer operation/subscription supersedes this one | Stop polling the old operation; use the canonical current snapshot |
| unsuccessful / subscription_payment_failed | Subscription past_due/unpaid | Use explicit Manage billing; no payment-failure grace; terminal false |
| unsuccessful / subscription_paused | Subscription/payment collection paused | Explicit billing/support action; terminal false |
| unsuccessful / invoice_void | Invoice void | Stop; invoice is no longer payable |
| unsuccessful / invoice_uncollectible | Invoice written off | Stop and seek explicit billing action; manual review flagged |
| unsuccessful / plan_unavailable | Provider plan/quantity no longer matches configured entitlement rules | Stop and seek support; no paid access guessed; terminal false |
| pending / operation_unresolved | Lost creation/legacy state cannot be uniquely resolved in the bounded scan | Show pending review, not failed/successful; manualReviewRequired true |
| pending / another_subscription_active or subscription_conflict | Existing current subscription must not be overwritten by this operation | Explicit management/support; manualReviewRequired true |
| pending / reconciliation_unavailable | Provider/network read temporarily failed | Retain pending UI and honor exponential backoff |
| pending / billing_binding_mismatch or reconciliation_request_limit | Binding or bounded-complexity review required | Show pending support/retry guidance; do not create a replacement automatically |

Unsuccessful can describe a retryable **payment attempt** as well as a terminal operation. Use terminal/canRetryPayment and the reason together. After retrying a declined card in the existing Elements form, query again after nextCheckAt to avoid displaying an older cached failure. An elapsed UI/server timeout alone never marks payment failed, expires a subscription or grants access.

The returned subscription/access is always the authenticated store's **current** snapshot, which may belong to a newer subscription than the operation being queried. A replaced old paid invoice is still accessible through the existing owned invoice APIs. A pending new operation does not downgrade a valid existing paid subscription. Wallet funds and ledger entries are never changed by verification/reconciliation.

### Polling and bounds

- Start a status read after confirmation/return. Do not treat Stripe.js/browser success as entitlement proof.
- Honor positive pollAfterSeconds and Retry-After; also honor nextCheckAt before a deliberate new check after a failed attempt.
- Suggested UI backoff: 2 seconds initially if no server delay, then 5, 10, 15 and 30 seconds. Server delay takes precedence. Stop automatic polling for completed or unsuccessful outcomes; present the indicated user action.
- If review is required, show an unresolved/pending message with manual refresh/support rather than spinning indefinitely. A UI deadline may change the message, never the payment outcome or plan access.
- Route limit: 60 status requests/minute/store, plus the existing global request limiter. 429 code billing_status_rate_limited includes Retry-After.
- A durable store-wide and operation cooldown allows at most one reconciliation start per 10 seconds under normal operation, across application instances. Concurrent reads serialize on the tenant row and reuse cached state. Webhook changes/current access can still be reflected during a cooldown.
- Provider failures back off 10, 20, 40, 80, 160, then at most 300 seconds. Backoff survives process restarts.
- Each reconciliation permits at most eight Stripe **read** requests, each with 2500ms timeout and SDK network retries disabled. No resource creation/payment/confirmation/cancellation is called. Database lock/pool waits are additional.
- Recovery scans at most 100 subscriptions; default InvoicePayment lookup scans at most 10 payment records. Ambiguous/truncated results request review rather than unbounded scans or guesses.

`GET /billing/subscription` remains compatible and does not itself start reconciliation. Prefer the operation endpoint while verifying an individual payment, then use the snapshot normally. Use the existing subscription flags and limits for workspace/UI decisions.

### Reconciliation and webhook processing

Webhook signatures/raw-body verification remain unchanged. Both signed delivery and authenticated reconciliation call the same synchronizeSubscription business function under the tenant lock. Current Stripe subscription/latest invoice—not an incoming event's stale snapshot—determines access. Initial invoice and customer/tenant/operation bindings are checked. Old subscriptions do not replace newer valid subscriptions or resurrect after their replacement ends. Binding the historical operation remains possible so invoice ownership is retained.

Processed event IDs still deduplicate business application. A separate billing_webhook_deliveries table records delivery attempts, last attempt, processed time, safe error code/type and Stripe request ID; a processing failure rolls back business state, remains unprocessed, and returns HTTP 500 for Stripe retry. Successful/duplicate deliveries increment operational receipt counts without reapplying access. Tracking failures are logged without masking the original processing result.

Operator query (internal database access only):

```sql
SELECT event_id, event_type, attempts, last_attempt_at, processed_at,
       error_code, error_type, request_id
FROM billing_webhook_deliveries
WHERE processed_at IS NULL OR error_code IS NOT NULL
ORDER BY last_attempt_at DESC;

SELECT id, tenant_id, reconciled_at, reconcile_after,
       reconciliation_failures, reconciliation_error
FROM billing_checkouts
WHERE reconciliation_error IS NOT NULL;
```

Structured logs include event/operation IDs, safe codes, attempt counts and provider request IDs, without payment secrets, identity payloads or raw provider error messages. Use Stripe's event retry facility/current local listener after fixing processing configuration; do not invent client success events or delete event/operation mappings to force activation. Invoice visibility and wallet handling remain separate.

## 2. Atomic unpublished store-builder saves

### Initialize/read

```http
GET /api/v1/blocks/draft
Authorization: Bearer <owner JWT>
```

On first use, a transaction copies existing owned live blocks into a private revision-0 draft. Their IDs, flexible configuration, styles, animation, visibility and page/name configuration are retained. Each copied block initially has clientId equal to its existing UUID. The copy happens once; later legacy live edits do not silently replace the private draft or change its revision.

```json
{
  "success": true,
  "data": {
    "revision": 0,
    "blocks": [],
    "pageMetadata": {},
    "updatedAt": "2026-11-17T08:00:00.000Z",
    "published": false
  },
  "error": null
}
```

### Save the complete ordered draft

```http
PUT /api/v1/blocks/draft
Authorization: Bearer <owner JWT>
Content-Type: application/json
Idempotency-Key: builder-save-11111111-1111-4111-8111-111111111111
```

```json
{
  "revision": 0,
  "blocks": [
    {
      "clientId": "hero-home",
      "type": "hero",
      "config": {
        "_builderName": "Welcome banner",
        "_builderPage": "Home page",
        "title": "Welcome"
      },
      "styles": { "widthPercent": 100 },
      "animation": { "type": "fadeIn", "duration": 600 },
      "is_visible": true
    },
    {
      "clientId": "cta-about",
      "type": "cta",
      "config": { "_builderName": "Contact action", "_builderPage": "About" }
    }
  ],
  "pageMetadata": { "pages": ["Home page", "About", "Empty page"], "activePage": "Home page" }
}
```

Use a stable clientId per editor element: 1–100 letters/digits/hyphens/underscores, beginning with a letter/digit. New elements need a supported type: hero, products, about, testimonials, contact, footer, gallery or cta. Additional visual builder types can retain the existing config._builderType mapping. Element names live in config._builderName (or other existing flexible config), not a new name column.

Existing blocks may include their returned id. An ID must be owned by this draft/store or match the deterministic new-block UUID derived from this store/clientId. Do not copy IDs from another store or change stable clientIds to rename elements—rename config._builderName instead. The server assigns tenant-namespaced UUIDs for new elements and persists them in the canonical draft; the same clientId remains stable even on retries/undo after deletion.

Example response (blocks abbreviated for clarity):

```json
{
  "success": true,
  "data": {
    "draft": {
      "revision": 1,
      "blocks": [
        { "id": "11111111-1111-5111-8111-111111111111", "clientId": "hero-home", "type": "hero", "position": 0, "config": { "_builderName": "Welcome banner", "_builderPage": "Home page", "title": "Welcome" }, "styles": { "widthPercent": 100 }, "animation": { "type": "fadeIn", "duration": 600, "delay": 0 }, "is_visible": true },
        { "id": "22222222-2222-5222-8222-222222222222", "clientId": "cta-about", "type": "cta", "position": 1, "config": { "_builderName": "Contact action", "_builderPage": "About" }, "styles": {}, "animation": { "type": "fadeIn", "duration": 600, "delay": 0 }, "is_visible": true }
      ],
      "pageMetadata": { "pages": ["Home page", "About", "Empty page"], "activePage": "Home page" },
      "updatedAt": "2026-11-17T08:00:01.000Z",
      "published": false
    },
    "savedRevision": 1,
    "idMap": {
      "hero-home": "11111111-1111-5111-8111-111111111111",
      "cta-about": "22222222-2222-5222-8222-222222222222"
    },
    "idempotencyReplayed": false
  },
  "error": null
}
```

IDs in this example are placeholders. Use the returned IDs/mappings. The server treats the array as the complete draft membership and order:

- Omitted blocks are removed from the **draft only**. `blocks: []` clears it. No live Block row is deleted or created by this endpoint.
- Array order becomes consecutive positions 0..n-1. If position is supplied it must match its index. Duplicate client IDs or persisted IDs are rejected.
- Existing omitted config/styles/animation fields and visibility are preserved. Supplied JSON objects merge recursively; arrays/scalars/nested null values replace. Empty patch objects preserve values. To clear page lists use pages: []; to clear individual optional values set them to null. Send complete nested arrays when replacing them.
- pageMetadata merges using the same rules and retains empty pages. config._builderPage stays on each block, preserving the existing page grouping convention.
- All blocks are validated before any draft update. Draft revision, full canonical snapshot and idempotency receipt commit together or all roll back.
- Saving is not publishing. Public storefront/catalog still reads live Block records. There is no publish endpoint or silent draft-to-live promotion in this change.

### Revision and idempotency rules

Save the last canonical revision as the next request's revision. Generate/persist one key and exact body before submitting a deliberate save. Disable overlapping saves in one editor tab. Retry a lost/uncertain response with the **same key/body/revision**; do not regenerate block IDs or issue sequential create requests.

Same key/body never reapplies mutations or increments revision again. Different JSON key ordering is normalized; block/array order still matters. Reusing a key with a changed payload returns:

```json
{ "success": false, "data": null, "error": "Idempotency key was used for a different draft payload", "code": "idempotency_key_conflict" }
```

A new key with a stale revision returns HTTP 409:

```json
{
  "success": false,
  "data": { "currentRevision": 2 },
  "error": "Draft changed. Fetch the current draft and merge before saving with a new operation key.",
  "code": "draft_revision_conflict"
}
```

Fetch the current draft, preserve the user's unsaved work separately, merge deliberately, then send the new revision and a **new** key. Do not blindly retry the old payload with an updated revision.

If another save committed after an operation whose response was lost, replay returns the **latest canonical draft**, the original savedRevision and the original idMap with idempotencyReplayed true. For example savedRevision 1 with draft.revision 2 means the original save succeeded and a newer draft exists. Do not restore revision-1 content over revision 2. Receipt storage keeps only the fingerprint/revision/mapping, not an unbounded history of full content snapshots.

### Limits and errors

- Maximum 200 blocks/save, 256 KiB HTTP JSON and serialized draft contents, 40 nested JSON levels. The final merged draft is checked too; small patches cannot grow it beyond the limit.
- Save rate: 30/minute/store/process, plus existing global limits. 429 draft_save_rate_limited includes Retry-After.
- revision is a nonnegative integer; the next save must use the returned canonical revision. Header keys require 8–100 letters/digits/hyphens/underscores.
- 400: invalid_draft, invalid_draft_json, invalid_draft_order, duplicate_draft_block, draft_client_id_conflict, draft_block_type_required, draft_too_complex, idempotency_key_required.
- 403: store_owner_required, subscription_required, draft_block_not_owned. No foreign block data is returned.
- 409: idempotency_key_conflict or draft_revision_conflict.
- 413: draft_payload_too_large. No partial save is applied.
- 500: draft_save_failed. Retry the same key/body for an uncertain outcome.

Request/schema validation is strict for the new batch endpoint; existing single-block validation/conventions are unchanged. Current workspace access is rechecked inside the write transaction. Client IDs/ordering and metadata must be maintained across editor reloads using the canonical response.

## Migration, tests and remaining limits

Migration: `20261117000000-billing-reconciliation-and-builder-drafts.cjs`.

It adds durable reconciliation/cache/error fields to existing tenant/checkout records and creates billing_webhook_deliveries, store_drafts and store_draft_saves. It does not create Stripe resources, rewrite customer subscription plans/statuses or alter wallet balances. Existing drafts are initialized lazily from live blocks, not bulk-published. Deploy/apply the migration before running the new code:

```bash
npm run migrate
npm run docs:generate
```

Swagger: `/api-docs/`; live JSON: `/api-docs/openapi.json`; generated export: docs/openapi.json.

Run the new suite only against the exact disposable database name:

```bash
RELIABILITY_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_reliability_test npm run test:reliability
npm run test:docs
```

This suite resets model tables in that test database. Existing authorization/billing/checkout/wallet/refresh suites also need their documented disposable database URLs. Tests use mocked Stripe reads/mutation traps, real PostgreSQL transactions and raw-body signature verification. No real payments are created and no customer Stripe subscriptions are changed during verification.

Remaining limits:

- Reconciliation is authenticated/on-demand; there is no background repair scheduler. Unknown/ambiguous operations need operator review. Never repair them by creating a new payment or deleting bindings automatically.
- Application request rate limits are per-process, while the provider reconciliation cooldown is enforced durably across instances. A shared rate-limit store can be configured separately for large multi-instance deployments.
- Database failures cannot persist a new cooldown; requests fail safely and existing request limits still apply. Provider request bounds do not include database lock/pool waits.
- Idempotency receipts are retained; no automatic key reuse/expiry or pruning job is introduced. Monitor storage and preserve key safety if adding retention later.
- Private drafts are independent of live legacy edits after their first copy. Frontend adoption is required to replace the current sequential save loop; no frontend rewrite or publish feature is included in this backend task.

### Verification results

All **103** regression cases across ten backend test files passed, with zero skipped. The new reliability suite contributes 21 cases including its parent suite. Checks include mocked missing/delayed/duplicate/out-of-order Stripe events, payment processing/failure/action/cancellation/expiry, old-subscription non-reactivation after a replacement ends, concurrent/cooled-down polling, transient failure backoff, failed webhook retry receipts, owned historical paid invoices, tenant isolation, atomic draft rollback, lost-response replay, hash/revision conflicts, nested configuration retention, block order/deletion, stable mappings, HTTP body/rate limits, and the actual additive migration. Swagger validation, generated export freshness and registered-route coverage passed.

The migration was applied to the development database on 2026-11-17 after tests. This was an additive schema deployment; no real payments were created and no customer Stripe subscriptions were changed. No live customer operation status endpoint was invoked during testing. Existing publishing/discount/inventory/upload behavior was not expanded.
