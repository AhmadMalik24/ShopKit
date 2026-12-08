import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

function secretsMatch(received, expected) {
  if (
    typeof received !== 'string' ||
    typeof expected !== 'string' ||
    !/^[a-f0-9]{64}$/.test(received) ||
    !/^[a-f0-9]{64}$/.test(expected)
  ) {
    return false;
  }

  return timingSafeEqual(
    Buffer.from(received, 'hex'),
    Buffer.from(expected, 'hex')
  );
}

export function clientIdentity(req, res, next) {
  const forwardedIp = req.get('X-ShopKit-Client-IP');
  const proxySecret = req.get('X-ShopKit-Proxy-Secret');

  // Direct API request.
  if (forwardedIp === undefined && proxySecret === undefined) {
    return next();
  }

  const expectedSecret = process.env.INTERNAL_PROXY_SECRET;

  // Reject untrusted or incomplete proxy metadata.
  if (
    !secretsMatch(proxySecret, expectedSecret) ||
    typeof forwardedIp !== 'string' ||
    isIP(forwardedIp) === 0
  ) {
    return res.status(403).json({
      success: false,
      data: null,
      code: 'invalid_proxy_identity',
      error: 'Invalid proxy identity.'
    });
  }

  req.verifiedClientIp = forwardedIp;

  return next();
}

