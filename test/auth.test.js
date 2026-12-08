import test from 'node:test';
import assert from 'node:assert/strict';
import { createAuthService } from '../src/auth.js';

test('auth service verifies ADMIN_TOKEN, signs/verifies sessions, and rejects tampered or expired tokens', () => {
  let now = 1_700_000_000_000;
  const auth = createAuthService({
    adminToken: 'super-secret-admin-token-42',
    sessionSecret: 'test-signing-key-only',
    sessionTtlMs: 60_000,
    nowFn: () => now,
  });

  assert.equal(auth.needsInitialSetup(), false);
  assert.equal(auth.verifyAdminToken('super-secret-admin-token-42'), true);
  assert.equal(auth.verifyAdminToken('wrong-token'), false);

  const sessionToken = auth.createSessionToken();
  const validCheck = auth.verifySessionToken(sessionToken);
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.session.sub, 'admin');

  // Tamper signature
  const tampered = sessionToken.slice(0, -2) + 'xx';
  const tamperCheck = auth.verifySessionToken(tampered);
  assert.equal(tamperCheck.valid, false);
  assert.equal(tamperCheck.reason, 'invalid_signature');

  // Advance clock past expiration
  now += 61_000;
  const expiredCheck = auth.verifySessionToken(sessionToken);
  assert.equal(expiredCheck.valid, false);
  assert.equal(expiredCheck.reason, 'expired');
});

test('auth service enforces per-IP login rate limiting and supports one-time initial claim when ADMIN_TOKEN is unset', () => {
  let now = 1_700_000_000_000;
  const auth = createAuthService({
    adminToken: '',
    rateLimitMax: 3,
    rateLimitWindowMs: 60_000,
    nowFn: () => now,
  });

  assert.equal(auth.needsInitialSetup(), true);
  const claim1 = auth.claimInitialToken('claimed-token-1234');
  assert.equal(claim1.ok, true);
  assert.equal(auth.needsInitialSetup(), false);

  // Subsequent claim attempts must be rejected
  const claim2 = auth.claimInitialToken('another-token-9999');
  assert.equal(claim2.ok, false);

  assert.equal(auth.verifyAdminToken('claimed-token-1234'), true);
  assert.equal(auth.verifyAdminToken('wrong-token'), false);

  // Rate limit checks
  for (let i = 0; i < 3; i += 1) {
    assert.equal(auth.checkRateLimit('203.0.113.10').allowed, true);
    auth.recordFailedLogin('203.0.113.10');
  }
  const blocked = auth.checkRateLimit('203.0.113.10');
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds > 0);

  // Window resets after expiry
  now += 61_000;
  assert.equal(auth.checkRateLimit('203.0.113.10').allowed, true);
});
