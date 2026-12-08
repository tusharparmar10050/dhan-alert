import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';

const BOT_TOKEN = '555666777:SUPERsecretBOTtokenVALUE9876543210';
const WEBHOOK_SECRET = 'ultra-secret-webhook-key-777';
const ADMIN_TOKEN = 'admin-console-token-123456';

async function startDashboardServer() {
  const { app, services } = createApp({
    env: {
      NODE_ENV: 'test',
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_CHAT_ID: '-1009876543210',
      WEBHOOK_SECRET,
      ADMIN_TOKEN,
      DEDUPE_TTL_SECONDS: '90',
      TELEGRAM_MAX_RETRIES: '2',
      TELEGRAM_RETRY_BASE_DELAY_MS: '10',
    },
    mirrorToConsole: false,
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      if (String(url).endsWith('/getMe')) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 99, username: 'dhan_alert_bot', first_name: 'Dhan Alert' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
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

test('dashboard pages and API endpoints require authentication and never expose secrets', async (t) => {
  const srv = await startDashboardServer();
  t.after(() => srv.close());

  // 1. Unauthenticated access to dashboard redirects to login
  const unauthPage = await fetch(`${srv.baseUrl}/dashboard`, { redirect: 'manual' });
  assert.equal(unauthPage.status, 302);
  assert.equal(unauthPage.headers.get('location'), '/dashboard/login');

  // 2. Unauthenticated access to protected API returns 401 JSON
  for (const endpoint of [
    '/api/dashboard/stats',
    '/api/dashboard/activity',
    '/api/dashboard/logs',
    '/api/dashboard/health',
  ]) {
    const res = await fetch(`${srv.baseUrl}${endpoint}`);
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.ok, false);
  }

  // 3. Process a real webhook so dashboard displays actual in-memory stats
  const hookRes = await fetch(`${srv.baseUrl}/webhook/dhan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Webhook-Secret': WEBHOOK_SECRET,
    },
    body: JSON.stringify({ symbol: 'NIFTY24DEC', exchange: 'NFO', alertType: 'BUY', price: 24650.75 }),
  });
  assert.equal(hookRes.status, 200);

  // 4. Sign in via POST /dashboard/login
  const loginRes = await fetch(`${srv.baseUrl}/dashboard/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ adminToken: ADMIN_TOKEN }).toString(),
  });
  assert.equal(loginRes.status, 302);
  assert.equal(loginRes.headers.get('location'), '/dashboard');

  const setCookie = loginRes.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('HttpOnly'));
  const cookieHeader = setCookie.split(';')[0];

  // 5. Render all 5 EJS dashboard views and verify real metrics & zero secret leaks
  const pages = [
    { path: '/dashboard', expectText: 'NIFTY24DEC' },
    { path: '/dashboard/activity', expectText: 'NIFTY24DEC' },
    { path: '/dashboard/settings', expectText: '90 seconds' },
    { path: '/dashboard/health', expectText: 'Application Runtime Health' },
    { path: '/dashboard/logs', expectText: 'webhook.delivered' },
  ];

  for (const page of pages) {
    const res = await fetch(`${srv.baseUrl}${page.path}`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(res.status, 200, `Expected 200 on ${page.path}`);
    const html = await res.text();
    assert.ok(html.includes(page.expectText), `Expected "${page.expectText}" on ${page.path}`);
    assert.equal(html.includes(BOT_TOKEN), false, `Bot token leaked on ${page.path}`);
    assert.equal(html.includes(WEBHOOK_SECRET), false, `Webhook secret leaked on ${page.path}`);
    assert.equal(html.includes(ADMIN_TOKEN), false, `Admin token leaked on ${page.path}`);
  }

  // 6. Verify authenticated JSON API endpoints return consistent structures & live metrics
  const statsApi = await (await fetch(`${srv.baseUrl}/api/dashboard/stats`, { headers: { Cookie: cookieHeader } })).json();
  assert.equal(statsApi.ok, true);
  assert.equal(statsApi.data.stats.totalWebhooks, 1);
  assert.equal(statsApi.data.stats.deliveredAlerts, 1);

  const activityApi = await (
    await fetch(`${srv.baseUrl}/api/dashboard/activity?status=delivered&search=NIFTY`, {
      headers: { Cookie: cookieHeader },
    })
  ).json();
  assert.equal(activityApi.ok, true);
  assert.equal(activityApi.data.total, 1);
  assert.equal(activityApi.data.items[0].symbol, 'NIFTY24DEC');

  const healthApi = await (await fetch(`${srv.baseUrl}/api/dashboard/health`, { headers: { Cookie: cookieHeader } })).json();
  assert.equal(healthApi.ok, true);
  assert.equal(healthApi.data.application.status, 'healthy');
  assert.equal(healthApi.data.telegram.status, 'healthy');

  const logsApi = await (await fetch(`${srv.baseUrl}/api/dashboard/logs?level=INFO`, { headers: { Cookie: cookieHeader } })).json();
  assert.equal(logsApi.ok, true);
  assert.ok(logsApi.data.items.length >= 1);

  // 6b. Verify bot connection test endpoint requires auth and works for both verify and send modes
  const unauthTest = await fetch(`${srv.baseUrl}/api/dashboard/test-telegram`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'verify' }),
  });
  assert.equal(unauthTest.status, 401);

  const verifyBotRes = await fetch(`${srv.baseUrl}/api/dashboard/test-telegram`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'verify' }),
  });
  assert.equal(verifyBotRes.status, 200);
  const verifyBotBody = await verifyBotRes.json();
  assert.equal(verifyBotBody.ok, true);
  assert.equal(verifyBotBody.data.botUsername, 'dhan_alert_bot');
  assert.equal(verifyBotBody.data.messageSent, false);
  assert.equal(JSON.stringify(verifyBotBody).includes(BOT_TOKEN), false);

  const sendTestRes = await fetch(`${srv.baseUrl}/api/dashboard/test-telegram`, {
    method: 'POST',
    headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'send' }),
  });
  assert.equal(sendTestRes.status, 200);
  const sendTestBody = await sendTestRes.json();
  assert.equal(sendTestBody.ok, true);
  assert.equal(sendTestBody.data.messageSent, true);
  assert.equal(sendTestBody.data.messageId, 777);

  // 7. Sign out clears session cookie
  const logoutRes = await fetch(`${srv.baseUrl}/dashboard/logout`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(logoutRes.status, 302);
  assert.ok(logoutRes.headers.get('set-cookie')?.includes('Max-Age=0'));
});
