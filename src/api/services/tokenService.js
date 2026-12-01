import crypto from 'node:crypto';
import models, { sequelize } from '../../database/models/index.js';
import { generateAccessToken, generateRefreshToken, verifyToken } from '../../utils/jwt.js';
import { jwtConfig } from '../../config/auth.js';
const { RefreshToken, User } = models;

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function invalidRefresh() {
  return Object.assign(new Error('Invalid or expired refresh token. Please sign in again.'), {
    status: 401,
    code: 'invalid_refresh_token',
  });
}

function refreshClaims(token) {
  let claims;
  try { claims = verifyToken(token, jwtConfig.refreshToken); }
  catch { throw invalidRefresh(); }
  // Legacy deterministic tokens must be replaced by a fresh login.
  if (claims.type !== 'refresh' || typeof claims.jti !== 'string' || !claims.jti
    || typeof claims.user_id !== 'string' || !Number.isFinite(claims.exp)) throw invalidRefresh();
  return claims;
}

function issuePair(user) {
  return {
    accessToken: generateAccessToken({ user_id: user.id, tenant_id: user.tenant_id, role: user.role }),
    refreshToken: generateRefreshToken({ user_id: user.id }),
  };
}

async function storeRefresh(userId, token, transaction) {
  const claims = refreshClaims(token);
  await RefreshToken.create({
    user_id: userId,
    token_hash: hashToken(token),
    expires_at: new Date(claims.exp * 1000),
  }, { transaction });
}

async function tokenService(user) {
  const pair = issuePair(user);
  await storeRefresh(user.id, pair.refreshToken);
  return pair;
}

async function refreshTokenService(token) {
  const claims = refreshClaims(token);
  return sequelize.transaction(async transaction => {
    // Concurrent consumers lock the same row; only the first may rotate it.
    const stored = await RefreshToken.findOne({
      where: { token_hash: hashToken(token), user_id: claims.user_id },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!stored || stored.revoked_at || new Date(stored.expires_at).getTime() <= Date.now()) throw invalidRefresh();
    const user = await User.findByPk(claims.user_id, { transaction });
    if (!user) throw invalidRefresh();
    const pair = issuePair(user);
    await stored.update({ revoked_at: new Date() }, { transaction });
    await storeRefresh(user.id, pair.refreshToken, transaction);
    return pair;
  });
}

async function revokeRefreshToken(token) {
  await RefreshToken.update({ revoked_at: new Date() }, {
    where: { token_hash: hashToken(token), revoked_at: null },
  });
}

export { tokenService, refreshTokenService, revokeRefreshToken };
