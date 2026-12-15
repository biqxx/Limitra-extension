import {
  DEFAULT_SHIPPING_WEIGHT_SOURCE,
  resolveShippingWeight,
  reportedWeight,
} from '../shipping-weight.js';

const DEFAULT_API_BASE = 'https://api.limitra.com.ng/api/v1';
const TARGET_HOST_PATTERNS = [
  'amazon.com',
  'amazon.co.uk',
  'amazon.ca',
  'amazon.de',
  'amazon.fr',
  'ebay.com',
  'ebay.co.uk',
  'ebay.ca',
  'ebay.de',
  'walmart.com',
  'macys.com',
];

const REVIEW_WATCHDOG_ALARM = 'limitra_review_watchdog';
const REVIEW_STALE_MS = 150000; // 2.5 min hard cap before a reviewing item is auto-recovered
const REVIEW_API_TIMEOUT_MS = 65000; // 65s bounded timeout for /admin/sourcing/extension-review
const DEFAULT_API_TIMEOUT_MS = 30000;
const VARIANT_FETCH_MAX_MS = 90000; // 90s overall cap for automatic variation price fetch
const VARIANT_FETCH_STALL_MS = 25000; // 25s max silence between variant progress events

let activeProxyConfig = null;
const inFlightReviews = new Map(); // queueId -> { runId, controller, startedAt, lastProgressAt }
let reviewKeepAliveTimer = null;
let reviewQueueLock = Promise.resolve();
let activeCartRunCancelToken = 0;

function hasProcurementPermission(user) {
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  return perms.some((p) => {
    const name = typeof p === 'string' ? p : p?.name || p?.key || p?.slug || '';
    return name === '*' || name === 'procurement.purchase';
  });
}

function getSupplierCartUrl(supplier, host) {
  const sup = String(supplier || '').toLowerCase();
  const safeHost = host && host !== 'manual' ? host : null;
  if (sup === 'amazon') return `https://${safeHost || 'www.amazon.com'}/gp/cart/view.html`;
  if (sup === 'walmart') return `https://${safeHost || 'www.walmart.com'}/cart`;
  if (sup === 'ebay') return 'https://cart.ebay.com/';
  if (sup === 'macys') return 'https://www.macys.com/my-bag';
  return null;
}

async function syncCurrentUserProfile() {
  try {
    const me = await apiRequest('/me', { method: 'GET', auth: true, timeoutMs: 15000 });
    const userObj = me?.user ?? me;
    if (userObj && typeof userObj === 'object' && userObj.id) {
      await chrome.storage.local.set({ user: userObj, authExpired: false });
      if (!hasProcurementPermission(userObj)) {
        await chrome.storage.local.remove(['procurementQueue', 'procurementCartRun']);
      }
      return userObj;
    }
  } catch {
    // Keep existing stored user if offline/unreachable
  }
  const { user = null } = await chrome.storage.local.get(['user']);
  return user;
}

async function ensureProcurementAuthorized() {
  const cfg = await getConfig();
  if (!cfg.token && !(cfg.authCredentials?.email && cfg.authCredentials?.password)) {
    const err = new Error('Sign in on the Account tab to access Supplier Procurement.');
    err.status = 401;
    throw err;
  }
  let user = cfg.user;
  if (!hasProcurementPermission(user)) {
    user = await syncCurrentUserProfile();
  }
  if (!hasProcurementPermission(user)) {
    await chrome.storage.local.remove(['procurementQueue', 'procurementCartRun']);
    const err = new Error('Your account does not have the procurement.purchase permission.');
    err.status = 403;
    throw err;
  }
  return user;
}

async function procurementApiRequest(path, options = {}) {
  await ensureProcurementAuthorized();
  try {
    return await apiRequest(path, options);
  } catch (err) {
    if (err?.status === 403) {
      await syncCurrentUserProfile();
      await chrome.storage.local.remove(['procurementQueue', 'procurementCartRun']);
    }
    throw err;
  }
}

async function fetchProcurementQueue({ purchaseState = 'to_buy', supplier = '', q = '' } = {}) {
  const qs = new URLSearchParams();
  qs.set('purchase_state', purchaseState || 'to_buy');
  if (supplier) qs.set('supplier', supplier);
  if (q) qs.set('q', q);
  const data = await procurementApiRequest(`/admin/procurement/queue?${qs.toString()}`, {
    method: 'GET',
    timeoutMs: 25000,
  });
  await chrome.storage.local.set({
    procurementQueue: data,
    procurementPurchaseState: purchaseState || 'to_buy',
    procurementUpdatedAt: Date.now(),
  });
  return data;
}

function waitForTabComplete(tabId, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(arg);
    };

    const timer = setTimeout(() => finish(resolve, { timedOut: true }), timeoutMs);

    const onUpdated = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === 'complete') {
        finish(resolve, { timedOut: false });
      }
    };
    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(reject, new Error('Procurement browser tab was closed.'));
      }
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === 'complete') {
        finish(resolve, { timedOut: false });
      }
    }).catch(() => finish(reject, new Error('Procurement browser tab is no longer available.')));
  });
}

async function openOrReuseProcurementTab(url, preferredTabId = null) {
  let tabId = preferredTabId;
  if (tabId) {
    try {
      const existing = await chrome.tabs.get(tabId);
      if (existing?.id) {
        await chrome.tabs.update(existing.id, { url, active: true });
        await waitForTabComplete(existing.id, 25000);
        return existing.id;
      }
    } catch {
      tabId = null;
    }
  }
  const created = await chrome.tabs.create({ url, active: true });
  if (!created?.id) throw new Error('Could not open supplier browser tab.');
  await waitForTabComplete(created.id, 25000);
  return created.id;
}

async function saveCartRun(run) {
  await chrome.storage.local.set({ procurementCartRun: run });
  return run;
}

async function sendTabMessageWithRetry(tabId, message, attempts = 4) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr || new Error('Could not reach supplier page script.');
}

