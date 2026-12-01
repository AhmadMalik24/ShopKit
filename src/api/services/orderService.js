import { pageOptions } from '../../utils/pagination.js';
import { assertFeature } from '../../utils/subscriptionAccess.js';
// src/api/services/orderService.js
import { createHash, randomUUID } from 'node:crypto';
import models, { sequelize } from '../../database/models/index.js';

import { checkoutExpiresAt, issueCheckoutToken } from '../../utils/checkoutToken.js';
import { getStripe } from '../../config/stripe.js';
import { toCents } from '../../utils/money.js';
const { Order, OrderItem, Product, Tenant, Payment, StripeAccount } = models;

import {
    isValidTransition,
    getAllowedNextStatuses,
    isFinalStatus,
} from '../constant/orderStatusFlow.js';


const MAX_TOTAL_CENTS = 9999999999; // PostgreSQL DECIMAL(10,2).
const cartError = (message, code = 'invalid_cart') => Object.assign(new Error(message), { status: 400, code });
const decimal = cents => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
function productCents(price) {
    const value = String(price);
    if (!/^\d{1,8}(?:\.\d{1,2})?$/.test(value)) throw cartError('One or more product prices are invalid');
    const [whole, fraction = ''] = value.split('.');
    return Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
}

/** Public storefront order creation. Prices and tenant context are server-owned. */
export async function createOrder(tenantId, data, requestKey = null) {
    if (data.payment_method === 'card' && !requestKey) throw cartError('An Idempotency-Key is required for card checkout', 'idempotency_key_required');
    const fingerprint = createHash('sha256').update(JSON.stringify({
        name: data.customer_name, phone: data.customer_phone, address: data.delivery_address || '',
        delivery: data.delivery_type || 'local_delivery', method: data.payment_method || 'cod', notes: data.notes || '',
        items: data.items.map(({ product_id, quantity }) => ({ product_id, quantity })).sort((a, b) => a.product_id.localeCompare(b.product_id)),
    })).digest('hex');
    return sequelize.transaction(async transaction => {
        const tenant = await Tenant.findByPk(tenantId, { transaction, lock: transaction.LOCK.UPDATE });
        assertFeature(tenant, 'canAcceptOrders');
        if (requestKey) {
            const existing = await Order.unscoped().findOne({ where: { tenant_id: tenantId, checkout_request_key: requestKey }, transaction });
            if (existing) {
                if (existing.checkout_fingerprint !== fingerprint) throw Object.assign(new Error('Checkout key was used for different order details'), { status: 409, code: 'idempotency_key_conflict' });
                if (new Date(existing.checkout_expires_at).getTime() <= Date.now()) throw Object.assign(new Error('This checkout session expired; start a new checkout deliberately'), { status: 409, code: 'checkout_expired' });
                const items = await OrderItem.findAll({ where: { order_id: existing.id }, transaction });
                return orderResponse(existing, items, true);
            }
        }
        const productIds = data.items.map(item => item.product_id);
        const products = await Product.findAll({
            where: { id: productIds, tenant_id: tenantId },
            order: [['id', 'ASC']],
            transaction,
            lock: transaction.LOCK.SHARE,
        });
        if (products.length !== productIds.length) throw cartError('One or more products are invalid for this store', 'invalid_products');
        const byId = new Map(products.map(product => [product.id, product]));
        let subtotalCents = 0;
        const orderId = randomUUID();
        const itemsPayload = data.items.map(item => {
            const product = byId.get(item.product_id);
            if (!product || !product.is_available) throw cartError('One or more products are unavailable', 'unavailable_products');
            const unitCents = productCents(product.price);
            if (unitCents && item.quantity > Math.floor(MAX_TOTAL_CENTS / unitCents)) throw cartError('Order total exceeds the supported maximum', 'order_total_exceeded');
            const lineCents = unitCents * item.quantity;
            subtotalCents += lineCents;
            if (subtotalCents > MAX_TOTAL_CENTS) throw cartError('Order total exceeds the supported maximum', 'order_total_exceeded');
            return {
                tenant_id: tenantId, order_id: orderId, product_id: product.id,
                product_name: product.name, product_price: decimal(unitCents), quantity: item.quantity, subtotal: decimal(lineCents),
            };
        });
        const cardCents = data.payment_method === 'card' ? toCents(decimal(subtotalCents)) : null;
        const order = await Order.create({
            id: orderId,
            checkout_expires_at: checkoutExpiresAt(), checkout_request_key: requestKey, checkout_fingerprint: fingerprint,
            tenant_id: tenantId,
            // The UUID-backed number avoids the old COUNT+1 concurrency race.
            order_number: `SK-${orderId}`,
            customer_name: data.customer_name,
            customer_phone: data.customer_phone,
            delivery_address: data.delivery_address || null,
            delivery_type: data.delivery_type || 'local_delivery',
            status: 'pending',
            subtotal: decimal(subtotalCents),
            delivery_fee: '0.00',
            total_amount: decimal(subtotalCents),
            payment_method: data.payment_method || 'cod',
            payment_status: 'pending',
            notes: data.notes || null,
        }, { transaction });
        const items = await OrderItem.bulkCreate(itemsPayload, { transaction, validate: true });
        if (cardCents !== null) {
            await StripeAccount.findOrCreate({ where: { tenant_id: tenantId }, transaction });
            await Payment.create({ tenant_id: tenantId, order_id: order.id, type: 'customer_order', method: 'card',
                amount: decimal(subtotalCents), amount_cents: cardCents, currency: 'usd', status: 'pending' }, { transaction });
        }
        return orderResponse(order, items, false);
    });
}

