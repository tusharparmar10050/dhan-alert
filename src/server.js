import express from 'express';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConfig } from './config.js';
import { createLogger } from './logger.js';
import { createDedupeStore } from './dedupe.js';
import { createTelegramClient } from './telegram.js';
import { createStatsService } from './stats.js';
import { createAuthService } from './auth.js';
import { createWebhookRouter } from './routes/webhook.routes.js';
import { createApiRouter } from './routes/api.routes.js';
import { createDashboardRouter } from './routes/dashboard.routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export function createApp(overrides = {}) {
  const config = overrides.config || createConfig(overrides.env || process.env);

  const logger =
    overrides.logger ||
    createLogger({
      maxEntries: config.logMaxEntries,
      maxBytes: config.logMaxBytes,
      retentionMs: config.logRetentionMs,
      cleanupIntervalMs: config.nodeEnv === 'test' ? 0 : config.logCleanupIntervalMs,
      nowFn: overrides.nowFn,
      mirrorToConsole: overrides.mirrorToConsole ?? config.nodeEnv !== 'test',
      secrets: [
        config.telegramBotToken,
        config.webhookSecret,
        config.adminToken,
        config.sessionSecret,
      ],
    });

  const dedupeStore =
    overrides.dedupeStore ||
    createDedupeStore({
      ttlMs: config.dedupeTtlMs,
      maxEntries: config.dedupeMaxEntries,
      nowFn: overrides.nowFn,
    });

  const telegramClient =
    overrides.telegramClient ||
    createTelegramClient({
      botToken: config.telegramBotToken,
      chatId: config.telegramChatId,
      apiBaseUrl: config.telegramApiBaseUrl,
      maxRetries: config.maxRetryAttempts,
      retryBaseDelayMs: config.retryBaseDelayMs,
      timeoutMs: config.telegramTimeoutMs,
      logger,
      fetchImpl: overrides.fetchImpl,
      sleepImpl: overrides.sleepImpl,
    });

  const statsService =
    overrides.statsService ||
    createStatsService({
      activityMaxEntries: config.activityMaxEntries,
      redactFn: logger.redact,
    });

  const authService =
    overrides.authService ||
    createAuthService({
      adminToken: config.adminToken,
      sessionSecret: config.sessionSecret,
      sessionTtlMs: config.sessionTtlMs,
      isProduction: config.isProduction,
      rateLimitMax: config.loginRateLimitMax,
      rateLimitWindowMs: config.loginRateLimitWindowMs,
      nowFn: overrides.nowFn,
    });

  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT_DIR, 'views'));

  // Baseline security headers (without X-Frame-Options so preview iframes work cleanly)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Body parsers with strict size caps (includes text/* for tv.dhan.co / TradingView webhooks)
  app.use(express.json({ limit: '64kb' }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use(express.text({ type: 'text/*', limit: '64kb' }));

  // Static dashboard assets
  app.use(
    express.static(path.join(ROOT_DIR, 'public'), {
      maxAge: config.isProduction ? '1h' : 0,
      etag: true,
    })
  );

  // Public lightweight liveness endpoint for Render / load balancers (no sensitive telemetry)
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'dhan-telegram-relay',
      timestamp: new Date().toISOString(),
    });
  });

  // 1. Webhook routes (isolated from dashboard rendering)
  app.use(
    createWebhookRouter({
      config,
      dedupeStore,
      telegramClient,
      statsService,
      logger,
    })
  );

  // 2. Protected dashboard JSON API routes
  app.use(
    createApiRouter({
      config,
      authService,
      statsService,
      telegramClient,
      dedupeStore,
      logger,
    })
  );

  // 3. Server-rendered EJS dashboard routes
  app.use(
    createDashboardRouter({
      config,
      authService,
      statsService,
      telegramClient,
      dedupeStore,
      logger,
    })
  );

  // Root redirects cleanly into the admin dashboard
  app.get('/', (_req, res) => {
    res.redirect(302, '/dashboard');
  });

  // Malformed JSON / Express error handler
  app.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      logger.warn('http.invalid_json', 'Received malformed JSON request body.', { path: req.path });
      return res.status(400).json({
        ok: false,
        error: 'Invalid JSON request payload.',
      });
    }

    const safeMessage = logger.redact(err?.message || 'Unexpected server error');
    logger.error('http.unhandled_error', safeMessage, { path: req.path, method: req.method });

    if (req.path.startsWith('/api/') || req.path.startsWith('/webhook')) {
      return res.status(500).json({
        ok: false,
        error: 'Internal server error.',
      });
    }

    return res.status(500).send('Internal server error.');
  });

  // 404 fallback
  app.use((req, res) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/webhook')) {
      return res.status(404).json({
        ok: false,
        error: 'Route not found.',
      });
    }
    return res.status(404).send('Page not found.');
  });

  logger.info('app.initialized', 'Dhan Telegram Relay initialized (database-free in-memory mode).', {
    nodeEnv: config.nodeEnv,
    telegramConfigured: telegramClient.isConfigured(),
    webhookAuthConfigured: Boolean(config.webhookSecret),
    dedupeTtlSeconds: config.dedupeTtlSeconds,
  });

  return {
    app,
    services: {
      config,
      logger,
      dedupeStore,
      telegramClient,
      statsService,
      authService,
    },
  };
}

const isMainModule = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  const { app, services } = createApp();
  const port = services.config.port;
  const host = '0.0.0.0';

  const server = app.listen(port, host, () => {
    services.logger.info('server.listening', `Listening on http://${host}:${port}`, { port, host });
  });

  const shutdown = (signal) => {
    services.logger.info('server.shutdown', `Received ${signal}, closing HTTP server.`);
    services.logger.stop();
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
