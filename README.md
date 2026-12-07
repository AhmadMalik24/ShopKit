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

## Docker development and EC2 production

Development and production use separate, **standalone** Compose files. Do not merge the development file into the production file. Production is an image-based deployment with an external PostgreSQL database (for example RDS) and Caddy terminating HTTPS. No AWS resources are created by these files.

### Local development

```bash
cp .env.example .env
# Configure JWT secrets/expiry, FRONTEND_URL and Supabase credentials in .env.
docker compose build
docker compose up -d db
docker compose run --rm app npm run migrate
docker compose up -d app
docker compose logs -f app
```

The development app uses nodemon, mounts source read-only and listens on host loopback port 3000. PostgreSQL stays on Docker's internal network; development credentials are intentionally local-only. Existing database volumes are preserved. Do not use `down -v` unless deleting that database is intended.

### Build and publish a release

Build on your workstation/CI. Replace the registry/release values. Run the backend regression tests before publishing. Both images must come from the **same commit**.

```bash
docker build --target production -t YOUR_REGISTRY/shopkit:RELEASE .
docker build --target migrations -t YOUR_REGISTRY/shopkit-migrations:RELEASE .
docker push YOUR_REGISTRY/shopkit:RELEASE
docker push YOUR_REGISTRY/shopkit-migrations:RELEASE
```

The production stage has runtime dependencies only and runs as the non-root `node` user. The migration stage intentionally includes sequelize-cli; the production image does not support running `npm run migrate`. Nodemon is development-only. Do not copy host `node_modules` into either image. Build for the EC2 CPU architecture: standard x86 instances use `linux/amd64`, Graviton uses `linux/arm64`. If cross-building, use `docker buildx build --platform ... --target ... --push -t ... .` for each target. Use immutable release tags or digests, not a mutable `latest` tag, for deployment and rollback.

### Prepare EC2

1. Install Docker Engine and Docker Compose v2+ and authenticate to your image registry (for ECR, use an appropriate EC2 IAM role and registry login). Supply the deployment files: `docker-compose.prod.yml`, `deploy/Caddyfile`, and the directory `deploy/certs`. The application source is not required on EC2.
2. Point a public DNS hostname such as `api.example.com` at the instance's stable public address. Allow inbound TCP 80 and 443 in its security group; restrict SSH to your administration source. Do not expose app port 3000 or database port 5432 publicly.
3. Provision PostgreSQL separately. For RDS, allow port 5432 only from the EC2 application's security group. Create separate PostgreSQL roles: `shopkit_app` for runtime CRUD operations and `shopkit_migrator` for schema migrations. Apply least-privilege permissions and enable automated backups with a tested restore procedure. A local Docker volume is not a backup. This production Compose does not start a database.
4. Copy `.env.production.example`, `.env.app.example`, and `.env.migrate.example` to `.env.production`, `.env.app`, and `.env.migrate` respectively on EC2. Replace the placeholders and restrict access using `chmod 600 .env.production .env.app .env.migrate`. Never commit populated environment files.
   - `.env.production`: Docker Compose configuration, image tags, API domain and certificate contact email.
   - `.env.app`: Application database credentials, JWT secrets, Supabase, Stripe, Google OAuth and application settings.
   - `.env.migrate`: Migration database credentials, TLS configuration and migration-specific settings.

   Generate independent random JWT secrets and keep `BILLING_TRIAL_DAYS` consistent between application and migration configurations.

5. Download your database provider's current CA certificate bundle from its official source to `deploy/certs/database-ca.pem`. Set `DB_SSL=true` and `DB_SSL_CA_FILE=/run/certs/database-ca.pem` in both `.env.app` and `.env.migrate`. Ensure the certificate file is readable by the containers' non-root user. The certificate directory is mounted read-only into both containers. Use the database's certificate-matching hostname, not its IP address.
6. Set APP_IMAGE and MIGRATION_IMAGE to the matching published release images. Set API_DOMAIN to the API hostname without a scheme/path and ACME_EMAIL to the certificate contact address. Keep PORT at 3000 for this Compose: Caddy forwards to app:3000.

Both runtime and migrations now use the same SSL configuration. `DB_SSL=false` is supported for explicitly non-TLS internal databases; NODE_ENV no longer has to be changed to disable TLS. Without DB_SSL, production defaults to verified TLS and development defaults to no TLS. Certificate verification is never disabled. Remove `sslmode`, `sslrootcert`, `sslcert`, `sslkey` and `ssl` query parameters from DATABASE_URL; configure SSL through the documented variables to avoid connection-string overrides. URL-encode special characters in database credentials.

