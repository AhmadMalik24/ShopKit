# Embedded store subscription payments

## Plans and entitlement policy

| Plan | Price | Products | Features |
| --- | --- | --- | --- |
| `starter_trial` | Free for 14 days | 25 | Products, orders, customers, store settings/workspace |
| `growth_monthly` | USD $12/month | 250 | Starter features plus custom domains |
| `pro_monthly` | USD $29/month | Unlimited | Growth features plus analytics permission |

Starter starts at registration, including Google registration. The canonical status is `trialing`. Starting an unpaid upgrade does not grant paid access or revoke the remaining original Starter trial; the trial's clock never resets. Billing/account and merchant wallet routes remain available after workspace access expires. Existing products/orders are retained. No payment-failure grace applies: past_due, unpaid, paused, incomplete and ended paid subscriptions do not grant workspace access. Period-end cancellation retains access through the verified paid period; local time checks enforce expiry even if a final webhook is delayed.

The flags authorize existing modules; they do not create an analytics reporting engine or customer CRUD module. New endpoints must use the exported feature guard.

## Current purchase flow: Elements and PaymentElement

The existing route name is retained, but **POST /billing/checkout-session no longer creates hosted Checkout or returns a URL**. It creates/resumes a Stripe subscription and returns its initial invoice's client secret for the frontend's themed Elements dialog.

1. Frontend reads `GET /billing/plans` and authenticated `GET /billing/subscription`.
2. Owner chooses Growth/Pro. Frontend saves a new operation UUID and posts `{ "plan": "growth_monthly" }` or `pro_monthly` with `Idempotency-Key`.
3. Backend derives the store/owner, reuses its billing customer, selects the configured recurring Price and reconciles any legacy hosted attempts. No browser-supplied tenant, customer, amount, Price ID or redirect URL controls the operation.
4. Backend creates a subscription with `payment_behavior: default_incomplete`, `collection_method: charge_automatically`, `payment_settings.save_default_payment_method: on_subscription`, and `expand: ['latest_invoice.confirmation_secret']`.
5. Backend persists subscription/customer/invoice bindings before returning the invoice clientSecret. It never creates an unrelated one-time PaymentIntent. `amountCents` comes from **invoice.amount_due**, including adjustments, credits or discounts, rather than assuming the catalog amount.
6. Frontend initializes its existing Elements + PaymentElement using that secret and calls `stripe.confirmPayment` with `redirect: 'if_required'`. Ordinary card payments stay in the dialog; some methods/authentication can redirect.
7. Frontend refreshes `/billing/subscription`. Verified signed invoice/subscription webhooks and authenticated server-side reconciliation update paid entitlement; the frontend never sets Pro locally.
8. Existing subscribers explicitly choose **Manage billing** to open the customer portal for cards, invoices, plan changes/proration or cancellation. Selecting a purchase plan does not automatically open the portal or change an active subscription.

Subscription API requests are explicitly pinned to **2026-08-26.dahlia**, matching the installed SDK's existing default. The current response path is `latest_invoice.confirmation_secret.client_secret`. No unsupported legacy expansion is requested. The helper can also read `payment_intent.client_secret` if an already-expanded older invoice object is provided, but changing the pinned version requires contract/regression validation.

## API and Postman

Set `baseUrl=http://localhost:3000/api/v1` and `accessToken` from owner login. Paid requests require current store ownership in the database, not just JWT claims.

### Available plans

```http
GET {{baseUrl}}/billing/plans
```

Public. Returns plans with identifiers, integer amountCents, currency, interval, limits/features and availability, plus `trialWorkspaceAccess: true` and `paymentFailureGraceDays: 0`. Starter has a null recurring interval because it is a local trial. Configured Stripe prices are validated against the published amounts/currency/monthly interval.

### Create or resume payment

```http
POST {{baseUrl}}/billing/checkout-session
Authorization: Bearer {{accessToken}}
Content-Type: application/json
Idempotency-Key: {{billingPaymentKey}}
```

```json
{ "plan": "growth_monthly" }
```

Generate/save one UUID as `billingPaymentKey` before the operation. Do not regenerate it in every Postman pre-request run. The body accepts only the plan contract; unknown request fields are stripped and never used as prices, totals, customers, ownership or return URLs.

Example pending response:

