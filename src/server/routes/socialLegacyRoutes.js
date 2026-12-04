'use strict';

const express = require('express');
const { inspectText } = require('../services/moderatorBot');
const { parsePagination, parsePositiveIntId } = require('../config/dbAdapter');
const { isBlockedBetween, areFriends, listAcceptedFriends } = require('../services/relationshipService');

function createSocialLegacyRoutes({ db, authenticateToken, writeLimiter }) {
    const router = express.Router();

    router.get('/friends', authenticateToken, async (req, res) => {
        try {
            return res.json(await listAcceptedFriends(db, req.user.id, req.user.id));
        } catch (error) {
            console.error('Erro ao buscar amigos:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar amigos' });
        }
    });

    router.get('/users/:id/friends', authenticateToken, async (req, res) => {
        try {
            const targetId = parsePositiveIntId(req.params.id);
            if (!targetId) return res.status(400).json({ success: false, error: 'ID invalido' });
            if (await isBlockedBetween(db, req.user.id, targetId)) {
                return res.status(403).json({ success: false, error: 'Acesso negado' });
            }
            return res.json(await listAcceptedFriends(db, targetId, req.user.id));
        } catch (error) {
            console.error('Erro ao buscar amigos do usuario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar amigos' });
        }
    });

    router.get('/friends/requests', authenticateToken, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT f.id AS request_id, f.created_at, u.id, u.name, '' AS email, u.avatar, u.bio
                 FROM followers f
                 JOIN users u ON f.follower_id = u.id
                 WHERE f.following_id = $1 AND f.status = 'pending' AND u.account_status = 'active'
                   AND NOT EXISTS (
                       SELECT 1 FROM user_blocks b
                       WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
                          OR (b.blocker_id = u.id AND b.blocked_id = $1)
                   )
                 ORDER BY f.created_at DESC LIMIT 50`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar pedidos:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar pedidos' });
        }
    });

    router.get('/friends/status/:userId', authenticateToken, async (req, res) => {
        try {
            const friendId = parsePositiveIntId(req.params.userId);
            if (!friendId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const result = await db.query(
                `SELECT status, follower_id, following_id FROM followers
                 WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)`,
                [req.user.id, friendId]
            );
            if (result.rows.length === 0) return res.json({ success: true, status: 'none' });
            const relation = result.rows[0];
            return res.json({ success: true, status: relation.status, isSender: relation.follower_id === req.user.id });
        } catch (error) {
            console.error('Erro ao verificar status:', error);
            return res.status(500).json({ success: false, error: 'Erro ao verificar status' });
        }
    });

    router.post('/friends/request', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const friendId = parsePositiveIntId(req.body?.friend_id);
            if (!friendId || friendId === req.user.id) {
                return res.status(400).json({ success: false, error: 'ID do amigo invalido' });
            }
            if (await isBlockedBetween(db, req.user.id, friendId)) {
                return res.status(403).json({ success: false, error: 'Nao e possivel enviar solicitacao para este usuario' });
            }
            const existing = await db.query(
                `SELECT 1 FROM followers WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)`,
                [req.user.id, friendId]
            );
            if (existing.rows.length > 0) return res.status(400).json({ success: false, error: 'Pedido ja existe' });
            await db.query(`INSERT INTO followers (follower_id, following_id, status) VALUES ($1, $2, 'pending')`, [req.user.id, friendId]);
            const userResult = await db.query(`SELECT name FROM users WHERE id = $1`, [req.user.id]);
            await db.query(
                `INSERT INTO notifications (user_id, type, content, related_user_id) VALUES ($1, 'friend_request', $2, $3)`,
                [friendId, `${userResult.rows[0]?.name || 'Alguem'} enviou um pedido de amizade`, req.user.id]
            );
            return res.json({ success: true, message: 'Pedido enviado' });
        } catch (error) {
            console.error('Erro ao enviar pedido:', error);
            return res.status(500).json({ success: false, error: 'Erro ao enviar pedido' });
        }
    });

    router.put('/friends/accept/:requesterId', authenticateToken, async (req, res) => {
        try {
            const requesterId = parsePositiveIntId(req.params.requesterId);
            if (!requesterId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const updated = await db.query(
                `UPDATE followers SET status = 'accepted'
                 WHERE follower_id = $1 AND following_id = $2 AND status = 'pending'
                 RETURNING id`,
                [requesterId, req.user.id]
            );
            if (!updated.rows[0]) {
                return res.status(404).json({ success: false, error: 'Solicitacao pendente nao encontrada' });
            }
            const userResult = await db.query(`SELECT name FROM users WHERE id = $1`, [req.user.id]);
            await db.query(
                `INSERT INTO notifications (user_id, type, content, related_user_id) VALUES ($1, 'friend_accepted', $2, $3)`,
                [requesterId, `${userResult.rows[0]?.name || 'Alguem'} aceitou seu pedido de amizade`, req.user.id]
            );
            return res.json({ success: true, message: 'Pedido aceito' });
        } catch (error) {
            console.error('Erro ao aceitar pedido:', error);
            return res.status(500).json({ success: false, error: 'Erro ao aceitar pedido' });
        }
    });

    router.delete('/friends/reject/:requesterId', authenticateToken, async (req, res) => {
        try {
            const requesterId = parsePositiveIntId(req.params.requesterId);
            if (!requesterId) return res.status(400).json({ success: false, error: 'ID invalido' });
            await db.query(`DELETE FROM followers WHERE follower_id = $1 AND following_id = $2`, [requesterId, req.user.id]);
            return res.json({ success: true, message: 'Pedido recusado' });
        } catch (error) {
            console.error('Erro ao recusar pedido:', error);
            return res.status(500).json({ success: false, error: 'Erro ao recusar pedido' });
        }
    });

    router.delete('/friends/:id', authenticateToken, async (req, res) => {
        try {
            const friendId = parsePositiveIntId(req.params.id);
            if (!friendId) return res.status(400).json({ success: false, error: 'ID invalido' });
            await db.query(
                `DELETE FROM followers WHERE (follower_id = $1 AND following_id = $2) OR (follower_id = $2 AND following_id = $1)`,
                [req.user.id, friendId]
            );
            return res.json({ success: true, message: 'Amigo removido' });
        } catch (error) {
            console.error('Erro ao remover amigo:', error);
            return res.status(500).json({ success: false, error: 'Erro ao remover amigo' });
        }
    });

    router.get('/messages/conversations', authenticateToken, async (req, res) => {
        try {
            const result = await db.query(
                `WITH conversation_partners AS (
                    SELECT DISTINCT CASE WHEN from_user_id = $1 THEN to_user_id ELSE from_user_id END AS partner_id
                    FROM messages WHERE from_user_id = $1 OR to_user_id = $1
                 )
                 SELECT cp.partner_id AS friend_id, u.name AS friend_name, u.avatar AS friend_avatar,
                        (SELECT content FROM messages WHERE (from_user_id = cp.partner_id AND to_user_id = $1) OR (from_user_id = $1 AND to_user_id = cp.partner_id) ORDER BY created_at DESC LIMIT 1) AS last_message,
                        (SELECT COUNT(*) FROM messages WHERE from_user_id = cp.partner_id AND to_user_id = $1 AND is_read = FALSE) AS unread_count,
                        (SELECT MAX(created_at) FROM messages WHERE (from_user_id = cp.partner_id AND to_user_id = $1) OR (from_user_id = $1 AND to_user_id = cp.partner_id)) AS last_message_time
                 FROM conversation_partners cp
                 JOIN users u ON u.id = cp.partner_id
                 WHERE u.account_status = 'active'
                 ORDER BY last_message_time DESC LIMIT 50`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar conversas:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar conversas' });
        }
    });

    router.get('/messages/:userId', authenticateToken, async (req, res) => {
        try {
            const otherUserId = parsePositiveIntId(req.params.userId);
            if (!otherUserId) return res.status(400).json({ success: false, error: 'ID invalido' });
            if (await isBlockedBetween(db, req.user.id, otherUserId)) {
                return res.status(403).json({ success: false, error: 'Conversa indisponivel por bloqueio' });
            }
            const result = await db.query(
                `SELECT m.*, u.name AS sender_name, u.avatar AS sender_avatar
                 FROM messages m JOIN users u ON m.from_user_id = u.id
                 WHERE (m.from_user_id = $1 AND m.to_user_id = $2) OR (m.from_user_id = $2 AND m.to_user_id = $1)
                 ORDER BY m.created_at ASC LIMIT 100`,
                [req.user.id, otherUserId]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar mensagens:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar mensagens' });
        }
    });

    router.post('/messages', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const toUserId = parsePositiveIntId(req.body?.to_user_id);
            const content = String(req.body?.content || '').trim();
            if (!toUserId || !content || content.length > 4000) {
                return res.status(400).json({ success: false, error: 'Dados invalidos' });
            }
            const moderation = inspectText({ userId: req.user.id, text: content, context: 'direct_message' });
            if (!moderation.allowed) {
                return res.status(moderation.action === 'rate_limit' ? 429 : 400).json({
                    success: false, code: 'MODERATION_BLOCKED', automated: true, error: moderation.reason
                });
            }
            if (await isBlockedBetween(db, req.user.id, toUserId)) {
                return res.status(403).json({ success: false, error: 'Nao e possivel enviar mensagens para este usuario' });
            }
            if (!(await areFriends(db, req.user.id, toUserId))) {
                return res.status(403).json({ success: false, error: 'Voces nao sao amigos' });
            }

            const result = await db.query(
                `INSERT INTO messages (from_user_id, to_user_id, content) VALUES ($1, $2, $3) RETURNING *`,
                [req.user.id, toUserId, content]
            );
            const userResult = await db.query(`SELECT name FROM users WHERE id = $1`, [req.user.id]);
            await db.query(
                `INSERT INTO notifications (user_id, type, content, related_user_id) VALUES ($1, 'message', $2, $3)`,
                [toUserId, `${userResult.rows[0]?.name || 'Alguem'} enviou uma mensagem`, req.user.id]
            );
            return res.json({ success: true, message: result.rows[0] });
        } catch (error) {
            console.error('Erro ao enviar mensagem:', error);
            return res.status(500).json({ success: false, error: 'Erro ao enviar mensagem' });
        }
    });

    router.put('/messages/:userId/read', authenticateToken, async (req, res) => {
        try {
            const otherUserId = parsePositiveIntId(req.params.userId);
            if (!otherUserId) return res.status(400).json({ success: false, error: 'ID invalido' });
            await db.query(`UPDATE messages SET is_read = TRUE WHERE from_user_id = $1 AND to_user_id = $2`, [otherUserId, req.user.id]);
            return res.json({ success: true, message: 'Mensagens marcadas como lidas' });
        } catch (error) {
            console.error('Erro ao marcar mensagens:', error);
            return res.status(500).json({ success: false, error: 'Erro ao marcar mensagens' });
        }
    });

    router.get('/advices', authenticateToken, async (req, res) => {
        try {
            const category = String(req.query.category || '').trim();
            const result = category && category !== 'todos'
                ? await db.query(`SELECT a.*, u.name AS author_name FROM advices a JOIN users u ON a.author_id = u.id WHERE a.category = $1 ORDER BY a.created_at DESC LIMIT 20`, [category])
                : await db.query(`SELECT a.*, u.name AS author_name FROM advices a JOIN users u ON a.author_id = u.id ORDER BY a.created_at DESC LIMIT 20`);
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar conselhos:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar conselhos' });
        }
    });

    router.post('/advices', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const title = String(req.body?.title || '').trim();
            const content = String(req.body?.content || '').trim();
            const category = String(req.body?.category || 'geral').trim().slice(0, 40);
            if (!title || !content || title.length > 140 || content.length > 3000) {
                return res.status(400).json({ success: false, error: 'Titulo e conteudo validos sao obrigatorios' });
            }
            const moderation = inspectText({ userId: req.user.id, text: `${title} ${content}`, context: 'advice' });
            if (!moderation.allowed) {
                return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', automated: true, error: moderation.reason });
            }
            const result = await db.query(
                `INSERT INTO advices (title, content, category, author_id) VALUES ($1, $2, $3, $4) RETURNING *`,
                [title, content, category, req.user.id]
            );
            return res.json({ success: true, advice: result.rows[0] });
        } catch (error) {
            console.error('Erro ao criar conselho:', error);
            return res.status(500).json({ success: false, error: 'Erro ao criar conselho' });
        }
    });

    router.get('/notifications', authenticateToken, async (req, res) => {
        try {
            const { limit, cursor } = parsePagination(req.query, 30, 50);
            const result = await db.query(
                `SELECT n.*, u.name AS related_user_name, u.avatar AS related_user_avatar
                 FROM notifications n LEFT JOIN users u ON n.related_user_id = u.id
                 WHERE n.user_id = $1 AND ($2::int IS NULL OR n.id < $2)
                 ORDER BY n.created_at DESC, n.id DESC LIMIT $3`,
                [req.user.id, cursor, limit]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar notificacoes:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar notificacoes' });
        }
    });

    router.put('/notifications/:id/read', authenticateToken, async (req, res) => {
        try {
            const notificationId = parsePositiveIntId(req.params.id);
            if (!notificationId) return res.status(400).json({ success: false, error: 'ID invalido' });
            await db.query(`UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2`, [notificationId, req.user.id]);
            return res.json({ success: true, message: 'Notificacao marcada como lida' });
        } catch (error) {
            console.error('Erro ao marcar notificacao:', error);
            return res.status(500).json({ success: false, error: 'Erro ao marcar notificacao' });
        }
    });

    router.get('/updates', authenticateToken, async (req, res) => {
        try {
            const since = req.query.since || new Date(0).toISOString();
            const notifications = await db.query(
                `SELECT * FROM notifications WHERE user_id = $1 AND created_at > $2 ORDER BY created_at DESC LIMIT 30`,
                [req.user.id, since]
            );
            return res.json({
                success: true,
                updates: { likes: [], comments: [], notifications: notifications.rows, hasUpdates: notifications.rows.length > 0 }
            });
        } catch (error) {
            console.error('Erro ao buscar atualizacoes:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar atualizacoes' });
        }
    });

    return router;
}

module.exports = { createSocialLegacyRoutes };
