export function sanitizeNextPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return '/dashboard';
  }
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('/dashboard') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return '/dashboard';
  }
  return trimmed;
}

export function requireDashboardAuth(authService) {
  return (req, res, next) => {
    const result = authService.verifyRequestSession(req);
    if (!result.valid) {
      const nextTarget = sanitizeNextPath(req.originalUrl || '/dashboard');
      const query = nextTarget !== '/dashboard' ? `?next=${encodeURIComponent(nextTarget)}` : '';
      return res.redirect(302, `/dashboard/login${query}`);
    }
    req.adminSession = result.session;
    res.setHeader('Cache-Control', 'no-store');
    return next();
  };
}

export function requireApiAuth(authService) {
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const result = authService.verifyRequestSession(req);
    if (!result.valid) {
      return res.status(401).json({
        ok: false,
        error: 'Authentication required',
        reason: result.reason,
      });
    }
    req.adminSession = result.session;
    return next();
  };
}

export function verifySameOrigin(req, res, next) {
  const expectedHost = String(req.get('x-forwarded-host') || req.get('host') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  if (!expectedHost) {
    return next();
  }

  const origin = req.get('origin');
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost !== expectedHost) {
        return res.status(403).send('Forbidden: cross-origin request rejected.');
      }
      return next();
    } catch {
      return res.status(403).send('Forbidden: invalid origin header.');
    }
  }

  const referer = req.get('referer');
  if (referer) {
    try {
      const refererHost = new URL(referer).host.toLowerCase();
      if (refererHost !== expectedHost) {
        return res.status(403).send('Forbidden: cross-origin referer rejected.');
      }
    } catch {
      return res.status(403).send('Forbidden: invalid referer header.');
    }
  }

  return next();
}
