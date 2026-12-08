# Dhan Telegram Relay

A lightweight, database-free Node.js webhook relay that receives Dhan trade alerts, suppresses duplicates within a configurable window, delivers notifications to Telegram with automatic retry backoff, and provides a server-rendered EJS admin dashboard.

## Architecture

The application strictly separates concerns across independent modules:

- **Webhook processing** (`src/routes/webhook.routes.js`, `src/validator.js`): Validates incoming Dhan payloads, verifies `WEBHOOK_SECRET` when configured, and isolates errors so webhook delivery continues even if dashboard rendering encounters an issue.
- **Telegram delivery** (`src/telegram.js`, `src/formatter.js`): Formats alerts safely in HTML and delivers via the Telegram Bot API with exponential backoff for recoverable failures (`429`, `5xx`, network timeouts).
- **In-memory bounded stores** (`src/dedupe.js`, `src/stats.js`, `src/logger.js`): Shared single source of truth used by both webhook processing and the admin dashboard.
- **Authentication & sessions** (`src/auth.js`, `src/middleware/auth.middleware.js`): Timing-safe `ADMIN_TOKEN` verification, HMAC-SHA256 signed `HttpOnly` session cookies, same-origin checks on state-changing routes, and per-IP login rate limiting.
- **Server-rendered dashboard & API** (`src/routes/dashboard.routes.js`, `src/routes/api.routes.js`, `views/`): Server-rendered EJS templates with custom responsive CSS and lightweight 10-second visibility-aware polling via Vanilla JS.

## Database-Free Runtime Notice

This application intentionally uses **no database**. Deduplication keys, relay statistics, sanitized webhook activity (capped at `ACTIVITY_MAX_ENTRIES`), and structured application logs (capped at `LOG_MAX_ENTRIES`) are stored strictly in bounded in-memory buffers.

**All in-memory metrics, activity records, deduplication state, and logs reset automatically after any restart, redeployment, or Render free-tier spin-down.**

## Dashboard Routes

All dashboard pages and `/api/dashboard/*` endpoints require authentication:

- `GET /dashboard` — Live overview metrics, Telegram delivery status, and recent webhook activity
- `GET /dashboard/activity` — Filterable, searchable, paginated sanitized webhook ledger
- `GET /dashboard/settings` — Read-only runtime configuration with secrets masked server-side
- `GET /dashboard/health` — Node.js runtime health tracked separately from Telegram API availability
- `GET /dashboard/logs` — Bounded in-memory structured logs filterable by `INFO`, `WARN`, and `ERROR`

Protected JSON API endpoints:

- `GET /api/dashboard/stats`
- `GET /api/dashboard/activity`
- `GET /api/dashboard/logs`
- `GET /api/dashboard/health`

## Webhook Usage

Send a `POST` request to `/webhook/dhan` (or `/webhook`):

```bash
curl -X POST http://localhost:3000/webhook/dhan \
  -H "Content-Type: application/json" \
  -H "X-Webhook-Secret: your-webhook-secret" \
  -d '{
    "symbol": "RELIANCE",
    "exchange": "NSE",
    "alertType": "BUY",
    "price": 2945.50,
    "quantity": 10,
    "orderType": "LIMIT",
    "message": "Breakout above VWAP"
  }'
```

## Local Development

```bash
cp .env.example .env
# Populate TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, WEBHOOK_SECRET, and ADMIN_TOKEN
npm install
npm start
```

## Automated Tests

```bash
npm test
```

## Render Deployment

Connect this repository to Render using `render.yaml`, then configure the secret environment variables (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `WEBHOOK_SECRET`, `ADMIN_TOKEN`) in the Render dashboard.
