import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';

import { clientIdentity } from '../src/api/middleware/clientIdentity.js';
import { registerLimiter } from '../src/api/middleware/rateLimiter.js';

test('Client identity and proxy protection', async (t) => {
  const previousSecret = process.env.INTERNAL_PROXY_SECRET;

  // Dummy secret used exclusively for testing.
  const secret = 'a'.repeat(64);

  process.env.INTERNAL_PROXY_SECRET = secret;

  const app = express();

  app.use(clientIdentity);

  app.get('/identity', (req, res) => {
    res.json({
      ip: req.verifiedClientIp ?? req.ip,
      verified: Boolean(req.verifiedClientIp)
    });
  });

  app.post('/register', registerLimiter, (req, res) => {
    res.sendStatus(201);
  });

  const server = app.listen(0, '127.0.0.1');

  await once(server, 'listening');

  const base = `http://127.0.0.1:${server.address().port}`;

  function proxyHeaders(ip, key = secret) {
    return {
      'X-ShopKit-Client-IP': ip,
      'X-ShopKit-Proxy-Secret': key
    };
  }

  try {
    await t.test('Direct requests use Express IP', async () => {
      const response = await fetch(`${base}/identity`);
      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.ip, '127.0.0.1');
      assert.equal(body.verified, false);
    });

    await t.test('Valid proxy identity is accepted', async () => {
      const response = await fetch(`${base}/identity`, {
        headers: proxyHeaders('203.0.113.10')
      });

      const body = await response.json();

      assert.equal(response.status, 200);
      assert.equal(body.ip, '203.0.113.10');
      assert.equal(body.verified, true);
    });

    await t.test('Incorrect secret is rejected', async () => {
      const response = await fetch(`${base}/identity`, {
        headers: proxyHeaders(
          '203.0.113.10',
          'b'.repeat(64)
        )
      });

      assert.equal(response.status, 403);
    });

    await t.test('Missing secret is rejected', async () => {
      const response = await fetch(`${base}/identity`, {
        headers: {
          'X-ShopKit-Client-IP': '203.0.113.10'
        }
      });

      assert.equal(response.status, 403);
    });

    await t.test('Missing client IP is rejected', async () => {
      const response = await fetch(`${base}/identity`, {
        headers: {
          'X-ShopKit-Proxy-Secret': secret
        }
      });

      assert.equal(response.status, 403);
    });

    await t.test('Invalid IP addresses are rejected', async () => {
      for (const ip of [
        'invalid-ip',
        '192.168.1.999',
        '203.0.113.10, 203.0.113.20'
      ]) {
        const response = await fetch(`${base}/identity`, {
          headers: proxyHeaders(ip)
        });

        assert.equal(response.status, 403);
      }
    });

    await t.test('Proxy headers rejected without configured secret', async () => {
      delete process.env.INTERNAL_PROXY_SECRET;

      try {
        const response = await fetch(`${base}/identity`, {
          headers: proxyHeaders('203.0.113.10')
        });

        assert.equal(response.status, 403);
      } finally {
        process.env.INTERNAL_PROXY_SECRET = secret;
      }
    });

    await t.test('Different clients have separate rate limits', async () => {
      for (let i = 0; i < 3; i++) {
        const response = await fetch(`${base}/register`, {
          method: 'POST',
          headers: proxyHeaders('203.0.113.10')
        });

        assert.equal(response.status, 201);
      }

      const blocked = await fetch(`${base}/register`, {
        method: 'POST',
        headers: proxyHeaders('203.0.113.10')
      });

      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get('retry-after'));

      const otherClient = await fetch(`${base}/register`, {
        method: 'POST',
        headers: proxyHeaders('203.0.113.20')
      });

      assert.equal(otherClient.status, 201);
    });

    await t.test('Equivalent IPv4 addresses share a limit', async () => {
      for (const ip of [
        '192.0.2.10',
        '::ffff:192.0.2.10',
        '::ffff:c000:20a'
      ]) {
        const response = await fetch(`${base}/register`, {
          method: 'POST',
          headers: proxyHeaders(ip)
        });

        assert.equal(response.status, 201);
      }

      const blocked = await fetch(`${base}/register`, {
        method: 'POST',
        headers: proxyHeaders('192.0.2.10')
      });

      assert.equal(blocked.status, 429);
    });

    await t.test('IPv6 addresses in the same subnet share a limit', async () => {
      for (const ip of [
        '2001:db8:abcd:1200::1',
        '2001:db8:abcd:1200::2',
        '2001:db8:abcd:1200::3'
      ]) {
        const response = await fetch(`${base}/register`, {
          method: 'POST',
          headers: proxyHeaders(ip)
        });

        assert.equal(response.status, 201);
      }

      const blocked = await fetch(`${base}/register`, {
        method: 'POST',
        headers: proxyHeaders('2001:db8:abcd:1200::4')
      });

      assert.equal(blocked.status, 429);
    });
  } finally {
    if (previousSecret === undefined) {
      delete process.env.INTERNAL_PROXY_SECRET;
    } else {
      process.env.INTERNAL_PROXY_SECRET = previousSecret;
    }

    server.closeAllConnections();

    await new Promise((resolve) => server.close(resolve));
  }
});
