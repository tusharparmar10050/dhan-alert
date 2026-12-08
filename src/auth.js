import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'dtr_admin_session';

export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(a).digest();
  const digestB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return cookies;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const idx = pair.indexOf('=');
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const rawVal = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

export function isSecureRequest(req, isProduction = false) {
  if (!req) return isProduction;
  const protoHeader = String(req.get?.('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  return Boolean(req.secure || protoHeader === 'https' || isProduction);
}

export function buildCookieString(name, value, { maxAgeSeconds, secure, httpOnly = true }) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (httpOnly) {
    parts.push('HttpOnly');
  }
  if (secure) {
    parts.push('Secure');
    parts.push('SameSite=None');
    parts.push('Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

export function createAuthService(options = {}) {
  const envAdminToken = (options.adminToken || '').trim();
  const sessionSecret = options.sessionSecret || crypto.randomBytes(32).toString('hex');
  const sessionTtlMs = Math.max(60 * 1000, Number(options.sessionTtlMs) || 8 * 60 * 60 * 1000);
  const isProduction = Boolean(options.isProduction);
  const rateLimitMax = Math.max(1, Number(options.rateLimitMax) || 10);
  const rateLimitWindowMs = Math.max(1000, Number(options.rateLimitWindowMs) || 15 * 60 * 1000);
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : () => Date.now();

  /**
   * Optional first-run in-memory scrypt hash used ONLY when ADMIN_TOKEN env var is unset.
   * Locked permanently once claimed; always overridden when ADMIN_TOKEN is configured.
   */
  let runtimeClaim = null;

  /** @type {Map<string, { count: number, resetAt: number }>} */
  const rateLimitMap = new Map();
  const MAX_RATE_LIMIT_ENTRIES = 500;

  function signPayload(encodedPayload) {
    return crypto
      .createHmac('sha256', sessionSecret)
      .update(encodedPayload)
      .digest('base64url');
  }

  function createSessionToken() {
    const now = nowFn();
    const payload = {
      sub: 'admin',
      iat: Math.floor(now / 1000),
      exp: Math.floor((now + sessionTtlMs) / 1000),
      jti: crypto.randomBytes(12).toString('base64url'),
    };
    const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = signPayload(encodedPayload);
    return `${encodedPayload}.${signature}`;
  }

  function verifySessionToken(token) {
    if (!token || typeof token !== 'string') {
      return { valid: false, reason: 'missing' };
    }
    const parts = token.split('.');
    if (parts.length !== 2) {
      return { valid: false, reason: 'malformed' };
    }
    const [encodedPayload, providedSig] = parts;
    if (!encodedPayload || !providedSig) {
      return { valid: false, reason: 'malformed' };
    }

    const expectedSig = signPayload(encodedPayload);
    if (!timingSafeEqualString(providedSig, expectedSig)) {
      return { valid: false, reason: 'invalid_signature' };
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    } catch {
      return { valid: false, reason: 'invalid_payload' };
    }

    if (!payload || payload.sub !== 'admin' || typeof payload.exp !== 'number') {
      return { valid: false, reason: 'invalid_claims' };
    }

    const nowSec = Math.floor(nowFn() / 1000);
    if (payload.exp <= nowSec) {
      return { valid: false, reason: 'expired' };
    }

    return { valid: true, session: payload };
  }

  function needsInitialSetup() {
    return !envAdminToken && runtimeClaim === null;
  }

  function claimInitialToken(candidate) {
    if (envAdminToken) {
      return { ok: false, error: 'Admin token is managed via environment configuration.' };
    }
    if (runtimeClaim !== null) {
      return { ok: false, error: 'Initial admin token has already been configured.' };
    }
    if (typeof candidate !== 'string' || candidate.trim().length < 8) {
      return { ok: false, error: 'Admin token must be at least 8 characters long.' };
    }
    const trimmed = candidate.trim();
    const salt = crypto.randomBytes(16);
    const derivedKey = crypto.scryptSync(trimmed, salt, 32);
    runtimeClaim = { salt, derivedKey };
    return { ok: true };
  }

  function verifyAdminToken(candidate) {
    if (typeof candidate !== 'string' || !candidate.trim()) {
      return false;
    }
    const trimmed = candidate.trim();

    if (envAdminToken) {
      return timingSafeEqualString(trimmed, envAdminToken);
    }

    if (runtimeClaim) {
      const derived = crypto.scryptSync(trimmed, runtimeClaim.salt, 32);
      return crypto.timingSafeEqual(derived, runtimeClaim.derivedKey);
    }

    return false;
  }

  function getAuthSourceLabel() {
    if (envAdminToken) {
      return 'Environment variable (ADMIN_TOKEN)';
    }
    if (runtimeClaim) {
      return 'Session-claimed in-memory token (set ADMIN_TOKEN for production)';
    }
    return 'Awaiting initial setup (ADMIN_TOKEN not set)';
  }

  function pruneRateLimits(now) {
    for (const [key, record] of rateLimitMap.entries()) {
      if (record.resetAt <= now) {
        rateLimitMap.delete(key);
      }
    }
  }

  function checkRateLimit(clientKey) {
    const key = String(clientKey || 'unknown').slice(0, 64);
    const now = nowFn();
    pruneRateLimits(now);

    const record = rateLimitMap.get(key);
    if (!record || record.resetAt <= now) {
      return { allowed: true, remaining: rateLimitMax, retryAfterSeconds: 0 };
    }
    if (record.count >= rateLimitMax) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.max(1, Math.ceil((record.resetAt - now) / 1000)),
      };
    }
    return {
      allowed: true,
      remaining: Math.max(0, rateLimitMax - record.count),
      retryAfterSeconds: 0,
    };
  }

  function recordFailedLogin(clientKey) {
    const key = String(clientKey || 'unknown').slice(0, 64);
    const now = nowFn();
    pruneRateLimits(now);

    const existing = rateLimitMap.get(key);
    if (!existing || existing.resetAt <= now) {
      if (rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
        const oldest = rateLimitMap.keys().next().value;
        if (oldest !== undefined) rateLimitMap.delete(oldest);
      }
      rateLimitMap.set(key, { count: 1, resetAt: now + rateLimitWindowMs });
    } else {
      existing.count += 1;
    }
  }

  function clearRateLimit(clientKey) {
    const key = String(clientKey || 'unknown').slice(0, 64);
    rateLimitMap.delete(key);
  }

  function setSessionCookie(res, req, token) {
    const secure = isSecureRequest(req, isProduction);
    const cookieStr = buildCookieString(SESSION_COOKIE_NAME, token, {
      maxAgeSeconds: Math.floor(sessionTtlMs / 1000),
      secure,
      httpOnly: true,
    });
    res.setHeader('Set-Cookie', cookieStr);
  }

  function clearSessionCookie(res, req) {
    const secure = isSecureRequest(req, isProduction);
    const cookieStr = buildCookieString(SESSION_COOKIE_NAME, '', {
      maxAgeSeconds: 0,
      secure,
      httpOnly: true,
    });
    res.setHeader('Set-Cookie', cookieStr);
  }

  function verifyRequestSession(req) {
    const cookies = parseCookies(req.headers?.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    return verifySessionToken(token);
  }

  return {
    createSessionToken,
    verifySessionToken,
    verifyRequestSession,
    needsInitialSetup,
    claimInitialToken,
    verifyAdminToken,
    getAuthSourceLabel,
    checkRateLimit,
    recordFailedLogin,
    clearRateLimit,
    setSessionCookie,
    clearSessionCookie,
    sessionTtlMs,
  };
}
