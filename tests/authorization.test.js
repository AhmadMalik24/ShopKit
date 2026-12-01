import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const databaseUrl = process.env.AUTHORIZATION_TEST_DATABASE_URL;

test('store-owner authorization on management routes', { skip: !databaseUrl }, async t => {
  // This suite creates tables and fixtures only in this dedicated disposable DB.
  if (new URL(databaseUrl).pathname !== '/shopkit_authorization_test') {
    throw new Error('Use a disposable database named shopkit_authorization_test');
  }
  process.env.DATABASE_URL = databaseUrl;
  process.env.NODE_ENV = 'test';
  process.env.JWT_ACCESS_SECRET = 'shopkit-authorization-test-secret';
  process.env.JWT_ACCESS_TOKEN_EXPIRE = '15m';
  process.env.SUPABASE_URL = 'https://authorization-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'authorization-test-key';
  const { default: express } = await import('express');
  const { default: cookieParser } = await import('cookie-parser');
  const { default: models, sequelize } = await import('../src/database/models/index.js');
  const { default: routes } = await import('../src/api/routes/index.js');
  const { generateAccessToken } = await import('../src/utils/jwt.js');
  sequelize.options.logging = false;
  let server;
  try {
    await sequelize.sync({ force: true });
    const suffix = randomUUID();
    async function createOwner(label) {
      const tenant = await models.Tenant.create({ name: label, slug: `${label}-${suffix}` });
      const user = await models.User.create({ tenant_id: tenant.id, name: label, email: `${label}-${suffix}@example.com`, role: 'store_owner' });
      await tenant.update({ owner_id: user.id });
      return { user, tenant };
    }
    const a = await createOwner('owner-a');
    const b = await createOwner('owner-b');
    const customer = await models.User.create({ tenant_id: a.tenant.id, name: 'Customer', email: `customer-${suffix}@example.com`, role: 'customer' });
    const nonOwner = await models.User.create({ tenant_id: a.tenant.id, name: 'Other user', email: `non-owner-${suffix}@example.com`, role: 'store_owner' });
    const admin = await models.User.create({ name: 'Admin', email: `admin-${suffix}@example.com`, role: 'super_admin' });
    const product = await models.Product.create({ tenant_id: a.tenant.id, name: 'Protected product', price: 10 });
    const block = await models.Block.create({ tenant_id: a.tenant.id, type: 'hero', config: { title: 'Protected' } });
    const order = await models.Order.create({ tenant_id: a.tenant.id, order_number: `AUTH-${suffix}`, customer_name: 'Test buyer', customer_phone: '+12025550123' });
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api', routes);
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const base = `http://127.0.0.1:${server.address().port}/api/v1`;
    async function request(method, path, user, body, overrides = {}) {
      const headers = {};
      if (user) headers.authorization = `Bearer ${generateAccessToken({ user_id: user.id, tenant_id: user.tenant_id, role: user.role, ...overrides })}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
      return { status: response.status, body: await response.json() };
    }
    const management = [
      ['GET', '/blocks/draft'], ['PUT', '/blocks/draft'], ['GET', '/billing/operations/'+randomUUID()],
      ['GET', '/billing/subscription'], ['POST', '/billing/checkout-session'], ['POST', '/billing/portal-session'],
      ['GET', '/tenants/me'], ['PUT', '/tenants/me'], ['POST', '/tenants/me/apply-template'],
      ['POST', '/tenants/me/domain'], ['DELETE', '/tenants/me/domain'],
      ['GET', '/blocks'], ['GET', `/blocks/${block.id}`], ['POST', '/blocks'], ['PUT', '/blocks/reorder'], ['PUT', `/blocks/${block.id}`], ['DELETE', `/blocks/${block.id}`],
      ['GET', '/products'], ['GET', `/products/${product.id}`], ['POST', '/products'], ['PUT', '/products/reorder'], ['PUT', `/products/${product.id}`], ['DELETE', `/products/${product.id}`],
      ['GET', '/orders/payments'], ['GET', `/orders/${order.id}/payment`],
      ['GET', '/orders'], ['GET', `/orders/${order.id}`], ['PUT', `/orders/${order.id}/status`],
      ['POST', '/uploads/presign'], ['POST', '/uploads/delete'],
      ['GET', '/stripe/transactions'], ['GET', '/stripe/wallet'], ['GET', '/stripe/payments'], ['POST', '/stripe/wallet/recharge'],
      ['PUT', '/stripe/onboarding'], ['GET', '/stripe/onboarding'], ['POST', '/stripe/onboarding/persons'],
      ['POST', '/stripe/bank-accounts'], ['GET', '/stripe/bank-accounts'], ['DELETE', `/stripe/bank-accounts/${randomUUID()}`],
      ['POST', '/stripe/withdrawals'], ['GET', '/stripe/withdrawals'], ['POST', `/stripe/withdrawals/${randomUUID()}/retry`],
    ];
    await t.test('all management endpoints reject customers before validation or side effects', async () => {
      for (const [method, path] of management) {
        const response = await request(method, path, customer, ['GET', 'DELETE'].includes(method) ? undefined : {});
        assert.equal(response.status, 403, `${method} ${path}`);
        assert.equal(response.body.code, 'store_owner_required');
      }
      assert.equal((await product.reload()).name, 'Protected product');
      assert.equal((await order.reload()).status, 'pending');
      assert.equal((await a.tenant.reload()).name, 'owner-a');
      assert.ok(await models.Block.findByPk(block.id));
    });
    await t.test('all management endpoints require authentication', async () => {
      for (const [method, path] of management) {
        const response = await request(method, path, null, ['GET', 'DELETE'].includes(method) ? undefined : {});
        assert.equal(response.status, 401, `${method} ${path}`);
      }
    });
    await t.test('owners retain reads and writes across protected modules', async () => {
      for (const path of ['/tenants/me', '/blocks', '/products', '/orders', '/stripe/wallet', '/stripe/payments', '/stripe/bank-accounts', '/stripe/withdrawals', '/stripe/onboarding']) {
        assert.equal((await request('GET', path, a.user)).status, 200, path);
      }
      assert.equal((await request('PUT', '/tenants/me', a.user, { name: 'Owner update' })).status, 200);
      assert.equal((await request('PUT', `/products/${product.id}`, a.user, { price: 12 })).status, 200);
      assert.equal((await request('PUT', `/blocks/${block.id}`, a.user, { config: { title: 'Owner update' } })).status, 200);
      assert.equal((await request('PUT', `/orders/${order.id}/status`, a.user, { status: 'confirmed' })).status, 200);
      // Invalid payload is rejected by the upload controller only after owner authorization.
      assert.equal((await request('POST', '/uploads/presign', a.user, {})).status, 400);
    });
    await t.test('ownership, tenant membership and current database role are required', async () => {
      assert.equal((await request('GET', '/products', nonOwner)).status, 403);
      assert.equal((await request('GET', '/products', b.user, undefined, { tenant_id: a.tenant.id })).status, 403);
      assert.equal((await request('GET', '/products', customer, undefined, { role: 'store_owner' })).status, 403);
      assert.equal((await request('GET', '/products', admin)).status, 403);
      assert.equal((await request('GET', '/products', a.user, undefined, { user_id: randomUUID() })).status, 403);
      assert.equal((await request('GET', '/products', a.user, undefined, { tenant_id: 'invalid' })).status, 403);
      await a.user.update({ role: 'customer' });
      assert.equal((await request('GET', '/products', a.user, undefined, { role: 'store_owner' })).status, 403);
      await a.user.update({ role: 'store_owner' });
      await a.tenant.update({ owner_id: nonOwner.id });
      assert.equal((await request('GET', '/products', a.user)).status, 403);
      assert.equal((await request('GET', '/products', nonOwner)).status, 200);
      await a.tenant.update({ owner_id: a.user.id });
    });
    await t.test('cross-tenant resource filters still protect real owners', async () => {
      for (const path of [`/products/${product.id}`, `/blocks/${block.id}`, `/orders/${order.id}`]) {
        assert.equal((await request('GET', path, b.user)).status, 404, path);
      }
    });
    await t.test('public storefront and current-user routes remain accessible', async () => {
      assert.equal((await request('GET', `/public/tenant?slug=${a.tenant.slug}`, null)).status, 200);
      assert.equal((await request('GET', `/public/products?slug=${a.tenant.slug}`, null)).status, 200);
      assert.equal((await request('GET', '/templates', null)).status, 200);
      assert.equal((await request('GET', '/auth/me', customer)).status, 200);
    });
    await t.test('database verification failures deny access with safe JSON', async subtest => {
      subtest.mock.method(models.User, 'findOne', async () => { throw new Error('Private database failure'); });
      const response = await request('GET', '/products', a.user);
      assert.equal(response.status, 503);
      assert.equal(response.body.code, 'store_authorization_unavailable');
      assert.doesNotMatch(response.body.error, /Private database failure/);
    });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await sequelize.close();
  }
});
