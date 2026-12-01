// src/utils/cookies.js
import { verifyToken } from './jwt.js';
import { jwtConfig } from '../config/auth.js';

const isProduction = process.env.NODE_ENV === 'production';

const REFRESH_COOKIE_NAME = 'refreshToken';

const cookieOptions = {
  httpOnly: true,
  secure: isProduction,
  sameSite: 'strict',
  path: '/api/v1/auth',
};

export function setRefreshCookie(res, refreshToken) {
  const claims = verifyToken(refreshToken, jwtConfig.refreshToken);
  if (!Number.isFinite(claims.exp)) throw new Error('Refresh token expiration is required');
  res.cookie(REFRESH_COOKIE_NAME, refreshToken, { ...cookieOptions, maxAge: Math.max(0, claims.exp * 1000 - Date.now()) });
}

export function clearRefreshCookie(res) {
  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict',
    path: '/api/v1/auth',
  });
}

export function getRefreshCookie(req) {
  return req.cookies?.[REFRESH_COOKIE_NAME] || null;
}

export { REFRESH_COOKIE_NAME };