import models, { sequelize } from '../../database/models/index.js';
import { getStripe } from '../../config/stripe.js';
import { planForPrice } from '../../config/billing.js';
import { objectId, validateSession, validatePrice } from '../../api/services/billingService.js';
const { Tenant, BillingCheckout, BillingEvent, BillingWebhookDelivery } = models;
const supported = new Set(['checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated',
  'customer.subscription.deleted', 'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.paid', 'invoice.payment_failed']);
const terminal = new Set(['canceled', 'incomplete_expired']);
export const isBillingEvent = type => supported.has(type);
const date = seconds => seconds ? new Date(seconds * 1000) : null;
const invoiceSubscription = invoice => objectId(invoice.parent?.subscription_details?.subscription || invoice.subscription);
export async function synchronizeSubscription(tenant, subscription, transaction, reader = getStripe()) {
  if (subscription.metadata?.shopkit_action !== 'store_subscription' || subscription.metadata?.tenant_id !== tenant.id
    || objectId(subscription.customer) !== tenant.stripe_customer_id) throw new Error('Subscription tenant/customer metadata mismatch');
  const checkout = await BillingCheckout.findOne({ where: { id: subscription.metadata.billing_checkout_id, tenant_id: tenant.id }, transaction });
  if (!checkout || (checkout.stripe_subscription_id && checkout.stripe_subscription_id !== subscription.id)) throw new Error('Subscription has no authorized checkout binding');
  let invoice = subscription.latest_invoice;
  if (typeof invoice === 'string') invoice = await reader.invoices.retrieve(invoice);
  if (invoice && (objectId(invoice.customer) !== tenant.stripe_customer_id || invoiceSubscription(invoice) !== subscription.id)) throw new Error('Subscription invoice binding mismatch');
  // Preserve historical invoice ownership even if this operation cannot replace current access.
  await checkout.update({ stripe_subscription_id: subscription.id, stripe_invoice_id: checkout.stripe_invoice_id || invoice?.id || null,
    status: subscription.status, reconcile_after: null }, { transaction });
  if (tenant.stripe_subscription_id && tenant.stripe_subscription_id !== subscription.id) {
    const current = await reader.subscriptions.retrieve(tenant.stripe_subscription_id);
    let currentOperation = await BillingCheckout.findOne({ where: { tenant_id: tenant.id, stripe_subscription_id: current.id }, transaction });
    if (!currentOperation && current.metadata?.billing_checkout_id) currentOperation = await BillingCheckout.findOne({ where: { id: current.metadata.billing_checkout_id, tenant_id: tenant.id }, transaction });
    const time = row => new Date(row.subscription_started_at || row.createdAt).getTime();
    if (currentOperation && time(currentOperation) >= time(checkout)) return { applied: false, reason: 'subscription_replaced' };
    if (!terminal.has(current.status)) return { applied: false, reason: subscription.status === 'incomplete' ? 'another_subscription_active' : 'subscription_conflict' };
    if (terminal.has(subscription.status)) return { applied: false, reason: 'subscription_replaced' };
    // Unknown ordering is not permission to resurrect a previous subscription.
    if (!currentOperation) return { applied: false, reason: 'subscription_conflict' };
  }
  const items = subscription.items?.data || [];
  const priceId = objectId(items[0]?.price), plan = planForPrice(priceId);
  let allowed = !!plan && items.length === 1 && !subscription.items?.has_more && items[0].quantity === 1;
  if (allowed) {
    try { validatePrice(await reader.prices.retrieve(priceId), plan); }
    catch (error) { if (error.code !== 'billing_price_mismatch') throw error; allowed = false; }
  }
  const periodEnd = items.length ? Math.min(...items.map(item => item.current_period_end || subscription.current_period_end || 0)) : 0;
  const paid = invoice?.status === 'paid' && invoice.amount_remaining === 0;
  const failed = invoice && invoice.status !== 'paid' && (subscription.status === 'past_due' || invoice.attempt_count > 0);
  const localStarter = tenant.subscription_plan === 'starter' && tenant.subscription_status === 'trialing' && !tenant.billing_verified_at;
  if (localStarter && ['incomplete', 'incomplete_expired', 'canceled'].includes(subscription.status)) {
    await tenant.update({ stripe_subscription_id: subscription.id, stripe_price_id: priceId || null,
      billing_invoice_id: invoice?.id || null, billing_paid_through: null }, { transaction });
    return { applied: true };
  }
  await tenant.update({ stripe_subscription_id: subscription.id, stripe_price_id: priceId || null,
    ...(plan ? { subscription_plan: plan.plan } : {}), subscription_status: subscription.status,
    current_period_end: date(periodEnd), trial_ends_at: date(subscription.trial_end),
    cancel_at_period_end: !!subscription.cancel_at_period_end, billing_verified_at: new Date(),
    billing_paid_through: allowed && paid && subscription.status === 'active' ? date(periodEnd) : null,
    billing_invoice_id: invoice?.id || null,
    billing_payment_failed_at: failed ? tenant.billing_invoice_id === invoice.id && tenant.billing_payment_failed_at
      ? tenant.billing_payment_failed_at : date(invoice.created) || new Date() : null,
    billing_paused: !allowed || !!subscription.pause_collection,
  }, { transaction });
  return { applied: true, ...(!allowed ? { reason: 'plan_unavailable' } : {}) };
}
async function recordDelivery(event, error) {
  try {
    await sequelize.transaction(async transaction => {
      const [delivery] = await BillingWebhookDelivery.findOrCreate({ where: { event_id: event.id }, defaults: { event_type: event.type }, transaction });
      await delivery.increment('attempts', { transaction });
      await delivery.update({ last_attempt_at: new Date(), processed_at: error ? delivery.processed_at : new Date(),
        error_code: error ? String(error.code || 'billing_processing_failed').slice(0, 100) : null,
        error_type: error ? String(error.type || error.name).slice(0, 100) : null, request_id: error?.requestId || null }, { transaction });
    });
  } catch (trackingError) {
    console.error('Billing delivery tracking unavailable', { eventId: event.id, errorType: trackingError.name });
  }
}
export async function processBillingEvent(event) {
  if (!supported.has(event.type) || event.account) return;
  try { await processEvent(event);await recordDelivery(event); }
  catch (error) {
    await recordDelivery(event, error);
    console.error('Billing event retry required', { eventId: event.id, eventType: event.type, code: error.code || 'billing_processing_failed', errorType: error.name, requestId: error.requestId });
    throw error;
  }
}
async function processEvent(event) {
  if (!supported.has(event.type) || event.account) return;
  const object = event.data.object;
  if ((event.type.startsWith('customer.subscription.') || event.type.startsWith('checkout.')) && object.metadata?.shopkit_action !== 'store_subscription') return;
  const customerId = objectId(object.customer);
  if (!customerId) return;
  const local = await Tenant.findOne({ where: { stripe_customer_id: customerId }, attributes: ['id'] });
  if (!local) return; // Unrelated platform invoices/customers are outside store billing.
  await sequelize.transaction(async transaction => {
    const tenant = await Tenant.findByPk(local.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (await BillingEvent.findByPk(event.id, { transaction })) return;
    let subscriptionId;
    if (event.type === 'checkout.session.completed') {
      const session = await getStripe().checkout.sessions.retrieve(object.id);
      const checkout = await BillingCheckout.findOne({ where: { id: session.metadata?.billing_checkout_id, tenant_id: tenant.id }, transaction });
      if (!checkout) throw new Error('Unknown billing checkout');
      validateSession(session, tenant, checkout);
      if (session.status !== 'complete') throw new Error('Billing checkout is not complete');
      await checkout.update({ stripe_session_id: session.id, status: 'complete' }, { transaction });
      subscriptionId = objectId(session.subscription);
      if (!subscriptionId) throw new Error('Completed subscription checkout is awaiting its subscription');
    } else if (event.type.startsWith('invoice.')) {
      const invoice = await getStripe().invoices.retrieve(object.id);
      if (objectId(invoice.customer) !== tenant.stripe_customer_id) throw new Error('Billing invoice customer mismatch');
      subscriptionId = invoiceSubscription(invoice);
    } else subscriptionId = object.id;
    if (subscriptionId) {
      // Retrieve inside the tenant lock so concurrent/delayed event snapshots never restore stale state.
      const subscription = await getStripe().subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
      if (subscription.metadata?.shopkit_action === 'store_subscription') await synchronizeSubscription(tenant, subscription, transaction);
    }
    await BillingEvent.create({ event_id: event.id, tenant_id: tenant.id, event_type: event.type }, { transaction });
  });
}
export default async function billingWebhook(req, res) {
  const secret = process.env.STRIPE_BILLING_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'Billing webhook is not configured' });
  let event;
  try { event = getStripe().webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret); }
  catch { return res.status(400).json({ error: 'Invalid Stripe webhook signature' }); }
  try { await processBillingEvent(event);return res.json({ received: true }); }
  catch (error) {
    console.error('Billing webhook processing failed', { eventId: event.id, type: event.type, errorType: error.name, code: error.code, requestId: error.requestId });
    return res.status(500).json({ error: 'Billing webhook processing failed; retry required' });
  }
}
