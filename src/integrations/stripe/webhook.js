import { isBillingEvent, processBillingEvent } from '../billing/webhook.js';
import models, { sequelize } from '../../database/models/index.js';
import { getStripe } from '../../config/stripe.js';
import { toCents } from '../../utils/money.js';
import { syncAccount } from '../../api/services/stripeService.js';
const { StripeAccount, WalletPayment, WalletEntry, StripeEvent, Withdrawal, BankAccount, Payment, Order } = models;

export function verifyPayment(payment, intent) {
  if (payment.id !== intent.metadata?.payment_id || payment.tenant_id !== intent.metadata?.tenant_id ||
      payment.currency !== intent.currency || payment.amount_cents !== intent.amount ||
      ((payment.stripe_payment_id || payment.transaction_id) && (payment.stripe_payment_id || payment.transaction_id) !== intent.id)) throw new Error('Stripe payment does not match local payment');
  if (intent.status !== 'succeeded' || intent.amount_received !== payment.amount_cents) throw new Error('Stripe has not confirmed the full payment');
}
async function entry(account, key, amount, kind, referenceId, transaction) {
  if (await WalletEntry.findOne({ where: { entry_key: key }, transaction })) return;
  await WalletEntry.create({ tenant_id: account.tenant_id, entry_key: key, amount_cents: amount,
    kind, reference_id: referenceId }, { transaction });
  await account.increment('balance_cents', { by: amount, transaction });
}
async function linkedOrder(payment, intent, transaction) {
  const order = await Order.findOne({ where: { id: payment.order_id, tenant_id: payment.tenant_id }, transaction, lock: transaction.LOCK.UPDATE });
  if (!order || payment.type !== 'customer_order' || payment.method !== 'card'
    || intent.metadata?.order_id !== order.id || intent.metadata?.payment_id !== payment.id
    || intent.metadata?.tenant_id !== order.tenant_id || intent.currency !== 'usd' || payment.currency !== 'usd'
    || intent.amount !== payment.amount_cents || toCents(order.total_amount) !== payment.amount_cents
    || (payment.transaction_id && payment.transaction_id !== intent.id)) throw new Error('Stripe order payment mismatch');
  return order;
}
async function orderPaymentEvent(event, account, transaction) {
  const intent = event.data.object;
  if (event.account) throw new Error('Order payment must belong to the platform');
  const payment = await Payment.findByPk(intent.metadata.payment_id, { transaction });
  if (!payment || payment.tenant_id !== account.tenant_id) throw new Error('Order payment not found');
  const order = await linkedOrder(payment, intent, transaction);
  if (event.type === 'payment_intent.succeeded') {
    verifyPayment(payment, intent);
    await entry(account, `order_sale:${payment.id}`, payment.amount_cents, 'order_sale', payment.id, transaction);
    await payment.update({ transaction_id: intent.id, status: payment.refunded_cents === payment.amount_cents ? 'refunded' : 'completed',
      paid_at: payment.paid_at || new Date(), failure_code: null }, { transaction });
    await order.update({ payment_status: payment.refunded_cents === payment.amount_cents ? 'refunded' : payment.disputed_cents > 0 ? 'disputed' : 'paid' }, { transaction });
  } else if (!['completed', 'refunded'].includes(payment.status)) {
    await payment.update({ transaction_id: intent.id, status: 'failed', failure_code: intent.last_payment_error?.code || 'payment_failed' }, { transaction });
    await order.update({ payment_status: 'failed' }, { transaction });
  }
}
async function paymentEvent(event, account, transaction) {
  const intent = event.data.object;
  if (intent.metadata?.shopkit_action === 'order_payment') return orderPaymentEvent(event, account, transaction);
  if (intent.metadata?.shopkit_action !== 'wallet_recharge') return;
  if (event.account) throw new Error('Wallet recharge must belong to the platform');
  const payment = await WalletPayment.findByPk(intent.metadata.payment_id, { transaction });
  if (!payment) throw new Error('Pending payment not found');
  if (event.type === 'payment_intent.succeeded') {
    verifyPayment(payment, intent);
    await entry(account, `recharge:${payment.id}`, payment.amount_cents, 'recharge', payment.id, transaction);
    await payment.update({ stripe_payment_id: intent.id, status: payment.refunded_cents === payment.amount_cents ? 'refunded' : 'completed' }, { transaction });
  } else {
    if (payment.tenant_id !== account.tenant_id || ((payment.stripe_payment_id || payment.transaction_id) && (payment.stripe_payment_id || payment.transaction_id) !== intent.id)) throw new Error('Payment mismatch');
    if (!['completed', 'refunded'].includes(payment.status)) await payment.update({ stripe_payment_id: intent.id, status: 'failed' }, { transaction });
  }
}
async function refundOrDispute(event, account, transaction) {
  const stripe = getStripe();
  const object = event.data.object;
  const chargeId = event.type === 'charge.refunded' ? object.id : object.charge;
  const charge = await stripe.charges.retrieve(chargeId);
  const intentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
  const intent = await stripe.paymentIntents.retrieve(intentId);
  if (!['wallet_recharge', 'order_payment'].includes(intent.metadata?.shopkit_action)) return;
  const isOrder = intent.metadata.shopkit_action === 'order_payment';
  const payment = await (isOrder ? Payment : WalletPayment).findByPk(intent.metadata.payment_id, { transaction });
  if (!payment || payment.tenant_id !== account.tenant_id) throw new Error('Payment awaiting reconciliation');
  const order = isOrder ? await linkedOrder(payment, intent, transaction) : null;
  verifyPayment(payment, intent);
  // Success and refund events may arrive out of order: post the original credit once.
  await entry(account, isOrder ? `order_sale:${payment.id}` : `recharge:${payment.id}`, payment.amount_cents, isOrder ? 'order_sale' : 'recharge', payment.id, transaction);
  let disputed = payment.disputed_cents;
  if (event.type.startsWith('charge.dispute.')) {
    const dispute = await stripe.disputes.retrieve(object.id);
    disputed = ['won', 'warning_closed'].includes(dispute.status) ? 0 : dispute.amount;
  }
  const refunded = charge.amount_refunded;
  const held = (refund, dispute) => isOrder ? Math.min(payment.amount_cents, refund + dispute) : Math.max(refund, dispute);
  const previousDebit = held(payment.refunded_cents, payment.disputed_cents);
  const newDebit = held(refunded, disputed);
  await entry(account, `adjustment:${event.id}`, previousDebit - newDebit, isOrder ? 'order_refund_or_dispute' : 'refund_or_dispute', payment.id, transaction);
  await payment.update({ ...(isOrder ? { transaction_id: intent.id, paid_at: payment.paid_at || new Date() } : { stripe_payment_id: intent.id }), refunded_cents: refunded, disputed_cents: disputed,
    status: refunded === payment.amount_cents ? 'refunded' : 'completed' }, { transaction });
  if (order) await order.update({ payment_status: refunded === payment.amount_cents ? 'refunded' : disputed > 0 ? 'disputed' : 'paid' }, { transaction });
}
export async function processStripeEvent(event) {
  if (isBillingEvent(event.type)) return processBillingEvent(event);
  const object = event.data.object;
  const supported = ['payment_intent.succeeded', 'payment_intent.payment_failed', 'charge.refunded',
    'charge.dispute.created', 'charge.dispute.closed', 'account.updated', 'capability.updated',
    'person.updated', 'account.external_account.updated', 'payout.paid', 'payout.failed', 'payout.canceled', 'transfer.reversed'];
  if (!supported.includes(event.type)) return;
  let tenantId;
  if (event.type.startsWith('payment_intent.')) {
    if (!['wallet_recharge', 'order_payment'].includes(object.metadata?.shopkit_action)) return;
    tenantId = object.metadata.tenant_id;
  } else if (event.type === 'transfer.reversed') {
    if (!object.metadata?.withdrawal_id) return;
    tenantId = object.metadata.tenant_id;
  }
  else if (event.type.startsWith('charge.')) {
    if (event.account) return;
    const charge = event.type === 'charge.refunded' ? object : await getStripe().charges.retrieve(object.charge);
    if (!charge.payment_intent) return;
    const intent = await getStripe().paymentIntents.retrieve(typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent.id);
    if (!['wallet_recharge', 'order_payment'].includes(intent.metadata?.shopkit_action)) return;
    tenantId = intent.metadata.tenant_id;
  } else {
    const accountId = event.type === 'account.updated' ? object.id : event.account || object.account;
    const local = await StripeAccount.findOne({ where: { stripe_account_id: accountId } });
    if (!local) return;
    tenantId = local.tenant_id;
  }
  if (!tenantId) throw new Error('Missing wallet tenant association');
  await sequelize.transaction(async transaction => {
    const account = await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!account) throw new Error('Wallet not found');
    if (await StripeEvent.findOne({ where: { event_id: event.id }, transaction })) return;
    if (event.type.startsWith('payment_intent.')) await paymentEvent(event, account, transaction);
    else if (event.type.startsWith('charge.')) await refundOrDispute(event, account, transaction);
    else if (event.type === 'transfer.reversed') {
      const record = await Withdrawal.findByPk(object.metadata?.withdrawal_id, { transaction });
      if (!record || record.tenant_id !== tenantId || object.destination !== account.stripe_account_id) throw new Error('Transfer does not match withdrawal');
      if (record.stripe_transfer_id && record.stripe_transfer_id !== object.id) throw new Error('Transfer ID mismatch');
      // Never refund automatically if the payout may already have reached the bank.
      await record.update({ stripe_transfer_id: object.id, status: 'needs_review', failure_code: 'transfer_reversed' }, { transaction });
    } else if (event.type.startsWith('payout.')) {
      const payout = await getStripe().payouts.retrieve(object.id, {}, { stripeAccount: account.stripe_account_id });
      if (!payout.metadata?.withdrawal_id) return;
      const record = await Withdrawal.findByPk(payout.metadata.withdrawal_id, { transaction });
      if (!record || record.tenant_id !== tenantId || payout.amount !== record.net_cents || payout.currency !== 'usd') throw new Error('Payout mismatch');
      const bank = await BankAccount.findByPk(record.bank_account_id, { transaction });
      if (payout.destination !== bank.stripe_bank_id) throw new Error('Payout bank mismatch');
      if (record.stripe_payout_id && record.stripe_payout_id !== payout.id) return; // An older payout attempt.
      await record.update({ stripe_payout_id: payout.id,
        status: record.status === 'needs_review' ? 'needs_review' : payout.status === 'paid' ? 'completed' : ['failed', 'canceled'].includes(payout.status) ? 'payout_failed' : 'processing',
        failure_code: payout.failure_code || null }, { transaction });
    } else if (event.type === 'account.external_account.updated') {
      await BankAccount.update({ status: object.status }, { where: { stripe_bank_id: object.id, tenant_id: tenantId }, transaction });
    } else {
      // Fetch current state to prevent delayed events restoring stale capabilities.
      await syncAccount(await getStripe().accounts.retrieve(account.stripe_account_id), transaction);
    }
    await StripeEvent.create({ event_id: event.id, event_type: event.type }, { transaction });
  });
}
export default async function stripeWebhook(req, res) {
  let event;
  const secrets = [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_CONNECT_WEBHOOK_SECRET].filter(Boolean);
  if (!secrets.length) return res.status(503).json({ error: 'Stripe webhook is not configured' });
  for (const secret of secrets) {
    try {
      event = getStripe().webhooks.constructEvent(req.body, req.headers['stripe-signature'], secret);
      break;
    } catch { /* Try the other configured account context's signing secret. */ }
  }
  if (!event) return res.status(400).json({ error: 'Invalid Stripe webhook signature' });
  try {
    await processStripeEvent(event);
    return res.json({ received: true });
  } catch (error) {
    console.error('Stripe webhook processing failed:', { eventId: event.id, eventType: event.type, type: error.type || error.name, code: error.code, requestId: error.requestId });
    return res.status(500).json({ error: 'Webhook processing failed; retry required' });
  }
}
