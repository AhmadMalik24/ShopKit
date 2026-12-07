import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import security from '../src/config/security.js';
import setupSwagger from '../src/config/swagger.js';

test('Security middleware sets expected HTTP headers', async () => {
  const app = express();

  app.use(security);

  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  setupSwagger(app);

  const server = app.listen(0, '127.0.0.1');

  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    const response = await fetch(`${base}/health`);

    assert.equal(response.status, 200);

    assert.equal(
      response.headers.get('x-content-type-options'),
      'nosniff'
    );

    assert.equal(
      response.headers.get('x-frame-options'),
      'SAMEORIGIN'
    );

    assert.equal(
      response.headers.get('referrer-policy'),
      'no-referrer'
    );

    assert.equal(
      response.headers.get('x-powered-by'),
      null
    );

    const csp = response.headers.get('content-security-policy');

    assert.ok(csp);
    assert.match(csp, /script-src 'self'/);

    if (process.env.NODE_ENV === 'production') {
      assert.equal(
        response.headers.get('strict-transport-security'),
        'max-age=31536000'
      );

      assert.match(csp, /upgrade-insecure-requests/);
    } else {
      assert.equal(
        response.headers.get('strict-transport-security'),
        null
      );

      assert.doesNotMatch(csp, /upgrade-insecure-requests/);
    }

    assert.deepEqual(await response.json(), {
      status: 'ok'
    });

    const docs = await fetch(`${base}/api-docs/`);
    assert.equal(docs.status, 200);
    assert.match(await docs.text(), /swagger-ui/);

    const asset = await fetch(
      `${base}/api-docs/swagger-ui-bundle.js`
    );

    assert.equal(asset.status, 200);
    await asset.arrayBuffer();

  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

