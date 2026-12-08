import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger, resolveLogMaxBytes } from '../src/logger.js';
import { createConfig } from '../src/config.js';

test('logger automatically deletes oldest entries to stay under strict byte cap with headroom', () => {
  let now = 1_700_000_000_000;
  const maxBytes = 2500; // Small budget for fast deterministic verification
  const logger = createLogger({
    maxEntries: 500,
    maxBytes,
    retentionMs: 60 * 60 * 1000,
    cleanupIntervalMs: 0,
    mirrorToConsole: false,
    nowFn: () => now,
  });

  for (let i = 1; i <= 25; i += 1) {
    now += 1000;
    logger.info(`event.${i}`, `Payload message number ${i} with extra padding text ${'x'.repeat(120)}`);
  }

  const storage = logger.getStorageStats();
  assert.ok(storage.usageBytes <= maxBytes, `Expected ${storage.usageBytes} <= ${maxBytes}`);
  assert.ok(storage.autoDeletedCount > 0, 'Expected oldest entries to be auto-deleted');
  assert.ok(storage.lastMemoryCheckAt, 'Expected memory usage monitor timestamp');

  const logs = logger.getLogs({ limit: 100 });
  // Most recent event is preserved
  assert.equal(logs.items[0].event, 'event.25');
});

test('monitorMemoryUsage reports estimated byte size and triggers cleanup when threshold is exceeded', () => {
  let now = 1_700_000_000_000;
  const logger = createLogger({
    maxEntries: 500,
    maxBytes: 2000,
    retentionMs: 60 * 60 * 1000,
    cleanupIntervalMs: 0,
    mirrorToConsole: false,
    nowFn: () => now,
  });

  logger.info('mem.one', 'Initial message');
  const healthyReport = logger.monitorMemoryUsage();
  assert.equal(healthyReport.exceededThreshold, false);
  assert.equal(healthyReport.cleanupTriggered, false);
  assert.ok(healthyReport.estimatedBytesAfter > 0);
  assert.ok(healthyReport.processHeapUsedMb > 0);

  // Trigger threshold overflow via multiple writes and confirm cleanup keeps usage within target headroom
  for (let i = 0; i < 15; i += 1) {
    now += 500;
    logger.info(`mem.burst.${i}`, 'A'.repeat(200));
  }

  const postBurst = logger.monitorMemoryUsage();
  assert.ok(postBurst.estimatedBytesAfter <= postBurst.thresholdBytes);
  assert.ok(logger.getEstimatedBufferBytes() <= 2000);
});

test('resolveLogMaxBytes reads LOG_MAX_MB from env and defaults to 50 MB', () => {
  const defaultBytes = resolveLogMaxBytes({}, {});
  assert.equal(defaultBytes, 50 * 1024 * 1024);

  const customBytes = resolveLogMaxBytes({}, { LOG_MAX_MB: '25' });
  assert.equal(customBytes, 25 * 1024 * 1024);

  const clampedBytes = resolveLogMaxBytes({}, { LOG_MAX_MB: '200' });
  assert.equal(clampedBytes, 95 * 1024 * 1024);
});

test('logger automatically deletes expired logs after retention TTL passes', () => {
  let now = 1_700_000_000_000;
  const logger = createLogger({
    maxEntries: 100,
    maxBytes: 10 * 1024 * 1024,
    retentionMs: 10 * 60 * 1000, // 10 minutes
    cleanupIntervalMs: 0,
    mirrorToConsole: false,
    nowFn: () => now,
  });

  logger.info('old.event', 'This entry should expire');
  assert.equal(logger.getLogs().bufferSize, 1);

  now += 5 * 60 * 1000;
  logger.warn('mid.event', 'This entry is 5 minutes newer');
  assert.equal(logger.getLogs().bufferSize, 2);

  // Advance 6 more minutes (old.event is 11m old > 10m TTL; mid.event is 6m old)
  now += 6 * 60 * 1000;
  const sweep = logger.cleanup();
  assert.equal(sweep.removedCount, 1);
  assert.equal(sweep.remainingEntries, 1);

  const logs = logger.getLogs();
  assert.equal(logs.items.length, 1);
  assert.equal(logs.items[0].event, 'mid.event');

  // Advance past mid.event expiration too
  now += 10 * 60 * 1000;
  const secondSweep = logger.cleanup();
  assert.equal(secondSweep.removedCount, 1);
  assert.equal(secondSweep.remainingEntries, 0);
  assert.equal(logger.getStorageStats().usageBytes, 0);
});

test('config enforces hard cap strictly under 100 MB for LOG_MAX_MB', () => {
  const cfg = createConfig({
    LOG_MAX_MB: '500',
    LOG_RETENTION_MINUTES: '60',
    LOG_CLEANUP_INTERVAL_SECONDS: '120',
  });

  assert.equal(cfg.logMaxMb, 95);
  assert.ok(cfg.logMaxBytes < 100 * 1024 * 1024);
  assert.equal(cfg.logRetentionMinutes, 60);
  assert.equal(cfg.logCleanupIntervalSeconds, 120);
});