```json
{
  "success": true,
  "data": {
    "subscriptionId": "sub_example",
    "status": "incomplete",
    "clientSecret": "pi_example_secret_example",
    "amountCents": 1200,
    "currency": "usd",
    "invoiceId": "in_example",
    "requiresPayment": true,
    "idempotencyReplayed": false
  },
  "error": null
}
```

Responses use `Cache-Control: no-store`. The client secret is private: never put it in logs, analytics, screenshots, public storage or ordinary query parameters. No hosted `url`/`sessionId` is returned. Status is the current Stripe subscription status, not proof of locally enabled plan access.

Retries reuse the pending subscription and the same first invoice/secret. A deliberately different key on the same pending plan also resumes it; that key is persistently bound to the original operation, so a later retry cannot restart an ended operation. A conflicting plan under an already-used key returns `idempotency_key_conflict`. A different requested plan while another incomplete subscription exists returns `billing_subscription_in_progress`.

A credit-adjusted, zero-due paid invoice may return `amountCents: 0`, `clientSecret: null`, `requiresPayment: false`. Do not initialize Payment Element without a secret; refresh backend subscription state and wait for verified access. A missing secret on an unpaid open invoice returns retryable `billing_payment_not_ready` while retaining the known subscription/invoice identifiers.

An active/trialing/past_due existing subscription returns HTTP 409 `subscription_already_exists`, with instructions to select Manage billing. The purchase endpoint does not perform an implicit upgrade/downgrade, proration or portal redirect. Those changes remain explicit portal actions using its configured proration/invoice policy.

Postman can verify creation/resume, amounts and access. The frontend handles interactive Payment Element confirmation. Test cards and authentication belong to Stripe test mode; the backend does not accept raw card details or wallet `pm_`/bank `btok_` fields on this subscription route.

### Subscription and permissions

```http
GET {{baseUrl}}/billing/subscription
Authorization: Bearer {{accessToken}}
```

Example after verified Pro activation:

```json
{
  "success": true,
  "data": {
    "plan": "pro",
    "status": "active",
    "stripeCustomerId": "cus_example",
    "stripeSubscriptionId": "sub_example",
    "stripePriceId": "price_example",
    "currentPeriodEnd": "2026-12-16T12:00:00.000Z",
    "trialEndsAt": null,
    "cancelAtPeriodEnd": false,
    "paymentFailedAt": null,
    "graceEndsAt": null,
    "access": {
      "canUseWorkspace": true,
      "canManageProducts": true,
      "canManageOrders": true,
      "canManageCustomers": true,
      "canManageStoreSettings": true,
      "canAcceptOrders": true,
      "canUseCustomDomain": true,
      "canUseAnalytics": true,
      "canManageAccount": true
    },
    "limits": { "products": null }
  },
  "error": null
}
```

Canonical statuses include trialing, active, past_due, unpaid, canceled, incomplete, incomplete_expired and paused. Expired local Starter trials report canceled. During an initial unpaid upgrade, `/billing/subscription` may still report the original Starter trial while the purchase response reports the Stripe subscription as incomplete. Paid access requires signed verification, paid current invoice, recognized price/quantity and an unexpired paid period. Always gate UI by access flags, not a Pro-only status check.

### Explicit customer portal

```http
POST {{baseUrl}}/billing/portal-session
Authorization: Bearer {{accessToken}}
```

No body. Returns a private short-lived `data.url`. Open it only from the owner's explicit Manage billing action. Portal handles payment methods, invoice history, configured paid-plan changes/proration and period-end cancellation. A missing billing customer returns 409 `billing_customer_missing`; an expired workspace does not itself block the portal.

### Signed webhooks

```http
POST {{baseUrl}}/billing/webhook
Stripe-Signature: <generated by Stripe>
Content-Type: application/json
```

Server-to-server only, mounted before JSON parsing. Invalid signatures return 400; processing failures return 500 for retries; success/ignored events return `{ "received": true }`. Do not fabricate frontend activation events.

Subscribe the platform destination to `invoice.paid`, `invoice.payment_failed`, `customer.subscription.created/updated/deleted/paused/resumed`, and legacy `checkout.session.completed` while migrating hosted operations. Current subscription/latest invoice is retrieved inside the tenant lock. Event IDs deduplicate delivery; stale failures cannot undo later payment, and ended old subscriptions cannot replace newer subscriptions. Connected-account billing events and unrelated platform invoices are ignored.

The existing `/stripe/webhook` also dispatches billing events through this processor, preserving one local listener:

```bash
npm run stripe:listen
```

