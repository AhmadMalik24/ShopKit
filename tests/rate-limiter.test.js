
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';

import {
    loginLimiter,
    uploadLimiter,
} from '../src/api/middleware/rateLimiter.js';

test('Rate limiter protection', async (t) => {
    const app = express();

    app.use(express.json());

    // Simulate login without accessing the database.
    app.post('/login', loginLimiter, (req, res) => {
        if (req.body.email === 'success@example.com') {
            return res.status(200).json({ success: true });
        }

        return res.status(401).json({ success: false });
    });

    // Simulate authenticated uploads.
    app.post('/upload/:userId', (req, res, next) => {
        req.user = { user_id: req.params.userId };
        next();
    }, uploadLimiter, (req, res) => {
        res.sendStatus(200);
    });

    // Test the IP fallback without authentication.
    app.post('/upload', uploadLimiter, (req, res) => {
        res.sendStatus(200);
    });

    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const base = `http://127.0.0.1:${server.address().port}`;

    async function post(path, body = {}) {
        const response = await fetch(`${base}${path}`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
        });

        const result = {
            status: response.status,
            headers: response.headers,
            body: await response.text(),
        };

        return result;
    }

    try {
        await t.test('Blocks sixth failed login attempt', async () => {
            for (let i = 0; i < 5; i++) {
                const response = await post('/login', {
                    email: 'test@example.com',
                });

                assert.equal(response.status, 401);
            }

            const blocked = await post('/login', {
                email: ' TEST@EXAMPLE.COM ',
            });

            assert.equal(blocked.status, 429);
            assert.ok(blocked.headers.get('retry-after'));
            assert.ok(blocked.headers.get('ratelimit'));
        });

        await t.test('Handles invalid email types safely', async () => {
            for (const email of [123, {}, [], null]) {
                const response = await post('/login', { email });
                assert.equal(response.status, 401);
            }

            const missing = await post('/login');
            assert.equal(missing.status, 401);

            const blocked = await post('/login');
            assert.equal(blocked.status, 429);
        });

        await t.test('Successful logins are not penalized', async () => {
            for (let i = 0; i < 7; i++) {
                const response = await post('/login', {
                    email: 'success@example.com',
                });

                assert.equal(response.status, 200);
            }
        });

        await t.test('Blocks excessive uploads per user', async () => {
            for (let i = 0; i < 50; i++) {
                const response = await post('/upload/user-a');
                assert.equal(response.status, 200);
            }

            const blocked = await post('/upload/user-a');

            assert.equal(blocked.status, 429);
            assert.ok(blocked.headers.get('retry-after'));
        });

        await t.test('Different users have separate limits', async () => {
            const response = await post('/upload/user-b');
            assert.equal(response.status, 200);
        });

        await t.test('Upload IP fallback works', async () => {
            const response = await post('/upload');
            assert.equal(response.status, 200);
        });

    } finally {
        server.closeAllConnections();

        await new Promise(resolve => server.close(resolve));
    }
});
