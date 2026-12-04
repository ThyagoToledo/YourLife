'use strict';

const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { put, del, get: getBlob } = require('@vercel/blob');
const { RekognitionClient, DetectModerationLabelsCommand } = require('@aws-sdk/client-rekognition');
const { inspectImageBuffer } = require('./moderatorBot');

const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_PURPOSES = new Set(['avatar', 'cover', 'post', 'message', 'community', 'wallpaper']);
const PUBLIC_PURPOSES = new Set(['avatar', 'cover', 'post', 'community', 'wallpaper']);
// Teto de 3 MB binarios para que payloads JSON base64 (~4 MB) nao excedam os 4,5 MB da Vercel Hobby.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const POLICY_VERSION = '2026-12-lgpd-v3';

function parseDataUrlImage(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([a-zA-Z0-9+/=]+)$/);
    if (!match) return null;
    return { contentType: match[1], buffer: Buffer.from(match[2], 'base64') };
}

function isOfficialVercelBlobUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
        const parsed = new URL(rawUrl);
        return parsed.protocol === 'https:' && parsed.hostname.endsWith('.blob.vercel-storage.com');
    } catch {
        return false;
    }
}

async function classifyWithOptionalRekognition(buffer) {
    if (!process.env.AWS_REGION || !process.env.AWS_ACCESS_KEY_ID) {
        return { status: 'approved', labels: [] };
    }
    const client = new RekognitionClient({ region: process.env.AWS_REGION });
    const response = await client.send(new DetectModerationLabelsCommand({
        Image: { Bytes: buffer },
        MinConfidence: Number(process.env.MODERATION_MIN_CONFIDENCE || 80)
    }));
    const labels = (response.ModerationLabels || []).map((label) => ({
        name: label.Name,
        parentName: label.ParentName,
        confidence: label.Confidence
    }));
    const deniedNames = (process.env.MODERATION_DENY_LABELS || 'Explicit Nudity,Sexual Activity,Graphic Male Nudity,Graphic Female Nudity')
        .split(',').map((item) => item.trim());
    const rejected = labels.some((label) => deniedNames.includes(label.name));
    return { status: rejected ? 'rejected' : 'approved', labels };
}

async function validateAndClassifyImage({ purpose, contentType, buffer }) {
    if (!ALLOWED_PURPOSES.has(purpose)) {
        return { errorStatus: 400, code: 'INVALID_PURPOSE', error: 'Finalidade de midia invalida' };
    }
    if (!ALLOWED_IMAGE_TYPES.has(contentType)) {
        return { errorStatus: 415, code: 'UNSUPPORTED_IMAGE', error: 'Use apenas JPEG, PNG ou WebP estatico' };
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) {
        return { errorStatus: 413, code: 'IMAGE_TOO_LARGE', error: 'A imagem deve ter no maximo 3 MB' };
    }
    const magicCheck = inspectImageBuffer(buffer, contentType);
    if (!magicCheck.valid) {
        return { errorStatus: 415, code: 'INVALID_IMAGE_BYTES', error: magicCheck.reason };
    }
    const classification = await classifyWithOptionalRekognition(buffer);
    if (classification.status === 'rejected') {
        return { errorStatus: 422, code: 'IMAGE_MODERATION_REJECTED', error: 'Imagem recusada pela moderacao automatica' };
    }
    if (!process.env.BLOB_READ_WRITE_TOKEN) {
        return { errorStatus: 503, code: 'STORAGE_UNCONFIGURED', error: 'Armazenamento de imagens indisponivel no momento' };
    }
    return { ok: true, labels: classification.labels };
}

function buildBlobPath({ purpose, ownerId, assetId, contentType }) {
    const ext = contentType === 'image/jpeg' ? 'jpg' : contentType.split('/')[1];
    const scope = PUBLIC_PURPOSES.has(purpose) ? 'public' : 'private';
    return `${scope}/${purpose}/u-${ownerId}/${assetId}.${ext}`;
}

