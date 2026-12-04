'use strict';

const crypto = require('node:crypto');

const DEFAULT_BLOCKED_PATTERNS = [
    // Termos sexuais explicitos, pornografia infantil e discurso de odio/violencia extrema
    /\b(porn[o0]?|xxx|nsfw|onlyfans|sexvideo|hentai|nudez|pelad[oa]s?|bucet[ao]|caralh[o0]|piranha|putari[ao])\b/i,
    /\b(cp|pedofil[ia]|estupr[oa]|suicid[io]|automutila[cç][aã]o)\b/i,
    /\b(nazis[mt]a|hitler|macac[oa]\s+de\s+m|preto\s+imundo|viad[o0]\s+lixo)\b/i,
    /\b(compre\s+seguidores|ganhe\s+dinheiro\s+facil|pix\s+dobrado|urubu\s+do\s+pix|tigrinho\s+bugado)\b/i
];

const SUSPICIOUS_LINK_REGEX = /(https?:\/\/[^\s]+)/gi;
const TRUSTED_DOMAINS = new Set([
    'your-life.vercel.app',
    'your-life-gamma.vercel.app',
    'github.com',
    'youtube.com',
    'youtu.be'
]);

const FLOOD_WINDOW_MS = 30 * 1000;
const FLOOD_MAX_EVENTS = 6;
const RECENT_USER_MESSAGES = new Map();

function normalizeTextForModeration(input) {
    if (!input || typeof input !== 'string') return '';
    // Remove caracteres invisiveis (zero-width) usados para burlar filtros.
    const withoutZeroWidth = input.replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '');
    const normalized = withoutZeroWidth
        .normalize('NFKC')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();

    return normalized
        .replace(/[@4]/g, 'a')
        .replace(/3/g, 'e')
        .replace(/[1!|]/g, 'i')
        .replace(/0/g, 'o')
        .replace(/\$/g, 's')
        .replace(/7/g, 't')
        .replace(/\s+/g, ' ')
        .trim();
}

function getExtraBlockedTerms() {
    const raw = (process.env.MODERATION_BLOCKED_TERMS || '').trim();
    if (!raw) return [];
    return raw.split(',').map((term) => normalizeTextForModeration(term)).filter((term) => term.length >= 3);
}

function isFlooding(userId, normalizedText) {
    if (!userId) return false;
    const now = Date.now();
    const key = String(userId);
    const history = (RECENT_USER_MESSAGES.get(key) || []).filter((item) => now - item.at < FLOOD_WINDOW_MS);

    const repeatedCount = history.filter((item) => item.text === normalizedText && normalizedText.length >= 4).length;
    history.push({ at: now, text: normalizedText });
    RECENT_USER_MESSAGES.set(key, history);

    return history.length > FLOOD_MAX_EVENTS || repeatedCount >= 2;
}

function inspectLinks(rawText) {
    const matches = rawText.match(SUSPICIOUS_LINK_REGEX) || [];
    if (matches.length === 0) return { suspicious: false, reason: null };

    for (const rawUrl of matches) {
        try {
            const parsed = new URL(rawUrl);
            if (!['http:', 'https:'].includes(parsed.protocol)) {
                return { suspicious: true, reason: 'Protocolo de link nao permitido' };
            }
            if (parsed.hostname.endsWith('.ru') || parsed.hostname.endsWith('.tk') || /bit\.ly|tinyurl|grabify|iplogger/i.test(parsed.hostname)) {
                return { suspicious: true, reason: 'Link encurtado ou dominio bloqueado por seguranca' };
            }
            if (!TRUSTED_DOMAINS.has(parsed.hostname) && matches.length >= 3) {
                return { suspicious: true, reason: 'Excesso de links externos na mesma mensagem' };
            }
        } catch {
            return { suspicious: true, reason: 'Link malformado' };
        }
    }
    return { suspicious: false, reason: null };
}

