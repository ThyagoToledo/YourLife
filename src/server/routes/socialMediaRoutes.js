'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { isValidUuid, withTransaction } = require('../config/dbAdapter');
const {
    ALLOWED_IMAGE_TYPES,
    MAX_IMAGE_BYTES,
    parseDataUrlImage,
    deleteBlobSafely,
    uploadImageToBlobAndDb,
    streamPrivateMedia
} = require('../services/mediaService');
const { inspectText } = require('../services/moderatorBot');

function registerSocialMediaRoutes(router, { db, query, writeLimiter }) {
    const limitGuard = writeLimiter || ((req, res, next) => next());

    // Coexiste com /media/uploads + PUT /media/:id/content: /media/upload atende ao fluxo estilo GotaFiel em chamada unica.
    router.post('/media/upload', limitGuard, async (req, res, next) => {
        try {
            const { purpose, fileName = 'imagem.webp', dataUrl, contextId = null } = req.body || {};
            const parsed = parseDataUrlImage(dataUrl);
            if (!parsed) {
                return res.status(400).json({ success: false, code: 'INVALID_IMAGE_DATAURL', error: 'Formato de imagem invalido' });
            }
            const uploaded = await uploadImageToBlobAndDb({
                db,
                ownerId: req.user.id,
                purpose,
                fileName,
                contentType: parsed.contentType,
                buffer: parsed.buffer,
                contextId
            });
            if (uploaded.errorStatus) {
                return res.status(uploaded.errorStatus).json({ success: false, code: uploaded.code, error: uploaded.error });
            }
            return res.status(201).json(uploaded);
        } catch (error) {
            return next(error);
        }
    });

    router.post('/media/uploads', limitGuard, async (req, res, next) => {
        try {
            const { purpose, fileName, contentType, contextId = null } = req.body || {};
            if (!['avatar', 'cover', 'post', 'message', 'community', 'wallpaper'].includes(purpose)) {
                return res.status(400).json({ success: false, code: 'INVALID_PURPOSE', error: 'Finalidade de midia invalida' });
            }
            if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
                return res.status(415).json({ success: false, code: 'UNSUPPORTED_IMAGE', error: 'Use JPEG, PNG ou WebP estatico' });
            }
            const id = crypto.randomUUID();
            await query(
                `INSERT INTO media_assets (id, owner_id, purpose, context_id, original_name, mime_type, status, policy_version)
                 VALUES ($1, $2, $3, $4, $5, $6, 'pending', '2026-12-lgpd-v3')`,
                [id, req.user.id, purpose, contextId, String(fileName || 'imagem').slice(0, 180), contentType]
            );
            return res.status(201).json({ id, uploadUrl: `/api/v2/media/${id}/content`, maxBytes: MAX_IMAGE_BYTES });
        } catch (error) {
            return next(error);
        }
    });

    router.put('/media/:id/content', limitGuard, express.raw({ type: [...ALLOWED_IMAGE_TYPES], limit: MAX_IMAGE_BYTES }), async (req, res, next) => {
        if (!isValidUuid(req.params.id)) {
            return res.status(400).json({ success: false, code: 'INVALID_MEDIA_ID', error: 'Identificador de midia invalido' });
        }
        try {
            const outcome = await withTransaction(db, async (tx) => {
                const mediaResult = await tx.query(
                    `SELECT * FROM media_assets WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
                    [req.params.id, req.user.id]
                );
                const media = mediaResult.rows[0];
                if (!media) return { status: 404, body: { success: false, code: 'MEDIA_NOT_FOUND', error: 'Midia nao encontrada' } };
                if (media.status !== 'pending') return { status: 409, body: { success: false, code: 'MEDIA_ALREADY_PROCESSED', error: 'Upload ja processado' } };

                const uploaded = await uploadImageToBlobAndDb({
                    db: tx,
                    assetId: media.id,
                    ownerId: req.user.id,
                    purpose: media.purpose,
                    fileName: media.original_name,
                    contentType: req.headers['content-type'],
                    buffer: req.body,
                    contextId: media.context_id
                });
                if (uploaded.errorStatus) {
                    await tx.query(`UPDATE media_assets SET status = 'rejected', updated_at = NOW() WHERE id = $1`, [media.id]);
                    return { status: uploaded.errorStatus, body: { success: false, code: uploaded.code, error: uploaded.error } };
                }
                return { status: 200, body: uploaded };
            });
            return res.status(outcome.status).json(outcome.body);
        } catch (error) {
            await query(`UPDATE media_assets SET status = 'failed', updated_at = NOW() WHERE id = $1 AND owner_id = $2`, [req.params.id, req.user.id]).catch(() => {});
            return next(error);
        }
    });

    router.get('/media/:id', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'ID invalido' });
        try {
            const result = await query(
                `SELECT id, purpose, original_name AS "fileName", mime_type AS "contentType", byte_size AS "byteSize",
                        status, public_url AS "publicUrl", created_at AS "createdAt"
                 FROM media_assets WHERE id = $1 AND owner_id = $2`,
                [req.params.id, req.user.id]
            );
            if (!result.rows[0]) return res.status(404).json({ success: false, error: 'Midia nao encontrada' });
            return res.json(result.rows[0]);
        } catch (error) {
            return next(error);
        }
    });

    router.get('/media/:id/content', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'ID invalido' });
        try {
            const streamed = await streamPrivateMedia({ db, assetId: req.params.id, requesterId: req.user.id, res });
            if (!streamed.found) return res.status(404).json({ success: false, error: 'Midia nao encontrada' });
            return undefined;
        } catch (error) {
            return next(error);
        }
    });

    router.patch('/profile/media', limitGuard, async (req, res, next) => {
        try {
            const { avatarAssetId, coverAssetId } = req.body || {};
            const currentRes = await query(`SELECT avatar, cover_image, avatar_asset_id, cover_asset_id FROM users WHERE id = $1`, [req.user.id]);
            const current = currentRes.rows[0] || {};

            for (const [field, assetId, purpose, assetCol] of [
                ['avatar', avatarAssetId, 'avatar', 'avatar_asset_id'],
                ['cover_image', coverAssetId, 'cover', 'cover_asset_id']
            ]) {
                if (assetId === undefined) continue;
                const oldUrl = current[field];
                const oldAssetId = current[assetCol];
                if (assetId === null) {
                    await query(`UPDATE users SET ${field} = NULL, ${assetCol} = NULL WHERE id = $1`, [req.user.id]);
                    await deleteBlobSafely(oldUrl);
                    if (oldAssetId) await query(`DELETE FROM media_assets WHERE id = $1 AND owner_id = $2`, [oldAssetId, req.user.id]).catch(() => {});
                    continue;
                }
                if (!isValidUuid(assetId)) return res.status(400).json({ success: false, error: 'Asset ID invalido' });
                const assetResult = await query(
                    `SELECT id, public_url FROM media_assets WHERE id = $1 AND owner_id = $2 AND purpose = $3 AND status = 'approved'`,
                    [assetId, req.user.id, purpose]
                );
                if (!assetResult.rows[0]) return res.status(409).json({ success: false, code: 'MEDIA_NOT_APPROVED', error: 'A imagem ainda nao foi aprovada' });
                await query(`UPDATE users SET ${field} = $2, ${assetCol} = $3 WHERE id = $1`, [req.user.id, assetResult.rows[0].public_url, assetId]);
                if (oldUrl && oldUrl !== assetResult.rows[0].public_url) await deleteBlobSafely(oldUrl);
                if (oldAssetId && oldAssetId !== assetId) {
                    await query(`DELETE FROM media_assets WHERE id = $1 AND owner_id = $2`, [oldAssetId, req.user.id]).catch(() => {});
                }
            }
            const result = await query(`SELECT id, name, avatar, cover_image FROM users WHERE id = $1`, [req.user.id]);
            return res.json(result.rows[0]);
        } catch (error) {
            return next(error);
        }
    });

    router.post('/moderation/check-text', (req, res) => {
        return res.json(inspectText({
            userId: req.user.id,
            text: String(req.body?.text || ''),
            context: String(req.body?.context || 'preview')
        }));
    });
}

module.exports = { registerSocialMediaRoutes };
