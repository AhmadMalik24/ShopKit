# Stripe route test results — 16 November 2026

Tests used the running local backend, configured Stripe test keys, real Stripe sandbox API calls, and the CLI webhook listener. A separate `Stripe E2E Test` store was created. Existing stores and their balances were not modified.

| Check | Result |
| --- | --- |
| Register test store and log in | Passed |
| Reject unauthenticated wallet access | Passed |
| Initial wallet balance | Passed — zero |
| Missing recharge idempotency header | Passed — HTTP 400 |
| Fractional-cent recharge | Passed — HTTP 400 |
| $10 recharge using pm_card_visa | Passed — Stripe succeeded |
| Actual success webhook | Passed — exactly 1,000 cents credited |
| Repeat recharge with same key | Passed — same PaymentIntent, no extra credit |
| Changed amount with same key | Passed — HTTP 409 |
| Payment history | Passed — completed payment recorded |
| Declined $5 test payment | Passed — requires_payment_method, no wallet credit |
| Two $1 test refunds | Passed — webhook accounting, final balance 800 cents |
| Refund history | Passed — cumulative refunded cents recorded |
| KYC without consent | Passed — rejected before account creation |
| Bank and withdrawal history | Passed |
| Bank link before onboarding | Passed — rejected |
| Withdrawal before onboarding | Passed — rejected without wallet debit |
| Unknown withdrawal retry / bank deletion | Passed — HTTP 404 |
| Person submission before account setup | Passed — rejected |
| KYC account creation / successful bank link / transfer / payout | Blocked by sandbox Connect setup |

## Findings and changes

The original onboarding request omitted contact email and used Accounts v1 creation. Stripe rejected the legacy creation endpoint and directed the integration to Accounts v2. Creation now uses Accounts v2 and the current store owner's email. Existing account updates and bank operations use Stripe's supported v1 interoperability.

The real v2 request returned `non_connect_platform_accounts_v2_access_blocked`: Connect/Accounts v2 is not enabled for this sandbox. The route now reports HTTP 503 with an actionable setup message and Stripe request ID. It no longer tells onboarding callers to supply an unused idempotency header. Error logs contain operation identifiers rather than KYC payloads or secrets.

Enable Connect in the Stripe Dashboard for the configured sandbox to continue successful KYC, bank linking and withdrawal testing. Those paths have not been validated against real Stripe successfully yet.

## Regression coverage

All four Node test cases passed with the isolated PostgreSQL database, including the actual new migration and rollback. Stripe network calls in that suite are mocked. Checks cover money precision, US defaults, safe error responses, concurrent/repeated webhook accounting, tenant separation, withdrawal idempotency, refunds, signature verification, and v2 creation with contact email.

The separate sandbox test store remains for inspection, with an $8 test wallet balance. No live money moved. During the longer test run an access token expired; follow-up tests used refreshed test-owner credentials rather than treating the resulting HTTP 401 responses as payment failures.

## Storefront sale-to-withdrawal verification (2026-11-16)

Dedicated audit store only, using real sandbox Stripe events through the existing signed CLI webhook path:

| Step | Outcome |
| --- | --- |
| Baseline wallet | 50 cents |
| Create $2 card order | Unpaid order and private checkout session |
| Confirm sandbox payment | Stripe succeeded, API local status still pending |
| Signed payment success webhook | Order paid; wallet 250 cents; one order_sale entry |
| Same and different attempt-key retries | No duplicate charge or credit |
| Stripe $0.50 refund + signed webhook | Wallet 200 cents; refundedCents 50 |
| $1 withdrawal | Gross debit 100 cents; net payout 95 cents |
| Signed connected payout.paid | Withdrawal completed; wallet 100 cents |

Automated regression verification: 55 cases passed, zero skipped. See [storefront-payments.md](storefront-payments.md) for requests, accounting policy, migration/rollout limits and exact disposable test database configuration.
