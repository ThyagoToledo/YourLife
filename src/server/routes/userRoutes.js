'use strict';

const express = require('express');
const { z } = require('zod');
const {
    hashPasswordScrypt,
    verifyPasswordCompatible,
    buildDefaultAvatarUrl,
    clearSessionCookie,
    signAuthToken,
    setSessionCookie
} = require('../middleware/auth');
const { parsePositiveIntId } = require('../config/dbAdapter');
const { inspectText } = require('../services/moderatorBot');
const { deleteBlobSafely, isOfficialVercelBlobUrl } = require('../services/mediaService');
const { executeSelfAccountDeletion } = require('../services/accountDeletionService');

const updateProfileSchema = z.object({
    name: z.string().trim().min(2).max(80).optional(),
    bio: z.string().trim().max(400).nullable().optional(),
    avatar: z.string().trim().max(500).nullable().optional(),
    cover_image: z.string().trim().max(500).nullable().optional(),
    interests: z.array(z.string().trim().min(1).max(40)).max(20).optional()
});

function isSafeHttpsUrl(rawUrl) {
    if (rawUrl === null || rawUrl === undefined || rawUrl === '') return true;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:';
    } catch {
        return false;
    }
}

async function cleanupReplacedProfileMedia({ db, userId, current, nextAvatar, nextCover }) {
    if (nextAvatar !== undefined && current.avatar && current.avatar !== nextAvatar && isOfficialVercelBlobUrl(current.avatar)) {
        await deleteBlobSafely(current.avatar);
        if (current.avatar_asset_id) {
            await db.query(`DELETE FROM media_assets WHERE id = $1 AND owner_id = $2`, [current.avatar_asset_id, userId]).catch(() => {});
        }
    }
    if (nextCover !== undefined && current.cover_image && current.cover_image !== nextCover && isOfficialVercelBlobUrl(current.cover_image)) {
        await deleteBlobSafely(current.cover_image);
        if (current.cover_asset_id) {
            await db.query(`DELETE FROM media_assets WHERE id = $1 AND owner_id = $2`, [current.cover_asset_id, userId]).catch(() => {});
        }
    }
}

async function applyProfileUpdate({ db, userId, payload }) {
    const currentResult = await db.query(
        `SELECT name, bio, avatar, cover_image, avatar_asset_id, cover_asset_id FROM users WHERE id = $1 LIMIT 1`,
        [userId]
    );
    const current = currentResult.rows[0];
    if (!current) return { ok: false, status: 404, error: 'Usuario nao encontrado' };

    const { name, bio, avatar, cover_image, interests } = payload;
    await db.query(
        `UPDATE users SET name = $2, bio = $3, avatar = $4, cover_image = $5 WHERE id = $1`,
        [
            userId,
            name === undefined ? current.name : name,
            bio === undefined ? current.bio : bio,
            avatar === undefined ? current.avatar : avatar,
            cover_image === undefined ? current.cover_image : cover_image
        ]
    );
    await cleanupReplacedProfileMedia({ db, userId, current, nextAvatar: avatar, nextCover: cover_image });

    if (interests && Array.isArray(interests)) {
        await db.query(`DELETE FROM user_interests WHERE user_id = $1`, [userId]);
        const cleanInterests = interests.map((item) => item.trim()).filter(Boolean);
        if (cleanInterests.length > 0) {
            await db.query(
                `INSERT INTO user_interests (user_id, interest) SELECT $1, unnest($2::text[])`,
                [userId, cleanInterests]
            );
        }
    }

    const updated = await db.query(
        `SELECT id, name, email, avatar, bio, cover_image, created_at FROM users WHERE id = $1`,
        [userId]
    );
    return { ok: true, user: updated.rows[0] };
}

