import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createCorsMiddleware } from '../src/config/cors.js';

async function withServer(environment, run) {
  const app = express();
  app.set('trust proxy', 1);
  let mutations = 0;
  app.use(createCorsMiddleware(environment));
  app.post('/api/v1/stripe/wallet/recharge', (req, res) => { mutations++; res.json({ accepted: true }); });
  app.get('/api/v1/public/products', (req, res) => res.json({ products: [] }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    await run(`http://127.0.0.1:${server.address().port}`, () => mutations);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
const headerList = (response, name) => (response.headers.get(name) || '').toLowerCase().split(',').map(x => x.trim());

test('browser payment preflight allows auth, JSON and idempotency without executing an action', async () => {
  await withServer({ NODE_ENV: 'development' }, async (base, mutations) => {
    const response = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'OPTIONS', headers: {
      Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
    } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
    for (const name of ['authorization', 'content-type', 'idempotency-key']) assert.ok(headerList(response, 'access-control-allow-headers').includes(name));
    assert.ok(headerList(response, 'vary').includes('origin'));
    assert.equal(response.headers.get('access-control-max-age'), '600');
    assert.equal(mutations(), 0);
  });
});

test('public storefront preflight allows both tenant resolution headers', async () => {
  await withServer({ NODE_ENV: 'development' }, async base => {
    const response = await fetch(base + '/api/v1/public/products', { method: 'OPTIONS', headers: {
      Origin: 'http://127.0.0.1:5173', 'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'x-tenant-slug,x-tenant-domain,x-checkout-token',
    } });
    assert.equal(response.status, 204);
    for (const name of ['x-tenant-slug', 'x-tenant-domain', 'x-checkout-token']) assert.ok(headerList(response, 'access-control-allow-headers').includes(name));
  });
});

test('production uses exact configured origins and exposes retry/rate-limit headers', async () => {
  await withServer({ NODE_ENV: 'production', FRONTEND_URL: 'https://app.example.com/', CORS_ORIGINS: ' https://preview.example.com, https://admin.example.com ' }, async (base, mutations) => {
    for (const origin of ['https://app.example.com', 'https://preview.example.com', 'https://admin.example.com']) {
      const response = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'POST', headers: { Origin: origin } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
      for (const header of ['retry-after', 'ratelimit', 'ratelimit-policy']) assert.ok(headerList(response, 'access-control-expose-headers').includes(header));
    }
    assert.equal(mutations(), 3);
    for (const origin of ['https://app.example.com.attacker.test', 'http://app.example.com', 'http://localhost:5173']) {
      const response = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'POST', headers: { Origin: origin } });
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, 'cors_origin_denied');
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
    assert.equal(mutations(), 3);
  });
});

test('opaque and arbitrary development origins are rejected without side effects', async () => {
  await withServer({ NODE_ENV: 'development' }, async (base, mutations) => {
    for (const origin of ['null', 'https://unconfigured.example.com', 'http://localhost:9999']) {
      const response = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'POST', headers: { Origin: origin } });
      assert.equal(response.status, 403);
    }
    assert.equal(mutations(), 0);
  });
});

test('No-Origin clients and same-origin Swagger remain usable in production', async () => {
  await withServer({ NODE_ENV: 'production' }, async base => {
    const direct = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'POST' });
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('access-control-allow-origin'), null);
    const swagger = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'POST', headers: { Origin: base } });
    assert.equal(swagger.status, 200);
    assert.equal(swagger.headers.get('access-control-allow-origin'), base);
    const arbitrary = await fetch(base + '/api/v1/public/products', { headers: { Origin: 'https://not-configured.example.com' } });
    assert.equal(arbitrary.status, 403);
  });
});

test('additional origins work in development and arbitrary headers are not reflected', async () => {
  await withServer({ NODE_ENV: 'development', CORS_ORIGINS: 'https://configured.example.com' }, async base => {
    const response = await fetch(base + '/api/v1/stripe/wallet/recharge', { method: 'OPTIONS', headers: { Origin: 'https://configured.example.com', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-unapproved-header' } });
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), 'https://configured.example.com');
    assert.ok(!headerList(response, 'access-control-allow-headers').includes('x-unapproved-header'));
  });
});

test('invalid origin configuration fails clearly instead of allowing everything', () => {
  for (const origin of ['*', 'null', 'ftp://example.com', 'https://example.com/path', 'https://user:pass@example.com', 'https://example.com?query=1']) {
    assert.throws(() => createCorsMiddleware({ NODE_ENV: 'production', CORS_ORIGINS: origin }), /CORS_ORIGINS/);
  }
});
