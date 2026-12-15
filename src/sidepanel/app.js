import {
  DEFAULT_SHIPPING_WEIGHT_LB,
  DEFAULT_SHIPPING_WEIGHT_SOURCE,
  resolveShippingWeight,
  reportedWeight,
} from '../shipping-weight.js';

let categories = [];
let activeQueueId = null;
const selectedQueueIds = new Set();

// Procurement state (strictly gated by procurement.purchase)
let procurementAuthorized = false;
let procurementState = 'to_buy'; // 'to_buy' | 'bought'
let procurementSearch = '';
const selectedProcurementItemIds = new Set();
const collapsedSupplierGroups = new Set();
let activeMarkDialog = null; // { groupKey, supplier, supplierLabel, orderItemIds }
let procurementInitialFetchDone = false;

function hasProcurementPermission(user) {
  const perms = Array.isArray(user?.permissions) ? user.permissions : [];
  return perms.some((p) => {
    const name = typeof p === 'string' ? p : p?.name || p?.key || p?.slug || '';
    return name === '*' || name === 'procurement.purchase';
  });
}

function $(id) {
  return document.getElementById(id);
}

function escapeHtml(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function switchTab(tabName) {
  if (tabName === 'procurement' && !procurementAuthorized) return;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  if (tabName === 'procurement' && procurementAuthorized) {
    refreshProcurementQueue(false).catch(() => {});
  }
}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

function isJwtExpired(token) {
  if (!token || typeof token !== 'string') return true;
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(atob(base64));
    return typeof payload?.exp === 'number' && payload.exp * 1000 <= Date.now();
  } catch {
    return false;
  }
}

async function loadState() {
  const state = await chrome.storage.local.get([
    'apiBaseUrl',
    'token',
    'user',
    'authExpired',
    'authCredentials',
    'reviewQueue',
    'publishedHistory',
    'proxyConfig',
    'variantFetchProgress',
    'errorLogs',
    'procurementQueue',
    'procurementCartRun',
    'currencyWarning',
  ]);

  if (state.currencyWarning?.currency) {
    const bulkStatusEl = $('bulk-status');
    if (
      state.currencyWarning.userMessage &&
      bulkStatusEl &&
      (!bulkStatusEl.textContent.trim() || bulkStatusEl.classList.contains('status-error'))
    ) {
      bulkStatusEl.textContent = state.currencyWarning.userMessage;
      bulkStatusEl.classList.add('status-error');
    }
  }

  const proxy = state.proxyConfig || {};
  $('proxy-enabled').checked = Boolean(proxy.enabled);
  if (proxy.scheme) $('proxy-scheme').value = proxy.scheme;
  if (proxy.host) $('proxy-host').value = proxy.host;
  if (proxy.port) $('proxy-port').value = proxy.port;
  if (proxy.username) $('proxy-user').value = proxy.username;
  if (proxy.password) $('proxy-pass').value = proxy.password;
  $('proxy-status').textContent =
    proxy.enabled && proxy.host && proxy.port
      ? `Proxy Active (${proxy.scheme || 'HTTP'} ${proxy.host}:${proxy.port}) — target sites only`
      : 'Direct connection (no proxy)';

  if (state.apiBaseUrl) $('api-url').value = state.apiBaseUrl;
  const user = state.user;
  if (user?.email && !$('login-email').value) {
    $('login-email').value = user.email;
  }

  const hasAutoRenew = Boolean(state.authCredentials?.email && state.authCredentials?.password);
  const tokenExpired = state.token ? isJwtExpired(state.token) : true;

  if (state.token && (!tokenExpired || hasAutoRenew) && user) {
    $('auth-status').textContent = `Signed in as ${user.email || user.name}`;
    $('auth-status').style.color = '';
    $('btn-logout').classList.remove('hidden');
  } else if (state.token && (!tokenExpired || hasAutoRenew)) {
    $('auth-status').textContent = 'Signed in';
    $('auth-status').style.color = '';
    $('btn-logout').classList.remove('hidden');
  } else if (state.authExpired || (state.token && tokenExpired && !hasAutoRenew)) {
    $('auth-status').textContent = `Session expired${user?.email ? ` (${user.email})` : ''} — sign in on Account tab`;
    $('auth-status').style.color = '#f87171';
    $('btn-logout').classList.remove('hidden');
  } else {
    $('auth-status').textContent = 'Not signed in — open Account tab';
    $('auth-status').style.color = '';
    $('btn-logout').classList.add('hidden');
  }

  const isSignedIn = Boolean(state.token && (!tokenExpired || hasAutoRenew));
  procurementAuthorized = Boolean(isSignedIn && hasProcurementPermission(user));
  const procTabBtn = $('tab-btn-procurement');
  if (procTabBtn) {
    procTabBtn.classList.toggle('hidden', !procurementAuthorized);
  }
  if (!procurementAuthorized) {
    activeMarkDialog = null;
    procurementInitialFetchDone = false;
    if ($('tab-procurement')?.classList.contains('active')) {
      switchTab('queue');
    }
  } else {
    renderProcurement(state.procurementQueue || null, state.procurementCartRun || null);
    if (!procurementInitialFetchDone) {
      procurementInitialFetchDone = true;
      refreshProcurementQueue(false).catch(() => {});
    }
  }

  const queue = Array.isArray(state.reviewQueue) ? state.reviewQueue : [];
  $('queue-badge').textContent = String(queue.length);

  renderQueue(queue);
  renderHistory(Array.isArray(state.publishedHistory) ? state.publishedHistory : []);
  const logs = Array.isArray(state.errorLogs) ? state.errorLogs : [];
  const errCount = logs.filter((l) => l.level === 'error').length;
  $('logs-badge').textContent = String(errCount);
  renderLogs(logs);
  if (activeQueueId) {
    const item = queue.find((i) => i.queue_id === activeQueueId);
    if (item) renderEditor(item);
    else closeEditor();
  }
}