function createUserRoutes({ db, jwtSecret, authenticateToken, writeLimiter }) {
    const router = express.Router();

    router.get('/users/me', authenticateToken, async (req, res) => {
        try {
            const result = await db.query(
                `SELECT id, name, email, avatar, bio, cover_image, is_admin AS "isAdmin",
                        platform_role AS "platformRole", account_status AS "accountStatus", created_at
                 FROM users WHERE id = $1 LIMIT 1`,
                [req.user.id]
            );
            if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Usuario nao encontrado' });
            const user = result.rows[0];
            if (!user.avatar) user.avatar = buildDefaultAvatarUrl(user.name);
            const interestsResult = await db.query(`SELECT interest FROM user_interests WHERE user_id = $1`, [req.user.id]);
            user.interests = interestsResult.rows.map((row) => row.interest);
            return res.json(user);
        } catch (error) {
            console.error('Erro ao buscar perfil:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar perfil' });
        }
    });

    router.put('/users/me', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const parsed = updateProfileSchema.safeParse(req.body);
            if (!parsed.success) {
                return res.status(400).json({ success: false, error: parsed.error.issues[0]?.message || 'Dados invalidos' });
            }
            const data = parsed.data;
            // Aceita URLs https:// (para retrocompatibilidade com app Android), bloqueando javascript:/data:/http:.
            if (!isSafeHttpsUrl(data.avatar) || !isSafeHttpsUrl(data.cover_image)) {
                return res.status(400).json({ success: false, error: 'URL de imagem deve utilizar HTTPS valido' });
            }
            const modCheck = inspectText({ userId: req.user.id, text: `${data.name || ''} ${data.bio || ''}`, context: 'profile' });
            if (!modCheck.allowed) {
                return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: modCheck.reason });
            }
            const updated = await applyProfileUpdate({ db, userId: req.user.id, payload: data });
            if (!updated.ok) return res.status(updated.status).json({ success: false, error: updated.error });
            return res.json({ success: true, user: updated.user });
        } catch (error) {
            console.error('Erro ao atualizar perfil:', error);
            return res.status(500).json({ success: false, error: 'Erro ao atualizar perfil' });
        }
    });

    router.put('/users/me/password', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const currentPassword = String(req.body?.currentPassword || '');
            const newPassword = String(req.body?.newPassword || '');
            if (!currentPassword || newPassword.length < 6 || newPassword.length > 128) {
                return res.status(400).json({ success: false, error: 'Informe a senha atual e uma nova senha com ao menos 6 caracteres' });
            }
            const userResult = await db.query(`SELECT id, email, password FROM users WHERE id = $1 LIMIT 1`, [req.user.id]);
            const user = userResult.rows[0];
            if (!user || !(await verifyPasswordCompatible(currentPassword, user.password))) {
                return res.status(401).json({ success: false, error: 'Senha atual incorreta' });
            }
            const nextHash = hashPasswordScrypt(newPassword);
            const updated = await db.query(
                `UPDATE users SET password = $1, session_version = session_version + 1 WHERE id = $2 RETURNING id, email, session_version`,
                [nextHash, req.user.id]
            );
            const newToken = signAuthToken(updated.rows[0], jwtSecret);
            setSessionCookie(res, newToken);
            return res.json({ success: true, token: newToken, message: 'Senha atualizada com sucesso' });
        } catch (error) {
            console.error('Erro ao alterar senha:', error);
            return res.status(500).json({ success: false, error: 'Erro ao alterar senha' });
        }
    });

    router.delete('/users/me', authenticateToken, writeLimiter, async (req, res) => {
        try {
            const result = await executeSelfAccountDeletion({
                db,
                userId: req.user.id,
                password: req.body?.password,
                confirmationText: req.body?.confirmationText
            });
            if (!result.ok) {
                return res.status(result.status).json({ success: false, code: result.code, error: result.error });
            }
            clearSessionCookie(res);
            return res.json({ success: true, message: 'Conta excluida permanentemente' });
        } catch (error) {
            console.error('Erro ao excluir conta:', error);
            return res.status(500).json({ success: false, error: 'Erro ao excluir conta' });
        }
    });

    router.get('/users/search/:query', authenticateToken, async (req, res) => {
        try {
            const rawQuery = String(req.params.query || '').trim().slice(0, 80);
            if (!rawQuery) return res.json([]);
            const pattern = `%${rawQuery}%`;
            // Privacy by default (LGPD): retorna string vazia em email para manter contrato nao-nulo do Android sem vazar dados.
            const result = await db.query(
                `SELECT id, name, '' AS email, avatar, bio
                 FROM users u
                 WHERE u.name ILIKE $1
                   AND u.id <> $2
                   AND u.is_bot = FALSE
                   AND u.account_status = 'active'
                   AND NOT EXISTS (
                       SELECT 1 FROM user_blocks b
                       WHERE (b.blocker_id = $2 AND b.blocked_id = u.id)
                          OR (b.blocker_id = u.id AND b.blocked_id = $2)
                   )
                 LIMIT 20`,
                [pattern, req.user.id]
            );
            return res.json(result.rows);
        } catch (error) {
            console.error('Erro ao buscar usuarios:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar usuarios' });
        }
    });

    router.get('/users/:id', authenticateToken, async (req, res) => {
        try {
            const userId = parsePositiveIntId(req.params.id);
            if (!userId) return res.status(400).json({ success: false, error: 'ID invalido' });
            const result = await db.query(
                `SELECT id, name,
                        CASE WHEN id = $2 THEN email ELSE '' END AS email,
                        avatar, bio, cover_image, created_at
                 FROM users u
                 WHERE u.id = $1 AND u.is_bot = FALSE AND u.account_status = 'active'
                   AND NOT EXISTS (
                       SELECT 1 FROM user_blocks b
                       WHERE (b.blocker_id = $2 AND b.blocked_id = u.id)
                          OR (b.blocker_id = u.id AND b.blocked_id = $2)
                   )
                 LIMIT 1`,
                [userId, req.user.id]
            );
            if (result.rows.length === 0) return res.status(404).json({ success: false, error: 'Usuario nao encontrado' });
            const user = result.rows[0];
            const interestsResult = await db.query(`SELECT interest FROM user_interests WHERE user_id = $1`, [userId]);
            user.interests = interestsResult.rows.map((row) => row.interest);
            return res.json(user);
        } catch (error) {
            console.error('Erro ao buscar usuario:', error);
            return res.status(500).json({ success: false, error: 'Erro ao buscar usuario' });
        }
    });

    return router;
}

module.exports = { createUserRoutes, isSafeHttpsUrl };
