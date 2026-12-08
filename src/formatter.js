export function escapeTelegramHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatPrice(price) {
  if (price === null || price === undefined || !Number.isFinite(Number(price))) {
    return 'N/A';
  }
  return Number(price).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function formatTelegramAlert(alert) {
  const symbol = escapeTelegramHtml(alert.symbol);
  const exchange = escapeTelegramHtml(alert.exchange);
  const alertType = escapeTelegramHtml(alert.alertType);
  const priceText = alert.price !== null && alert.price !== undefined ? `INR ${formatPrice(alert.price)}` : 'Market / N/A';

  const lines = [
    `<b>Dhan Trade Alert · ${alertType}</b>`,
    '',
    `<b>Symbol:</b> <code>${symbol}</code>`,
    `<b>Exchange:</b> ${exchange}`,
    `<b>Price:</b> <code>${escapeTelegramHtml(priceText)}</code>`,
  ];

  if (alert.quantity !== null && alert.quantity !== undefined) {
    lines.push(`<b>Quantity:</b> <code>${escapeTelegramHtml(alert.quantity)}</code>`);
  }

  if (alert.orderType) {
    lines.push(`<b>Order Type:</b> ${escapeTelegramHtml(alert.orderType)}`);
  }

  if (alert.message) {
    lines.push(`<b>Note:</b> ${escapeTelegramHtml(alert.message)}`);
  }

  lines.push(`<b>Time (UTC):</b> <code>${escapeTelegramHtml(alert.timestamp)}</code>`);

  return lines.join('\n');
}
