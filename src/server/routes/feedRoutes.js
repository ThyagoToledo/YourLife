'use strict';

const express = require('express');
const { z } = require('zod');
const { parsePagination, parsePositiveIntId, isValidUuid } = require('../config/dbAdapter');
const { inspectText, recordBotModeration } = require('../services/moderatorBot');
const { deleteBlobSafely } = require('../services/mediaService');
const { isBlockedBetween } = require('../services/relationshipService');

const MAX_POST_LENGTH = 5000;
const MAX_COMMENT_LENGTH = 2000;

const createPostSchema = z.object({
    content: z.string().trim().max(MAX_POST_LENGTH).optional().default(''),
    mediaAssetId: z.string().nullable().optional()
});

async function queryVisiblePosts(db, { viewerId, targetUserId = null, cursor = null, limit = 20 }) {
    const result = await db.query(
        `SELECT p.*,
                u.name AS user_name,
                u.avatar AS user_avatar,
                COALESCE(p.image_url, ma.public_url) AS image_url,
                (SELECT COUNT(*)::int FROM likes WHERE post_id = p.id) AS likes_count,
                (SELECT COUNT(*)::int FROM likes WHERE post_id = p.id AND user_id = $1) AS user_liked,
                (SELECT COUNT(*)::int FROM comments WHERE post_id = p.id AND is_hidden = FALSE) AS comments_count
         FROM posts p
         JOIN users u ON p.user_id = u.id
         LEFT JOIN media_assets ma ON ma.id = p.media_asset_id AND ma.status = 'approved'
         WHERE p.is_hidden = FALSE
           AND u.account_status = 'active'
           AND ($2::int IS NULL OR p.user_id = $2)
           AND ($3::int IS NULL OR p.id < $3)
           AND NOT EXISTS (
               SELECT 1 FROM user_blocks b
               WHERE (b.blocker_id = $1 AND b.blocked_id = p.user_id)
                  OR (b.blocker_id = p.user_id AND b.blocked_id = $1)
           )
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT $4`,
        [viewerId, targetUserId, cursor, limit]
    );
    return result.rows;
}

async function resolvePostAccessible(db, postId, viewerId) {
    const found = await db.query(
        `SELECT p.id, p.user_id, p.is_hidden FROM posts p JOIN users u ON u.id = p.user_id
         WHERE p.id = $1 AND u.account_status = 'active' LIMIT 1`,
        [postId]
    );
    const post = found.rows[0];
    if (!post || post.is_hidden) return { ok: false, status: 404, error: 'Publicacao nao encontrada' };
    if (await isBlockedBetween(db, viewerId, post.user_id)) {
        return { ok: false, status: 403, error: 'Acesso negado por bloqueio entre usuarios' };
    }
    return { ok: true, post };
}

async function createPostWithMedia({ db, userId, content, mediaAssetId }) {
    let imageUrl = null;
    if (mediaAssetId) {
        if (!isValidUuid(mediaAssetId)) {
            return { ok: false, status: 400, error: 'Identificador de midia invalido' };
        }
        const asset = await db.query(
            `SELECT id, public_url FROM media_assets WHERE id = $1 AND owner_id = $2 AND purpose = 'post' AND status = 'approved'`,
            [mediaAssetId, userId]
        );
        if (!asset.rows[0]) return { ok: false, status: 409, error: 'A imagem ainda nao foi aprovada' };
        imageUrl = asset.rows[0].public_url;
    }

    const result = await db.query(
        `INSERT INTO posts (user_id, content, media_asset_id, image_url) VALUES ($1, $2, $3, $4) RETURNING *`,
        [userId, content, mediaAssetId, imageUrl]
    );
    const userResult = await db.query(`SELECT name, avatar FROM users WHERE id = $1`, [userId]);
    const user = userResult.rows[0] || { name: 'Usuario', avatar: null };
    return {
        ok: true,
        post: {
            ...result.rows[0],
            user_name: user.name,
            user_avatar: user.avatar,
            likes_count: 0,
            user_liked: 0,
            comments_count: 0
        }
    };
}