### Deploy or update a release

Validate configuration without printing secrets:

```bash
docker compose --env-file .env.production -f docker-compose.prod.yml config --quiet
docker compose --env-file .env.production -f docker-compose.prod.yml pull
# Recreate the one-shot migration job on EVERY release. Do not continue if it fails.
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm migrate
docker compose --env-file .env.production -f docker-compose.prod.yml up -d
# Verify the final result and health, not only whether containers started.
docker compose --env-file .env.production -f docker-compose.prod.yml ps
docker compose --env-file .env.production -f docker-compose.prod.yml logs --tail=100 app proxy migrate
curl --fail https://api.example.com/health
```

Run those commands sequentially, checking each result. Compose also requires its managed migration job to exit successfully before starting the app, and app health before starting the proxy; the explicit `run --rm migrate` above ensures new migrations run even when Compose retains an old completed job. The second, managed migration invocation is safe because Sequelize tracks applied migrations. Never run multiple releases' migrations concurrently. Concurrent-index migrations must not be wrapped in one outer transaction. Review/backup the database before deployment, especially schema changes; prefer backward-compatible migrations so the old version can serve during the update. This single-instance setup is not a zero-downtime/HA deployment.

Caddy obtains/renews certificates and redirects HTTP to HTTPS once DNS/ports are correct. Its certificate state persists in named volumes. Caddy can make outbound ACME requests and the app must reach PostgreSQL, Stripe and Supabase. The API trusts one proxy hop; do not expose the API directly or add a proxy/load balancer without revisiting that setting. If you use an AWS ALB for TLS instead, adapt the proxy/network configuration deliberately rather than stacking the sample unchanged. Production logs rotate (three 10 MB files per service). Logs stay local unless you configure CloudWatch or another collector. Docker healthchecks report status; they do not automatically restart a running but unhealthy process.

After deployment register the HTTPS `/api/v1/stripe/webhook` and `/api/v1/billing/webhook` destinations in Stripe, including connected-account events where required, and set their destination signing secrets. Stripe CLI listener secrets are for local testing, not the production endpoints. Match recurring price IDs to the selected Stripe mode. Configure Google OAuth's exact HTTPS callback URI. Keep frontend and API on the same site (for example `app.example.com` and `api.example.com`) because existing refresh cookies are `SameSite=Strict`; unrelated frontend/API domains need a separate cookie/CSRF design.

Environment changes require container recreation (`up -d --force-recreate app`); plain `restart` does not reload env files. Updating the migration configuration may also require recreating its job. Stop with `docker compose --env-file .env.production -f docker-compose.prod.yml down` without `-v`. Shutdown drains active HTTP requests, then closes the database pool, with a 25-second deadline and a 35-second container grace period. Healthchecks honor PORT (the production proxy still expects 3000).

### Recovery and verification

Rollback by selecting previously published app/migration image tags and recreating the app, only when the current schema is compatible with the old code. Do not automatically run `migrate:undo` against real financial data. Database recovery requires your external database backup/restore procedure, not image rollback.

```bash
node --test tests/*.test.js
# Validate the example production config without a populated production env file:
SHOPKIT_APP_ENV_FILE=.env.app.example \
SHOPKIT_MIGRATION_ENV_FILE=.env.migrate.example \
docker compose --env-file .env.production.example \
-f docker-compose.prod.yml config --quiet
```

Production readiness still requires real domain/registry/database credentials, AWS security groups, backups and a smoke test in your AWS environment. These changes prepare the deployment; they do not publish images or deploy to AWS automatically.

Deployment verification completed locally: both image targets built; all migrations applied to a disposable PostgreSQL database; the production container served health/OpenAPI on a nondefault PORT and exited with code 0 on SIGTERM; runtime image UID was 1000 and neither .env, nodemon nor sequelize-cli was present. Both Compose configurations and the Caddy configuration validated. Backend regression suite: 35 passed, 8 optional integration tests skipped (their dedicated test database settings were not supplied). No real Stripe calls, AWS deployment or existing database changes were made for these checks.

Dependency audit: compatible lockfile updates removed the reported high/critical production findings. `npm audit --omit=dev` still reports two moderate entries (Sequelize and its UUID dependency, the same advisory chain). The full development/migration dependency tree has additional moderate CLI/tooling findings (eight entries total at verification). The suggested forced fixes include breaking downgrades; those were not applied. Do not treat this as a clean security audit. Review patched upstream releases or a tested targeted upgrade before final production approval, and rerun the audit in CI. The affected UUID advisory concerns v3/v5/v6 buffer handling; no blanket compatibility override was introduced into Sequelize.
