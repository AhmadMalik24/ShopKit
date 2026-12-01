# Stripe wallet and US Connect onboarding

ShopKit provides tenant-owned USD wallets for store owners. Guest storefront card purchases now credit that wallet after verified Stripe success, alongside optional owner wallet recharges. Owners withdraw through US Connect accounts and linked banks. Recurring store subscriptions are implemented separately through /billing; see [subscription-billing.md](subscription-billing.md). They do not affect wallet accounting. This repository contains the backend; the frontend calls these APIs and uses Stripe.js for tokenization/authentication. See [the full storefront payment flow and Postman walkthrough](storefront-payments.md) for buyer checkout and dashboard sales/ledger routes.

## Configuration and startup

Add these values to your existing `.env` (never commit secrets):

```dotenv
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
# Production Connect event destination, if separate:
STRIPE_CONNECT_WEBHOOK_SECRET=whsec_...
```

US account country and USD currency are enforced. Enable Connect platform setup in the same Stripe sandbox as the API keys before onboarding: https://dashboard.stripe.com/settings/connect/platform-setup. Account creation uses Accounts v2 with the store owner contact email, merchant/recipient configurations and no Stripe Dashboard. The existing Accounts v1 APIs remain in use for KYC updates, external banks and account status because Stripe supports interoperability. The real business must be eligible for US onboarding; selecting US does not change business eligibility. A sandbox without Connect returns HTTP 503 with code non_connect_platform_accounts_v2_access_blocked.

```bash
npm run migrate
npm run dev
```

In another terminal, use the installed Stripe CLI:

```bash
stripe login
npm run stripe:listen
```

Copy the listener's `whsec_...` into `.env`, then restart the app. The script forwards platform and connected account events to `http://localhost:3000/api/v1/stripe/webhook`. Run the CLI on the host when using Docker and recreate the app container after changing its environment.

In production register the public HTTPS webhook URL in Stripe Workbench for platform events and connected account events. Subscribe to the events listed below. Use each production destination's signing secret, not the CLI secret. Set STRIPE_WEBHOOK_SECRET for platform events and STRIPE_CONNECT_WEBHOOK_SECRET for the connected-account destination; both can use the same URL. Configure a compatible snapshot event API version matching the installed Stripe SDK. CLI forwarding is for development only.

## API contract

All paths below are relative to `/api/v1/stripe`. All routes except `/webhook` require `Authorization: Bearer <access-token>`, the store_owner role and current database ownership of the tenant. Responses use `{ success, data, error }`.

POSTs that create payments, bank links, persons or withdrawals require `Idempotency-Key: <8–100 letters/digits/hyphens/underscores>`. Reuse the same key for a retry of the same operation. Different payment/withdrawal details under an existing key return 409.

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/wallet` | Balance in integer cents and currency |
| POST | `/wallet/recharge` | `{ "amount": "25.00", "paymentMethodId": "pm_..." }` |
| GET | `/payments` | Most recent 100 recharge records |
| PUT | `/onboarding` | Create/update KYC directly through Stripe's API |
| GET | `/onboarding` | Current Stripe requirements and enabled flags |
| POST | `/onboarding/persons` | `{ "personToken": "cpt_...", "personId": "person_..." }`; omit personId to create |
| POST | `/bank-accounts` | `{ "bankTokenId": "btok_..." }` |
| GET | `/bank-accounts` | Active linked banks and their actual Stripe status |
| DELETE | `/bank-accounts/:id` | Remove bank without deleting the Connect account |
| POST | `/withdrawals` | `{ "amount": "25.00", "bankAccountId": "<local UUID>" }` |
| GET | `/withdrawals` | Most recent 100 withdrawals |
| POST | `/withdrawals/:id/retry` | Resume interrupted transfer/payout; retry a Stripe-confirmed failed payout |
| POST | `/webhook` | Raw-body, signature-verified Stripe events |

Amounts are positive USD values with at most two decimal places. Recharge minimum: $0.50; maximum: $99,999. Withdrawals retain the blog project's 5% fee; the remaining payout must be at least $0.50. The ledger stores exact integer cents. Refunds/disputes can make a wallet negative; further withdrawals require sufficient balance.

## Frontend payment flow

1. Collect card details using Stripe Elements on ShopKit and create a `pm_...` payment method. Never send raw card numbers/CVC to this backend.
2. POST the amount and method ID to `/wallet/recharge` with an idempotency key.
3. If `stripeStatus` is `requires_action`, use the returned `clientSecret` with Stripe.js to complete authentication in the website. A payment method that requires a redirect is not selected by this backend.
4. Display processing until GET `/payments` shows completed and GET `/wallet` reflects the credit. A Stripe API HTTP 200, returned client secret or frontend confirmation never credits the wallet.

Only a signed success event credits the ledger, after validating tenant, local payment, Stripe ID, amount, currency and amount received. Account row locks serialize wallet mutations, ledger reference uniqueness prevents duplicate credits across different event IDs, and event IDs are stored in the same transaction. Failures return HTTP 500 for Stripe retry. Invalid signatures return 400.

## KYC without hosted redirects

Render ShopKit forms and submit them directly to the backend. Example initial individual submission:

```json
{
  "businessType": "individual",
  "acceptTerms": true,
  "businessProfile": {
    "url": "https://merchant.example.com",
    "product_description": "Online retail store",
    "mcc": "5999"
  },
  "individual": {
    "first_name": "Jane",
    "last_name": "Doe",
    "email": "jane@example.com",
    "phone": "+12025550123",
    "dob": { "day": 15, "month": 6, "year": 1990 },
    "address": {
      "country": "US",
      "line1": "123 Main St",
      "city": "New York",
      "state": "NY",
      "postal_code": "10001"
    }
  }
}
```

Show the Stripe Connected Account Agreement (`https://stripe.com/connect-account/legal/full`) and obtain explicit consent before sending `acceptTerms: true`. The backend captures the request IP and user agent; proxy configuration must reflect your real trusted proxy topology. Business information and MCC must match the actual merchant.