function createFeedRoutes({ db, authenticateToken, writeLimiter }) {
    const router = express.Router();

    router.get('/feed', authenticateToken, async (req, res) => {
        try {
            const { limit, cursor } = parsePagination(req.query, 20, 30);
            const rows = await queryVisiblePosts(db, { viewerId: req.user.id, cursor, limit });
            return res.json(rows);
        } catch (error) {
            console.error('Erro ao buscar feed:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar feed' });
        }
    });

    router.get('/users/:id/posts', authenticateToken, async (req, res) => {
        try {
            const targetId = parsePositiveIntId(req.params.id);
            if (!targetId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const { limit, cursor } = parsePagination(req.query, 30, 30);
            const rows = await queryVisiblePosts(db, { viewerId: req.user.id, targetUserId: targetId, cursor, limit });
            return res.json(rows);
        } catch (error) {
            console.error('Erro ao buscar posts do usuario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar postagens' });
        }
    });

    router.post('/posts', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const parsed = createPostSchema.safeParse(req.body || {});
            if (!parsed.success) return res.status(400).json({ success: false, error: 'Conteudo invalido' });
            const { content, mediaAssetId } = parsed.data;
            if (!content && !mediaAssetId) return res.status(400).json({ success: false, error: 'Adicione um texto ou uma imagem' });

            const moderation = inspectText({ userId: req.user.id, text: content, context: 'post' });
            if (!moderation.allowed) {
                await recordBotModeration(db, { targetType: 'user', targetId: req.user.id, action: 'warn', reason: moderation.reason });
                return res.status(moderation.action === 'rate_limit' ? 429 : 400).json({
                    success: false, code: 'MODERATION_BLOCKED', automated: true, error: moderation.reason
                });
            }
            const created = await createPostWithMedia({ db, userId: req.user.id, content, mediaAssetId: mediaAssetId || null });
            if (!created.ok) return res.status(created.status).json({ success: false, error: created.error });
            return res.json({ success: true, post: created.post });
        } catch (error) {
            console.error('Erro ao criar post:', error);
            return res.status(500).json({ success: false, error: 'Erro ao criar post' });
        }
    });

    router.put('/posts/:id', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            const content = String(req.body?.content || '').trim();
            if (!postId || !content || content.length > MAX_POST_LENGTH) {
                return res.status(400).json({ success: false, error: 'Conteudo invalido' });
            }
            const moderation = inspectText({ userId: req.user.id, text: content, context: 'post_edit' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });

            const result = await db.query(
                `UPDATE posts SET content = $1 WHERE id = $2 AND user_id = $3 RETURNING id, user_id, content, created_at`,
                [content, postId, req.user.id]
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Publicacao nao encontrada' });
            return res.json({ success: true, post: result.rows[0] });
        } catch (error) {
            console.error('Erro ao editar publicacao:', error);
            return res.status(500).json({ success: false, error: 'Erro ao editar publicacao' });
        }
    });

    router.delete('/posts/:id', authenticateToken, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            if (!postId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const result = await db.query(
                `DELETE FROM posts WHERE id = $1 AND user_id = $2 RETURNING id, image_url, media_asset_id`,
                [postId, req.user.id]
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Publicacao nao encontrada' });
            if (result.rows[0].image_url) await deleteBlobSafely(result.rows[0].image_url);
            if (result.rows[0].media_asset_id) {
                await db.query(`DELETE FROM media_assets WHERE id = $1 AND owner_id = $2`, [result.rows[0].media_asset_id, req.user.id]);
            }
            return res.status(204).end();
        } catch (error) {
            console.error('Erro ao excluir publicacao:', error);
            return res.status(500).json({ success: false, error: 'Erro ao excluir publicacao' });
        }
    });

    router.post('/posts/:id/like', authenticateToken, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            if (!postId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const access = await resolvePostAccessible(db, postId, req.user.id);
            if (!access.ok) return res.status(access.status).json({ success: false, error: access.error });

            await db.query(`INSERT INTO likes (user_id, post_id) VALUES ($1, $2) ON CONFLICT (user_id, post_id) DO NOTHING`, [req.user.id, postId]);
            if (access.post.user_id !== req.user.id) {
                const userResult = await db.query(`SELECT name FROM users WHERE id = $1`, [req.user.id]);
                await db.query(
                    `INSERT INTO notifications (user_id, type, content, related_user_id) VALUES ($1, 'like', $2, $3)`,
                    [access.post.user_id, `${userResult.rows[0]?.name || 'Alguem'} curtiu seu post`, req.user.id]
                );
            }
            return res.json({ success: true, message: 'Post curtido' });
        } catch (error) {
            console.error('Erro ao curtir post:', error);
            return res.status(500).json({ success: false, error: 'Erro ao curtir post' });
        }
    });

    router.delete('/posts/:id/like', authenticateToken, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            if (!postId) return res.status(400).json({ success: false, error: 'ID invalido' });
            await db.query(`DELETE FROM likes WHERE user_id = $1 AND post_id = $2`, [req.user.id, postId]);
            return res.json({ success: true, message: 'Like removido' });
        } catch (error) {
            console.error('Erro ao descurtir post:', error);
            return res.status(500).json({ success: false, error: 'Erro ao descurtir post' });
        }
    });

    router.get('/posts/:id/comments', authenticateToken, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            if (!postId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const access = await resolvePostAccessible(db, postId, req.user.id);
            if (!access.ok) return res.status(access.status).json({ success: false, error: access.error });

            const { limit, cursor } = parsePagination(req.query, 30, 50);
            const result = await db.query(
                `SELECT c.*, u.name AS user_name, u.avatar AS user_avatar
                 FROM comments c JOIN users u ON c.user_id = u.id
                 WHERE c.post_id = $1 AND c.is_hidden = FALSE AND u.account_status = 'active'
                   AND ($2::int IS NULL OR c.id > $2)
                   AND NOT EXISTS (
                       SELECT 1 FROM user_blocks b
                       WHERE (b.blocker_id = $3 AND b.blocked_id = c.user_id)
                          OR (b.blocker_id = c.user_id AND b.blocked_id = $3)
                   )
                 ORDER BY c.created_at ASC, c.id ASC LIMIT $4`,
                [postId, cursor, req.user.id, limit]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar comentarios:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar comentarios' });
        }
    });

    router.post('/posts/:id/comments', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.id);
            const content = String(req.body?.content || '').trim();
            if (!postId || !content || content.length > MAX_COMMENT_LENGTH) {
                return res.status(400).json({ success: false, error: 'Comentario invalido' });
            }
            const access = await resolvePostAccessible(db, postId, req.user.id);
            if (!access.ok) return res.status(access.status).json({ success: false, error: access.error });

            const moderation = inspectText({ userId: req.user.id, text: content, context: 'comment' });
            if (!moderation.allowed) {
                return res.status(moderation.action === 'rate_limit' ? 429 : 400).json({
                    success: false, code: 'MODERATION_BLOCKED', automated: true, error: moderation.reason
                });
            }
            const result = await db.query(
                `INSERT INTO comments (user_id, post_id, content) VALUES ($1, $2, $3) RETURNING *`,
                [req.user.id, postId, content]
            );
            const userResult = await db.query(`SELECT name, avatar FROM users WHERE id = $1`, [req.user.id]);
            const user = userResult.rows[0] || { name: 'Usuario', avatar: null };
            if (access.post.user_id !== req.user.id) {
                await db.query(
                    `INSERT INTO notifications (user_id, type, content, related_user_id) VALUES ($1, 'comment', $2, $3)`,
                    [access.post.user_id, `${user.name} comentou no seu post`, req.user.id]
                );
            }
            return res.json({ success: true, comment: { ...result.rows[0], user_name: user.name, user_avatar: user.avatar } });
        } catch (error) {
            console.error('Erro ao criar comentario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao criar comentario' });
        }
    });

    router.put('/posts/:postId/comments/:commentId', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.postId);
            const commentId = parsePositiveIntId(req.params.commentId);
            const content = String(req.body?.content || '').trim();
            if (!postId || !commentId || !content || content.length > MAX_COMMENT_LENGTH) {
                return res.status(400).json({ success: false, error: 'Comentario invalido' });
            }
            const moderation = inspectText({ userId: req.user.id, text: content, context: 'comment_edit' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });

            const result = await db.query(
                `UPDATE comments SET content = $1, updated_at = NOW() WHERE id = $2 AND post_id = $3 AND user_id = $4 RETURNING *`,
                [content, commentId, postId, req.user.id]
            );
            if (!result.rows[0]) return res.status(403).json({ success: false, error: 'Sem permissao para editar este comentario' });
            const userResult = await db.query(`SELECT name, avatar FROM users WHERE id = $1`, [req.user.id]);
            const user = userResult.rows[0] || { name: 'Usuario', avatar: null };
            return res.json({ success: true, comment: { ...result.rows[0], user_name: user.name, user_avatar: user.avatar } });
        } catch (error) {
            console.error('Erro ao editar comentario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao editar comentario' });
        }
    });

    router.delete('/posts/:postId/comments/:commentId', authenticateToken, async (req, res) => {
        try {
            const postId = parsePositiveIntId(req.params.postId);
            const commentId = parsePositiveIntId(req.params.commentId);
            if (!postId || !commentId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const result = await db.query(
                `DELETE FROM comments WHERE id = $1 AND post_id = $2 AND user_id = $3 RETURNING id`,
                [commentId, postId, req.user.id]
            );
            if (!result.rows[0]) return res.status(403).json({ success: false, error: 'Sem permissao para excluir este comentario' });
            return res.json({ success: true, message: 'Comentario excluido com sucesso' });
        } catch (error) {
            console.error('Erro ao excluir comentario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao excluir comentario' });
        }
    });

    return router;
}

module.exports = { createFeedRoutes };
