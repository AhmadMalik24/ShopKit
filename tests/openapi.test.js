import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import SwaggerParser from '@apidevtools/swagger-parser';
import express from 'express';
import openapi from '../src/config/openapi.js';
import setupSwagger from '../src/config/swagger.js';

test('OpenAPI validates and generated export matches the live specification', async () => {
  await SwaggerParser.validate(structuredClone(openapi));
  const generated = JSON.parse(await readFile(new URL('../docs/openapi.json', import.meta.url), 'utf8'));
  assert.deepEqual(generated, openapi, 'Run npm run docs:generate after changing routes or schemas');
});

test('every registered route is documented and public checkout is implemented', async () => {
  const mappings = { dashboardRoutes: 'dashboard', authRoutes: 'auth', oauthRoutes: 'auth', templateRoutes: 'templates', tenantRoutes: 'tenants', blockRoutes: 'blocks', productRoutes: 'products', orderRoutes: 'orders', publicRoutes: 'public', uploadRoutes: 'uploads', stripeRoutes: 'stripe', billingRoutes: 'billing' };
  for (const [file, prefix] of Object.entries(mappings)) {
    const source = await readFile(new URL(`../src/api/routes/v1/${file}.js`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/router\.(get|post|put|delete|patch)\('([^']+)'/g)) {
      const path = (`/api/v1/${prefix}${match[2]}`).replace(/\/$/, '').replace(/:(\w+)/g, '{$1}');
      const operation = openapi.paths[path]?.[match[1]];
      assert.ok(operation, `${match[1].toUpperCase()} ${path}`);
      assert.notEqual(operation['x-implemented'], false);
    }
  }
  assert.equal(openapi.paths['/api/v1/public/orders'].post['x-implemented'], true);
  assert.deepEqual(openapi.paths['/api/v1/public/orders'].post.security, []);
  assert.ok(openapi.paths['/api/v1/public/orders'].post.responses['201']);
  assert.ok(openapi.paths['/api/v1/stripe/webhook'].post);
  assert.ok(openapi.paths['/api/v1/billing/webhook'].post);
  assert.equal(openapi.paths['/api/v1/products'].post['x-required-feature'],'canManageProducts');
  assert.deepEqual(openapi.paths['/api/v1/billing/subscription'].get.security,[{bearerAuth:[]}]);
  assert.deepEqual(openapi.paths['/api/v1/billing/webhook'].post.security,[]);
  assert.ok(openapi.paths['/health'].get);
  assert.ok(openapi.paths['/api/v1/billing/operations/{id}'].get);
  assert.ok(openapi.paths['/api/v1/blocks/draft'].put.parameters.some(p=>p.name==='Idempotency-Key'&&p.required));
  assert.deepEqual(openapi.paths['/api/v1/billing/operations/{id}'].get.security,[{bearerAuth:[]}]);
  const ids = Object.values(openapi.paths).flatMap(path => Object.values(path).map(op => op.operationId));
  assert.equal(new Set(ids).size, ids.length);
});

test('frontend security and payment semantics match the implemented contract', () => {
  const refresh = openapi.paths['/api/v1/auth/refresh-token'].post;
  assert.deepEqual(refresh.security, [{ refreshCookie: [] }]);
  assert.ok(openapi.components.schemas.RefreshResponse.properties.accessToken);
  assert.equal(openapi.components.schemas.RefreshResponse.properties.data, undefined);
  for (const path of ['/api/v1/stripe/wallet/recharge', '/api/v1/stripe/bank-accounts', '/api/v1/stripe/withdrawals']) {
    assert.ok(openapi.paths[path].post.parameters.some(p => p.name === 'Idempotency-Key' && p.required));
    assert.deepEqual(openapi.paths[path].post.security, [{ bearerAuth: [] }]);
  }
  assert.ok(!openapi.paths['/api/v1/stripe/onboarding'].put.parameters?.some(p => p.name === 'Idempotency-Key'));
  for (const method of ['get', 'post']) assert.deepEqual(openapi.paths['/api/v1/public/orders/{id}/payment'][method].security, [{ checkoutToken: [] }]);
  assert.equal(openapi.components.securitySchemes.checkoutToken.name, 'X-Checkout-Token');
  assert.ok(openapi.paths['/api/v1/public/orders/{id}/payment'].post.parameters.some(p => p.name === 'Idempotency-Key' && p.required));
  for (const path of ['/api/v1/orders/payments', '/api/v1/orders/{id}/payment', '/api/v1/stripe/transactions']) assert.deepEqual(openapi.paths[path].get.security, [{ bearerAuth: [] }]);
  assert.deepEqual(openapi.paths['/api/v1/stripe/webhook'].post.security, []);
  assert.ok(openapi.components.schemas.OnboardingRequest.required.includes('acceptTerms'));
  assert.ok(openapi.paths['/api/v1/stripe/withdrawals'].post.responses['409']);
  assert.equal(openapi.paths['/api/v1/billing/checkout-session'].post.responses['200'].content['application/json'].schema.properties.data.$ref,'#/components/schemas/SubscriptionPayment');
  assert.ok(openapi.components.schemas.SubscriptionPayment.required.includes('clientSecret'));
  assert.equal(openapi.components.schemas.SubscriptionPayment.properties.url,undefined);
});

test('Swagger UI and downloadable contract are served locally', async () => {
  const app = express();setupSwagger(app);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const spec = await fetch(base + '/api-docs/openapi.json');
    assert.equal(spec.status, 200);
    assert.deepEqual(await spec.json(), openapi);
    const page = await fetch(base + '/api-docs/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /swagger-ui/);
    const asset = await fetch(base + '/api-docs/swagger-ui-bundle.js');
    assert.equal(asset.status, 200);
    const init = await fetch(base + '/api-docs/swagger-ui-init.js');
    const config = await init.text();
    assert.match(config, /withCredentials/);
    assert.match(config, /persistAuthorization/);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
