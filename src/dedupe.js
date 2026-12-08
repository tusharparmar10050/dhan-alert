import crypto from 'node:crypto';

export function buildAlertFingerprint(alert) {
  if (alert.alertId) {
    return `id:${String(alert.alertId).trim().toLowerCase()}`;
  }
  const pricePart = alert.price !== null && alert.price !== undefined
    ? Number(alert.price).toFixed(4)
    : 'na';
  const parts = [
    String(alert.symbol || '').trim().toUpperCase(),
    String(alert.exchange || '').trim().toUpperCase(),
    String(alert.alertType || '').trim().toUpperCase(),
    pricePart,
    String(alert.orderType || '').trim().toUpperCase(),
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}

export function createDedupeStore(options = {}) {
  const ttlMs = Math.max(1000, Number(options.ttlMs) || 60000);
  const maxEntries = Math.max(10, Number(options.maxEntries) || 1000);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

  /** @type {Map<string, { expiresAt: number, createdAt: number }>} */
  const store = new Map();

  function prune() {
    const now = nowFn();
    let removed = 0;
    for (const [key, entry] of store.entries()) {
      if (entry.expiresAt <= now) {
        store.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function checkAndRecord(alert) {
    const now = nowFn();
    prune();

    const key = buildAlertFingerprint(alert);
    const existing = store.get(key);
    if (existing && existing.expiresAt > now) {
      return {
        isDuplicate: true,
        key,
        expiresAt: existing.expiresAt,
        remainingMs: existing.expiresAt - now,
      };
    }

    // Evict oldest entry when capacity is reached
    if (store.size >= maxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined) {
        store.delete(oldestKey);
      }
    }

    const expiresAt = now + ttlMs;
    store.set(key, { createdAt: now, expiresAt });

    return {
      isDuplicate: false,
      key,
      expiresAt,
      remainingMs: ttlMs,
    };
  }

  function size() {
    prune();
    return store.size;
  }

  function clear() {
    store.clear();
  }

  function getStatus() {
    prune();
    return {
      activeKeys: store.size,
      maxEntries,
      ttlMs,
      ttlSeconds: Math.round(ttlMs / 1000),
    };
  }

  return {
    checkAndRecord,
    prune,
    size,
    clear,
    getStatus,
    buildKey: buildAlertFingerprint,
  };
}
