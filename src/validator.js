function sanitizeText(value, maxLength) {
  if (value === null || value === undefined) {
    return '';
  }
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function parseOptionalNumber(value) {
  if (value === null || value === undefined || value === '') {
    return { valid: true, value: null };
  }
  const num = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  if (!Number.isFinite(num) || num < 0) {
    return { valid: false, value: null };
  }
  return { valid: true, value: Number(num.toFixed(4)) };
}

function resolveTimestamp(rawTs) {
  if (!rawTs) {
    return new Date().toISOString();
  }
  const parsed = new Date(rawTs);
  if (Number.isNaN(parsed.getTime())) {
    return new Date().toISOString();
  }
  return parsed.toISOString();
}

export function validateWebhookPayload(body) {
  const errors = [];

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      valid: false,
      errors: ['Payload must be a valid JSON object.'],
    };
  }

  const rawSymbol =
    body.symbol ??
    body.tradingSymbol ??
    body.tradingsymbol ??
    body.ticker ??
    body.securityName ??
    body.securityId;

  const symbol = sanitizeText(rawSymbol, 40).toUpperCase();
  if (!symbol) {
    errors.push('Missing required field: symbol (or tradingSymbol / ticker).');
  } else if (!/^[A-Z0-9._:/&\-\s]{1,40}$/.test(symbol)) {
    errors.push('Field "symbol" contains unsupported characters.');
  }

  const rawExchange =
    body.exchange ??
    body.exchangeSegment ??
    body.exchange_segment ??
    body.segment ??
    'NSE';
  const exchange = sanitizeText(rawExchange, 24).toUpperCase() || 'NSE';

  const rawAlertType =
    body.alertType ??
    body.alert_type ??
    body.transactionType ??
    body.transaction_type ??
    body.action ??
    body.signal ??
    body.side ??
    body.orderStatus ??
    'ALERT';
  const alertType = sanitizeText(rawAlertType, 32).toUpperCase() || 'ALERT';

  const rawPrice =
    body.price ??
    body.triggerPrice ??
    body.trigger_price ??
    body.ltp ??
    body.tradedPrice ??
    body.executionPrice;
  const parsedPrice = parseOptionalNumber(rawPrice);
  if (!parsedPrice.valid) {
    errors.push('Field "price" must be a non-negative finite number.');
  }

  const rawQty = body.quantity ?? body.qty;
  const parsedQty = parseOptionalNumber(rawQty);
  if (!parsedQty.valid) {
    errors.push('Field "quantity" must be a non-negative finite number.');
  }

  const orderType = sanitizeText(body.orderType ?? body.order_type ?? '', 24).toUpperCase();
  const message = sanitizeText(body.message ?? body.remarks ?? body.note ?? '', 240);
  const alertId = sanitizeText(
    body.alertId ?? body.alert_id ?? body.orderId ?? body.order_id ?? body.correlationId ?? '',
    64
  );

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    data: {
      symbol,
      exchange,
      alertType,
      price: parsedPrice.value,
      quantity: parsedQty.value,
      orderType: orderType || null,
      message: message || null,
      alertId: alertId || null,
      timestamp: resolveTimestamp(body.timestamp ?? body.time ?? body.eventTime),
    },
  };
}
