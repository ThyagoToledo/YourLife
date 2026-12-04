'use strict';

const { verifyPasswordCompatible } = require('../middleware/auth');
const { withTransaction } = require('../config/dbAdapter');
const { deleteBlobSafely } = require('./mediaService');
const { sendAccountDeletedEmail } = require('./mailService');

async function validateDeletionPreconditions({ db, userId, password, confirmationText }) {
    if (String(confirmationText || '').trim().toUpperCase() !== 'EXCLUIR') {
        return { ok: false, status: 400, code: 'CONFIRMATION_REQUIRED', error: 'Digite EXCLUIR para confirmar a exclusao da conta' };
    }
    if (!password) {
        return { ok: false, status: 400, code: 'PASSWORD_REQUIRED', error: 'Informe sua senha atual para excluir a conta' };
    }

    const userResult = await db.query(
        `SELECT id, name, email, password, avatar, cover_image, is_admin, platform_role, is_bot
         FROM users WHERE id = $1 LIMIT 1`,
        [userId]
    );
    const user = userResult.rows[0];
    if (!user || user.is_bot) {
        return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: 'Conta nao encontrada' };
    }
    if (user.platform_role === 'admin' || user.is_admin) {
        return { ok: false, status: 403, code: 'ADMIN_PROTECTED', error: 'A conta de administrador principal deve transferir o cargo antes da exclusao' };
    }
    if (!(await verifyPasswordCompatible(password, user.password))) {
        return { ok: false, status: 401, code: 'INVALID_PASSWORD', error: 'Senha atual incorreta' };
    }

    const ownedCommunities = await db.query(
        `SELECT c.id, c.name,
                (SELECT COUNT(*)::int FROM community_members cm WHERE cm.community_id = c.id AND cm.user_id <> $1) AS other_members
         FROM communities c WHERE c.owner_id = $1`,
        [userId]
    );
    const blocking = ownedCommunities.rows.filter((c) => Number(c.other_members) > 0);
    if (blocking.length > 0) {
        return {
            ok: false,
            status: 409,
            code: 'OWNED_COMMUNITIES_ACTIVE',
            error: `Transfira a posse das comunidades ativas antes de excluir sua conta (${blocking[0].name})`
        };
    }

    return { ok: true, user, soloCommunities: ownedCommunities.rows };
}

async function collectUserMediaUrls(db, user) {
    const mediaRows = await db.query(`SELECT public_url, private_url FROM media_assets WHERE owner_id = $1`, [user.id]);
    const urls = new Set([user.avatar, user.cover_image].filter(Boolean));
    for (const row of mediaRows.rows) {
        if (row.public_url) urls.add(row.public_url);
        if (row.private_url) urls.add(row.private_url);
    }
    return [...urls];
}

async function purgeUserRecordsInTransaction(tx, userId, soloCommunities) {
    for (const community of soloCommunities) {
        await tx.query(`DELETE FROM communities WHERE id = $1`, [community.id]);
    }
    const deleteStatements = [
        [`DELETE FROM posts WHERE user_id = $1`, [userId]],
        [`DELETE FROM comments WHERE user_id = $1`, [userId]],
        [`DELETE FROM likes WHERE user_id = $1`, [userId]],
        [`DELETE FROM followers WHERE follower_id = $1 OR following_id = $1`, [userId]],
        [`DELETE FROM messages WHERE from_user_id = $1 OR to_user_id = $1`, [userId]],
        [`DELETE FROM notifications WHERE user_id = $1 OR related_user_id = $1`, [userId]],
        [`DELETE FROM advices WHERE author_id = $1`, [userId]],
        [`DELETE FROM user_interests WHERE user_id = $1`, [userId]],
        [`DELETE FROM user_consents WHERE user_id = $1`, [userId]],
        [`DELETE FROM user_settings WHERE user_id = $1`, [userId]],
        [`DELETE FROM user_blocks WHERE blocker_id = $1 OR blocked_id = $1`, [userId]],
        [`DELETE FROM media_assets WHERE owner_id = $1`, [userId]],
        [`DELETE FROM users WHERE id = $1`, [userId]]
    ];
    for (const [sqlText, params] of deleteStatements) {
        await tx.query(sqlText, params);
    }
}

async function executeSelfAccountDeletion({ db, userId, password, confirmationText }) {
    const precheck = await validateDeletionPreconditions({ db, userId, password, confirmationText });
    if (!precheck.ok) return precheck;

    const urlsToDelete = await collectUserMediaUrls(db, precheck.user);
    await withTransaction(db, (tx) => purgeUserRecordsInTransaction(tx, userId, precheck.soloCommunities));

    // Limpa blobs em lote apos commit e dispara confirmacao sem bloquear a resposta em caso de lentidao SMTP.
    await deleteBlobSafely(urlsToDelete);
    sendAccountDeletedEmail({ to: precheck.user.email, name: precheck.user.name }).catch(() => {});
    return { ok: true };
}

module.exports = {
    validateDeletionPreconditions,
    collectUserMediaUrls,
    purgeUserRecordsInTransaction,
    executeSelfAccountDeletion
};
