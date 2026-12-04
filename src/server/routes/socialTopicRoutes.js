'use strict';

const crypto = require('node:crypto');
const { isValidUuid } = require('../config/dbAdapter');
const { inspectText } = require('../services/moderatorBot');

const MAX_MESSAGE_LENGTH = 8000;
const MIN_FONT_SCALE = 0.8;
const MAX_FONT_SCALE = 1.5;

function registerTopicAndSettingsRoutes(router, { query, conversationMembership, writeLimiter }) {
    const limitGuard = writeLimiter || ((req, res, next) => next());

    router.get('/settings', async (req, res, next) => {
        try {
            const result = await query(
                `INSERT INTO user_settings (user_id) VALUES ($1)
                 ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id
                 RETURNING enter_to_send AS "enterToSend", compact_mode AS "compactMode", font_scale AS "fontScale"`,
                [req.user.id]
            );
            return res.json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.patch('/settings', async (req, res, next) => {
        try {
            const enterToSend = req.body.enterToSend !== false;
            const compactMode = req.body.compactMode === true;
            const fontScale = Number(req.body.fontScale || 1);
            if (!Number.isFinite(fontScale) || fontScale < MIN_FONT_SCALE || fontScale > MAX_FONT_SCALE) {
                return res.status(400).json({ success: false, code: 'INVALID_FONT_SCALE', error: 'Escala de fonte invalida' });
            }
            const result = await query(
                `INSERT INTO user_settings (user_id, enter_to_send, compact_mode, font_scale)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (user_id) DO UPDATE SET
                    enter_to_send = EXCLUDED.enter_to_send,
                    compact_mode = EXCLUDED.compact_mode,
                    font_scale = EXCLUDED.font_scale,
                    updated_at = NOW()
                 RETURNING enter_to_send AS "enterToSend", compact_mode AS "compactMode", font_scale AS "fontScale"`,
                [req.user.id, enterToSend, compactMode, fontScale]
            );
            return res.json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.get('/conversations/:id/topics', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const result = await query(
                `SELECT t.id, t.title, t.body, t.status, t.created_by AS "createdBy",
                        COALESCE(u.name, 'Conta Excluida') AS "createdByName", t.created_at AS "createdAt",
                        COUNT(tc.id)::int AS "commentCount"
                 FROM conversation_topics t LEFT JOIN users u ON u.id = t.created_by
                 LEFT JOIN topic_comments tc ON tc.topic_id = t.id AND tc.deleted_at IS NULL
                 WHERE t.conversation_id = $1 GROUP BY t.id, u.name ORDER BY t.created_at DESC LIMIT 100`,
                [req.params.id]
            );
            return res.json(result.rows);
        } catch (error) { return next(error); }
    });

    router.post('/conversations/:id/topics', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const title = String(req.body?.title || '').trim();
            const body = String(req.body?.body || '').trim();
            if (title.length < 2 || title.length > 120 || body.length > MAX_MESSAGE_LENGTH) return res.status(400).json({ success: false, error: 'Topico invalido' });
            const moderation = inspectText({ userId: req.user.id, text: `${title} ${body}`, context: 'topic' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });
            const result = await query(
                `INSERT INTO conversation_topics (id, conversation_id, created_by, title, body) VALUES ($1, $2, $3, $4, $5)
                 RETURNING id, conversation_id AS "conversationId", title, body, status, created_at AS "createdAt"`,
                [crypto.randomUUID(), req.params.id, req.user.id, title, body]
            );
            return res.status(201).json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.get('/topics/:id/comments', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Topico invalido' });
        try {
            const result = await query(
                `SELECT tc.id, tc.author_id AS "authorId", COALESCE(u.name, 'Conta Excluida') AS "authorName",
                        tc.content, tc.created_at AS "createdAt"
                 FROM topic_comments tc LEFT JOIN users u ON u.id = tc.author_id
                 JOIN conversation_topics t ON t.id = tc.topic_id
                 WHERE tc.topic_id = $1 AND tc.deleted_at IS NULL
                   AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = t.conversation_id AND cm.user_id = $2 AND cm.left_at IS NULL)
                 ORDER BY tc.created_at ASC`,
                [req.params.id, req.user.id]
            );
            return res.json(result.rows);
        } catch (error) { return next(error); }
    });

    router.post('/topics/:id/comments', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Topico invalido' });
        try {
            const content = String(req.body?.content || '').trim();
            if (!content || content.length > MAX_MESSAGE_LENGTH) return res.status(400).json({ success: false, error: 'Comentario invalido' });
            const moderation = inspectText({ userId: req.user.id, text: content, context: 'topic_comment' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });
            const result = await query(
                `INSERT INTO topic_comments (id, topic_id, author_id, content)
                 SELECT $1, t.id, $2, $3 FROM conversation_topics t
                 JOIN conversation_members cm ON cm.conversation_id = t.conversation_id AND cm.user_id = $2 AND cm.left_at IS NULL
                 WHERE t.id = $4 AND t.status = 'open'
                 RETURNING id, topic_id AS "topicId", author_id AS "authorId", content, created_at AS "createdAt"`,
                [crypto.randomUUID(), req.user.id, content, req.params.id]
            );
            if (!result.rows[0]) return res.status(403).json({ success: false, error: 'Topico indisponivel' });
            return res.status(201).json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.patch('/topics/:id', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Topico invalido' });
        try {
            const status = String(req.body?.status || '');
            if (!['open', 'closed', 'archived'].includes(status)) return res.status(400).json({ success: false, error: 'Status invalido' });
            const result = await query(
                `UPDATE conversation_topics t SET status = $2, closed_at = CASE WHEN $2 = 'open' THEN NULL ELSE COALESCE(closed_at, NOW()) END
                 WHERE t.id = $1 AND EXISTS (SELECT 1 FROM conversation_members cm WHERE cm.conversation_id = t.conversation_id AND cm.user_id = $3 AND cm.left_at IS NULL AND cm.role IN ('owner', 'admin'))
                 RETURNING id, status`,
                [req.params.id, status, req.user.id]
            );
            if (!result.rows[0]) return res.status(403).json({ success: false, error: 'Sem permissao' });
            return res.json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.patch('/messages/:id', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Mensagem invalida' });
        try {
            const content = String(req.body?.content || '').trim();
            if (!content || content.length > MAX_MESSAGE_LENGTH) return res.status(400).json({ success: false, error: 'Mensagem invalida' });
            const moderation = inspectText({ userId: req.user.id, text: content, context: 'chat_edit' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });
            const result = await query(
                `UPDATE chat_messages SET content = $3, format = $4, edited_at = NOW()
                 WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL
                 RETURNING id, content, format, edited_at AS "editedAt"`,
                [req.params.id, req.user.id, content, req.body?.format === 'markdown' ? 'markdown' : 'plain']
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Mensagem nao encontrada' });
            return res.json(result.rows[0]);
        } catch (error) { return next(error); }
    });

    router.delete('/messages/:id', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Mensagem invalida' });
        try {
            const result = await query(`UPDATE chat_messages SET content = '', deleted_at = NOW() WHERE id = $1 AND sender_id = $2 AND deleted_at IS NULL RETURNING id`, [req.params.id, req.user.id]);
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Mensagem nao encontrada' });
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.put('/conversations/:id/read', async (req, res, next) => {
        if (!isValidUuid(req.params.id) || !isValidUuid(req.body?.messageId)) {
            return res.status(400).json({ success: false, error: 'Identificadores invalidos' });
        }
        try {
            const result = await query(
                `UPDATE conversation_members cm SET last_read_message_id = $3
                 WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL
                   AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.id = $3 AND m.conversation_id = $1)
                 RETURNING conversation_id`,
                [req.params.id, req.user.id, req.body.messageId]
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Conversa ou mensagem nao encontrada' });
            return res.json({ success: true });
        } catch (error) { return next(error); }
    });
}

module.exports = { registerTopicAndSettingsRoutes };
