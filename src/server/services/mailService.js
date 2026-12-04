'use strict';

const nodemailer = require('nodemailer');

const DEFAULT_CONTACT_EMAIL = 'thyagotoledoassis@gmail.com';
const DAILY_EMAIL_CAP = 450;
let sentToday = { day: '', count: 0 };

function getContactEmail() {
    return (process.env.PRIVACY_CONTACT_EMAIL || DEFAULT_CONTACT_EMAIL).trim();
}

function getSmtpUser() {
    return (process.env.SMTP_USER || getContactEmail()).trim();
}

function isMailerConfigured() {
    return Boolean(process.env.GMAIL_APP_PASSWORD && getSmtpUser());
}

function canSendUnderDailyCap() {
    const today = new Date().toISOString().slice(0, 10);
    if (sentToday.day !== today) {
        sentToday = { day: today, count: 0 };
    }
    return sentToday.count < DAILY_EMAIL_CAP;
}

function createTransporter() {
    return nodemailer.createTransport({
        service: 'gmail',
        auth: {
            user: getSmtpUser(),
            pass: process.env.GMAIL_APP_PASSWORD
        }
    });
}

async function sendEmail({ to, subject, text, replyTo }) {
    if (!isMailerConfigured()) {
        return { sent: false, mode: 'disabled' };
    }
    if (!canSendUnderDailyCap()) {
        console.warn('Limite diario de seguranca de envio Gmail atingido');
        return { sent: false, mode: 'quota_guard' };
    }

    try {
        const transporter = createTransporter();
        await transporter.sendMail({
            from: `"YourLife Privacidade e Seguranca" <${getSmtpUser()}>`,
            to,
            replyTo: replyTo || getContactEmail(),
            subject,
            text
        });
        sentToday.count += 1;
        return { sent: true, mode: 'smtp' };
    } catch (error) {
        console.error('Falha ao enviar e-mail transacional:', error.message);
        return { sent: false, mode: 'error' };
    }
}

async function notifyPrivacyRequest({ requestId, requestType, userId, userEmail, details }) {
    const contact = getContactEmail();
    const subject = `[YourLife LGPD] Nova solicitacao (${requestType}) #${requestId.slice(0, 8)}`;
    const text = [
        'Uma nova solicitacao de titular de dados (LGPD) foi registrada.',
        `ID: ${requestId}`,
        `Tipo: ${requestType}`,
        `Usuario ID: ${userId}`,
        `E-mail do titular: ${userEmail || 'nao informado'}`,
        '',
        'Detalhes:',
        String(details || 'Sem detalhes adicionais.').slice(0, 1500)
    ].join('\n');

    return sendEmail({ to: contact, subject, text, replyTo: userEmail || contact });
}

async function notifyModerationAppeal({ appealId, targetType, targetId, userId, reason }) {
    const contact = getContactEmail();
    const subject = `[YourLife Moderacao] Pedido de revisao humana #${appealId.slice(0, 8)}`;
    const text = [
        'Um usuario solicitou revisao humana de decisao automatizada (Art. 20 LGPD).',
        `Appeal ID: ${appealId}`,
        `Alvo: ${targetType}:${targetId}`,
        `Usuario ID: ${userId}`,
        `Justificativa: ${String(reason || '').slice(0, 1000)}`
    ].join('\n');

    return sendEmail({ to: contact, subject, text });
}

async function sendPasswordResetEmail({ to, name, resetUrl }) {
    const subject = 'YourLife - Redefinicao de senha';
    const text = [
        `Ola ${name || 'usuario'},`,
        '',
        'Recebemos uma solicitacao para redefinir sua senha no YourLife.',
        'Use o link abaixo em ate 15 minutos:',
        resetUrl,
        '',
        `Se voce nao solicitou, ignore este e-mail. Duvidas LGPD/seguranca: ${getContactEmail()}`
    ].join('\n');

    return sendEmail({ to, subject, text });
}

async function sendAccountDeletedEmail({ to, name }) {
    const subject = 'YourLife - Confirmacao de exclusao de conta';
    const text = [
        `Ola ${name || 'usuario'},`,
        '',
        'Confirmamos que sua conta no YourLife e seus dados pessoais associados foram excluidos/anonimizados conforme solicitado.',
        `Caso precise exercer qualquer direito adicional previsto na LGPD, responda para ${getContactEmail()}.`
    ].join('\n');

    return sendEmail({ to, subject, text });
}

module.exports = {
    DEFAULT_CONTACT_EMAIL,
    getContactEmail,
    isMailerConfigured,
    notifyPrivacyRequest,
    notifyModerationAppeal,
    sendPasswordResetEmail,
    sendAccountDeletedEmail
};
