(() => {
  const globalNS = (window.LimitraAdapters = window.LimitraAdapters || {});
  const {
    cleanText,
    parsePrice,
    detectCurrency,
    uniqueStrings,
    parseJsonSafe,
    extractBalancedJson,
    extractJsonLdProducts,
    extractWeightFields,
    labeledWeightSpecs,
  } = globalNS.utils;

  function extractItemId(url) {
    const match = String(url || '').match(/\/itm\/(?:[^/?#]+\/)?(\d{9,15})/i);
    return match ? match[1] : null;
  }

  function isProductPage(url) {
    return Boolean(extractItemId(url));
  }

  function findProductCards(doc = document) {
    const cards = Array.from(doc.querySelectorAll('li.s-item, li.s-card, .srp-results .s-item'));
    const out = [];
    for (const card of cards) {
      const link = card.querySelector('a.s-item__link[href*="/itm/"], a[href*="/itm/"]');
      const href = link?.getAttribute('href');
      const itemId = extractItemId(href);
      if (!itemId) continue;
      out.push({
        element: card,
        externalId: itemId,
        productUrl: href.split('?')[0],
        source: 'ebay',
      });
    }
    return out;
  }

  function normalizeEbayImageUrl(url) {
    const raw = String(url || '').trim();
    if (!raw || !/^https?:\/\//i.test(raw)) return '';
    return raw.replace(/s-l\d+/i, 's-l1600');
  }

  function extractEbayText(node) {
    if (!node) return '';
    if (typeof node === 'string' || typeof node === 'number') return cleanText(node);
    if (typeof node === 'object') {
      if (node.displayName) return cleanText(node.displayName);
      if (node.valueName) return cleanText(node.valueName);
      if (node.name) return cleanText(node.name);
      if (node.label) return cleanText(node.label);
      if (node.text) return cleanText(node.text);
      if (node.value && (typeof node.value === 'string' || typeof node.value === 'number')) {
        return cleanText(node.value);
      }
      if (Array.isArray(node.textSpans) && node.textSpans.length > 0) {
        return cleanText(node.textSpans.map((s) => s?.text || '').join(' '));
      }
    }
    return '';
  }

  function candidateMatchesCurrency(text, preferredCurrency) {
    if (!preferredCurrency) return false;
    const raw = String(text || '').toUpperCase();
    if (preferredCurrency === 'USD') return /US\s*\$|\bUSD\b|^\s*\$/.test(raw);
    if (preferredCurrency === 'GBP') return /£|\bGBP\b/.test(raw);
    if (preferredCurrency === 'EUR') return /€|\bEUR\b/.test(raw);
    if (preferredCurrency === 'CAD') return /CA\$|\bC\s*\$|\bCAD\b/.test(raw);
    if (preferredCurrency === 'NGN') return /₦|\bNGN\b/.test(raw);
    return raw.includes(preferredCurrency);
  }

  function isUsdCandidate(text) {
    const raw = String(text || '').trim();
    if (!raw) return false;
    if (candidateMatchesCurrency(raw, 'USD')) return true;
    return !/(?:AU|NZ|HK|SG|CA|C)\s*\$/i.test(raw) && detectCurrency(raw) === 'USD';
  }

  function detectEbayTextCurrency(text, hostname = '') {
    const raw = String(text || '');
    if (/\bC\s*\$/i.test(raw)) return 'CAD';
    if (/\bAU\s*\$/i.test(raw)) return 'AUD';
    if (/\bNZ\s*\$/i.test(raw)) return 'NZD';
    if (/\bHK\s*\$/i.test(raw)) return 'HKD';
    if (/\bSG\s*\$/i.test(raw)) return 'SGD';
    return detectCurrency(raw, hostname);
  }

  function detectCandidateCurrency(text, fallbackCurrency = null) {
    const raw = String(text || '');
    if (!raw.trim()) return fallbackCurrency;
    if (candidateMatchesCurrency(raw, 'USD')) return 'USD';
    if (candidateMatchesCurrency(raw, 'GBP')) return 'GBP';
    if (candidateMatchesCurrency(raw, 'EUR')) return 'EUR';
    if (candidateMatchesCurrency(raw, 'CAD')) return 'CAD';
    if (candidateMatchesCurrency(raw, 'NGN')) return 'NGN';
    return fallbackCurrency;
  }

  function extractMoneyEntries(node, out = [], depth = 0, inheritedCurrency = null) {
    if (node == null || depth > 4) return out;
    if (typeof node === 'number' || typeof node === 'string') {
      const s = cleanText(node);
      if (s) {
        out.push({
          text: s,
          currency: detectCandidateCurrency(s, inheritedCurrency),
        });
      }
      return out;
    }
    if (Array.isArray(node)) {
      const joined = cleanText(node.map((t) => (typeof t === 'string' ? t : t?.text || '')).join(' '));
      if (joined) {
        out.push({
          text: joined,
          currency: detectCandidateCurrency(joined, inheritedCurrency),
        });
      }
      return out;
    }
    if (typeof node === 'object') {
      const nodeCurrency =
        typeof node.currency === 'string' && node.currency.trim()
          ? node.currency.trim().toUpperCase()
          : typeof node.currencyCode === 'string' && node.currencyCode.trim()
            ? node.currencyCode.trim().toUpperCase()
            : typeof node.priceCurrency === 'string' && node.priceCurrency.trim()
              ? node.priceCurrency.trim().toUpperCase()
              : inheritedCurrency;

      if (Array.isArray(node.textSpans)) {
        const spanText = cleanText(node.textSpans.map((t) => t?.text || '').join(' '));
        if (spanText) {
          out.push({
            text: spanText,
            currency: detectCandidateCurrency(spanText, nodeCurrency),
          });
        }
      }
      for (const field of ['accessibilityText', 'displayPrice', 'formattedValue', 'text']) {
        if (typeof node[field] === 'string' && node[field].trim()) {
          const valText = cleanText(node[field]);
          out.push({
            text: valText,
            currency: detectCandidateCurrency(valText, nodeCurrency),
          });
        }
      }

      const nestedKeys = ['convertedFromPrice', 'convertedFromValue', 'convertedPrice', 'value', 'price', 'amount'];
      for (const key of nestedKeys) {
        if (node[key] != null) {
          extractMoneyEntries(node[key], out, depth + 1, nodeCurrency);
        }
      }
    }
    return out;
  }

  function extractEbayMoneyFromFields(nodes, preferredCurrency = null, fxRatio = null) {
    const entries = [];
    for (const node of nodes) {
      if (node != null) extractMoneyEntries(node, entries);
    }
    if (preferredCurrency) {
      for (const entry of entries) {
        if (
          entry.currency === preferredCurrency ||
          candidateMatchesCurrency(entry.text, preferredCurrency)
        ) {
          const parsed = parsePrice(entry.text);
          if (parsed != null) return parsed;
        }
      }
    }
    for (const entry of entries) {
      const parsed = parsePrice(entry.text);
      if (parsed == null) continue;
      if (preferredCurrency === 'USD' && fxRatio != null) {
        return Number((parsed * fxRatio).toFixed(2));
      }
      if (preferredCurrency === 'USD' && entry.currency && entry.currency !== 'USD') {
        continue;
      }
      return parsed;
    }
    return null;
  }

  function extractOptionImage(menuItem) {
    if (!menuItem || typeof menuItem !== 'object') return '';
    const candidate =
      menuItem.pictureUrl ||
      menuItem.thumbnailUrl ||
      menuItem.imageUrl ||
      menuItem.image?.URL ||
      menuItem.image?.url ||
      menuItem.picture?.url ||
      menuItem.picture?.URL ||
      (Array.isArray(menuItem.pictures) && (menuItem.pictures[0]?.url || menuItem.pictures[0]?.URL)) ||
      '';
    return normalizeEbayImageUrl(candidate);
  }

  function parseMskuFromScripts(doc) {
    const scripts = Array.from(doc.querySelectorAll('script'));
    let variationMap = null;
    let menuModels = null;
    let menuItemMap = null;

    for (const s of scripts) {
      let text = s.textContent || '';
      if (
        !text.includes('itemVariationsMap') &&
        !text.includes('variationsMap') &&
        !text.includes('variationMap') &&
        !text.includes('menuItemMap') &&
        !text.includes('menuModels')
      ) {
        continue;
      }

      if (
        (text.includes('\\"itemVariationsMap\\"') ||
          text.includes('\\"variationsMap\\"') ||
          text.includes('\\"menuItemMap\\"')) &&
        !text.includes('"itemVariationsMap"') &&
        !text.includes('"variationsMap"')
      ) {
        text = text.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
      }

      if (
        !variationMap &&
        (text.includes('itemVariationsMap') ||
          text.includes('variationsMap') ||
          text.includes('variationMap'))
      ) {
        variationMap =
          extractBalancedJson(text, /"itemVariationsMap"\s*:/) ||
          extractBalancedJson(text, /"variationsMap"\s*:/) ||
          extractBalancedJson(text, /"variationMap"\s*:/);
      }

      if (!menuModels && (text.includes('menuModels') || text.includes('selectMenus'))) {
        menuModels =
          extractBalancedJson(text, /"menuModels"\s*:/) ||
          extractBalancedJson(text, /"selectMenus"\s*:/);
      }

      if (!menuItemMap && text.includes('menuItemMap')) {
        menuItemMap = extractBalancedJson(text, /"menuItemMap"\s*:/);
      }

      if (variationMap && menuModels && menuItemMap) break;
    }

    return { variationMap, menuModels, menuItemMap };
  }

  function extractDomMenuLabels(doc) {
    const labels = [];
    const containers = Array.from(
      doc.querySelectorAll(
        '.x-msku__box-cont, [data-testid="x-msku"] .x-msku__box-cont, .vim.x-msku .x-msku__box-cont, .x-msku-evo .x-msku__box-cont'
      )
    );
    for (const box of containers) {
      const raw = cleanText(
        box.querySelector(
          '.x-msku__label-text, .x-msku__label, .listbox-button__label, label, .form-label'
        )?.textContent || ''
      )
        .replace(/[:*]+$/, '')
        .replace(/^Select\s+/i, '')
        .trim();
      if (raw) labels.push(raw);
    }
    if (labels.length === 0) {
      const selects = Array.from(
        doc.querySelectorAll('select.x-msku__select-box, select[id^="msku-sel"], select.msku-sel')
      );
      for (const sel of selects) {
        const wrapper = sel.closest('.x-msku__box-cont, .msku-sel, div') || sel.parentElement;
        const raw = cleanText(
          sel.getAttribute('aria-label') ||
            wrapper?.querySelector('label, .x-msku__label-text')?.textContent ||
            ''
        )
          .replace(/[:*]+$/, '')
          .replace(/^Select\s+/i, '')
          .trim();
        if (raw) labels.push(raw);
      }
    }
    return labels;
  }

  function buildMskuLookups(menuModels, menuItemMap, domLabels = []) {
    const menusList = Array.isArray(menuModels)
      ? menuModels
      : menuModels && typeof menuModels === 'object'
        ? Object.values(menuModels)
        : [];
    const itemsObj = menuItemMap && typeof menuItemMap === 'object' ? menuItemMap : {};

    const menuLabelByIndex = {};
    const menuLabelByValueId = {};

    domLabels.forEach((lbl, idx) => {
      if (lbl) menuLabelByIndex[String(idx)] = lbl;
    });

    menusList.forEach((menu, idx) => {
      if (!menu || typeof menu !== 'object') return;
      const label =
        extractEbayText(menu.displayName) ||
        extractEbayText(menu.displayLabel) ||
        extractEbayText(menu.aspectName) ||
        extractEbayText(menu.name) ||
        extractEbayText(menu.label) ||
        domLabels[idx] ||
        `Option ${idx + 1}`;
      menuLabelByIndex[String(idx)] = label;
      if (menu.id != null) menuLabelByIndex[String(menu.id)] = label;
      if (menu.menuId != null) menuLabelByIndex[String(menu.menuId)] = label;
      if (menu.name) menuLabelByIndex[String(menu.name)] = label;

      const valueIds =
        menu.menuItemValueIds ||
        menu.valueIds ||
        (Array.isArray(menu.menuItems) ? menu.menuItems.map((mi) => mi?.valueId ?? mi?.id) : []);
      if (Array.isArray(valueIds)) {
        for (const vid of valueIds) {
          if (vid != null) menuLabelByValueId[String(vid)] = label;
        }
      }

      if (Array.isArray(menu.menuItems)) {
        for (const mi of menu.menuItems) {
          const vid = mi?.valueId ?? mi?.id;
          if (vid != null && !itemsObj[String(vid)]) {
            itemsObj[String(vid)] = mi;
          }
        }
      }
    });

    return { menusList, itemsObj, menuLabelByIndex, menuLabelByValueId };
  }

  function extractDomEbayVariants(doc, currency, baseImages, basePrice) {
    const dimensions = [];
    const seenLabels = new Set();

    const containers = Array.from(
      doc.querySelectorAll(
        '.x-msku__box-cont, [data-testid="x-msku"] .x-msku__box-cont, .vim.x-msku .x-msku__box-cont, .x-msku-evo .x-msku__box-cont'
      )
    );

    for (const box of containers) {
      const rawLabel = cleanText(
        box.querySelector(
          '.x-msku__label-text, .x-msku__label, .listbox-button__label, label, .form-label'
        )?.textContent || ''
      )
        .replace(/[:*]+$/, '')
        .replace(/^Select\s+/i, '')
        .trim();
      const label = rawLabel || `Option ${dimensions.length + 1}`;
      const options = [];
      const seenValues = new Set();

      const optionEls = Array.from(
        box.querySelectorAll(
          '[role="listbox"] [role="option"], .listbox__options [role="option"], .listbox__option, select option, .x-msku__swatch-list button'
        )
      );

      for (const optEl of optionEls) {
        const valAttr = optEl.getAttribute('value');
        if (valAttr === '-1') continue;

        const rawText = cleanText(
          optEl.querySelector('.listbox__value, span')?.textContent ||
            optEl.getAttribute('aria-label') ||
            optEl.getAttribute('title') ||
            optEl.textContent ||
            ''
        );
        if (!rawText || /^(-?\s*select\s*-?|choose\b|please select)/i.test(rawText)) continue;

        const isOutOfStock =
          optEl.getAttribute('aria-disabled') === 'true' ||
          optEl.hasAttribute('disabled') ||
          optEl.classList.contains('listbox__option--disabled') ||
          /out of stock|sold out|unavailable/i.test(rawText);

        const cleanVal = cleanText(
          rawText
            .replace(/\(?\s*(?:out of stock|sold out|unavailable)\s*\)?/gi, '')
            .replace(/\[?\s*(?:out of stock|sold out|unavailable)\s*\]?/gi, '')
        );
        if (!cleanVal || /^(-?\s*select\s*-?)$/i.test(cleanVal) || seenValues.has(cleanVal.toLowerCase())) {
          continue;
        }
        seenValues.add(cleanVal.toLowerCase());

        const imgEl = optEl.querySelector('img');
        const imgUrl = normalizeEbayImageUrl(
          imgEl?.getAttribute('data-zoom-src') || imgEl?.getAttribute('src') || ''
        );

        options.push({
          value: cleanVal,
          available: !isOutOfStock,
          image: imgUrl,
        });
      }

      if (options.length > 0 && !seenLabels.has(label.toLowerCase())) {
        seenLabels.add(label.toLowerCase());
        dimensions.push({ label, options });
      }
    }

    if (dimensions.length === 0) {
      const selects = Array.from(
        doc.querySelectorAll('select.x-msku__select-box, select[id^="msku-sel"], select.msku-sel')
      );
      for (const sel of selects) {
        const wrapper = sel.closest('.x-msku__box-cont, .msku-sel, div') || sel.parentElement;
        const label =
          cleanText(
            sel.getAttribute('aria-label') ||
              wrapper?.querySelector('label, .x-msku__label-text')?.textContent ||
              `Option ${dimensions.length + 1}`
          )
            .replace(/[:*]+$/, '')
            .replace(/^Select\s+/i, '')
            .trim() || `Option ${dimensions.length + 1}`;

        const options = [];
        const seenValues = new Set();
        for (const opt of Array.from(sel.querySelectorAll('option'))) {
          if (opt.value === '-1' || opt.value === '') continue;
          const rawText = cleanText(opt.textContent);
          if (!rawText || /^(-?\s*select\s*-?|choose\b)/i.test(rawText)) continue;

          const isOutOfStock =
            opt.disabled || /out of stock|sold out|unavailable/i.test(rawText);
          const cleanVal = cleanText(
            rawText
              .replace(/\(?\s*(?:out of stock|sold out|unavailable)\s*\)?/gi, '')
              .replace(/\[?\s*(?:out of stock|sold out|unavailable)\s*\]?/gi, '')
          );
          if (!cleanVal || seenValues.has(cleanVal.toLowerCase())) continue;
          seenValues.add(cleanVal.toLowerCase());

          options.push({
            value: cleanVal,
            available: !isOutOfStock,
            image: '',
          });
        }

        if (options.length > 0 && !seenLabels.has(label.toLowerCase())) {
          seenLabels.add(label.toLowerCase());
          dimensions.push({ label, options });
        }
      }
    }

    if (dimensions.length === 0) return [];

    const MAX_VARIANTS = 60;
    let combos = [{ selected: {}, available: true, images: [] }];

    for (const dim of dimensions) {
      const next = [];
      for (const prefix of combos) {
        for (const opt of dim.options) {
          next.push({
            selected: { ...prefix.selected, [dim.label]: opt.value },
            available: prefix.available && opt.available,
            images: opt.image ? [opt.image, ...prefix.images] : prefix.images,
          });
          if (next.length >= MAX_VARIANTS) break;
        }
        if (next.length >= MAX_VARIANTS) break;
      }
      combos = next;
    }

    return combos.map((c, idx) => {
      const labelStr = Object.keys(c.selected).join(' / ') || 'Option';
      const valStr = Object.values(c.selected).join(' / ') || `Variant ${idx + 1}`;
      const slug = valStr.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      return {
        id: slug || `var-${idx + 1}`,
        sku: slug || `var-${idx + 1}`,
        label: labelStr,
        value: valStr,
        selected_options: c.selected,
        price: basePrice ?? null,
        original_price: null,
        currency,
        available: c.available,
        stock: null,
        images: c.images.length > 0 ? uniqueStrings(c.images, 3) : baseImages.slice(0, 1),
      };
    });
  }

  function extractEbayVariants(doc, currency, baseImages, basePrice = null, fxRatio = null) {
    const variants = [];
    const { variationMap, menuModels, menuItemMap } = parseMskuFromScripts(doc);
    const domLabels = extractDomMenuLabels(doc);
    const { menusList, itemsObj, menuLabelByIndex, menuLabelByValueId } = buildMskuLookups(
      menuModels,
      menuItemMap,
      domLabels
    );

    // Build a variationId -> { selected, images } lookup from menuItemMap.matchingVariationIds
    // so variationsMap entries that omit traitValuesMap still get human-readable labels (e.g. "Laptop Only / 16G+512G")
    const menuSelectedByVarId = new Map();
    if (Object.keys(itemsObj).length > 0) {
      for (const [valId, item] of Object.entries(itemsObj)) {
        if (!item || typeof item !== 'object') continue;
        const valText = extractEbayText(item);
        if (!valText) continue;
        const label = menuLabelByValueId[String(valId)] || domLabels[0] || 'Option';
        const img = extractOptionImage(item);
        const matchingIds = Array.isArray(item.matchingVariationIds)
          ? item.matchingVariationIds
          : [];
        for (const rawVid of matchingIds) {
          const vid = String(rawVid);
          const existing = menuSelectedByVarId.get(vid) || { selected: {}, images: [] };
          existing.selected[label] = valText;
          if (img) existing.images.push(img);
          menuSelectedByVarId.set(vid, existing);
        }
      }
    }

    if (variationMap && typeof variationMap === 'object') {
      for (const [varId, entry] of Object.entries(variationMap)) {
        if (!entry || typeof entry !== 'object') continue;
        const rawTraits =
          entry.traitValuesMap || entry.attributes || entry.variationAspects || {};
        const selected = {};
        const variantImages = [];

        for (const [rawKey, rawVal] of Object.entries(rawTraits)) {
          const valKey = String(rawVal);
          const menuItem = itemsObj[valKey];
          const resolvedLabel =
            menuLabelByValueId[valKey] ||
            menuLabelByIndex[String(rawKey)] ||
            (!/^\d+$/.test(String(rawKey))
              ? cleanText(rawKey)
              : domLabels[Number(rawKey)] || `Option ${Number(rawKey) + 1}`);
          const resolvedValue = menuItem
            ? extractEbayText(menuItem) || valKey
            : cleanText(extractEbayText(rawVal) || valKey);

          if (resolvedLabel && resolvedValue) {
            selected[resolvedLabel] = resolvedValue;
          }

          const optImg = extractOptionImage(menuItem);
          if (optImg) variantImages.push(optImg);
        }

        if (Object.keys(selected).length === 0) {
          const fallbackMeta = menuSelectedByVarId.get(String(entry.variationId || varId));
          if (fallbackMeta) {
            Object.assign(selected, fallbackMeta.selected);
            if (fallbackMeta.images.length) variantImages.push(...fallbackMeta.images);
          }
        }

        const entryImg = normalizeEbayImageUrl(
          entry.pictureUrl || entry.imageUrl || entry.image?.URL || entry.image?.url || ''
        );
        if (entryImg) variantImages.unshift(entryImg);

        const ownPriceVal = extractEbayMoneyFromFields(
          [
            entry.price,
            entry.binModel?.price,
            entry.binModel?.price?.price,
            entry.convertedFromPrice,
            entry.binModel?.convertedPrice,
          ],
          currency,
          fxRatio
        );
        const priceVal = ownPriceVal ?? basePrice ?? null;

        const origPriceVal = extractEbayMoneyFromFields(
          [
            entry.originalPrice,
            entry.strikethroughPrice,
            entry.binModel?.originalPrice,
            entry.binModel?.strikethroughPrice,
          ],
          currency,
          fxRatio
        );

        const rawQty =
          entry.quantityAvailable ?? entry.availableQuantity ?? entry.qtyAvailable ?? null;
        const availQty = rawQty != null ? Number(rawQty) : null;
        const isUnavail =
          entry.outOfStock === true ||
          entry.soldOut === true ||
          entry.isUnavailable === true ||
          entry.available === false ||
          entry.inStock === false ||
          (availQty != null && Number.isFinite(availQty) && availQty <= 0 && entry.inStock !== true);

        const optionValues = Object.values(selected);
        if (optionValues.length === 0 && !priceVal) continue;

        variants.push({
          id: String(entry.variationId || varId),
          sku: String(entry.sku || entry.variationId || varId),
          label: Object.keys(selected).join(' / ') || 'Option',
          value: optionValues.join(' / ') || String(varId),
          selected_options: selected,
          price: priceVal,
          original_price: origPriceVal,
          currency,
          available: !isUnavail,
          stock: availQty != null && Number.isFinite(availQty) && availQty > 0 ? availQty : null,
          images:
            variantImages.length > 0
              ? uniqueStrings(variantImages, 3)
              : baseImages.slice(0, 1),
          needs_price_fetch: Boolean(ownPriceVal == null),
        });
      }
      if (variants.length > 0) return variants;
    }

    if (Object.keys(itemsObj).length > 0) {
      const byVarId = new Map();
      for (const [valId, item] of Object.entries(itemsObj)) {
        if (!item || typeof item !== 'object') continue;
        const valText = extractEbayText(item);
        if (!valText) continue;
        const label = menuLabelByValueId[String(valId)] || 'Option';
        const img = extractOptionImage(item);
        const isOut =
          item.outOfStock === true ||
          item.unavailable === true ||
          item.Unavailable === true ||
          item.disabled === true;
        const matchingIds = Array.isArray(item.matchingVariationIds)
          ? item.matchingVariationIds
          : [];

        if (matchingIds.length > 0 && menusList.length <= 1) {
          const vid = String(matchingIds[0]);
          byVarId.set(vid, {
            id: vid,
            selected: { [label]: valText },
            available: !isOut,
            images: img ? [img] : [],
          });
        } else if (matchingIds.length > 0) {
          for (const rawVid of matchingIds) {
            const vid = String(rawVid);
            const existing = byVarId.get(vid) || {
              id: vid,
              selected: {},
              available: true,
              images: [],
            };
            existing.selected[label] = valText;
            if (isOut) existing.available = false;
            if (img) existing.images.push(img);
            byVarId.set(vid, existing);
          }
        }
      }

      const expectedDimCount = menusList.length || 1;
      for (const entry of byVarId.values()) {
        if (Object.keys(entry.selected).length < expectedDimCount) continue;
        variants.push({
          id: entry.id,
          sku: entry.id,
          label: Object.keys(entry.selected).join(' / ') || 'Option',
          value: Object.values(entry.selected).join(' / '),
          selected_options: entry.selected,
          price: basePrice ?? null,
          original_price: null,
          currency,
          available: entry.available,
          stock: null,
          images:
            entry.images.length > 0 ? uniqueStrings(entry.images, 3) : baseImages.slice(0, 1),
          needs_price_fetch: true,
        });
      }
      if (variants.length > 0) return variants;
    }

    const domVariants = extractDomEbayVariants(doc, currency, baseImages, basePrice);
    if (domVariants.length > 0) return domVariants;

    const ldProducts = extractJsonLdProducts(doc);
    for (const prod of ldProducts) {
      const hasVariants = Array.isArray(prod.hasVariant) ? prod.hasVariant : [];
      for (const hv of hasVariants) {
        if (!hv || typeof hv !== 'object') continue;
        const val = cleanText(hv.name || hv.sku || '');
        if (!val) continue;
        const offer = Array.isArray(hv.offers) ? hv.offers[0] : hv.offers;
        const rawOfferPrice = parsePrice(offer?.price);
        const offerCurrency = offer?.priceCurrency ? String(offer.priceCurrency).toUpperCase() : null;
        let ldPrice = rawOfferPrice;
        let ldCurrency = offerCurrency || currency;
        if (currency === 'USD' && offerCurrency && offerCurrency !== 'USD') {
          ldPrice = rawOfferPrice != null && fxRatio != null
            ? Number((rawOfferPrice * fxRatio).toFixed(2))
            : null;
          ldCurrency = 'USD';
        }
        variants.push({
          id: String(hv.sku || val),
          sku: hv.sku ? String(hv.sku) : null,
          label: 'Option',
          value: val,
          selected_options: { Option: val },
          price: ldPrice ?? basePrice ?? null,
          original_price: null,
          currency: ldCurrency,
          available: !/OutOfStock/i.test(String(offer?.availability || '')),
          stock: null,
          images: hv.image
            ? uniqueStrings(Array.isArray(hv.image) ? hv.image : [hv.image], 2)
            : baseImages.slice(0, 1),
        });
      }

      const rawOffers = Array.isArray(prod.offers)
        ? prod.offers
        : Array.isArray(prod.offers?.offers)
          ? prod.offers.offers
          : [];
      for (const offer of rawOffers) {
        if (!offer || typeof offer !== 'object') continue;
        const val = cleanText(offer.name || offer.sku || '');
        if (!val) continue;
        const rawOfferPrice = parsePrice(offer.price);
        const offerCurrency = offer.priceCurrency ? String(offer.priceCurrency).toUpperCase() : null;
        let ldPrice = rawOfferPrice;
        let ldCurrency = offerCurrency || currency;
        if (currency === 'USD' && offerCurrency && offerCurrency !== 'USD') {
          ldPrice = rawOfferPrice != null && fxRatio != null
            ? Number((rawOfferPrice * fxRatio).toFixed(2))
            : null;
          ldCurrency = 'USD';
        }
        variants.push({
          id: String(offer.sku || val),
          sku: offer.sku ? String(offer.sku) : null,
          label: 'Option',
          value: val,
          selected_options: { Option: val },
          price: ldPrice ?? basePrice ?? null,
          original_price: null,
          currency: ldCurrency,
          available: !/OutOfStock/i.test(String(offer.availability || '')),
          stock: null,
          images: baseImages.slice(0, 1),
        });
      }
    }

    return variants;
  }

  function extractProduct(doc = document, pageUrl = window.location.href) {
    const itemId = extractItemId(pageUrl);
    if (!itemId) return null;

    const title = cleanText(
      doc.querySelector('h1.x-item-title__mainTitle span, h1#itemTitle')?.textContent
    );
    const priceText =
      doc.querySelector(
        '.x-price-primary span.ux-textspans, [data-testid="x-price-primary"] span.ux-textspans, #prcIsum, #mm-saleDscPrc'
      )?.textContent || '';
    const originalPriceText =
      doc.querySelector(
        '.x-price-was span.ux-textspans, .ux-textspans--STRIKETHROUGH, #orgPrc'
      )?.textContent || '';
    const nativeCurrency = detectEbayTextCurrency(
      priceText || originalPriceText,
      window.location.hostname
    );
    const nativePrice = parsePrice(priceText);
    let currency = nativeCurrency;
    let price = nativePrice;
    let fxRatio = null;

    if (nativeCurrency !== 'USD') {
      const approxEls = Array.from(
        doc.querySelectorAll(
          '.x-price-approx__price span.ux-textspans, .x-price-approx__price, [data-testid="x-price-approx"], #convbinPrice, #convbidPrice'
        )
      );
      for (const el of approxEls) {
        const approxText = cleanText(el.textContent);
        if (!approxText || !isUsdCandidate(approxText)) continue;
        const usdVal = parsePrice(approxText);
        if (usdVal != null && usdVal > 0) {
          price = usdVal;
          currency = 'USD';
          fxRatio = nativePrice != null && nativePrice > 0 ? usdVal / nativePrice : null;
          break;
        }
      }
    }

    let originalPrice = parsePrice(originalPriceText);
    if (currency === 'USD' && nativeCurrency !== 'USD') {
      let usdOrig = null;
      const origEls = Array.from(
        doc.querySelectorAll(
          '.x-price-was-approx__price span.ux-textspans, .x-price-was-approx__price, .x-price-was span.ux-textspans, .x-price-was, .ux-textspans--STRIKETHROUGH, #orgPrc'
        )
      );
      for (const el of origEls) {
        const txt = cleanText(el.textContent);
        if (txt && isUsdCandidate(txt)) {
          const parsed = parsePrice(txt);
          if (parsed != null) {
            usdOrig = parsed;
            break;
          }
        }
      }
      if (usdOrig == null && originalPriceText) {
        const usdMatch = originalPriceText.match(/(?:US\s*\$|\bUSD\s*)\s*([\d,]+(?:\.\d{1,2})?)/i);
        if (usdMatch) usdOrig = parsePrice(usdMatch[1]);
      }
      if (usdOrig != null) {
        originalPrice = usdOrig;
      } else if (originalPrice != null) {
        originalPrice = fxRatio != null ? Number((originalPrice * fxRatio).toFixed(2)) : null;
      }
    }

    const shippingContainer = doc.querySelector(
      '.ux-labels-values--shipping .ux-labels-values__values-content'
    );
    const shippingText = cleanText(shippingContainer?.textContent);
    let shippingPrice = /free/i.test(shippingText) ? 0 : parsePrice(shippingText);
    if (shippingPrice !== 0 && currency === 'USD' && nativeCurrency !== 'USD') {
      let usdShip = null;
      const shipNodes = shippingContainer
        ? Array.from(shippingContainer.querySelectorAll('span, div'))
        : [];
      for (const el of shipNodes) {
        const txt = cleanText(el.textContent);
        if (txt && isUsdCandidate(txt) && detectEbayTextCurrency(txt) === 'USD') {
          const parsed = parsePrice(txt);
          if (parsed != null) {
            usdShip = parsed;
            break;
          }
        }
      }
      if (usdShip == null && shippingText) {
        const usdMatch = shippingText.match(/(?:US\s*\$|\bUSD\s*)\s*([\d,]+(?:\.\d{1,2})?)/i);
        if (usdMatch) usdShip = parsePrice(usdMatch[1]);
      }
      if (usdShip != null) {
        shippingPrice = usdShip;
      } else if (shippingPrice != null) {
        const shipCurr = detectEbayTextCurrency(shippingText, window.location.hostname);
        if (shipCurr !== 'USD' || /[£€]|CA\$|\bC\s*\$/i.test(shippingText)) {
          shippingPrice = fxRatio != null ? Number((shippingPrice * fxRatio).toFixed(2)) : null;
        }
      }
    }

    const specs = [];
    let brand = null;
    const addSpec = (label, detail) => {
      const name = cleanText(label?.textContent).replace(/:$/, '');
      const value = cleanText(detail?.textContent);
      if (!name || !value) return;
      if (/^brand$/i.test(name) && !brand) brand = value;
      if (!specs.some((spec) => spec.name === name && spec.value === value)) {
        specs.push({ name, value });
      }
    };
    doc.querySelectorAll('.ux-labels-values').forEach((row) => {
      const label = row.querySelector('.ux-labels-values__labels-content, .ux-labels-values__labels');
      const detail = row.querySelector('.ux-labels-values__values-content, .ux-labels-values__values');
      addSpec(label, detail);
    });
    doc.querySelectorAll('.ux-layout-section--features dt, #itemSpecifics dt').forEach((label) => {
      const detail = label.nextElementSibling;
      if (detail?.matches('dd')) addSpec(label, detail);
    });
    doc.querySelectorAll('.itemAttr tr').forEach((row) => {
      const cells = Array.from(row.cells || row.querySelectorAll('th, td'));
      cells.forEach((label, index) => {
        if (label.matches('th, .col-label, .attrLabels')) addSpec(label, cells[index + 1]);
      });
    });

    const condition = cleanText(
      doc.querySelector('.x-item-condition-text .ux-textspans, #vi-itm-cond')?.textContent
      || specs.find((spec) => /^condition$/i.test(spec.name))?.value
    ).split(/:\s|\s+Read more\b/i)[0].trim();
    const productSpecs = specs.filter((spec) => !/^condition$/i.test(spec.name));
    if (condition) productSpecs.unshift({ name: 'Condition', value: condition.slice(0, 100) });

    const imageCandidates = [];
    doc.querySelectorAll('.ux-image-carousel-item img, #icImg').forEach((img) => {
      const src =
        img.getAttribute('data-zoom-src') ||
        img.getAttribute('data-src') ||
        img.getAttribute('src') ||
        '';
      if (src) imageCandidates.push(src.replace(/s-l\d+/i, 's-l1600'));
    });
    const images = uniqueStrings(imageCandidates, 10);

    const categoryPath = Array.from(doc.querySelectorAll('.seo-breadcrumb-text span, nav.breadcrumbs a span'))
      .map((el) => cleanText(el.textContent))
      .filter(Boolean);

    const description =
      cleanText(doc.querySelector('meta[name="description"]')?.getAttribute('content')) || title;

    const rawVariants = extractEbayVariants(doc, currency, images, price, fxRatio);
    const resolvedPrice =
      price ?? rawVariants.find((v) => v.price != null && Number(v.price) > 0)?.price ?? null;
    const variants = rawVariants.map((v) => ({
      ...v,
      price: v.price != null && Number(v.price) > 0 ? v.price : resolvedPrice,
    }));

    return {
      source: 'ebay',
      external_product_id: itemId,
      product_url: `${window.location.origin}/itm/${itemId}`,
      title: title || `eBay Item ${itemId}`,
      brand,
      description,
      bullet_points: [],
      specifications: productSpecs.slice(0, 12),
      price: resolvedPrice,
      original_price: originalPrice,
      currency,
      shipping_price: shippingPrice,
      ...extractWeightFields([...specs, ...labeledWeightSpecs(description)], pageUrl, extractJsonLdProducts(doc).find((entry) => entry.weight)?.weight),
      available: !/this listing was ended|out of stock/i.test(
        doc.querySelector('.x-status-message, #vi-statusmessage-panel')?.textContent || ''
      ),
      category: categoryPath[categoryPath.length - 1] || null,
      category_path: categoryPath,
      image_url: images[0] || '',
      images,
      variants,
    };
  }

  function extractPriceOnly(doc = document, pageUrl = window.location.href, preferredCurrency = null) {
    const primaryEls = Array.from(
      doc.querySelectorAll(
        '.x-price-primary span.ux-textspans, [data-testid="x-price-primary"] span.ux-textspans, .x-price-approx__price span.ux-textspans, .x-price-approx__price, [data-testid="x-price-approx"], #convbinPrice, #convbidPrice, #prcIsum, #mm-saleDscPrc'
      )
    );
    const texts = primaryEls.map((el) => cleanText(el.textContent)).filter(Boolean);
    const metaPrice = doc.querySelector('meta[itemprop="price"]')?.getAttribute('content');
    if (metaPrice) texts.push(metaPrice);

    let price = null;
    if (preferredCurrency) {
      for (const t of texts) {
        if (
          preferredCurrency === 'USD'
            ? isUsdCandidate(t)
            : candidateMatchesCurrency(t, preferredCurrency)
        ) {
          const p = parsePrice(t);
          if (p != null) {
            price = p;
            break;
          }
        }
      }
    }
    if (price == null) {
      for (const t of texts) {
        const p = parsePrice(t);
        if (p != null) {
          price = p;
          break;
        }
      }
    }

    const originalPriceText =
      doc.querySelector(
        '.x-price-was span.ux-textspans, .ux-textspans--STRIKETHROUGH, #orgPrc'
      )?.textContent || '';
    const originalPrice = parsePrice(originalPriceText);
    const available = !/this listing was ended|out of stock/i.test(
      doc.querySelector('.x-status-message, #vi-statusmessage-panel')?.textContent || ''
    );
    const firstImg = normalizeEbayImageUrl(
      doc.querySelector('.ux-image-carousel-item.active img, .ux-image-carousel-item img, #icImg')?.getAttribute('data-zoom-src') ||
        doc.querySelector('.ux-image-carousel-item.active img, .ux-image-carousel-item img, #icImg')?.getAttribute('src') ||
        ''
    );

    return {
      price,
      original_price: originalPrice,
      available,
      images: firstImg ? [firstImg] : [],
    };
  }

  globalNS.ebay = {
    name: 'ebay',
    label: 'eBay',
    matchesHost: (host) => /(^|\.)ebay\.(com|co\.uk|ca|de)$/i.test(host),
    isProductPage,
    findProductCards,
    extractProduct,
    extractPriceOnly,
    extractItemId,
  };
})();