function orderResponse(order, items, replayed) {
    return {
        order: { id: order.id, order_number: order.order_number, subtotal: order.subtotal,
            delivery_fee: order.delivery_fee, total_amount: order.total_amount, status: order.status,
            payment_method: order.payment_method, payment_status: order.payment_status },
        items, idempotencyReplayed: replayed,
        checkout: { token: issueCheckoutToken(order), expiresAt: order.checkout_expires_at,
            paymentRequired: order.payment_method === 'card' && order.status !== 'cancelled' && !['paid', 'refunded', 'disputed'].includes(order.payment_status), currency: 'usd' },
    };
}

/**
 * Store owner — list all orders for their tenant
 */
export async function listOrders(tenantId, page = null) {
    return await Order.findAll({
        ...pageOptions(page),
        where: { tenant_id: tenantId },
        order: [['created_at', 'DESC'], ['id', 'DESC']],
        include: [
            {
                model: OrderItem,
                as: 'items',
            },
        ],
    });
}

/**
 * Store owner — get one order with items
 */
export async function getOrderById(tenantId, orderId) {
    const order = await Order.findOne({
        where: { id: orderId, tenant_id: tenantId },
        include: [
            {
                model: OrderItem,
                as: 'items',
            },
        ],
    });
    if (!order) throw new Error('Order not found');
    return order;
}

/**
 * Store owner — update order status
 */
// src/api/services/orderService.js

export async function updateOrderStatus(tenantId, orderId, status) {
    return sequelize.transaction(async transaction => {
        // Use the same wallet → order lock order as payment requests/webhooks.
        await StripeAccount.findOne({ where: { tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
        const order = await Order.findOne({ where: { id: orderId, tenant_id: tenantId }, transaction, lock: transaction.LOCK.UPDATE });
        if (!order) throw new Error('Order not found');
        if (isFinalStatus(order.status)) throw new Error(`Order is "${order.status}" and cannot be changed further.`);
        if (!isValidTransition(order.status, status)) throw new Error(`Invalid status transition. Allowed: ${getAllowedNextStatuses(order.status).join(', ')}`);
        if (order.payment_method === 'card') {
            if (status !== 'cancelled' && order.payment_status !== 'paid') throw new Error('Card payment must be confirmed by Stripe before fulfilling this order');
            if (status === 'cancelled' && ['paid', 'disputed'].includes(order.payment_status)) throw new Error('Refund or resolve the card payment before cancelling this order');
            if (status === 'cancelled' && order.payment_status !== 'refunded') {
                const payment = await Payment.findOne({ where: { order_id: order.id, tenant_id: tenantId, method: 'card' }, transaction });
                if (payment?.transaction_id) {
                    const stripe = getStripe();
                    const intent = await stripe.paymentIntents.retrieve(payment.transaction_id);
                    if (intent.status === 'succeeded') throw new Error('Stripe received this payment. Wait for its webhook and refund it before cancellation');
                    if (intent.status !== 'canceled') await stripe.paymentIntents.cancel(intent.id, {}, { idempotencyKey: `shopkit-order-cancel-${payment.id}` });
                }
                if (payment) await payment.update({ status: 'failed', failure_code: 'order_cancelled' }, { transaction });
            }
        }
        await order.update({ status, ...(status === 'cancelled' && order.payment_method === 'card' && order.payment_status !== 'refunded' ? { payment_status: 'failed' } : {}), ...(status === 'delivered' && order.payment_method === 'cod' ? { payment_status: 'paid' } : {}) }, { transaction });
        return order;
    });
}
