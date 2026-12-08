import test from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramClient } from '../src/telegram.js';
import { createLogger } from '../src/logger.js';

test('telegram client retries recoverable 5xx and 429 failures then succeeds', async () => {
  const token = '123456789:ABCDEFghijklmnopQRSTUVwxyz123456';
  let calls = 0;
  const delays = [];

  const logger = createLogger({
    maxEntries: 50,
    mirrorToConsole: false,
    secrets: [token],
  });

  const client = createTelegramClient({
    botToken: token,
    chatId: '-1001234567890',
    maxRetries: 3,
    retryBaseDelayMs: 50,
    logger,
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (calls === 2) {
        return new Response(JSON.stringify({ ok: false, description: 'Internal Server Error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9001 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const result = await client.sendMessage('<b>Test Alert</b>');
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 3);
  assert.equal(result.messageId, 9001);
  assert.equal(delays.length, 2);
  assert.equal(delays[0], 1000);

  const health = client.getHealthStatus();
  assert.equal(health.status, 'healthy');
  assert.equal(health.totalSent, 1);
  assert.equal(health.totalRetries, 2);
  assert.equal(health.consecutiveFailures, 0);
});

test('telegram client does not retry non-recoverable 401 errors and redacts bot token', async () => {
  const token = '987654321:SECRETtokenValueThatMustNotLeak999';
  let calls = 0;

  const logger = createLogger({
    maxEntries: 50,
    mirrorToConsole: false,
    secrets: [token],
  });

  const client = createTelegramClient({
    botToken: token,
    chatId: '-100999888777',
    maxRetries: 3,
    retryBaseDelayMs: 10,
    logger,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1;
      return new Response(JSON.stringify({ ok: false, description: `Unauthorized for ${token}` }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });

  const result = await client.sendMessage('<b>Alert</b>');
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  assert.equal(result.error.includes(token), false);

  const health = client.getHealthStatus();
  assert.equal(health.status, 'degraded');
  assert.equal(health.consecutiveFailures, 1);
  assert.equal(health.lastErrorMessage.includes(token), false);
});

test('telegram client testConnection verifies bot via getMe and optionally sends a test alert', async () => {
  const token = '555444333:TESTconnectionTOKENabcde12345678';
  const calledUrls = [];

  const logger = createLogger({
    maxEntries: 50,
    mirrorToConsole: false,
    secrets: [token],
  });

  const client = createTelegramClient({
    botToken: token,
    chatId: '-1001122334455',
    maxRetries: 1,
    retryBaseDelayMs: 10,
    logger,
    sleepImpl: async () => {},
    fetchImpl: async (url) => {
      calledUrls.push(String(url));
      if (String(url).endsWith('/getMe')) {
        return new Response(
          JSON.stringify({ ok: true, result: { id: 123, username: 'dhan_relay_bot', first_name: 'Dhan Relay' } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 555 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    },
  });

  // 1. Verify-only mode calls getMe without posting to chat
  const verifyResult = await client.testConnection({ sendTestAlert: false });
  assert.equal(verifyResult.ok, true);
  assert.equal(verifyResult.botUsername, 'dhan_relay_bot');
  assert.equal(verifyResult.messageSent, false);
  assert.equal(calledUrls.length, 1);
  assert.ok(calledUrls[0].endsWith('/getMe'));

  // 2. Send-test mode calls getMe + sendMessage
  const sendResult = await client.testConnection({ sendTestAlert: true });
  assert.equal(sendResult.ok, true);
  assert.equal(sendResult.botUsername, 'dhan_relay_bot');
  assert.equal(sendResult.messageSent, true);
  assert.equal(sendResult.messageId, 555);
  assert.equal(calledUrls.length, 3);
  assert.ok(calledUrls[2].endsWith('/sendMessage'));
});
