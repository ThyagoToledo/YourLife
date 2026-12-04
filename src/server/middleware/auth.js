'use strict';

const crypto = require('node:crypto');
const { promisify } = require('node:util');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { isSameOriginRequest } = require('../config/security');

const scryptAsync = promisify(crypto.scrypt);
const SESSION_COOKIE_NAME = 'yourlife_session';
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SCRYPT_KEY_LENGTH = 64;

function hashPasswordScrypt(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH).toString('hex');
    return `scrypt$${salt}$${derived}`;
}

async function verifyPasswordCompatible(password, storedHash) {
    if (!storedHash || typeof storedHash !== 'string') return false;
    if (storedHash.startsWith('scrypt$')) {
        const parts = storedHash.split('$');
        if (parts.length !== 3) return false;
        const expected = Buffer.from(parts[2], 'hex');
        const actual = await scryptAsync(password, parts[1], SCRYPT_KEY_LENGTH);
        return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    }
    return bcrypt.compare(password, storedHash);
}

function buildDefaultAvatarUrl(name) {
    return `https://ui-avatars.com/api/?name=${encodeURIComponent(String(name || 'Usuario'))}&background=4F46E5&color=fff&size=128`;
}

function assertAccountActive(account) {
    if (!account || account.is_bot || account.account_status === 'deleted') {
        return { ok: false, status: 401, error: 'Sessao invalida' };
    }
    if (account.account_status === 'banned') {
        return { ok: false, status: 403, error: 'Conta banida' };
    }
    if (account.account_status === 'suspended' && account.suspended_until && new Date(account.suspended_until) > new Date()) {
        return { ok: false, status: 403, error: 'Conta temporariamente suspensa' };
    }
    return { ok: true };
}

function parseCookies(cookieHeader) {
    const result = {};
    if (!cookieHeader || typeof cookieHeader !== 'string') return result;
    for (const pair of cookieHeader.split(';')) {
        const idx = pair.indexOf('=');
        if (idx <= 0) continue;
        const key = pair.slice(0, idx).trim();
        const val = pair.slice(idx + 1).trim();
        try {
            result[key] = decodeURIComponent(val);
        } catch {
            result[key] = val;
        }
    }
    return result;
}

function extractTokenFromRequest(req) {
    const authHeader = req.headers['authorization'];
    if (authHeader && authHeader.startsWith('Bearer ')) {
        return { token: authHeader.slice(7).trim(), source: 'bearer' };
    }
    const cookies = parseCookies(req.headers.cookie);
    if (cookies[SESSION_COOKIE_NAME]) {
        return { token: cookies[SESSION_COOKIE_NAME], source: 'cookie' };
    }
    return { token: null, source: null };
}

function setSessionCookie(res, token) {
    const isProd = process.env.NODE_ENV === 'production';
    res.cookie(SESSION_COOKIE_NAME, token, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        path: '/',
        maxAge: SESSION_MAX_AGE_MS
    });
}

function clearSessionCookie(res) {
    const isProd = process.env.NODE_ENV === 'production';
    res.clearCookie(SESSION_COOKIE_NAME, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        path: '/'
    });
}

function signAuthToken(user, jwtSecret) {
    return jwt.sign(
        {
            id: user.id,
            email: user.email,
            sessionVersion: Number(user.session_version || user.sessionVersion || 1)
        },
        jwtSecret,
        { expiresIn: '7d' }
    );
}

function createAuthMiddleware({ db, jwtSecret }) {
    function authenticateToken(req, res, next) {
        const { token, source } = extractTokenFromRequest(req);
        if (!token) {
            return res.status(401).json({ success: false, error: 'Token nao fornecido' });
        }

        if (source === 'cookie' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOriginRequest(req)) {
            return res.status(403).json({ success: false, error: 'Origem da requisicao nao permitida' });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, jwtSecret);
        } catch {
            return res.status(403).json({ success: false, error: 'Token invalido ou expirado' });
        }

        db.query(
            `SELECT id, platform_role, account_status, suspended_until, session_version, is_bot
             FROM users WHERE id = $1 LIMIT 1`,
            [decoded.id]
        )
            .then((result) => {
                const account = result.rows[0];
                const state = assertAccountActive(account);
                if (!state.ok) {
                    return res.status(state.status).json({ success: false, error: state.error });
                }
                const expectedVersion = Number(account.session_version || 1);
                const tokenVersion = Number(decoded.sessionVersion || 1);
                if (tokenVersion !== expectedVersion) {
                    return res.status(401).json({ success: false, error: 'Sessao revogada. Faca login novamente.' });
                }
                req.user = { ...decoded, platformRole: account.platform_role };
                return next();
            })
            .catch((error) => {
                console.error('Erro ao validar o estado da conta:', error);
                return res.status(500).json({ success: false, error: 'Nao foi possivel validar a sessao' });
            });
    }

    async function requireAdmin(req, res, next) {
        try {
            const result = await db.query(
                `SELECT id, is_admin, platform_role FROM users WHERE id = $1 LIMIT 1`,
                [req.user.id]
            );
            const row = result.rows[0];
            if (!row || (!row.is_admin && row.platform_role !== 'admin')) {
                return res.status(403).json({ success: false, error: 'Acesso restrito ao administrador' });
            }
            req.admin = { id: row.id };
            return next();
        } catch (error) {
            console.error('Erro ao validar acesso administrativo:', error);
            return res.status(500).json({ success: false, error: 'Nao foi possivel validar o acesso' });
        }
    }

    async function requireModerator(req, res, next) {
        try {
            const result = await db.query(
                `SELECT id, is_admin, platform_role FROM users WHERE id = $1 LIMIT 1`,
                [req.user.id]
            );
            const row = result.rows[0];
            if (!row || (!row.is_admin && !['admin', 'moderator'].includes(row.platform_role))) {
                return res.status(403).json({ success: false, error: 'Acesso restrito a moderacao' });
            }
            req.moderator = { id: row.id, role: row.is_admin ? 'admin' : row.platform_role };
            return next();
        } catch (error) {
            console.error('Erro ao validar acesso de moderacao:', error);
            return res.status(500).json({ success: false, error: 'Nao foi possivel validar o acesso' });
        }
    }

    return { authenticateToken, requireAdmin, requireModerator };
}

module.exports = {
    SESSION_COOKIE_NAME,
    hashPasswordScrypt,
    verifyPasswordCompatible,
    buildDefaultAvatarUrl,
    assertAccountActive,
    setSessionCookie,
    clearSessionCookie,
    signAuthToken,
    createAuthMiddleware
};
