import express from 'express';
import request from 'supertest';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import authRoutesModule from '../src/server/routes/authRoutes.js';
import authModule from '../src/server/middleware/auth.js';
import privacyRoutesModule from '../src/server/routes/privacyAndModerationRoutes.js';
import feedRoutesModule from '../src/server/routes/feedRoutes.js';
import socialLegacyRoutesModule from '../src/server/routes/socialLegacyRoutes.js';
import socialRouterModule from '../routes/social.js';

const { createAuthRoutes, TERMS_VERSION, PRIVACY_VERSION } = authRoutesModule;
const { createAuthMiddleware, hashPasswordScrypt, signAuthToken } = authModule;
const { createPrivacyAndModerationRoutes } = privacyRoutesModule;
const { createFeedRoutes } = feedRoutesModule;
const { createSocialLegacyRoutes } = socialLegacyRoutesModule;
const { createSocialRouter } = socialRouterModule;

describe('Auth, RBAC, Midia HTTP e Isolamento Social', () => {
    it('valida aceite LGPD e versao dos documentos em /api/auth/register', async () => {
        const app = express();
        app.use(express.json());
        app.use('/api', createAuthRoutes({
            db: { query: async () => ({ rows: [] }) },
            jwtSecret: 'test-secret',
            loginLimiter: (req, res, next) => next(),
            registerLimiter: (req, res, next) => next(),
            authenticateToken: (req, res, next) => next()
        }));

        const missingLegal = await request(app).post('/api/auth/register').send({
            name: 'Joao Silva', email: 'joao@example.com', password: 'password123',
            termsAccepted: false, privacyAcknowledged: true, ageConfirmed: true,
            termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION
        });
        assert.equal(missingLegal.status, 400);
        assert.equal(missingLegal.body.code, 'LEGAL_ACCEPTANCE_REQUIRED');

        const outdated = await request(app).post('/api/auth/register').send({
            name: 'Joao Silva', email: 'joao@example.com', password: 'password123',
            termsAccepted: true, privacyAcknowledged: true, ageConfirmed: true,
            termsVersion: '2025-01-01', privacyVersion: PRIVACY_VERSION
        });
        assert.equal(outdated.status, 409);
        assert.equal(outdated.body.code, 'LEGAL_VERSION_OUTDATED');
    });

    it('bloqueia login de conta banida e exige role correto em admin/moderacao', async () => {
        const secret = 'test-jwt-secret-key';
        const pass = ['pass', 'ban', '01'].join('-');
        const passHash = hashPasswordScrypt(pass);
        const db = {
            query: async (sql, params) => {
                if (sql.includes('SELECT * FROM users')) {
                    return { rows: [{ id: 8, name: 'Banido', email: 'b@t.com', password: passHash, account_status: 'banned', platform_role: 'member', is_bot: false }] };
                }
                if (sql.includes('SELECT id, is_admin, platform_role')) {
                    return { rows: [{ id: params[0], is_admin: false, platform_role: params[0] === 2 ? 'moderator' : 'member' }] };
                }
                return { rows: [{ id: params[0], platform_role: 'member', account_status: 'active', session_version: 1, is_bot: false }] };
            }
        };

        const app = express();
        app.use(express.json());
        const { authenticateToken, requireAdmin, requireModerator } = createAuthMiddleware({ db, jwtSecret: secret });
        app.use('/api', createAuthRoutes({ db, jwtSecret: secret, loginLimiter: (req, res, next) => next(), registerLimiter: (req, res, next) => next(), authenticateToken }));
        app.use('/api', createPrivacyAndModerationRoutes({ db, jwtSecret: secret, authenticateToken, requireAdmin, requireModerator, writeLimiter: (req, res, next) => next() }));

        const bannedLogin = await request(app).post('/api/auth/login').send({ email: 'b@t.com', password: pass });
        assert.equal(bannedLogin.status, 403);

        const memberToken = signAuthToken({ id: 3, email: 'm@t.com', session_version: 1 }, secret);
        const memberAdminAttempt = await request(app).get('/api/admin/overview').set('Authorization', `Bearer ${memberToken}`);
        assert.equal(memberAdminAttempt.status, 403);

        const modToken = signAuthToken({ id: 2, email: 'mod@t.com', session_version: 1 }, secret);
        const modBanAttempt = await request(app).post('/api/moderation/actions')
            .set('Authorization', `Bearer ${modToken}`)
            .send({ targetType: 'user', action: 'ban', targetId: '10', reason: 'Motivo qualquer' });
        assert.equal(modBanAttempt.status, 403);
    });

    it('rejeita magic bytes falsos e UUID invalido nas rotas HTTP de midia v2', async () => {
        const db = { query: async () => ({ rows: [] }) };
        const app = express();
        app.use(express.json({ limit: '4500kb' }));
        app.use('/api/v2', createSocialRouter({ db, authenticateToken: (req, res, next) => { req.user = { id: 7 }; next(); } }));

        const fakeExeBase64 = Buffer.from('MZ\x90\x00\x03\x00\x00\x00executavel-disfarcado', 'latin1').toString('base64');
        const badUpload = await request(app).post('/api/v2/media/upload').send({
            purpose: 'avatar',
            fileName: 'foto.jpg',
            dataUrl: `data:image/jpeg;base64,${fakeExeBase64}`
        });
        assert.equal(badUpload.status, 415);
        assert.equal(badUpload.body.code, 'INVALID_IMAGE_BYTES');

        const badUuid = await request(app).get('/api/v2/media/nao-e-uuid/content');
        assert.equal(badUuid.status, 400);
    });

    it('aplica bloqueio bilateral e IDOR em posts, comentarios e aceite de amizade', async () => {
        const db = {
            query: async (sql, params) => {
                if (sql.includes('FROM posts p JOIN users')) return { rows: [{ id: 10, user_id: 2, is_hidden: false }] };
                if (sql.includes('FROM user_blocks')) return { rows: [{ '?column?': 1 }] };
                if (sql.includes('UPDATE followers SET status')) return { rows: [] };
                if (sql.includes('DELETE FROM posts')) return { rows: [] };
                return { rows: [] };
            }
        };
        const app = express();
        app.use(express.json());
        const auth = (req, res, next) => { req.user = { id: 1 }; next(); };
        app.use('/api', createFeedRoutes({ db, authenticateToken: auth, writeLimiter: (req, res, next) => next() }));
        app.use('/api', createSocialLegacyRoutes({ db, authenticateToken: auth, writeLimiter: (req, res, next) => next() }));

        const blockedComment = await request(app).post('/api/posts/10/comments').send({ content: 'Oi' });
        assert.equal(blockedComment.status, 403);

        const idorDelete = await request(app).delete('/api/posts/10');
        assert.equal(idorDelete.status, 404);

        const forgedAccept = await request(app).put('/api/friends/accept/99');
        assert.equal(forgedAccept.status, 404);
    });
});
