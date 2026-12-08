import 'dotenv/config';
import crypto from 'node:crypto';

function parsePositiveInt(value, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    return fallback;
  }
  return Math.min(parsed, max);
}

function parseNonNegativeInt(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.min(parsed, max);
}

function resolveTelegramBaseUrl(rawUrl, nodeEnv) {
  const fallback = 'https://api.telegram.org';
  if (!rawUrl || !String(rawUrl).trim()) {
    return fallback;
  }
  try {
    const parsed = new URL(String(rawUrl).trim());
    const allowedProtocol =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && (nodeEnv === 'test' || nodeEnv === 'development'));
    if (!allowedProtocol) {
      return fallback;
    }
    return parsed.origin;
  } catch {
    return fallback;
  }
}

export function maskSecret(value, visibleTail = 4) {
  if (!value || typeof value !== 'string') {
    return 'Not configured';
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return 'Not configured';
  }
  if (trimmed.length <= visibleTail + 2) {
    return 'Configured (••••••)';
  }
  return `••••••${trimmed.slice(-visibleTail)}`;
}

export function maskChatId(chatId) {
  if (!chatId || typeof chatId !== 'string') {
    return 'Not configured';
  }
  const trimmed = chatId.trim();
  if (!trimmed) {
    return 'Not configured';
  }
  if (trimmed.length <= 6) {
    return `${trimmed.slice(0, 2)}•••`;
  }
  return `${trimmed.slice(0, 4)}•••${trimmed.slice(-3)}`;
}

export function createConfig(env = process.env) {
  const nodeEnv = (env.NODE_ENV || 'development').trim();
  const telegramBotToken = (env.TELEGRAM_BOT_TOKEN || '').trim();
  const telegramChatId = (env.TELEGRAM_CHAT_ID || '').trim();
  const webhookSecret = (env.WEBHOOK_SECRET || '').trim();
  const adminToken = (env.ADMIN_TOKEN || '').trim();
  const rawSessionSecret = (env.SESSION_SECRET || '').trim();

  // Ephemeral in-memory fallback for signing session cookies when SESSION_SECRET is unset
  const sessionSecret = rawSessionSecret || crypto.randomBytes(32).toString('hex');

  const dedupeTtlSeconds = parsePositiveInt(env.DEDUPE_TTL_SECONDS, 60, 1, 86400);
  const sessionTtlMinutes = parsePositiveInt(env.SESSION_TTL_MINUTES, 480, 5, 10080);
  // Hard-capped at 95 MB so in-memory log storage stays strictly under 100 MB
  const logMaxMb = parsePositiveInt(env.LOG_MAX_MB, 50, 1, 95);
  const logRetentionMinutes = parsePositiveInt(env.LOG_RETENTION_MINUTES, 1440, 1, 43200);
  const logCleanupIntervalSeconds = parsePositiveInt(env.LOG_CLEANUP_INTERVAL_SECONDS, 300, 10, 86400);

  return {
    nodeEnv,
    isProduction: nodeEnv === 'production',
    port: parsePositiveInt(env.PORT, 3000, 1, 65535),
    telegramBotToken,
    telegramChatId,
    telegramApiBaseUrl: resolveTelegramBaseUrl(env.TELEGRAM_API_BASE_URL, nodeEnv),
    maxRetryAttempts: parseNonNegativeInt(env.TELEGRAM_MAX_RETRIES, 3, 10),
    retryBaseDelayMs: parsePositiveInt(env.TELEGRAM_RETRY_BASE_DELAY_MS, 500, 10, 30000),
    telegramTimeoutMs: parsePositiveInt(env.TELEGRAM_TIMEOUT_MS, 8000, 500, 60000),
    webhookSecret,
    adminToken,
    sessionSecret,
    hasExplicitSessionSecret: Boolean(rawSessionSecret),
    sessionTtlMinutes,
    sessionTtlMs: sessionTtlMinutes * 60 * 1000,
    dedupeTtlSeconds,
    dedupeTtlMs: dedupeTtlSeconds * 1000,
    dedupeMaxEntries: parsePositiveInt(env.DEDUPE_MAX_ENTRIES, 1000, 10, 50000),
    activityMaxEntries: parsePositiveInt(env.ACTIVITY_MAX_ENTRIES, 200, 10, 5000),
    logMaxEntries: parsePositiveInt(env.LOG_MAX_ENTRIES, 250, 10, 5000),
    logMaxMb,
    logMaxBytes: logMaxMb * 1024 * 1024,
    logRetentionMinutes,
    logRetentionMs: logRetentionMinutes * 60 * 1000,
    logCleanupIntervalSeconds,
    logCleanupIntervalMs: logCleanupIntervalSeconds * 1000,
    loginRateLimitMax: parsePositiveInt(env.LOGIN_RATE_LIMIT_MAX, 10, 1, 100),
    loginRateLimitWindowMs: parsePositiveInt(env.LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000, 1000, 3600000),
  };
}

export function getSafeConfigSummary(cfg, telegramHealth, authService) {
  const botConfigured = Boolean(cfg.telegramBotToken);
  const chatConfigured = Boolean(cfg.telegramChatId);
  const webhookAuthConfigured = Boolean(cfg.webhookSecret);

  return {
    telegram: {
      integrationStatus: botConfigured && chatConfigured
        ? (telegramHealth?.status || 'configured')
        : 'not_configured',
      botTokenConfigured: botConfigured,
      botTokenPreview: botConfigured ? maskSecret(cfg.telegramBotToken, 4) : 'Not configured',
      chatConfigured,
      chatIdPreview: chatConfigured ? maskChatId(cfg.telegramChatId) : 'Not configured',
      chatType: chatConfigured
        ? (cfg.telegramChatId.startsWith('-100') ? 'Supergroup / Channel' : cfg.telegramChatId.startsWith('-') ? 'Group Chat' : 'Direct Chat')
        : 'Unassigned',
      timeoutMs: cfg.telegramTimeoutMs,
    },
    webhook: {
      authEnabled: webhookAuthConfigured,
      authMode: webhookAuthConfigured ? 'Shared secret header (X-Webhook-Secret / Bearer)' : 'Unauthenticated (configure WEBHOOK_SECRET)',
      endpointPath: '/webhook/dhan',
    },
    reliability: {
      dedupeTtlSeconds: cfg.dedupeTtlSeconds,
      dedupeMaxEntries: cfg.dedupeMaxEntries,
      maxRetryAttempts: cfg.maxRetryAttempts,
      retryBaseDelayMs: cfg.retryBaseDelayMs,
    },
    storage: {
      mode: 'In-memory bounded buffers (database-free)',
      activityMaxEntries: cfg.activityMaxEntries,
      logMaxEntries: cfg.logMaxEntries,
      logMaxMb: cfg.logMaxMb,
      logRetentionMinutes: cfg.logRetentionMinutes,
      logCleanupIntervalSeconds: cfg.logCleanupIntervalSeconds,
      persistenceNotice: 'All metrics, deduplication keys, activity records, and logs reset on restart, deployment, or Render spin-down.',
    },
    security: {
      adminAuthSource: authService?.getAuthSourceLabel?.() || (cfg.adminToken ? 'Environment variable (ADMIN_TOKEN)' : 'Not configured'),
      sessionTtlMinutes: cfg.sessionTtlMinutes,
      cookieFlags: cfg.isProduction ? 'HttpOnly, Secure, SameSite' : 'HttpOnly, SameSite (Secure over HTTPS)',
    },
  };
}

const config = createConfig();
export default config;