function renderQueue(queue) {
  const container = $('queue-list');
  const bulkBar = $('bulk-bar');
  if (activeQueueId) {
    container.classList.add('hidden');
    bulkBar?.classList.add('hidden');
    return;
  }
  container.classList.remove('hidden');

  if (!queue.length) {
    selectedQueueIds.clear();
    bulkBar?.classList.add('hidden');
    container.innerHTML =
      '<div class="card"><p class="muted">No products in review yet. Click the Limitra cart icon on Amazon, eBay, Walmart, or Macy\'s products, or click "Add All on Page".</p></div>';
    return;
  }

  bulkBar?.classList.remove('hidden');
  const validIds = new Set(queue.map((i) => i.queue_id));
  for (const id of [...selectedQueueIds]) {
    if (!validIds.has(id)) selectedQueueIds.delete(id);
  }
  $('selected-count').textContent = String(selectedQueueIds.size);
  $('chk-select-all').checked = queue.length > 0 && selectedQueueIds.size === queue.length;

  container.innerHTML = queue
    .map((item) => {
      const statusClass =
        item.review_status === 'ready'
          ? 'badge-ready'
          : item.review_status === 'reviewing'
            ? 'badge-reviewing'
            : item.review_status === 'error'
              ? 'badge-error'
              : '';
      const ngn = item.quote?.proposed_price_ngn
        ? `₦${Number(item.quote.proposed_price_ngn).toLocaleString()}`
        : `${item.currency || 'USD'} ${item.price ?? '?'}`;
      const varCount = Array.isArray(item.variants) ? item.variants.length : 0;
      const checked = selectedQueueIds.has(item.queue_id) ? 'checked' : '';

      const statusLabel =
        item.review_status === 'reviewing'
          ? item.review_stage === 'fetching_variants'
            ? 'fetching variants…'
            : 'reviewing…'
          : item.review_status || 'pending';
      const retryLabel =
        item.review_status === 'reviewing'
          ? 'Restart AI'
          : item.review_status === 'ready'
            ? 'Re-run AI'
            : 'Retry AI';

      return `
        <div class="card queue-item" data-qid="${escapeHtml(item.queue_id)}">
          <input type="checkbox" class="queue-chk" data-chk-qid="${escapeHtml(item.queue_id)}" ${checked} style="width:auto;margin-top:4px" />
          <img src="${escapeHtml(item.image_url || item.images?.[0] || '')}" alt="" />
          <div style="flex:1;min-width:0">
            <h3>${escapeHtml(item.reviewed_name || item.title)}</h3>
            <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
              <span class="badge">${escapeHtml(item.source)}</span>
              <span class="badge ${statusClass}">${escapeHtml(statusLabel)}</span>
              <span class="muted">${escapeHtml(ngn)} · ${varCount} variants</span>
              <button class="btn btn-secondary btn-retry-ai" data-retry-qid="${escapeHtml(item.queue_id)}" style="padding:2px 8px;font-size:11px">${retryLabel}</button>
            </div>
            ${item.review_error ? `<div class="muted" style="color:#f87171;margin-top:4px">${escapeHtml(item.review_error)}</div>` : ''}
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.queue-chk').forEach((chk) => {
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', () => {
      const qid = chk.getAttribute('data-chk-qid');
      if (chk.checked) selectedQueueIds.add(qid);
      else selectedQueueIds.delete(qid);
      $('selected-count').textContent = String(selectedQueueIds.size);
      $('chk-select-all').checked = queue.length > 0 && selectedQueueIds.size === queue.length;
    });
  });

  container.querySelectorAll('.btn-retry-ai').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const qid = btn.getAttribute('data-retry-qid');
      btn.disabled = true;
      btn.textContent = 'Running…';
      try {
        await chrome.runtime.sendMessage({ type: 'LIMITRA_RUN_REVIEW', queueId: qid, forceRestart: true });
      } finally {
        loadState();
      }
    });
  });

  container.querySelectorAll('[data-qid]').forEach((card) => {
    card.addEventListener('click', async () => {
      const qid = card.getAttribute('data-qid');
      if (!categories.length) await fetchCategories(true);
      const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
      const item = reviewQueue.find((i) => i.queue_id === qid);
      if (item) {
        activeQueueId = qid;
        renderQueue(reviewQueue);
        renderEditor(item);
      }
    });
  });
}

function closeEditor() {
  activeQueueId = null;
  $('editor-view').classList.add('hidden');
  $('queue-list').classList.remove('hidden');
  loadState();
}

function importSpecifications(item) {
  const original = item.specifications || [];
  const reviewed = item.reviewed_specifications || original;
  if (!['amazon', 'ebay'].includes(item.source)) return reviewed;
  const isCondition = (spec) => /^condition$/i.test(spec?.name?.trim());
  const value = original.find(isCondition)?.value?.split(/:\s|\s+Read more\b/i)[0].trim().slice(0, 100);
  const otherSpecs = reviewed.filter((spec) => !isCondition(spec));
  return value ? [{ name: 'Condition', value }, ...otherSpecs] : otherSpecs;
}

function renderEditor(item) {
  const view = $('editor-view');
  view.classList.remove('hidden');

  const catOptions = categories
    .map(
      (c) =>
        `<option value="${c.id}" ${Number(item.reviewed_category_id) === Number(c.id) ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
    )
    .join('');

  const selectedCat = categories.find(
    (c) => Number(c.id) === Number(item.reviewed_category_id)
  );
  const subOptions = (selectedCat?.subcategories || [])
    .map(
      (s) =>
        `<option value="${s.id}" ${Number(item.reviewed_subcategory_id) === Number(s.id) ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
    )
    .join('');

  const variantsHtml = (item.variants || [])
    .map(
      (v, idx) => `
      <div class="variant-row"${v.available === false ? ' style="opacity:0.6"' : ''}>
        <input type="checkbox" class="var-keep" data-idx="${idx}" ${v.available === false ? '' : 'checked'} />
        <div>
          <strong>${escapeHtml(v.value || Object.values(v.selected_options || {}).join(' / '))}</strong>
          <div class="muted">${escapeHtml(v.sku || v.id || '')} · ${(v.images || []).length} img(s)${v.available === false ? ' · <span style="color:#f87171">Out of stock</span>' : ''}</div>
        </div>
        <input type="number" step="0.01" class="var-price" data-idx="${idx}" value="${v.price ?? item.price ?? ''}" placeholder="Price" />
        <div class="muted">${v.proposed_price_ngn ? `₦${Number(v.proposed_price_ngn).toLocaleString()}` : (item.quote?.proposed_price_ngn ? `₦${Number(item.quote.proposed_price_ngn).toLocaleString()}` : '—')}</div>
      </div>`
    )
    .join('');

  const isReviewing = item.review_status === 'reviewing';
  const reviewStageText =
    item.review_stage === 'fetching_variants'
      ? 'Fetching live variation prices from supplier tab…'
      : 'Running Limitra AI enhancement & NGN pricing…';
  const shippingWeight = resolveShippingWeight(item);
  const originalWeight = shippingWeight.weight_lb;
  const condition = importSpecifications(item).find((spec) => spec.name === 'Condition')?.value;
  const readWeight = () => {
    const value = Number($('ed-weight').value);
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const weightPayload = () => {
    const enteredWeight = readWeight();
    const weight = enteredWeight ?? DEFAULT_SHIPPING_WEIGHT_LB;
    const weightSource = enteredWeight == null
      ? DEFAULT_SHIPPING_WEIGHT_SOURCE
      : enteredWeight === originalWeight
        ? shippingWeight.weight_source
        : 'Manual confirmation';
    return {
      weight_lb: weight,
      weight_source: weightSource,
      item_weight_lb: item.item_weight_lb ?? null,
      reported_weight_lb: reportedWeight(item),
    };
  };

  view.innerHTML = `
    <div class="stack">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <button id="ed-back" class="btn btn-secondary">← Back</button>
        <div style="display:flex;gap:6px">
          <button id="ed-ai" class="btn btn-secondary">${isReviewing ? 'Cancel & Re-run AI' : 'Re-run AI + Quote'}</button>
          <button id="ed-remove" class="btn btn-danger">Remove</button>
        </div>
      </div>

      ${(item.warnings || []).length ? `<div class="card"><p class="muted">${escapeHtml(item.warnings.join(' | '))}</p></div>` : ''}

      <div class="card stack">
        <label>Product Title (AI Optimized)
          <input id="ed-name" value="${escapeHtml(item.reviewed_name || item.title)}" />
        </label>
        <label>Brand
          <input id="ed-brand" value="${escapeHtml(item.reviewed_brand || item.brand || '')}" />
        </label>
        ${condition ? `<div class="muted"><strong>Condition</strong> ${escapeHtml(condition)}</div>` : ''}
        <label>Category
          <select id="ed-cat"><option value="">Select category…</option>${catOptions}</select>
        </label>
        <label>Subcategory
          <select id="ed-sub"><option value="">Optional subcategory…</option>${subOptions}</select>
        </label>
        <label>Description
          <textarea id="ed-desc">${escapeHtml(item.reviewed_description || item.description || '')}</textarea>
        </label>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
          <label>Supplier Price (${escapeHtml(item.currency || 'USD')})
            <input id="ed-price" type="number" step="0.01" value="${item.price ?? ''}" />
          </label>
          <label>Stock Qty
            <input id="ed-stock" type="number" min="0" value="${item.default_stock ?? 10}" />
          </label>
        </div>
        <label>Shipping weight (lb)
          <input id="ed-weight" type="number" min="0.000001" step="any" value="${originalWeight ?? ''}" placeholder="Enter weight" />
        </label>
        <div class="muted" id="ed-weight-note">
          ${originalWeight != null ? `Source: ${escapeHtml(shippingWeight.weight_source)}.` : 'A weight is required for cargo pricing and publishing.'}
          ${item.item_weight_lb != null ? ` Item weight: ${escapeHtml(item.item_weight_lb)} lb.` : ''}
          ${reportedWeight(item) != null ? ` Unclassified weight: ${escapeHtml(reportedWeight(item))} lb.` : ''}
          ${(item.variants || []).length > 1 ? ' Verify this weight applies to every imported variant.' : ''}
        </div>
        <div class="muted" id="ed-price-quote">
          Calculated Limitra Price: <strong>${item.quote?.proposed_price_ngn ? `₦${Number(item.quote.proposed_price_ngn).toLocaleString()}` : 'Run AI + Quote to calculate'}</strong>
        </div>
      </div>

      <div class="card stack">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>Variations (${(item.variants || []).length})</strong>
          ${item.source === 'amazon' || item.source === 'ebay' || item.source === 'walmart' ? '<button id="ed-fetch-vars" class="btn btn-secondary">Fetch Variation Prices</button>' : ''}
        </div>
        ${variantsHtml || '<p class="muted">No variations detected for this product.</p>'}
      </div>

      <div style="display:flex;gap:8px">
        <button id="ed-publish" class="btn btn-success" style="flex:1" ${isReviewing ? 'disabled' : ''}>Add Officially to Limitra</button>
        <button id="ed-draft" class="btn btn-secondary" ${isReviewing ? 'disabled' : ''}>Save Draft</button>
      </div>
      <p id="ed-status" class="muted">${isReviewing ? reviewStageText : (item.review_error ? escapeHtml(item.review_error) : '')}</p>
    </div>
  `;

  $('ed-back').addEventListener('click', closeEditor);
  $('ed-weight').addEventListener('input', () => {
    $('ed-price-quote').hidden = readWeight() !== originalWeight;
  });

  $('ed-cat').addEventListener('change', () => {
    const chosen = categories.find((c) => Number(c.id) === Number($('ed-cat').value));
    $('ed-sub').innerHTML =
      '<option value="">Optional subcategory…</option>' +
      (chosen?.subcategories || [])
        .map((s) => `<option value="${s.id}">${escapeHtml(s.name)}</option>`)
        .join('');
  });

  $('ed-ai').addEventListener('click', async () => {
    const btn = $('ed-ai');
    btn.disabled = true;
    btn.textContent = 'Running AI + Quote…';
    $('ed-status').textContent = 'Running Limitra AI enhancement & NGN pricing…';
    try {
      const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
      const idx = reviewQueue.findIndex((i) => i.queue_id === item.queue_id);
      if (idx !== -1) {
        reviewQueue[idx].price = Number($('ed-price').value) || reviewQueue[idx].price;
        Object.assign(reviewQueue[idx], weightPayload());
        if (Array.isArray(reviewQueue[idx].variants)) {
          document.querySelectorAll('.var-price').forEach((inp) => {
            const vIdx = Number(inp.dataset.idx);
            const vPrice = Number(inp.value);
            if (reviewQueue[idx].variants[vIdx] && Number.isFinite(vPrice) && vPrice > 0) {
              reviewQueue[idx].variants[vIdx].price = vPrice;
            }
          });
        }
        await chrome.storage.local.set({ reviewQueue });
      }
      const res = await chrome.runtime.sendMessage({ type: 'LIMITRA_RUN_REVIEW', queueId: item.queue_id, forceRestart: true });
      await loadState();
      if ($('ed-status') && res?.item?.review_status === 'ready') {
        $('ed-status').textContent = res.item.quote?.missing_inputs?.includes('weight_lb')
          ? 'Enter a shipping weight to calculate the NGN quote.'
          : 'AI enhancement & NGN quote updated.';
      }
    } catch (err) {
      if ($('ed-status')) $('ed-status').textContent = err?.message || 'AI review failed.';
    } finally {
      if ($('ed-ai')) {
        $('ed-ai').disabled = false;
        $('ed-ai').textContent = 'Re-run AI + Quote';
      }
    }
  });

  $('ed-fetch-vars')?.addEventListener('click', async () => {
    const btn = $('ed-fetch-vars');
    const isEbay = item.source === 'ebay';
    const isWalmart = item.source === 'walmart';
    const siteLabel = isEbay ? 'eBay' : isWalmart ? 'Walmart' : 'Amazon';
    btn.disabled = true;
    btn.textContent = 'Fetching…';
    $('ed-status').textContent = `Locating ${siteLabel} tab to fetch live variation prices…`;

    try {
      const urlPatterns = isEbay
        ? ['https://*.ebay.com/*', 'https://*.ebay.co.uk/*', 'https://*.ebay.ca/*', 'https://*.ebay.de/*']
        : isWalmart
          ? ['https://*.walmart.com/*']
          : ['https://*.amazon.com/*', 'https://*.amazon.co.uk/*', 'https://*.amazon.ca/*', 'https://*.amazon.de/*', 'https://*.amazon.fr/*'];
      const tabs = await chrome.tabs.query({ url: urlPatterns });
      const extId = String(item.external_product_id || '').toUpperCase();
      const targetTab =
        tabs.find((t) => extId && String(t.url || '').toUpperCase().includes(extId)) ||
        tabs.find((t) => t.active) ||
        tabs[0];
      if (!targetTab?.id) {
        $('ed-status').textContent = `Open any ${siteLabel} tab first so variation prices can be fetched in your session.`;
        btn.disabled = false;
        btn.textContent = 'Fetch Variation Prices';
        return;
      }

      const progressListener = (changes) => {
        const p = changes?.variantFetchProgress?.newValue;
        if (p && p.queueId === item.queue_id) {
          btn.textContent = `Fetching ${p.current}/${p.total}…`;
          $('ed-status').textContent = `Fetching variation ${p.current} of ${p.total} from ${siteLabel}…`;
        }
      };
      chrome.storage.onChanged.addListener(progressListener);

      const res = await chrome.tabs
        .sendMessage(targetTab.id, {
          type: 'LIMITRA_FETCH_VARIANT_PRICES',
          queueId: item.queue_id,
          externalProductId: item.external_product_id,
          currency: item.currency || 'USD',
          variants: item.variants || [],
        })
        .finally(() => {
          chrome.storage.onChanged.removeListener(progressListener);
        });

      if (res?.ok) {
        const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
        const idx = reviewQueue.findIndex((i) => i.queue_id === item.queue_id);
        if (idx !== -1) {
          reviewQueue[idx].variants = res.variants;
          reviewQueue[idx].auto_price_fetched = true;
          await chrome.storage.local.set({ reviewQueue });
          $('ed-status').textContent = `Fetched ${res.fetchedCount ?? 0} variation price(s). Running NGN quote…`;
          await chrome.runtime.sendMessage({ type: 'LIMITRA_RUN_REVIEW', queueId: item.queue_id });
          loadState();
          return;
        }
      }
      $('ed-status').textContent = `Could not fetch variation prices. Refresh the ${siteLabel} tab and try again.`;
    } catch (err) {
      $('ed-status').textContent = err?.message || 'Failed to fetch variation prices.';
    } finally {
      if ($('ed-fetch-vars')) {
        $('ed-fetch-vars').disabled = false;
        $('ed-fetch-vars').textContent = 'Fetch Variation Prices';
      }
    }
  });

  $('ed-remove').addEventListener('click', async () => {
    const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
    const next = reviewQueue.filter((i) => i.queue_id !== item.queue_id);
    await chrome.storage.local.set({ reviewQueue: next });
    closeEditor();
    loadState();
  });

  const submitImport = async (publish) => {
    const categoryId = Number($('ed-cat').value);
    if (!categoryId) {
      $('ed-status').textContent = 'Please select a category first.';
      return;
    }

    if (publish && weightPayload().weight_lb == null) {
      $('ed-status').textContent = 'Enter a shipping weight before publishing.';
      $('ed-weight').focus();
      return;
    }

    const defaultProductPrice = Number($('ed-price').value) || item.price;
    const keptVariants = [];
    document.querySelectorAll('.var-keep').forEach((chk) => {
      if (!chk.checked) return;
      const idx = Number(chk.dataset.idx);
      const baseVar = item.variants[idx];
      const priceInput = document.querySelector(`.var-price[data-idx="${idx}"]`);
      const editedPrice = Number(priceInput?.value);
      const fallbackVarPrice =
        baseVar.price != null && Number(baseVar.price) > 0
          ? Number(baseVar.price)
          : defaultProductPrice;
      keptVariants.push({
        ...baseVar,
        price: Number.isFinite(editedPrice) && editedPrice > 0 ? editedPrice : fallbackVarPrice,
      });
    });

    $('ed-status').textContent = publish ? 'Publishing officially to Limitra…' : 'Saving draft…';
    const res = await chrome.runtime.sendMessage({
      type: 'LIMITRA_PUBLISH_PRODUCT',
      queueId: item.queue_id,
      payload: {
        source: item.source,
        external_product_id: item.external_product_id,
        category_id: categoryId,
        subcategory_id: $('ed-sub').value ? Number($('ed-sub').value) : null,
        name: $('ed-name').value.trim(),
        brand: $('ed-brand').value.trim() || null,
        description: $('ed-desc').value.trim(),
        seo_meta: item.seo_meta || null,
        publish,
        stock: Number($('ed-stock').value) || 10,
        specifications: importSpecifications(item),
        price: Number($('ed-price').value) || item.price,
        original_price: item.original_price || null,
        currency: item.currency || 'USD',
        shipping_price: item.shipping_price ?? null,
        ...weightPayload(),
        available: item.available ?? true,
        image_url: item.image_url,
        images: item.images || [],
        product_url: item.product_url,
        variants: keptVariants,
      },
    });

    if (res?.ok) {
      closeEditor();
      loadState();
    } else {
      $('ed-status').textContent = res?.error || 'Import failed.';
    }
  };

  $('ed-publish').addEventListener('click', () => submitImport(true));
  $('ed-draft').addEventListener('click', () => submitImport(false));
}

function renderHistory(history) {
  const el = $('history-list');
  if (!history.length) {
    el.innerHTML = '<div class="card"><p class="muted">No products published yet.</p></div>';
    return;
  }
  el.innerHTML = history
    .map(
      (h) => `
      <div class="card">
        <strong>${escapeHtml(h.name)}</strong>
        <div class="muted">${escapeHtml(h.source)} · ${h.price_ngn ? `₦${Number(h.price_ngn).toLocaleString()}` : ''} · ${h.published ? 'Live on Limitra' : 'Draft'}</div>
      </div>`
    )
    .join('');
}

function renderLogs(logs) {
  const el = $('logs-list');
  if (!logs.length) {
    el.innerHTML = '<div class="card"><p class="muted">No logs recorded yet.</p></div>';
    return;
  }
  el.innerHTML = logs
    .map(
      (log) => `
      <div class="card">
        <div style="display:flex;justify-content:space-between;gap:6px;align-items:center;margin-bottom:4px">
          <span class="badge ${log.level === 'error' ? 'badge-error' : 'badge-ready'}">${escapeHtml(log.level)} · ${escapeHtml(log.scope)}</span>
          <span class="muted">${escapeHtml(new Date(log.timestamp).toLocaleTimeString())}</span>
        </div>
        <div style="word-break:break-word">${escapeHtml(log.message)}</div>
        ${log.details ? `<pre class="muted" style="white-space:pre-wrap;word-break:break-all;margin:6px 0 0;font-size:11px">${escapeHtml(log.details)}</pre>` : ''}
      </div>`
    )
    .join('');
}

$('btn-copy-logs').addEventListener('click', async () => {
  const { errorLogs = [] } = await chrome.storage.local.get(['errorLogs']);
  await navigator.clipboard.writeText(JSON.stringify(errorLogs, null, 2));
  $('btn-copy-logs').textContent = 'Copied ✓';
  setTimeout(() => { $('btn-copy-logs').textContent = 'Copy Logs'; }, 1500);
});

$('btn-clear-logs').addEventListener('click', async () => {
  await chrome.storage.local.set({ errorLogs: [] });
  loadState();
});

$('chk-select-all').addEventListener('change', async () => {
  const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
  if ($('chk-select-all').checked) {
    reviewQueue.forEach((i) => selectedQueueIds.add(i.queue_id));
  } else {
    selectedQueueIds.clear();
  }
  renderQueue(reviewQueue);
});

$('btn-bulk-scan').addEventListener('click', async () => {
  const btn = $('btn-bulk-scan');
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  $('bulk-status').classList.remove('status-error');
  $('bulk-status').textContent = 'Extracting all products on the active supplier page…';

  const progressListener = (changes) => {
    const p = changes?.variantFetchProgress?.newValue;
    if (p?.queueId === '__bulk_extract__') {
      btn.textContent = `Adding ${p.current}/${p.total}…`;
      $('bulk-status').textContent = `Extracting product ${p.current} of ${p.total}…`;
    }
  };
  chrome.storage.onChanged.addListener(progressListener);

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active tab found.');
    const res = await chrome.tabs.sendMessage(tab.id, {
      type: 'LIMITRA_BULK_EXTRACT_CARDS',
      limit: 24,
    });
    if (res?.ok) {
      $('bulk-status').classList.remove('status-error');
      $('bulk-status').textContent = `Added ${res.added} product(s) to Review (${res.failed} failed). Click "Run AI on All" next.`;
    } else if (res?.code === 'NON_USD_CURRENCY') {
      $('bulk-status').classList.add('status-error');
      $('bulk-status').textContent = res.error || 'Non-USD currency detected.';
    } else {
      $('bulk-status').classList.add('status-error');
      $('bulk-status').textContent = res?.error || 'Could not bulk-scan this page.';
    }
    await loadState();
  } catch (err) {
    $('bulk-status').classList.add('status-error');
    $('bulk-status').textContent = err?.message || 'Open an Amazon, eBay, Walmart, or Macy\'s search/category page first.';
  } finally {
    chrome.storage.onChanged.removeListener(progressListener);
    btn.disabled = false;
    btn.textContent = 'Add All on Page';
  }
});

async function runBulkImport(publish) {
  const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
  const targets = selectedQueueIds.size
    ? reviewQueue.filter((i) => selectedQueueIds.has(i.queue_id))
    : reviewQueue;

  if (!targets.length) {
    $('bulk-status').classList.remove('status-error');
    $('bulk-status').textContent = 'No products in queue to import.';
    return;
  }

  const pubBtn = $('btn-bulk-publish');
  const draftBtn = $('btn-bulk-draft');
  pubBtn.disabled = true;
  draftBtn.disabled = true;

  let succeeded = 0;
  let nonUsdSkipped = 0;
  let otherSkipped = 0;

  try {
    $('bulk-status').classList.remove('status-error');
    for (let i = 0; i < targets.length; i += 1) {
      const item = targets[i];
      $('bulk-status').textContent = `${publish ? 'Publishing' : 'Saving draft'} ${i + 1}/${targets.length}: ${item.reviewed_name || item.title}…`;

      if ((item.currency || 'USD').toUpperCase() !== 'USD') {
        nonUsdSkipped += 1;
        continue;
      }

      const categoryId = Number(item.reviewed_category_id);
      const price = Number(item.price);
      if (!categoryId || !Number.isFinite(price) || price <= 0 || (publish && resolveShippingWeight(item).weight_lb == null)) {
        otherSkipped += 1;
        continue;
      }

      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_PUBLISH_PRODUCT',
        queueId: item.queue_id,
        payload: {
          source: item.source,
          external_product_id: item.external_product_id,
          category_id: categoryId,
          subcategory_id: item.reviewed_subcategory_id ? Number(item.reviewed_subcategory_id) : null,
          name: (item.reviewed_name || item.title || '').trim(),
          brand: (item.reviewed_brand || item.brand || '').trim() || null,
          description: (item.reviewed_description || item.description || '').trim(),
          seo_meta: item.seo_meta || null,
          publish,
          stock: Number(item.default_stock) || 10,
          specifications: importSpecifications(item),
          price,
          original_price: item.original_price || null,
          currency: item.currency || 'USD',
          shipping_price: item.shipping_price ?? null,
          ...resolveShippingWeight(item),
          item_weight_lb: item.item_weight_lb ?? null,
          reported_weight_lb: reportedWeight(item),
          available: item.available ?? true,
          image_url: item.image_url,
          images: item.images || [],
          product_url: item.product_url,
          variants: (item.variants || []).map((v) => ({
            ...v,
            price: v.price != null && Number(v.price) > 0 ? Number(v.price) : price,
          })),
        },
      });

      if (res?.ok) {
        selectedQueueIds.delete(item.queue_id);
        succeeded += 1;
      } else {
        otherSkipped += 1;
      }
    }

    const skipped = nonUsdSkipped + otherSkipped;
    if (nonUsdSkipped > 0 && otherSkipped === 0) {
      $('bulk-status').textContent = `Bulk ${publish ? 'publish' : 'draft'} done: ${succeeded} succeeded, ${skipped} skipped (${nonUsdSkipped} non-USD price — enable the US proxy in Account, reload, and re-scan).`;
    } else if (nonUsdSkipped > 0 && otherSkipped > 0) {
      $('bulk-status').textContent = `Bulk ${publish ? 'publish' : 'draft'} done: ${succeeded} succeeded, ${skipped} skipped (${nonUsdSkipped} non-USD price — enable the US proxy in Account, reload, and re-scan; ${otherSkipped} missing category, price, or weight, or rejected by API).`;
    } else {
      $('bulk-status').textContent = `Bulk ${publish ? 'publish' : 'draft'} done: ${succeeded} succeeded, ${skipped} skipped (missing category, price, or weight, or rejected by the API).`;
    }
    await loadState();
  } finally {
    pubBtn.disabled = false;
    draftBtn.disabled = false;
  }
}

$('btn-bulk-publish').addEventListener('click', () => runBulkImport(true));
$('btn-bulk-draft').addEventListener('click', () => runBulkImport(false));

$('btn-bulk-remove').addEventListener('click', async () => {
  if (!selectedQueueIds.size) return;
  const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
  const next = reviewQueue.filter((i) => !selectedQueueIds.has(i.queue_id));
  selectedQueueIds.clear();
  await chrome.storage.local.set({ reviewQueue: next });
  $('bulk-status').textContent = 'Removed selected items from Review Queue.';
  loadState();
});

$('btn-scan-tab').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  const res = await chrome.tabs.sendMessage(tab.id, { type: 'LIMITRA_EXTRACT_CURRENT' }).catch(() => null);
  if (res?.ok && res.product) {
    $('bulk-status').classList.remove('status-error');
    $('bulk-status').textContent = '';
    await chrome.runtime.sendMessage({ type: 'LIMITRA_ADD_TO_REVIEW', payload: res.product });
    loadState();
  } else if (res && res.ok === false) {
    if (res.code === 'NON_USD_CURRENCY') {
      $('bulk-status').classList.add('status-error');
      $('bulk-status').textContent = res.userMessage || res.error || 'Non-USD currency detected.';
      chrome.runtime
        .sendMessage({
          type: 'LIMITRA_CURRENCY_WARNING',
          currency: res.currency,
          userMessage: res.userMessage || res.error,
        })
        .catch(() => {});
      chrome.runtime
        .sendMessage({
          type: 'LIMITRA_LOG_ERROR',
          level: 'error',
          scope: 'extract:amazon',
          message: res.error || `Blocked: Amazon currency is ${res.currency} (expected USD).`,
          details: {
            url: tab.url,
            detected_currency: res.currency,
            required_currency: 'USD',
          },
        })
        .catch(() => {});
    } else {
      $('bulk-status').classList.add('status-error');
      $('bulk-status').textContent = res.userMessage || res.error || 'Could not scan this page.';
    }
  }
});

$('btn-ai-all').addEventListener('click', async () => {
  const btn = $('btn-ai-all');
  btn.disabled = true;
  try {
    const { reviewQueue = [] } = await chrome.storage.local.get(['reviewQueue']);
    const targets = selectedQueueIds.size
      ? reviewQueue.filter((i) => selectedQueueIds.has(i.queue_id))
      : reviewQueue;
    if (!targets.length) return;
    for (let i = 0; i < targets.length; i += 1) {
      btn.textContent = `Running AI (${i + 1}/${targets.length})…`;
      $('bulk-status').textContent = `Running AI + NGN quote (${i + 1}/${targets.length})…`;
      await chrome.runtime.sendMessage({ type: 'LIMITRA_RUN_REVIEW', queueId: targets[i].queue_id });
    }
    $('bulk-status').textContent = `AI + quote finished for ${targets.length} item(s).`;
    await loadState();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run AI on All';
  }
});

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-msg').textContent = 'Signing in…';
  const res = await chrome.runtime.sendMessage({
    type: 'LIMITRA_LOGIN',
    apiBaseUrl: $('api-url').value.trim(),
    email: $('login-email').value.trim(),
    password: $('login-password').value,
  });
  $('login-msg').textContent = res?.ok ? 'Signed in!' : res?.error || 'Login failed.';
  if (res?.ok) {
    procurementInitialFetchDone = false;
    await fetchCategories();
    loadState();
  }
});

$('btn-logout').addEventListener('click', async () => {
  procurementAuthorized = false;
  procurementInitialFetchDone = false;
  activeMarkDialog = null;
  selectedProcurementItemIds.clear();
  await chrome.storage.local.remove([
    'token',
    'user',
    'authCredentials',
    'authExpired',
    'procurementQueue',
    'procurementCartRun',
  ]);
  loadState();
});

// ── Supplier Procurement ("Buy Orders") — Strictly permission-gated ────────

async function refreshProcurementQueue(showLoadingText = true) {
  if (!procurementAuthorized) return;
  if (showLoadingText && $('proc-status')) {
    $('proc-status').textContent = 'Refreshing supplier buy queue…';
  }
  const res = await chrome.runtime.sendMessage({
    type: 'LIMITRA_PROCUREMENT_LIST',
    purchaseState: procurementState,
    q: procurementSearch,
  });
  if (!res?.ok) {
    if (res?.status === 403) {
      procurementAuthorized = false;
      loadState();
      return;
    }
    if ($('proc-status')) {
      $('proc-status').textContent = res?.error || 'Failed to load procurement queue.';
    }
    return;
  }
  if ($('proc-status')) $('proc-status').textContent = '';
  const { procurementCartRun = null } = await chrome.storage.local.get(['procurementCartRun']);
  renderProcurement(res.data, procurementCartRun);
}

function renderCartRunBanner(cartRun) {
  const el = $('proc-run-banner');
  if (!el) return;
  if (!cartRun || !Array.isArray(cartRun.items)) {
    el.classList.add('hidden');
    el.innerHTML = '';
    return;
  }

  const total = cartRun.items.length;
  const added = cartRun.items.filter((i) => i.status === 'added');
  const failed = cartRun.items.filter((i) => i.status === 'failed' || i.status === 'needs_attention');
  const adding = cartRun.items.find((i) => i.status === 'adding');
  const addedOrderItemIds = Array.from(
    new Set(added.flatMap((i) => (Array.isArray(i.order_item_ids) ? i.order_item_ids : [])))
  );

  let headline = '';
  if (cartRun.paused) {
    headline = `Paused on ${escapeHtml(cartRun.supplierLabel)}: ${escapeHtml(cartRun.pauseReason || 'Action required in supplier tab.')}`;
  } else if (cartRun.active) {
    headline = `Adding ${added.length + (adding ? 1 : 0)}/${total} to ${escapeHtml(cartRun.supplierLabel)} cart${adding ? `: ${escapeHtml(adding.product_name)}` : '…'}`;
  } else {
    headline = `Finished ${escapeHtml(cartRun.supplierLabel)} cart run: ${added.length}/${total} added${failed.length ? ` · ${failed.length} need check` : ''}. Complete checkout in the tab, then mark items as bought.`;
  }

  const issuesHtml = failed.length
    ? `<div class="muted" style="color:#fbbf24;margin-top:6px">${failed
        .map((f) => `• ${escapeHtml(f.product_name)}: ${escapeHtml(f.note || 'Check manually')}`)
        .join('<br/>')}</div>`
    : '';

  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="card" style="border-color:${cartRun.paused ? '#f59e0b' : cartRun.active ? '#2563eb' : '#16a34a'}">
      <div style="font-weight:700;margin-bottom:6px">${headline}</div>
      ${issuesHtml}
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
        ${cartRun.paused ? '<button id="btn-proc-run-resume" class="btn btn-primary btn-xs">Resume Cart Run</button>' : ''}
        ${!cartRun.active && addedOrderItemIds.length ? `<button id="btn-proc-run-mark-added" class="btn btn-success btn-xs">Mark Added as Bought (${addedOrderItemIds.length})</button>` : ''}
        <button id="btn-proc-run-dismiss" class="btn btn-secondary btn-xs">${cartRun.active ? 'Cancel Run' : 'Dismiss'}</button>
      </div>
    </div>
  `;

  $('btn-proc-run-resume')?.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'LIMITRA_PROCUREMENT_RESUME_CART_RUN' });
    loadState();
  });

  $('btn-proc-run-dismiss')?.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'LIMITRA_PROCUREMENT_CANCEL_CART_RUN' });
    loadState();
  });

  $('btn-proc-run-mark-added')?.addEventListener('click', () => {
    openMarkBoughtDialog({
      groupKey: cartRun.groupKey,
      supplier: cartRun.supplier,
      supplierLabel: cartRun.supplierLabel,
      orderItemIds: addedOrderItemIds,
    });
  });
}