Identity data is forwarded to Stripe and is not stored in local KYC profile records or logged. `individual` can include `ssn_last_4`, `id_number` and Stripe file IDs under `verification.document` / `verification.additional_document`. Upload documents directly to Stripe from the frontend with Stripe's supported file upload mechanism and publishable key; do not put identity documents in public Supabase storage.

For a company use `businessType: "company"` and `company` (name, tax_id, phone, US address, ownership declarations and structure). Submit representative/owner identities using Stripe.js person tokens to `/onboarding/persons`. Account tokens (`accountToken: "ct_..."`) are also supported instead of raw individual/company details. Follow Stripe.js account/person token rules; live tokens require the publishable key.

Read `/onboarding` after updates and render `requirements.currently_due`, `past_due`, `pending_verification`, `errors` and `disabled_reason`. Submitted details are not proof of approval. The backend creates Custom accounts with manual payouts, and uses actual Stripe flags for readiness. No hosted account links or onboarding redirects are generated. Additional Stripe risk reviews or identity checks may require embedded Stripe components; this API cannot promise that every future requirement can be satisfied with plain form fields.

## Banks, withdrawals and recovery

Create the US USD bank token with Stripe.js and submit only `btok_...`. Linking a bank does not mark it verified: the returned Stripe status is stored. The backend checks current Stripe payout readiness and transfers capability before transferring. Stripe ultimately validates bank eligibility.

A withdrawal atomically reserves the gross wallet amount and writes a ledger debit. A Stripe transfer sends the net amount to the connected account; a separate payout sends it to the selected bank. Stable idempotency keys identify each operation. `payout.paid` completes the local withdrawal; `payout.failed`/`payout.canceled` leaves funds reserved in the connected account and allows payout retry. Do not refund those funds to the wallet while they remain in the connected account.

If a call is interrupted or times out, retry the same request or use `/withdrawals/:id/retry`. An explicit Stripe 4xx balance_insufficient rejection before a transfer exists marks the withdrawal failed and releases the full gross reservation exactly once through a compensating ledger entry. The API returns HTTP 409 after that compensation commits. Retrying the same failed request does not reserve or release funds again; use a new key for a new withdrawal after funding becomes available. A payout failure after a successful transfer does not release the wallet reservation. An uncertain transfer is never automatically refunded. Attempts older than 23 hours move to `needs_review` rather than risk recreating an operation after Stripe's idempotency retention window. Full or partial transfer reversals also require reconciliation. Operators must check Stripe transfer/payout state and ledger history before repairing such records; there is no automatic background reconciliation job. Keep manual payouts configured for these connected accounts.

## Events and testing

Subscribe to:

- `payment_intent.succeeded`, `payment_intent.payment_failed`
- `charge.refunded`, `charge.dispute.created`, `charge.dispute.closed`
- `account.updated`, `capability.updated`, `person.updated`, `account.external_account.updated`
- `payout.paid`, `payout.failed`, `payout.canceled`, `transfer.reversed`

`stripe trigger payment_intent.succeeded` alone does not credit a wallet: generic fixtures have no matching ShopKit pending payment. Create a real sandbox recharge through the endpoint using a Stripe test payment method such as `pm_card_visa` so Stripe emits an associated event.

```bash
npm run test:stripe
```

Database integration tests are optional unless a separate disposable database URL is provided. They only accept a database named `shopkit_stripe_test`; never point this at project data:

```bash
STRIPE_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_stripe_test npm run test:stripe
```

Tests use real PostgreSQL for the new migration and transactions, mock Stripe network calls, and cover concurrency, duplicate credit prevention, mismatched events, tenant isolation, withdrawal idempotency, refunds, US onboarding and signatures. Real sandbox Connect/KYC and payout behavior has also been exercised using the dedicated audit store; see stripe-test-results.md and storefront-payments.md. Production settlement and bank delivery timing remain provider-controlled.

## Withdrawal response handling

A POST reusing the key of a completed withdrawal returns HTTP 409, success false, code withdrawal_already_completed, and data containing withdrawalId, status, amountCents, Stripe IDs, idempotencyReplayed true and newWithdrawalCreated false. The frontend must show the existing withdrawal rather than report that a new payment was sent. It must not automatically create a new key in response. A new key is for a new, explicitly requested withdrawal.

Successful withdrawal/retry responses keep the existing withdrawal fields and additionally include idempotencyReplayed, newWithdrawalCreated and message. Processing means payout completion has not yet been confirmed. Funds can remain reserved when payout creation is uncertain; the response message explains this.
