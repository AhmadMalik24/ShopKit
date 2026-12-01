import jwt from 'jsonwebtoken';
import { jwtConfig } from '../config/auth.js';

export const checkoutExpiresAt = () => new Date(Date.now() + 23 * 60 * 60 * 1000);
const secret = () => process.env.CHECKOUT_TOKEN_SECRET || jwtConfig.accessToken;
export function issueCheckoutToken(order) {
  if (!secret()) throw new Error('Checkout signing secret is not configured');
  return jwt.sign({ type: 'checkout', order_id: order.id, tenant_id: order.tenant_id,
    iat: Math.floor(new Date(order.createdAt).getTime() / 1000),
    exp: Math.floor(new Date(order.checkout_expires_at).getTime() / 1000) }, secret(),
  { algorithm: 'HS256', audience: 'shopkit-checkout', issuer: 'shopkit' });
}
export function verifyCheckoutToken(token, tenantId, orderId) {
  try {
    const payload = jwt.verify(token, secret(), { algorithms: ['HS256'], audience: 'shopkit-checkout', issuer: 'shopkit' });
    if (payload.type !== 'checkout' || payload.order_id !== orderId || payload.tenant_id !== tenantId) throw new Error();
    return payload;
  } catch {
    throw Object.assign(new Error('Checkout access is invalid or expired.'), { status: 403, code: 'checkout_access_denied' });
  }
}
