'use strict';

const crypto = require('node:crypto');
const cors = require('cors');

const DEFAULT_DEV_ORIGINS = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'http://localhost:5173'
];
const DEFAULT_PROD_ORIGINS = [
    'https://your-life.vercel.app',
    'https://your-life-gamma.vercel.app'
];

function parseAllowedOrigins() {
    const raw = (process.env.CORS_ORIGIN || '').trim();
    const isProd = process.env.NODE_ENV === 'production';

    if (!raw) {
        return isProd ? DEFAULT_PROD_ORIGINS : DEFAULT_DEV_ORIGINS;
    }

    const list = raw.split(',').map((item) => item.trim()).filter(Boolean);
    return isProd ? list.filter((origin) => origin !== '*') : list;
}

function getSafePublicOrigin() {
    const configured = (process.env.APP_PUBLIC_URL || '').trim();
    if (configured) {
        try {
            return new URL(configured).origin;
        } catch {
            // Ignora valor malformado e recorre a whitelist de origens.
        }
    }
    return parseAllowedOrigins()[0] || DEFAULT_PROD_ORIGINS[0];
}

function createCorsMiddleware() {
    const allowedOrigins = parseAllowedOrigins();
    const allowAllDev = process.env.NODE_ENV !== 'production' && allowedOrigins.includes('*');

    return (req, res, next) => {
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        return cors({
            origin(origin, callback) {
                if (!origin || allowAllDev || allowedOrigins.includes(origin)) {
                    return callback(null, true);
                }
                try {
                    if (host && new URL(origin).host === host) {
                        return callback(null, true);
                    }
                } catch {
                    // Origem malformada sera bloqueada abaixo.
                }
                return callback(new Error('Origem bloqueada pela politica CORS'));
            },
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
            allowedHeaders: ['Content-Type', 'Authorization']
        })(req, res, next);
    };
}

function applySecurityHeaders(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    if (process.env.NODE_ENV === 'production') {
        res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
    }
    res.setHeader(
        'Content-Security-Policy',
        [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdn.jsdelivr.net https://cdn.ably.com",
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
            "font-src 'self' https://fonts.gstatic.com",
            "img-src 'self' data: blob: https:",
            "connect-src 'self' https://*.ably.io https://*.ably.com wss://*.ably.io wss://*.livekit.cloud https://*.livekit.cloud",
            "frame-ancestors 'self'"
        ].join('; ')
    );
    next();
}

function createRateLimiter({ windowMs, max, keyPrefix, message }) {
    const buckets = new Map();
    const MAX_BUCKETS = 5000;

    function pruneExpired(now) {
        if (buckets.size <= MAX_BUCKETS) return;
        for (const [key, entry] of buckets.entries()) {
            if (entry.resetAt <= now) buckets.delete(key);
        }
    }

    return function rateLimitMiddleware(req, res, next) {
        const now = Date.now();
        pruneExpired(now);

        const identifier = req.user?.id ? `u:${req.user.id}` : `ip:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
        const key = `${keyPrefix}:${identifier}`;
        const current = buckets.get(key);

        if (!current || current.resetAt <= now) {
            buckets.set(key, { count: 1, resetAt: now + windowMs });
            return next();
        }

        if (current.count >= max) {
            const retryAfter = Math.max(1, Math.ceil((current.resetAt - now) / 1000));
            res.setHeader('Retry-After', String(retryAfter));
            return res.status(429).json({
                success: false,
                code: 'RATE_LIMIT_EXCEEDED',
                error: message || 'Muitas requisicoes. Aguarde antes de tentar novamente.',
                retryAfter
            });
        }

        current.count += 1;
        return next();
    };
}

function isSameOriginRequest(req) {
    const rawOrigin = req.headers.origin || req.headers.referer;
    if (!rawOrigin) return false;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    try {
        const parsed = new URL(rawOrigin);
        if (host && parsed.host === host) return true;
        return parseAllowedOrigins().includes(parsed.origin);
    } catch {
        return false;
    }
}

function extractRequestAuditMeta(req, jwtSecret) {
    const ipHash = crypto.createHmac('sha256', jwtSecret).update(req.ip || 'unknown').digest('hex');
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 500);
    return { ipHash, userAgent };
}

module.exports = {
    parseAllowedOrigins,
    getSafePublicOrigin,
    createCorsMiddleware,
    applySecurityHeaders,
    createRateLimiter,
    isSameOriginRequest,
    extractRequestAuditMeta
};
