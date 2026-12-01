import models, { sequelize } from '../../database/models/index.js';
import { getStripe } from '../../config/stripe.js';
import { billingError } from '../../config/billing.js';
import { objectId, validateSession } from './billingService.js';
import { synchronizeSubscription } from '../../integrations/billing/webhook.js';
import { subscriptionView } from '../../utils/subscriptionAccess.js';
const { Tenant, BillingCheckout } = models;
export const RECONCILE_MS = 10000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invoiceSub = invoice => objectId(invoice.parent?.subscription_details?.subscription || invoice.subscription);
function reader() {
  const stripe = getStripe(), options = { timeout: 2500, maxNetworkRetries: 0 }, cache = new Map();let calls = 0;
  const read = (name, id, params = {}) => {
    const key = `${name}:${id}:${JSON.stringify(params)}`;
    if (cache.has(key)) return cache.get(key);
    if (++calls > 8) throw billingError('Reconciliation request budget reached', 'reconciliation_request_limit', 503);
    const [group, method] = name.split('.');
    const promise = id === null ? stripe[group][method](params, options) : stripe[group][method](id, params, options);
    cache.set(key, promise);return promise;
  };
  return {
    subscriptions: { retrieve: (id, params) => read('subscriptions.retrieve', id, params), list: params => read('subscriptions.list', null, params) },
    invoices: { retrieve: (id, params) => read('invoices.retrieve', id, params) },
    prices: { retrieve: id => read('prices.retrieve', id) },
    paymentIntents: { retrieve: id => read('paymentIntents.retrieve', id) },
    session: id => { if (++calls > 8) throw billingError('Request budget reached', 'reconciliation_request_limit', 503);return stripe.checkout.sessions.retrieve(id, {}, options); },
    payments: invoice => read('invoicePayments.list', null, { invoice, limit: 10 }),
  };
}
const pending = (reason, extra = {}) => ({ outcome: 'pending', reason, terminal: false, canRetryPayment: false, ...extra });
const ended = (reason, extra = {}) => ({ outcome: 'unsuccessful', reason, terminal: true, canRetryPayment: false, ...extra });
async function authoritative(tenant, operation, transaction, stripe) {
  let subId = operation.stripe_subscription_id;
  if (!subId && operation.stripe_session_id) {
    const session = await stripe.session(operation.stripe_session_id);validateSession(session, tenant, operation);
    if (session.status === 'expired') return ended('checkout_expired');
    if (session.status === 'open') return pending('payment_required');
    subId = objectId(session.subscription);
  }
  if (!subId) {
    // Resolve lost creation responses by metadata; never recreate an operation from a status request.
    if (!tenant.stripe_customer_id) return pending('operation_unresolved', { manualReviewRequired: true });
    const list = await stripe.subscriptions.list({ customer: tenant.stripe_customer_id, status: 'all', limit: 100 });
    const matches = list.data.filter(s => s.metadata?.billing_checkout_id === operation.id);
    if (list.has_more || matches.length !== 1) return pending('operation_unresolved', { manualReviewRequired: true });
    subId = matches[0].id;
  }
  const sub = await stripe.subscriptions.retrieve(subId, { expand: ['latest_invoice'] });
  if (objectId(sub.customer) !== tenant.stripe_customer_id || sub.metadata?.tenant_id !== tenant.id
    || sub.metadata?.billing_checkout_id !== operation.id || sub.metadata?.shopkit_action !== 'store_subscription') throw billingError('Operation binding needs reconciliation', 'billing_binding_mismatch');
  let currentInvoice = sub.latest_invoice;
  if (typeof currentInvoice === 'string') currentInvoice = await stripe.invoices.retrieve(currentInvoice);
  if (currentInvoice && (objectId(currentInvoice.customer) !== tenant.stripe_customer_id || invoiceSub(currentInvoice) !== sub.id)) throw billingError('Invoice binding mismatch', 'billing_binding_mismatch');
  sub.latest_invoice = currentInvoice;
  const sync = await synchronizeSubscription(tenant, sub, transaction, stripe);
  await operation.reload({ transaction });
  if (sync.reason === 'subscription_replaced') return ended('subscription_replaced');
  if (sync.reason === 'subscription_conflict') return pending('subscription_conflict', { manualReviewRequired: true });
  if (sync.reason === 'another_subscription_active') return pending('another_subscription_active', { manualReviewRequired: true });
  if (sub.status === 'canceled') return ended('subscription_canceled');
  if (sub.status === 'incomplete_expired') return ended('subscription_expired');
  if (['unpaid', 'past_due'].includes(sub.status)) return ended('subscription_payment_failed', { terminal: false, manualReviewRequired: true });
  if (sub.status === 'paused' || sub.pause_collection) return ended('subscription_paused', { terminal: false, manualReviewRequired: true });
  if (sync.reason === 'plan_unavailable') return ended('plan_unavailable', { terminal: false, manualReviewRequired: true });
  let invoice = currentInvoice;
  if (operation.stripe_invoice_id && invoice?.id !== operation.stripe_invoice_id) invoice = await stripe.invoices.retrieve(operation.stripe_invoice_id, { expand: ['payments'] });
  if (!invoice) return pending('backend_sync_pending');
  if (objectId(invoice.customer) !== tenant.stripe_customer_id || invoiceSub(invoice) !== sub.id) throw billingError('Initial invoice binding mismatch', 'billing_binding_mismatch');
  const fields = { subscriptionStatus: sub.status, invoiceStatus: invoice.status, invoiceId: invoice.id };
  if (invoice.status === 'void') return ended('invoice_void', fields);
  if (invoice.status === 'uncollectible') return ended('invoice_uncollectible', { ...fields, manualReviewRequired: true });
  if (invoice.status === 'paid' && invoice.amount_remaining === 0) {
    const access = subscriptionView(tenant);
    if (tenant.stripe_subscription_id === sub.id && access.plan !== 'starter' && access.access.canUseWorkspace) return { outcome: 'completed', reason: 'subscription_verified', terminal: true, canRetryPayment: false, ...fields };
    return pending('backend_sync_pending', fields);
  }
  const legacyId = objectId(invoice.payment_intent);
  let intentId = legacyId;
  if (!intentId) {
    const payments = invoice.payments?.data ? invoice.payments : await stripe.payments(invoice.id);
    const payment = payments.data.find(p => p.is_default && p.payment?.type === 'payment_intent');
    if (payment && objectId(payment.invoice) !== invoice.id) throw billingError('Invoice payment binding mismatch', 'billing_binding_mismatch');
    if (!payment && payments.has_more) return pending('operation_unresolved', { ...fields, manualReviewRequired: true });
    intentId = objectId(payment?.payment?.payment_intent);
  }
  if (!intentId) return pending('backend_sync_pending', fields);
  const intent = await stripe.paymentIntents.retrieve(intentId);
  if (objectId(intent.customer) !== tenant.stripe_customer_id || intent.currency !== invoice.currency) throw billingError('Payment binding mismatch', 'billing_binding_mismatch');
  fields.paymentStatus = intent.status;
  if (intent.status === 'processing' || intent.status === 'requires_capture') return pending('payment_processing', fields);
  if (intent.status === 'succeeded') return pending('backend_sync_pending', fields);
  if (intent.status === 'canceled') return ended('payment_canceled', fields);
  if (intent.status === 'requires_action') return pending('payment_requires_action', { ...fields, canRetryPayment: true });
  if (intent.status === 'requires_payment_method' && intent.last_payment_error) return ended('payment_failed', { ...fields, terminal: false, canRetryPayment: true });
  return pending('payment_required', { ...fields, canRetryPayment: true });
}
function response(tenant, operation, cached, now, cooldown) {
  let state = cached || pending('verification_pending');
  const subscription = subscriptionView(tenant);
  if (tenant.stripe_subscription_id === operation.stripe_subscription_id) {
    if (operation.status === 'canceled') state = ended('subscription_canceled');
    else if (operation.status === 'incomplete_expired') state = ended('subscription_expired');
    else if (tenant.billing_verified_at && subscription.plan !== 'starter' && subscription.access.canUseWorkspace
      && tenant.billing_invoice_id === operation.stripe_invoice_id) state = { outcome: 'completed', reason: 'subscription_verified', terminal: true, canRetryPayment: false };
  }
  return { operationId: operation.id, subscriptionId: operation.stripe_subscription_id || null, invoiceId: operation.stripe_invoice_id || null,
    ...state, subscription, checkedAt: operation.reconciled_at || null,
    nextCheckAt: cooldown ? new Date(cooldown) : null, pollAfterSeconds: state.terminal || state.outcome === 'unsuccessful' ? 0 : Math.max(2, Math.ceil((cooldown - now) / 1000) || 2),
    synchronization: operation.reconciliation_error ? 'unavailable' : state.reason === 'backend_sync_pending' ? 'pending' : operation.reconciled_at ? 'synced' : 'pending' };
}
export async function operationStatus(tenantId, identifier) {
  const where = uuid.test(identifier) ? { id: identifier.toLowerCase() } : /^sub_[a-zA-Z0-9_-]+$/.test(identifier)
    ? { stripe_subscription_id: identifier } : /^cs_[a-zA-Z0-9_-]+$/.test(identifier) ? { stripe_session_id: identifier } : null;
  if (!where) throw billingError('Invalid billing operation identifier', 'invalid_billing_operation', 400);
  return sequelize.transaction(async transaction => {
    const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!tenant) throw billingError('Billing operation not found', 'billing_operation_not_found', 404);
    const operation = await BillingCheckout.findOne({ where: { ...where, tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!operation) throw billingError('Billing operation not found', 'billing_operation_not_found', 404);
    const now = Date.now();let cooldown = Math.max(new Date(operation.reconcile_after || 0).getTime(), new Date(tenant.billing_reconcile_after || 0).getTime());
    if (cooldown <= now) {
      const readerStripe = reader();
      try {
        const state = await authoritative(tenant, operation, transaction, readerStripe);
        cooldown = Date.now() + RECONCILE_MS;
        await operation.update({ status_snapshot: state, reconciled_at: new Date(), reconcile_after: new Date(cooldown), reconciliation_failures: 0, reconciliation_error: null }, { transaction });
      } catch (error) {
        const count = Math.min(operation.reconciliation_failures + 1, 10);
        cooldown = Date.now() + Math.min(300000, RECONCILE_MS * 2 ** (count - 1));
        const code = ['billing_binding_mismatch', 'reconciliation_request_limit'].includes(error.code) ? error.code : 'reconciliation_unavailable';
        await operation.update({ reconciliation_failures: count, reconciliation_error: code, reconcile_after: new Date(cooldown),
          status_snapshot: pending(code, { manualReviewRequired: code === 'billing_binding_mismatch' || code === 'reconciliation_request_limit' }) }, { transaction });
        console.error('Billing reconciliation deferred', { operationId: operation.id, code, attempt: count, requestId: error.requestId, errorType: error.name });
      }
      await tenant.update({ billing_reconcile_after: new Date(cooldown) }, { transaction });
    }
    let snapshot = operation.status_snapshot;
    if (tenant.stripe_subscription_id && operation.stripe_subscription_id && tenant.stripe_subscription_id !== operation.stripe_subscription_id) {
      const current = await BillingCheckout.findOne({ where: { tenant_id: tenantId, stripe_subscription_id: tenant.stripe_subscription_id }, transaction });
      const stamp = row => new Date(row.subscription_started_at || row.createdAt).getTime();
      if (current && stamp(current) >= stamp(operation)) snapshot = ended('subscription_replaced');
    }
    return response(tenant, operation, snapshot, Date.now(), cooldown);
  });
}
