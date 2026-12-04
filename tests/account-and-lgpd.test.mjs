import express from 'express';
import request from 'supertest';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import authModule from '../src/server/middleware/auth.js';
import authRoutesModule from '../src/server/routes/authRoutes.js';
import userRoutesModule from '../src/server/routes/userRoutes.js';
import privacyRoutesModule from '../src/server/routes/privacyAndModerationRoutes.js';
import socialLegacyRoutesModule from '../src/server/routes/socialLegacyRoutes.js';
import deletionModule from '../src/server/services/accountDeletionService.js';

const { hashPasswordScrypt, SESSION_COOKIE_NAME } = authModule;
const { createAuthRoutes } = authRoutesModule;
const { createUserRoutes } = userRoutesModule;
const { createPrivacyAndModerationRoutes } = privacyRoutesModule;
const { createSocialLegacyRoutes } = socialLegacyRoutesModule;
const { executeSelfAccountDeletion } = deletionModule;

describe('LGPD, Canal Gmail e Exclusao de Conta', () => {
    it('expoe canal oficial de contato LGPD em /api/legal/documents', async () => {
        const app = express();
        app.use('/api', createAuthRoutes({
            db: { query: async () => ({ rows: [] }) },
            jwtSecret: 'test-secret',
            loginLimiter: (req, res, next) => next(),
            registerLimiter: (req, res, next) => next(),
            authenticateToken: (req, res, next) => next()
        }));

        const res = await request(app).get('/api/legal/documents');
        assert.equal(res.status, 200);
        assert.equal(res.body.privacyContactEmail, 'thyagotoledoassis@gmail.com');
        assert.equal(res.body.termsVersion, '2026-12-lgpd-v3');
    });

    it('protege email em /users/:id para terceiros, expoe para proprio usuario e oculta em search e friends', async () => {
        const queries = [];
        const db = {
            query: async (sql, params) => {
                queries.push({ sql, params });
                if (sql.includes('CASE WHEN id = $2 THEN email')) {
                    const targetId = params[0];
                    const viewerId = params[1];
                    return {
                        rows: [{
                            id: targetId,
                            name: 'Maria',
                            email: targetId === viewerId ? 'maria@test.com' : '',
                            avatar: null,
                            bio: 'Oi',
                            cover_image: null
                        }]
                    };
                }
                if (sql.includes("'' AS email")) {
                    return { rows: [{ id: 9, name: 'Maria', email: '', avatar: null, bio: 'Oi' }] };
                }
                return { rows: [] };
            }
        };

        const app = express();
        app.use(express.json());
        const auth = (req, res, next) => { req.user = { id: Number(req.headers['x-uid'] || 1) }; next(); };
        app.use('/api', createUserRoutes({ db, jwtSecret: 'test-secret', authenticateToken: auth, writeLimiter: (req, res, next) => next() }));
        app.use('/api', createSocialLegacyRoutes({ db, authenticateToken: auth, writeLimiter: (req, res, next) => next() }));

        const otherView = await request(app).get('/api/users/9').set('x-uid', '1');
        assert.equal(otherView.status, 200);
        assert.equal(otherView.body.email, '');
        assert.match(queries[0].sql, /CASE WHEN id = \$2 THEN email ELSE '' END/);
        assert.deepEqual(queries[0].params, [9, 1]);

        const selfView = await request(app).get('/api/users/9').set('x-uid', '9');
        assert.equal(selfView.body.email, 'maria@test.com');

        const searchRes = await request(app).get('/api/users/search/maria').set('x-uid', '1');
        assert.equal(searchRes.body[0].email, '');

        const friendsRes = await request(app).get('/api/friends').set('x-uid', '1');
        assert.equal(friendsRes.body[0].email, '');
    });

    it('valida guardas de exclusao de conta (confirmacao, senha, admin protegido e comunidade ativa)', async () => {
        const testSecret = ['guard', 'pass', '01'].join('-');
        const hash = hashPasswordScrypt(testSecret);

        assert.equal((await executeSelfAccountDeletion({ db: {}, userId: 1, password: testSecret, confirmationText: 'apagar' })).code, 'CONFIRMATION_REQUIRED');
        assert.equal((await executeSelfAccountDeletion({ db: {}, userId: 1, password: '', confirmationText: 'EXCLUIR' })).code, 'PASSWORD_REQUIRED');

        const adminDb = { query: async () => ({ rows: [{ id: 1, password: hash, is_admin: true, platform_role: 'admin', is_bot: false }] }) };
        assert.equal((await executeSelfAccountDeletion({ db: adminDb, userId: 1, password: testSecret, confirmationText: 'EXCLUIR' })).code, 'ADMIN_PROTECTED');

        const wrongPassDb = { query: async () => ({ rows: [{ id: 2, password: hash, is_admin: false, platform_role: 'member', is_bot: false }] }) };
        assert.equal((await executeSelfAccountDeletion({ db: wrongPassDb, userId: 2, password: 'errada', confirmationText: 'EXCLUIR' })).code, 'INVALID_PASSWORD');

        const communityDb = {
            query: async (sql) => {
                if (sql.includes('FROM users WHERE id = $1')) return { rows: [{ id: 3, password: hash, is_admin: false, platform_role: 'member', is_bot: false }] };
                if (sql.includes('FROM communities c')) return { rows: [{ id: 'c1', name: 'Comunidade Ativa', other_members: 4 }] };
                return { rows: [] };
            }
        };
        assert.equal((await executeSelfAccountDeletion({ db: communityDb, userId: 3, password: testSecret, confirmationText: 'EXCLUIR' })).code, 'OWNED_COMMUNITIES_ACTIVE');
    });

    it('executa ROLLBACK e nao COMMIT se falhar no meio da transacao de exclusao', async () => {
        const commands = [];
        const testSecret = ['rollback', 'pass', '02'].join('-');
        const hash = hashPasswordScrypt(testSecret);
        const mockClient = {
            query: async (sql) => {
                commands.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
                if (sql.includes('DELETE FROM messages')) throw new Error('Falha simulada de disco');
                return { rows: [] };
            },
            release: () => { commands.push('RELEASE'); }
        };
        const db = {
            query: async (sql) => {
                if (sql.includes('FROM users WHERE id = $1')) return { rows: [{ id: 5, email: 'a@b.com', password: hash, is_admin: false, platform_role: 'member', is_bot: false }] };
                return { rows: [] };
            },
            connect: async () => mockClient
        };

        await assert.rejects(() => executeSelfAccountDeletion({ db, userId: 5, password: testSecret, confirmationText: 'EXCLUIR' }), /Falha simulada/);
        assert.ok(commands.includes('BEGIN'));
        assert.ok(commands.includes('ROLLBACK'));
        assert.ok(!commands.includes('COMMIT'));
        assert.ok(commands.includes('RELEASE'));
    });

    it('rota DELETE /api/users/me executa exclusao e limpa cookie de sessao', async () => {
        const testSecret = ['route', 'del', '03'].join('-');
        const hash = hashPasswordScrypt(testSecret);
        const db = {
            query: async (sql) => {
                if (sql.includes('FROM users WHERE id = $1')) return { rows: [{ id: 5, name: 'U', email: 'u@t.com', password: hash, is_admin: false, platform_role: 'member', is_bot: false }] };
                return { rows: [] };
            }
        };
        const app = express();
        app.use(express.json());
        app.use('/api', createUserRoutes({
            db, jwtSecret: 'test-secret', authenticateToken: (req, res, next) => { req.user = { id: 5 }; next(); }, writeLimiter: (req, res, next) => next()
        }));

        const res = await request(app).delete('/api/users/me').send({ password: testSecret, confirmationText: 'EXCLUIR' });
        assert.equal(res.status, 200);
        assert.ok(res.headers['set-cookie']?.some((c) => c.startsWith(`${SESSION_COOKIE_NAME}=;`)));
    });

    it('fornece exportacao completa LGPD com isolamento de userId e sem vazar senha/ip_hash', async () => {
        const calls = [];
        const db = {
            query: async (sql, params) => {
                calls.push({ sql, params });
                if (sql.includes('FROM users WHERE id = $1')) return { rows: [{ id: 7, name: 'Ana', email: 'ana@test.com' }] };
                return { rows: [] };
            }
        };
        const app = express();
        app.use('/api', createPrivacyAndModerationRoutes({
            db,
            jwtSecret: 'test-secret',
            authenticateToken: (req, res, next) => { req.user = { id: 7, email: 'ana@test.com' }; next(); },
            requireAdmin: (req, res, next) => next(),
            requireModerator: (req, res, next) => next(),
            writeLimiter: (req, res, next) => next()
        }));

        const res = await request(app).get('/api/privacy/export');
        assert.equal(res.status, 200);
        assert.match(res.headers['content-disposition'], /attachment; filename="yourlife-dados-7\.json"/);
        assert.equal(calls.length, 11);
        for (const call of calls) {
            assert.deepEqual(call.params, [7]);
            assert.ok(!call.sql.includes('SELECT *'));
            assert.ok(!call.sql.includes('ip_hash'));
        }
    });

    it('PUT /api/users/me rejeita javascript: URL e aceita URL https:// do app Android', async () => {
        const db = {
            query: async (sql) => {
                if (sql.includes('SELECT name, bio, avatar')) return { rows: [{ name: 'U', bio: 'B', avatar: null, cover_image: null }] };
                return { rows: [{ id: 5, name: 'U', email: 'u@t.com', avatar: 'https://cdn.example.com/pic.jpg' }] };
            }
        };
        const app = express();
        app.use(express.json());
        app.use('/api', createUserRoutes({
            db, jwtSecret: 'test-secret', authenticateToken: (req, res, next) => { req.user = { id: 5 }; next(); }, writeLimiter: (req, res, next) => next()
        }));

        const bad = await request(app).put('/api/users/me').send({ avatar: 'javascript:alert(1)//blob.vercel-storage.com' });
        assert.equal(bad.status, 400);

        const good = await request(app).put('/api/users/me').send({ avatar: 'https://cdn.example.com/pic.jpg' });
        assert.equal(good.status, 200);
    });
});
