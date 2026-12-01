# ShopKit

Multi-tenant storefront backend built with Express, PostgreSQL/Sequelize, Supabase Storage and Stripe Connect.

## API documentation

Start the backend, then open **http://localhost:3000/api-docs/**.

- [Storefront purchase → wallet → withdrawal walkthrough](docs/storefront-payments.md)
- [Recurring store subscriptions and plan access](docs/subscription-billing.md)
- [Reliable billing verification and atomic draft-save handoff](docs/reliable-billing-and-draft-saves.md)
- [Frontend integration guide](docs/frontend-integration.md)
- [Detailed problems, solutions and verification](docs/remediation-log.md)
- [Original endpoint audit and pending work](docs/endpoint-audit.md)
- [Stripe setup and workflow](docs/stripe.md)
- [OpenAPI JSON for Postman/client generation](docs/openapi.json)
- Live specification: **http://localhost:3000/api-docs/openapi.json**

Swagger documents the current behavior, including guest card checkout, private payment status and owner sale/ledger history. Card sales credit the merchant wallet only through verified Stripe webhooks; the existing bank withdrawal flow then uses that wallet. Pending storage/error-handling issues are described rather than presented as fixed.

## Local startup

Install dependencies with `npm ci`, configure `.env` using `.env.example`, start PostgreSQL, then:

```bash
npm run migrate
npm run dev
```

For local Stripe sandbox webhooks, keep a second terminal running:

```bash
stripe login
npm run stripe:listen
```

Set `STRIPE_WEBHOOK_SECRET` to that listener's secret and restart the backend. Never commit secrets.

## Documentation generation and tests

```bash
npm run docs:generate
npm run test:docs
```

Database integration suites require separate disposable databases with the exact names shown below. Authorization, refresh, checkout and order-payment suites reset model tables/fixtures there; never use project or production data. Without their URL variable, those suites are skipped.

```bash
AUTHORIZATION_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_authorization_test npm run test:authorization
REFRESH_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_refresh_test npm run test:refresh
STRIPE_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_stripe_test npm run test:stripe
CHECKOUT_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_checkout_test npm run test:checkout
ORDER_PAYMENT_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_order_payments_test npm run test:order-payments
BILLING_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_billing_test npm run test:billing
RELIABILITY_TEST_DATABASE_URL=postgresql://user@localhost:5432/shopkit_reliability_test npm run test:reliability
```

After the refresh-token security change, legacy refresh tokens require a fresh login. The new migration removes duplicate legacy token hashes and enforces uniqueness; see the remediation log for rollout effects.

## Frontend CORS configuration

Set `FRONTEND_URL` to the frontend origin and `CORS_ORIGINS` to any extra comma-separated origins. Production has no automatic localhost or arbitrary-origin allowance. Same-origin Swagger and requests without an Origin header remain usable. Restart the backend after environment changes.

```dotenv
FRONTEND_URL=http://localhost:5173
CORS_ORIGINS=http://127.0.0.1:5173
```

Development defaults include localhost/127.0.0.1 on ports 3000, 4173, 5000, 5173 and 5500. Credentialed browser calls must also satisfy cookie SameSite/Secure rules. Run `npm run test:cors` to verify browser preflight behavior.

## Store subscriptions

New stores get a 14-day Starter trial with 25 products. Growth is $12/month with 250 products and custom domains; Pro is $29/month with unlimited products and analytics permission. Plan purchases use the existing Elements/PaymentElement dialog with invoice-backed subscription client secrets; the portal is an explicit Manage billing action. Verified Stripe subscription/invoice state controls backend permissions. Billing/account and wallet access stay available when workspace access is restricted. Subscription fees never change the merchant wallet.

For sandbox configuration run `npm run billing:setup -- --write-env`, then restart the backend. Configure production recurring prices and portal separately. See [the subscription/Postman/frontend guide](docs/subscription-billing.md) for all five billing routes, webhook setup and migration effects.
