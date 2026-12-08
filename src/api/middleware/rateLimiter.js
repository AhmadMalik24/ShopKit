// src/api/middleware/rateLimiter.js
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

function clientIpKey(req) {
    const ip = req.verifiedClientIp ?? req.ip;

    return ipKeyGenerator(ip);
}

export const sharedOptions = {
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: clientIpKey,
    handler: (req, res) =>
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many requests. Please try again later.'
        })
};

export const globalLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 15 * 60 * 1000,
    max: 500,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many requests from this IP. Please slow down.',
        });
    },
});

export const loginLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 15 * 60 * 1000,
    max: 5,
    skipSuccessfulRequests: true,
    keyGenerator: (req) => {
        const email =
            typeof req.body?.email === 'string'
                ? req.body.email.toLowerCase().trim()
                : '';

        if (email) {
            return `email:${email}`;
        }

        return `ip:${clientIpKey(req)}`;
    },
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many login attempts. Try again in 15 minutes.',
        });
    },
});

export const registerLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 60 * 60 * 1000,
    max: 3,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many accounts created from this IP. Try again in an hour.',
        });
    },
});

export const refreshLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 60 * 60 * 1000,
    max: 30,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many token refresh requests. Try again later.',
        });
    },
});

export const uploadLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 60 * 60 * 1000,
    max: 50,
    // IPv6-safe key generator
    keyGenerator: (req) => {
        if (req.user?.user_id) {
            return `user:${req.user.user_id}`;
        }

        return `ip:${clientIpKey(req)}`;
    },
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Upload limit reached. Try again in an hour.',
        });
    },
});

export const publicOrderLimiter = rateLimit({
    ...sharedOptions,
    windowMs: 60 * 60 * 1000,
    max: 20,
    handler: (req, res) => {
        res.status(429).json({
            success: false,
            data: null,
            error: 'Too many order attempts. Try again later.',
        });
    },
});
export const publicPaymentLimiter = rateLimit({ ...sharedOptions, windowMs: 15 * 60 * 1000, max: 20 });

export const billingStatusLimiter = rateLimit({
    ...sharedOptions, windowMs: 60000, max: 60,
    keyGenerator: req => `billing-status:${req.user.tenant_id}`,
    handler: (req, res) => res.status(429).json({ success: false, data: null, code: 'billing_status_rate_limited', error: 'Slow down billing status polling and observe Retry-After.' }),
});
export const draftSaveLimiter = rateLimit({
    ...sharedOptions, windowMs: 60000, max: 30,
    keyGenerator: req => `draft-save:${req.user.tenant_id}`,
    handler: (req, res) => res.status(429).json({ success: false, data: null, code: 'draft_save_rate_limited', error: 'Too many draft saves. Observe Retry-After.' }),
});
