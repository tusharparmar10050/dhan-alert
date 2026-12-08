import express from 'express';
import { getSafeConfigSummary } from '../config.js';
import { requireDashboardAuth, sanitizeNextPath, verifySameOrigin } from '../middleware/auth.middleware.js';
import { buildHealthSnapshot } from './api.routes.js';

function renderLayout(res, viewPath, pageLocals, logger) {
  res.app.render(viewPath, pageLocals, (viewErr, bodyHtml) => {
    if (viewErr) {
      logger?.error('dashboard.render_error', `Failed rendering view ${viewPath}: ${viewErr.message}`);
      return res.status(500).send('Dashboard view temporarily unavailable. Webhook relay continues operating normally.');
    }
    return res.render(
      'layouts/main',
      {
        ...pageLocals,
        body: bodyHtml,
      },
      (layoutErr, fullHtml) => {
        if (layoutErr) {
          logger?.error('dashboard.layout_error', `Failed rendering main layout: ${layoutErr.message}`);
          return res.status(500).send('Dashboard layout temporarily unavailable. Webhook relay continues operating normally.');
        }
        return res.status(200).send(fullHtml);
      }
    );
  });
}

export function createDashboardRouter({ config, authService, statsService, telegramClient, dedupeStore, logger }) {
  const router = express.Router();
  const dashboardGuard = requireDashboardAuth(authService);

  // Public auth routes
  router.get('/dashboard/login', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const existing = authService.verifyRequestSession(req);
    if (existing.valid) {
      return res.redirect(302, '/dashboard');
    }

    const nextPath = sanitizeNextPath(req.query.next);
    return res.render('auth/login', {
      title: 'Sign In · Dhan Telegram Relay',
      needsInitialSetup: authService.needsInitialSetup(),
      error: null,
      notice: req.query.loggedOut === '1' ? 'You have been signed out.' : null,
      nextPath,
      rateLimited: false,
    });
  });

  router.post('/dashboard/setup', verifySameOrigin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!authService.needsInitialSetup()) {
      return res.status(403).render('auth/login', {
        title: 'Sign In · Dhan Telegram Relay',
        needsInitialSetup: false,
        error: 'Initial setup is already locked. Sign in with your configured admin token.',
        notice: null,
        nextPath: '/dashboard',
        rateLimited: false,
      });
    }

    const token = typeof req.body?.adminToken === 'string' ? req.body.adminToken.trim() : '';
    const confirmToken = typeof req.body?.confirmToken === 'string' ? req.body.confirmToken.trim() : '';

    if (token.length < 8) {
      return res.status(400).render('auth/login', {
        title: 'Initial Setup · Dhan Telegram Relay',
        needsInitialSetup: true,
        error: 'Choose an admin token with at least 8 characters.',
        notice: null,
        nextPath: '/dashboard',
        rateLimited: false,
      });
    }

    if (token !== confirmToken) {
      return res.status(400).render('auth/login', {
        title: 'Initial Setup · Dhan Telegram Relay',
        needsInitialSetup: true,
        error: 'Admin token confirmation does not match.',
        notice: null,
        nextPath: '/dashboard',
        rateLimited: false,
      });
    }

    const claim = authService.claimInitialToken(token);
    if (!claim.ok) {
      return res.status(400).render('auth/login', {
        title: 'Sign In · Dhan Telegram Relay',
        needsInitialSetup: authService.needsInitialSetup(),
        error: claim.error,
        notice: null,
        nextPath: '/dashboard',
        rateLimited: false,
      });
    }

    const sessionToken = authService.createSessionToken();
    authService.setSessionCookie(res, req, sessionToken);
    logger.info('auth.initial_setup_claimed', 'Initial in-memory admin token configured for dashboard access.');
    return res.redirect(302, '/dashboard');
  });

  router.post('/dashboard/login', verifySameOrigin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const nextPath = sanitizeNextPath(req.body?.next);

    if (authService.needsInitialSetup()) {
      return res.status(400).render('auth/login', {
        title: 'Initial Setup · Dhan Telegram Relay',
        needsInitialSetup: true,
        error: 'Configure an initial admin token below or set ADMIN_TOKEN in your environment.',
        notice: null,
        nextPath,
        rateLimited: false,
      });
    }

    const limitStatus = authService.checkRateLimit(clientIp);
    if (!limitStatus.allowed) {
      res.setHeader('Retry-After', String(limitStatus.retryAfterSeconds));
      logger.warn('auth.rate_limited', 'Blocked login attempt due to rate limit.', {
        retryAfterSeconds: limitStatus.retryAfterSeconds,
      });
      return res.status(429).render('auth/login', {
        title: 'Sign In · Dhan Telegram Relay',
        needsInitialSetup: false,
        error: `Too many failed login attempts. Try again in ${limitStatus.retryAfterSeconds} seconds.`,
        notice: null,
        nextPath,
        rateLimited: true,
      });
    }

    const candidateToken = typeof req.body?.adminToken === 'string' ? req.body.adminToken : '';
    const valid = authService.verifyAdminToken(candidateToken);

    if (!valid) {
      authService.recordFailedLogin(clientIp);
      logger.warn('auth.login_failed', 'Invalid admin token submitted on dashboard login.');
      return res.status(401).render('auth/login', {
        title: 'Sign In · Dhan Telegram Relay',
        needsInitialSetup: false,
        error: 'Invalid admin token. Verify ADMIN_TOKEN and try again.',
        notice: null,
        nextPath,
        rateLimited: false,
      });
    }

    authService.clearRateLimit(clientIp);
    const sessionToken = authService.createSessionToken();
    authService.setSessionCookie(res, req, sessionToken);
    logger.info('auth.login_success', 'Admin signed in to dashboard.');
    return res.redirect(302, nextPath);
  });

  router.post('/dashboard/logout', verifySameOrigin, (req, res) => {
    authService.clearSessionCookie(res, req);
    logger.info('auth.logout', 'Admin signed out of dashboard.');
    return res.redirect(302, '/dashboard/login?loggedOut=1');
  });

  // Protected dashboard pages
  router.get('/dashboard', dashboardGuard, (_req, res) => {
    const stats = statsService.getOverviewStats();
    const telegram = telegramClient.getHealthStatus();
    const dedupe = dedupeStore.getStatus();
    const recentActivity = statsService.getRecentActivity(8);

    return renderLayout(
      res,
      'dashboard/overview',
      {
        title: 'Overview · Dhan Telegram Relay',
        pageTitle: 'Overview',
        pageSubtitle: 'Live in-memory relay metrics and recent webhook deliveries',
        activeNav: 'overview',
        pollPage: 'overview',
        stats,
        telegram,
        dedupe,
        recentActivity,
        generatedAt: new Date().toISOString(),
      },
      logger
    );
  });

  router.get('/dashboard/activity', dashboardGuard, (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search : '';
    const page = Number.parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Number.parseInt(String(req.query.limit || '20'), 10) || 20;

    const activity = statsService.getActivity({ status, search, page, limit });

    return renderLayout(
      res,
      'dashboard/activity',
      {
        title: 'Webhook Activity · Dhan Telegram Relay',
        pageTitle: 'Webhook Activity',
        pageSubtitle: 'Sanitized delivery ledger of recent Dhan webhook events',
        activeNav: 'activity',
        pollPage: 'activity',
        activity,
        filters: { status, search, page: activity.page, limit: activity.limit },
        generatedAt: new Date().toISOString(),
      },
      logger
    );
  });

  router.get('/dashboard/settings', dashboardGuard, (_req, res) => {
    const telegram = telegramClient.getHealthStatus();
    const settings = getSafeConfigSummary(config, telegram, authService);

    return renderLayout(
      res,
      'dashboard/settings',
      {
        title: 'Telegram Settings · Dhan Telegram Relay',
        pageTitle: 'Telegram & Relay Settings',
        pageSubtitle: 'Read-only runtime configuration with secrets masked on the server',
        activeNav: 'settings',
        pollPage: 'none',
        settings,
        generatedAt: new Date().toISOString(),
      },
      logger
    );
  });

  router.get('/dashboard/health', dashboardGuard, (_req, res) => {
    const health = buildHealthSnapshot({
      config,
      statsService,
      telegramClient,
      dedupeStore,
      logger,
    });

    return renderLayout(
      res,
      'dashboard/health',
      {
        title: 'System Health · Dhan Telegram Relay',
        pageTitle: 'System Health',
        pageSubtitle: 'Runtime diagnostics separating application health from Telegram API reachability',
        activeNav: 'health',
        pollPage: 'health',
        health,
        generatedAt: new Date().toISOString(),
      },
      logger
    );
  });

  router.get('/dashboard/logs', dashboardGuard, (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level.toUpperCase() : 'ALL';
    const logs = logger.getLogs({ level, limit: 100 });

    return renderLayout(
      res,
      'dashboard/logs',
      {
        title: 'Application Logs · Dhan Telegram Relay',
        pageTitle: 'Application Logs',
        pageSubtitle: 'Bounded in-memory structured event stream with automatic secret redaction',
        activeNav: 'logs',
        pollPage: 'logs',
        logs,
        activeLevel: ['INFO', 'WARN', 'ERROR'].includes(level) ? level : 'ALL',
        generatedAt: new Date().toISOString(),
      },
      logger
    );
  });

  return router;
}
