'use strict';

const { sql } = require('@vercel/postgres');

let lastCleanupAt = 0;
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasRemotePostgresConfig() {
    // @vercel/postgres utiliza exclusivamente POSTGRES_URL para abrir o pool.
    return Boolean(process.env.POSTGRES_URL);
}

function isValidUuid(value) {
    return typeof value === 'string' && UUID_REGEX.test(value);
}

function parsePositiveIntId(value) {
    const parsed = Number.parseInt(String(value), 10);
    return Number.isInteger(parsed) && parsed > 0 && String(parsed) === String(value).trim() ? parsed : null;
}

function parsePagination(query = {}, defaultLimit = 20, maxLimit = 30) {
    const rawLimit = Number(query.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, maxLimit) : defaultLimit;
    const rawCursor = Number(query.cursor);
    const cursor = Number.isInteger(rawCursor) && rawCursor > 0 ? rawCursor : null;
    return { limit, cursor };
}

/**
 * Executa fn dentro de uma transacao dedicada na mesma conexao do pool.
 * Sem connect(), BEGIN/COMMIT no VercelPool podem ir para conexoes distintas.
 */
async function withTransaction(db, fn) {
    if (typeof db.connect === 'function') {
        const client = await db.connect();
        try {
            await client.query('BEGIN');
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    // Fallback para mocks de teste unitario que expoem apenas query().
    await db.query('BEGIN');
    try {
        const result = await fn(db);
        await db.query('COMMIT');
        return result;
    } catch (error) {
        await db.query('ROLLBACK').catch(() => {});
        throw error;
    }
}

async function runOpportunisticCleanup(db = sql) {
    if (!hasRemotePostgresConfig()) return;
    const now = Date.now();
    if (now - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
    lastCleanupAt = now;

    // Economiza cota de 512 MB do Neon removendo registros temporarios e notificacoes antigas.
    try {
        await db.query(`DELETE FROM notifications WHERE is_read = TRUE AND created_at < NOW() - INTERVAL '30 days'`);
        await db.query(`DELETE FROM password_reset_tokens WHERE expires_at < NOW() - INTERVAL '1 day' OR used_at < NOW() - INTERVAL '7 days'`);
        await db.query(`DELETE FROM media_assets WHERE status IN ('pending', 'failed', 'rejected') AND created_at < NOW() - INTERVAL '24 hours'`);
    } catch {
        // Limpeza oportunista nunca interrompe o fluxo principal.
    }
}

module.exports = {
    sql,
    hasRemotePostgresConfig,
    isValidUuid,
    parsePositiveIntId,
    parsePagination,
    withTransaction,
    runOpportunisticCleanup
};
