import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createOrderSchema } from '../src/api/validations/orderValidation.js';

const databaseUrl = process.env.CHECKOUT_TEST_DATABASE_URL;
test('checkout validation requires a body, positive quantities and delivery address', () => {
  const base = { customer_name: 'Test', customer_phone: '+12025550123', delivery_type: 'pickup', items: [{ product_id: crypto.randomUUID(), quantity: 1 }] };
  assert.ifError(createOrderSchema.validate(base).error);
  assert.ok(createOrderSchema.validate(undefined).error);
  assert.ok(createOrderSchema.validate({ ...base, items: [] }).error);
  assert.ok(createOrderSchema.validate({ ...base, items: [base.items[0], base.items[0]] }).error);
  assert.ok(createOrderSchema.validate({ ...base, delivery_type: 'courier' }).error);
  assert.ok(createOrderSchema.validate({ ...base, delivery_type: undefined }).error);
});

test('public checkout HTTP, accounting, isolation and transactions', { skip: !databaseUrl }, async t => {
  if (new URL(databaseUrl).pathname !== '/shopkit_checkout_test') throw new Error('Use a disposable database named shopkit_checkout_test');
  Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_ACCESS_SECRET: 'checkout-test-secret', JWT_ACCESS_TOKEN_EXPIRE: '15m' });
  const { default: express } = await import('express');
  const { default: publicRoutes } = await import('../src/api/routes/v1/publicRoutes.js');
  const { default: orderRoutes } = await import('../src/api/routes/v1/orderRoutes.js');
  const { default: models, sequelize } = await import('../src/database/models/index.js');
  const { generateAccessToken } = await import('../src/utils/jwt.js');
  const { createOrder } = await import('../src/api/services/orderService.js');
  sequelize.options.logging = false;
  let server;
  try {
    await sequelize.sync({ force: true });
    const run = crypto.randomUUID();
    async function store(label) {
      const tenant = await models.Tenant.create({ name: label, slug: `${label}-${run}`, custom_domain: `${label}-${run}.example.test` });
      const owner = await models.User.create({ name: label, email: `${label}-${run}@example.com`, role: 'store_owner', tenant_id: tenant.id });
      await tenant.update({ owner_id: owner.id });return { tenant, owner };
    }
    const a = await store('checkout-a'), b = await store('checkout-b');
    const p1 = await models.Product.create({ tenant_id: a.tenant.id, name: 'Ten cents', price: '0.10' });
    const p2 = await models.Product.create({ tenant_id: a.tenant.id, name: 'Twenty cents', price: '0.20' });
    const unavailable = await models.Product.create({ tenant_id: a.tenant.id, name: 'Hidden', price: 1, is_available: false });
    const foreign = await models.Product.create({ tenant_id: b.tenant.id, name: 'Other store', price: 1 });
    const free = await models.Product.create({ tenant_id: a.tenant.id, name: 'Free', price: 0 });
    const expensive = await models.Product.create({ tenant_id: a.tenant.id, name: 'Maximum price', price: '99999999.99' });
    const app = express();app.use(express.json());app.use('/api/v1/public', publicRoutes);app.use('/api/v1/orders', orderRoutes);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
    const cart = { customer_name: 'Checkout Buyer', customer_phone: '+12025550123', delivery_type: 'pickup', payment_method: 'cod', items: [{ product_id: p1.id, quantity: 2 }, { product_id: p2.id, quantity: 1 }] };
    async function submit(body = cart, query = `?slug=${a.tenant.slug}`, headers = {}) {
      const response = await fetch(baseUrl + '/public/orders' + query, { method: 'POST', headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json(), headers: response.headers };
    }
    let created;
    await t.test('guest creates an exact-total unpaid order; client prices and tenant are ignored', async () => {
      const response = await submit({ ...cart, tenant_id: b.tenant.id, total_amount: '0.01', payment_status: 'paid', items: cart.items.map(item => ({ ...item, price: '0.01', subtotal: '0.01' })) });
      assert.equal(response.status, 201);
      created = response.body.data.order;
      assert.equal(created.total_amount, '0.40');
      assert.equal(created.status, 'pending');
      assert.equal(created.payment_status, 'pending');
      const order = await models.Order.findByPk(created.id);
      assert.equal(order.tenant_id, a.tenant.id);
      assert.equal(order.total_amount, '0.40');
      assert.equal(order.delivery_fee, '0.00');
      const items = await models.OrderItem.findAll({ where: { order_id: order.id } });
      assert.equal(items.length, 2);
      assert.ok(items.every(item => item.tenant_id === a.tenant.id));
      assert.deepEqual(items.map(item => item.product_price).sort(), ['0.10', '0.20']);
    });
    await t.test('invalid, duplicate and non-positive cart quantities do not create orders', async () => {
      const before = await models.Order.count();
      for (const items of [[], [{ product_id: p1.id, quantity: -1 }], [{ product_id: p1.id, quantity: 0.5 }], [cart.items[0], cart.items[0]], [{ product_id: 'not-a-uuid', quantity: 1 }]]) {
        assert.equal((await submit({ ...cart, items })).status, 400);
      }
      assert.equal(await models.Order.count(), before);
    });
    await t.test('foreign, unavailable and missing products cannot be ordered', async () => {
      const before = await models.Order.count();
      for (const id of [foreign.id, unavailable.id, crypto.randomUUID()]) {
        const response = await submit({ ...cart, items: [{ product_id: id, quantity: 1 }] });
        assert.equal(response.status, 400);
        assert.ok(['invalid_products', 'unavailable_products'].includes(response.body.code));
      }
      assert.equal(await models.Order.count(), before);
      assert.equal((await submit(cart, '?slug=not-a-store')).status, 404);
    });
    await t.test('delivery requires an address and supported totals must fit the database', async () => {
      assert.equal((await submit({ ...cart, delivery_type: 'courier' })).status, 400);
      const delivery = await submit({ ...cart, delivery_type: 'courier', delivery_address: '123 Test Street' });
      assert.equal(delivery.status, 201);
      const tooLarge = await submit({ ...cart, items: [{ product_id: expensive.id, quantity: 2 }] });
      assert.equal(tooLarge.status, 400);
      assert.equal(tooLarge.body.code, 'order_total_exceeded');
    });
    await t.test('header store resolution, uppercase UUIDs and free products work', async () => {
      const response = await submit({ ...cart, items: [{ product_id: free.id.toUpperCase(), quantity: 1 }] }, '', { 'x-tenant-domain': a.tenant.custom_domain });
      assert.equal(response.status, 201);
      assert.equal(response.body.data.order.total_amount, '0.00');
    });
    await t.test('missing request body returns JSON validation error', async () => {
      const response = await fetch(baseUrl + '/public/orders?slug=' + a.tenant.slug, { method: 'POST' });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).success, false);
    });
    await t.test('concurrent orders have unique numbers without a count query', async () => {
      const orders = await Promise.all(Array.from({ length: 5 }, () => createOrder(a.tenant.id, cart)));
      assert.equal(new Set(orders.map(result => result.order.order_number)).size, 5);
      assert.ok(orders.every(result => result.order.order_number === `SK-${result.order.id}`));
    });
    await t.test('item insert failure rolls back order and returns safe JSON', async subtest => {
      const beforeOrders = await models.Order.count(), beforeItems = await models.OrderItem.count();
      subtest.mock.method(models.OrderItem, 'bulkCreate', async () => { throw new Error('Private database failure'); });
      const response = await submit();
      assert.equal(response.status, 500);
      assert.equal(response.body.code, 'order_creation_failed');
      assert.doesNotMatch(response.body.error, /Private database failure/);
      assert.equal(await models.Order.count(), beforeOrders);
      assert.equal(await models.OrderItem.count(), beforeItems);
    });
    await t.test('only the correct store owner can retrieve the created order', async () => {
      for (const [owner, status] of [[a.owner, 200], [b.owner, 404]]) {
        const response = await fetch(baseUrl + '/orders/' + created.id, { headers: { authorization: `Bearer ${generateAccessToken({ user_id: owner.id, tenant_id: owner.tenant_id, role: owner.role })}` } });
        assert.equal(response.status, status);
      }
      const guest = await fetch(baseUrl + '/orders/' + created.id);
      assert.equal(guest.status, 401);
    });
    await t.test('public order rate limit eventually returns JSON 429 without another order', async () => {
      let limited;
      for (let i = 0; i < 21; i++) {
        const before = await models.Order.count();
        const response = await submit();
        if (response.status === 429) { limited = response; assert.equal(await models.Order.count(), before); break; }
      }
      assert.ok(limited);
      assert.equal(limited.body.success, false);
      assert.ok(limited.headers.get('retry-after'));
    });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await sequelize.close();
  }
});