async function executeCartRun(run, token) {
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);

  try {
    let tabId = run.tabId || null;

    // Amazon 1-shot multi-ASIN fast path for all pending resolved ASIN items
    if (run.supplier === 'amazon' && !run.amazonBatchAttempted) {
      const amazonBatchIndices = [];
      for (let i = run.currentIndex; i < run.items.length; i += 1) {
        const it = run.items[i];
        const asin = String(it.external_variant_id || it.external_product_id || '').trim().toUpperCase();
        if (it.status === 'pending' && /^[A-Z0-9]{10}$/.test(asin) && it.resolution_status === 'resolved') {
          amazonBatchIndices.push({ idx: i, asin, qty: Math.max(1, Number(it.quantity || 1)) });
        }
      }

      if (amazonBatchIndices.length > 0) {
        const host = run.host && run.host !== 'manual' ? run.host : 'www.amazon.com';
        const params = new URLSearchParams();
        amazonBatchIndices.forEach((entry, n) => {
          params.set(`ASIN.${n + 1}`, entry.asin);
          params.set(`Quantity.${n + 1}`, String(entry.qty));
          run.items[entry.idx].status = 'adding';
        });
        run.amazonBatchAttempted = true;
        await saveCartRun(run);

        const batchUrl = `https://${host}/gp/aws/cart/add.html?${params.toString()}`;
        tabId = await openOrReuseProcurementTab(batchUrl, tabId);
        run.tabId = tabId;
        await saveCartRun(run);

        if (activeCartRunCancelToken !== token) return;
        await new Promise((r) => setTimeout(r, 1000));

        const confirmRes = await sendTabMessageWithRetry(tabId, {
          type: 'LIMITRA_CONFIRM_AMAZON_BATCH_CART',
          items: amazonBatchIndices,
        }).catch((err) => ({ ok: false, needsAttention: true, reason: err?.message }));

        if (activeCartRunCancelToken !== token) return;

        if (confirmRes?.needsHuman) {
          amazonBatchIndices.forEach((entry) => {
            run.items[entry.idx].status = 'pending';
          });
          run.amazonBatchAttempted = false;
          run.paused = true;
          run.pauseReason = confirmRes.reason || 'Complete verification on Amazon, then click Resume.';
          await saveCartRun(run);
          return;
        }

        if (confirmRes?.ok) {
          const warnNote = Array.isArray(confirmRes.warnings) && confirmRes.warnings.length
            ? confirmRes.warnings[0]
            : null;
          amazonBatchIndices.forEach((entry) => {
            run.items[entry.idx].status = 'added';
            run.items[entry.idx].note = warnNote;
          });
          await saveCartRun(run);
          await new Promise((r) => setTimeout(r, 1500));
        } else {
          // Fall back to individual /dp/{asin} clicks below
          amazonBatchIndices.forEach((entry) => {
            run.items[entry.idx].status = 'pending';
          });
          await saveCartRun(run);
        }
      }
    }

    // Sequential reusable-tab runner for Walmart, eBay, Macy's, and any remaining Amazon items
    for (let i = run.currentIndex; i < run.items.length; i += 1) {
      if (activeCartRunCancelToken !== token) return;

      const item = run.items[i];
      if (item.status === 'added') {
        run.currentIndex = i + 1;
        continue;
      }

      if (!item.supplier_url) {
        item.status = 'needs_attention';
        item.note = 'Missing supplier URL — buy this item manually.';
        run.currentIndex = i + 1;
        await saveCartRun(run);
        continue;
      }

      item.status = 'adding';
      item.note = null;
      run.currentIndex = i;
      run.paused = false;
      run.pauseReason = null;
      await saveCartRun(run);

      try {
        tabId = await openOrReuseProcurementTab(item.supplier_url, tabId);
        run.tabId = tabId;
        await saveCartRun(run);

        if (activeCartRunCancelToken !== token) return;
        await new Promise((r) => setTimeout(r, 1200));

        const res = await sendTabMessageWithRetry(tabId, {
          type: 'LIMITRA_PROCUREMENT_ADD_ITEM',
          item,
        });

        if (activeCartRunCancelToken !== token) return;

        if (res?.needsHuman) {
          item.status = 'pending';
          item.note = res.reason;
          run.paused = true;
          run.pauseReason = res.reason || 'Human verification required — complete in supplier tab, then click Resume.';
          await saveCartRun(run);
          return;
        }

        if (res?.ok) {
          item.status = 'added';
          item.note = res.note || null;
        } else {
          item.status = res?.outOfStock ? 'failed' : 'needs_attention';
          item.note = res?.reason || res?.error || 'Could not add automatically — check supplier tab.';
        }
      } catch (err) {
        item.status = 'failed';
        item.note = err?.message || 'Error interacting with supplier tab.';
      }

      run.currentIndex = i + 1;
      await saveCartRun(run);
      await new Promise((r) => setTimeout(r, 600));
    }

    if (activeCartRunCancelToken !== token) return;

    // Land admin on the supplier's cart page to complete checkout
    const cartUrl = getSupplierCartUrl(run.supplier, run.host);
    if (cartUrl && tabId) {
      try {
        await chrome.tabs.update(tabId, { url: cartUrl, active: true });
      } catch {
        await chrome.tabs.create({ url: cartUrl, active: true }).catch(() => {});
      }
    }

    run.active = false;
    run.paused = false;
    run.pauseReason = null;
    run.completedAt = Date.now();
    await saveCartRun(run);

    const addedCount = run.items.filter((x) => x.status === 'added').length;
    await appendLog(
      'info',
      'procurement',
      `Bulk cart run finished for ${run.supplierLabel}: ${addedCount}/${run.items.length} item group(s) added.`,
      { supplier: run.supplier, host: run.host }
    );
  } catch (err) {
    if (activeCartRunCancelToken !== token) return;
    run.active = false;
    run.paused = false;
    run.pauseReason = err?.message || 'Cart automation stopped unexpectedly.';
    run.completedAt = Date.now();
    await saveCartRun(run);
    await appendLog('error', 'procurement', run.pauseReason, { supplier: run.supplier });
  } finally {
    clearInterval(keepAlive);
  }
}

function mutateReviewQueue(mutator) {
  const op = reviewQueueLock.then(async () => {
    const res = await chrome.storage.local.get(['reviewQueue']);
    const current = Array.isArray(res.reviewQueue) ? res.reviewQueue : [];
    const result = await mutator(current);
    const nextQueue = result && Object.prototype.hasOwnProperty.call(result, 'queue') ? result.queue : result;
    const changed = result && Object.prototype.hasOwnProperty.call(result, 'changed') ? Boolean(result.changed) : true;
    if (changed && Array.isArray(nextQueue)) {
      await chrome.storage.local.set({ reviewQueue: nextQueue });
    }
    return result && Object.prototype.hasOwnProperty.call(result, 'value') ? result.value : nextQueue;
  });
  reviewQueueLock = op.catch(() => {});
  return op;
}

