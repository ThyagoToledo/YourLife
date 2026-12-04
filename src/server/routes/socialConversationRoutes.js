'use strict';

const crypto = require('node:crypto');
const { z } = require('zod');
const { isValidUuid, parsePositiveIntId } = require('../config/dbAdapter');
const { isBlockedBetween, areFriends } = require('../services/relationshipService');
const { inspectText } = require('../services/moderatorBot');

const MAX_MESSAGE_LENGTH = 8000;
const MAX_GROUP_MEMBERS = 20;

const createConversationSchema = z.object({
    kind: z.enum(['direct', 'group']),
    title: z.string().trim().max(80).optional(),
    memberIds: z.array(z.coerce.number().int().positive()).min(1)
});

const createMessageSchema = z.object({
    content: z.string().trim().max(MAX_MESSAGE_LENGTH).optional().default(''),
    format: z.enum(['plain', 'markdown']).optional().default('plain'),
    clientMessageId: z.string().uuid(),
    attachmentIds: z.array(z.string().uuid()).max(6).optional().default([]),
    replyToId: z.string().uuid().nullable().optional()
});

function registerConversationRoutes(router, { db, query, conversationMembership, publishSignal, writeLimiter }) {
    const limitGuard = writeLimiter || ((req, res, next) => next());

    router.get('/conversations', async (req, res, next) => {
        try {
            const result = await query(
                `SELECT c.id, c.kind,
                        COALESCE(c.title, direct_user.name, CASE WHEN c.kind = 'channel' THEN 'Canal' ELSE 'Conversa' END) AS title,
                        direct_user.avatar, c.community_id AS "communityId", cm.role,
                        lm.id AS "lastMessageId", lm.content AS "lastMessage", lm.created_at AS "lastMessageAt"
                 FROM conversation_members cm
                 JOIN conversations c ON c.id = cm.conversation_id
                 LEFT JOIN LATERAL (
                    SELECT u.name, u.avatar FROM conversation_members other
                    JOIN users u ON u.id = other.user_id
                    WHERE other.conversation_id = c.id AND other.user_id <> $1 AND other.left_at IS NULL
                    ORDER BY other.joined_at LIMIT 1
                 ) direct_user ON c.kind = 'direct'
                 LEFT JOIN LATERAL (
                    SELECT id, content, created_at FROM chat_messages
                    WHERE conversation_id = c.id AND deleted_at IS NULL
                    ORDER BY created_at DESC, id DESC LIMIT 1
                 ) lm ON TRUE
                 WHERE cm.user_id = $1 AND cm.left_at IS NULL
                 ORDER BY COALESCE(lm.created_at, c.created_at) DESC`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch (error) { return next(error); }
    });

    router.get('/conversations/:id/wallpaper', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const result = await query(
                `SELECT cp.use_global_wallpaper AS "useGlobal", cp.wallpaper_asset_id AS "conversationAssetId",
                        us.global_wallpaper_asset_id AS "globalAssetId"
                 FROM user_settings us
                 LEFT JOIN conversation_preferences cp ON cp.user_id = us.user_id AND cp.conversation_id = $2
                 WHERE us.user_id = $1`,
                [req.user.id, req.params.id]
            );
            const settings = result.rows[0] || { useGlobal: true };
            settings.assetId = settings.useGlobal !== false ? settings.globalAssetId : settings.conversationAssetId;
            return res.json(settings);
        } catch (error) { return next(error); }
    });

    router.put('/conversations/:id/wallpaper', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const assetId = req.body?.assetId || null;
            const scope = req.body?.scope === 'global' ? 'global' : 'conversation';
            if (assetId) {
                if (!isValidUuid(assetId)) return res.status(400).json({ success: false, error: 'Midia invalida' });
                const asset = await query(`SELECT 1 FROM media_assets WHERE id = $1 AND owner_id = $2 AND purpose = 'wallpaper' AND status = 'approved'`, [assetId, req.user.id]);
                if (!asset.rows[0]) return res.status(409).json({ success: false, error: 'Papel de parede ainda nao aprovado' });
            }
            await query(`INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [req.user.id]);
            if (scope === 'global') {
                await query(`UPDATE user_settings SET global_wallpaper_asset_id = $2, updated_at = NOW() WHERE user_id = $1`, [req.user.id, assetId]);
                await query(`INSERT INTO conversation_preferences (conversation_id, user_id, use_global_wallpaper) VALUES ($1, $2, TRUE) ON CONFLICT (conversation_id, user_id) DO UPDATE SET use_global_wallpaper = TRUE, updated_at = NOW()`, [req.params.id, req.user.id]);
            } else {
                await query(`INSERT INTO conversation_preferences (conversation_id, user_id, wallpaper_asset_id, use_global_wallpaper) VALUES ($1, $2, $3, FALSE) ON CONFLICT (conversation_id, user_id) DO UPDATE SET wallpaper_asset_id = EXCLUDED.wallpaper_asset_id, use_global_wallpaper = FALSE, updated_at = NOW()`, [req.params.id, req.user.id, assetId]);
            }
            return res.json({ success: true, assetId, scope });
        } catch (error) { return next(error); }
    });

    router.post('/conversations', limitGuard, async (req, res, next) => {
        try {
            const parsed = createConversationSchema.safeParse(req.body || {});
            if (!parsed.success) return res.status(400).json({ success: false, error: 'Dados da conversa invalidos' });
            const { kind, title } = parsed.data;
            const memberIds = [...new Set(parsed.data.memberIds)];
            if (kind === 'direct' && memberIds.length !== 1) return res.status(400).json({ success: false, error: 'Conversa direta exige um destinatario' });
            if (kind === 'group' && memberIds.length > MAX_GROUP_MEMBERS - 1) return res.status(400).json({ success: false, error: 'Grupo excede 20 participantes' });
            if (memberIds.includes(req.user.id)) return res.status(400).json({ success: false, error: 'Nao repita seu usuario nos membros' });

            for (const memberId of memberIds) {
                if (await isBlockedBetween(db, req.user.id, memberId)) return res.status(403).json({ success: false, error: 'Usuario bloqueado' });
                if (!(await areFriends(db, req.user.id, memberId))) return res.status(403).json({ success: false, error: 'Adicione o usuario como amigo antes de inclui-lo' });
            }
            const directKey = kind === 'direct' ? [req.user.id, memberIds[0]].sort((a, b) => a - b).join(':') : null;
            if (directKey) {
                const existing = await query(`SELECT id, kind, title FROM conversations WHERE direct_key = $1`, [directKey]);
                if (existing.rows[0]) return res.json(existing.rows[0]);
            }
            const id = crypto.randomUUID();
            await query(`INSERT INTO conversations (id, kind, title, owner_id, direct_key) VALUES ($1, $2, $3, $4, $5)`, [id, kind, kind === 'group' ? (title || 'Novo grupo') : null, req.user.id, directKey]);
            await query(`INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1, $2, 'owner')`, [id, req.user.id]);
            await query(`INSERT INTO conversation_members (conversation_id, user_id, role) SELECT $1, unnest($2::int[]), 'member'`, [id, memberIds]);
            return res.status(201).json({ id, kind, title: title || null });
        } catch (error) { return next(error); }
    });

    router.post('/conversations/:id/members/:userId', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            const membership = await conversationMembership(req.params.id, req.user.id);
            const newUserId = parsePositiveIntId(req.params.userId);
            if (!membership || membership.kind !== 'group' || !['owner', 'admin'].includes(membership.role)) return res.status(403).json({ success: false, error: 'Sem permissao' });
            if (!newUserId || newUserId === req.user.id) return res.status(400).json({ success: false, error: 'Usuario invalido' });
            const count = await query(`SELECT COUNT(*)::int AS count FROM conversation_members WHERE conversation_id = $1 AND left_at IS NULL`, [req.params.id]);
            if (count.rows[0].count >= MAX_GROUP_MEMBERS) return res.status(409).json({ success: false, error: 'Grupo atingiu o limite de 20 membros' });
            if (!(await areFriends(db, req.user.id, newUserId)) || (await isBlockedBetween(db, req.user.id, newUserId))) {
                return res.status(403).json({ success: false, error: 'So e possivel adicionar amigos nao bloqueados' });
            }
            await query(`INSERT INTO conversation_members (conversation_id, user_id, role, joined_at, left_at) VALUES ($1, $2, 'member', NOW(), NULL) ON CONFLICT (conversation_id, user_id) DO UPDATE SET joined_at = NOW(), left_at = NULL, role = 'member'`, [req.params.id, newUserId]);
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.delete('/conversations/:id/members/:userId', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            const actor = await conversationMembership(req.params.id, req.user.id);
            const targetUserId = parsePositiveIntId(req.params.userId);
            if (!actor || actor.kind !== 'group' || !targetUserId) return res.status(403).json({ success: false, error: 'Sem acesso ao grupo' });
            const target = await conversationMembership(req.params.id, targetUserId);
            if (!target) return res.status(404).json({ success: false, error: 'Membro nao encontrado' });
            if (target.role === 'owner') return res.status(409).json({ success: false, error: 'Transfira a propriedade antes' });
            if (targetUserId !== req.user.id && !['owner', 'admin'].includes(actor.role)) return res.status(403).json({ success: false, error: 'Sem permissao' });
            await query(`UPDATE conversation_members SET left_at = NOW() WHERE conversation_id = $1 AND user_id = $2`, [req.params.id, targetUserId]);
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.post('/conversations/:id/transfer-owner', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            const actor = await conversationMembership(req.params.id, req.user.id);
            const newOwnerId = parsePositiveIntId(req.body?.userId);
            if (!actor || actor.kind !== 'group' || actor.role !== 'owner' || !newOwnerId) return res.status(403).json({ success: false, error: 'Somente o dono pode transferir' });
            const target = await conversationMembership(req.params.id, newOwnerId);
            if (!target) return res.status(404).json({ success: false, error: 'Usuario nao pertence ao grupo' });
            await query(
                `WITH former_owner AS (UPDATE conversation_members SET role = 'admin' WHERE conversation_id = $1 AND user_id = $2),
                      new_owner AS (UPDATE conversation_members SET role = 'owner' WHERE conversation_id = $1 AND user_id = $3)
                 UPDATE conversations SET owner_id = $3 WHERE id = $1`,
                [req.params.id, req.user.id, newOwnerId]
            );
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.get('/conversations/:id/messages', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
            const values = [req.params.id, limit];
            let cursorClause = '';
            if (req.query.before) {
                if (!isValidUuid(req.query.before)) return res.status(400).json({ success: false, error: 'Cursor invalido' });
                values.push(req.query.before);
                cursorClause = `AND (m.created_at, m.id) < (SELECT created_at, id FROM chat_messages WHERE id = $3)`;
            }
            const result = await query(
                `SELECT m.id, m.conversation_id AS "conversationId", m.sender_id AS "senderId",
                        COALESCE(u.name, 'Conta Excluida') AS "senderName", m.content, m.format, m.reply_to_id AS "replyToId",
                        m.created_at AS "createdAt", m.edited_at AS "editedAt", m.deleted_at AS "deletedAt",
                        COALESCE((
                            SELECT json_agg(json_build_object('id', ma.id, 'fileName', ma.original_name, 'contentType', ma.mime_type))
                            FROM message_attachments attachment
                            JOIN media_assets ma ON ma.id = attachment.asset_id AND ma.status = 'approved'
                            WHERE attachment.message_id = m.id
                        ), '[]'::json) AS attachments
                 FROM chat_messages m LEFT JOIN users u ON u.id = m.sender_id
                 WHERE m.conversation_id = $1 ${cursorClause}
                 ORDER BY m.created_at DESC, m.id DESC LIMIT $2`,
                values
            );
            return res.json({ messages: result.rows.reverse(), nextCursor: result.rows.length === limit ? result.rows[0]?.id : null });
        } catch (error) { return next(error); }
    });

    router.post('/conversations/:id/messages', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            if (!(await conversationMembership(req.params.id, req.user.id))) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const parsed = createMessageSchema.safeParse(req.body || {});
            if (!parsed.success) return res.status(400).json({ success: false, error: 'Mensagem invalida' });
            const { content, format, clientMessageId, replyToId } = parsed.data;
            const attachmentIds = [...new Set(parsed.data.attachmentIds)];
            if (!content && attachmentIds.length === 0) return res.status(400).json({ success: false, error: 'Mensagem vazia' });

            const moderation = inspectText({ userId: req.user.id, text: content, context: 'chat_v2' });
            if (!moderation.allowed) {
                return res.status(moderation.action === 'rate_limit' ? 429 : 400).json({ success: false, code: 'MODERATION_BLOCKED', automated: true, error: moderation.reason });
            }
            for (const assetId of attachmentIds) {
                const asset = await query(`SELECT 1 FROM media_assets WHERE id = $1 AND owner_id = $2 AND purpose = 'message' AND status = 'approved'`, [assetId, req.user.id]);
                if (!asset.rows[0]) return res.status(409).json({ success: false, error: 'Anexo ainda nao aprovado' });
            }
            // (xmax = 0) no PostgreSQL identifica linhas recem-inseridas vs retentativas idempotentes em ON CONFLICT.
            const result = await query(
                `INSERT INTO chat_messages (id, conversation_id, sender_id, content, format, client_message_id, reply_to_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7)
                 ON CONFLICT (sender_id, client_message_id) DO UPDATE SET client_message_id = EXCLUDED.client_message_id
                 RETURNING id, conversation_id AS "conversationId", sender_id AS "senderId", content, format, created_at AS "createdAt", (xmax = 0) AS inserted`,
                [crypto.randomUUID(), req.params.id, req.user.id, content, format, clientMessageId, replyToId || null]
            );
            if (attachmentIds.length > 0) {
                await query(`INSERT INTO message_attachments (message_id, asset_id) SELECT $1, unnest($2::uuid[]) ON CONFLICT DO NOTHING`, [result.rows[0].id, attachmentIds]);
            }
            if (result.rows[0].inserted) {
                const sender = await query(`SELECT name FROM users WHERE id = $1`, [req.user.id]);
                await query(
                    `INSERT INTO notifications (user_id, type, content, related_user_id)
                     SELECT user_id, 'new_message', $2, $3 FROM conversation_members
                     WHERE conversation_id = $1 AND user_id <> $3 AND left_at IS NULL`,
                    [req.params.id, `${sender.rows[0]?.name || 'Alguem'} enviou uma mensagem`, req.user.id]
                );
            }
            await publishSignal(`conversation:${req.params.id}`, 'message.created', { id: result.rows[0].id });
            return res.status(201).json(result.rows[0]);
        } catch (error) { return next(error); }
    });
}

module.exports = { registerConversationRoutes };
