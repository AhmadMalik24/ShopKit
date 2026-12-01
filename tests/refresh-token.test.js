import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const databaseUrl = process.env.REFRESH_TEST_DATABASE_URL;
test('refresh-token uniqueness, rotation and migration', { skip: !databaseUrl }, async t => {
  if (new URL(databaseUrl).pathname !== '/shopkit_refresh_test') throw new Error('Use a disposable database named shopkit_refresh_test');
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_ACCESS_SECRET: 'refresh-test-access',
    JWT_REFRESH_SECRET: 'refresh-test-refresh', JWT_ACCESS_TOKEN_EXPIRE: '15m', JWT_REFRESH_TOKEN_EXPIRE: '2h',
  });
  const { default: jwt } = await import('jsonwebtoken');
  const { default: models, sequelize } = await import('../src/database/models/index.js');
  const { tokenService, refreshTokenService, revokeRefreshToken } = await import('../src/api/services/tokenService.js');
  const { createRequire } = await import('node:module');
  const migration = createRequire(import.meta.url)('../src/database/migrations/20261116010000-unique-refresh-token-hashes.cjs');
  sequelize.options.logging = false;
  const hash = token => crypto.createHash('sha256').update(token).digest('hex');
  const user = () => models.User.create({ name: 'Refresh test', email: `refresh-${crypto.randomUUID()}@example.com`, role: 'customer' });
  let server;
  try {
    await sequelize.sync({ force: true });
    await t.test('rapid issuance and rotation always produce unique JWT IDs', async () => {
      const account = await user();
      const pairs = await Promise.all(Array.from({ length: 10 }, () => tokenService(account)));
      assert.equal(new Set(pairs.map(p => p.refreshToken)).size, 10);
      assert.equal(new Set(pairs.map(p => jwt.decode(p.refreshToken).jti)).size, 10);
      let current = pairs[0].refreshToken;
      for (let i = 0; i < 4; i++) {
        const next = await refreshTokenService(current);
        assert.notEqual(next.refreshToken, current);
        await assert.rejects(refreshTokenService(current), e => e.status === 401);
        const old = await models.RefreshToken.findOne({ where: { token_hash: hash(current) } });
        assert.ok(old.revoked_at);
        current = next.refreshToken;
      }
    });
    await t.test('concurrent consumers rotate a token exactly once', async () => {
      const account = await user();
      const pair = await tokenService(account);
      const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => refreshTokenService(pair.refreshToken)));
      assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
      for (const o of outcomes.filter(o => o.status === 'rejected')) assert.equal(o.reason.status, 401);
      assert.equal(await models.RefreshToken.count({ where: { user_id: account.id, revoked_at: null } }), 1);
    });
    await t.test('replacement insert failure rolls back token consumption', async subtest => {
      const account = await user();
      const pair = await tokenService(account);
      const original = models.RefreshToken.create;
      const mock = subtest.mock.method(models.RefreshToken, 'create', async () => { throw new Error('Simulated insert failure'); });
      await assert.rejects(refreshTokenService(pair.refreshToken), /Simulated insert failure/);
      mock.mock.restore();
      assert.equal(models.RefreshToken.create, original);
      const stored = await models.RefreshToken.findOne({ where: { token_hash: hash(pair.refreshToken) } });
      assert.equal(stored.revoked_at, null);
      assert.ok((await refreshTokenService(pair.refreshToken)).refreshToken);
    });
    await t.test('logout, expiration, wrong token type, legacy JWTs and deleted users are rejected', async () => {
      const account = await user();
      const pair = await tokenService(account);
      await revokeRefreshToken(pair.refreshToken);
      await assert.rejects(refreshTokenService(pair.refreshToken), e => e.status === 401);
      const expiring = await tokenService(account);
      await models.RefreshToken.update({ expires_at: new Date(0) }, { where: { token_hash: hash(expiring.refreshToken) } });
      await assert.rejects(refreshTokenService(expiring.refreshToken), e => e.status === 401);
      const legacy = jwt.sign({ user_id: account.id, type: 'refresh' }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1h' });
      const wrongType = jwt.sign({ user_id: account.id, type: 'access', jti: crypto.randomUUID() }, process.env.JWT_REFRESH_SECRET, { expiresIn: '1h' });
      for (const invalid of [legacy, wrongType, 'invalid.jwt']) await assert.rejects(refreshTokenService(invalid), e => e.status === 401);
      const deleted = await user();
      const orphan = await tokenService(deleted);
      // Simulate the real migration's ON DELETE CASCADE in this sync-built fixture.
      await models.RefreshToken.destroy({ where: { user_id: deleted.id } });
      await deleted.destroy();
      await assert.rejects(refreshTokenService(orphan.refreshToken), e => e.status === 401);
    });
    await t.test('rotation uses current identity and aligns stored expiry with the JWT', async () => {
      const account = await user();
      const pair = await tokenService(account);
      await account.update({ role: 'store_owner' });
      const next = await refreshTokenService(pair.refreshToken);
      assert.equal(jwt.decode(next.accessToken).role, 'store_owner');
      const stored = await models.RefreshToken.findOne({ where: { token_hash: hash(next.refreshToken) } });
      assert.equal(stored.expires_at.getTime(), jwt.decode(next.refreshToken).exp * 1000);
    });
    await t.test('migration revokes duplicate legacy sessions and enforces hash uniqueness', async () => {
      const q = sequelize.getQueryInterface();
      await q.removeIndex('refresh_tokens', 'refresh_tokens_token_hash_unique');
      const account = await user();
      const duplicate = `legacy-${crypto.randomUUID()}`;
      for (let i = 0; i < 2; i++) await models.RefreshToken.create({ user_id: account.id, token_hash: duplicate, expires_at: new Date(Date.now() + 60000) });
      await migration.up(q);
      assert.equal(await models.RefreshToken.count({ where: { token_hash: duplicate } }), 0);
      const pair = await tokenService(account);
      await assert.rejects(models.RefreshToken.create({ user_id: account.id, token_hash: hash(pair.refreshToken), expires_at: new Date(Date.now() + 60000) }), e => e.name === 'SequelizeUniqueConstraintError');
      await migration.down(q);
      await migration.up(q);
    });
    await t.test('HTTP refresh rotates cookies, returns root accessToken and rejects replay', async () => {
      const { default: express } = await import('express');
      const { default: cookieParser } = await import('cookie-parser');
      const { default: authRoutes } = await import('../src/api/routes/v1/authRoutes.js');
      const { default: bcrypt } = await import('bcryptjs');
      const account = await user();
      await account.update({ password_hash: await bcrypt.hash('Password123!', 10) });
      const app = express();app.use(express.json());app.use(cookieParser());app.use('/api/v1/auth', authRoutes);
      server = app.listen(0, '127.0.0.1');
      await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
      const base = `http://127.0.0.1:${server.address().port}/api/v1/auth`;
      const login = await fetch(base + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: account.email, password: 'Password123!' }) });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get('set-cookie');
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      const maxAge = Number(setCookie.match(/Max-Age=(\d+)/)[1]);
      assert.ok(maxAge >= 7198 && maxAge <= 7200);
      const cookie = setCookie.split(';')[0];
      const responses = await Promise.all([0, 1].map(() => fetch(base + '/refresh-token', { method: 'POST', headers: { cookie } })));
      assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
      const success = responses.find(r => r.status === 200);
      const payload = await success.json();
      assert.ok(payload.accessToken);
      assert.equal(payload.data, undefined);
      const rotated = success.headers.get('set-cookie').split(';')[0];
      assert.notEqual(rotated, cookie);
      const logout = await fetch(base + '/logout', { method: 'POST', headers: { cookie: rotated } });
      assert.equal(logout.status, 200);
      const afterLogout = await fetch(base + '/refresh-token', { method: 'POST', headers: { cookie: rotated } });
      assert.equal(afterLogout.status, 401);
    });
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await sequelize.close();
  }
});