Configure its current secret as STRIPE_WEBHOOK_SECRET and restart. A separate billing destination/listener may use STRIPE_BILLING_WEBHOOK_SECRET; it falls back to STRIPE_WEBHOOK_SECRET. Production destinations need their own production signing secrets. Webhook processing and feature enforcement stay independent of the frontend confirmation result.

## Frontend configuration and confirmation

In the **frontend** `.env.local`:

```dotenv
NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...
```

It must match the backend secret key's Stripe account/mode. Restart the frontend after environment changes. Keep secret keys, recurring Price IDs and webhook secrets on the backend. The frontend at /home/ahmadmalik/shopkit was checked: its publishable key already matches the backend. Unused legacy secret/Price ID settings were removed from that frontend environment; the backend retains them.

Use the returned secret in the existing themed dialog:

```tsx
const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY!);
// After the authenticated POST returns data.clientSecret:
<Elements stripe={stripePromise} options={{ clientSecret: payment.clientSecret }}>
  <ExistingThemedPaymentForm />
</Elements>
```

Inside that form:

```ts
const result = await stripe.confirmPayment({
  elements,
  redirect: 'if_required',
  confirmParams: { return_url: `${window.location.origin}/dashboard/billing` },
});
if (result.error) {
  // Show the Stripe error in the dialog; keep the same subscription operation.
} else {
  // Refresh GET /billing/subscription. Never grant access locally.
}
```

Keep one Elements instance per client secret; a resume returns the same invoice. A decline retries that invoice/payment within the form. After a browser authentication return, refresh backend state again. Do not assume every payment is synchronous. Keep billing/account navigation outside the workspace gate and refetch subscription data after a 403 `subscription_required`; that error is not a JWT refresh failure.

## Backend configuration and separation

```dotenv
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PRICE_GROWTH_MONTHLY=price_...
STRIPE_PRICE_PRO_MONTHLY=price_...
STRIPE_BILLING_PORTAL_CONFIGURATION=bpc_...
FRONTEND_URL=http://localhost:3001
BILLING_RETURN_URL=http://localhost:3001/dashboard/billing
STRIPE_BILLING_WEBHOOK_SECRET=whsec_...
```

Active recurring monthly USD licensed prices must have interval_count 1 and unit amounts 1200/2900. Price IDs must be distinct. `npm run billing:setup -- --write-env` remains a sandbox-only command for creating/validating these prices and a restricted portal, then saving resource IDs in the ignored backend .env. Production resources must be configured explicitly. The portal's default setup uses period-end cancellation and explicit plan changes with immediate invoice/proration.

FRONTEND_URL/BILLING_RETURN_URL configure the explicit portal return. BILLING_SUCCESS_URL/BILLING_CANCEL_URL are legacy hosted/setup compatibility values; new subscription purchases do not create hosted sessions or depend on success/cancel URLs. Return URLs for frontend authentication belong in `stripe.confirmPayment`. The backend does not accept browser-selected billing resource IDs.

Subscription fees are store-owner payments to ShopKit. They never credit/debit merchant wallet balances, create wallet entries/order payments, pay buyer orders or fund withdrawals. Tenant billing customers are distinct from Connect accounts and the wallet table's legacy customer column. Wallet/withdrawal/KYC access remains available under its existing ownership rules even when platform subscription access is restricted.

## Access enforcement and data retention

Products, orders, blocks, uploads and store-setting edits require corresponding subscription flags. Custom-domain assignment requires Growth/Pro. Product creation locks/counts/inserts in one transaction; unavailable products count too. Downgrades retain excess products and block additional creates at the cap. Public catalog/private status remain readable; new public orders/payments require an enabled store. Identity/account reads, owned store read, billing and merchant funds stay available. Future analytics/customer endpoints must use their feature guards.

403 `subscription_required` means restricted feature access. `plan_product_limit_reached` means the current cap. 503 `subscription_verification_unavailable` means temporary verification failure and never grants access. Trial days/product limits default to agreed values and are backend commercial configuration; no payment-failure grace is implemented.

## Legacy reconciliation, retries and migration

Migration `20261116040000-elements-subscription-payments.cjs` marks existing billing attempts as hosted and adds flow, subscription/invoice binding, provider-attempt start time and retry-key aliases. Historical rows are retained. New code explicitly writes elements attempts. Apply migrations before enabling the new response, and stop serving the old hosted-purchase implementation during rollout.

Before a new Elements purchase:

