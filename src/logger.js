import crypto from 'node:crypto';

const SENSITIVE_KEY_PATTERN = /(token|secret|password|passcode|authorization|cookie|apikey|api_key|credential|auth)/i;
const TELEGRAM_TOKEN_REGEX = /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g;
const BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const QUERY_SECRET_REGEX = /([?&](?:token|secret|key|auth)=)[^&\s]+/gi;

export function redactString(input, secretValues = []) {
  if (input === null || input === undefined) {
    return '';
  }
  let output = String(input);

  for (const secret of secretValues) {
    if (secret && typeof secret === 'string' && secret.length >= 4) {
      output = output.split(secret).join('[REDACTED]');
    }
  }

  output = output.replace(TELEGRAM_TOKEN_REGEX, '[REDACTED_BOT_TOKEN]');
  output = output.replace(BEARER_REGEX, 'Bearer [REDACTED]');
  output = output.replace(QUERY_SECRET_REGEX, '$1[REDACTED]');

  return output;
}

export function redactValue(value, secretValues = [], depth = 0) {
  if (depth > 4) {
    return '[TRUNCATED]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactString(value, secretValues);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, secretValues),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactValue(item, secretValues, depth + 1));
  }
  if (typeof value === 'object') {
    const safeObj = {};
    for (const [key, val] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        safeObj[key] = '[REDACTED]';
      } else {
        safeObj[key] = redactValue(val, secretValues, depth + 1);
      }
    }
    return safeObj;
  }
  return redactString(String(value), secretValues);
}

const VALID_LEVELS = new Set(['INFO', 'WARN', 'ERROR']);
const BYTES_PER_MB = 1024 * 1024;
const DEFAULT_LOG_MAX_MB = 50;
const HARD_MAX_MB = 95; // Strictly under 100 MB
const HARD_MAX_BYTES = HARD_MAX_MB * BYTES_PER_MB;
const ENTRY_OVERHEAD_BYTES = 128; // Estimated V8 object + property wrapper overhead
const CLEANUP_TARGET_RATIO = 0.8; // Prune to 80% of cap to keep headroom well within limit

