'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const { TERMS_VERSION, PRIVACY_VERSION } = require('./authRoutes');
const { extractRequestAuditMeta } = require('../config/security');
const { parsePositiveIntId, isValidUuid } = require('../config/dbAdapter');
const { notifyPrivacyRequest, notifyModerationAppeal } = require('../services/mailService');

const moderationActionSchema = z.object({
    targetType: z.enum(['user', 'message', 'post', 'comment', 'call']),
    action: z.enum(['warn', 'delete', 'suspend', 'ban', 'unban', 'close_call']),
    targetId: z.string().trim().min(1).max(120),
    reason: z.string().trim().min(3).max(500),
    durationHours: z.coerce.number().int().min(1).max(720).optional()
});

function createPrivacyAndModerationRoutes({ db, jwtSecret, authenticateToken, requireAdmin, requireModerator, writeLimiter }) {
    const router = express.Router();

    async function recordAudit(actorId, action, targetType, targetId, metadata = {}) {
        await db.query(
            `INSERT INTO admin_audit_log (id, actor_id, action, target_type, target_id, metadata)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [crypto.randomUUID(), actorId, action, targetType, String(targetId), JSON.stringify(metadata)]
        );
    }

    router.get('/privacy/consents', authenticateToken, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT purpose, document_type AS "documentType", document_version AS "documentVersion",
                        granted, accepted_at AS "acceptedAt", revoked_at AS "revokedAt"
                 FROM user_consents WHERE user_id = $1 ORDER BY accepted_at DESC`,
                [req.user.id]
            );
            return res.json({ termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, consents: result.rows });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao carregar preferencias de privacidade' });
        }
    });

    router.put('/privacy/marketing', authenticateToken, async (req, res) => {
        try {
            const granted = req.body?.granted === true;
            const { ipHash, userAgent } = extractRequestAuditMeta(req, jwtSecret);
            await db.query(
                `WITH revoked AS (
                    UPDATE user_consents SET revoked_at = NOW()
                    WHERE user_id = $1 AND purpose = 'marketing' AND revoked_at IS NULL
                 )
                 INSERT INTO user_consents (id, user_id, purpose, granted, ip_hash, user_agent)
                 VALUES ($2, $1, 'marketing', $3, $4, $5)`,
                [req.user.id, crypto.randomUUID(), granted, ipHash, userAgent]
            );
            return res.json({ success: true, granted });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao atualizar preferencia' });
        }
    });

    router.get('/privacy/export', authenticateToken, async (req, res) => {
        try {
            const uid = req.user.id;
            const [profile, interests, posts, comments, messages, consents, friends, advices, mediaAssets, settings, reports] = await Promise.all([
                db.query(`SELECT id, name, email, avatar, bio, cover_image AS "coverImage", created_at AS "createdAt" FROM users WHERE id = $1`, [uid]),
                db.query(`SELECT interest FROM user_interests WHERE user_id = $1 ORDER BY id`, [uid]),
                db.query(`SELECT id, content, image_url AS "imageUrl", created_at AS "createdAt" FROM posts WHERE user_id = $1 ORDER BY created_at`, [uid]),
                db.query(`SELECT id, post_id AS "postId", content, created_at AS "createdAt" FROM comments WHERE user_id = $1 ORDER BY created_at`, [uid]),
                db.query(`SELECT id, conversation_id AS "conversationId", content, format, created_at AS "createdAt", edited_at AS "editedAt", deleted_at AS "deletedAt" FROM chat_messages WHERE sender_id = $1 ORDER BY created_at`, [uid]),
                db.query(`SELECT purpose, document_type AS "documentType", document_version AS "documentVersion", granted, accepted_at AS "acceptedAt", revoked_at AS "revokedAt" FROM user_consents WHERE user_id = $1 ORDER BY accepted_at`, [uid]),
                db.query(`SELECT follower_id AS "followerId", following_id AS "followingId", status, created_at AS "createdAt" FROM followers WHERE follower_id = $1 OR following_id = $1`, [uid]),
                db.query(`SELECT id, title, content, category, created_at AS "createdAt" FROM advices WHERE author_id = $1 ORDER BY created_at`, [uid]),
                db.query(`SELECT id, purpose, original_name AS "fileName", public_url AS "publicUrl", status, created_at AS "createdAt" FROM media_assets WHERE owner_id = $1 ORDER BY created_at`, [uid]),
                db.query(`SELECT enter_to_send AS "enterToSend", compact_mode AS "compactMode", font_scale AS "fontScale" FROM user_settings WHERE user_id = $1`, [uid]),
                db.query(`SELECT id, target_type AS "targetType", target_id AS "targetId", reason, status, created_at AS "createdAt" FROM reports WHERE reporter_id = $1 ORDER BY created_at`, [uid])
            ]);
            res.setHeader('Content-Disposition', `attachment; filename="yourlife-dados-${uid}.json"`);
            return res.json({
                exportedAt: new Date().toISOString(),
                profile: profile.rows[0] || null,
                interests: interests.rows,
                friends: friends.rows,
                posts: posts.rows,
                comments: comments.rows,
                advices: advices.rows,
                messages: messages.rows,
                mediaAssets: mediaAssets.rows,
                settings: settings.rows[0] || null,
                reports: reports.rows,
                consents: consents.rows
            });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao exportar dados' });
        }
    });

    router.get('/privacy/requests', authenticateToken, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT id, request_type AS "requestType", details, status, response_note AS "responseNote",
                        created_at AS "createdAt", updated_at AS "updatedAt"
                 FROM data_subject_requests WHERE user_id = $1 ORDER BY created_at DESC`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao carregar solicitacoes' });
        }
    });

    router.post('/privacy/requests', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const requestType = String(req.body?.requestType || '');
            const details = String(req.body?.details || '').trim().slice(0, 2000);
            if (!['access', 'correction', 'deletion', 'revocation', 'portability'].includes(requestType)) {
                return res.status(400).json({ success: false, error: 'Tipo de solicitacao invalido' });
            }
            const id = crypto.randomUUID();
            const result = await db.query(
                `INSERT INTO data_subject_requests (id, user_id, request_type, details)
                 VALUES ($1, $2, $3, $4)
                 RETURNING id, request_type AS "requestType", status, created_at AS "createdAt"`,
                [id, req.user.id, requestType, details]
            );
            await notifyPrivacyRequest({ requestId: id, requestType, userId: req.user.id, userEmail: req.user.email, details });
            return res.status(201).json(result.rows[0]);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao registrar solicitacao' });
        }
    });

    router.post('/moderation/appeals', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const targetType = String(req.body?.targetType || '');
            const targetId = String(req.body?.targetId || '').trim();
            const reason = String(req.body?.reason || '').trim().slice(0, 1500);
            if (!['user', 'message', 'post', 'comment'].includes(targetType) || !targetId || reason.length < 5) {
                return res.status(400).json({ success: false, error: 'Informe o alvo e uma justificativa com ao menos 5 caracteres' });
            }
            const id = crypto.randomUUID();
            await db.query(
                `INSERT INTO moderation_appeals (id, user_id, target_type, target_id, reason) VALUES ($1, $2, $3, $4, $5)`,
                [id, req.user.id, targetType, targetId, reason]
            );
            await notifyModerationAppeal({ appealId: id, targetType, targetId, userId: req.user.id, reason });
            return res.status(201).json({ id, status: 'open', message: 'Pedido de revisao humana enviado' });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao registrar pedido de revisao' });
        }
    });

    router.get('/admin/me', authenticateToken, requireAdmin, (req, res) => {
        res.json({ success: true, isAdmin: true, userId: req.admin.id });
    });

    router.get('/admin/overview', authenticateToken, requireAdmin, async (req, res) => {
        try {
            const [users, communities, conversations, openReports] = await Promise.all([
                db.query(`SELECT COUNT(*)::int AS count FROM users WHERE is_bot = FALSE`),
                db.query(`SELECT COUNT(*)::int AS count FROM communities`),
                db.query(`SELECT COUNT(*)::int AS count FROM conversations`),
                db.query(`SELECT COUNT(*)::int AS count FROM reports WHERE status IN ('open', 'reviewing')`)
            ]);
            return res.json({
                users: users.rows[0].count,
                communities: communities.rows[0].count,
                conversations: conversations.rows[0].count,
                openReports: openReports.rows[0].count
            });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao carregar painel' });
        }
    });

    router.get('/admin/users', authenticateToken, requireAdmin, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT id, name, email, platform_role AS "platformRole", account_status AS "accountStatus",
                        is_admin AS "isAdmin", created_at AS "createdAt"
                 FROM users WHERE is_bot = FALSE ORDER BY created_at DESC, id DESC LIMIT 100`
            );
            return res.json(result.rows);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao listar usuarios' });
        }
    });

    router.post('/admin/users/:id/role', authenticateToken, requireAdmin, async (req, res) => {
        try {
            const targetId = parsePositiveIntId(req.params.id);
            const role = String(req.body?.role || '');
            if (!targetId || !['member', 'moderator'].includes(role)) {
                return res.status(400).json({ success: false, error: 'Cargo invalido' });
            }
            const target = await db.query(`SELECT id, is_admin, platform_role FROM users WHERE id = $1`, [targetId]);
            if (!target.rows[0]) return res.status(404).json({ success: false, error: 'Usuario nao encontrado' });
            if (target.rows[0].is_admin || target.rows[0].platform_role === 'admin' || targetId === req.admin.id) {
                return res.status(403).json({ success: false, error: 'O administrador principal nao pode ser rebaixado' });
            }
            await db.query(`UPDATE users SET platform_role = $1, is_admin = FALSE WHERE id = $2`, [role, targetId]);
            await recordAudit(req.admin.id, `role:${role}`, 'user', targetId, { previousRole: target.rows[0].platform_role });
            return res.json({ success: true, id: targetId, platformRole: role });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao alterar cargo' });
        }
    });

    router.get('/admin/privacy-requests', authenticateToken, requireAdmin, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT d.id, d.user_id AS "userId", u.name, u.email, d.request_type AS "requestType", d.details,
                        d.status, d.response_note AS "responseNote", d.created_at AS "createdAt"
                 FROM data_subject_requests d LEFT JOIN users u ON u.id = d.user_id
                 ORDER BY CASE d.status WHEN 'open' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END, d.created_at ASC LIMIT 200`
            );
            return res.json(result.rows);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao carregar solicitacoes LGPD' });
        }
    });

    router.patch('/admin/privacy-requests/:id', authenticateToken, requireAdmin, async (req, res) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'ID invalido' });
        try {
            const status = String(req.body?.status || '');
            const responseNote = String(req.body?.responseNote || '').trim().slice(0, 2000);
            if (!['reviewing', 'completed', 'rejected'].includes(status)) {
                return res.status(400).json({ success: false, error: 'Status invalido' });
            }
            const result = await db.query(
                `UPDATE data_subject_requests SET status = $1, response_note = $2, updated_at = NOW() WHERE id = $3 RETURNING id, status`,
                [status, responseNote, req.params.id]
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Solicitacao nao encontrada' });
            await recordAudit(req.admin.id, `privacy-request:${status}`, 'privacy_request', req.params.id, { responseNote });
            return res.json(result.rows[0]);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao atualizar solicitacao LGPD' });
        }
    });

    router.get('/moderation/reports', authenticateToken, requireModerator, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT r.id, r.reporter_id AS "reporterId", r.target_type AS "targetType", r.target_id AS "targetId",
                        r.reason, r.status, r.created_at AS "createdAt"
                 FROM reports r WHERE r.status IN ('open', 'reviewing') ORDER BY r.created_at DESC LIMIT 100`
            );
            return res.json(result.rows);
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao carregar denuncias' });
        }
    });

    async function applyUserModeration({ targetId, action, reason, durationHours, moderatorRole }) {
        const targetUserId = parsePositiveIntId(targetId);
        if (!targetUserId) return { ok: false, status: 400, error: 'ID de usuario invalido' };
        const target = await db.query(`SELECT id, is_admin, platform_role FROM users WHERE id = $1`, [targetUserId]);
        if (!target.rows[0]) return { ok: false, status: 404, error: 'Usuario nao encontrado' };
        if (target.rows[0].is_admin || target.rows[0].platform_role === 'admin') {
            return { ok: false, status: 403, error: 'A conta do administrador e protegida' };
        }
        if (moderatorRole === 'moderator' && target.rows[0].platform_role !== 'member') {
            return { ok: false, status: 403, error: 'Moderadores so podem punir membros' };
        }
        let expiresAt = null;
        if (action === 'suspend') {
            const hours = durationHours || 24;
            expiresAt = new Date(Date.now() + hours * 3600000);
            await db.query(`UPDATE users SET account_status = 'suspended', suspended_until = $1, session_version = session_version + 1 WHERE id = $2`, [expiresAt, targetUserId]);
        } else if (action === 'ban') {
            await db.query(`UPDATE users SET account_status = 'banned', banned_at = NOW(), banned_reason = $1, session_version = session_version + 1 WHERE id = $2`, [reason, targetUserId]);
        } else if (action === 'unban') {
            await db.query(`UPDATE users SET account_status = 'active', banned_at = NULL, banned_reason = NULL, suspended_until = NULL WHERE id = $1`, [targetUserId]);
        }
        return { ok: true, expiresAt };
    }

    router.post('/moderation/actions', authenticateToken, requireModerator, async (req, res) => {
        try {
            const parsed = moderationActionSchema.safeParse(req.body || {});
            if (!parsed.success) return res.status(400).json({ success: false, error: 'Acao de moderacao invalida' });
            const { targetType, action, targetId, reason, durationHours } = parsed.data;
            if (['ban', 'unban'].includes(action) && req.moderator.role !== 'admin') {
                return res.status(403).json({ success: false, error: 'Somente administrador pode banir ou desbanir contas' });
            }

            let expiresAt = null;
            if (targetType === 'user') {
                const outcome = await applyUserModeration({ targetId, action, reason, durationHours, moderatorRole: req.moderator.role });
                if (!outcome.ok) return res.status(outcome.status).json({ success: false, error: outcome.error });
                expiresAt = outcome.expiresAt;
            } else if (action === 'delete') {
                if (targetType === 'message') {
                    await db.query(`UPDATE chat_messages SET content = '', deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [targetId]);
                } else if (targetType === 'post') {
                    await db.query(`UPDATE posts SET is_hidden = TRUE, moderation_reason = $2 WHERE id = $1`, [Number(targetId), reason]);
                } else if (targetType === 'comment') {
                    await db.query(`UPDATE comments SET is_hidden = TRUE, moderation_reason = $2 WHERE id = $1`, [Number(targetId), reason]);
                }
            } else if (action === 'close_call') {
                await db.query(`UPDATE calls SET state = 'ended', ended_at = COALESCE(ended_at, NOW()) WHERE id = $1 AND state IN ('ringing', 'accepted', 'active')`, [targetId]);
            }

            await db.query(
                `INSERT INTO moderation_actions (id, actor_id, target_type, target_id, action, reason, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                [crypto.randomUUID(), req.moderator.id, targetType, targetId, action, reason, expiresAt]
            );
            await recordAudit(req.moderator.id, `moderation:${action}`, targetType, targetId, { reason, expiresAt });
            return res.json({ success: true, action, targetType, targetId, expiresAt });
        } catch {
            return res.status(500).json({ success: false, error: 'Erro ao executar acao de moderacao' });
        }
    });

    return router;
}

module.exports = { createPrivacyAndModerationRoutes };