function openMarkBoughtDialog(dialog) {
  activeMarkDialog = dialog;
  const box = $('proc-mark-box');
  if (!box) return;
  if (!dialog || !dialog.orderItemIds?.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  box.classList.remove('hidden');
  box.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center">
      <strong>Mark ${dialog.orderItemIds.length} ${escapeHtml(dialog.supplierLabel)} item(s) as Bought</strong>
      <button id="btn-mark-cancel" class="btn btn-secondary btn-xs">Cancel</button>
    </div>
    <label>Supplier Order Confirmation # (optional)
      <input id="mark-ext-order-id" type="text" placeholder="e.g. 112-8941234-5521009" />
    </label>
    <label>Notes (optional)
      <input id="mark-notes" type="text" placeholder="e.g. Purchased via US corporate card" />
    </label>
    <label style="flex-direction:row;align-items:center;gap:8px">
      <input id="mark-advance-processing" type="checkbox" checked style="width:auto" />
      Auto-advance fully bought orders to Processing
    </label>
    <button id="btn-mark-confirm" class="btn btn-success">Confirm Bought (${dialog.orderItemIds.length})</button>
  `;

  $('btn-mark-cancel').addEventListener('click', () => {
    activeMarkDialog = null;
    box.classList.add('hidden');
    box.innerHTML = '';
  });

  $('btn-mark-confirm').addEventListener('click', async () => {
    const btn = $('btn-mark-confirm');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_PROCUREMENT_MARK_BOUGHT',
        orderItemIds: dialog.orderItemIds,
        supplier: dialog.supplier,
        externalSupplierOrderId: $('mark-ext-order-id').value.trim() || null,
        notes: $('mark-notes').value.trim() || null,
        advanceOrderToProcessing: $('mark-advance-processing').checked,
      });
      if (res?.ok) {
        dialog.orderItemIds.forEach((id) => selectedProcurementItemIds.delete(Number(id)));
        activeMarkDialog = null;
        box.classList.add('hidden');
        box.innerHTML = '';
        const advancedCount = Array.isArray(res.result?.advanced_order_ids) ? res.result.advanced_order_ids.length : 0;
        $('proc-status').textContent = `Marked ${res.result?.purchased_count ?? dialog.orderItemIds.length} item(s) as bought${advancedCount ? ` · ${advancedCount} order(s) moved to Processing` : ''}.`;
        await refreshProcurementQueue(false);
      } else {
        $('proc-status').textContent = res?.error || 'Could not mark items as bought.';
        btn.disabled = false;
        btn.textContent = `Confirm Bought (${dialog.orderItemIds.length})`;
      }
    } catch (err) {
      $('proc-status').textContent = err?.message || 'Error saving bought status.';
      btn.disabled = false;
      btn.textContent = `Confirm Bought (${dialog.orderItemIds.length})`;
    }
  });
}

function renderProcurement(data, cartRun) {
  if (!procurementAuthorized) return;

  const summary = data?.summary || {};
  const toBuyLines = Number(summary.total_to_buy_lines || 0);
  const boughtLines = Number(summary.total_bought_lines || 0);

  if ($('procurement-badge')) $('procurement-badge').textContent = String(toBuyLines);
  if ($('proc-to-buy-count')) $('proc-to-buy-count').textContent = String(toBuyLines);
  if ($('proc-bought-count')) $('proc-bought-count').textContent = String(boughtLines);

  $('btn-proc-to-buy')?.classList.toggle('btn-primary', procurementState === 'to_buy');
  $('btn-proc-to-buy')?.classList.toggle('btn-secondary', procurementState !== 'to_buy');
  $('btn-proc-bought')?.classList.toggle('btn-primary', procurementState === 'bought');
  $('btn-proc-bought')?.classList.toggle('btn-secondary', procurementState !== 'bought');

  renderCartRunBanner(cartRun);

  const container = $('proc-suppliers');
  if (!container) return;

  const groups = Array.isArray(data?.suppliers) ? data.suppliers : [];
  if (!groups.length) {
    container.innerHTML = `<div class="card"><p class="muted">${
      procurementState === 'to_buy'
        ? 'All paid Limitra orders have been bought! Nothing waiting in the supplier buy queue.'
        : 'No purchased supplier items recorded yet.'
    }</p></div>`;
    return;
  }

  // Index live cart run status per order_item_id for instant row badges
  const cartStatusByItemId = new Map();
  if (cartRun && Array.isArray(cartRun.items)) {
    for (const batch of cartRun.items) {
      for (const oid of batch.order_item_ids || []) {
        cartStatusByItemId.set(Number(oid), { status: batch.status, note: batch.note });
      }
    }
  }

  container.innerHTML = groups
    .map((g) => {
      const groupItems = Array.isArray(g.items) ? g.items : [];
      const isUnmapped = g.supplier === 'unmapped';
      const isCollapsed = collapsedSupplierGroups.has(g.group_key);
      const selectedInGroup = groupItems.filter((it) => selectedProcurementItemIds.has(Number(it.order_item_id)));
      const targetCount = selectedInGroup.length || groupItems.length;
      const estStr = Number(g.estimated_total || 0) > 0
        ? ` · ~${escapeHtml(g.currency || 'USD')} ${Number(g.estimated_total).toFixed(2)}`
        : '';

      const itemsHtml = isCollapsed
        ? ''
        : groupItems
            .map((it) => {
              const opts = Object.entries(it.selected_options || {})
                .map(([k, v]) => `<span class="opt-chip">${escapeHtml(k)}: ${escapeHtml(v)}</span>`)
                .join(' ');
              const isChecked = selectedProcurementItemIds.has(Number(it.order_item_id)) ? 'checked' : '';
              const cartState = cartStatusByItemId.get(Number(it.order_item_id));
              let stateBadge = '';
              if (it.purchased) {
                const ref = it.supplier_order?.external_supplier_order_id
                  ? ` · #${escapeHtml(it.supplier_order.external_supplier_order_id)}`
                  : '';
                stateBadge = `<span class="badge badge-ready">Bought ✓${ref}</span>`;
              } else if (cartState?.status === 'added') {
                stateBadge = '<span class="badge badge-ready">In Cart ✓</span>';
              } else if (cartState?.status === 'adding') {
                stateBadge = '<span class="badge badge-reviewing">Adding…</span>';
              } else if (cartState?.status === 'failed' || cartState?.status === 'needs_attention') {
                stateBadge = `<span class="badge badge-warn">${escapeHtml(cartState.note || 'Check manually')}</span>`;
              } else if (it.resolution_status === 'fallback_product_only') {
                stateBadge = '<span class="badge badge-warn">Verify option on page</span>';
              }

              const priceTxt =
                it.supplier_unit_price != null
                  ? `${escapeHtml(it.supplier_currency || 'USD')} ${Number(it.supplier_unit_price).toFixed(2)}`
                  : `₦${Number(it.unit_price_ngn || 0).toLocaleString()}`;

              return `
                <div class="proc-item-row">
                  ${!it.purchased ? `<input type="checkbox" class="proc-item-chk" data-item-id="${it.order_item_id}" data-group-key="${escapeHtml(g.group_key)}" ${isChecked} style="width:auto;margin-top:3px" />` : ''}
                  <img src="${escapeHtml(it.image_url || '')}" alt="" />
                  <div style="flex:1;min-width:0">
                    <div style="font-weight:700;line-height:1.25">${escapeHtml(it.product_name)}</div>
                    <div style="display:flex;gap:4px;flex-wrap:wrap;margin:4px 0">
                      <span class="badge badge-info">Qty ×${Number(it.quantity || 1)}</span>
                      <span class="badge">${escapeHtml(it.order_number)}</span>
                      <span class="muted">${priceTxt}</span>
                      ${stateBadge}
                    </div>
                    ${opts ? `<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:4px">${opts}</div>` : ''}
                    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
                      <span class="muted">${escapeHtml(it.customer_name || '')}</span>
                      ${it.supplier_url ? `<a href="${escapeHtml(it.supplier_url)}" target="_blank" rel="noopener" style="color:#60a5fa;font-size:11px;text-decoration:none">Open ↗</a>` : ''}
                      ${!it.purchased && !isUnmapped && it.supplier_url ? `<button class="btn btn-secondary btn-xs btn-proc-add-one" data-group-key="${escapeHtml(g.group_key)}" data-supplier="${escapeHtml(g.supplier)}" data-item-id="${it.order_item_id}">+ Cart</button>` : ''}
                      ${!it.purchased ? `<button class="btn btn-success btn-xs btn-proc-mark-one" data-group-key="${escapeHtml(g.group_key)}" data-supplier="${escapeHtml(g.supplier)}" data-label="${escapeHtml(g.supplier_label)}" data-item-id="${it.order_item_id}">Mark Bought</button>` : ''}
                      ${it.purchased ? `<button class="btn btn-danger btn-xs btn-proc-undo-one" data-item-id="${it.order_item_id}">Undo</button>` : ''}
                    </div>
                  </div>
                </div>
              `;
            })
            .join('');

      return `
        <div class="card stack" data-proc-group="${escapeHtml(g.group_key)}">
          <div class="proc-supplier-head">
            <div style="cursor:pointer" class="proc-group-toggle" data-toggle-group="${escapeHtml(g.group_key)}">
              <strong>${escapeHtml(g.supplier_label)}</strong>
              ${g.host && g.host !== 'manual' ? `<span class="muted"> · ${escapeHtml(g.host)}</span>` : ''}
              <div style="display:flex;gap:6px;margin-top:4px;flex-wrap:wrap;align-items:center">
                <span class="badge badge-info">${g.lines_count} item${g.lines_count === 1 ? '' : 's'} · ${g.units_count} unit${g.units_count === 1 ? '' : 's'}</span>
                <span class="muted">${estStr}</span>
              </div>
            </div>
            ${procurementState === 'to_buy' ? `
              <div style="display:flex;gap:6px;flex-wrap:wrap">
                ${!isUnmapped ? `<button class="btn btn-primary btn-xs btn-proc-add-all" data-group-key="${escapeHtml(g.group_key)}" data-supplier="${escapeHtml(g.supplier)}" ${cartRun?.active ? 'disabled' : ''}>Add ${selectedInGroup.length ? `Selected (${targetCount})` : `All (${targetCount})`} to Cart</button>` : ''}
                <button class="btn btn-success btn-xs btn-proc-mark-group" data-group-key="${escapeHtml(g.group_key)}" data-supplier="${escapeHtml(g.supplier)}" data-label="${escapeHtml(g.supplier_label)}">Mark Bought (${targetCount})</button>
              </div>
            ` : ''}
          </div>
          <div>${itemsHtml}</div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll('.proc-group-toggle').forEach((el) => {
    el.addEventListener('click', () => {
      const k = el.getAttribute('data-toggle-group');
      if (collapsedSupplierGroups.has(k)) collapsedSupplierGroups.delete(k);
      else collapsedSupplierGroups.add(k);
      renderProcurement(data, cartRun);
    });
  });

  container.querySelectorAll('.proc-item-chk').forEach((chk) => {
    chk.addEventListener('change', () => {
      const id = Number(chk.getAttribute('data-item-id'));
      if (chk.checked) selectedProcurementItemIds.add(id);
      else selectedProcurementItemIds.delete(id);
      renderProcurement(data, cartRun);
    });
  });

  container.querySelectorAll('.btn-proc-add-all').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const groupKey = btn.getAttribute('data-group-key');
      const supplier = btn.getAttribute('data-supplier');
      const grp = groups.find((x) => x.group_key === groupKey);
      const grpSelected = (grp?.items || [])
        .map((it) => Number(it.order_item_id))
        .filter((id) => selectedProcurementItemIds.has(id));
      btn.disabled = true;
      $('proc-status').textContent = `Starting ${grp?.supplier_label || supplier} bulk Add to Cart…`;
      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_PROCUREMENT_ADD_TO_CART',
        groupKey,
        supplier,
        orderItemIds: grpSelected.length ? grpSelected : null,
      });
      if (!res?.ok) {
        $('proc-status').textContent = res?.error || 'Could not start bulk Add to Cart.';
        btn.disabled = false;
      } else {
        $('proc-status').textContent = '';
        loadState();
      }
    });
  });

  container.querySelectorAll('.btn-proc-add-one').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const groupKey = btn.getAttribute('data-group-key');
      const supplier = btn.getAttribute('data-supplier');
      const itemId = Number(btn.getAttribute('data-item-id'));
      btn.disabled = true;
      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_PROCUREMENT_ADD_TO_CART',
        groupKey,
        supplier,
        orderItemIds: [itemId],
      });
      if (!res?.ok) {
        $('proc-status').textContent = res?.error || 'Could not add item to cart.';
        btn.disabled = false;
      } else {
        loadState();
      }
    });
  });

  container.querySelectorAll('.btn-proc-mark-group').forEach((btn) => {
    btn.addEventListener('click', () => {
      const groupKey = btn.getAttribute('data-group-key');
      const supplier = btn.getAttribute('data-supplier');
      const supplierLabel = btn.getAttribute('data-label');
      const grp = groups.find((x) => x.group_key === groupKey);
      const allIds = (grp?.items || []).map((it) => Number(it.order_item_id));
      const chosenIds = allIds.filter((id) => selectedProcurementItemIds.has(id));
      openMarkBoughtDialog({
        groupKey,
        supplier,
        supplierLabel,
        orderItemIds: chosenIds.length ? chosenIds : allIds,
      });
    });
  });

  container.querySelectorAll('.btn-proc-mark-one').forEach((btn) => {
    btn.addEventListener('click', () => {
      openMarkBoughtDialog({
        groupKey: btn.getAttribute('data-group-key'),
        supplier: btn.getAttribute('data-supplier'),
        supplierLabel: btn.getAttribute('data-label'),
        orderItemIds: [Number(btn.getAttribute('data-item-id'))],
      });
    });
  });

  container.querySelectorAll('.btn-proc-undo-one').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const itemId = Number(btn.getAttribute('data-item-id'));
      btn.disabled = true;
      btn.textContent = 'Reverting…';
      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_PROCUREMENT_UNMARK_BOUGHT',
        orderItemIds: [itemId],
        purchaseState: procurementState,
      });
      if (res?.ok) {
        $('proc-status').textContent = 'Reverted item back to To Buy queue.';
        await refreshProcurementQueue(false);
      } else {
        $('proc-status').textContent = res?.error || 'Could not revert item.';
        btn.disabled = false;
        btn.textContent = 'Undo';
      }
    });
  });
}

