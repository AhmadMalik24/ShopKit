import cors from 'cors';
import 'dotenv/config';

const developmentOrigins = ['localhost', '127.0.0.1'].flatMap(host =>
  [3000, 4173, 5000, 5173, 5500].map(port => `http://${host}:${port}`));

function configuredOrigin(value, name) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || (url.pathname && url.pathname !== '/') || url.search || url.hash || value.includes('*')) throw new Error();
    return url.origin;
  } catch {
    throw new Error(`${name} must contain HTTP(S) origins without credentials, paths, query strings, fragments or wildcards`);
  }
}

export function createCorsMiddleware(environment = process.env) {
  const origins = new Set(environment.NODE_ENV === 'production' ? [] : developmentOrigins);
  const frontend = environment.FRONTEND_URL?.trim();
  if (frontend) origins.add(configuredOrigin(frontend, 'FRONTEND_URL'));
  for (const value of (environment.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean)) {
    origins.add(configuredOrigin(value, 'CORS_ORIGINS'));
  }

  const handler = cors({
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Tenant-Slug', 'X-Tenant-Domain', 'X-Checkout-Token'],
    exposedHeaders: ['RateLimit', 'RateLimit-Policy', 'Retry-After'],
    credentials: true,
    maxAge: 600,
    optionsSuccessStatus: 204,
  });

  return (req, res, next) => {
    const origin = req.get('origin');
    // No-Origin tools/webhooks still authenticate normally. The literal "null"
    // Origin from opaque browser contexts is not equivalent to a missing header.
    const sameOrigin = `${req.protocol}://${req.get('host')}`;
    if (origin !== undefined && (origin === 'null' || (!origins.has(origin) && origin !== sameOrigin))) {
      res.vary('Origin');
      return res.status(403).json({ success: false, data: null, code: 'cors_origin_denied', error: 'This request origin is not allowed.' });
    }
    return handler(req, res, next);
  };
}

export default createCorsMiddleware();
