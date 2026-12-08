(function () {
  'use strict';

  const POLL_INTERVAL_MS = 10000;
  const pollPage = document.body?.dataset?.pollPage || 'none';

  // Mobile sidebar navigation drawer
  const mobileMenuBtn = document.getElementById('mobileMenuBtn');
  const sidebarCloseBtn = document.getElementById('sidebarCloseBtn');
  const sidebarBackdrop = document.getElementById('sidebarBackdrop');

  function setSidebarOpen(open) {
    document.body.classList.toggle('sidebar-open', open);
    if (mobileMenuBtn) {
      mobileMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
  }

  if (mobileMenuBtn) {
    mobileMenuBtn.addEventListener('click', () => setSidebarOpen(true));
  }
  if (sidebarCloseBtn) {
    sidebarCloseBtn.addEventListener('click', () => setSidebarOpen(false));
  }
  if (sidebarBackdrop) {
    sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.body.classList.contains('sidebar-open')) {
      setSidebarOpen(false);
    }
  });

  // Formatting & status helpers
  function formatUtc(iso) {
    if (!iso) return 'None yet';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  }

  function formatStatusLabel(status) {
    const map = {
      operational: 'Operational',
      healthy: 'Healthy',
      standby: 'Standby (Ready)',
      degraded: 'Degraded',
      unreachable: 'Unreachable',
      not_configured: 'Not Configured',
      delivered: 'Delivered',
      duplicate: 'Duplicate Blocked',
      failed: 'Failed',
      rejected: 'Invalid Payload',
      unauthorized: 'Unauthorized',
    };
    return map[status] || String(status || '');
  }

  function formatTelegramHealthLabel(status) {
    const map = {
      healthy: 'Reachable (Healthy)',
      standby: 'Configured (No Sends Yet)',
      degraded: 'Degraded',
      unreachable: 'Unreachable',
      not_configured: 'Not Configured',
    };
    return map[status] || String(status || '');
  }

  function statusToneClass(status) {
    if (status === 'operational' || status === 'healthy' || status === 'delivered') return 'status-success';
    if (status === 'standby' || status === 'duplicate' || status === 'degraded' || status === 'not_configured') return 'status-warning';
    return 'status-error';
  }

  function logLevelToneClass(level) {
    if (level === 'ERROR') return 'status-error';
    if (level === 'WARN') return 'status-warning';
    return 'status-info';
  }

  function setStatusTone(el, toneClass) {
    if (!el) return;
    el.classList.remove('status-success', 'status-warning', 'status-error', 'status-info');
    if (toneClass) el.classList.add(toneClass);
  }

  function createCell(label, text, className) {
    const td = document.createElement('td');
    td.setAttribute('data-label', label);
    if (className) td.className = className;
    td.textContent = text;
    return td;
  }

  function renderEmptyRow(tbody, colspan, title, subtitle) {
    tbody.replaceChildren();
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = colspan;
    const box = document.createElement('div');
    box.className = 'empty-state';
    const strong = document.createElement('strong');
    strong.textContent = title;
    const span = document.createElement('span');
    span.textContent = subtitle;
    box.appendChild(strong);
    box.appendChild(span);
    td.appendChild(box);
    tr.appendChild(td);
    tbody.appendChild(tr);
  }

  function renderActivityRows(tbody, items, emptyTitle, emptySubtitle) {
    if (!tbody) return;
    if (!Array.isArray(items) || items.length === 0) {
      renderEmptyRow(tbody, 7, emptyTitle, emptySubtitle);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const tr = document.createElement('tr');
      tr.appendChild(createCell('Timestamp', formatUtc(item.timestamp), 'mono cell-muted'));
      tr.appendChild(createCell('Symbol', item.symbol || 'UNKNOWN', 'mono cell-strong'));
      tr.appendChild(createCell('Exchange', item.exchange || 'N/A', 'mono'));
      tr.appendChild(createCell('Alert Type', item.alertType || 'ALERT', ''));
      const priceText = item.price !== null && item.price !== undefined ? Number(item.price).toFixed(2) : '—';
      tr.appendChild(createCell('Price', priceText, 'mono num-col'));

      const statusTd = document.createElement('td');
      statusTd.setAttribute('data-label', 'Delivery Status');
      const statusSpan = document.createElement('span');
      statusSpan.className = 'status-text ' + statusToneClass(item.status);
      statusSpan.textContent = formatStatusLabel(item.status);
      statusTd.appendChild(statusSpan);
      tr.appendChild(statusTd);

      tr.appendChild(createCell('Error Message', item.errorMessage || '—', 'cell-error-text'));
      fragment.appendChild(tr);
    }
    tbody.replaceChildren(fragment);
  }

  // Connection banner & sync timestamp
  const connectionBanner = document.getElementById('connectionBanner');
  const connectionBannerText = document.getElementById('connectionBannerText');
  const lastSyncTime = document.getElementById('lastSyncTime');
  const manualRefreshBtn = document.getElementById('manualRefreshBtn');

  function setConnectionError(message) {
    if (!connectionBanner) return;
    if (message) {
      connectionBannerText.textContent = message;
      connectionBanner.hidden = false;
    } else {
      connectionBanner.hidden = true;
    }
  }

  function updateSyncTimestamp(iso) {
    if (!lastSyncTime) return;
    const d = iso ? new Date(iso) : new Date();
    lastSyncTime.textContent = d.toISOString().slice(11, 19) + ' UTC';
    lastSyncTime.setAttribute('datetime', d.toISOString());
  }

  // Protected JSON fetch helper
  async function fetchDashboardJson(url) {
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
      },
      cache: 'no-store',
    });

    if (response.status === 401) {
      window.location.href = '/dashboard/login';
      return null;
    }

    if (!response.ok) {
      throw new Error('Dashboard API returned HTTP ' + response.status);
    }

    const payload = await response.json();
    if (!payload || payload.ok !== true) {
      throw new Error(payload?.error || 'Unexpected API response');
    }

    return payload;
  }

  // Page-specific state & updaters
  const activityState = {
    status: 'all',
    search: '',
    page: 1,
    limit: 20,
  };

  const logsState = {
    level: 'ALL',
  };

  function initActivityControls() {
    const statusGroup = document.getElementById('activityStatusGroup');
    const searchInput = document.getElementById('activitySearchInput');
    const prevBtn = document.getElementById('activityPrevBtn');
    const nextBtn = document.getElementById('activityNextBtn');
    const filterForm = document.getElementById('activityFilterForm');
    const paginationEl = document.getElementById('activityPagination');

    if (!statusGroup) return;

    const activeBtn = statusGroup.querySelector('.seg-btn.is-active');
    if (activeBtn) {
      activityState.status = activeBtn.dataset.statusFilter || 'all';
    }
    if (searchInput) {
      activityState.search = searchInput.value.trim();
    }
    if (paginationEl) {
      activityState.page = Number.parseInt(paginationEl.dataset.page || '1', 10) || 1;
    }

    if (filterForm) {
      filterForm.addEventListener('submit', (e) => {
        e.preventDefault();
        activityState.page = 1;
        refreshCurrentPage();
      });
    }

    statusGroup.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-status-filter]');
      if (!btn) return;
      activityState.status = btn.dataset.statusFilter || 'all';
      activityState.page = 1;
      for (const el of statusGroup.querySelectorAll('[data-status-filter]')) {
        const active = el === btn;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      refreshCurrentPage();
    });

    if (searchInput) {
      let debounceTimer = null;
      searchInput.addEventListener('input', () => {
        window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
          activityState.search = searchInput.value.trim();
          activityState.page = 1;
          refreshCurrentPage();
        }, 240);
      });
    }

    if (prevBtn) {
      prevBtn.addEventListener('click', () => {
        if (activityState.page > 1) {
          activityState.page -= 1;
          refreshCurrentPage();
        }
      });
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', () => {
        activityState.page += 1;
        refreshCurrentPage();
      });
    }
  }

  function initLogControls() {
    const levelGroup = document.getElementById('logLevelGroup');
    if (!levelGroup) return;

    const activeBtn = levelGroup.querySelector('.seg-btn.is-active');
    if (activeBtn) {
      logsState.level = activeBtn.dataset.logLevel || 'ALL';
    }

    levelGroup.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-log-level]');
      if (!btn) return;
      logsState.level = btn.dataset.logLevel || 'ALL';
      for (const el of levelGroup.querySelectorAll('[data-log-level]')) {
        const active = el === btn;
        el.classList.toggle('is-active', active);
        el.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      refreshCurrentPage();
    });
  }

  async function updateOverview() {
    const payload = await fetchDashboardJson('/api/dashboard/stats');
    if (!payload) return;

    const { stats, telegram, dedupe, recentActivity } = payload.data;

    const setField = (name, value) => {
      const el = document.querySelector('[data-field="' + name + '"]');
      if (el) el.textContent = value;
      return el;
    };

    const appEl = setField('appStatus', formatStatusLabel(stats.appStatus));
    setStatusTone(appEl, statusToneClass(stats.appStatus));

    const tgInline = setField('telegramStatus', formatStatusLabel(telegram.status));
    setStatusTone(tgInline, statusToneClass(telegram.status));

    const tgCard = setField('telegramStatusCard', formatStatusLabel(telegram.status));
    setStatusTone(tgCard, statusToneClass(telegram.status));

    setField('lastSuccessAt', formatUtc(stats.lastSuccessAt));
    setField('totalWebhooks', String(stats.totalWebhooks));
    setField('deliveredAlerts', String(stats.deliveredAlerts));
    setField('deliveryRate', stats.deliveryRate !== null ? stats.deliveryRate + '% delivery rate' : 'No deliveries attempted yet');
    setField('duplicatesBlocked', String(stats.duplicatesBlocked));
    setField('dedupeMeta', 'Window: ' + dedupe.ttlSeconds + 's · Active keys: ' + dedupe.activeKeys);

    const failEl = setField('failedNotifications', String(stats.failedNotifications));
    setStatusTone(failEl, stats.failedNotifications > 0 ? 'status-error' : '');

    setField('lastErrorAt', stats.lastErrorAt ? 'Last error: ' + formatUtc(stats.lastErrorAt) : 'No delivery errors recorded');
    setField('uptimeFormatted', stats.uptimeFormatted);
    setField('telegramRetrySummary', 'Retries used: ' + telegram.totalRetries + ' · Consecutive fails: ' + telegram.consecutiveFailures);

    const tbody = document.getElementById('overviewActivityBody');
    renderActivityRows(
      tbody,
      recentActivity,
      'No webhook requests received yet.',
      'Send a POST request to /webhook/dhan to see live relay metrics and Telegram delivery outcomes here.'
    );

    updateSyncTimestamp(payload.timestamp);
  }

  async function updateActivity() {
    const params = new URLSearchParams();
    params.set('status', activityState.status);
    if (activityState.search) params.set('search', activityState.search);
    params.set('page', String(activityState.page));
    params.set('limit', String(activityState.limit));

    const payload = await fetchDashboardJson('/api/dashboard/activity?' + params.toString());
    if (!payload) return;

    const data = payload.data;
    activityState.page = data.page;

    const summaryEl = document.getElementById('activityCountSummary');
    if (summaryEl) {
      summaryEl.textContent = 'Showing ' + data.items.length + ' of ' + data.total + ' matched events';
    }

    const tbody = document.getElementById('activityTableBody');
    renderActivityRows(
      tbody,
      data.items,
      'No webhook activity matches the current filter.',
      'Incoming requests to /webhook/dhan are recorded here without storing sensitive raw payloads.'
    );

    const pageInfo = document.getElementById('activityPageInfo');
    if (pageInfo) {
      pageInfo.textContent = 'Page ' + data.page + ' of ' + data.totalPages;
    }

    const prevBtn = document.getElementById('activityPrevBtn');
    const nextBtn = document.getElementById('activityNextBtn');
    if (prevBtn) prevBtn.disabled = data.page <= 1;
    if (nextBtn) nextBtn.disabled = data.page >= data.totalPages;

    updateSyncTimestamp(payload.timestamp);
  }

  async function updateHealth() {
    const payload = await fetchDashboardJson('/api/dashboard/health');
    if (!payload) return;

    const h = payload.data;
    const setH = (key, text) => {
      const el = document.querySelector('[data-health="' + key + '"]');
      if (el) el.textContent = text;
      return el;
    };

    setH('nodeVersion', h.application.nodeVersion);
    setH('uptimeFormatted', h.application.uptimeFormatted);
    setH('rssMb', h.application.memory.rssMb + ' MB');
    setH('heapUsage', h.application.memory.heapUsedMb + ' MB / ' + h.application.memory.heapTotalMb + ' MB');
    setH('externalMb', h.application.memory.externalMb + ' MB');

    const tgTone = statusToneClass(h.telegram.status);
    const tgLabel = formatTelegramHealthLabel(h.telegram.status);
    setStatusTone(setH('telegramStatusInline', tgLabel), tgTone);
    setStatusTone(setH('telegramStatusBadge', tgLabel), tgTone);

    setH('telegramConfigured', h.telegram.configured ? 'Yes' : 'No');
    const cfEl = setH('consecutiveFailures', String(h.telegram.consecutiveFailures));
    setStatusTone(cfEl, h.telegram.consecutiveFailures > 0 ? 'status-error' : '');
    setH('telegramTotals', h.telegram.totalSent + ' sent · ' + h.telegram.totalFailed + ' failed');
    setH('telegramLastSuccess', formatUtc(h.telegram.lastSuccessAt));
    setH('telegramLastErrorAt', formatUtc(h.telegram.lastErrorAt));
    setH('telegramLastErrorMsg', h.telegram.lastErrorMessage || 'None');

    setH('lastWebhookAt', formatUtc(h.webhook.lastWebhookAt));
    setH('dedupeActiveKeys', h.webhook.dedupeActiveKeys + ' (TTL ' + h.webhook.dedupeTtlSeconds + 's)');

    const errEl = setH('recentErrorCount', String(h.diagnostics.recentErrorCount));
    setStatusTone(errEl, h.diagnostics.recentErrorCount > 0 ? 'status-error' : '');
    setH('bufferedAlerts', h.diagnostics.totalBufferedWarnings + ' warnings · ' + h.diagnostics.totalBufferedErrors + ' errors');

    updateSyncTimestamp(payload.timestamp);
  }

  async function updateLogs() {
    const params = new URLSearchParams();
    params.set('level', logsState.level);
    params.set('limit', '100');

    const payload = await fetchDashboardJson('/api/dashboard/logs?' + params.toString());
    if (!payload) return;

    const data = payload.data;
    const bufEl = document.getElementById('logBufferSummary');
    if (bufEl) {
      bufEl.textContent = 'Buffered: ' + data.bufferSize + ' / ' + data.maxEntries;
    }

    const spaceEl = document.getElementById('logSpaceSummary');
    if (spaceEl && data.storage) {
      spaceEl.textContent = 'Space: ' + data.storage.usageFormatted + ' / ' + data.storage.maxMb + ' MB cap';
    }

    const retEl = document.getElementById('logRetentionSummary');
    if (retEl && data.storage) {
      retEl.textContent = 'Auto-delete: ' + data.storage.retentionMinutes + 'm TTL · Purged ' + data.storage.autoDeletedCount;
    }

    const countsEl = document.getElementById('logCountsSummary');
    if (countsEl && data.counts) {
      countsEl.textContent = 'INFO ' + data.counts.INFO + ' · WARN ' + data.counts.WARN + ' · ERROR ' + data.counts.ERROR;
    }

    const tbody = document.getElementById('logsTableBody');
    if (tbody) {
      if (!Array.isArray(data.items) || data.items.length === 0) {
        renderEmptyRow(
          tbody,
          4,
          'No log entries match this level filter.',
          'Structured application events appear here automatically as webhooks and dashboard actions occur.'
        );
      } else {
        const fragment = document.createDocumentFragment();
        for (const entry of data.items) {
          const tr = document.createElement('tr');
          tr.appendChild(createCell('Timestamp', formatUtc(entry.timestamp), 'mono cell-muted'));

          const lvlTd = document.createElement('td');
          lvlTd.setAttribute('data-label', 'Level');
          const lvlSpan = document.createElement('span');
          lvlSpan.className = 'mono status-text ' + logLevelToneClass(entry.level);
          lvlSpan.textContent = entry.level;
          lvlTd.appendChild(lvlSpan);
          tr.appendChild(lvlTd);

          tr.appendChild(createCell('Event', entry.event || '', 'mono cell-strong'));

          const detailsTd = document.createElement('td');
          detailsTd.setAttribute('data-label', 'Details');
          const msgDiv = document.createElement('div');
          msgDiv.className = 'log-message';
          msgDiv.textContent = entry.message || '';
          detailsTd.appendChild(msgDiv);

          if (entry.details) {
            const detDiv = document.createElement('div');
            detDiv.className = 'log-details mono';
            detDiv.textContent = JSON.stringify(entry.details);
            detailsTd.appendChild(detDiv);
          }
          tr.appendChild(detailsTd);
          fragment.appendChild(tr);
        }
        tbody.replaceChildren(fragment);
      }
    }

    updateSyncTimestamp(payload.timestamp);
  }

  // Polling lifecycle with visibility awareness
  let pollTimer = null;
  let isFetching = false;

  async function refreshCurrentPage() {
    if (pollPage === 'none' || isFetching) return;
    isFetching = true;

    try {
      if (pollPage === 'overview') await updateOverview();
      else if (pollPage === 'activity') await updateActivity();
      else if (pollPage === 'health') await updateHealth();
      else if (pollPage === 'logs') await updateLogs();
      setConnectionError(null);
    } catch (err) {
      setConnectionError('Unable to refresh dashboard data (' + (err?.message || 'network error') + '). Retrying automatically.');
    } finally {
      isFetching = false;
    }
  }

  function startPolling() {
    if (pollPage === 'none' || pollTimer !== null) return;
    pollTimer = window.setInterval(() => {
      if (!document.hidden) {
        refreshCurrentPage();
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else if (pollPage !== 'none') {
      refreshCurrentPage();
      startPolling();
    }
  });

  if (manualRefreshBtn) {
    manualRefreshBtn.addEventListener('click', () => {
      refreshCurrentPage();
    });
  }

  function initTelegramTestControls() {
    const panel = document.getElementById('telegramTestPanel');
    const resultEl = document.getElementById('telegramTestResult');
    const statusEl = document.getElementById('settingsTelegramStatus');
    if (!panel || !resultEl) return;

    const buttons = Array.from(panel.querySelectorAll('[data-telegram-test]'));
    let running = false;

    panel.addEventListener('click', async (event) => {
      const btn = event.target.closest('[data-telegram-test]');
      if (!btn || running) return;

      const mode = btn.dataset.telegramTest === 'verify' ? 'verify' : 'send';
      const originalLabel = btn.textContent;
      running = true;

      for (const b of buttons) b.disabled = true;
      btn.textContent = mode === 'verify' ? 'Verifying...' : 'Sending...';
      resultEl.hidden = false;
      setStatusTone(resultEl, 'status-info');
      resultEl.textContent = mode === 'verify'
        ? 'Checking Telegram bot token via getMe...'
        : 'Verifying bot and sending test alert to configured chat...';

      try {
        const response = await fetch('/api/dashboard/test-telegram', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ mode }),
        });

        if (response.status === 401) {
          window.location.href = '/dashboard/login';
          return;
        }

        const payload = await response.json();
        const data = payload?.data || {};

        if (payload && payload.ok) {
          setStatusTone(resultEl, 'status-success');
          const botLabel = data.botUsername ? '@' + data.botUsername : (data.botFirstName || 'Telegram Bot');
          if (data.messageSent) {
            resultEl.textContent =
              'Connected as ' + botLabel + ' · Test message delivered (ID ' + (data.messageId ?? '—') + ', ' + data.latencyMs + ' ms).';
          } else {
            resultEl.textContent =
              'Bot token verified as ' + botLabel + ' (' + data.latencyMs + ' ms). No message sent to chat.';
          }
        } else {
          setStatusTone(resultEl, 'status-error');
          resultEl.textContent = payload?.error || 'Telegram connection test failed.';
        }

        if (statusEl && data.telegramStatus) {
          setStatusTone(statusEl, statusToneClass(data.telegramStatus));
          statusEl.textContent = data.telegramStatus === 'healthy'
            ? 'Connected & Verified'
            : formatStatusLabel(data.telegramStatus);
        }
      } catch (err) {
        setStatusTone(resultEl, 'status-error');
        resultEl.textContent = 'Connection test request failed (' + (err?.message || 'network error') + ').';
      } finally {
        btn.textContent = originalLabel;
        for (const b of buttons) b.disabled = false;
        running = false;
      }
    });
  }

  initActivityControls();
  initLogControls();
  initTelegramTestControls();
  if (!document.hidden && pollPage !== 'none') {
    startPolling();
  }
})();