async function deleteBlobSafely(blobUrlOrList) {
    if (!process.env.BLOB_READ_WRITE_TOKEN) return;
    const urls = (Array.isArray(blobUrlOrList) ? blobUrlOrList : [blobUrlOrList]).filter(isOfficialVercelBlobUrl);
    if (urls.length === 0) return;
    try {
        await del(urls);
    } catch (error) {
        console.warn('Falha ao remover blob antigo:', error.message);
    }
}

async function uploadImageToBlobAndDb({ db, assetId = null, ownerId, purpose, fileName, contentType, buffer, contextId = null }) {
    const validation = await validateAndClassifyImage({ purpose, contentType, buffer });
    if (!validation.ok) return validation;

    const finalId = assetId || crypto.randomUUID();
    const pathname = buildBlobPath({ purpose, ownerId, assetId: finalId, contentType });
    const isPublic = PUBLIC_PURPOSES.has(purpose);

    // Padrao GotaFiel: grava no Vercel Blob com sufixo aleatorio e persiste apenas a URL no Neon.
    const blob = await put(pathname, buffer, {
        access: isPublic ? 'public' : 'private',
        contentType,
        addRandomSuffix: true
    });

    try {
        await db.query(
            `INSERT INTO media_assets (id, owner_id, purpose, context_id, original_name, mime_type, byte_size, private_url, public_url, status, moderation_labels, policy_version)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'approved', $10::jsonb, $11)
             ON CONFLICT (id) DO UPDATE SET
                byte_size = EXCLUDED.byte_size,
                private_url = EXCLUDED.private_url,
                public_url = EXCLUDED.public_url,
                status = 'approved',
                moderation_labels = EXCLUDED.moderation_labels,
                updated_at = NOW()`,
            [
                finalId, ownerId, purpose, contextId,
                String(fileName || 'imagem').slice(0, 180), contentType, buffer.length,
                isPublic ? null : blob.url, isPublic ? blob.url : null,
                JSON.stringify(validation.labels), POLICY_VERSION
            ]
        );
    } catch (error) {
        await deleteBlobSafely(blob.url);
        throw error;
    }

    return {
        id: finalId,
        status: 'approved',
        url: isPublic ? blob.url : `/api/v2/media/${finalId}/content`,
        publicUrl: isPublic ? blob.url : null
    };
}

async function streamPrivateMedia({ db, assetId, requesterId, res }) {
    const result = await db.query(
        `SELECT ma.* FROM media_assets ma
         WHERE ma.id = $1 AND ma.status = 'approved' AND (
            ma.owner_id = $2 OR EXISTS (
                SELECT 1 FROM message_attachments a
                JOIN chat_messages m ON m.id = a.message_id
                JOIN conversation_members cm ON cm.conversation_id = m.conversation_id
                WHERE a.asset_id = ma.id AND cm.user_id = $2 AND cm.left_at IS NULL
            ) OR EXISTS (SELECT 1 FROM posts p WHERE p.media_asset_id = ma.id AND p.is_hidden = FALSE)
         )`,
        [assetId, requesterId]
    );
    const media = result.rows[0];
    if (!media) return { found: false };
    if (media.public_url) {
        res.redirect(302, media.public_url);
        return { found: true, streamed: true };
    }
    const blob = await getBlob(media.private_url, { access: 'private' });
    if (!blob || !blob.stream) return { found: false };
    res.setHeader('Content-Type', media.mime_type || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=300');
    Readable.fromWeb(blob.stream).pipe(res);
    return { found: true, streamed: true };
}

module.exports = {
    ALLOWED_IMAGE_TYPES,
    ALLOWED_PURPOSES,
    MAX_IMAGE_BYTES,
    POLICY_VERSION,
    parseDataUrlImage,
    isOfficialVercelBlobUrl,
    deleteBlobSafely,
    uploadImageToBlobAndDb,
    streamPrivateMedia
};
