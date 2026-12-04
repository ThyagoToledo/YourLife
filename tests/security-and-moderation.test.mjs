import express from 'express';
import request from 'supertest';
import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';

import moderatorBot from '../src/server/services/moderatorBot.js';
import security from '../src/server/config/security.js';
import authModule from '../src/server/middleware/auth.js';
import mediaService from '../src/server/services/mediaService.js';

const { inspectText, inspectImageBuffer, handleReportConsensus, resetFloodHistoryForTests } = moderatorBot;
const { applySecurityHeaders, createRateLimiter } = security;
const { hashPasswordScrypt, verifyPasswordCompatible, signAuthToken, createAuthMiddleware, SESSION_COOKIE_NAME } = authModule;
const { parseDataUrlImage, isOfficialVercelBlobUrl } = mediaService;

describe('Bot Moderador e Seguranca', () => {
    beforeEach(() => {
        resetFloodHistoryForTests();
        delete process.env.MODERATION_BLOCKED_TERMS;
    });

    it('bloqueia termos explicitos disfarçados por leetspeak real e zero-width chars', () => {
        for (const payload of ['olha essa buc3t@ aqui', 'c4r4lh0 mano', 'pu7@r1@ total', 'c\u200Baralh\u200Bo']) {
            const result = inspectText({ userId: 10, text: payload, context: 'post' });
            assert.equal(result.allowed, false, `Deveria bloquear: ${payload}`);
            assert.equal(result.automated, true);
        }
        resetFloodHistoryForTests();
        process.env.MODERATION_BLOCKED_TERMS = 'palavracustomproibida';
        const custom = inspectText({ userId: 10, text: 'teste p@lavr4custompro1bida ok', context: 'post' });
        assert.equal(custom.allowed, false);
    });

    it('bloqueia links encurtados suspeitos e protocolos perigosos', () => {
        const result = inspectText({
            userId: 11,
            text: 'Clique aqui para ganhar premio: https://bit.ly/phishing-teste',
            context: 'comment'
        });
        assert.equal(result.allowed, false);
        assert.equal(result.action, 'block');
    });

    it('detecta flood repetitivo por usuario', () => {
        assert.equal(inspectText({ userId: 99, text: 'mensagem repetida qualquer', context: 'post' }).allowed, true);
        assert.equal(inspectText({ userId: 99, text: 'mensagem repetida qualquer', context: 'post' }).allowed, true);
        const third = inspectText({ userId: 99, text: 'mensagem repetida qualquer', context: 'post' });
        assert.equal(third.allowed, false);
        assert.equal(third.action, 'rate_limit');
    });

    it('valida magic bytes para JPEG, PNG, WebP, rejeita buffer curto e mismatch de MIME', () => {
        const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
        assert.equal(inspectImageBuffer(validJpeg, 'image/jpeg').valid, true);

        const validPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
        assert.equal(inspectImageBuffer(validPng, 'image/png').valid, true);

        const validWebp = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');
        assert.equal(inspectImageBuffer(validWebp, 'image/webp').valid, true);

        const mismatch = inspectImageBuffer(validPng, 'image/jpeg');
        assert.equal(mismatch.valid, false);

        const shortBuf = Buffer.from([0xff, 0xd8, 0xff]);
        assert.equal(inspectImageBuffer(shortBuf, 'image/jpeg').valid, false);

        const fakeExe = Buffer.from('MZ\x90\x00\x03\x00\x00\x00arquivo-executavel', 'latin1');
        assert.equal(inspectImageBuffer(fakeExe, 'image/jpeg').valid, false);
    });

    it('decodifica dataUrl valido estilo GotaFiel e valida hostname oficial do Vercel Blob', () => {
        const valid = parseDataUrlImage('data:image/webp;base64,UklGRh4AAABXRUJQVlA4');
        assert.equal(valid?.contentType, 'image/webp');
        assert.equal(parseDataUrlImage('data:image/svg+xml;base64,PHN2Zz4='), null);
        assert.equal(isOfficialVercelBlobUrl('https://abc.public.blob.vercel-storage.com/img.webp'), true);
        assert.equal(isOfficialVercelBlobUrl('javascript:alert(1)//blob.vercel-storage.com'), false);
    });

    it('gera hash scrypt seguro e valida com timingSafeEqual assincrono', async () => {
        const hash = hashPasswordScrypt('SenhaForte123!');
        assert.ok(hash.startsWith('scrypt$'));
        assert.equal(await verifyPasswordCompatible('SenhaForte123!', hash), true);
        assert.equal(await verifyPasswordCompatible('SenhaErrada', hash), false);
    });

    it('aplica headers de seguranca OWASP e rate limit 429 com Retry-After', async () => {
        const app = express();
        app.use(applySecurityHeaders);
        app.post('/login', createRateLimiter({ windowMs: 60000, max: 2, keyPrefix: 'test' }), (req, res) => res.json({ ok: true }));

        const r1 = await request(app).post('/login');
        assert.equal(r1.status, 200);
        assert.equal(r1.headers['x-content-type-options'], 'nosniff');
        assert.equal(r1.headers['x-frame-options'], 'SAMEORIGIN');

        await request(app).post('/login');
        const r3 = await request(app).post('/login');
        assert.equal(r3.status, 429);
        assert.ok(Number(r3.headers['retry-after']) >= 1);
    });

    it('bloqueia CSRF cross-origin em POST via cookie HttpOnly no authenticateToken e permite same-origin e GET', async () => {
        const jwtSecret = 'test-secret-key-with-sufficient-length';
        const token = signAuthToken({ id: 42, email: 'user@example.com', session_version: 1 }, jwtSecret);
        const db = {
            query: async () => ({
                rows: [{ id: 42, platform_role: 'member', account_status: 'active', suspended_until: null, session_version: 1, is_bot: false }]
            })
        };
        const { authenticateToken } = createAuthMiddleware({ db, jwtSecret });
        const app = express();
        app.use(authenticateToken);
        app.get('/ping', (req, res) => res.json({ ok: true }));
        app.post('/mutate', (req, res) => res.json({ ok: true }));

        const crossPost = await request(app)
            .post('/mutate')
            .set('Host', 'your-life.vercel.app')
            .set('Origin', 'https://atacante.evil')
            .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
        assert.equal(crossPost.status, 403);

        const samePost = await request(app)
            .post('/mutate')
            .set('Host', 'your-life.vercel.app')
            .set('Origin', 'https://your-life.vercel.app')
            .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
        assert.equal(samePost.status, 200);

        const crossGet = await request(app)
            .get('/ping')
            .set('Host', 'your-life.vercel.app')
            .set('Origin', 'https://atacante.evil')
            .set('Cookie', `${SESSION_COOKIE_NAME}=${token}`);
        assert.equal(crossGet.status, 200);
    });

    it('revoga sessao imediatamente quando session_version no banco diverge do token', async () => {
        const jwtSecret = 'test-secret-key-with-sufficient-length';
        const token = signAuthToken({ id: 42, email: 'user@example.com', session_version: 1 }, jwtSecret);
        const db = {
            query: async () => ({
                rows: [{ id: 42, platform_role: 'member', account_status: 'active', suspended_until: null, session_version: 2, is_bot: false }]
            })
        };
        const { authenticateToken } = createAuthMiddleware({ db, jwtSecret });
        const app = express();
        app.get('/me', authenticateToken, (req, res) => res.json({ id: req.user.id }));

        const res = await request(app).get('/me').set('Authorization', `Bearer ${token}`);
        assert.equal(res.status, 401);
    });

    it('executa auto-quarentena por consenso apos 3 denuncias distintas', async () => {
        const updates = [];
        const db = {
            query: async (sql, params) => {
                if (sql.includes('COUNT(DISTINCT reporter_id)')) return { rows: [{ total: 3 }] };
                if (sql.includes('UPDATE posts')) updates.push({ sql, params });
                if (sql.includes('SELECT id FROM users')) return { rows: [{ id: 999 }] };
                return { rows: [] };
            }
        };
        const outcome = await handleReportConsensus(db, { targetType: 'post', targetId: '55' });
        assert.equal(outcome.hidden, true);
        assert.equal(updates.length, 1);
        assert.deepEqual(updates[0].params, [55]);
    });
});
