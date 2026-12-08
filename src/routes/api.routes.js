import express from 'express';
import { requireApiAuth, verifySameOrigin } from '../middleware/auth.middleware.js';

function formatBytesToMb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(1));
}

export function buildHealthSnapshot({ config, statsService, telegramClient, dedupeStore, logger }) {
  const overview = statsService.getOverviewStats();
  const telegram = telegramClient.getHealthStatus();
  const mem = process.memoryUsage();
  const recentErrorCount = logger.getRecentErrorCount(60 * 60 * 1000);
  const logCounts = logger.getCounts();

  return {
    application: {
      status: 'healthy',
      processStatus: 'running',
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSeconds: overview.uptimeSeconds,
      uptimeFormatted: overview.uptimeFormatted,
      startedAt: overview.startedAt,
      memory: {
        rssMb: formatBytesToMb(mem.rss),
        heapUsedMb: formatBytesToMb(mem.heapUsed),
        heapTotalMb: formatBytesToMb(mem.heapTotal),
        externalMb: formatBytesToMb(mem.external),
      },
    },
    telegram: {
      configured: telegram.configured,
      status: telegram.status,
      lastAttemptAt: telegram.lastAttemptAt,
      lastSuccessAt: telegram.lastSuccessAt,
      lastErrorAt: telegram.lastErrorAt,
      lastErrorMessage: telegram.lastErrorMessage,
      consecutiveFailures: telegram.consecutiveFailures,
      totalSent: telegram.totalSent,
      totalFailed: telegram.totalFailed,
      totalRetries: telegram.totalRetries,
    },
    webhook: {
      status: 'active',
      endpoint: '/webhook/dhan',
      authenticationEnabled: Boolean(config.webhookSecret),
      totalReceived: overview.totalWebhooks,
      lastWebhookAt: overview.lastWebhookAt,
      dedupeActiveKeys: dedupeStore.size(),
      dedupeTtlSeconds: config.dedupeTtlSeconds,
    },
    diagnostics: {
      recentErrorCount,
      totalBufferedErrors: logCounts.ERROR,
      totalBufferedWarnings: logCounts.WARN,
      storageMode: 'in-memory',
      logStorage: logger.getStorageStats(),
    },
  };
}

export function createApiRouter({ config, authService, statsService, telegramClient, dedupeStore, logger }) {
  const router = express.Router();
  const authGuard = requireApiAuth(authService);

  router.use('/api/dashboard', authGuard);

  router.get('/api/dashboard/stats', (_req, res) => {
    const stats = statsService.getOverviewStats();
    const telegram = telegramClient.getHealthStatus();
    const dedupe = dedupeStore.getStatus();
    const recentActivity = statsService.getRecentActivity(8);

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      data: {
        stats,
        telegram,
        dedupe,
        recentActivity,
      },
    });
  });

  router.get('/api/dashboard/activity', (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const page = Number.parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Number.parseInt(String(req.query.limit || '20'), 10) || 20;

    const activity = statsService.getActivity({ status, search, page, limit });

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      data: activity,
    });
  });

  router.get('/api/dashboard/logs', (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level : 'ALL';
    const limit = Number.parseInt(String(req.query.limit || '100'), 10) || 100;

    const logs = logger.getLogs({ level, limit });

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      data: logs,
    });
  });

  router.get('/api/dashboard/health', (_req, res) => {
    const health = buildHealthSnapshot({
      config,
      statsService,
      telegramClient,
      dedupeStore,
      logger,
    });

    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      data: health,
    });
  });

  let lastConnectionTestAt = 0;
  const TEST_COOLDOWN_MS = config.nodeEnv === 'test' ? 0 : 3000;

  router.post('/api/dashboard/test-telegram', verifySameOrigin, async (req, res) => {
    const now = Date.now();
    if (TEST_COOLDOWN_MS > 0 && now - lastConnectionTestAt < TEST_COOLDOWN_MS) {
      const waitSec = Math.ceil((TEST_COOLDOWN_MS - (now - lastConnectionTestAt)) / 1000);
      return res.status(429).json({
        ok: false,
        timestamp: new Date().toISOString(),
        error: `Please wait ${waitSec}s before running another bot connection test.`,
      });
    }
    lastConnectionTestAt = now;

    const rawMode = typeof req.body?.mode === 'string' ? req.body.mode.trim().toLowerCase() : 'send';
    const mode = rawMode === 'verify' ? 'verify' : 'send';
    const result = await telegramClient.testConnection({ sendTestAlert: mode === 'send' });
    const telegram = telegramClient.getHealthStatus();

    const statusCode = result.ok ? 200 : (result.statusCode === 503 ? 503 : 502);
    return res.status(statusCode).json({
      ok: result.ok,
      timestamp: new Date().toISOString(),
      ...(result.error ? { error: result.error } : {}),
      data: {
        mode,
        botUsername: result.botUsername,
        botFirstName: result.botFirstName,
        messageSent: result.messageSent,
        messageId: result.messageId,
        latencyMs: result.latencyMs,
        telegramStatus: telegram.status,
      },
    });
  });

  return router;
}
