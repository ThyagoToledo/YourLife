'use strict';

async function isBlockedBetween(db, userA, userB) {
    const result = await db.query(
        `SELECT 1 FROM user_blocks
         WHERE (blocker_id = $1 AND blocked_id = $2)
            OR (blocker_id = $2 AND blocked_id = $1)
         LIMIT 1`,
        [userA, userB]
    );
    return result.rows.length > 0;
}

async function areFriends(db, userA, userB) {
    const result = await db.query(
        `SELECT 1 FROM followers
         WHERE status = 'accepted'
           AND ((follower_id = $1 AND following_id = $2)
             OR (follower_id = $2 AND following_id = $1))
         LIMIT 1`,
        [userA, userB]
    );
    return result.rows.length > 0;
}

async function listAcceptedFriends(db, targetUserId, viewerUserId, limit = 50) {
    const result = await db.query(
        `SELECT u.id, u.name, '' AS email, u.avatar, u.bio
         FROM users u
         WHERE u.account_status = 'active'
           AND u.is_bot = FALSE
           AND NOT EXISTS (
               SELECT 1 FROM user_blocks b
               WHERE (b.blocker_id = $2 AND b.blocked_id = u.id)
                  OR (b.blocker_id = u.id AND b.blocked_id = $2)
           )
           AND u.id IN (
               SELECT following_id FROM followers WHERE follower_id = $1 AND status = 'accepted'
               UNION
               SELECT follower_id FROM followers WHERE following_id = $1 AND status = 'accepted'
           )
         ORDER BY u.name ASC
         LIMIT $3`,
        [targetUserId, viewerUserId, limit]
    );
    return result.rows;
}

module.exports = {
    isBlockedBetween,
    areFriends,
    listAcceptedFriends
};