$('btn-proc-to-buy')?.addEventListener('click', () => {
  procurementState = 'to_buy';
  refreshProcurementQueue(true);
});

$('btn-proc-bought')?.addEventListener('click', () => {
  procurementState = 'bought';
  refreshProcurementQueue(true);
});

$('btn-proc-refresh')?.addEventListener('click', () => {
  refreshProcurementQueue(true);
});

let procSearchTimer = null;
$('proc-search')?.addEventListener('input', (e) => {
  procurementSearch = e.target.value.trim();
  if (procSearchTimer) clearTimeout(procSearchTimer);
  procSearchTimer = setTimeout(() => refreshProcurementQueue(false), 300);
});

$('proxy-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const proxyConfig = {
    enabled: $('proxy-enabled').checked,
    scheme: $('proxy-scheme').value,
    host: $('proxy-host').value.trim(),
    port: Number($('proxy-port').value) || 0,
    username: $('proxy-user').value.trim(),
    password: $('proxy-pass').value,
  };
  $('proxy-status').textContent = 'Applying proxy settings…';
  const res = await chrome.runtime.sendMessage({
    type: 'LIMITRA_SET_PROXY',
    proxyConfig,
  });
  if (res?.ok) {
    loadState();
  } else {
    $('proxy-status').textContent = res?.error || 'Failed to apply proxy settings.';
  }
});

