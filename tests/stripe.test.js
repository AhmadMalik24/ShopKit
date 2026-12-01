import test from 'node:test';
import Stripe from 'stripe';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import onboardingBody from '../src/api/middleware/onboardingBody.js';
import { stripeErrorResponse } from '../src/utils/stripeError.js';
import { toCents, withdrawalAmounts } from '../src/utils/money.js';
import { rechargeSchema, onboardingSchema } from '../src/api/validations/stripeValidation.js';

test('USD accounting uses exact cents and rejects invalid amounts', () => {
  assert.equal(toCents('10.29'), 1029);
  assert.equal(toCents(0.5), 50);
  for (const amount of [-1, 0, '1.001', '1e3', 'NaN', '999999', Infinity]) assert.throws(() => toCents(amount));
  assert.deepEqual(withdrawalAmounts('100.00'), { gross: 10000, fee: 500, net: 9500 });
  assert.throws(() => withdrawalAmounts('0.50'));
});
test('validation defaults KYC to US and excludes raw card input', () => {
  const value = onboardingSchema.validate({ acceptTerms: true, individual: { address: { line1: '1 Main St', city: 'New York', state: 'NY', postal_code: '10001' } } });
  assert.ifError(value.error);
  assert.equal(value.value.individual.address.country, 'US');
  assert.ok(onboardingSchema.validate({ individual: { address: { country: 'AU' } } }).error);
  assert.ok(rechargeSchema.validate({ amount: 10, cardNumber: '4242424242424242' }).error);
});

test('onboarding preserves explicit consent and identifies malformed requests', () => {
  const valid = onboardingSchema.validate({ businessType: 'individual', acceptTerms: true }, { stripUnknown: true });
  assert.ifError(valid.error);
  assert.equal(valid.value.acceptTerms, true);
  assert.ok(onboardingSchema.validate({ acceptTerms: 'true' }).error);
  assert.ok(onboardingSchema.validate({ individual: { acceptTerms: true } }, { stripUnknown: true }).error);
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    let status;
    let result;
    let passed = false;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; } };
    onboardingBody({ body: { acceptTerms: true }, is: () => false }, res, () => { passed = true; });
    assert.equal(status, 415);
    assert.equal(passed, false);
    onboardingBody({ body: { data: { acceptTerms: true } }, is: () => true }, res, () => { passed = true; });
    assert.equal(result.code, 'onboarding_terms_missing');
    onboardingBody({ body: { acceptTerms: true }, is: () => true }, res, () => { passed = true; });
    assert.equal(passed, true);
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});

test('onboarding errors do not request an unused idempotency header', () => {
  const blocked = stripeErrorResponse({ type: 'StripeInvalidRequestError', code: 'non_connect_platform_accounts_v2_access_blocked', requestId: 'req_test' });
  assert.equal(blocked.status, 503);
  assert.match(blocked.error, /Connect/);
  assert.doesNotMatch(blocked.error, /Idempotency/);
  assert.equal(blocked.requestId, 'req_test');
  assert.doesNotMatch(stripeErrorResponse(new Error('private details')).error, /private details|Idempotency/);
  assert.match(stripeErrorResponse(new Error('private details'), true).error, /same Idempotency-Key/);
});

