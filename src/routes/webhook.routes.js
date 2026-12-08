import express from 'express';
import { timingSafeEqualString } from '../auth.js';
import { validateWebhookPayload } from '../validator.js';
import { formatTelegramAlert } from '../formatter.js';

function parsePlainTextAlert(rawText) {
  const cleaned = rawText.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    return null;
  }

  let exchange = 'NSE';
  let symbol = '';
  const tokens = cleaned.split(' ');
  const firstToken = tokens[0] || '';

  if (firstToken.includes(':')) {
    const [exPart, symPart] = firstToken.split(':');
    if (exPart) exchange = exPart.toUpperCase();
    if (symPart) symbol = symPart.toUpperCase();
  } else {
    symbol = firstToken.toUpperCase();
  }

  let alertType = 'ALERT';
  const upper = cleaned.toUpperCase();
  if (/\bBUY\b|\bLONG\b/.test(upper)) alertType = 'BUY';
  else if (/\bSELL\b|\bSHORT\b/.test(upper)) alertType = 'SELL';
  else if (/\bCROSSING UP\b|\bGREATER THAN\b/.test(upper)) alertType = 'CROSSING_UP';
  else if (/\bCROSSING DOWN\b|\bLESS THAN\b/.test(upper)) alertType = 'CROSSING_DOWN';
  else if (/\bCROSSING\b/.test(upper)) alertType = 'CROSSING';

  const priceMatch = cleaned.match(/\b(\d+(?:,\d+)*(?:\.\d+)?)\b(?!.*\b\d)/);
  const price = priceMatch ? Number(priceMatch[1].replace(/,/g, '')) : null;

  return {
    symbol,
    exchange,
    alertType,
    price: Number.isFinite(price) ? price : null,
    message: cleaned.slice(0, 240),
  };
}

function normalizeWebhookBody(rawBody) {
  if (typeof rawBody === 'string') {
    const trimmed = rawBody.trim();
    if (!trimmed) {
      return null;
    }
    if (trimmed.startsWith('{')) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
    return parsePlainTextAlert(trimmed);
  }
  return rawBody;
}

function extractWebhookSecret(req, parsedBody) {
  const headerSecret = req.get('x-webhook-secret') || req.get('x-dhan-webhook-secret');
  if (headerSecret) {
    return headerSecret.trim();
  }

  const authHeader = req.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return authHeader.slice(7).trim();
  }

  if (typeof req.query?.secret === 'string' && req.query.secret.trim()) {
    return req.query.secret.trim();
  }

  if (parsedBody && typeof parsedBody === 'object' && typeof parsedBody.secret === 'string' && parsedBody.secret.trim()) {
    return parsedBody.secret.trim();
  }

  return '';
}

export function createWebhookRouter({ config, dedupeStore, telegramClient, statsService, logger }) {
  const router = express.Router();

  async function handleWebhook(req, res) {
    try {
      const parsedBody = normalizeWebhookBody(req.body);

      // 1. Authenticate webhook request if WEBHOOK_SECRET is configured
      if (config.webhookSecret) {
        const providedSecret = extractWebhookSecret(req, parsedBody);
        if (!providedSecret || !timingSafeEqualString(providedSecret, config.webhookSecret)) {
          statsService.recordActivity({
            symbol: 'UNKNOWN',
            exchange: 'N/A',
            alertType: 'AUTH_FAIL',
            price: null,
            status: 'unauthorized',
            errorMessage: 'Invalid or missing webhook secret.',
            attempts: 0,
          });
          logger.warn('webhook.unauthorized', 'Rejected webhook request with invalid or missing secret.', {
            path: req.path,
            ip: req.ip,
          });
          return res.status(401).json({
            ok: false,
            status: 'unauthorized',
            error: 'Unauthorized webhook request.',
          });
        }
      }

      // 2. Validate and normalize payload
      const validation = validateWebhookPayload(parsedBody);
      if (!validation.valid) {
        const errorText = validation.errors.join(' ');
        statsService.recordActivity({
          symbol: typeof parsedBody?.symbol === 'string' ? parsedBody.symbol.slice(0, 40) : 'INVALID',
          exchange: typeof parsedBody?.exchange === 'string' ? parsedBody.exchange.slice(0, 24) : 'N/A',
          alertType: 'VALIDATION_ERR',
          price: null,
          status: 'rejected',
          errorMessage: errorText,
          attempts: 0,
        });
        logger.warn('webhook.validation_failed', 'Rejected malformed webhook payload.', {
          errors: validation.errors,
        });
        return res.status(400).json({
          ok: false,
          status: 'rejected',
          errors: validation.errors,
        });
      }

      const alert = validation.data;

      // 3. Deduplicate within configured TTL window
      const dedupeResult = dedupeStore.checkAndRecord(alert);
      if (dedupeResult.isDuplicate) {
        statsService.recordActivity({
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          price: alert.price,
          status: 'duplicate',
          errorMessage: null,
          attempts: 0,
        });
        logger.info('webhook.duplicate_blocked', `Duplicate alert suppressed for ${alert.symbol}`, {
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          remainingMs: dedupeResult.remainingMs,
        });
        return res.status(200).json({
          ok: true,
          status: 'duplicate',
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          message: 'Duplicate alert suppressed within configured deduplication window.',
        });
      }

      // 4. Format alert and deliver to Telegram
      const formattedMessage = formatTelegramAlert(alert);
      const delivery = await telegramClient.sendMessage(formattedMessage);

      if (delivery.ok) {
        statsService.recordActivity({
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          price: alert.price,
          status: 'delivered',
          errorMessage: null,
          attempts: delivery.attempts,
        });
        logger.info('webhook.delivered', `Delivered ${alert.alertType} alert for ${alert.symbol}`, {
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          attempts: delivery.attempts,
          messageId: delivery.messageId,
        });
        return res.status(200).json({
          ok: true,
          status: 'delivered',
          symbol: alert.symbol,
          exchange: alert.exchange,
          alertType: alert.alertType,
          attempts: delivery.attempts,
          messageId: delivery.messageId,
        });
      }

      // 5. Record delivery failure
      statsService.recordActivity({
        symbol: alert.symbol,
        exchange: alert.exchange,
        alertType: alert.alertType,
        price: alert.price,
        status: 'failed',
        errorMessage: delivery.error,
        attempts: delivery.attempts,
      });

      const httpStatus = delivery.statusCode === 503 ? 503 : 502;
      return res.status(httpStatus).json({
        ok: false,
        status: 'failed',
        symbol: alert.symbol,
        attempts: delivery.attempts,
        error: delivery.error,
      });
    } catch (err) {
      const safeMsg = logger.redact(err?.message || 'Unexpected webhook processing error');
      logger.error('webhook.internal_error', safeMsg);
      return res.status(500).json({
        ok: false,
        status: 'error',
        error: 'Internal webhook processing error.',
      });
    }
  }

  router.post('/webhook/dhan', handleWebhook);
  router.post('/webhook', handleWebhook);

  return router;
}
