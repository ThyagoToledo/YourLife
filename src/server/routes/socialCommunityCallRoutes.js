'use strict';

const crypto = require('node:crypto');
const { AccessToken } = require('livekit-server-sdk');
const Ably = require('ably');
const { isValidUuid, parsePositiveIntId } = require('../config/dbAdapter');
const { inspectText, handleReportConsensus } = require('../services/moderatorBot');

const MAX_INVITE_HOURS = 168;
const MAX_INVITE_USES = 100;
const MS_PER_HOUR = 3600000;

function hashToken(token) {
    return crypto.createHash('sha256').update(token).digest('hex');
}

function registerCommunityAndCallRoutes(router, { db, query, conversationMembership, communityMembership, publishSignal, writeLimiter }) {
    const limitGuard = writeLimiter || ((req, res, next) => next());

    router.post('/communities', limitGuard, async (req, res, next) => {
        try {
            const name = String(req.body?.name || '').trim();
            if (name.length < 2 || name.length > 80) return res.status(400).json({ success: false, error: 'Nome invalido' });
            const moderation = inspectText({ userId: req.user.id, text: `${name} ${req.body?.description || ''}`, context: 'community' });
            if (!moderation.allowed) return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: moderation.reason });

            const communityId = crypto.randomUUID();
            const conversationId = crypto.randomUUID();
            const channelId = crypto.randomUUID();
            await query(`INSERT INTO communities (id, owner_id, name, description, visibility) VALUES ($1, $2, $3, $4, $5)`, [communityId, req.user.id, name, String(req.body?.description || '').slice(0, 500), req.body?.visibility === 'public' ? 'public' : 'private']);
            await query(`INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'owner')`, [communityId, req.user.id]);
            await query(`INSERT INTO conversations (id, kind, title, owner_id, community_id) VALUES ($1, 'channel', 'geral', $2, $3)`, [conversationId, req.user.id, communityId]);
            await query(`INSERT INTO conversation_members (conversation_id, user_id, role) VALUES ($1, $2, 'owner')`, [conversationId, req.user.id]);
            await query(`INSERT INTO community_channels (id, community_id, conversation_id, name, kind) VALUES ($1, $2, $3, 'geral', 'text')`, [channelId, communityId, conversationId]);
            return res.status(201).json({ id: communityId, name, defaultChannelId: channelId, defaultConversationId: conversationId });
        } catch (error) { return next(error); }
    });

    router.get('/communities', async (req, res, next) => {
        try {
            const result = await query(
                `SELECT c.id, c.name, c.description, c.visibility, cm.role, COUNT(DISTINCT members.user_id)::int AS "memberCount"
                 FROM communities c JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = $1
                 JOIN community_members members ON members.community_id = c.id
                 GROUP BY c.id, cm.role ORDER BY c.name`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch (error) { return next(error); }
    });

    router.post('/communities/:id/channels', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Comunidade invalida' });
        try {
            const membership = await communityMembership(req.params.id, req.user.id);
            if (!membership || !['owner', 'admin'].includes(membership.role)) return res.status(403).json({ success: false, error: 'Sem permissao' });
            const name = String(req.body?.name || '').trim().toLowerCase().replace(/\s+/g, '-');
            if (!/^[a-z0-9-]{2,40}$/.test(name)) return res.status(400).json({ success: false, error: 'Nome de canal invalido' });
            const conversationId = crypto.randomUUID();
            const channelId = crypto.randomUUID();
            await query(`INSERT INTO conversations (id, kind, title, owner_id, community_id) VALUES ($1, 'channel', $2, $3, $4)`, [conversationId, name, req.user.id, req.params.id]);
            await query(
                `INSERT INTO conversation_members (conversation_id, user_id, role)
                 SELECT $1, user_id, CASE WHEN role IN ('owner', 'admin') THEN 'admin' ELSE 'member' END
                 FROM community_members WHERE community_id = $2`,
                [conversationId, req.params.id]
            );
            await query(`INSERT INTO community_channels (id, community_id, conversation_id, name, kind) VALUES ($1, $2, $3, $4, $5)`, [channelId, req.params.id, conversationId, name, req.body?.kind === 'voice' ? 'voice' : 'text']);
            return res.status(201).json({ id: channelId, conversationId, name });
        } catch (error) { return next(error); }
    });

    router.post('/communities/:id/invites', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Comunidade invalida' });
        try {
            const membership = await communityMembership(req.params.id, req.user.id);
            if (!membership || !['owner', 'admin', 'moderator'].includes(membership.role)) return res.status(403).json({ success: false, error: 'Sem permissao' });
            const token = crypto.randomBytes(32).toString('base64url');
            const expiresInHours = Math.min(Math.max(Number(req.body?.expiresInHours) || 24, 1), MAX_INVITE_HOURS);
            const expiresAt = new Date(Date.now() + expiresInHours * MS_PER_HOUR);
            await query(
                `INSERT INTO community_invites (id, community_id, token_hash, created_by, expires_at, max_uses) VALUES ($1, $2, $3, $4, $5, $6)`,
                [crypto.randomUUID(), req.params.id, hashToken(token), req.user.id, expiresAt, Math.min(Math.max(Number(req.body?.maxUses) || 1, 1), MAX_INVITE_USES)]
            );
            return res.status(201).json({ token, expiresAt });
        } catch (error) { return next(error); }
    });

    router.post('/invites/:token/accept', limitGuard, async (req, res, next) => {
        try {
            const inviteResult = await query(
                `UPDATE community_invites SET used_count = used_count + 1
                 WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > NOW() AND used_count < max_uses
                 RETURNING community_id`,
                [hashToken(req.params.token)]
            );
            const invite = inviteResult.rows[0];
            if (!invite) return res.status(410).json({ success: false, error: 'Convite invalido ou expirado' });
            await query(`INSERT INTO community_members (community_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING`, [invite.community_id, req.user.id]);
            await query(
                `INSERT INTO conversation_members (conversation_id, user_id, role)
                 SELECT conversation_id, $2, 'member' FROM community_channels WHERE community_id = $1
                 ON CONFLICT (conversation_id, user_id) DO UPDATE SET left_at = NULL`,
                [invite.community_id, req.user.id]
            );
            return res.json({ success: true, communityId: invite.community_id });
        } catch (error) { return next(error); }
    });

    router.post('/calls', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.body?.conversationId)) return res.status(400).json({ success: false, error: 'Conversa invalida' });
        try {
            const membership = await conversationMembership(req.body.conversationId, req.user.id);
            if (!membership) return res.status(403).json({ success: false, error: 'Sem acesso a conversa' });
            const topicId = req.body.topicId || null;
            if (topicId && !isValidUuid(topicId)) return res.status(400).json({ success: false, error: 'Topico invalido' });
            const callId = crypto.randomUUID();
            try {
                await query(`INSERT INTO calls (id, conversation_id, topic_id, created_by, provider_room_id) VALUES ($1, $2, $3, $4, $5)`, [callId, req.body.conversationId, topicId, req.user.id, `yourlife-${callId}`]);
            } catch (error) {
                if (error.code === '23505') return res.status(409).json({ success: false, error: 'Ja existe uma ligacao ativa neste topico' });
                throw error;
            }
            const inserted = await query(
                `INSERT INTO call_participants (call_id, user_id, state)
                 SELECT $1, user_id, CASE WHEN user_id = $3 THEN 'joined' ELSE 'invited' END
                 FROM conversation_members WHERE conversation_id = $2 AND left_at IS NULL
                 RETURNING user_id`,
                [callId, req.body.conversationId, req.user.id]
            );
            await Promise.all(inserted.rows.filter((m) => m.user_id !== req.user.id).map((m) => publishSignal(`user:${m.user_id}`, 'call.invited', { callId })));
            return res.status(201).json({ id: callId, conversationId: req.body.conversationId, topicId, state: 'ringing' });
        } catch (error) { return next(error); }
    });

    router.get('/calls', async (req, res, next) => {
        try {
            const result = await query(
                `SELECT c.id, c.conversation_id AS "conversationId", c.topic_id AS "topicId", c.state, c.created_at AS "createdAt",
                        conv.title, conv.kind, topics.title AS "topicTitle", c.started_at AS "startedAt", c.ended_at AS "endedAt", cp.state AS "participantState"
                 FROM call_participants cp JOIN calls c ON c.id = cp.call_id
                 JOIN conversations conv ON conv.id = c.conversation_id
                 LEFT JOIN conversation_topics topics ON topics.id = c.topic_id
                 WHERE cp.user_id = $1 ORDER BY c.created_at DESC LIMIT 50`,
                [req.user.id]
            );
            return res.json(result.rows);
        } catch (error) { return next(error); }
    });

    router.post('/calls/:id/:action(accept|decline|leave)', async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Ligacao invalida' });
        try {
            const callResult = await query(`SELECT c.* FROM calls c JOIN call_participants cp ON cp.call_id = c.id WHERE c.id = $1 AND cp.user_id = $2`, [req.params.id, req.user.id]);
            const call = callResult.rows[0];
            if (!call) return res.status(404).json({ success: false, error: 'Ligacao nao encontrada' });
            const participantState = req.params.action === 'accept' ? 'joined' : req.params.action === 'decline' ? 'declined' : 'left';
            await query(`UPDATE call_participants SET state = $3, joined_at = CASE WHEN $3 = 'joined' THEN NOW() ELSE joined_at END, left_at = CASE WHEN $3 IN ('left','declined') THEN NOW() ELSE left_at END WHERE call_id = $1 AND user_id = $2`, [call.id, req.user.id, participantState]);
            if (req.params.action === 'accept') await query(`UPDATE calls SET state = 'active', started_at = COALESCE(started_at, NOW()) WHERE id = $1`, [call.id]);
            const active = await query(`SELECT COUNT(*)::int AS count FROM call_participants WHERE call_id = $1 AND state = 'joined'`, [call.id]);
            if (req.params.action === 'leave' && active.rows[0].count === 0) await query(`UPDATE calls SET state = 'ended', ended_at = NOW() WHERE id = $1`, [call.id]);
            return res.json({ success: true, state: participantState });
        } catch (error) { return next(error); }
    });

    router.post('/calls/:id/token', limitGuard, async (req, res, next) => {
        if (!isValidUuid(req.params.id)) return res.status(400).json({ success: false, error: 'Ligacao invalida' });
        try {
            if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET || !process.env.LIVEKIT_URL) {
                return res.status(503).json({ success: false, code: 'CALLS_NOT_CONFIGURED', error: 'Servico de chamadas nao configurado' });
            }
            const result = await query(`SELECT c.provider_room_id FROM calls c JOIN call_participants cp ON cp.call_id = c.id WHERE c.id = $1 AND cp.user_id = $2 AND cp.state = 'joined' AND c.state IN ('accepted','active')`, [req.params.id, req.user.id]);
            if (!result.rows[0]) return res.status(403).json({ success: false, error: 'Aceite a ligacao antes de entrar' });
            const token = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { identity: String(req.user.id), ttl: '10m' });
            token.addGrant({ roomJoin: true, room: result.rows[0].provider_room_id, canPublish: true, canSubscribe: true });
            return res.json({ token: await token.toJwt(), url: process.env.LIVEKIT_URL });
        } catch (error) { return next(error); }
    });

    router.post('/realtime/token', limitGuard, async (req, res, next) => {
        try {
            if (!process.env.ABLY_API_KEY) return res.status(503).json({ success: false, code: 'REALTIME_NOT_CONFIGURED', error: 'Tempo real nao configurado' });
            const conversations = await query(`SELECT conversation_id FROM conversation_members WHERE user_id = $1 AND left_at IS NULL`, [req.user.id]);
            const capability = Object.fromEntries(conversations.rows.map((row) => [`conversation:${row.conversation_id}`, ['subscribe', 'presence']]));
            capability[`user:${req.user.id}`] = ['subscribe'];
            const client = new Ably.Rest({ key: process.env.ABLY_API_KEY });
            const tokenRequest = await client.auth.createTokenRequest({ clientId: String(req.user.id), capability: JSON.stringify(capability), ttl: 60 * 60 * 1000 });
            return res.json(tokenRequest);
        } catch (error) { return next(error); }
    });

    router.put('/blocks/:userId', async (req, res, next) => {
        try {
            const blockedId = parsePositiveIntId(req.params.userId);
            if (!blockedId || blockedId === req.user.id) return res.status(400).json({ success: false, error: 'Usuario invalido' });
            await query(`INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [req.user.id, blockedId]);
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.delete('/blocks/:userId', async (req, res, next) => {
        try {
            const blockedId = parsePositiveIntId(req.params.userId);
            if (!blockedId) return res.status(400).json({ success: false, error: 'Usuario invalido' });
            await query(`DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, [req.user.id, blockedId]);
            return res.status(204).end();
        } catch (error) { return next(error); }
    });

    router.post('/reports', limitGuard, async (req, res, next) => {
        try {
            const allowedTargets = ['user', 'message', 'post', 'comment', 'community', 'call'];
            const reason = String(req.body?.reason || '').trim();
            if (!allowedTargets.includes(req.body?.targetType) || !req.body?.targetId || reason.length < 3 || reason.length > 1000) {
                return res.status(400).json({ success: false, error: 'Denuncia invalida' });
            }
            const id = crypto.randomUUID();
            await query(`INSERT INTO reports (id, reporter_id, target_type, target_id, reason) VALUES ($1, $2, $3, $4, $5)`, [id, req.user.id, req.body.targetType, String(req.body.targetId), reason]);
            await handleReportConsensus(db, { targetType: req.body.targetType, targetId: String(req.body.targetId) }).catch(() => {});
            return res.status(201).json({ id, status: 'open' });
        } catch (error) { return next(error); }
    });
}

module.exports = { registerCommunityAndCallRoutes };