function syncReviewKeepAlive() {
  if (inFlightReviews.size > 0) {
    if (!reviewKeepAliveTimer) {
      reviewKeepAliveTimer = setInterval(() => {
        if (inFlightReviews.size === 0) {
          clearInterval(reviewKeepAliveTimer);
          reviewKeepAliveTimer = null;
          return;
        }
        chrome.runtime.getPlatformInfo(() => {});
      }, 20000);
    }
    chrome.alarms?.create?.(REVIEW_WATCHDOG_ALARM, { periodInMinutes: 1 });
  } else {
    if (reviewKeepAliveTimer) {
      clearInterval(reviewKeepAliveTimer);
      reviewKeepAliveTimer = null;
    }
    chrome.alarms?.clear?.(REVIEW_WATCHDOG_ALARM).catch?.(() => {});
  }
}

async function reconcileStaleReviews({ forceAll = false } = {}) {
  const now = Date.now();
  const recoveredIds = [];

  await mutateReviewQueue((queue) => {
    let changed = false;
    const next = queue.map((item) => {
      if (item?.review_status !== 'reviewing') return item;
      const inFlight = inFlightReviews.get(item.queue_id);
      const startedAt = Number(item.review_started_at || 0);
      const isTooOld = !startedAt || now - startedAt > REVIEW_STALE_MS;
      const isOrphaned = !inFlight || (item.review_run_id && inFlight.runId !== item.review_run_id);

      if (forceAll || isOrphaned || isTooOld) {
        if (inFlight) {
          try { inFlight.controller.abort(); } catch {}
          inFlightReviews.delete(item.queue_id);
        }
        changed = true;
        recoveredIds.push(item.queue_id);
        return {
          ...item,
          review_status: 'error',
          review_stage: null,
          review_error: forceAll
            ? 'Review cancelled by user. Click Re-run AI to try again.'
            : 'Review was interrupted or timed out. Click Re-run AI to try again.',
        };
      }
      return item;
    });
    return { queue: next, changed };
  });

  syncReviewKeepAlive();

  if (recoveredIds.length > 0) {
    await appendLog(
      'warn',
      'ai-review',
      `Recovered ${recoveredIds.length} stuck reviewing item(s) back to retryable error state.`,
      { queueIds: recoveredIds }
    );
  }
  return recoveredIds;
}

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name === REVIEW_WATCHDOG_ALARM) {
    reconcileStaleReviews().catch(() => {});
  }
});

chrome.runtime.onStartup?.addListener(() => {
  reconcileStaleReviews().catch(() => {});
});

// Sweep any orphaned "reviewing" entries immediately when the MV3 service worker boots
reconcileStaleReviews().catch(() => {});

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});

function buildPacScript(proxy) {
  const scheme = String(proxy.scheme || 'HTTP').toUpperCase();
  const directive =
    scheme === 'SOCKS5'
      ? `SOCKS5 ${proxy.host}:${proxy.port}`
      : scheme === 'HTTPS'
        ? `HTTPS ${proxy.host}:${proxy.port}`
        : `PROXY ${proxy.host}:${proxy.port}`;
  const checks = TARGET_HOST_PATTERNS.map(
    (d) => `dnsDomainIs(host, ".${d}") || host === "${d}"`
  ).join(' || ');

  return `function FindProxyForURL(url, host) {
    if (${checks}) { return "${directive}; DIRECT"; }
    return "DIRECT";
  }`;
}

async function applyProxySettings(proxy) {
  if (!proxy || !proxy.enabled || !proxy.host || !proxy.port) {
    activeProxyConfig = null;
    await chrome.proxy.settings.clear({ scope: 'regular' });
    return { enabled: false };
  }
  activeProxyConfig = proxy;
  const pacData = buildPacScript(proxy);
  await chrome.proxy.settings.set({
    value: { mode: 'pac_script', pacScript: { data: pacData } },
    scope: 'regular',
  });
  return { enabled: true };
}

chrome.storage.local.get(['proxyConfig'], (res) => {
  if (res?.proxyConfig?.enabled) {
    applyProxySettings(res.proxyConfig).catch(() => {});
  }
});

chrome.webRequest?.onAuthRequired?.addListener(
  (details, callback) => {
    if (
      details.isProxy &&
      activeProxyConfig?.enabled &&
      activeProxyConfig.username
    ) {
      callback({
        authCredentials: {
          username: activeProxyConfig.username,
          password: activeProxyConfig.password || '',
        },
      });
      return;
    }
    callback({});
  },
  { urls: ['<all_urls>'] },
  ['asyncBlocking']
);

async function getConfig() {
  const res = await chrome.storage.local.get([
    'apiBaseUrl',
    'token',
    'user',
    'authCredentials',
  ]);
  return {
    apiBaseUrl: (res.apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, ''),
    token: res.token || null,
    user: res.user || null,
    authCredentials: res.authCredentials || null,
  };
}

function getJwtExpMs(token) {
  if (!token || typeof token !== 'string') return null;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(atob(base64));
    return typeof json?.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

let refreshPromise = null;

async function refreshOrRelogin(apiBaseUrl, currentToken, authCredentials, forceRelogin = false) {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    // 1. Try JWT /refresh if we have a token and aren't forced directly to relogin
    if (currentToken && !forceRelogin) {
      try {
        const res = await fetch(`${apiBaseUrl}/refresh`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            Authorization: `Bearer ${currentToken}`,
          },
        });
        const json = await res.json().catch(() => null);
        const refreshedData = json?.data ?? json;
        const newToken = refreshedData?.access_token || refreshedData?.token;
        if (res.ok && newToken) {
          await chrome.storage.local.set({
            token: newToken,
            user: refreshedData?.user || undefined,
            authExpired: false,
          });
          return newToken;
        }
      } catch {
        // fall through to credential re-login
      }
    }

    // 2. Fall back to automatic re-login if credentials were saved locally
    if (authCredentials?.email && authCredentials?.password) {
      try {
        const res = await fetch(`${apiBaseUrl}/login`, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            email: authCredentials.email,
            password: authCredentials.password,
          }),
        });
        const json = await res.json().catch(() => null);
        const loginData = json?.data ?? json;
        const newToken = loginData?.access_token || loginData?.token;
        if (res.ok && newToken) {
          await chrome.storage.local.set({
            token: newToken,
            user: loginData?.user || undefined,
            authExpired: false,
          });
          await appendLog('info', 'auth', 'Automatically refreshed expired session token.');
          return newToken;
        }
      } catch {
        // ignore and return null below
      }
    }

    return null;
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
}

