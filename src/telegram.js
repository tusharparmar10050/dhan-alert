function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableHttpStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

export function createTelegramClient(options = {}) {
  const botToken = (options.botToken || '').trim();
  const chatId = (options.chatId || '').trim();
  const apiBaseUrl = (options.apiBaseUrl || 'https://api.telegram.org').replace(/\/+$/, '');
  const maxRetries = Math.max(0, Number(options.maxRetries ?? 3));
  const retryBaseDelayMs = Math.max(10, Number(options.retryBaseDelayMs ?? 500));
  const timeoutMs = Math.max(500, Number(options.timeoutMs ?? 8000));
  const logger = options.logger;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const sleepImpl = options.sleepImpl || defaultSleep;

  const isConfigured = Boolean(botToken && chatId);

  const healthState = {
    configured: isConfigured,
    status: isConfigured ? 'standby' : 'not_configured',
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: null,
    consecutiveFailures: 0,
    totalSent: 0,
    totalFailed: 0,
    totalRetries: 0,
  };

  function safeErrorText(raw) {
    if (logger && typeof logger.redact === 'function') {
      return logger.redact(raw);
    }
    return String(raw || 'Unknown Telegram error').replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_BOT_TOKEN]');
  }

  async function sendMessage(text) {
    if (!isConfigured) {
      const errMsg = 'Telegram integration is not configured (missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID).';
      healthState.status = 'not_configured';
      healthState.lastErrorAt = new Date().toISOString();
      healthState.lastErrorMessage = errMsg;
      return {
        ok: false,
        attempts: 0,
        retryable: false,
        statusCode: 503,
        error: errMsg,
      };
    }

    const endpoint = `${apiBaseUrl}/bot${botToken}/sendMessage`;
    const totalMaxAttempts = 1 + maxRetries;
    let lastError = 'Telegram delivery failed';
    let lastStatusCode = 502;
    let lastRetryable = false;

    for (let attempt = 1; attempt <= totalMaxAttempts; attempt += 1) {
      healthState.lastAttemptAt = new Date().toISOString();
      if (attempt > 1) {
        healthState.totalRetries += 1;
      }

      try {
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        let payload = null;
        try {
          payload = await response.json();
        } catch {
          payload = null;
        }

        if (response.ok && payload && payload.ok === true) {
          const nowIso = new Date().toISOString();
          healthState.status = 'healthy';
          healthState.lastSuccessAt = nowIso;
          healthState.consecutiveFailures = 0;
          healthState.lastErrorMessage = null;
          healthState.totalSent += 1;

          return {
            ok: true,
            attempts: attempt,
            messageId: payload.result?.message_id ?? null,
          };
        }

        const retryable = isRetryableHttpStatus(response.status);
        const description = payload?.description || `HTTP ${response.status}`;
        lastError = safeErrorText(`Telegram API error (${response.status}): ${description}`);
        lastStatusCode = response.status;
        lastRetryable = retryable;

        if (!retryable || attempt >= totalMaxAttempts) {
          break;
        }

        const retryAfterSec = Number(payload?.parameters?.retry_after);
        const delayMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(retryAfterSec * 1000, 15000)
          : retryBaseDelayMs * Math.pow(2, attempt - 1);

        logger?.warn('telegram.retry', `Retrying Telegram delivery after HTTP ${response.status}`, {
          attempt,
          nextAttempt: attempt + 1,
          delayMs,
          statusCode: response.status,
        });

        await sleepImpl(delayMs);
      } catch (err) {
        const errName = err?.name === 'TimeoutError' || err?.name === 'AbortError'
          ? 'Telegram request timed out'
          : (err?.message || 'Network error contacting Telegram API');

        lastError = safeErrorText(errName);
        lastStatusCode = 502;
        lastRetryable = true;

        if (attempt >= totalMaxAttempts) {
          break;
        }

        const delayMs = retryBaseDelayMs * Math.pow(2, attempt - 1);
        logger?.warn('telegram.retry', 'Retrying Telegram delivery after network failure', {
          attempt,
          nextAttempt: attempt + 1,
          delayMs,
          error: lastError,
        });

        await sleepImpl(delayMs);
      }
    }

    healthState.consecutiveFailures += 1;
    healthState.totalFailed += 1;
    healthState.lastErrorAt = new Date().toISOString();
    healthState.lastErrorMessage = lastError;
    healthState.status = healthState.consecutiveFailures >= 2 ? 'unreachable' : 'degraded';

    logger?.error('telegram.delivery_failed', lastError, {
      attempts: Math.min(totalMaxAttempts, lastRetryable ? totalMaxAttempts : 1),
      statusCode: lastStatusCode,
      consecutiveFailures: healthState.consecutiveFailures,
    });

    return {
      ok: false,
      attempts: lastRetryable ? totalMaxAttempts : 1,
      retryable: lastRetryable,
      statusCode: lastStatusCode,
      error: lastError,
    };
  }

  async function testConnection({ sendTestAlert = false } = {}) {
    if (!botToken) {
      const errMsg = 'Telegram bot token is not configured (set TELEGRAM_BOT_TOKEN).';
      healthState.status = 'not_configured';
      healthState.lastErrorAt = new Date().toISOString();
      healthState.lastErrorMessage = errMsg;
      return {
        ok: false,
        statusCode: 503,
        botUsername: null,
        botFirstName: null,
        messageSent: false,
        messageId: null,
        latencyMs: 0,
        error: errMsg,
      };
    }

    const startedMs = Date.now();
    const getMeEndpoint = `${apiBaseUrl}/bot${botToken}/getMe`;
    healthState.lastAttemptAt = new Date().toISOString();

    let botUsername = null;
    let botFirstName = null;

    try {
      const response = await fetchImpl(getMeEndpoint, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs),
      });

      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }

      if (!response.ok || !payload || payload.ok !== true) {
        const description = payload?.description || `HTTP ${response.status}`;
        const errMsg = safeErrorText(`Telegram getMe failed (${response.status}): ${description}`);
        healthState.consecutiveFailures += 1;
        healthState.lastErrorAt = new Date().toISOString();
        healthState.lastErrorMessage = errMsg;
        healthState.status = healthState.consecutiveFailures >= 2 ? 'unreachable' : 'degraded';
        logger?.warn('telegram.connection_test_failed', errMsg, { mode: sendTestAlert ? 'send' : 'verify' });

        return {
          ok: false,
          statusCode: response.status || 502,
          botUsername: null,
          botFirstName: null,
          messageSent: false,
          messageId: null,
          latencyMs: Date.now() - startedMs,
          error: errMsg,
        };
      }

      botUsername = payload.result?.username || null;
      botFirstName = payload.result?.first_name || null;
    } catch (err) {
      const errName = err?.name === 'TimeoutError' || err?.name === 'AbortError'
        ? 'Telegram connection test timed out'
        : (err?.message || 'Network error contacting Telegram API');
      const errMsg = safeErrorText(errName);
      healthState.consecutiveFailures += 1;
      healthState.lastErrorAt = new Date().toISOString();
      healthState.lastErrorMessage = errMsg;
      healthState.status = healthState.consecutiveFailures >= 2 ? 'unreachable' : 'degraded';
      logger?.warn('telegram.connection_test_failed', errMsg, { mode: sendTestAlert ? 'send' : 'verify' });

      return {
        ok: false,
        statusCode: 502,
        botUsername: null,
        botFirstName: null,
        messageSent: false,
        messageId: null,
        latencyMs: Date.now() - startedMs,
        error: errMsg,
      };
    }

    if (sendTestAlert) {
      if (!chatId) {
        const errMsg = 'Bot token is valid, but TELEGRAM_CHAT_ID is not configured.';
        return {
          ok: false,
          statusCode: 503,
          botUsername,
          botFirstName,
          messageSent: false,
          messageId: null,
          latencyMs: Date.now() - startedMs,
          error: errMsg,
        };
      }

      const nowIso = new Date().toISOString();
      const testText = [
        '<b>Dhan Telegram Relay · Connection Test</b>',
        '',
        'Bot connection and chat delivery verified successfully.',
        `<b>Time (UTC):</b> <code>${nowIso}</code>`,
      ].join('\n');

      const delivery = await sendMessage(testText);
      const latencyMs = Date.now() - startedMs;

      if (!delivery.ok) {
        return {
          ok: false,
          statusCode: delivery.statusCode || 502,
          botUsername,
          botFirstName,
          messageSent: false,
          messageId: null,
          latencyMs,
          error: delivery.error,
        };
      }

      logger?.info('telegram.connection_test_passed', 'Verified Telegram bot and delivered test message.', {
        botUsername,
        messageId: delivery.messageId,
        latencyMs,
      });

      return {
        ok: true,
        statusCode: 200,
        botUsername,
        botFirstName,
        messageSent: true,
        messageId: delivery.messageId,
        latencyMs,
        error: null,
      };
    }

    const latencyMs = Date.now() - startedMs;
    healthState.status = isConfigured ? 'healthy' : 'not_configured';
    healthState.lastSuccessAt = new Date().toISOString();
    healthState.consecutiveFailures = 0;
    healthState.lastErrorMessage = null;

    logger?.info('telegram.connection_test_passed', 'Verified Telegram bot token via getMe.', {
      botUsername,
      latencyMs,
    });

    return {
      ok: true,
      statusCode: 200,
      botUsername,
      botFirstName,
      messageSent: false,
      messageId: null,
      latencyMs,
      error: null,
    };
  }

  function getHealthStatus() {
    return {
      configured: healthState.configured,
      status: healthState.status,
      lastAttemptAt: healthState.lastAttemptAt,
      lastSuccessAt: healthState.lastSuccessAt,
      lastErrorAt: healthState.lastErrorAt,
      lastErrorMessage: healthState.lastErrorMessage,
      consecutiveFailures: healthState.consecutiveFailures,
      totalSent: healthState.totalSent,
      totalFailed: healthState.totalFailed,
      totalRetries: healthState.totalRetries,
      maxRetryAttempts: maxRetries,
    };
  }

  return {
    sendMessage,
    testConnection,
    getHealthStatus,
    isConfigured: () => isConfigured,
  };
}
