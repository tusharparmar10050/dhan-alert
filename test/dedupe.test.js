import test from 'node:test';
import assert from 'node:assert/strict';
import { createDedupeStore } from '../src/dedupe.js';

test('dedupe suppresses identical alerts within TTL and allows them after TTL expires', () => {
  let now = 1_700_000_000_000;
  const store = createDedupeStore({
    ttlMs: 30_000,
    maxEntries: 50,
    nowFn: () => now,
  });

  const alert = {
    symbol: 'RELIANCE',
    exchange: 'NSE',
    alertType: 'BUY',
    price: 2950.25,
    orderType: 'LIMIT',
  };

  const first = store.checkAndRecord(alert);
  assert.equal(first.isDuplicate, false);
  assert.equal(store.size(), 1);

  now += 15_000;
  const second = store.checkAndRecord(alert);
  assert.equal(second.isDuplicate, true);
  assert.equal(second.remainingMs, 15_000);

  now += 16_000;
  const third = store.checkAndRecord(alert);
  assert.equal(third.isDuplicate, false);
  assert.equal(store.size(), 1);
});

test('dedupe uses alertId when present and evicts oldest entry when maxEntries is reached', () => {
  let now = 1_700_000_000_000;
  const store = createDedupeStore({
    ttlMs: 60_000,
    maxEntries: 10,
    nowFn: () => now,
  });

  for (let i = 1; i <= 12; i += 1) {
    now += 100;
    const res = store.checkAndRecord({
      symbol: `SYM${i}`,
      exchange: 'NSE',
      alertType: 'BUY',
      price: 100 + i,
      alertId: `ord-${i}`,
    });
    assert.equal(res.isDuplicate, false);
  }

  assert.equal(store.size(), 10);

  // Oldest keys (ord-1, ord-2) were evicted, newest (ord-12) remains active
  const latestRepeat = store.checkAndRecord({
    symbol: 'SYM12',
    exchange: 'NSE',
    alertType: 'BUY',
    price: 112,
    alertId: 'ord-12',
  });
  assert.equal(latestRepeat.isDuplicate, true);

  const evictedRepeat = store.checkAndRecord({
    symbol: 'SYM1',
    exchange: 'NSE',
    alertType: 'BUY',
    price: 101,
    alertId: 'ord-1',
  });
  assert.equal(evictedRepeat.isDuplicate, false);
});
