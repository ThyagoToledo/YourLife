'use strict';

require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const path = require('path');

const { sql, hasRemotePostgresConfig, runOpportunisticCleanup } = require('./src/server/config/dbAdapter');
const { createCorsMiddleware, applySecurityHeaders, createRateLimiter } = require('./src/server/config/security');
const { createAuthMiddleware } = require('./src/server/middleware/auth');
const { createAuthRoutes } = require('./src/server/routes/authRoutes');
const { createUserRoutes } = require('./src/server/routes/userRoutes');
const { createFeedRoutes } = require('./src/server/routes/feedRoutes');
const { createSocialLegacyRoutes } = require('./src/server/routes/socialLegacyRoutes');
const { createPrivacyAndModerationRoutes } = require('./src/server/routes/privacyAndModerationRoutes');
const { createSocialRouter } = require('./routes/social');

const app = express();
const PORT = process.env.PORT || 3000;

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    console.error('ERRO CRITICO: JWT_SECRET nao esta configurado nas variaveis de ambiente.');
    process.exit(1);
}

app.set('trust proxy', 1);
app.use(applySecurityHeaders);
app.use(createCorsMiddleware());
// Limite de 4500kb alinhado ao teto fisico de 4,5 MB das Serverless Functions da Vercel Hobby.
app.use(bodyParser.json({ limit: '4500kb' }));
app.use(bodyParser.urlencoded({ extended: true, limit: '4500kb' }));

const publicFiles = new Set([
    'index.html', 'site.html', 'config.html', 'admin.html', 'moderation.html',
    'app.js', 'api.js', 'state.js', 'utils.js', 'social.js'
]);

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/:file', (req, res, next) => {
    if (!publicFiles.has(req.params.file)) return next();
    return res.sendFile(path.join(__dirname, req.params.file));
});
app.use('/src/client', express.static(path.join(__dirname, 'src/client'), { dotfiles: 'deny', fallthrough: false }));
app.use('/Icons', express.static(path.join(__dirname, 'Icons'), { dotfiles: 'deny', fallthrough: false }));

const { authenticateToken, requireAdmin, requireModerator } = createAuthMiddleware({ db: sql, jwtSecret: JWT_SECRET });
const loginLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 10, keyPrefix: 'login' });
const registerLimiter = createRateLimiter({ windowMs: 5 * 60 * 1000, max: 5, keyPrefix: 'register' });
const writeLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 35, keyPrefix: 'write' });

app.use('/api', (req, res, next) => {
    runOpportunisticCleanup(sql);
    next();
});

app.use('/api', createAuthRoutes({ db: sql, jwtSecret: JWT_SECRET, loginLimiter, registerLimiter, authenticateToken }));
app.use('/api', createUserRoutes({ db: sql, jwtSecret: JWT_SECRET, authenticateToken, writeLimiter }));
app.use('/api', createFeedRoutes({ db: sql, authenticateToken, writeLimiter }));
app.use('/api', createSocialLegacyRoutes({ db: sql, authenticateToken, writeLimiter }));
app.use('/api', createPrivacyAndModerationRoutes({ db: sql, jwtSecret: JWT_SECRET, authenticateToken, requireAdmin, requireModerator, writeLimiter }));
app.use('/api/v2', createSocialRouter({ db: sql, authenticateToken, writeLimiter }));

app.get('/api/health', async (req, res) => {
    res.json({
        status: 'ok',
        database: hasRemotePostgresConfig() ? 'postgres' : 'unconfigured',
        timestamp: new Date().toISOString()
    });
});

app.use((error, req, res, next) => {
    if (error && error.message && error.message.includes('CORS')) {
        return res.status(403).json({ success: false, error: 'Origem nao permitida' });
    }
    console.error('Erro nao tratado no servidor:', error?.message || error);
    if (res.headersSent) return next(error);
    return res.status(500).json({ success: false, error: 'Erro interno do servidor' });
});

module.exports = app;

if (require.main === module) {
    app.listen(PORT, '0.0.0.0', () => {
        console.log(`YourLife server listening on http://localhost:${PORT}`);
    });
}
