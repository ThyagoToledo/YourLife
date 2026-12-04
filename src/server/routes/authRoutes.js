'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { z } = require('zod');
const {
    verifyPasswordCompatible,
    buildDefaultAvatarUrl,
    assertAccountActive,
    setSessionCookie,
    clearSessionCookie,
    signAuthToken
} = require('../middleware/auth');
const { getSafePublicOrigin } = require('../config/security');
const { getContactEmail, sendPasswordResetEmail } = require('../services/mailService');
const { registerUserWithConsents, consumePasswordResetToken } = require('../services/authService');
const { inspectText } = require('../services/moderatorBot');

const TERMS_VERSION = '2026-12-lgpd-v3';
const PRIVACY_VERSION = '2026-12-lgpd-v3';

const registerSchema = z.object({
    name: z.string().trim().min(2, 'Nome muito curto').max(80, 'Nome muito longo'),
    email: z.string().trim().email('E-mail invalido').max(180),
    password: z.string().min(6, 'Senha deve ter pelo menos 6 caracteres').max(128),
    termsAccepted: z.literal(true),
    privacyAcknowledged: z.literal(true),
    ageConfirmed: z.literal(true),
    marketingConsent: z.boolean().optional().default(false),
    termsVersion: z.string().min(1),
    privacyVersion: z.string().min(1)
});

const loginSchema = z.object({
    email: z.string().trim().email('E-mail invalido'),
    password: z.string().min(1, 'Senha obrigatoria').max(128)
});

function createAuthRoutes({ db, jwtSecret, loginLimiter, registerLimiter, authenticateToken }) {
    const router = express.Router();

    router.get('/legal/documents', (req, res) => {
        res.json({
            termsVersion: TERMS_VERSION,
            privacyVersion: PRIVACY_VERSION,
            privacyContactEmail: getContactEmail()
        });
    });

    router.post('/auth/register', registerLimiter, async (req, res) => {
        try {
            const parsed = registerSchema.safeParse(req.body);
            if (!parsed.success) {
                const firstIssue = parsed.error.issues[0];
                const isLegal = ['termsAccepted', 'privacyAcknowledged', 'ageConfirmed'].includes(String(firstIssue?.path?.[0] || ''));
                return res.status(400).json({
                    success: false,
                    code: isLegal ? 'LEGAL_ACCEPTANCE_REQUIRED' : 'VALIDATION_ERROR',
                    error: isLegal ? 'Aceite os Termos, confirme a leitura do Aviso de Privacidade e a idade minima' : (firstIssue?.message || 'Dados invalidos')
                });
            }
            const data = parsed.data;
            if (data.termsVersion !== TERMS_VERSION || data.privacyVersion !== PRIVACY_VERSION) {
                return res.status(409).json({ success: false, code: 'LEGAL_VERSION_OUTDATED', error: 'Documentos legais atualizados. Recarregue a pagina.' });
            }
            const nameMod = inspectText({ text: data.name, context: 'name' });
            if (!nameMod.allowed) {
                return res.status(400).json({ success: false, code: 'MODERATION_BLOCKED', error: nameMod.reason });
            }
            const created = await registerUserWithConsents({
                db, jwtSecret, req, data, termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION
            });
            if (!created.ok) return res.status(created.status).json({ success: false, error: created.error });

            const token = signAuthToken(created.user, jwtSecret);
            setSessionCookie(res, token);
            return res.json({ success: true, token, user: created.user });
        } catch (error) {
            console.error('Erro no registro:', error);
            return res.status(500).json({ success: false, error: 'Erro ao registrar usuario' });
        }
    });

    router.post('/auth/login', loginLimiter, async (req, res) => {
        try {
            const parsed = loginSchema.safeParse(req.body);
            if (!parsed.success) return res.status(400).json({ success: false, error: 'Email e senha sao obrigatorios' });

            const result = await db.query(`SELECT * FROM users WHERE lower(email) = $1 LIMIT 1`, [parsed.data.email.toLowerCase()]);
            const user = result.rows[0];
            if (!user || !(await verifyPasswordCompatible(parsed.data.password, user.password))) {
                return res.status(401).json({ success: false, error: 'Credenciais invalidas' });
            }
            const state = assertAccountActive(user);
            if (!state.ok) return res.status(state.status).json({ success: false, error: state.error });

            const token = signAuthToken(user, jwtSecret);
            setSessionCookie(res, token);
            const { password: _, ...safeUser } = user;
            if (!safeUser.avatar) safeUser.avatar = buildDefaultAvatarUrl(user.name);
            return res.json({ success: true, token, user: safeUser });
        } catch (error) {
            console.error('Erro no login:', error);
            return res.status(500).json({ success: false, error: 'Erro ao fazer login' });
        }
    });

    router.post('/auth/logout', authenticateToken, async (req, res) => {
        clearSessionCookie(res);
        if (req.body?.revokeAll) {
            await db.query(`UPDATE users SET session_version = session_version + 1 WHERE id = $1`, [req.user.id]).catch(() => {});
        }
        return res.json({ success: true });
    });

    router.post('/auth/forgot-password', registerLimiter, async (req, res) => {
        try {
            const email = String(req.body?.email || '').trim().toLowerCase();
            if (!email) return res.status(400).json({ success: false, error: 'Informe o e-mail cadastrado' });

            const userResult = await db.query(`SELECT id, name, email, account_status, is_bot FROM users WHERE lower(email) = $1 LIMIT 1`, [email]);
            const user = userResult.rows[0];
            if (user && !user.is_bot && user.account_status === 'active') {
                const rawToken = crypto.randomBytes(32).toString('base64url');
                const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
                await db.query(
                    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '15 minutes')`,
                    [crypto.randomUUID(), user.id, tokenHash]
                );
                const resetUrl = `${getSafePublicOrigin()}/site.html?resetToken=${encodeURIComponent(rawToken)}`;
                await sendPasswordResetEmail({ to: user.email, name: user.name, resetUrl });
            }
            return res.json({ success: true, message: 'Se o e-mail estiver cadastrado, enviaremos instrucoes de redefinicao.' });
        } catch (error) {
            console.error('Erro ao solicitar redefinicao de senha:', error);
            return res.status(500).json({ success: false, error: 'Nao foi possivel processar a solicitacao' });
        }
    });

    router.post('/auth/reset-password', registerLimiter, async (req, res) => {
        try {
            const token = String(req.body?.token || '').trim();
            const newPassword = String(req.body?.newPassword || '');
            if (!token || newPassword.length < 6 || newPassword.length > 128) {
                return res.status(400).json({ success: false, error: 'Token invalido ou senha com menos de 6 caracteres' });
            }
            const result = await consumePasswordResetToken({ db, token, newPassword });
            if (!result.ok) return res.status(400).json({ success: false, error: result.error });
            return res.json({ success: true, message: 'Senha redefinida com sucesso' });
        } catch (error) {
            console.error('Erro ao redefinir senha:', error);
            return res.status(500).json({ success: false, error: 'Erro ao redefinir senha' });
        }
    });

    return router;
}

module.exports = { createAuthRoutes, TERMS_VERSION, PRIVACY_VERSION };