const testUrl = process.env.STRIPE_TEST_DATABASE_URL;
test('PostgreSQL migrations, webhook replay, concurrency, tenant isolation and withdrawal reservation', { skip: !testUrl }, async () => {
  // A separate disposable database is mandatory. Never use DATABASE_URL for this test.
  if (!new URL(testUrl).pathname.endsWith('/shopkit_stripe_test')) throw new Error('Use a disposable database named shopkit_stripe_test');
  process.env.DATABASE_URL = testUrl;
  process.env.NODE_ENV = 'test';
  process.env.STRIPE_SECRET_KEY = 'sk_test_shopkit_mock';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_shopkit_mock';
  const { default: models, sequelize } = await import('../src/database/models/index.js');
  const { default: webhook, processStripeEvent } = await import('../src/integrations/stripe/webhook.js');
  const service = await import('../src/api/services/stripeService.js');
  const { getStripe } = await import('../src/config/stripe.js');
  sequelize.options.logging = false;
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const { default: Sequelize } = await import('sequelize');
  const migration = require('../src/database/migrations/20261116000000-create-stripe-wallet.cjs');
  const q = sequelize.getQueryInterface();
  try {
    // Only the referenced tenant table is needed; apply the actual new migration.
    await q.createTable('tenants', { id: { type: Sequelize.UUID, primaryKey: true } });
    await migration.up(q, Sequelize);
    await q.createTable('users', { id: { type: Sequelize.UUID, primaryKey: true }, tenant_id: Sequelize.UUID, role: Sequelize.STRING, email: Sequelize.STRING });
    const tenant = randomUUID();
    const other = randomUUID();
    await sequelize.query('INSERT INTO tenants (id) VALUES (:tenant), (:other)', { replacements: { tenant, other } });
    const wallet = await models.StripeAccount.create({ tenant_id: tenant });
    await models.StripeAccount.create({ tenant_id: other });
    const payment = await models.WalletPayment.create({ tenant_id: tenant, request_key: 'test-key', amount_cents: 10000, currency: 'usd', status: 'pending' });
    const intent = { id: 'pi_test', status: 'succeeded', amount: 10000, amount_received: 10000, currency: 'usd', metadata: { shopkit_action: 'wallet_recharge', tenant_id: tenant, payment_id: payment.id } };
    const event = { id: 'evt_success', type: 'payment_intent.succeeded', data: { object: intent } };
    await Promise.all([processStripeEvent(event), processStripeEvent(event), processStripeEvent({ ...event, id: 'evt_duplicate_object' })]);
    assert.equal((await wallet.reload()).balance_cents, 10000);
    assert.equal(await models.WalletEntry.count(), 1);
    await assert.rejects(processStripeEvent({ ...event, id: 'evt_bad_amount', data: { object: { ...intent, amount: 20000 } } }));
    await assert.rejects(processStripeEvent({ ...event, id: 'evt_wrong_tenant', data: { object: { ...intent, metadata: { ...intent.metadata, tenant_id: other } } } }));
    assert.equal(await models.StripeEvent.count({ where: { event_id: ['evt_bad_amount', 'evt_wrong_tenant'] } }), 0);
    await processStripeEvent({ ...event, id: 'evt_late_failure', type: 'payment_intent.payment_failed' });
    assert.equal((await payment.reload()).status, 'completed');

    const stripe = getStripe();
    stripe.accounts.retrieve = async () => ({ id: 'acct_test', payouts_enabled: true, charges_enabled: true, details_submitted: true, capabilities: { transfers: 'active' }, requirements: {} });
    await wallet.update({ stripe_account_id: 'acct_test' });
    const bank = await models.BankAccount.create({ tenant_id: tenant, stripe_bank_id: 'ba_test', active: true, status: 'new' });
    let transfers = 0;
    stripe.transfers.create = async () => { transfers++; return { id: 'tr_test' }; };
    stripe.payouts.create = async () => ({ id: 'po_test' });
    const request = { amount: '50.00', bankAccountId: bank.id };
    const first = await service.withdraw(tenant, request, 'withdraw-key');
    assert.equal(first.get('newWithdrawalCreated'), true);
    assert.equal(first.get('idempotencyReplayed'), false);
    const replay = await service.withdraw(tenant, request, 'withdraw-key');
    assert.equal(replay.get('newWithdrawalCreated'), false);
    assert.equal(replay.get('idempotencyReplayed'), true);
    assert.match(replay.get('message'), /processing/);
    assert.equal(transfers, 1);
    assert.equal((await wallet.reload()).balance_cents, 5000);
    assert.equal(first.net_cents, 4750);
    await assert.rejects(service.withdraw(other, request, 'withdraw-other'));
    await assert.rejects(service.withdraw(tenant, { ...request, amount: '51.00' }, 'withdraw-key'));
    // Exercise the real SDK request encoding, not a mock that ignores arguments.
    const payoutLookupClient = new Stripe('sk_test_transport', {
      maxNetworkRetries: 0,
      httpClient: Stripe.createFetchHttpClient(async (url, options) => {
        assert.equal(new URL(url).pathname, '/v1/payouts/po_test');
        assert.equal(new Headers(options.headers).get('stripe-account'), 'acct_test');
        assert.equal(new URL(url).searchParams.has('stripeAccount'), false);
        return new Response(JSON.stringify({ id: 'po_test', amount: 4750, currency: 'usd', destination: 'ba_test', metadata: { withdrawal_id: first.id }, status: 'paid' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    });
    stripe.payouts.retrieve = payoutLookupClient.payouts.retrieve.bind(payoutLookupClient.payouts);
    await processStripeEvent({ id: 'evt_payout', type: 'payout.paid', account: 'acct_test', data: { object: { id: 'po_test' } } });
    assert.equal((await first.reload()).status, 'completed');
    await processStripeEvent({ id: 'evt_payout', type: 'payout.paid', account: 'acct_test', data: { object: { id: 'po_test' } } });
    assert.equal((await first.reload()).status, 'completed');
    assert.equal((await wallet.reload()).balance_cents, 5000);

    await assert.rejects(service.withdraw(tenant, request, 'withdraw-key'), error => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'withdrawal_already_completed');
      assert.equal(error.publicData.withdrawalId, first.id);
      assert.equal(error.publicData.newWithdrawalCreated, false);
      assert.equal(error.publicData.idempotencyReplayed, true);
      return true;
    });
    assert.equal((await wallet.reload()).balance_cents, 5000);
    assert.equal(transfers, 1);

    // A definite transfer rejection releases the full reservation, exactly once.
    const goodTransfer = stripe.transfers.create;
    const goodPayout = stripe.payouts.create;
    const insufficient = Object.assign(new Error('Insufficient Stripe funds'), { type: 'StripeInvalidRequestError', code: 'balance_insufficient', statusCode: 400, requestId: 'req_insufficient' });
    stripe.transfers.create = async () => { throw insufficient; };
    await assert.rejects(service.withdraw(tenant, { ...request, amount: '10.00' }, 'insufficient-key'), error => error.code === 'balance_insufficient' && error.status === 409);
    assert.equal((await wallet.reload()).balance_cents, 5000);
    const rejected = await models.Withdrawal.findOne({ where: { request_key: 'insufficient-key' } });
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.stripe_transfer_id, null);
    await assert.rejects(service.withdraw(tenant, { ...request, amount: '10.00' }, 'insufficient-key'));
    assert.equal((await wallet.reload()).balance_cents, 5000);
    assert.equal(await models.WalletEntry.count({ where: { entry_key: `withdrawal_release:${rejected.id}` } }), 1);

    // Ambiguous transfer failures keep funds reserved for idempotent recovery.
    stripe.transfers.create = async () => { throw Object.assign(new Error('Network timeout'), { type: 'StripeConnectionError' }); };
    await assert.rejects(service.withdraw(tenant, { ...request, amount: '10.00' }, 'timeout-key'));
    assert.equal((await wallet.reload()).balance_cents, 4000);
    const uncertain = await models.Withdrawal.findOne({ where: { request_key: 'timeout-key' } });
    assert.equal(uncertain.status, 'reserved');
    assert.equal(await models.WalletEntry.count({ where: { entry_key: `withdrawal_release:${uncertain.id}` } }), 0);

    // Insufficient payout funds after a successful transfer must not credit the wallet.
    stripe.transfers.create = async () => ({ id: 'tr_payout_pending' });
    stripe.payouts.create = async () => { throw insufficient; };
    const payoutPending = await service.withdraw(tenant, { ...request, amount: '10.00' }, 'payout-insufficient-key');
    assert.equal(payoutPending.status, 'processing');
    assert.equal(payoutPending.failure_code, 'balance_insufficient');
    assert.equal((await wallet.reload()).balance_cents, 3000);
    assert.equal(await models.WalletEntry.count({ where: { entry_key: `withdrawal_release:${payoutPending.id}` } }), 0);
    stripe.transfers.create = goodTransfer;
    stripe.payouts.create = goodPayout;

    // A late success event cannot credit a refunded payment twice.
    stripe.paymentIntents.retrieve = async () => intent;
    stripe.charges.retrieve = async () => ({ id: 'ch_test', payment_intent: intent.id, amount_refunded: 2500 });
    await processStripeEvent({ id: 'evt_refund', type: 'charge.refunded', data: { object: { id: 'ch_test', payment_intent: intent.id } } });
    await processStripeEvent({ ...event, id: 'evt_success_after_refund' });
    assert.equal((await wallet.reload()).balance_cents, 500);
    assert.equal((await payment.reload()).refunded_cents, 2500);

    // An API success response alone must never credit the wallet.
    stripe.paymentIntents.create = async params => ({ ...params, id: 'pi_recharge_api', status: 'succeeded', client_secret: 'test_secret' });
    const apiPayment = await service.recharge(tenant, { amount: '10.00', paymentMethodId: 'pm_test' }, 'recharge-api-key');
    assert.equal(apiPayment.status, 'pending');
    assert.equal((await wallet.reload()).balance_cents, 500);

    await sequelize.query("INSERT INTO users (id, tenant_id, role, email) VALUES (:id, :other, 'store_owner', 'stripe-test@example.com')", { replacements: { id: randomUUID(), other } });

    // API onboarding creates US accounts and forwards genuine terms acceptance.
    let createPayload;
    let updatePayload;
    stripe.v2.core.accounts.create = async payload => { createPayload = payload; return { id: 'acct_other' }; };
    stripe.accounts.update = async (id, payload) => { updatePayload = payload; return { id, country: 'US', payouts_enabled: false, charges_enabled: false, details_submitted: false }; };
    await service.onboarding(other, { businessType: 'individual', acceptTerms: true }, { ip: '203.0.113.12', get: () => 'ShopKit test' });
    assert.equal(createPayload.identity.country, 'US');
    assert.equal(createPayload.contact_email, 'stripe-test@example.com');
    assert.equal(updatePayload.tos_acceptance.ip, '203.0.113.12');
    assert.equal((await models.StripeAccount.findOne({ where: { tenant_id: other } })).payouts_enabled, false);

    const responses = [];
    const res = { status(code) { this.code = code; return this; }, json(body) { responses.push({ code: this.code || 200, body }); return this; } };
    await webhook({ body: Buffer.from('{}'), headers: { 'stripe-signature': 'bad' } }, res);
    assert.equal(responses.at(-1).code, 400);
    const body = JSON.stringify({ id: 'evt_unused', type: 'unused', data: { object: {} } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: process.env.STRIPE_WEBHOOK_SECRET });
    res.code = undefined;
    await webhook({ body: Buffer.from(body), headers: { 'stripe-signature': signature } }, res);
    assert.equal(responses.at(-1).code, 200);
    await migration.down(q);
    const tables = await q.showAllTables();
    assert.ok(!tables.includes('stripe_accounts'));
  } finally {
    await sequelize.close();
  }
});
