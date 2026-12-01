import { pageOptions } from '../../utils/pagination.js';
import models, { sequelize } from '../../database/models/index.js';
import { getStripe, walletCurrency, connectCountry } from '../../config/stripe.js';
import { toCents, withdrawalAmounts } from '../../utils/money.js';
const { StripeAccount, WalletPayment, BankAccount, Withdrawal, WalletEntry } = models;
export const fail = (message, status = 400) => Object.assign(new Error(message), { status });
export async function accountFor(tenantId) {
  const [account] = await StripeAccount.findOrCreate({ where: { tenant_id: tenantId } });
  return account;
}
export function accountStatus(account) {
  return { country: account.country, chargesEnabled: account.charges_enabled,
    payoutsEnabled: account.payouts_enabled, detailsSubmitted: account.details_submitted,
    requirements: account.requirements, capabilities: account.capabilities };
}
export async function syncAccount(account, transaction) {
  return StripeAccount.update({ charges_enabled: account.charges_enabled,
    payouts_enabled: account.payouts_enabled, details_submitted: account.details_submitted,
    requirements: account.requirements || {}, capabilities: account.capabilities || {} },
  { where: { stripe_account_id: account.id }, transaction });
}
export async function balance(tenantId) {
  const account = await accountFor(tenantId);
  return { balanceCents: account.balance_cents, currency: walletCurrency };
}
export async function recharge(tenantId, data, key) {
  await accountFor(tenantId);
  const amount = toCents(data.amount);
  const [payment] = await WalletPayment.findOrCreate({ where: { tenant_id: tenantId, request_key: key },
    defaults: { amount_cents: amount, currency: walletCurrency, payment_method_id: data.paymentMethodId, status: 'pending' } });
  if (payment.amount_cents !== amount || payment.payment_method_id !== data.paymentMethodId) throw fail('Idempotency key already used with different payment details', 409);
  const stripe = getStripe();
  let intent;
  if (payment.stripe_payment_id) intent = await stripe.paymentIntents.retrieve(payment.stripe_payment_id);
  else {
    // Never retry an ambiguous creation after Stripe's idempotency retention window.
    if (Date.now() - payment.createdAt.getTime() > 23 * 3600000) throw fail('Payment needs reconciliation before retrying', 409);
    try {
      intent = await stripe.paymentIntents.create({ amount, currency: walletCurrency,
        payment_method: data.paymentMethodId, confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
        metadata: { shopkit_action: 'wallet_recharge', tenant_id: tenantId, payment_id: payment.id } },
      { idempotencyKey: `shopkit-recharge-${payment.id}` });
    } catch (error) {
      if (!error.payment_intent) throw error;
      intent = typeof error.payment_intent === 'string' ? await stripe.paymentIntents.retrieve(error.payment_intent) : error.payment_intent;
    }
    await payment.update({ stripe_payment_id: intent.id });
  }
  // Only the webhook may credit funds or mark this payment completed.
  return { id: payment.id, paymentIntentId: intent.id, clientSecret: intent.client_secret,
    stripeStatus: intent.status, status: payment.status };
}
export async function onboarding(tenantId, data, req) {
  await accountFor(tenantId);
  const stripe = getStripe();
  await sequelize.transaction(async transaction => {
    const local = await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    let account;
    if (!local.stripe_account_id) {
      if (!data.acceptTerms) throw fail('Explicit acceptance of the Stripe Connected Account Agreement is required');
      const owner = await models.User.findOne({ where: { tenant_id: tenantId, role: 'store_owner' }, attributes: ['email'], transaction });
      if (!owner?.email) throw fail('Store owner contact email is required for Stripe onboarding');
      // Create a stable shell first; retries can then update identity data independently.
      account = await stripe.v2.core.accounts.create({
        contact_email: owner.email,
        identity: { country: connectCountry },
        dashboard: 'none',
        defaults: { currency: walletCurrency, responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
        configuration: {
          merchant: { capabilities: { card_payments: { requested: true } } },
          recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
        },
        metadata: { tenant_id: tenantId },
      }, { idempotencyKey: `shopkit-connect-v2-${local.id}` });
      await local.update({ stripe_account_id: account.id }, { transaction });
    }
  });
  const local = await accountFor(tenantId);
  const { businessType, businessProfile, individual, company, accountToken } = data;
  const payload = { business_profile: businessProfile, settings: { payouts: { schedule: { interval: 'manual' } } } };
  if (accountToken) payload.account_token = accountToken;
  else {
    payload.business_type = businessType;
    if (individual) payload.individual = individual;
    if (company) payload.company = company;
  }
  if (data.acceptTerms) payload.tos_acceptance = { date: Math.floor(Date.now() / 1000), ip: req.ip, user_agent: req.get('user-agent') || 'ShopKit' };
  const account = await stripe.accounts.update(local.stripe_account_id, payload);
  await syncAccount(account);
  return accountStatus(account);
}
export async function onboardingStatus(tenantId) {
  const local = await accountFor(tenantId);
  if (!local.stripe_account_id) return { country: connectCountry, status: 'not_started' };
  const account = await getStripe().accounts.retrieve(local.stripe_account_id);
  await syncAccount(account);
  return accountStatus(account);
}
export async function submitPerson(tenantId, data, key) {
  const local = await accountFor(tenantId);
  if (!local.stripe_account_id) throw fail('Complete account onboarding first');
  const stripe = getStripe();
  // Person tokens carry representative/owner identity directly from Stripe.js.
  const person = data.personId
    ? await stripe.accounts.updatePerson(local.stripe_account_id, data.personId, { person_token: data.personToken }, { idempotencyKey: `person-${local.id}-${key}` })
    : await stripe.accounts.createPerson(local.stripe_account_id, { person_token: data.personToken }, { idempotencyKey: `person-${local.id}-${key}` });
  return { personId: person.id, verification: person.verification?.status };
}
export async function addBank(tenantId, data, key) {
  const local = await accountFor(tenantId);
  if (!local.stripe_account_id) throw fail('Complete account onboarding first');
  const bank = await getStripe().accounts.createExternalAccount(local.stripe_account_id,
    { external_account: data.bankTokenId }, { idempotencyKey: `bank-${local.id}-${key}` });
  if (bank.object !== 'bank_account' || bank.country !== 'US' || bank.currency !== walletCurrency) throw fail('A US USD bank account is required');
  const [record] = await BankAccount.upsert({ tenant_id: tenantId, stripe_bank_id: bank.id,
    last4: bank.last4, bank_name: bank.bank_name, status: bank.status, active: true }, { conflictFields: ['stripe_bank_id'] });
  return record;
}
export async function removeBank(tenantId, id) {
  return sequelize.transaction(async transaction => {
    const local = await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    const bank = await BankAccount.findOne({ where: { id, tenant_id: tenantId, active: true }, transaction });
    if (!bank) throw fail('Bank account not found', 404);
    const pending = await Withdrawal.count({ where: { bank_account_id: id, status: ['reserved', 'processing', 'payout_failed', 'needs_review'] }, transaction });
    if (pending) throw fail('Bank account has unresolved withdrawals', 409);
    await getStripe().accounts.deleteExternalAccount(local.stripe_account_id, bank.stripe_bank_id);
    await bank.update({ active: false }, { transaction });
    return { deleted: true };
  });
}
export async function withdraw(tenantId, data, key) {
  await accountFor(tenantId);
  const { gross, fee, net } = withdrawalAmounts(data.amount);
  let replayed = false;
  const withdrawal = await sequelize.transaction(async transaction => {
    const local = await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    let record = await Withdrawal.findOne({ where: { tenant_id: tenantId, request_key: key }, transaction });
    if (record) {
      if (record.amount_cents !== gross || record.bank_account_id !== data.bankAccountId) {
        const error = fail('Idempotency key already used with different withdrawal details', 409);
        error.code = 'idempotency_key_conflict';
        throw error;
      }
      replayed = true;
      return record;
    }
    if (!local.stripe_account_id) throw fail('Complete onboarding first');
    const bank = await BankAccount.findOne({ where: { id: data.bankAccountId, tenant_id: tenantId, active: true }, transaction });
    if (!bank) throw fail('Bank account not found', 404);
    if (local.balance_cents < gross) throw fail('Insufficient wallet balance');
    record = await Withdrawal.create({ tenant_id: tenantId, bank_account_id: bank.id, request_key: key,
      amount_cents: gross, fee_cents: fee, net_cents: net, status: 'reserved' }, { transaction });
    await local.decrement('balance_cents', { by: gross, transaction });
    await WalletEntry.create({ tenant_id: tenantId, entry_key: `withdrawal:${record.id}`, amount_cents: -gross,
      kind: 'withdrawal_reserved', reference_id: record.id }, { transaction });
    return record;
  });
  const result = await resumeWithdrawal(tenantId, withdrawal.id);
  if (replayed && result.status === 'completed') {
    const error = fail('This withdrawal has already completed. No new withdrawal was created and your wallet was not debited again. Use a new Idempotency-Key only for a new withdrawal.', 409);
    error.code = 'withdrawal_already_completed';
    error.publicData = { withdrawalId: result.id, status: result.status, amountCents: result.amount_cents,
      stripeTransferId: result.stripe_transfer_id, stripePayoutId: result.stripe_payout_id,
      idempotencyReplayed: true, newWithdrawalCreated: false };
    throw error;
  }
  return withdrawalResponse(result, replayed, !replayed);
}
function withdrawalResponse(record, replayed, created) {
  const statusMessages = {
    reserved: 'Withdrawal funds are reserved. Transfer confirmation is pending.',
    processing: 'Withdrawal is processing. Payout completion has not yet been confirmed.',
    completed: 'The existing withdrawal is completed. No new withdrawal was created.',
    payout_failed: 'The payout failed. Funds remain reserved; retry the existing withdrawal.',
    needs_review: 'This withdrawal requires reconciliation. Do not create a replacement withdrawal.',
    failed: 'This withdrawal failed. No new withdrawal was created.',
  };
  record.setDataValue('idempotencyReplayed', replayed);
  record.setDataValue('newWithdrawalCreated', created);
  record.setDataValue('message', record.failure_code && record.status === 'processing'
    ? 'Payout creation is not confirmed. Funds remain reserved; retry this existing withdrawal.'
    : statusMessages[record.status] || 'Existing withdrawal returned.');
  return record;
}
function insufficientTransferError(requestId) {
  const error = fail('Stripe has insufficient available USD funds. The withdrawal was not sent and the wallet reservation has been released.', 409);
  error.code = 'balance_insufficient';
  error.requestId = requestId;
  return error;
}
export async function resumeWithdrawal(tenantId, id) {
  // Serialize webhook and retry activity for this wallet. Stripe operations use stable keys.
  const result = await sequelize.transaction(async transaction => {
    const local = await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    const record = await Withdrawal.findOne({ where: { id, tenant_id: tenantId }, transaction });
    if (!record) throw fail('Withdrawal not found', 404);
    if (record.status === 'failed' && record.failure_code === 'balance_insufficient') return { transferRejected: true, error: insufficientTransferError() };
    if (!['reserved', 'processing'].includes(record.status)) return record;
    if (record.stripe_payout_id) return record;
    if (Date.now() - record.attempt_started_at.getTime() > 23 * 3600000) {
      await record.update({ status: 'needs_review' }, { transaction });
      return record;
    }
    const stripe = getStripe();
    const account = await stripe.accounts.retrieve(local.stripe_account_id);
    await syncAccount(account, transaction);
    if (!account.payouts_enabled || account.capabilities?.transfers !== 'active') throw fail('Stripe verification or payouts are not enabled', 409);
    const bank = await BankAccount.findByPk(record.bank_account_id, { transaction });
    if (!record.stripe_transfer_id) {
      try {
        const transfer = await stripe.transfers.create({ amount: record.net_cents, currency: walletCurrency,
          destination: local.stripe_account_id, metadata: { withdrawal_id: record.id, tenant_id: tenantId } },
        { idempotencyKey: `shopkit-transfer-${record.id}` });
        await record.update({ stripe_transfer_id: transfer.id, status: 'processing' }, { transaction });
      } catch (error) {
        // A timeout/5xx is ambiguous and must retain the reservation. Release only
        // an explicit Stripe 4xx insufficient-balance rejection of this transfer.
        const definiteRejection = error.type === 'StripeInvalidRequestError' && error.code === 'balance_insufficient'
          && error.statusCode >= 400 && error.statusCode < 500;
        if (!definiteRejection) throw error;
        const [, created] = await WalletEntry.findOrCreate({
          where: { entry_key: `withdrawal_release:${record.id}` },
          defaults: { tenant_id: tenantId, amount_cents: record.amount_cents, kind: 'withdrawal_released', reference_id: record.id },
          transaction,
        });
        if (created) await local.increment('balance_cents', { by: record.amount_cents, transaction });
        await record.update({ status: 'failed', failure_code: error.code }, { transaction });
        // Throw only after COMMIT, otherwise the compensation would roll back.
        return { transferRejected: true, error: insufficientTransferError(error.requestId) };
      }
    }
    try {
      const payout = await stripe.payouts.create({ amount: record.net_cents, currency: walletCurrency,
        destination: bank.stripe_bank_id, metadata: { withdrawal_id: record.id, tenant_id: tenantId } },
      { stripeAccount: local.stripe_account_id, idempotencyKey: `shopkit-payout-${record.id}-${record.payout_attempt}` });
      await record.update({ stripe_payout_id: payout.id, status: 'processing', failure_code: null }, { transaction });
    } catch (error) {
      // Keep funds reserved: a network timeout does not prove Stripe rejected the payout.
      await record.update({ failure_code: error.code || 'payout_request_uncertain' }, { transaction });
    }
    return record;
  });
  if (result.transferRejected) throw result.error;
  return result;
}
export async function retryPayout(tenantId, id) {
  await sequelize.transaction(async transaction => {
    await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    const record = await Withdrawal.findOne({ where: { tenant_id: tenantId, id }, transaction });
    if (!record) throw fail('Withdrawal not found', 404);
    if (record.status !== 'payout_failed') return;
    await record.update({ status: 'processing', stripe_payout_id: null, payout_attempt: record.payout_attempt + 1, attempt_started_at: new Date() }, { transaction });
  });
  return withdrawalResponse(await resumeWithdrawal(tenantId, id), true, false);
}
export const listBanks = (tenantId, page = null) => BankAccount.findAll({ where: { tenant_id: tenantId, active: true }, order: [['created_at', 'DESC'], ['id', 'DESC']], limit: 100, ...pageOptions(page) });
export const listPayments = (tenantId, page = null) => WalletPayment.findAll({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC'], ['id', 'DESC']], limit: 100, ...pageOptions(page) });
export const listWithdrawals = (tenantId, page = null) => Withdrawal.findAll({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC'], ['id', 'DESC']], limit: 100, ...pageOptions(page) });

export const listTransactions = (tenantId, page = null) => WalletEntry.findAll({ where: { tenant_id: tenantId }, order: [['created_at', 'DESC'], ['id', 'DESC']], limit: 100, ...pageOptions(page) });
