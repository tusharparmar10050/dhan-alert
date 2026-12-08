import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';

async function startTestServer(options = {}) {
  const { app, services } = createApp({
    env: {
      NODE_ENV: 'test',
      TELEGRAM_BOT_TOKEN: '111222333:TESTbotTOKENvalue1234567890abcd',
      TELEGRAM_CHAT_ID: '-100555666777',
      WEBHOOK_SECRET: 'dhan-webhook-secret-999',
      ADMIN_TOKEN: 'admin-dashboard-secret-888',
      DEDUPE_TTL_SECONDS: '60',
      TELEGRAM_MAX_RETRIES: '1',
      TELEGRAM_RETRY_BASE_DELAY_MS: '10',
      ...(options.env || {}),
    },
    mirrorToConsole: false,
    sleepImpl: async () => {},
    fetchImpl:
      options.fetchImpl ||
      (async () =>
        new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })),
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    services,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('webhook endpoint authenticates, delivers to Telegram, suppresses duplicates, and records sanitized stats', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  // 1. Unauthorized request rejected
  const unauthRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'INFY', exchange: 'NSE', alertType: 'BUY', price: 1520 }),
  });
  assert.equal(unauthRes.status, 401);

  // 2. Valid webhook delivered
  const payload = {
    symbol: 'TCS',
    exchange: 'NSE',
    alertType: 'BUY',
    price: 4125.5,
    quantity: 5,
    sensitiveExtraField: 'must-not-be-stored-in-activity',
  };

  const okRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': 'dhan-webhook-secret-999',
    },
    body: JSON.stringify(payload),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.status, 'delivered');
  assert.equal(okBody.symbol, 'TCS');

  // 3. Duplicate within TTL blocked
  const dupRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': 'dhan-webhook-secret-999',
    },
    body: JSON.stringify(payload),
  });
  assert.equal(dupRes.status, 200);
  const dupBody = await dupRes.json();
  assert.equal(dupBody.status, 'duplicate');

  // 4. Malformed payload rejected
  const badRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': 'dhan-webhook-secret-999',
    },
    body: JSON.stringify({ exchange: 'NSE', price: -50 }),
  });
  assert.equal(badRes.status, 400);

  // 5. Verify shared in-memory stats and that sensitive extra fields were never saved
  const stats = srv.services.statsService.getOverviewStats();
  assert.equal(stats.totalWebhooks, 4);
  assert.equal(stats.deliveredAlerts, 1);
  assert.equal(stats.duplicatesBlocked, 1);
  assert.equal(stats.validationErrors, 1);
  assert.equal(stats.unauthorizedWebhooks, 1);

  const activity = srv.services.statsService.getActivity({});
  const serialized = JSON.stringify(activity.items);
  assert.equal(serialized.includes('must-not-be-stored-in-activity'), false);
  assert.equal(serialized.includes('dhan-webhook-secret-999'), false);
});

test('webhook endpoint records Telegram failures without affecting application health', async (t) => {
  const srv = await startTestServer({
    fetchImpl: async () =>
      new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
  });
  t.after(() => srv.close());

  const res = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': 'dhan-webhook-secret-999',
    },
    body: JSON.stringify({ symbol: 'HDFCBANK', exchange: 'NSE', alertType: 'SELL', price: 1680 }),
  });
  assert.equal(res.status, 502);

  const healthProbe = await fetch(`${srv.baseUrl}/health`);
  assert.equal(healthProbe.status, 200);

  const stats = srv.services.statsService.getOverviewStats();
  assert.equal(stats.failedNotifications, 1);
  assert.equal(srv.services.telegramClient.getHealthStatus().status, 'degraded');
});

test('webhook endpoint supports tv.dhan.co text/plain JSON and plain-text alert messages with URL or body secret', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  // 1. tv.dhan.co JSON message sent as text/plain with secret in JSON body
  const jsonTextRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: JSON.stringify({
      secret: 'dhan-webhook-secret-999',
      symbol: 'GODREJCP',
      exchange: 'NSE',
      alertType: 'BUY',
      price: 923.3,
    }),
  });
  assert.equal(jsonTextRes.status, 200);
  const jsonTextBody = await jsonTextRes.json();
  assert.equal(jsonTextBody.status, 'delivered');
  assert.equal(jsonTextBody.symbol, 'GODREJCP');

  // 2. tv.dhan.co default plain-text alert sent as text/plain with ?secret= in Webhook URL
  const plainTextRes = await fetch(`${srv.baseUrl}/webhook/dhan?secret=dhan-webhook-secret-999`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body: 'NSE:HCLTECH Crossing Up 1500.50',
  });
  assert.equal(plainTextRes.status, 200);
  const plainTextBody = await plainTextRes.json();
  assert.equal(plainTextBody.status, 'delivered');
  assert.equal(plainTextBody.symbol, 'HCLTECH');
  assert.equal(plainTextBody.exchange, 'NSE');
  assert.equal(plainTextBody.alertType, 'CROSSING_UP');

  // Ensure secret never leaked into activity log
  const activityJson = JSON.stringify(srv.services.statsService.getActivity({}).items);
  assert.equal(activityJson.includes('dhan-webhook-secret-999'), false);
});
