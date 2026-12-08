import crypto from 'node:crypto';

export function formatUptime(totalSeconds) {
  const secs = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const seconds = secs % 60;

  if (days > 0) {
    return `${days}d ${hours}h ${minutes}m`;
  }
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

export function createStatsService(options = {}) {
  const activityMaxEntries = Math.max(10, Number(options.activityMaxEntries) || 200);
  const startedAtMs = options.startedAtMs || Date.now();
  const redactFn = typeof options.redactFn === 'function' ? options.redactFn : (val) => String(val ?? '');

  const counters = {
    totalWebhooks: 0,
    deliveredAlerts: 0,
    duplicatesBlocked: 0,
    failedNotifications: 0,
    validationErrors: 0,
    unauthorizedWebhooks: 0,
  };

  const timestamps = {
    startedAt: new Date(startedAtMs).toISOString(),
    lastWebhookAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
  };

  /**
   * Bounded sanitized webhook activity buffer (newest first).
   * Never stores complete webhook payloads, headers, or credentials.
   */
  const activityBuffer = [];

  function recordActivity({
    symbol = 'UNKNOWN',
    exchange = 'N/A',
    alertType = 'ALERT',
    price = null,
    status = 'failed',
    errorMessage = null,
    attempts = 0,
  }) {
    const nowIso = new Date().toISOString();
    timestamps.lastWebhookAt = nowIso;
    counters.totalWebhooks += 1;

    if (status === 'delivered') {
      counters.deliveredAlerts += 1;
      timestamps.lastSuccessAt = nowIso;
    } else if (status === 'duplicate') {
      counters.duplicatesBlocked += 1;
    } else if (status === 'failed') {
      counters.failedNotifications += 1;
      timestamps.lastErrorAt = nowIso;
    } else if (status === 'rejected') {
      counters.validationErrors += 1;
      timestamps.lastErrorAt = nowIso;
    } else if (status === 'unauthorized') {
      counters.unauthorizedWebhooks += 1;
      timestamps.lastErrorAt = nowIso;
    }

    const sanitizedEntry = {
      id: crypto.randomUUID(),
      timestamp: nowIso,
      symbol: String(symbol || 'UNKNOWN').slice(0, 40),
      exchange: String(exchange || 'N/A').slice(0, 24),
      alertType: String(alertType || 'ALERT').slice(0, 32),
      price: price !== null && price !== undefined && Number.isFinite(Number(price)) ? Number(price) : null,
      status,
      errorMessage: errorMessage ? redactFn(String(errorMessage)).slice(0, 220) : null,
      attempts: Number.isFinite(Number(attempts)) ? Number(attempts) : 0,
    };

    activityBuffer.unshift(sanitizedEntry);
    if (activityBuffer.length > activityMaxEntries) {
      activityBuffer.length = activityMaxEntries;
    }

    return sanitizedEntry;
  }

  function getOverviewStats() {
    const uptimeSeconds = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
    const attemptedDeliveries = counters.deliveredAlerts + counters.failedNotifications;
    const deliveryRate = attemptedDeliveries > 0
      ? Number(((counters.deliveredAlerts / attemptedDeliveries) * 100).toFixed(1))
      : null;

    return {
      appStatus: 'operational',
      startedAt: timestamps.startedAt,
      uptimeSeconds,
      uptimeFormatted: formatUptime(uptimeSeconds),
      totalWebhooks: counters.totalWebhooks,
      deliveredAlerts: counters.deliveredAlerts,
      duplicatesBlocked: counters.duplicatesBlocked,
      failedNotifications: counters.failedNotifications,
      validationErrors: counters.validationErrors,
      unauthorizedWebhooks: counters.unauthorizedWebhooks,
      deliveryRate,
      lastWebhookAt: timestamps.lastWebhookAt,
      lastSuccessAt: timestamps.lastSuccessAt,
      lastErrorAt: timestamps.lastErrorAt,
      activityBufferCount: activityBuffer.length,
      activityBufferMax: activityMaxEntries,
    };
  }

  function getRecentActivity(limit = 10) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 10), activityMaxEntries);
    return activityBuffer.slice(0, safeLimit);
  }

  function getActivity({ status = 'all', search = '', page = 1, limit = 20 } = {}) {
    const normalizedStatus = String(status || 'all').toLowerCase().trim();
    const normalizedSearch = String(search || '').trim().toUpperCase();
    const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100);
    const safePage = Math.max(1, Number(page) || 1);

    let filtered = activityBuffer;

    if (normalizedStatus && normalizedStatus !== 'all') {
      filtered = filtered.filter((item) => item.status === normalizedStatus);
    }

    if (normalizedSearch) {
      filtered = filtered.filter((item) =>
        item.symbol.toUpperCase().includes(normalizedSearch) ||
        item.exchange.toUpperCase().includes(normalizedSearch) ||
        item.alertType.toUpperCase().includes(normalizedSearch)
      );
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const clampedPage = Math.min(safePage, totalPages);
    const startIdx = (clampedPage - 1) * safeLimit;

    return {
      items: filtered.slice(startIdx, startIdx + safeLimit),
      total,
      page: clampedPage,
      limit: safeLimit,
      totalPages,
      maxEntries: activityMaxEntries,
    };
  }

  function reset() {
    counters.totalWebhooks = 0;
    counters.deliveredAlerts = 0;
    counters.duplicatesBlocked = 0;
    counters.failedNotifications = 0;
    counters.validationErrors = 0;
    counters.unauthorizedWebhooks = 0;
    timestamps.lastWebhookAt = null;
    timestamps.lastSuccessAt = null;
    timestamps.lastErrorAt = null;
    activityBuffer.length = 0;
  }

  return {
    recordActivity,
    getOverviewStats,
    getRecentActivity,
    getActivity,
    reset,
    activityMaxEntries,
  };
}
