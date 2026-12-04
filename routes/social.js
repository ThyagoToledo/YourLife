'use strict';

const express = require('express');
const Ably = require('ably');
const { registerSocialMediaRoutes } = require('../src/server/routes/socialMediaRoutes');
const { registerConversationRoutes } = require('../src/server/routes/socialConversationRoutes');
const { registerTopicAndSettingsRoutes } = require('../src/server/routes/socialTopicRoutes');
const { registerCommunityAndCallRoutes } = require('../src/server/routes/socialCommunityCallRoutes');

function createSocialRouter({ db, authenticateToken, writeLimiter = null }) {
    const router = express.Router();
    const query = (text, values = []) => db.query(text, values);
    const ably = process.env.ABLY_API_KEY ? new Ably.Rest({ key: process.env.ABLY_API_KEY }) : null;

    async function publishSignal(channel, name, data) {
        if (!ably) return;
        try {
            await ably.channels.get(channel).publish(name, data);
        } catch (error) {
            console.warn('Falha ao publicar sinal de tempo real; clientes usarao reconciliacao:', error.message);
        }
    }

    async function conversationMembership(conversationId, userId) {
        const result = await query(
            `SELECT c.id, c.kind, c.title, c.owner_id, c.community_id, cm.role
             FROM conversations c
             JOIN conversation_members cm ON cm.conversation_id = c.id
             WHERE c.id = $1 AND cm.user_id = $2 AND cm.left_at IS NULL`,
            [conversationId, userId]
        );
        return result.rows[0] || null;
    }

    async function communityMembership(communityId, userId) {
        const result = await query(
            `SELECT c.*, cm.role
             FROM communities c
             JOIN community_members cm ON cm.community_id = c.id
             WHERE c.id = $1 AND cm.user_id = $2`,
            [communityId, userId]
        );
        return result.rows[0] || null;
    }

    router.use(authenticateToken);
    registerSocialMediaRoutes(router, { db, query, writeLimiter });
    registerConversationRoutes(router, { db, query, conversationMembership, publishSignal, writeLimiter });
    registerTopicAndSettingsRoutes(router, { query, conversationMembership, writeLimiter });
    registerCommunityAndCallRoutes(router, { db, query, conversationMembership, communityMembership, publishSignal, writeLimiter });

    router.use((error, req, res, next) => {
        console.error('Erro na API social:', error);
        if (res.headersSent) return next(error);
        return res.status(error.status || 500).json({
            success: false,
            code: error.code || 'SOCIAL_API_ERROR',
            error: 'Nao foi possivel concluir a operacao'
        });
    });

    return router;
}

module.exports = { createSocialRouter };
