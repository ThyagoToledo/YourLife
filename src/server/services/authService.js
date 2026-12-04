'use strict';

const crypto = require('node:crypto');
const { hashPasswordScrypt, buildDefaultAvatarUrl } = require('../middleware/auth');
const { extractRequestAuditMeta } = require('../config/security');
const { withTransaction } = require('../config/dbAdapter');

async function registerUserWithConsents({ db, jwtSecret, req, data, termsVersion, privacyVersion }) {
    const normalizedEmail = data.email.toLowerCase();
    const existing = await db.query(`SELECT id FROM users WHERE lower(email) = $1 LIMIT 1`, [normalizedEmail]);
    if (existing.rows.length > 0) {
        return { ok: false, status: 400, error: 'Email ja cadastrado' };
    }

    const hashedPassword = hashPasswordScrypt(data.password);
    const defaultAvatar = buildDefaultAvatarUrl(data.name);
    const { ipHash, userAgent } = extractRequestAuditMeta(req, jwtSecret);

    const user = await withTransaction(db, async (tx) => {
        const result = await tx.query(
            `WITH new_user AS (
                INSERT INTO users (name, email, password, avatar, age_confirmed_at, session_version)
                VALUES ($1, $2, $3, $4, NOW(), 1)
                RETURNING id, name, email, avatar, bio, created_at, session_version
             ), consent_rows AS (
                INSERT INTO user_consents (id, user_id, purpose, document_type, document_version, granted, ip_hash, user_agent)
                SELECT consent.id, new_user.id, consent.purpose, consent.document_type, consent.document_version, consent.granted, $11, $12
                FROM new_user
                CROSS JOIN (VALUES
                    ($5::uuid, 'terms_acceptance', 'terms', $8, TRUE),
                    ($6::uuid, 'privacy_acknowledgement', 'privacy', $9, TRUE),
                    ($7::uuid, 'marketing', NULL, NULL, $10)
                ) AS consent(id, purpose, document_type, document_version, granted)
                RETURNING user_id
             )
             SELECT new_user.* FROM new_user CROSS JOIN (SELECT COUNT(*) FROM consent_rows) recorded`,
            [
                data.name,
                normalizedEmail,
                hashedPassword,
                defaultAvatar,
                crypto.randomUUID(),
                crypto.randomUUID(),
                crypto.randomUUID(),
                termsVersion,
                privacyVersion,
                data.marketingConsent === true,
                ipHash,
                userAgent
            ]
        );
        return result.rows[0];
    });

    return { ok: true, user };
}

async function consumePasswordResetToken({ db, token, newPassword }) {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const nextHash = hashPasswordScrypt(newPassword);

    return withTransaction(db, async (tx) => {
        const found = await tx.query(
            `SELECT id, user_id FROM password_reset_tokens
             WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
             LIMIT 1 FOR UPDATE`,
            [tokenHash]
        );
        const row = found.rows[0];
        if (!row) return { ok: false, error: 'Token expirado ou invalido' };

        await tx.query(
            `UPDATE users SET password = $1, session_version = session_version + 1 WHERE id = $2`,
            [nextHash, row.user_id]
        );
        await tx.query(`UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1`, [row.id]);
        return { ok: true };
    });
}

module.exports = {
    registerUserWithConsents,
    consumePasswordResetToken
};
