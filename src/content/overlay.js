(() => {
  const adapters = window.LimitraAdapters;
  if (!adapters) return;

  const adapter = adapters.getAdapterForHost(window.location.hostname);
  if (!adapter) return;

  let queuedKeys = new Set();

  function keyOf(source, externalId) {
    return `${source}:${externalId}`;
  }

  function refreshQueuedState() {
    chrome.storage.local.get(['reviewQueue'], (res) => {
      const list = Array.isArray(res?.reviewQueue) ? res.reviewQueue : [];
      queuedKeys = new Set(list.map((item) => keyOf(item.source, item.external_product_id)));
      updateAllButtons();
    });
  }

  function createCartButton(labelText = 'Add to Limitra Review') {
    const host = document.createElement('div');
    host.className = 'limitra-cart-host';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      .btn {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        border: none;
        border-radius: 999px;
        padding: 7px 12px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        background: #111827;
        color: #ffffff;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.24);
        transition: transform 0.14s ease, background 0.14s ease;
        z-index: 2147483000;
      }
      .btn:hover { transform: translateY(-1px); background: #2563eb; }
      .btn.loading { opacity: 0.78; cursor: wait; }
      .btn.queued { background: #16a34a; }
      svg { width: 15px; height: 15px; flex-shrink: 0; }
    `;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.title = labelText;
    btn.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="9" cy="21" r="1"></circle>
        <circle cx="20" cy="21" r="1"></circle>
        <path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"></path>
      </svg>
      <span class="txt"></span>
    `;

    shadow.appendChild(style);
    shadow.appendChild(btn);
    return { host, btn };
  }

  function setButtonVisual(btn, state, compact = false) {
    const txt = btn.querySelector('.txt');
    btn.classList.remove('loading', 'queued');
    if (state === 'loading') {
      btn.classList.add('loading');
      txt.textContent = compact ? '…' : 'Extracting…';
    } else if (state === 'queued') {
      btn.classList.add('queued');
      txt.textContent = compact ? 'Queued ✓' : 'In Review ✓';
    } else {
      txt.textContent = compact ? 'Add' : 'Add to Limitra';
    }
  }

  function updateAllButtons() {
    document.querySelectorAll('[data-limitra-key]').forEach((el) => {
      const k = el.getAttribute('data-limitra-key');
      const compact = el.getAttribute('data-limitra-compact') === '1';
      if (el._limitraBtn) {
        setButtonVisual(el._limitraBtn, queuedKeys.has(k) ? 'queued' : 'idle', compact);
      }
    });
  }

  async function fetchAndExtract(productUrl) {
    const res = await fetch(productUrl, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const extracted = adapter.extractProduct(doc, productUrl);
    if (!extracted) throw new Error('Could not extract product details from page.');
    return extracted;
  }

  async function handleQueueClick(btn, compact, extractorFn) {
    setButtonVisual(btn, 'loading', compact);
    try {
      const product = await extractorFn();
      if (!product) throw new Error('Product extraction returned empty.');
      const res = await chrome.runtime.sendMessage({
        type: 'LIMITRA_ADD_TO_REVIEW',
        payload: product,
      });
      if (res && res.ok === false) {
        throw new Error(res.error || 'Failed to save to review queue.');
      }
      const k = keyOf(product.source, product.external_product_id);
      queuedKeys.add(k);
      setButtonVisual(btn, 'queued', compact);
      chrome.runtime
        .sendMessage({ type: 'LIMITRA_CURRENCY_WARNING', currency: null })
        .catch(() => {});
    } catch (err) {
      const errMsg = err?.message || 'Extract error';
      console.warn('[Limitra Extension] Extract error:', errMsg);
      const isNonUsd = err?.code === 'NON_USD_CURRENCY';
      chrome.runtime
        .sendMessage({
          type: 'LIMITRA_LOG_ERROR',
          level: 'error',
          scope: `extract:${adapter.name}`,
          message: errMsg,
          details: isNonUsd
            ? {
                url: window.location.href,
                detected_currency: err.currency,
                required_currency: 'USD',
              }
            : { url: window.location.href },
        })
        .catch(() => {});
      if (isNonUsd) {
        chrome.runtime
          .sendMessage({
            type: 'LIMITRA_CURRENCY_WARNING',
            currency: err.currency,
            userMessage: err.userMessage,
          })
          .catch(() => {});
      }
      setButtonVisual(btn, 'idle', compact);
      btn.querySelector('.txt').textContent = 'Retry';
      btn.title = isNonUsd ? err.userMessage || errMsg : errMsg;
    }
  }

  function injectProductDetailButton() {
    if (!adapter.isProductPage(window.location.href)) return;
    if (document.querySelector('.limitra-detail-fab')) return;

    const preview = adapter.extractProduct(document, window.location.href, { requireUsd: false });
    const k = preview ? keyOf(preview.source, preview.external_product_id) : '';
    const { host, btn } = createCartButton('Add this product & variations to Limitra Review');
    host.classList.add('limitra-detail-fab');
    host.setAttribute('data-limitra-key', k);
    host.setAttribute('data-limitra-compact', '0');
    host._limitraBtn = btn;
    Object.assign(host.style, {
      position: 'fixed',
      bottom: '22px',
      right: '22px',
      zIndex: '2147483000',
    });

    setButtonVisual(btn, queuedKeys.has(k) ? 'queued' : 'idle', false);
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      handleQueueClick(btn, false, async () =>
        adapter.extractProduct(document, window.location.href)
      );
    });

    document.body.appendChild(host);
  }

  function injectCardButtons() {
    const cards = adapter.findProductCards(document);
    for (const card of cards) {
      if (!card.element || card.element.querySelector('.limitra-card-fab')) continue;
      const computed = window.getComputedStyle(card.element);
      if (computed.position === 'static') {
        card.element.style.position = 'relative';
      }

      const k = keyOf(card.source, card.externalId);
      const { host, btn } = createCartButton('Add product to Limitra Review');
      host.classList.add('limitra-card-fab');
      host.setAttribute('data-limitra-key', k);
      host.setAttribute('data-limitra-compact', '1');
      host._limitraBtn = btn;
      Object.assign(host.style, {
        position: 'absolute',
        top: '8px',
        right: '8px',
        zIndex: '9999',
      });

      setButtonVisual(btn, queuedKeys.has(k) ? 'queued' : 'idle', true);
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleQueueClick(btn, true, () => fetchAndExtract(card.productUrl));
      });

      card.element.appendChild(host);
    }
  }

  function scanAndInject() {
    injectProductDetailButton();
    injectCardButtons();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'LIMITRA_EXTRACT_CURRENT') {
      try {
        const product = adapter.extractProduct(document, window.location.href);
        sendResponse({ ok: Boolean(product), product });
      } catch (err) {
        sendResponse({
          ok: false,
          code: err?.code || null,
          currency: err?.currency || null,
          error: err?.message || 'Extraction failed',
          userMessage: err?.userMessage || err?.message || 'Extraction failed',
        });
      }
      return true;
    }

    if (msg?.type === 'LIMITRA_BULK_EXTRACT_CARDS') {
      (async () => {
        if (typeof adapter.detectPageCurrency === 'function') {
          const pageCurrency = adapter.detectPageCurrency(document, window.location.hostname);
          if (pageCurrency && pageCurrency !== 'USD') {
            const err =
              typeof adapter.createNonUsdError === 'function'
                ? adapter.createNonUsdError(pageCurrency, 'bulk')
                : Object.assign(
                    new Error(
                      `Blocked bulk scan: ${adapter.label || adapter.name} currency is ${pageCurrency} (expected USD). Verify US proxy is active and reload.`
                    ),
                    {
                      code: 'NON_USD_CURRENCY',
                      currency: pageCurrency,
                      userMessage: `Blocked: Page is showing ${pageCurrency} instead of USD. Enable the US proxy in Account, reload the page, and re-run "Add All on Page".`,
                    }
                  );
            chrome.runtime
              .sendMessage({
                type: 'LIMITRA_LOG_ERROR',
                level: 'error',
                scope: `bulk-extract:${adapter.name}`,
                message: err.message,
                details: {
                  url: window.location.href,
                  detected_currency: pageCurrency,
                  required_currency: 'USD',
                },
              })
              .catch(() => {});
            chrome.runtime
              .sendMessage({
                type: 'LIMITRA_CURRENCY_WARNING',
                currency: pageCurrency,
                userMessage: err.userMessage,
              })
              .catch(() => {});
            sendResponse({
              ok: false,
              code: 'NON_USD_CURRENCY',
              currency: pageCurrency,
              error: err.userMessage,
            });
            return;
          }
        }

        const cards = adapter.findProductCards(document);
        const limit = Math.min(cards.length, Number(msg.limit || 24));
        let added = 0;
        let failed = 0;

        for (let i = 0; i < limit; i += 1) {
          const card = cards[i];
          const k = keyOf(card.source, card.externalId);
          chrome.runtime
            .sendMessage({
              type: 'LIMITRA_VARIANT_PROGRESS',
              queueId: '__bulk_extract__',
              current: i + 1,
              total: limit,
            })
            .catch(() => {});

          if (queuedKeys.has(k)) continue;

          try {
            const product = await fetchAndExtract(card.productUrl);
            const res = await chrome.runtime.sendMessage({
              type: 'LIMITRA_ADD_TO_REVIEW',
              payload: product,
              autoProcess: false,
            });
            if (res?.ok !== false) {
              queuedKeys.add(k);
              added += 1;
            } else {
              failed += 1;
            }
          } catch (err) {
            if (err?.code === 'NON_USD_CURRENCY') {
              chrome.runtime
                .sendMessage({
                  type: 'LIMITRA_LOG_ERROR',
                  level: 'error',
                  scope: `bulk-extract:${adapter.name}`,
                  message: err.message,
                  details: {
                    url: card.productUrl,
                    detected_currency: err.currency,
                    required_currency: 'USD',
                  },
                })
                .catch(() => {});
              chrome.runtime
                .sendMessage({
                  type: 'LIMITRA_CURRENCY_WARNING',
                  currency: err.currency,
                  userMessage: err.userMessage || err.message,
                })
                .catch(() => {});
              sendResponse({
                ok: false,
                code: 'NON_USD_CURRENCY',
                currency: err.currency,
                error: err.userMessage || err.message,
              });
              return;
            }
            failed += 1;
            chrome.runtime
              .sendMessage({
                type: 'LIMITRA_LOG_ERROR',
                level: 'error',
                scope: `bulk-extract:${adapter.name}`,
                message: err?.message || 'Failed to extract card',
                details: { url: card.productUrl },
              })
              .catch(() => {});
          }
        }
        updateAllButtons();
        chrome.runtime
          .sendMessage({ type: 'LIMITRA_CURRENCY_WARNING', currency: null })
          .catch(() => {});
        sendResponse({ ok: true, total: limit, added, failed });
      })();
      return true;
    }

    if (msg?.type === 'LIMITRA_FETCH_VARIANT_PRICES') {
      (async () => {
        const variants = Array.isArray(msg.variants) ? msg.variants : [];
        const updated = [...variants];
        let fetchedCount = 0;
        let blockedCount = 0;
        let redirectedCount = 0;
        let ajaxHits = 0;
        let dpFallbacks = 0;
        let noOfferCount = 0;
        let httpErrorCount = 0;
        let sampleError = null;
        let totalBytes = 0;
        let firstBlockAt = null;
        let requestsDone = 0;
        const startedAt = performance.now();
        const maxFetch =
          msg.maxFetch != null && Number.isFinite(Number(msg.maxFetch)) && Number(msg.maxFetch) > 0
            ? Number(msg.maxFetch)
            : updated.length;
        const isAuto = Boolean(msg.auto);
        const isAmazon = adapter.name === 'amazon';
        const isEbay = adapter.name === 'ebay';
        const isWalmart = adapter.name === 'walmart';
        const externalItemId =
          msg.externalProductId ||
          (isEbay && typeof adapter.extractItemId === 'function'
            ? adapter.extractItemId(window.location.href)
            : null);

        if (!isAmazon && !isEbay && !isWalmart) {
          sendResponse({ ok: false, error: `Unsupported adapter: ${adapter.name}` });
          return;
        }
        if (isEbay && !externalItemId) {
          sendResponse({ ok: false, error: 'Missing eBay item ID for variation fetch.' });
          return;
        }

        const pendingIndices = [];
        for (let i = 0; i < updated.length; i += 1) {
          const v = updated[i];
          if (v.price != null && Number(v.price) > 0 && !v.needs_price_fetch) continue;
          if (!v.id) continue;
          if (isEbay && !/^\d{6,18}$/.test(String(v.id))) continue;
          if (isWalmart && !/^\d{5,15}$/.test(String(v.id))) continue;
          pendingIndices.push(i);
        }

        let targetIndices = pendingIndices;
        if (isAuto && pendingIndices.length > maxFetch) {
          // Prioritize one representative variant per unique non-color tier (e.g. Size / Storage / RAM / Bundle)
          const prioritized = [];
          const overflow = [];
          const seenTiers = new Set();
          for (const idx of pendingIndices) {
            const opts = updated[idx]?.selected_options || {};
            const tierKey = Object.entries(opts)
              .filter(([k]) => !/^(colou?r|finish)$/i.test(String(k).trim()))
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, val]) => `${k}:${val}`)
              .join('|');
            if (tierKey && !seenTiers.has(tierKey)) {
              seenTiers.add(tierKey);
              prioritized.push(idx);
            } else {
              overflow.push(idx);
            }
          }
          targetIndices = [...prioritized, ...overflow].slice(0, maxFetch);
        } else if (pendingIndices.length > maxFetch) {
          targetIndices = pendingIndices.slice(0, maxFetch);
        }

        const recordBlock = (reason) => {
          blockedCount += 1;
          if (firstBlockAt == null) firstBlockAt = requestsDone;
          if (!sampleError && reason) sampleError = reason;
        };

        // Resolve working Amazon AOD endpoint path once on the first ASIN (no /dp/ fallback)
        const amazonAodTemplates = [
          (asin) => `${window.location.origin}/gp/product/ajax/aodAjaxMain?asin=${encodeURIComponent(asin)}&pc=dp`,
          (asin) => `${window.location.origin}/gp/aod/ajax?asin=${encodeURIComponent(asin)}&pc=dp`,
        ];
        let activeAodTemplateIdx = 0;

        const fetchSingleVariant = async (idx) => {
          const v = updated[idx];
          let extracted = null;

          // Amazon (TEST BRANCH): ONLY call lightweight AOD AJAX endpoint — NO full /dp/ fallback
          if (isAmazon) {
            let aodRes = null;
            let usedUrl = '';
            for (let attempt = activeAodTemplateIdx; attempt < amazonAodTemplates.length; attempt += 1) {
              usedUrl = amazonAodTemplates[attempt](v.id);
              requestsDone += 1;
              aodRes = await fetch(usedUrl, {
                credentials: 'include',
                headers: {
                  Accept: 'text/html, */*; q=0.01',
                  'X-Requested-With': 'XMLHttpRequest',
                },
              });
              if (aodRes.status === 404 && attempt + 1 < amazonAodTemplates.length) {
                activeAodTemplateIdx = attempt + 1;
                continue;
              }
              break;
            }
            if (!aodRes) return;
            if (aodRes.status === 429 || aodRes.status === 503) {
              recordBlock(`HTTP ${aodRes.status} on ${v.id}`);
              return;
            }
            if (!aodRes.ok) {
              httpErrorCount += 1;
              if (!sampleError) sampleError = `HTTP ${aodRes.status} on ${usedUrl}`;
              return;
            }
            const aodText = await aodRes.text();
            totalBytes += aodText.length;
            extracted =
              typeof adapter.extractPriceFromAodPayload === 'function'
                ? adapter.extractPriceFromAodPayload(aodText)
                : { price: null, noOffer: true, snippet: 'Missing extractPriceFromAodPayload' };

            if (extracted?.blocked) {
              recordBlock(`CAPTCHA on ${v.id}`);
              return;
            }
            if (extracted?.price != null && Number(extracted.price) > 0) {
              ajaxHits += 1;
            } else {
              noOfferCount += 1;
              if (extracted?.noOffer) {
                updated[idx] = {
                  ...v,
                  available: false,
                  stock: 0,
                  needs_price_fetch: false,
                };
              }
              if (!sampleError) {
                sampleError = `No price in AOD for ${v.id} (${aodText.length}B): ${extracted?.snippet || 'no matching selector'}`;
              }
              return;
            }
          } else {
            // eBay / Walmart unchanged
            const url = isWalmart
              ? `${window.location.origin}/ip/${encodeURIComponent(v.id)}`
              : `${window.location.origin}/itm/${encodeURIComponent(externalItemId)}?var=${encodeURIComponent(v.id)}`;

            requestsDone += 1;
            const res = await fetch(url, { credentials: 'include' });
            if (res.status === 429 || res.status === 503) {
              recordBlock(`HTTP ${res.status} on ${v.id}`);
              return;
            }
            if (!res.ok) {
              httpErrorCount += 1;
              if (!sampleError) sampleError = `HTTP ${res.status} on ${v.id}`;
              return;
            }
            const html = await res.text();
            totalBytes += html.length;
            const parser = new DOMParser();
            const doc = parser.parseFromString(html, 'text/html');
            extracted =
              typeof adapter.extractPriceOnly === 'function'
                ? adapter.extractPriceOnly(doc, url, v.currency || msg.currency || null)
                : adapter.extractProduct(doc, url);
          }

          if (extracted?.blocked) {
            recordBlock(`Blocked on ${v.id}`);
            return;
          }
          if (extracted?.redirected) {
            redirectedCount += 1;
            return;
          }
          if (extracted?.price != null && Number(extracted.price) > 0) {
            fetchedCount += 1;
            updated[idx] = {
              ...v,
              price: Number(extracted.price),
              original_price: extracted.original_price ?? v.original_price,
              available: extracted.available ?? v.available,
              images: extracted.images?.length ? extracted.images.slice(0, 5) : v.images,
              needs_price_fetch: false,
            };
          }
        };

        const WORKER_COUNT = Math.min(6, Math.max(1, targetIndices.length));
        let nextCursor = 0;
        let completed = 0;

        const shouldStop = () =>
          blockedCount >= 2 || (fetchedCount === 0 && httpErrorCount >= 6);

        const reportProgress = (forceSave = false) => {
          chrome.runtime
            .sendMessage({
              type: 'LIMITRA_VARIANT_PROGRESS',
              queueId: msg.queueId,
              current: completed,
              total: targetIndices.length,
            })
            .catch(() => {});

          if (forceSave || completed % 6 === 0 || completed === targetIndices.length) {
            chrome.runtime
              .sendMessage({
                type: 'LIMITRA_VARIANT_PARTIAL_UPDATE',
                queueId: msg.queueId,
                variants: updated,
              })
              .catch(() => {});
          }
        };

        const runWorker = async () => {
          while (!shouldStop()) {
            const pos = nextCursor;
            if (pos >= targetIndices.length) break;
            nextCursor += 1;
            try {
              await fetchSingleVariant(targetIndices[pos]);
            } catch {
              // continue to next variant
            }
            completed += 1;
            reportProgress(false);
          }
        };

        await Promise.all(Array.from({ length: WORKER_COUNT }, () => runWorker()));
        reportProgress(true);

        const elapsedSec = Math.max(0.01, (performance.now() - startedAt) / 1000);
        const remainingCount = updated.filter((v) => v?.needs_price_fetch).length;
        sendResponse({
          ok: true,
          variants: updated,
          fetchedCount,
          remainingCount,
          blockedCount,
          redirectedCount,
          noOfferCount,
          httpErrorCount,
          sampleError,
          attemptedCount: completed,
          totalPending: targetIndices.length,
          ajaxHits,
          dpFallbacks,
          totalKB: Math.round(totalBytes / 1024),
          avgKB: requestsDone > 0 ? Number((totalBytes / 1024 / requestsDone).toFixed(1)) : 0,
          elapsedSec: Number(elapsedSec.toFixed(1)),
          reqPerSec: Number((requestsDone / elapsedSec).toFixed(2)),
          firstBlockAt,
        });
      })();
      return true;
    }

    if (msg?.type === 'LIMITRA_CONFIRM_AMAZON_BATCH_CART') {
      (async () => {
        try {
          const actions = window.LimitraCartActions;
          if (!actions) throw new Error('Cart actions module not loaded.');
          const res = await actions.confirmAmazonBatchCart(msg.items || []);
          sendResponse(res);
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Amazon batch cart confirm failed.' });
        }
      })();
      return true;
    }

    if (msg?.type === 'LIMITRA_PROCUREMENT_ADD_ITEM') {
      (async () => {
        try {
          const actions = window.LimitraCartActions;
          if (!actions) throw new Error('Cart actions module not loaded.');
          const res = await actions.addItemToCart(adapter.name, msg.item);
          sendResponse(res);
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || 'Failed to add item to supplier cart.' });
        }
      })();
      return true;
    }

    if (msg?.type === 'LIMITRA_QUEUE_UPDATED') {
      refreshQueuedState();
    }
    return false;
  });

  refreshQueuedState();
  scanAndInject();

  let timer = null;
  const observer = new MutationObserver(() => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(scanAndInject, 450);
  });
  observer.observe(document.body, { childList: true, subtree: true });
})();

