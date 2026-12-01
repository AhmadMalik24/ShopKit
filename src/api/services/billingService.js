import models, { sequelize } from '../../database/models/index.js';
import { getStripe } from '../../config/stripe.js';
import { catalog, configuredPlan, billingUrls, billingError, trialDays, graceDays } from '../../config/billing.js';
import { subscriptionView } from '../../utils/subscriptionAccess.js';
const { Tenant, User, BillingCheckout, BillingCheckoutKey } = models;
const terminal = new Set(['canceled', 'incomplete_expired']);
export const objectId = value => typeof value === 'string' ? value : value?.id;
export function validatePrice(price, plan) {
  if (!price.active || price.id !== plan.priceId || price.currency !== 'usd' || price.type !== 'recurring'
    || price.recurring?.interval !== plan.interval || price.recurring?.interval_count !== 1
    || price.unit_amount !== plan.amountCents || (price.recurring?.usage_type && price.recurring.usage_type !== 'licensed')) {
    throw billingError('Configured Stripe price does not match the published plan price/currency/interval', 'billing_price_mismatch', 503);
  }
}
export async function listPlans() {
  const plans = await Promise.all(catalog().map(async plan => {
    if (plan.priceId) validatePrice(await getStripe().prices.retrieve(plan.priceId), plan);
    return { id: plan.id, plan: plan.plan, name: plan.name, amountCents: plan.amountCents, currency: plan.currency,
      interval: plan.interval, trialDays: plan.plan === 'starter' ? trialDays() : 0,
      available: plan.plan === 'starter' || !!plan.priceId, limits: plan.limits, features: plan.features };
  }));
  return { plans, trialWorkspaceAccess: true, paymentFailureGraceDays: graceDays() };
}
export async function getSubscription(tenantId) {
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant) throw billingError('Store not found', 'store_not_found', 404);
  return subscriptionView(tenant);
}
const subscriptionExpand = ['latest_invoice.confirmation_secret'];
const invoiceSubscription = invoice => objectId(invoice.parent?.subscription_details?.subscription || invoice.subscription);
async function detailedSubscription(stripe, id) {
  return stripe.subscriptions.retrieve(id, { expand: subscriptionExpand });
}
async function initialInvoice(stripe, subscription, attempt) {
  const invoice = typeof subscription.latest_invoice === 'string'
    ? await stripe.invoices.retrieve(subscription.latest_invoice, { expand: ['confirmation_secret'] }) : subscription.latest_invoice;
  if (!invoice || objectId(invoice.customer) !== objectId(subscription.customer) || invoiceSubscription(invoice) !== subscription.id
    || invoice.currency !== 'usd' || !Number.isSafeInteger(invoice.amount_due) || invoice.amount_due < 0
    || (attempt.stripe_invoice_id && invoice.id !== attempt.stripe_invoice_id)) {
    throw billingError('Subscription invoice binding needs reconciliation', 'billing_binding_mismatch');
  }
  return invoice;
}
async function bindPending(tenant, attempt, subscription, invoice, transaction) {
  await attempt.update({ stripe_subscription_id: subscription.id, stripe_invoice_id: invoice.id,
    status: subscription.status, flow: 'elements' }, { transaction });
  if (tenant.stripe_subscription_id !== subscription.id) {
    if (tenant.stripe_subscription_id && tenant.billing_verified_at && subscriptionView(tenant).access.canUseWorkspace) return;
    const localTrial = tenant.subscription_plan === 'starter' && tenant.subscription_status === 'trialing' && !tenant.billing_verified_at;
    await tenant.update({ stripe_subscription_id: subscription.id, stripe_price_id: attempt.stripe_price_id,
      billing_paid_through: null, billing_verified_at: null, billing_invoice_id: invoice.id,
      ...(!localTrial ? { subscription_status: 'incomplete', trial_ends_at: null, current_period_end: null } : {}),
    }, { transaction });
  }
}
function validateSubscription(subscription, tenant, attempt, plan) {
  const items = subscription.items?.data || [];
  if (objectId(subscription.customer) !== tenant.stripe_customer_id
    || subscription.metadata?.shopkit_action !== 'store_subscription' || subscription.metadata?.tenant_id !== tenant.id
    || subscription.metadata?.billing_checkout_id !== attempt.id
    || (attempt.stripe_subscription_id && subscription.id !== attempt.stripe_subscription_id)
    || items.length !== 1 || subscription.items?.has_more || items[0].quantity !== 1
    || objectId(items[0].price) !== attempt.stripe_price_id || attempt.stripe_price_id !== plan.priceId) {
    throw billingError('Subscription binding or selected plan needs reconciliation', 'billing_binding_mismatch');
  }
}
function paymentResult(subscription, invoice, replayed, operationId) {
  const awaitingPayment = invoice.status === 'open' && invoice.amount_remaining > 0;
  const clientSecret = awaitingPayment ? invoice.confirmation_secret?.client_secret
    || (typeof invoice.payment_intent === 'object' ? invoice.payment_intent?.client_secret : null) : null;
  if (awaitingPayment && !clientSecret) throw billingError('Invoice payment is not ready. Retry the same operation.', 'billing_payment_not_ready', 503);
  if (!awaitingPayment && invoice.status !== 'paid') throw billingError('Invoice needs reconciliation before payment', 'billing_needs_review');
  return { operationId, subscriptionId: subscription.id, status: subscription.status, clientSecret,
    amountCents: invoice.amount_due, currency: invoice.currency, invoiceId: invoice.id,
    requiresPayment: awaitingPayment, idempotencyReplayed: replayed };
}
async function bindKey(attempt, key, transaction) {
  if (attempt.request_key === key) return;
  const [alias] = await BillingCheckoutKey.findOrCreate({ where: { tenant_id: attempt.tenant_id, request_key: key },
    defaults: { billing_checkout_id: attempt.id }, transaction });
  if (alias.billing_checkout_id !== attempt.id) throw billingError('Operation key is already bound to another subscription', 'idempotency_key_conflict');
}
async function reconcileHosted(stripe, tenant, transaction) {
  const subscriptions = new Set();
  const attempts = await BillingCheckout.findAll({ where: { tenant_id: tenant.id, flow: 'hosted',
    status: ['pending', 'open', 'needs_review', 'complete'] }, transaction, order: [['created_at', 'ASC']] });
  for (const attempt of attempts) {
    let session;
    if (attempt.stripe_session_id) session = await stripe.checkout.sessions.retrieve(attempt.stripe_session_id);
    else {
      const sessions = await stripe.checkout.sessions.list({ customer: tenant.stripe_customer_id, limit: 100 });
      session = sessions.data.find(s => s.metadata?.billing_checkout_id === attempt.id);
      // An absent list result cannot prove that an uncertain legacy request won't finish later.
      if (!session) throw billingError('An uncertain hosted Checkout needs reconciliation before switching payment flows', 'billing_needs_review');
    }
    validateSession(session, tenant, attempt);
    if (session.status === 'open') {
      try { session = await stripe.checkout.sessions.expire(session.id, {}, { idempotencyKey: `shopkit-billing-expire-${attempt.id}` }); }
      catch (error) {
        const latest = await stripe.checkout.sessions.retrieve(session.id);
        if (latest.status === 'open') throw error;
        session = latest; // Completion can race expiration: adopt its subscription instead of creating another.
      }
      validateSession(session, tenant, attempt);
    }
    if (!['expired', 'complete'].includes(session.status)) throw billingError('Hosted Checkout has not been safely resolved', 'billing_needs_review');
    const subscriptionId = objectId(session.subscription);
    if (session.status === 'complete' && !subscriptionId) throw billingError('Completed Checkout is awaiting its subscription', 'billing_checkout_in_progress');
    if (subscriptionId) subscriptions.add(subscriptionId);
    await attempt.update({ stripe_session_id: session.id, status: session.status,
      ...(subscriptionId ? { stripe_subscription_id: subscriptionId } : {}) }, { transaction });
  }
  return subscriptions;
}
export async function createCheckout(tenantId, ownerId, planId, key) {
  const plan = configuredPlan(planId), stripe = getStripe();
  validatePrice(await stripe.prices.retrieve(plan.priceId), plan);
  // Persist the uncertainty clock before any customer request, even if a later SQL failure rolls back.
  await sequelize.transaction(async transaction => {
    const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!tenant || tenant.owner_id !== ownerId) throw billingError('Store owner access required', 'store_owner_required', 403);
    if (!tenant.stripe_customer_id && !tenant.billing_customer_started_at) {
      await tenant.update({ billing_customer_started_at: new Date() }, { transaction });
    }
  });
  const result = await sequelize.transaction(async transaction => {
    const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!tenant || tenant.owner_id !== ownerId) throw billingError('Store owner access required', 'store_owner_required', 403);
    let requested = await BillingCheckout.findOne({ where: { tenant_id: tenantId, request_key: key }, transaction });
    if (!requested) {
      const alias = await BillingCheckoutKey.findOne({ where: { tenant_id: tenantId, request_key: key }, transaction });
      if (alias) requested = await BillingCheckout.findByPk(alias.billing_checkout_id, { transaction });
    }
    if (requested && requested.plan_key !== planId) throw billingError('Idempotency key was used for another plan', 'idempotency_key_conflict');
    try {
      if (!tenant.stripe_customer_id) {
        if (tenant.billing_customer_started_at && Date.now() - tenant.billing_customer_started_at.getTime() > 23 * 3600000) throw billingError('Customer creation needs reconciliation before retrying', 'billing_needs_review');
        if (!tenant.billing_customer_started_at) await tenant.update({ billing_customer_started_at: new Date() }, { transaction });
        const owner = await User.findByPk(ownerId, { transaction, attributes: ['email'] });
        const customer = await stripe.customers.create({ email: owner.email, name: tenant.name,
          metadata: { shopkit_action: 'store_billing', tenant_id: tenantId } }, { idempotencyKey: `shopkit-billing-customer-${tenant.id}` });
        await tenant.update({ stripe_customer_id: customer.id }, { transaction });
      }
      const hostedIds = await reconcileHosted(stripe, tenant, transaction);
      const listed = await stripe.subscriptions.list({ customer: tenant.stripe_customer_id, status: 'all', limit: 100 });
      if (listed.has_more) throw billingError('Subscription history needs reconciliation', 'billing_needs_review');
      const known = new Map(listed.data.map(s => [s.id, s]));
      for (const id of new Set([tenant.stripe_subscription_id, requested?.stripe_subscription_id, ...hostedIds].filter(Boolean))) {
        known.set(id, await detailedSubscription(stripe, id));
      }
      const live = [...known.values()].filter(s => !terminal.has(s.status));
      if (live.length > 1) throw billingError('Multiple live subscriptions need reconciliation', 'billing_needs_review');
      if (live.length) {
        const subscription = await detailedSubscription(stripe, live[0].id);
        if (subscription.status !== 'incomplete') throw billingError('This store already has a subscription. Select Manage billing to change plans, invoices or cards.', 'subscription_already_exists');
        const attempt = await BillingCheckout.findOne({ where: { id: subscription.metadata?.billing_checkout_id, tenant_id: tenantId }, transaction });
        if (!attempt || attempt.plan_key !== planId) throw billingError('Finish or resolve the existing subscription before selecting another plan', 'billing_subscription_in_progress');
        if (requested?.stripe_subscription_id && requested.stripe_subscription_id !== subscription.id) throw billingError('This key belongs to another completed subscription operation', 'billing_operation_completed');
        validateSubscription(subscription, tenant, attempt, plan);
        await bindKey(attempt, key, transaction);
        const invoice = await initialInvoice(stripe, subscription, attempt);
        await bindPending(tenant, attempt, subscription, invoice, transaction);
        return paymentResult(subscription, invoice, true, attempt.id);
      }
      if (requested?.stripe_subscription_id) throw billingError('This subscription has ended. Start a deliberate new operation with a new key.', 'billing_operation_completed');
      let attempt = requested;
      if (!attempt) {
        const pending = await BillingCheckout.findAll({ where: { tenant_id: tenantId, flow: 'elements',
          status: ['pending', 'needs_review'] }, transaction, order: [['created_at', 'ASC']] });
        if (pending.length > 1) throw billingError('Pending subscription operations need reconciliation', 'billing_needs_review');
        attempt = pending[0];
        if (attempt && attempt.plan_key !== planId) throw billingError('Resolve the existing payment operation before switching plans', 'billing_subscription_in_progress');
      }
      const replayed = !!attempt;
      const durableCreation = !!requested && requested.id === attempt?.id && attempt.flow === 'elements' && !!attempt.subscription_started_at;
      if (!attempt) attempt = await BillingCheckout.create({ tenant_id: tenantId, request_key: key, plan_key: planId,
        stripe_price_id: plan.priceId, flow: 'elements', expires_at: new Date(Date.now() + 23 * 3600000) }, { transaction });
      await bindKey(attempt, key, transaction);
      if (attempt.stripe_price_id !== plan.priceId) throw billingError('Plan price changed. Reconcile the original operation before continuing.', 'billing_price_changed');
      if (attempt.flow === 'hosted') await attempt.update({ flow: 'elements', status: 'pending', subscription_started_at: new Date(),
        expires_at: new Date(Date.now() + 23 * 3600000) }, { transaction });
      if (!attempt.subscription_started_at) await attempt.update({ subscription_started_at: new Date() }, { transaction });
      if (Date.now() - attempt.subscription_started_at.getTime() >= 23 * 3600000 || attempt.status === 'needs_review') {
        await attempt.update({ status: 'needs_review' }, { transaction });
        throw billingError('Uncertain subscription creation needs reconciliation before retrying', 'billing_needs_review');
      }
      // Commit the customer, operation UUID, clock and retry binding before creating anything billable.
      // A failed post-Stripe SQL transaction can then recover the same provider operation safely.
      if (!durableCreation) return { resumeAfterCommit: true, newOperation: !replayed };
      const metadata = { shopkit_action: 'store_subscription', tenant_id: tenantId, billing_checkout_id: attempt.id };
      const subscription = await stripe.subscriptions.create({ customer: tenant.stripe_customer_id,
        items: [{ price: attempt.stripe_price_id, quantity: 1 }], collection_method: 'charge_automatically',
        payment_behavior: 'default_incomplete', payment_settings: { save_default_payment_method: 'on_subscription' },
        metadata, expand: subscriptionExpand }, { idempotencyKey: `shopkit-billing-subscription-${attempt.id}` });
      validateSubscription(subscription, tenant, attempt, plan);
      // Save identifiers before inspecting/returning the invoice secret, even if expansion is incomplete.
      await attempt.update({ stripe_subscription_id: subscription.id, status: subscription.status }, { transaction });
      const invoice = await initialInvoice(stripe, subscription, attempt);
      await bindPending(tenant, attempt, subscription, invoice, transaction);
      return paymentResult(subscription, invoice, replayed, attempt.id);
    } catch (error) { return { requestError: error }; } // Preserve known IDs and stable operation bindings.
  });
  if (result.requestError) throw result.requestError;
  if (result.resumeAfterCommit) {
    const resumed = await createCheckout(tenantId, ownerId, planId, key);
    if (result.newOperation) resumed.idempotencyReplayed = false;
    return resumed;
  }
  return result;
}
export function validateSession(session, tenant, attempt) {
  if (session.mode !== 'subscription' || objectId(session.customer) !== tenant.stripe_customer_id
    || session.client_reference_id !== tenant.id || session.metadata?.tenant_id !== tenant.id
    || session.metadata?.shopkit_action !== 'store_subscription' || session.metadata?.billing_checkout_id !== attempt.id
    || (attempt.stripe_session_id && session.id !== attempt.stripe_session_id)) throw billingError('Checkout binding mismatch', 'billing_binding_mismatch');
}
export async function createPortal(tenantId) {
  const tenant = await Tenant.findByPk(tenantId);
  if (!tenant?.stripe_customer_id) throw billingError('No billing customer exists for this store yet', 'billing_customer_missing');
  const session = await getStripe().billingPortal.sessions.create({ customer: tenant.stripe_customer_id, return_url: billingUrls().portal,
    ...(process.env.STRIPE_BILLING_PORTAL_CONFIGURATION ? { configuration: process.env.STRIPE_BILLING_PORTAL_CONFIGURATION } : {}) });
  return { url: session.url };
}