async function fetchCategories(forceRefresh = false) {
  const res = await chrome.runtime.sendMessage({
    type: 'LIMITRA_GET_CATEGORIES',
    forceRefresh,
  });
  if (res?.ok) categories = res.categories || [];
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'LIMITRA_CURRENCY_WARNING') {
    if (msg.currency) {
      if (msg.userMessage && $('bulk-status')) {
        $('bulk-status').textContent = msg.userMessage;
        $('bulk-status').classList.add('status-error');
      }
    } else {
      if ($('bulk-status')?.classList.contains('status-error')) {
        $('bulk-status').textContent = '';
        $('bulk-status').classList.remove('status-error');
      }
    }
  }
});

chrome.storage.onChanged.addListener((changes) => {
  if (changes && Object.keys(changes).length === 1 && changes.variantFetchProgress) return;
  if (changes?.currencyWarning) {
    const nextWarn = changes.currencyWarning.newValue;
    if (nextWarn?.currency) {
      if (nextWarn.userMessage && $('bulk-status')) {
        $('bulk-status').textContent = nextWarn.userMessage;
        $('bulk-status').classList.add('status-error');
      }
    } else if (changes.currencyWarning.oldValue) {
      if ($('bulk-status')?.classList.contains('status-error')) {
        $('bulk-status').textContent = '';
        $('bulk-status').classList.remove('status-error');
      }
    }
  }
  loadState();
});

chrome.runtime.sendMessage({ type: 'LIMITRA_RECONCILE_REVIEWS' }).catch(() => {});
chrome.runtime.sendMessage({ type: 'LIMITRA_REFRESH_ME' }).catch(() => {});
fetchCategories().then(loadState);