function inspectText({ userId = null, text = '', context = 'post' }) {
    const rawText = String(text || '').trim();
    if (!rawText) {
        return { allowed: true, action: 'allow', reason: null, flagForReview: false, automated: false };
    }

    const normalized = normalizeTextForModeration(rawText);
    const compact = normalized.replace(/[^a-z0-9]/g, '');

    for (const pattern of DEFAULT_BLOCKED_PATTERNS) {
        if (pattern.test(normalized) || pattern.test(rawText)) {
            return {
                allowed: false,
                action: 'block',
                reason: `Conteudo bloqueado automaticamente pelo bot moderador (${context}): linguagem ou tema proibido pelas regras.`,
                flagForReview: false,
                automated: true
            };
        }
    }

    const extraTerms = getExtraBlockedTerms();
    for (const term of extraTerms) {
        if (normalized.includes(term) || compact.includes(term.replace(/[^a-z0-9]/g, ''))) {
            return {
                allowed: false,
                action: 'block',
                reason: `Conteudo bloqueado automaticamente pelo bot moderador (${context}): termo restrito.`,
                flagForReview: false,
                automated: true
            };
        }
    }

    const linkResult = inspectLinks(rawText);
    if (linkResult.suspicious) {
        return {
            allowed: false,
            action: 'block',
            reason: `Conteudo bloqueado pelo bot moderador: ${linkResult.reason}.`,
            flagForReview: false,
            automated: true
        };
    }

    if (isFlooding(userId, normalized)) {
        return {
            allowed: false,
            action: 'rate_limit',
            reason: 'Bot moderador detectou envio repetitivo/flood. Aguarde alguns segundos.',
            flagForReview: false,
            automated: true
        };
    }

    return { allowed: true, action: 'allow', reason: null, flagForReview: false, automated: false };
}

function inspectImageBuffer(buffer, declaredMime) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
        return { valid: false, detectedMime: null, reason: 'Arquivo vazio ou corrompido' };
    }

    const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isWebp = buffer.slice(0, 4).toString('ascii') === 'RIFF' && buffer.slice(8, 12).toString('ascii') === 'WEBP';

    let detectedMime = null;
    if (isJpeg) detectedMime = 'image/jpeg';
    else if (isPng) detectedMime = 'image/png';
    else if (isWebp) detectedMime = 'image/webp';

    if (!detectedMime) {
        return { valid: false, detectedMime: null, reason: 'Assinatura de arquivo nao corresponde a JPEG, PNG ou WebP valido' };
    }
    if (declaredMime && declaredMime !== detectedMime) {
        return { valid: false, detectedMime, reason: 'Tipo declarado nao corresponde aos bytes reais da imagem' };
    }

    return { valid: true, detectedMime, reason: null };
}

async function ensureModeratorBotUser(db) {
    const existing = await db.query(
        `SELECT id FROM users WHERE is_bot = TRUE AND platform_role = 'moderator_bot' LIMIT 1`
    );
    if (existing.rows[0]) return existing.rows[0].id;

    const botPassword = crypto.randomBytes(32).toString('hex');
    const created = await db.query(
        `INSERT INTO users (name, email, password, bio, platform_role, account_status, is_bot)
         VALUES ('Guardiao YourLife Bot', 'bot-moderador@yourlife.internal', $1, 'Moderador automatico da comunidade', 'moderator_bot', 'active', TRUE)
         ON CONFLICT (email) DO UPDATE SET is_bot = TRUE, platform_role = 'moderator_bot'
         RETURNING id`,
        [botPassword]
    );
    return created.rows[0]?.id || null;
}

async function recordBotModeration(db, { targetType, targetId, action, reason }) {
    try {
        const botId = await ensureModeratorBotUser(db);
        if (!botId) return;
        await db.query(
            `INSERT INTO moderation_actions (id, actor_id, target_type, target_id, action, reason)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [crypto.randomUUID(), botId, targetType, String(targetId), action, String(reason).slice(0, 500)]
        );
    } catch {
        // Falha de auditoria do bot nao deve derrubar a resposta HTTP ao usuario.
    }
}

async function handleReportConsensus(db, { targetType, targetId, threshold = 3 }) {
    if (!['post', 'comment'].includes(targetType)) return { hidden: false };
    const countResult = await db.query(
        `SELECT COUNT(DISTINCT reporter_id)::int AS total
         FROM reports
         WHERE target_type = $1 AND target_id = $2 AND status IN ('open', 'reviewing')`,
        [targetType, String(targetId)]
    );
    const total = countResult.rows[0]?.total || 0;
    if (total < threshold) return { hidden: false, total };

    const table = targetType === 'post' ? 'posts' : 'comments';
    await db.query(
        `UPDATE ${table}
         SET is_hidden = TRUE,
             is_automated_moderation = TRUE,
             moderation_reason = 'Ocultado automaticamente apos multiplas denuncias para revisao humana'
         WHERE id = $1`,
        [Number(targetId)]
    );
    await recordBotModeration(db, {
        targetType,
        targetId,
        action: 'delete',
        reason: `Auto-quarentena por consenso (${total} denuncias distintas)`
    });
    return { hidden: true, total };
}

function resetFloodHistoryForTests() {
    RECENT_USER_MESSAGES.clear();
}

module.exports = {
    normalizeTextForModeration,
    inspectText,
    inspectImageBuffer,
    ensureModeratorBotUser,
    recordBotModeration,
    handleReportConsensus,
    resetFloodHistoryForTests
};
