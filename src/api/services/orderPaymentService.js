import { pageOptions } from '../../utils/pagination.js';
import { createHash } from 'node:crypto';
import models, { sequelize } from '../../database/models/index.js';
import { verifyCheckoutToken } from '../../utils/checkoutToken.js';
import { getStripe } from '../../config/stripe.js';
import { toCents } from '../../utils/money.js';
const { Order, Payment, OrderPaymentAttempt, StripeAccount } = models;
export const paymentError = (message, code, status = 409) => Object.assign(new Error(message), { status, code });

async function guestOrder(tenantId, id, token, transaction, lock = false) {
  verifyCheckoutToken(token, tenantId, id);
  const order = await Order.unscoped().findOne({ where: { id, tenant_id: tenantId }, transaction,
    ...(lock ? { lock: transaction.LOCK.UPDATE } : {}) });
  if (!order || !order.checkout_expires_at || new Date(order.checkout_expires_at).getTime() <= Date.now()) {
    throw paymentError('Checkout access is invalid or expired.', 'checkout_access_denied', 403);
  }
  return order;
}
export async function orderPaymentStatus(tenantId, id, token) {
  const order = await guestOrder(tenantId, id, token);
  const payment = await Payment.findOne({ where: { order_id: id, tenant_id: tenantId, type: 'customer_order', method: 'card' } });
  return { orderId: id, orderNumber: order.order_number, orderStatus: order.status,
    paymentMethod: order.payment_method, paymentStatus: order.payment_status,
    payment: payment ? { id: payment.id, status: payment.status, amountCents: payment.amount_cents,
      currency: payment.currency, refundedCents: payment.refunded_cents, disputedCents: payment.disputed_cents } : null };
}
function intentMatches(payment, order, intent) {
  if (intent.id !== payment.transaction_id || intent.amount !== payment.amount_cents || intent.currency !== 'usd'
    || intent.metadata?.shopkit_action !== 'order_payment' || intent.metadata.payment_id !== payment.id
    || intent.metadata.order_id !== order.id || intent.metadata.tenant_id !== order.tenant_id
    || toCents(order.total_amount) !== payment.amount_cents) throw paymentError('Payment needs reconciliation.', 'payment_mismatch');
}
function result(order, payment, intent, replayed) {
  return { orderId: order.id, paymentId: payment.id, paymentIntentId: payment.transaction_id,
    amountCents: payment.amount_cents, currency: payment.currency, paymentStatus: order.payment_status,
    status: payment.status, stripeStatus: intent?.status || (payment.status === 'completed' ? 'succeeded' : payment.status),
    clientSecret: ['requires_action', 'requires_confirmation'].includes(intent?.status) ? intent.client_secret : null,
    alreadyPaid: ['paid', 'refunded', 'disputed'].includes(order.payment_status),
    idempotencyReplayed: replayed, failureCode: intent?.last_payment_error?.code || payment.failure_code || null };
}
export async function payOrder(tenantId, id, token, data, key) {
  // Verify access before locking any wallet or making a Stripe request.
  await guestOrder(tenantId, id, token);
  const output = await sequelize.transaction(async transaction => {
    await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    const order = await guestOrder(tenantId, id, token, transaction, true);
    if (order.payment_method !== 'card') throw paymentError('This is a cash-on-delivery order; no online payment is required.', 'order_not_payable_online');
    if (order.status === 'cancelled') throw paymentError('This order is cancelled.', 'order_cancelled');
    const payment = await Payment.findOne({ where: { order_id: id, tenant_id: tenantId, type: 'customer_order', method: 'card' }, transaction, lock: transaction.LOCK.UPDATE });
    if (!payment) throw paymentError('No card checkout is available for this order.', 'order_payment_missing');
    if (['paid', 'refunded', 'disputed'].includes(order.payment_status)) return result(order, payment, null, true);
    const [attempt, created] = await OrderPaymentAttempt.findOrCreate({ where: { payment_id: payment.id, request_key: key },
      defaults: { payment_method_id: data.paymentMethodId }, transaction });
    if (attempt.payment_method_id !== data.paymentMethodId) throw paymentError('Payment attempt key was used with a different payment method.', 'idempotency_key_conflict');
    const stripe = getStripe();
    try {
      let intent;
      if (!payment.transaction_id) {
        // Checkout tokens expire before Stripe's minimum idempotency retention.
        intent = await stripe.paymentIntents.create({ amount: payment.amount_cents, currency: 'usd',
          automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          metadata: { shopkit_action: 'order_payment', tenant_id: tenantId, order_id: id, payment_id: payment.id } },
        { idempotencyKey: `shopkit-order-intent-${payment.id}` });
        await payment.update({ transaction_id: intent.id }, { transaction });
      } else intent = await stripe.paymentIntents.retrieve(payment.transaction_id);
      intentMatches(payment, order, intent);
      if (['requires_payment_method', 'requires_confirmation'].includes(intent.status)) {
        try {
          intent = await stripe.paymentIntents.confirm(intent.id, { payment_method: data.paymentMethodId },
            { idempotencyKey: `shopkit-order-confirm-${payment.id}-${createHash('sha256').update(key).digest('hex')}` });
        } catch (error) {
          if (!error.payment_intent) throw error;
          intent = typeof error.payment_intent === 'string' ? await stripe.paymentIntents.retrieve(error.payment_intent) : error.payment_intent;
        }
        intentMatches(payment, order, intent);
      }
      if (['requires_payment_method', 'canceled'].includes(intent.status)) {
        await payment.update({ status: 'failed', failure_code: intent.last_payment_error?.code || 'payment_failed' }, { transaction });
        await order.update({ payment_status: 'failed' }, { transaction });
      }
      else if (payment.status === 'failed') {
        await payment.update({ status: 'pending', failure_code: null }, { transaction });
        await order.update({ payment_status: 'pending' }, { transaction });
      }
      // Even a Stripe succeeded response cannot credit the wallet or mark paid here.
      return result(order, payment, intent, !created);
    } catch (error) {
      // Preserve the attempt binding and Stripe ID when a response is uncertain.
      return { requestError: error };
    }
  });
  if (output.requestError) throw output.requestError;
  return output;
}
export const listOrderPayments = (tenantId, page = null) => Payment.findAll({ where: { tenant_id: tenantId, type: 'customer_order', method: 'card' },
  include: [{ model: Order, as: 'order', attributes: ['id', 'order_number', 'status', 'payment_status'] }], order: [['created_at', 'DESC'], ['id', 'DESC']], limit: 100, ...pageOptions(page) });
export async function getOrderPayment(tenantId, orderId) {
  const payment = await Payment.findOne({ where: { tenant_id: tenantId, order_id: orderId, type: 'customer_order', method: 'card' } });
  if (!payment) throw paymentError('Order card payment not found.', 'order_payment_missing', 404);
  return payment;
}