async function appendLog(level, scope, message, details = null) {
  try {
    const res = await chrome.storage.local.get(['errorLogs']);
    const logs = Array.isArray(res.errorLogs) ? res.errorLogs : [];
    logs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      scope,
      message: String(message || 'Unknown error'),
      details: details ? (typeof details === 'string' ? details : JSON.stringify(details)) : null,
    });
    await chrome.storage.local.set({ errorLogs: logs.slice(0, 100) });
  } catch {
    // ignore storage errors
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_API_TIMEOUT_MS, externalSignal = null) {
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      if (timer) clearTimeout(timer);
      const err = new Error('Request cancelled.');
      err.name = 'AbortError';
      err.isCancelled = true;
      throw err;
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s. Click Re-run AI to retry.`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    if (externalSignal?.aborted) {
      const cancelErr = new Error('Request cancelled.');
      cancelErr.name = 'AbortError';
      cancelErr.isCancelled = true;
      throw cancelErr;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

async function apiRequest(
  path,
  { method = 'GET', body, auth = true, timeoutMs = DEFAULT_API_TIMEOUT_MS, signal = null } = {}
) {
  const { apiBaseUrl, token: storedToken, authCredentials } = await getConfig();
  let activeToken = storedToken;

  // Proactively refresh or re-login if the JWT is expired or within 5 minutes of expiring
  if (auth && activeToken) {
    const expMs = getJwtExpMs(activeToken);
    if (expMs !== null) {
      const remainingMs = expMs - Date.now();
      if (remainingMs <= 0) {
        const renewed = await refreshOrRelogin(apiBaseUrl, activeToken, authCredentials, false);
        if (renewed) activeToken = renewed;
      } else if (remainingMs < 5 * 60 * 1000) {
        const renewed = await refreshOrRelogin(apiBaseUrl, activeToken, authCredentials, false);
        if (renewed) activeToken = renewed;
      }
    }
  } else if (auth && !activeToken && authCredentials?.email && authCredentials?.password) {
    const renewed = await refreshOrRelogin(apiBaseUrl, null, authCredentials, true);
    if (renewed) activeToken = renewed;
  }

  const buildHeaders = (jwt) => {
    const h = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (auth && jwt) {
      h.Authorization = `Bearer ${jwt}`;
    }
    return h;
  };

  const url = `${apiBaseUrl}${path.startsWith('/') ? path : `/${path}`}`;
  let res = await fetchWithTimeout(
    url,
    {
      method,
      headers: buildHeaders(activeToken),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    timeoutMs,
    signal
  );

  // On 401 Unauthenticated, attempt token refresh / auto-relogin once and retry the request
  if (auth && res.status === 401) {
    const renewed = await refreshOrRelogin(apiBaseUrl, activeToken, authCredentials, false);
    if (renewed) {
      activeToken = renewed;
      res = await fetchWithTimeout(
        url,
        {
          method,
          headers: buildHeaders(activeToken),
          body: body !== undefined ? JSON.stringify(body) : undefined,
        },
        timeoutMs,
        signal
      );
    } else {
      await chrome.storage.local.set({ token: null, authExpired: true });
      const expiredMsg = 'Session expired (JWT valid for 60 mins). Please sign in again on the Account tab.';
      await appendLog('error', `api:${path}`, expiredMsg, { status: 401, url });
      throw new Error(expiredMsg);
    }
  }

  const json = await res.json().catch(() => null);
  if (!res.ok || (json && json.success === false)) {
    const validationErrors = json?.errors ? ` (${JSON.stringify(json.errors)})` : '';
    const errMsg = `${json?.message || `API Error (${res.status})`}${validationErrors}`;
    await appendLog('error', `api:${path}`, errMsg, { status: res.status, url });
    const apiErr = new Error(errMsg);
    apiErr.status = res.status;
    throw apiErr;
  }
  return json?.data ?? json;
}

async function updateBadge(queue) {
  const count = Array.isArray(queue) ? queue.length : 0;
  await chrome.action.setBadgeText({ text: count > 0 ? String(count) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
}

async function notifyTabsQueueUpdated() {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id) {
      chrome.tabs.sendMessage(tab.id, { type: 'LIMITRA_QUEUE_UPDATED' }).catch(() => {});
    }
  }
}

async function fetchLimitraCategories(forceRefresh = false) {
  if (!forceRefresh) {
    const cached = await chrome.storage.local.get(['limitraCategories', 'limitraCategoriesAt']);
    const age = Date.now() - Number(cached.limitraCategoriesAt || 0);
    if (Array.isArray(cached.limitraCategories) && cached.limitraCategories.length && age < 15 * 60 * 1000) {
      return cached.limitraCategories;
    }
  }
  const data = await apiRequest('/categories', { auth: false });
  const list = Array.isArray(data) ? data : data?.items || [];
  await chrome.storage.local.set({
    limitraCategories: list,
    limitraCategoriesAt: Date.now(),
  });
  return list;
}

async function autoFetchVariantPrices(itemId, item, preferredTabId = null, signal = null) {
  const source = String(item?.source || '').toLowerCase();
  if (
    !item ||
    (source !== 'amazon' && source !== 'ebay' && source !== 'walmart') ||
    item.auto_price_fetched ||
    !Array.isArray(item.variants) ||
    !item.variants.some((v) => v?.needs_price_fetch)
  ) {
    return item;
  }

  if (signal?.aborted) {
    const err = new Error('Review restarted.');
    err.isCancelled = true;
    throw err;
  }

  try {
    let targetTabId = preferredTabId;
    if (!targetTabId) {
      const urlPatterns =
        source === 'amazon'
          ? [
              'https://*.amazon.com/*',
              'https://*.amazon.co.uk/*',
              'https://*.amazon.ca/*',
              'https://*.amazon.de/*',
              'https://*.amazon.fr/*',
            ]
          : source === 'walmart'
            ? ['https://*.walmart.com/*']
            : ['https://*.ebay.com/*', 'https://*.ebay.co.uk/*', 'https://*.ebay.ca/*', 'https://*.ebay.de/*'];

      const tabs = await chrome.tabs.query({ url: urlPatterns });
      const extId = String(item.external_product_id || '').toUpperCase();
      const targetTab =
        tabs.find((t) => extId && String(t.url || '').toUpperCase().includes(extId)) ||
        tabs.find((t) => t.active) ||
        tabs[0];
      targetTabId = targetTab?.id || null;
    }

    if (!targetTabId) {
      await appendLog(
        'warn',
        'variant-prices',
        `No open ${source} tab found to auto-fetch variation prices. Keep the ${source} tab open or click "Fetch Variation Prices".`,
        { queueId: itemId }
      );
      return item;
    }

    let sendError = null;
    const fetchPromise = chrome.tabs
      .sendMessage(targetTabId, {
        type: 'LIMITRA_FETCH_VARIANT_PRICES',
        queueId: itemId,
        externalProductId: item.external_product_id,
        currency: item.currency || 'USD',
        variants: item.variants,
        maxFetch: null,
        auto: true,
      })
      .catch((err) => {
        sendError = err?.message || String(err);
        return null;
      });

    const timeoutToken = Symbol('timeout');
    const cancelledToken = Symbol('cancelled');
    const tabClosedToken = Symbol('tabClosed');
    const runMeta = inFlightReviews.get(itemId);
    if (runMeta) runMeta.lastProgressAt = Date.now();

    let cleanupWait = () => {};
    const guardPromise = new Promise((resolve) => {
      const startedAt = Date.now();
      const interval = setInterval(() => {
        const now = Date.now();
        const lastProg = inFlightReviews.get(itemId)?.lastProgressAt || startedAt;
        if (now - startedAt >= VARIANT_FETCH_MAX_MS || now - lastProg >= VARIANT_FETCH_STALL_MS) {
          resolve(timeoutToken);
        }
      }, 2000);

      const onAbort = () => resolve(cancelledToken);
      const onTabRemoved = (closedTabId) => {
        if (closedTabId === targetTabId) resolve(tabClosedToken);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      chrome.tabs.onRemoved?.addListener(onTabRemoved);

      cleanupWait = () => {
        clearInterval(interval);
        signal?.removeEventListener('abort', onAbort);
        chrome.tabs.onRemoved?.removeListener(onTabRemoved);
      };
    });

    const res = await Promise.race([fetchPromise, guardPromise]).finally(() => cleanupWait());

    if (res === cancelledToken || signal?.aborted) {
      const err = new Error('Review restarted.');
      err.isCancelled = true;
      throw err;
    }

    if (res === timeoutToken || res === tabClosedToken) {
      // Preserve any partial variation prices already saved by LIMITRA_VARIANT_PARTIAL_UPDATE
      const freshRes = await chrome.storage.local.get(['reviewQueue']);
      const freshItem = (freshRes.reviewQueue || []).find((i) => i.queue_id === itemId);
      await appendLog(
        'warn',
        'variant-prices',
        res === tabClosedToken
          ? `Supplier ${source} tab closed during variant fetch; continuing AI review with partial prices.`
          : `Auto-fetch stalled/timed out on ${source}; continuing AI review with partial prices already saved.`,
        { queueId: itemId }
      );
      return freshItem ? { ...item, variants: freshItem.variants || item.variants, auto_price_fetched: true } : item;
    }

    if (sendError) {
      await appendLog(
        'warn',
        'variant-prices',
        `Could not reach ${source} tab (${sendError}). Refresh the ${source} tab after reloading the extension.`,
        { queueId: itemId }
      );
      return item;
    }

    if (res?.ok && Array.isArray(res.variants)) {
      const updatedItem = {
        ...item,
        variants: res.variants,
        auto_price_fetched: true,
      };
      await mutateReviewQueue((freshQueue) => {
        const freshIdx = freshQueue.findIndex((i) => i.queue_id === itemId);
        if (freshIdx === -1) return { queue: freshQueue, changed: false };
        const next = [...freshQueue];
        next[freshIdx] = {
          ...next[freshIdx],
          variants: res.variants,
          auto_price_fetched: true,
        };
        return { queue: next, changed: true };
      });
      const modeSummary =
        source === 'amazon'
          ? ` · ${res.ajaxHits ?? 0} aodAjaxMain / ${res.dpFallbacks ?? 0} full-page`
          : '';
      const perfSummary =
        res.elapsedSec != null
          ? ` in ${res.elapsedSec}s (${res.reqPerSec ?? 0} req/s · ${res.totalKB ?? 0} KB total, ${res.avgKB ?? 0} KB/req${modeSummary})`
          : '';
      const errParts = [];
      if (res.noOfferCount) errParts.push(`${res.noOfferCount} no-offer`);
      if (res.httpErrorCount) errParts.push(`${res.httpErrorCount} HTTP error(s)`);
      if (res.blockedCount) {
        errParts.push(`${res.blockedCount} blocked${res.firstBlockAt != null ? ` (first at req #${res.firstBlockAt})` : ''}`);
      }
      if (res.redirectedCount) errParts.push(`${res.redirectedCount} redirected`);
      const errSummary = errParts.length ? ` · ${errParts.join(' · ')}` : '';
      const logLevel =
        res.fetchedCount === 0 && (res.attemptedCount ?? 0) > 0
          ? 'error'
          : res.blockedCount || res.httpErrorCount
            ? 'warn'
            : 'info';
      await appendLog(
        logLevel,
        'variant-prices',
        `Auto-fetched ${res.fetchedCount ?? 0}/${res.totalPending ?? res.attemptedCount ?? 0} ${source} variation price(s)${perfSummary}${res.remainingCount ? ` · ${res.remainingCount} remaining` : ''}${errSummary}.`,
        res.sampleError ? { queueId: itemId, sampleError: res.sampleError } : { queueId: itemId }
      );
      return updatedItem;
    }

    await appendLog(
      'warn',
      'variant-prices',
      `Auto-fetch returned no updates on ${source}${res?.error ? `: ${res.error}` : ''}.`,
      { queueId: itemId }
    );
  } catch (err) {
    if (err?.isCancelled) throw err;
    await appendLog(
      'warn',
      'variant-prices',
      `Skipped automatic ${source} variation price fetch: ${err?.message || 'tab unavailable'}`,
      { queueId: itemId }
    );
  }

  return item;
}

async function runAiReviewOnItem(itemId, preferredTabId = null, { forceRestart = false } = {}) {
  const existingRun = inFlightReviews.get(itemId);
  if (existingRun) {
    if (!forceRestart) {
      // Allow re-running if stale; otherwise supersede cleanly
      try { existingRun.controller.abort(); } catch {}
    } else {
      try { existingRun.controller.abort(); } catch {}
    }
    inFlightReviews.delete(itemId);
  }

  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const startedAt = Date.now();
  const controller = new AbortController();

  const { token, authCredentials } = await getConfig();
  if (!token && !(authCredentials?.email && authCredentials?.password)) {
    const authErr = 'Please sign in on the Account tab to run AI review.';
    return mutateReviewQueue((queue) => {
      const idx = queue.findIndex((i) => i.queue_id === itemId);
      if (idx === -1) return { queue, changed: false, value: null };
      const next = [...queue];
      next[idx] = {
        ...next[idx],
        review_status: 'error',
        review_stage: null,
        review_error: authErr,
      };
      return { queue: next, changed: true, value: next[idx] };
    });
  }

  let item = await mutateReviewQueue((queue) => {
    const idx = queue.findIndex((i) => i.queue_id === itemId);
    if (idx === -1) return { queue, changed: false, value: null };
    const next = [...queue];
    const hasPendingVariantFetch =
      ['amazon', 'ebay', 'walmart'].includes(String(next[idx]?.source || '').toLowerCase()) &&
      !next[idx]?.auto_price_fetched &&
      Array.isArray(next[idx]?.variants) &&
      next[idx].variants.some((v) => v?.needs_price_fetch);
    next[idx] = {
      ...next[idx],
      review_status: 'reviewing',
      review_stage: hasPendingVariantFetch ? 'fetching_variants' : 'running_ai',
      review_started_at: startedAt,
      review_run_id: runId,
      review_error: null,
    };
    return { queue: next, changed: true, value: next[idx] };
  });

  if (!item) return null;

  inFlightReviews.set(itemId, { runId, controller, startedAt, lastProgressAt: startedAt });
  syncReviewKeepAlive();

  try {
    item = await autoFetchVariantPrices(itemId, item, preferredTabId, controller.signal);

    if (controller.signal.aborted || inFlightReviews.get(itemId)?.runId !== runId) {
      return null;
    }

    await mutateReviewQueue((queue) => {
      const idx = queue.findIndex((i) => i.queue_id === itemId);
      if (idx === -1 || queue[idx].review_run_id !== runId) return { queue, changed: false };
      const next = [...queue];
      next[idx] = { ...next[idx], review_stage: 'running_ai' };
      return { queue: next, changed: true };
    });

    const limitraCategories = await fetchLimitraCategories(false).catch(() => []);
    const compactCategories = limitraCategories.map((c) => ({
      id: c.id,
      name: c.name,
      subcategories: (c.subcategories || []).map((s) => ({ id: s.id, name: s.name })),
    }));

    const reviewed = await apiRequest('/admin/sourcing/extension-review', {
      method: 'POST',
      timeoutMs: REVIEW_API_TIMEOUT_MS,
      signal: controller.signal,
      body: {
        source: item.source,
        external_product_id: item.external_product_id,
        title: item.title,
        brand: item.brand,
        description: item.description,
        bullet_points: item.bullet_points || [],
        specifications: item.specifications || [],
        price: item.price,
        original_price: item.original_price,
        currency: item.currency || 'USD',
        shipping_price: item.shipping_price,
        ...resolveShippingWeight(item),
        item_weight_lb: item.item_weight_lb ?? null,
        reported_weight_lb: reportedWeight(item),
        available: item.available ?? true,
        image_url: item.image_url,
        images: item.images || [],
        product_url: item.product_url,
        category: item.category,
        category_path: item.category_path || [],
        variants: item.variants || [],
        categories: compactCategories,
      },
    });

    if (controller.signal.aborted || inFlightReviews.get(itemId)?.runId !== runId) {
      return null;
    }

    return await mutateReviewQueue((fresh) => {
      const freshIdx = fresh.findIndex((i) => i.queue_id === itemId);
      if (freshIdx === -1 || fresh[freshIdx].review_run_id !== runId) {
        return { queue: fresh, changed: false, value: null };
      }
      const enhanced = reviewed?.enhanced || {};
      const next = [...fresh];
      next[freshIdx] = {
        ...next[freshIdx],
        review_status: 'ready',
        review_stage: null,
        review_error: null,
        ai_enhanced: enhanced,
        seo_meta: reviewed?.seo_meta || null,
        quote: reviewed?.quote || null,
        warnings: reviewed?.warnings || [],
        reviewed_name: enhanced.name || next[freshIdx].title,
        reviewed_brand: enhanced.brand || next[freshIdx].brand || '',
        reviewed_description: enhanced.description || next[freshIdx].description || '',
        reviewed_category_id: enhanced.category_id || next[freshIdx].reviewed_category_id || '',
        reviewed_subcategory_id:
          enhanced.subcategory_id || next[freshIdx].reviewed_subcategory_id || '',
        reviewed_specifications:
          Array.isArray(enhanced.specifications) && enhanced.specifications.length
            ? enhanced.specifications
            : next[freshIdx].specifications || [],
        variants: Array.isArray(reviewed?.variants)
          ? reviewed.variants
          : next[freshIdx].variants || [],
      };
      return { queue: next, changed: true, value: next[freshIdx] };
    });
  } catch (err) {
    // If cancelled because a newer run superseded this one, do not clobber the newer run's state
    if (err?.isCancelled || controller.signal.aborted || inFlightReviews.get(itemId)?.runId !== runId) {
      return null;
    }
    const errMessage = err?.message || 'AI review failed';
    await appendLog('error', 'ai-review', errMessage, { queueId: itemId });
    return await mutateReviewQueue((fresh) => {
      const freshIdx = fresh.findIndex((i) => i.queue_id === itemId);
      if (freshIdx === -1 || fresh[freshIdx].review_run_id !== runId) {
        return { queue: fresh, changed: false, value: null };
      }
      const next = [...fresh];
      next[freshIdx] = {
        ...next[freshIdx],
        review_status: 'error',
        review_stage: null,
        review_error: errMessage,
      };
      return { queue: next, changed: true, value: next[freshIdx] };
    });
  } finally {
    if (inFlightReviews.get(itemId)?.runId === runId) {
      inFlightReviews.delete(itemId);
    }
    syncReviewKeepAlive();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'LIMITRA_ADD_TO_REVIEW') {
    (async () => {
      try {
        const product = msg.payload;
        if (!product || !product.external_product_id) {
          throw new Error('Missing product identifier (ASIN / Item ID).');
        }
        const queueId = `${product.source}:${product.external_product_id}`;

        const queue = await mutateReviewQueue((current) => {
          const next = [...current];
          const existingIdx = next.findIndex((i) => i.queue_id === queueId);

          const entry = {
            ...product,
            queue_id: queueId,
            added_at: new Date().toISOString(),
            review_status: 'pending',
            review_stage: null,
            review_started_at: null,
            review_run_id: null,
            review_error: null,
            auto_price_fetched: false,
            reviewed_name: product.title,
            reviewed_brand: product.brand || '',
            reviewed_description: product.description || '',
            reviewed_specifications: product.specifications || [],
            publish_immediately: true,
            default_stock: 10,
          };

          if (existingIdx !== -1) {
            const previous = next[existingIdx];
            const hasPreviousRealWeight = Boolean(
              previous.weight_source
              && previous.weight_source !== DEFAULT_SHIPPING_WEIGHT_SOURCE
              && previous.weight_lb
            );
            const hasIncomingSupplierWeight = Boolean(entry.weight_lb || entry.item_weight_lb || entry.reported_weight_lb);
            if (previous.weight_source === 'Manual confirmation' || (!hasIncomingSupplierWeight && hasPreviousRealWeight)) {
              entry.weight_lb = previous.weight_lb;
              entry.weight_source = previous.weight_source;
            }
            next[existingIdx] = { ...previous, ...entry };
          } else {
            next.unshift(entry);
          }
          return { queue: next, changed: true, value: next };
        });

        await updateBadge(queue);
        await notifyTabsQueueUpdated();
        await chrome.storage.local.remove(['currencyWarning']);
        await appendLog('info', 'queue', `Added to Review Queue: ${product.title}`, { queueId });

        // Kick off AI review before replying so MV3 keep-alive activates immediately.
        if (msg.autoProcess !== false) {
          runAiReviewOnItem(queueId, sender?.tab?.id || null, { forceRestart: true }).catch(() => {});
        }
        sendResponse({ ok: true, count: queue.length, queueId });
      } catch (err) {
        await appendLog('error', 'queue:add', err?.message || 'Failed to add product to queue', msg?.payload);
        sendResponse({ ok: false, error: err?.message || 'Failed to add product' });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_LOG_ERROR') {
    appendLog(msg.level || 'error', msg.scope || 'extension', msg.message, msg.details);
    return false;
  }

  if (msg?.type === 'LIMITRA_CURRENCY_WARNING') {
    if (msg.currency) {
      chrome.storage.local
        .set({
          currencyWarning: {
            currency: String(msg.currency).toUpperCase(),
            userMessage: msg.userMessage || null,
            updatedAt: Date.now(),
          },
        })
        .catch(() => {});
    } else {
      chrome.storage.local.remove(['currencyWarning']).catch(() => {});
    }
    return false;
  }

  if (msg?.type === 'LIMITRA_RUN_REVIEW') {
    runAiReviewOnItem(msg.queueId, msg.preferredTabId || null, { forceRestart: true })
      .then((item) => sendResponse({ ok: true, item }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === 'LIMITRA_RECONCILE_REVIEWS') {
    reconcileStaleReviews({ forceAll: Boolean(msg.forceAll) })
      .then((recoveredIds) => sendResponse({ ok: true, recoveredIds }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === 'LIMITRA_REFRESH_ME') {
    syncCurrentUserProfile()
      .then((user) => sendResponse({ ok: true, user }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_LIST') {
    fetchProcurementQueue({
      purchaseState: msg.purchaseState || 'to_buy',
      supplier: msg.supplier || '',
      q: msg.q || '',
    })
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, status: err?.status || 500, error: err.message }));
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_MARK_BOUGHT') {
    (async () => {
      try {
        const result = await procurementApiRequest('/admin/procurement/queue/mark-purchased', {
          method: 'POST',
          timeoutMs: 25000,
          body: {
            order_item_ids: msg.orderItemIds || [],
            supplier: msg.supplier || null,
            external_supplier_order_id: msg.externalSupplierOrderId || null,
            notes: msg.notes || null,
            advance_order_to_processing: msg.advanceOrderToProcessing !== false,
            source_channel: 'extension',
          },
        });
        await chrome.storage.local.remove(['procurementCartRun']);
        const queueData = await fetchProcurementQueue({ purchaseState: 'to_buy' }).catch(() => null);
        sendResponse({ ok: true, result, queueData });
      } catch (err) {
        sendResponse({ ok: false, status: err?.status || 500, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_UNMARK_BOUGHT') {
    (async () => {
      try {
        const result = await procurementApiRequest('/admin/procurement/queue/unmark-purchased', {
          method: 'POST',
          timeoutMs: 25000,
          body: {
            order_item_ids: msg.orderItemIds || [],
            reason: msg.reason || 'Reverted to buy queue from extension.',
          },
        });
        const queueData = await fetchProcurementQueue({
          purchaseState: msg.purchaseState || 'bought',
        }).catch(() => null);
        sendResponse({ ok: true, result, queueData });
      } catch (err) {
        sendResponse({ ok: false, status: err?.status || 500, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_ADD_TO_CART') {
    (async () => {
      try {
        await ensureProcurementAuthorized();
        // Refresh queue before starting so items bought by another admin are never re-added
        const freshQueue = await fetchProcurementQueue({ purchaseState: 'to_buy' });
        const groups = Array.isArray(freshQueue?.suppliers) ? freshQueue.suppliers : [];
        const group = groups.find((g) => g.group_key === msg.groupKey)
          || groups.find((g) => g.supplier === msg.supplier);
        if (!group) {
          throw new Error('No unbought items remain for this supplier.');
        }

        const requestedIds = Array.isArray(msg.orderItemIds) && msg.orderItemIds.length
          ? new Set(msg.orderItemIds.map(Number))
          : null;

        let batches = Array.isArray(group.cart_batches) ? group.cart_batches : [];
        if (requestedIds) {
          // Rebuild filtered batches containing ONLY the selected order items
          const filteredItems = (group.items || []).filter((it) => requestedIds.has(Number(it.order_item_id)));
          const byKey = new Map();
          for (const it of filteredItems) {
            const k = `${it.external_variant_id || it.external_product_id || it.sku || it.order_item_id}|${JSON.stringify(it.selected_options || {})}`;
            if (!byKey.has(k)) {
              byKey.set(k, {
                batch_key: k,
                supplier: it.supplier,
                host: it.supplier_host,
                external_product_id: it.external_product_id,
                external_variant_id: it.external_variant_id,
                supplier_url: it.supplier_url,
                product_name: it.product_name,
                image_url: it.image_url,
                selected_options: it.selected_options || {},
                resolution_status: it.resolution_status,
                resolution_note: it.resolution_note,
                quantity: 0,
                order_item_ids: [],
                order_numbers: [],
              });
            }
            const b = byKey.get(k);
            b.quantity += Number(it.quantity || 1);
            b.order_item_ids.push(Number(it.order_item_id));
            if (it.order_number && !b.order_numbers.includes(it.order_number)) {
              b.order_numbers.push(it.order_number);
            }
          }
          batches = Array.from(byKey.values());
        }

        if (!batches.length) {
          throw new Error('No unbought items selected to add to cart.');
        }

        activeCartRunCancelToken += 1;
        const token = activeCartRunCancelToken;
        const run = {
          active: true,
          paused: false,
          pauseReason: null,
          supplier: group.supplier,
          supplierLabel: group.supplier_label || group.supplier,
          host: group.host || 'manual',
          groupKey: group.group_key,
          tabId: null,
          amazonBatchAttempted: false,
          currentIndex: 0,
          startedAt: Date.now(),
          completedAt: null,
          items: batches.map((b) => ({
            ...b,
            status: 'pending',
            note: null,
          })),
        };

        await saveCartRun(run);
        sendResponse({ ok: true, run });
        executeCartRun(run, token).catch(() => {});
      } catch (err) {
        sendResponse({ ok: false, status: err?.status || 500, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_RESUME_CART_RUN') {
    (async () => {
      try {
        await ensureProcurementAuthorized();
        const { procurementCartRun: run } = await chrome.storage.local.get(['procurementCartRun']);
        if (!run || !Array.isArray(run.items)) {
          throw new Error('No paused cart run to resume.');
        }
        activeCartRunCancelToken += 1;
        const token = activeCartRunCancelToken;
        run.active = true;
        run.paused = false;
        run.pauseReason = null;
        await saveCartRun(run);
        sendResponse({ ok: true, run });
        executeCartRun(run, token).catch(() => {});
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_PROCUREMENT_CANCEL_CART_RUN') {
    (async () => {
      activeCartRunCancelToken += 1;
      await chrome.storage.local.remove(['procurementCartRun']);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_LOGIN') {
    (async () => {
      try {
        if (msg.apiBaseUrl) {
          await chrome.storage.local.set({ apiBaseUrl: msg.apiBaseUrl });
        }
        const data = await apiRequest('/login', {
          method: 'POST',
          auth: false,
          body: { email: msg.email, password: msg.password },
        });
        const token = data?.access_token || data?.token;
        if (!token) throw new Error('No access token returned.');
        await chrome.storage.local.remove(['procurementQueue', 'procurementCartRun']);
        await chrome.storage.local.set({
          token,
          user: data?.user || null,
          authExpired: false,
          authCredentials: { email: msg.email, password: msg.password },
        });
        if (hasProcurementPermission(data?.user)) {
          fetchProcurementQueue({ purchaseState: 'to_buy' }).catch(() => {});
        }
        sendResponse({ ok: true, user: data?.user || null });

        // Automatically retry any queued products that previously failed due to expired auth
        const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
        for (const item of reviewQueue) {
          if (
            item.review_status === 'pending' ||
            (item.review_status === 'error' && /unauthenticated|session expired/i.test(item.review_error || ''))
          ) {
            runAiReviewOnItem(item.queue_id).catch(() => {});
          }
        }
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_GET_CATEGORIES') {
    fetchLimitraCategories(Boolean(msg.forceRefresh))
      .then((cats) => sendResponse({ ok: true, categories: cats }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg?.type === 'LIMITRA_PUBLISH_PRODUCT') {
    (async () => {
      try {
        const result = await apiRequest('/admin/sourcing/extension-import', {
          method: 'POST',
          body: msg.payload,
        });

        const res = await chrome.storage.local.get(['publishedHistory']);
        const queue = await mutateReviewQueue((current) => {
          const next = current.filter((i) => i.queue_id !== msg.queueId);
          return { queue: next, changed: true, value: next };
        });
        const history = Array.isArray(res.publishedHistory) ? res.publishedHistory : [];
        history.unshift({
          queue_id: msg.queueId,
          product_id: result?.product?.id || result?.product_id,
          name: msg.payload.name,
          source: msg.payload.source,
          price_ngn: result?.product?.price || result?.final_price_ngn,
          published: Boolean(msg.payload.publish),
          imported_at: new Date().toISOString(),
        });

        await chrome.storage.local.set({
          publishedHistory: history.slice(0, 50),
        });
        await updateBadge(queue);
        await notifyTabsQueueUpdated();
        sendResponse({ ok: true, result });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_SET_PROXY') {
    (async () => {
      try {
        const proxyConfig = msg.proxyConfig || { enabled: false };
        await chrome.storage.local.set({ proxyConfig });
        await applyProxySettings(proxyConfig);
        sendResponse({ ok: true, proxyConfig });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }

  if (msg?.type === 'LIMITRA_VARIANT_PROGRESS') {
    const meta = inFlightReviews.get(msg.queueId);
    if (meta) meta.lastProgressAt = Date.now();
    chrome.storage.local.set({
      variantFetchProgress: {
        queueId: msg.queueId,
        current: msg.current,
        total: msg.total,
      },
    });
    return false;
  }

  if (msg?.type === 'LIMITRA_VARIANT_PARTIAL_UPDATE' && msg.queueId && Array.isArray(msg.variants)) {
    const meta = inFlightReviews.get(msg.queueId);
    if (meta) meta.lastProgressAt = Date.now();
    mutateReviewQueue((queue) => {
      const idx = queue.findIndex((i) => i.queue_id === msg.queueId);
      if (idx === -1) return { queue, changed: false };
      const next = [...queue];
      // Patch ONLY variants so concurrent review_status transitions are never clobbered
      next[idx] = { ...next[idx], variants: msg.variants };
      return { queue: next, changed: true };
    }).catch(() => {});
    return false;
  }

  return false;
});