export function formatByteSize(bytes) {
  const safe = Math.max(0, Number(bytes) || 0);
  if (safe < 1024) return `${safe} B`;
  if (safe < BYTES_PER_MB) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / BYTES_PER_MB).toFixed(2)} MB`;
}

export function estimateEntryBytes(entry) {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8') + ENTRY_OVERHEAD_BYTES;
}

export function resolveLogMaxBytes(options = {}, env = process.env) {
  if (Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0) {
    return Math.min(Math.max(1024, Math.floor(Number(options.maxBytes))), HARD_MAX_BYTES);
  }

  const rawMb = options.maxMb ?? env?.LOG_MAX_MB;
  const parsedMb = Number.parseFloat(String(rawMb ?? ''));
  const clampedMb = Number.isFinite(parsedMb) && parsedMb > 0
    ? Math.min(parsedMb, HARD_MAX_MB)
    : DEFAULT_LOG_MAX_MB;

  return Math.min(Math.max(1024, Math.floor(clampedMb * BYTES_PER_MB)), HARD_MAX_BYTES);
}

export function createLogger(options = {}) {
  const maxEntries = Math.max(10, Number(options.maxEntries) || 250);
  const maxBytes = resolveLogMaxBytes(options, options.env || process.env);
  const targetBytes = Math.max(512, Math.floor(maxBytes * CLEANUP_TARGET_RATIO));
  const retentionMs = Math.max(1000, Number(options.retentionMs) || 24 * 60 * 60 * 1000);
  const cleanupIntervalMs = options.cleanupIntervalMs === 0
    ? 0
    : Math.max(1000, Number(options.cleanupIntervalMs) || 5 * 60 * 1000);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();
  const mirrorToConsole = options.mirrorToConsole ?? (process.env.NODE_ENV !== 'test');
  const secrets = (options.secrets || []).filter((s) => typeof s === 'string' && s.length >= 4);

  /** @type {Array<{entry: {id: string, timestamp: string, level: string, event: string, message: string, details: object | null}, bytes: number, createdAtMs: number}>} */
  const buffer = [];
  let currentBytes = 0;
  let autoDeletedCount = 0;
  let lastCleanupAt = null;
  let lastMemoryCheckAt = null;

  function evictOldest() {
    const removed = buffer.pop();
    if (!removed) return 0;
    currentBytes = Math.max(0, currentBytes - removed.bytes);
    autoDeletedCount += 1;
    return removed.bytes;
  }

  function getEstimatedBufferBytes() {
    let total = 0;
    for (const item of buffer) {
      total += item.bytes;
    }
    currentBytes = total;
    return total;
  }

  function cleanup({ trimToTarget = false } = {}) {
    const now = nowFn();
    const cutoff = now - retentionMs;
    const byteCeiling = trimToTarget ? targetBytes : maxBytes;
    let removedCount = 0;
    let freedBytes = 0;

    // Buffer is ordered newest-first, so expired entries sit at the tail
    while (buffer.length > 0 && buffer[buffer.length - 1].createdAtMs < cutoff) {
      freedBytes += evictOldest();
      removedCount += 1;
    }

    // Enforce both entry cap and byte ceiling to keep process memory well within LOG_MAX_MB
    while (buffer.length > maxEntries || (buffer.length > 1 && currentBytes > byteCeiling)) {
      freedBytes += evictOldest();
      removedCount += 1;
    }

    // If a single entry still exceeds maxBytes, clear it as well
    if (buffer.length === 1 && currentBytes > maxBytes) {
      freedBytes += evictOldest();
      removedCount += 1;
    }

    lastCleanupAt = new Date(now).toISOString();
    return {
      removedCount,
      freedBytes,
      remainingEntries: buffer.length,
      remainingBytes: currentBytes,
    };
  }

  /**
   * Monitors the total estimated byte size of the in-memory log array against
   * the configured LOG_MAX_MB threshold and triggers cleanup down to 80% target
   * headroom whenever the threshold is exceeded.
   */
  function monitorMemoryUsage() {
    const now = nowFn();
    const estimatedBytesBefore = getEstimatedBufferBytes();
    const exceededThreshold = estimatedBytesBefore > maxBytes;
    const exceedsEntryLimit = buffer.length > maxEntries;
    const hasExpiredTail = buffer.length > 0 && buffer[buffer.length - 1].createdAtMs < now - retentionMs;

    let sweepResult = {
      removedCount: 0,
      freedBytes: 0,
      remainingEntries: buffer.length,
      remainingBytes: estimatedBytesBefore,
    };

    const cleanupTriggered = exceededThreshold || exceedsEntryLimit || hasExpiredTail;
    if (cleanupTriggered) {
      sweepResult = cleanup({ trimToTarget: exceededThreshold });
    }

    lastMemoryCheckAt = new Date(now).toISOString();
    const procMem = process.memoryUsage();

    return {
      thresholdBytes: maxBytes,
      thresholdMb: Number((maxBytes / BYTES_PER_MB).toFixed(2)),
      targetBytes,
      estimatedBytesBefore,
      estimatedBytesAfter: sweepResult.remainingBytes,
      exceededThreshold,
      cleanupTriggered,
      removedCount: sweepResult.removedCount,
      freedBytes: sweepResult.freedBytes,
      remainingEntries: sweepResult.remainingEntries,
      processHeapUsedMb: Number((procMem.heapUsed / BYTES_PER_MB).toFixed(1)),
      processRssMb: Number((procMem.rss / BYTES_PER_MB).toFixed(1)),
      checkedAt: lastMemoryCheckAt,
    };
  }

  let cleanupTimer = null;
  if (cleanupIntervalMs > 0) {
    cleanupTimer = setInterval(() => {
      monitorMemoryUsage();
    }, cleanupIntervalMs);
    if (typeof cleanupTimer.unref === 'function') {
      cleanupTimer.unref();
    }
  }

  function stop() {
    if (cleanupTimer !== null) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }

  function write(level, event, message = '', details = null) {
    const now = nowFn();
    const normalizedLevel = VALID_LEVELS.has(level) ? level : 'INFO';
    const entry = {
      id: crypto.randomUUID(),
      timestamp: new Date(now).toISOString(),
      level: normalizedLevel,
      event: redactString(String(event || 'application.event'), secrets).slice(0, 80),
      message: redactString(String(message || ''), secrets).slice(0, 400),
      details: details && typeof details === 'object' ? redactValue(details, secrets) : null,
    };

    const bytes = estimateEntryBytes(entry);
    buffer.unshift({ entry, bytes, createdAtMs: now });
    currentBytes += bytes;

    // Trigger memory-usage monitor to prune expired or over-threshold entries immediately
    if (
      currentBytes > maxBytes ||
      buffer.length > maxEntries ||
      (buffer.length > 0 && buffer[buffer.length - 1].createdAtMs < now - retentionMs)
    ) {
      monitorMemoryUsage();
    }

    if (mirrorToConsole) {
      const line = JSON.stringify({
        ts: entry.timestamp,
        level: entry.level,
        event: entry.event,
        message: entry.message,
        ...(entry.details ? { details: entry.details } : {}),
      });
      if (normalizedLevel === 'ERROR') {
        console.error(line);
      } else if (normalizedLevel === 'WARN') {
        console.warn(line);
      } else {
        console.log(line);
      }
    }

    return entry;
  }

  function info(event, message, details = null) {
    return write('INFO', event, message, details);
  }

  function warn(event, message, details = null) {
    return write('WARN', event, message, details);
  }

  function error(event, message, details = null) {
    return write('ERROR', event, message, details);
  }

  function getCounts() {
    let infoCount = 0;
    let warnCount = 0;
    let errorCount = 0;
    for (const item of buffer) {
      if (item.entry.level === 'INFO') infoCount += 1;
      else if (item.entry.level === 'WARN') warnCount += 1;
      else if (item.entry.level === 'ERROR') errorCount += 1;
    }
    return {
      total: buffer.length,
      INFO: infoCount,
      WARN: warnCount,
      ERROR: errorCount,
    };
  }

  function getStorageStats() {
    const usagePercent = maxBytes > 0
      ? Number(((currentBytes / maxBytes) * 100).toFixed(2))
      : 0;
    return {
      usageBytes: currentBytes,
      usageFormatted: formatByteSize(currentBytes),
      usagePercent,
      maxBytes,
      maxMb: Number((maxBytes / BYTES_PER_MB).toFixed(1)),
      targetBytes,
      maxEntries,
      retentionMinutes: Math.round(retentionMs / 60000),
      autoDeletedCount,
      lastCleanupAt,
      lastMemoryCheckAt,
    };
  }

  function getLogs({ level = 'ALL', limit = 100 } = {}) {
    monitorMemoryUsage();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 100), maxEntries);
    const upperLevel = String(level || 'ALL').toUpperCase();

    const filtered = VALID_LEVELS.has(upperLevel)
      ? buffer.filter((item) => item.entry.level === upperLevel)
      : buffer;

    return {
      items: filtered.slice(0, safeLimit).map((item) => item.entry),
      total: filtered.length,
      bufferSize: buffer.length,
      maxEntries,
      counts: getCounts(),
      storage: getStorageStats(),
    };
  }

  function getRecentErrorCount(windowMs = 60 * 60 * 1000) {
    const cutoff = nowFn() - windowMs;
    let count = 0;
    for (const item of buffer) {
      if (item.entry.level === 'ERROR' && item.createdAtMs >= cutoff) {
        count += 1;
      }
    }
    return count;
  }

  function clear() {
    buffer.length = 0;
    currentBytes = 0;
  }

  return {
    info,
    warn,
    error,
    getLogs,
    getCounts,
    getStorageStats,
    getEstimatedBufferBytes,
    getRecentErrorCount,
    monitorMemoryUsage,
    cleanup,
    stop,
    clear,
    redact: (str) => redactString(str, secrets),
    maxEntries,
    maxBytes,
  };
}
