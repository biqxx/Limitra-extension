(() => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function normText(val) {
    return String(val || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  async function waitFor(predicate, timeoutMs = 10000, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = predicate();
      if (val) return val;
      await sleep(intervalMs);
    }
    return predicate() || null;
  }

  function clickEl(el) {
    if (!el) return false;
    try {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
    } catch {}
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    el.click();
    return true;
  }

  function setInputOrSelectValue(el, value) {
    if (!el) return false;
    const strVal = String(value);
    if (el.tagName === 'SELECT') {
      const option =
        Array.from(el.options).find((o) => o.value === strVal || normText(o.textContent) === strVal) ||
        null;
      if (!option) return false;
      el.value = option.value;
    } else {
      el.value = strVal;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  function findVisibleButtonByText(regex, root = document) {
    const candidates = Array.from(root.querySelectorAll('button, a[role="button"], input[type="submit"], input[type="button"]'));
    return (
      candidates.find((el) => {
        if (!isVisible(el) || el.disabled) return false;
        const txt = normText(el.textContent || el.value || el.getAttribute('aria-label') || '');
        return regex.test(txt);
      }) || null
    );
  }

  // ── Amazon ─────────────────────────────────────────────────────────────────

  function isAmazonCaptcha() {
    return Boolean(
      document.querySelector('input#captchacharacters, form[action*="/errors/validateCaptcha"]') ||
        /enter the characters you see below/i.test(document.body?.textContent || '')
    );
  }

  async function confirmAmazonBatchCart() {
    if (isAmazonCaptcha()) {
      return {
        ok: false,
        needsHuman: true,
        reason: 'Amazon CAPTCHA detected. Solve it in the tab, then click Resume.',
      };
    }

    if (/\/(gp\/cart\/view|cart)(\b|\/|\?)/i.test(window.location.pathname)) {
      return { ok: true, confirmed: true, warnings: [] };
    }

    const submitBtn = await waitFor(() => {
      return (
        document.querySelector('input[name="add"]') ||
        document.querySelector('form[action*="/gp/cart"] input[type="submit"]') ||
        document.querySelector('form[action*="/gp/cart"] button[type="submit"]') ||
        document.querySelector('form[action*="/cart"] input[type="submit"]') ||
        findVisibleButtonByText(/^(continue|add to cart)$/i)
      );
    }, 8000);

    const warnings = Array.from(document.querySelectorAll('.a-alert-warning, .a-alert-error'))
      .map((el) => normText(el.textContent))
      .filter(Boolean)
      .slice(0, 5);

    if (!submitBtn) {
      return {
        ok: false,
        needsAttention: true,
        warnings,
        reason: warnings[0] || 'Could not locate Amazon batch confirmation button.',
      };
    }

    clickEl(submitBtn);
    await sleep(1200);
    return { ok: true, submitted: true, warnings };
  }

  async function trySelectAmazonOptions(selectedOptions) {
    if (!selectedOptions || typeof selectedOptions !== 'object') return;
    const values = Object.values(selectedOptions).map((v) => normText(v).toLowerCase()).filter(Boolean);
    if (!values.length) return;

    const swatches = Array.from(
      document.querySelectorAll('#twister li, [id^="inline-twister-row-"] li, #twister button')
    );
    for (const wanted of values) {
      const match = swatches.find((el) => {
        const txt = normText(
          el.getAttribute('title') ||
            el.querySelector('img')?.getAttribute('alt') ||
            el.textContent ||
            ''
        )
          .replace(/^click to select\s+/i, '')
          .toLowerCase();
        return txt === wanted || txt.includes(wanted);
      });
      if (match && !match.classList.contains('swatchSelect')) {
        const clickable = match.querySelector('button, input, a') || match;
        clickEl(clickable);
        await sleep(700);
      }
    }
  }

  async function addAmazonSingleItem(item) {
    if (isAmazonCaptcha()) {
      return {
        ok: false,
        needsHuman: true,
        reason: 'Amazon CAPTCHA detected. Solve it in the tab, then click Resume.',
      };
    }

    if (item?.resolution_status === 'fallback_product_only' && item?.selected_options) {
      await trySelectAmazonOptions(item.selected_options);
    }

    const addBtn = await waitFor(
      () =>
        document.querySelector('#add-to-cart-button:not([disabled])') ||
        document.querySelector('#add-to-cart-button-ubb:not([disabled])') ||
        document.querySelector('input[name="submit.add-to-cart"]:not([disabled])') ||
        findVisibleButtonByText(/^add to cart$/i),
      8000
    );

    if (!addBtn) {
      const availText = normText(document.querySelector('#availability, #outOfStock')?.textContent || '');
      const oos = /currently unavailable|out of stock|we don't know when/i.test(availText);
      return {
        ok: false,
        outOfStock: oos,
        needsAttention: !oos,
        reason: oos
          ? 'Item is currently unavailable on Amazon.'
          : 'No direct Add to Cart button found (may require selecting a seller offer).',
      };
    }

    const qty = Math.max(1, Number(item?.quantity || 1));
    if (qty > 1) {
      const qtySel = document.querySelector('select#quantity, select[name="quantity"]');
      if (qtySel) {
        setInputOrSelectValue(qtySel, qty);
        await sleep(350);
      }
    }

    clickEl(addBtn);

    const confirmed = await waitFor(() => {
      // Auto-dismiss Amazon warranty upsell popup if it appears
      const noCoverage =
        document.querySelector('#attachSiNoCoverage input, #attachSiNoCoverage button, input[aria-labelledby="attachSiNoCoverage-announce"]');
      if (noCoverage && isVisible(noCoverage)) {
        clickEl(noCoverage);
      }
      if (/\/(cart|gp\/cart|gp\/huc)\b/i.test(window.location.pathname)) return true;
      return Boolean(
        document.querySelector(
          '#NATC_SMART_WAGON_CONF_MSG_SUCCESS, #sw-atc-confirmation, #attach-added-to-cart-message, #attachDisplayAddBaseAlert, #huc-v2-order-row-confirm-text'
        )
      );
    }, 5500);

    return confirmed
      ? { ok: true }
      : { ok: true, note: 'Clicked Add to Cart (verify item appears in Amazon cart).' };
  }

  // ── Walmart ────────────────────────────────────────────────────────────────

  function isWalmartBlocked() {
    return Boolean(
      document.querySelector('#px-captcha, [data-testid="px-captcha"]') ||
        /robot or human\?|press & hold/i.test(document.body?.textContent || '')
    );
  }

  async function addWalmartItem(item) {
    if (isWalmartBlocked()) {
      return {
        ok: false,
        needsHuman: true,
        reason: 'Walmart verification detected. Complete "Press & Hold" in the tab, then click Resume.',
      };
    }

    const addBtn = await waitFor(() => {
      if (isWalmartBlocked()) return 'BLOCKED';
      return (
        document.querySelector('button[data-automation-id="add-to-cart-btn"]:not([disabled])') ||
        document.querySelector('button[data-testid="add-to-cart-btn"]:not([disabled])') ||
        findVisibleButtonByText(/^add to cart$/i)
      );
    }, 10000);

    if (addBtn === 'BLOCKED') {
      return {
        ok: false,
        needsHuman: true,
        reason: 'Walmart verification detected. Complete "Press & Hold" in the tab, then click Resume.',
      };
    }

    if (!addBtn) {
      const bodyText = normText(document.querySelector('[data-testid="add-to-cart-section"], main')?.textContent || '');
      const oos = /out of stock|not available|unavailable/i.test(bodyText);
      return {
        ok: false,
        outOfStock: oos,
        needsAttention: !oos,
        reason: oos ? 'Item is out of stock on Walmart.' : 'Add to cart button not found on Walmart page.',
      };
    }

    clickEl(addBtn);

    const qty = Math.max(1, Number(item?.quantity || 1));
    const stepper = await waitFor(
      () =>
        document.querySelector('button[aria-label*="Increase quantity" i]') ||
        document.querySelector('button[data-automation-id="increase-qty-btn"]') ||
        document.querySelector('button[data-testid="increase-qty-btn"]'),
      6000
    );

    if (qty > 1 && stepper) {
      for (let i = 1; i < qty; i += 1) {
        const incBtn =
          document.querySelector('button[aria-label*="Increase quantity" i]') ||
          document.querySelector('button[data-automation-id="increase-qty-btn"]') ||
          document.querySelector('button[data-testid="increase-qty-btn"]');
        if (!incBtn) break;
        clickEl(incBtn);
        await sleep(550);
      }
    } else if (qty > 1 && !stepper) {
      return {
        ok: true,
        note: `Added 1 to Walmart cart; please increase quantity to ${qty} in cart.`,
      };
    }

    await sleep(600);
    return { ok: true };
  }

  // ── eBay ───────────────────────────────────────────────────────────────────

  function isEbayBlocked() {
    return Boolean(
      /\/splashui\/captcha/i.test(window.location.pathname) ||
        document.querySelector('#captcha_form, .pgHeading[id*="captcha"]') ||
        /please verify yourself to continue/i.test(document.body?.textContent || '')
    );
  }

  async function trySelectEbayVariations(selectedOptions) {
    const entries = Object.entries(selectedOptions || {}).filter(([, v]) => normText(v) !== '');
    if (!entries.length) return true;

    const nativeSelects = Array.from(
      document.querySelectorAll('select.x-msku__select-box, select[id^="msku-sel"], select.msku-sel')
    );

    for (const sel of nativeSelects) {
      const currentText = normText(sel.options[sel.selectedIndex]?.textContent || '');
      if (currentText && !/^[-–]?\s*select\b/i.test(currentText)) continue;

      const wrapper = sel.closest('.x-msku__box-cont, .msku-sel, div') || sel.parentElement;
      const label = normText(
        sel.getAttribute('aria-label') || wrapper?.querySelector('label, .x-msku__label-text')?.textContent || ''
      ).toLowerCase();

      const matchEntry =
        entries.find(([k]) => label.includes(k.toLowerCase()) || k.toLowerCase().includes(label)) || null;
      const candidateValues = matchEntry
        ? [normText(matchEntry[1]).toLowerCase()]
        : entries.map(([, v]) => normText(v).toLowerCase());

      const opt = Array.from(sel.options).find((o) => {
        if (o.disabled) return false;
        const t = normText(o.textContent).toLowerCase();
        return candidateValues.some((cv) => t === cv || t.startsWith(`${cv} (`) || t.includes(cv));
      });
      if (opt) {
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(500);
      }
    }

    // Check if any required variation dropdown still says "Select"
    const stillUnselected = nativeSelects.some((sel) => {
      const t = normText(sel.options[sel.selectedIndex]?.textContent || '');
      return !t || /^[-–]?\s*select\b/i.test(t);
    });
    return !stillUnselected;
  }

  async function addEbayItem(item) {
    if (isEbayBlocked()) {
      return {
        ok: false,
        needsHuman: true,
        reason: 'eBay verification detected. Complete it in the tab, then click Resume.',
      };
    }

    const statusText = normText(
      document.querySelector('.x-status-message, #vi-statusmessage-panel, .d-statusmessage')?.textContent || ''
    );
    if (/this listing (was|has) ended|out of stock|sold out/i.test(statusText)) {
      return { ok: false, outOfStock: true, reason: 'Listing has ended or is out of stock on eBay.' };
    }

    if (item?.selected_options && Object.keys(item.selected_options).length > 0) {
      const okSelected = await trySelectEbayVariations(item.selected_options);
      if (!okSelected) {
        return {
          ok: false,
          needsAttention: true,
          reason: 'Please select the remaining eBay variation option(s) manually, add to cart, then click Resume.',
        };
      }
    }

    const qty = Math.max(1, Number(item?.quantity || 1));
    if (qty > 1) {
      const qtyInput = document.querySelector('#qtyTextBox, input[name="quantity"]');
      if (qtyInput) {
        setInputOrSelectValue(qtyInput, qty);
        await sleep(300);
      }
    }

    const addBtn = await waitFor(
      () =>
        document.querySelector('#atcBtn_btn_1') ||
        document.querySelector('[data-testid="x-atc-action"] a, [data-testid="x-atc-action"] button') ||
        document.querySelector('a[id*="atcBtn"], button[id*="atcBtn"]') ||
        findVisibleButtonByText(/^add to cart$/i),
      8000
    );

    if (!addBtn) {
      return {
        ok: false,
        needsAttention: true,
        reason: 'Add to cart button not found on eBay listing (may be auction-only or out of stock).',
      };
    }

    clickEl(addBtn);
    await sleep(1600);
    return { ok: true };
  }

  // ── Macy's ─────────────────────────────────────────────────────────────────

  async function trySelectMacysOptions(selectedOptions) {
    const values = Object.values(selectedOptions || {}).map((v) => normText(v).toLowerCase()).filter(Boolean);
    if (!values.length) return;

    const tiles = Array.from(
      document.querySelectorAll(
        '[data-auto="color-swatch"], [data-auto="size-tile"], li[aria-label], button[aria-label], .swatch-itm'
      )
    );
    for (const wanted of values) {
      const match = tiles.find((el) => {
        if (!isVisible(el)) return false;
        const label = normText(el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').toLowerCase();
        return label === wanted || label.includes(wanted);
      });
      if (match) {
        clickEl(match);
        await sleep(500);
      }
    }
  }

  async function addMacysItem(item) {
    if (/access denied/i.test(document.title || '')) {
      return {
        ok: false,
        needsHuman: true,
        reason: "Macy's access check detected. Resolve it in the tab, then click Resume.",
      };
    }

    if (item?.selected_options && Object.keys(item.selected_options).length > 0) {
      await trySelectMacysOptions(item.selected_options);
    }

    const qty = Math.max(1, Number(item?.quantity || 1));
    if (qty > 1) {
      const qtySel = document.querySelector('select[aria-label*="Quantity" i], [data-auto="quantity-dropdown"] select, select[name="quantity"]');
      if (qtySel) {
        setInputOrSelectValue(qtySel, qty);
        await sleep(300);
      }
    }

    const addBtn = await waitFor(
      () =>
        document.querySelector('[data-auto="add-to-bag"]:not([disabled])') ||
        document.querySelector('button[aria-label*="Add To Bag" i]:not([disabled])') ||
        findVisibleButtonByText(/^add to bag$/i),
      9000
    );

    if (!addBtn) {
      return {
        ok: false,
        needsAttention: true,
        reason: "Could not find Macy's Add to Bag button (select size/color manually or item may be unavailable).",
      };
    }

    clickEl(addBtn);
    await waitFor(
      () =>
        Boolean(
          document.querySelector('[data-auto="atb-overlay"], [data-testid="atb-modal"]') ||
            /added to (your )?bag/i.test(document.body?.textContent || '')
        ),
      4500
    );
    await sleep(500);
    return { ok: true };
  }

  async function addItemToCart(adapterName, item) {
    const sup = String(adapterName || item?.supplier || '').toLowerCase();
    if (sup === 'amazon') return addAmazonSingleItem(item);
    if (sup === 'walmart') return addWalmartItem(item);
    if (sup === 'ebay') return addEbayItem(item);
    if (sup === 'macys') return addMacysItem(item);
    return { ok: false, needsAttention: true, reason: `Unsupported supplier for cart automation: ${sup}` };
  }

  window.LimitraCartActions = {
    confirmAmazonBatchCart,
    addItemToCart,
  };
})();