- Known open hosted sessions are expired through Stripe and checked again. Completion racing expiration is re-read; its subscription is adopted/rejected according to actual state, never duplicated.
- A completed hosted subscription awaiting its first payment can resume the same invoice in Elements. Already-active subscriptions require Manage billing.
- A hosted attempt missing its Stripe session ID can be recovered from Stripe's customer session list when metadata matches. A missing result is not proof of failure: uncertain legacy requests return billing_needs_review until an operator reconciles them.
- Same/different retry keys bind to one pending subscription/invoice. Keys for an ended operation cannot create a replacement subscription; deliberate replacement needs a new operation key.
- Customer uncertainty clocks and operation/customer bindings commit before billable subscription creation. Even a later SQL rollback can recover the original durable operation and provider key. Known Stripe IDs/local attempts also survive uncertain API responses when the transaction can commit. Stable provider keys protect retry after a lost response. A subscription creation with no known result beyond the 23-hour idempotency safety window fails closed for reconciliation; it is not recreated blindly.

There is no automatic destructive reconciliation job. Operators must inspect real Stripe customers/subscriptions/sessions and local attempts before repairing uncertain bindings. Do not delete financial mappings or roll back the schema after accepting real subscriptions without reconciliation.

The prior billing migration normalized trial → trialing, cancelled → canceled, suspended → unpaid. Original trials expire from original creation, not migration day. Existing unverified active labels do not imply paid access. New subscription/customer mapping cannot inherit another ended subscription's paid-through verification. The existing billing event flow continues to control activation, renewal, failure and cancellation.

## Verification

```bash
BILLING_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_billing_test npm run test:billing
npm run test:docs
```

Only the exact named disposable database is allowed; setup resets its model tables. Automated tests use real PostgreSQL transactions, mocked provider state and actual raw-body signature verification. They cover concurrent/resumed creation, stable lost-response recovery, invoice adjustments/zero due, missing secret recovery, persisted IDs, legacy expiration/completion races, pending-trial retention, no browser activation, renewal/failure/cancellation, stale subscriptions, authentication/tenant isolation, cap concurrency, migration preservation, wallet separation and Swagger contract.

References: [Stripe Elements subscription integration](https://docs.stripe.com/billing/subscriptions/build-subscriptions?payment-ui=elements&api-integration=paymentintents), [subscription webhooks](https://docs.stripe.com/billing/subscriptions/webhooks), [explicit customer portal](https://docs.stripe.com/customer-management/integrate-customer-portal).

### Results for the Elements change (2026-11-16)

74 backend cases passed across eight suites with no skips; the billing suite has 19 passing cases including its parent. A real sandbox $12 initial invoice returned the pinned API confirmation secret and reused the same subscription/invoice/secret across original and different retry keys. Local plan stayed Starter before payment. A real open $29 hosted Checkout was expired before the same operation moved to Elements; exactly one live incomplete subscription existed. All unpaid audit subscriptions were canceled and no wallet entries were created. Interactive browser payment/3DS/renewal remains an acceptance check rather than a claimed result of these creation tests.

The Next.js frontend's 11 tests and TypeScript check passed. Pending mappings can resume the existing themed form, zero-due/already-paid invoices refresh backend state without mounting Elements, and ended-operation error codes allow a deliberate new operation. Adjusted invoice totals are labeled due today rather than incorrectly advertised as the monthly recurring price.

The running Next.js proxy on port 3001 was also exercised against the real sandbox: the authenticated purchase returned an invoice secret, retained the same invoice on retries, kept the local plan Starter before payment and created no wallet entries. Its unpaid audit subscription was canceled afterward. The explicit local portal return now targets http://localhost:3001/dashboard/billing.

Frontend lint could not run with the repository's existing Next/ESLint dependency/configuration mismatch (Next 16 with eslint-config-next 15; the normal config fails module resolution). The dependency versions were left unchanged. Frontend validation above refers to the 11 passing tests and the successful TypeScript no-emit check, not a passing lint run.

## Operation verification follow-up (2026-11-17)

Use GET /api/v1/billing/operations/{operationId-or-subscriptionId} while waiting for Elements payment verification. It reports processing, synchronization pending, completed and unsuccessful/replaced/expired states, and can reconcile missing webhooks through bounded authoritative Stripe reads using the same entitlement rules. Existing GET /billing/subscription stays compatible. See [the exact polling, error and reconciliation handoff](reliable-billing-and-draft-saves.md). No status check creates or modifies a Stripe resource.
