(() => {
  const globalNS = (window.LimitraAdapters = window.LimitraAdapters || {});
  const { cleanText, parsePrice, detectCurrency, extractWeightFields, uniqueStrings, parseJsonSafe, extractJsonLdProducts } =
    globalNS.utils;

  function extractAsin(url) {
    const match = String(url || '').match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i);
    return match ? match[1].toUpperCase() : null;
  }

  function isProductPage(url) {
    return Boolean(extractAsin(url));
  }

  function findProductCards(doc = document) {
    const cards = Array.from(
      doc.querySelectorAll('[data-component-type="s-search-result"][data-asin], .s-result-item[data-asin]')
    );
    const out = [];
    for (const card of cards) {
      const asin = card.getAttribute('data-asin')?.trim();
      if (!asin || asin.length !== 10) continue;
      const link = card.querySelector('h2 a, a.a-link-normal[href*="/dp/"]');
      const href = link?.getAttribute('href');
      const productUrl = href
        ? new URL(href, window.location.origin).toString()
        : `${window.location.origin}/dp/${asin}`;
      out.push({
        element: card,
        externalId: asin,
        productUrl,
        source: 'amazon',
      });
    }
    return out;
  }

  function dedupeAmazonImages(urls, limit = 10) {
    const seen = new Set();
    const out = [];
    for (const rawUrl of uniqueStrings(urls, 40)) {
      const normalized = rawUrl.replace(/\._[A-Z0-9_,]+_\./i, '._AC_SL1500_.');
      const baseKey = normalized.replace(/\._[A-Z0-9_,]+_\./i, '.');
      if (seen.has(baseKey)) continue;
      seen.add(baseKey);
      out.push(normalized);
      if (out.length >= limit) break;
    }
    return out;
  }

  function extractBalancedJson(text, keyPattern) {
    const match = text.match(keyPattern);
    if (!match) return null;
    const start = text.indexOf('{', match.index);
    if (start === -1) return null;
    let depth = 0;
    let inString = false;
    let quoteChar = '';
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (inString) {
        if (ch === quoteChar) inString = false;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = true;
        quoteChar = ch;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const raw = text.slice(start, i + 1);
          const direct = parseJsonSafe(raw);
          if (direct) return direct;
          // Convert single-quoted JS keys/values carefully only when JSON.parse fails
          const normalized = raw
            .replace(/([{,]\s*)'([^']+?)'\s*:/g, '$1"$2":')
            .replace(/:\s*'([^']*?)'(\s*[,}])/g, ':"$1"$2');
          return parseJsonSafe(normalized);
        }
      }
    }
    return null;
  }

  function extractTwisterVariants(doc, basePrice, currency, baseImages, currentAsin = null) {
    const scripts = Array.from(doc.querySelectorAll('script'));
    let dimensionValues = null;
    let asinVariationValues = null;
    let variationDisplayLabels = null;
    let dimensionsOrder = null;
    let colorImages = null;

    for (const s of scripts) {
      const text = s.textContent || '';
      if (!text.includes('dimensionValuesDisplayData') && !text.includes('colorImages')) continue;

      if (!dimensionValues && text.includes('dimensionValuesDisplayData')) {
        dimensionValues = extractBalancedJson(text, /"dimensionValuesDisplayData"\s*:/);
      }
      if (!asinVariationValues && text.includes('asinVariationValues')) {
        asinVariationValues = extractBalancedJson(text, /"asinVariationValues"\s*:/);
      }
      if (!variationDisplayLabels && text.includes('variationDisplayLabels')) {
        variationDisplayLabels = extractBalancedJson(text, /"variationDisplayLabels"\s*:/);
      }
      if (!dimensionsOrder && text.includes('"dimensions"')) {
        const dm = text.match(/"dimensions"\s*:\s*(\[[^\]]*\])/);
        if (dm) {
          const parsedDims = parseJsonSafe(dm[1]);
          if (Array.isArray(parsedDims) && parsedDims.length > 0) {
            dimensionsOrder = parsedDims;
          }
        }
      }
      if (!colorImages && text.includes('colorImages')) {
        colorImages = extractBalancedJson(text, /['"]colorImages['"]\s*:/);
      }
    }

    // Fallback DOM map of color swatch thumbnails and per-ASIN swatch prices
    const swatchColorMap = {};
    const swatchPriceMap = {};
    doc.querySelectorAll('#variation_color_name li, #twister [id*="color"] li').forEach((li) => {
      const img = li.querySelector('img');
      const colorName = cleanText(
        img?.getAttribute('alt') ||
          li.getAttribute('title')?.replace(/^Click to select\s+/i, '') ||
          ''
      );
      const src = img?.getAttribute('src') || '';
      if (colorName && src && !/transparent-pixel/i.test(src)) {
        swatchColorMap[colorName.toLowerCase()] = dedupeAmazonImages([src], 1);
      }
    });

    doc.querySelectorAll('#twister li[data-defaultasin], #twister li[data-asin], [id^="inline-twister-row-"] li[data-asin]').forEach((li) => {
      const swatchAsin = (li.getAttribute('data-defaultasin') || li.getAttribute('data-asin') || '').trim().toUpperCase();
      if (!swatchAsin) return;
      const priceTxt =
        li.querySelector('.a-price .a-offscreen, .twisterSwatchPrice, .slot-price span')?.textContent || '';
      const parsedPrice = parsePrice(priceTxt);
      if (parsedPrice != null && parsedPrice > 0) {
        swatchPriceMap[swatchAsin] = parsedPrice;
      }
    });

    const variants = [];
    const dimKeys =
      Array.isArray(dimensionsOrder) && dimensionsOrder.length > 0
        ? dimensionsOrder
        : variationDisplayLabels
          ? Object.keys(variationDisplayLabels)
          : [];
    const dimNames = dimKeys.map((k) => variationDisplayLabels?.[k] || k);
    const activeAsin = currentAsin || extractAsin(doc.location?.href || '');

    if (dimensionValues && typeof dimensionValues === 'object') {
      for (const [asin, values] of Object.entries(dimensionValues)) {
        if (!Array.isArray(values)) continue;
        const selectedOptions = {};
        values.forEach((val, idx) => {
          const key = dimNames[idx] || `Option ${idx + 1}`;
          selectedOptions[key] = cleanText(val);
        });

        const colorVal = selectedOptions.Color || selectedOptions.Colour || values[0];
        let variantImgs = [];
        if (colorImages && colorVal) {
          const exact = colorImages[colorVal];
          const ciKey = exact
            ? colorVal
            : Object.keys(colorImages).find((k) => k.toLowerCase() === String(colorVal).toLowerCase());
          if (ciKey && Array.isArray(colorImages[ciKey])) {
            variantImgs = dedupeAmazonImages(
              colorImages[ciKey].map((x) => x.hiRes || x.large || x.thumb),
              5
            );
          }
        }
        if (variantImgs.length === 0 && colorVal) {
          variantImgs = swatchColorMap[String(colorVal).toLowerCase()] || [];
        }

        const upperAsin = String(asin).toUpperCase();
        const ownSwatchPrice = swatchPriceMap[upperAsin] ?? (upperAsin === activeAsin ? basePrice : null);
        const resolvedVariantPrice = ownSwatchPrice ?? basePrice ?? null;

        variants.push({
          id: asin,
          sku: asin,
          label: Object.keys(selectedOptions).join(' / ') || 'Variant',
          value: Object.values(selectedOptions).join(' / '),
          selected_options: selectedOptions,
          price: resolvedVariantPrice,
          original_price: null,
          currency,
          available: true,
          stock: null,
          images: variantImgs.length ? variantImgs : baseImages.slice(0, 1),
          needs_price_fetch: Boolean(upperAsin !== activeAsin && ownSwatchPrice == null),
        });
      }
    }

    if (variants.length === 0) {
      // Fallback: inspect DOM swatch / dropdown options
      const swatchGroups = Array.from(doc.querySelectorAll('#twister [id^="variation_"]'));
      for (const grp of swatchGroups) {
        const label = cleanText(grp.querySelector('.a-form-label')?.textContent || 'Option').replace(/:$/, '');
        const items = Array.from(grp.querySelectorAll('li[data-defaultasin], option[value]'));
        for (const item of items) {
          const asin =
            item.getAttribute('data-defaultasin') ||
            (item.getAttribute('value') || '').split(',')[1] ||
            null;
          const val = cleanText(
            item.getAttribute('title')?.replace(/^Click to select\s+/i, '') ||
              item.textContent
          );
          if (!val || /select/i.test(val)) continue;
          const itemPriceText = item.querySelector('.a-price .a-offscreen, .twisterSwatchPrice')?.textContent;
          const parsedItemPrice = parsePrice(itemPriceText);
          variants.push({
            id: asin || `${label}-${val}`,
            sku: asin || null,
            label,
            value: val,
            selected_options: { [label]: val },
            price: parsedItemPrice ?? basePrice ?? null,
            original_price: null,
            currency,
            available: !item.classList.contains('swatchUnavailable'),
            stock: null,
            images: baseImages.slice(0, 1),
            needs_price_fetch: Boolean(asin && !parsedItemPrice),
          });
        }
      }
    }

    return variants;
  }

  function extractAmazonPrice(doc, hostname) {
    // 1. Amazon's exact hidden buybox price input for the currently loaded ASIN
    const twisterPriceEl = doc.querySelector('#twister-plus-price-data-price');
    const twisterHiddenPrice = twisterPriceEl?.getAttribute('value');
    const twisterHiddenCurr = doc.querySelector('#twister-plus-price-data-price-unit')?.getAttribute('value') || '';
    const parsedHidden = parsePrice(twisterHiddenPrice);
    if (parsedHidden) {
      const currHint =
        twisterHiddenCurr.trim() ||
        cleanText(
          doc.querySelector(
            '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen, #corePriceDisplay_desktop_feature_div .a-price-symbol, #corePrice_feature_div .a-price .a-offscreen, #corePrice_feature_div .a-price-symbol, .a-price .a-offscreen, .a-price-symbol'
          )?.textContent
        );
      return {
        price: parsedHidden,
        currency: detectCurrency(currHint, hostname),
        priceNode: twisterPriceEl,
      };
    }

    const selectors = [
      '#corePriceDisplay_desktop_feature_div .a-price.priceToPay .a-offscreen',
      '#corePriceDisplay_desktop_feature_div .apexPriceToPay .a-offscreen',
      '#corePriceDisplay_desktop_feature_div .a-price .a-offscreen',
      '#corePrice_feature_div .a-price.priceToPay .a-offscreen',
      '#corePrice_feature_div .apexPriceToPay .a-offscreen',
      '#corePrice_feature_div .a-price .a-offscreen',
      '#apex_desktop .a-price.priceToPay .a-offscreen',
      '#apex_desktop .apexPriceToPay .a-offscreen',
      '#apex_desktop .a-price .a-offscreen',
      '#desktop_buybox .a-price.priceToPay .a-offscreen',
      '#desktop_buybox .a-price .a-offscreen',
      '#buybox .a-price .a-offscreen',
      '.a-price.apexPriceToPay .a-offscreen',
      '#tp_price_block_total_price_ww .a-offscreen',
      '#usedBuySection .a-color-price',
      '#olp_feature_div .a-color-price',
      '#tmmSwatches .swatchElement.selected .a-color-price',
      '#priceblock_ourprice',
      '#priceblock_dealprice',
      '#priceblock_saleprice',
      '#price_inside_buybox',
      '#newBuyBoxPrice',
      '.a-price .a-offscreen',
    ];

    for (const sel of selectors) {
      const priceNode = doc.querySelector(sel);
      const txt = priceNode?.textContent;
      const parsed = parsePrice(txt);
      if (parsed) {
        return { price: parsed, currency: detectCurrency(txt, hostname), priceNode };
      }
    }

    // Fallback: whole + fraction spans
    const wholeNode = doc.querySelector(
      '#corePriceDisplay_desktop_feature_div .a-price-whole, #corePrice_feature_div .a-price-whole, .a-price-whole'
    );
    const priceContainer = wholeNode?.closest('.a-price');
    const whole = cleanText(wholeNode?.textContent).replace(/[^\d]/g, '');
    const frac = cleanText(
      (
        priceContainer?.querySelector('.a-price-fraction') ||
        doc.querySelector(
          '#corePriceDisplay_desktop_feature_div .a-price-fraction, #corePrice_feature_div .a-price-fraction, .a-price-fraction'
        )
      )?.textContent
    ).replace(/[^\d]/g, '');
    if (whole) {
      const combined = Number(`${whole}.${frac || '00'}`);
      if (Number.isFinite(combined) && combined > 0) {
        const sym = cleanText(
          (
            priceContainer?.querySelector('.a-price-symbol') ||
            doc.querySelector(
              '#corePriceDisplay_desktop_feature_div .a-price-symbol, #corePrice_feature_div .a-price-symbol, .a-price-symbol'
            )
          )?.textContent
        );
        return {
          price: combined,
          currency: detectCurrency(sym, hostname),
          priceNode: priceContainer || wholeNode,
        };
      }
    }

    // Fallback: embedded Amazon JSON price fields in script tags
    const scripts = Array.from(doc.querySelectorAll('script'));
    for (const s of scripts) {
      const text = s.textContent || '';
      if (!text.includes('priceAmount') && !text.includes('buyingPrice')) continue;
      const m = text.match(/"(?:priceAmount|buyingPrice)"\s*:\s*"?(\d+(?:\.\d{1,2})?)"?/);
      if (m) {
        const val = Number(m[1]);
        if (Number.isFinite(val) && val > 0) {
          const currMatch = text.match(/"(?:currencyCode|currency)"\s*:\s*"([A-Z]{3})"/i);
          const currHint =
            currMatch?.[1] ||
            cleanText(doc.querySelector('.a-price-symbol')?.textContent) ||
            '';
          return { price: val, currency: detectCurrency(currHint, hostname), priceNode: s };
        }
      }
    }

    return { price: null, currency: detectCurrency('', hostname), priceNode: null };
  }

  function detectPageCurrency(doc = document, hostname = window.location.hostname) {
    // 1) Product price element or hidden #twister-plus-price-data-price-unit
    const extracted = extractAmazonPrice(doc, hostname);
    if (extracted.price != null || extracted.priceNode) {
      return extracted.currency;
    }
    const twisterUnit = cleanText(
      doc.querySelector('#twister-plus-price-data-price-unit')?.getAttribute('value') || ''
    );
    if (twisterUnit) {
      return detectCurrency(twisterUnit, hostname);
    }

    // 2) i18n-prefs cookie on document.cookie (when doc === document)
    if (doc === document && typeof document.cookie === 'string') {
      const m = document.cookie.match(/(?:^|;\s*)i18n-prefs=([^;]+)/i);
      if (m) {
        const cookieVal = decodeURIComponent(m[1]).trim().toUpperCase();
        if (/^[A-Z]{3}$/.test(cookieVal)) return cookieVal;
        if (cookieVal) return detectCurrency(cookieVal, hostname);
      }
    }

    // 3) Amazon nav/footer currency indicator
    const icpNodes = doc.querySelectorAll(
      '#icp-touch-link-cop .icp-color-base, #icp-touch-link-cop, #icp-nav-flyout'
    );
    for (const node of icpNodes) {
      const txt = cleanText(node?.textContent || '');
      if (txt && /(?:\bNGN\b|₦|\bEUR\b|€|\bGBP\b|£|\bCAD\b|CA\$|\bUSD\b|\$)/i.test(txt)) {
        return detectCurrency(txt, hostname);
      }
    }

    // 4) Any visible search-card price symbol
    const symbols = doc.querySelectorAll('.a-price-symbol');
    for (const sym of symbols) {
      const txt = cleanText(sym?.textContent || '');
      if (txt) {
        return detectCurrency(txt, hostname);
      }
    }

    // 5) Fallback to hostname default
    return detectCurrency('', hostname);
  }

  function createNonUsdError(currency, scope = 'single') {
    const curr = String(currency || 'NON-USD').toUpperCase();
    const isBulk = scope === 'bulk';
    const message = isBulk
      ? `Blocked bulk scan: Amazon currency is ${curr} (expected USD). Verify US proxy is active and reload.`
      : `Blocked: Amazon currency is ${curr} (expected USD). Verify US proxy is active and reload.`;
    const err = new Error(message);
    err.code = 'NON_USD_CURRENCY';
    err.currency = curr;
    err.userMessage = isBulk
      ? `Blocked: Page is showing ${curr} instead of USD. Enable the US proxy in Account, reload the page, and re-run "Add All on Page".`
      : `Blocked: Page is showing ${curr} instead of USD. Ensure the US proxy is enabled in Account, reload the page, and try again.`;
    return err;
  }

  function extractOfferCondition(doc, priceNode, price, currency, products) {
    const activeOffer = priceNode?.closest('#usedBuySection, #usedAccordionRow, #newAccordionRow')
      || doc.querySelector('#desktop_buybox .a-accordion-active, #buybox .a-accordion-active');
    const explicit = activeOffer?.querySelector('[itemprop="itemCondition"], #usedBuyBoxCondition, .offer-condition')
      || (priceNode?.closest('[itemtype$="/Offer"]')?.querySelector('[itemprop="itemCondition"]'));
    const parseCondition = (value) => {
      const label = cleanText(value).replace(/^https?:\/\/schema\.org\//i, '');
      const schema = {
        NewCondition: 'New',
        UsedCondition: 'Used',
        RefurbishedCondition: 'Refurbished',
        DamagedCondition: 'Damaged',
      };
      const match = label.match(/^(?:Condition:\s*)?(New|Used|Refurbished|Renewed|Collectible|Open Box|Like New|Very Good|Good|Acceptable)(?:\s*[:\u2013\u2014-]\s*(Like New|Very Good|Good|Acceptable|Open Box))?$/i);
      return Object.hasOwn(schema, label) ? schema[label] : match ? [match[1], match[2]].filter(Boolean).join(' - ') : null;
    };
    const label = parseCondition(explicit?.getAttribute('content') || explicit?.getAttribute('href') || explicit?.textContent)
      || parseCondition(activeOffer?.querySelector('.a-accordion-row-title, .a-accordion-row .a-text-bold')?.textContent);
    if (label) return label;
    if (activeOffer?.matches('#usedBuySection, #usedAccordionRow')) return 'Used';
    if (activeOffer?.matches('#newAccordionRow') || priceNode?.id === 'newBuyBoxPrice') return 'New';

    if (!price) return null;
    const offers = products.flatMap((product) => [].concat(product.offers || []))
      .filter((offer) => Number(offer?.price) === price && (!offer.priceCurrency || offer.priceCurrency === currency));
    const conditions = new Set(offers.map((offer) => parseCondition(offer.itemCondition)));
    return conditions.size === 1 ? [...conditions][0] : null;
  }

  function extractProduct(doc = document, pageUrl = window.location.href, options = {}) {
    const requireUsd = options?.requireUsd !== false;
    const asin =
      extractAsin(pageUrl) ||
      doc.querySelector('#ASIN')?.value ||
      doc.querySelector('[data-asin]')?.getAttribute('data-asin');
    if (!asin) return null;

    const hostname = (() => {
      try {
        return new URL(pageUrl, window.location.origin).hostname || window.location.hostname;
      } catch {
        return window.location.hostname;
      }
    })();

    const { price, currency, priceNode } = extractAmazonPrice(doc, hostname);
    const detectedCurrency = price != null ? currency : detectPageCurrency(doc, hostname);
    if (requireUsd && detectedCurrency !== 'USD') {
      throw createNonUsdError(detectedCurrency, 'single');
    }

    const title = cleanText(doc.querySelector('#productTitle, #title')?.textContent);
    const brand = cleanText(
      doc.querySelector('#bylineInfo')?.textContent?.replace(/^(Visit the|Brand:)\s*/i, '').replace(/\s*Store$/i, '')
    );

    const structuredProducts = extractJsonLdProducts(doc);
    const condition = extractOfferCondition(doc, priceNode, price, detectedCurrency, structuredProducts);
    const originalPriceText =
      doc.querySelector('#corePriceDisplay_desktop_feature_div [data-a-strike="true"] .a-offscreen')?.textContent ||
      doc.querySelector('.basisPrice .a-offscreen')?.textContent ||
      '';
    const originalPrice = parsePrice(originalPriceText);

    const shippingText = cleanText(
      doc.querySelector('#mir-layout-DELIVERY_BLOCK, #deliveryBlockMessage')?.textContent
    );
    const shippingPrice = /free/i.test(shippingText) ? 0 : parsePrice(shippingText);

    const bullets = Array.from(doc.querySelectorAll('#feature-bullets li span.a-list-item'))
      .map((el) => cleanText(el.textContent))
      .filter((t) => t && !/make sure this fits/i.test(t));

    const description =
      cleanText(doc.querySelector('#productDescription p, #productDescription')?.textContent) ||
      bullets.join(' ');

    const specs = [];
    const specRows = Array.from(
      doc.querySelectorAll('#productDetails_techSpec_section_1 tr, #productDetails_techSpec_section_2 tr, #productDetails_detailBullets_sections1 tr, #prodDetails tr, #productOverview_feature_div tr, #detailBullets_feature_div li, #detailBulletsWrapper_feature_div li, #productFactsDesktop_feature_div .product-facts-detail')
    );
    for (const row of specRows) {
      const cells = row.querySelectorAll('td, .a-col-left, .a-col-right');
      const th = row.querySelector('th, .a-text-bold') || cells[0];
      const td = row.querySelector('th') ? cells[0] : cells[1];
      const name = cleanText(th?.textContent).replace(/[:\u200F\u200E]/g, '');
      const value = cleanText(td?.textContent ?? (th ? row.textContent.trim().slice(th.textContent.trim().length).replace(/^[:\s\u200F\u200E]+/, '') : '')).replace(/[\u200F\u200E]/g, '');
      if (!name || !value || name.length > 80) continue;
      if (!/customer reviews|best sellers rank|asin/i.test(name)) {
        specs.push({ name, value });
      }
    }

    if (condition) specs.unshift({ name: 'Condition', value: condition });

    const imageCandidates = [];
    const mainImg = doc.querySelector('#landingImage, #imgBlkFront');
    if (mainImg) {
      let bestMain = mainImg.getAttribute('data-old-hires');
      if (!bestMain) {
        const dynRaw = mainImg.getAttribute('data-a-dynamic-image');
        const dynObj = dynRaw ? parseJsonSafe(dynRaw) : null;
        if (dynObj && typeof dynObj === 'object') {
          bestMain = Object.entries(dynObj).sort(
            (a, b) => ((b[1]?.[0] || 0) * (b[1]?.[1] || 0)) - ((a[1]?.[0] || 0) * (a[1]?.[1] || 0))
          )[0]?.[0];
        }
      }
      if (bestMain || mainImg.getAttribute('src')) {
        imageCandidates.push(bestMain || mainImg.getAttribute('src'));
      }
    }

    // Prefer embedded hi-res gallery JSON (ImageBlockATF / colorImages)
    const imgScripts = Array.from(doc.querySelectorAll('script'));
    for (const s of imgScripts) {
      const text = s.textContent || '';
      if (!text.includes('colorImages')) continue;
      const hiResMatches = text.matchAll(/"hiRes"\s*:\s*"(https:[^"]+)"/g);
      for (const m of hiResMatches) imageCandidates.push(m[1]);
      const largeMatches = text.matchAll(/"large"\s*:\s*"(https:[^"]+)"/g);
      for (const m of largeMatches) imageCandidates.push(m[1]);
    }

    doc.querySelectorAll('#altImages li.imageThumbnail img, #altImages img').forEach((img) => {
      const src = img.getAttribute('src') || '';
      if (src && !/play-icon|360|overlay|transparent-pixel/i.test(src)) {
        imageCandidates.push(src.replace(/\._[A-Z0-9_,]+_\./i, '._AC_SL1500_.'));
      }
    });

    // Deduplicate by Amazon base image ID (ignoring size/crop suffixes like ._AC_SX425_.)
    const seenBaseIds = new Set();
    const images = [];
    for (const rawUrl of uniqueStrings(imageCandidates, 40)) {
      const normalized = rawUrl.replace(/\._[A-Z0-9_,]+_\./i, '._AC_SL1500_.');
      const baseKey = normalized.replace(/\._[A-Z0-9_,]+_\./i, '.');
      if (seenBaseIds.has(baseKey)) continue;
      seenBaseIds.add(baseKey);
      images.push(normalized);
      if (images.length >= 10) break;
    }

    const categoryPath = Array.from(doc.querySelectorAll('#wayfinding-breadcrumbs_feature_div a'))
      .map((a) => cleanText(a.textContent))
      .filter(Boolean);

    const availText = cleanText(doc.querySelector('#availability')?.textContent);
    const available = !/currently unavailable|out of stock/i.test(availText);

    const ratingText = cleanText(doc.querySelector('#acrPopover')?.getAttribute('title') || '');
    const ratingMatch = ratingText.match(/([\d.]+)\s*out of/i);
    const reviewText = cleanText(doc.querySelector('#acrCustomerReviewText')?.textContent || '');
    const reviewMatch = reviewText.replace(/,/g, '').match(/(\d+)/);

    const variants = extractTwisterVariants(doc, price, detectedCurrency, images, asin);

    return {
      source: 'amazon',
      external_product_id: asin,
      product_url: `${window.location.origin}/dp/${asin}`,
      title: title || `Amazon Product ${asin}`,
      brand: brand || null,
      description,
      bullet_points: bullets,
      specifications: specs.slice(0, 12),
      price,
      original_price: originalPrice,
      currency: detectedCurrency,
      shipping_price: shippingPrice,
      ...extractWeightFields(specs, pageUrl, structuredProducts.find((entry) => entry.weight)?.weight),
      available,
      rating: ratingMatch ? Number(ratingMatch[1]) : null,
      review_count: reviewMatch ? Number(reviewMatch[1]) : null,
      category: categoryPath[categoryPath.length - 1] || null,
      category_path: categoryPath,
      image_url: images[0] || '',
      images,
      variants,
    };
  }

  function extractPriceOnly(doc = document, pageUrl = window.location.href) {
    const requestedAsin = extractAsin(pageUrl);
    const loadedAsin = (
      doc.querySelector('#ASIN')?.value ||
      doc.querySelector('input[name="ASIN"]')?.value ||
      ''
    )
      .trim()
      .toUpperCase();

    // Detect Amazon CAPTCHA / robot check page or redirect to a different ASIN
    if (doc.querySelector('form[action*="/errors/validateCaptcha"]')) {
      return { price: null, blocked: true };
    }
    if (requestedAsin && loadedAsin && loadedAsin !== requestedAsin) {
      return { price: null, redirected: true, loadedAsin };
    }

    const { price } = extractAmazonPrice(doc, window.location.hostname);
    const originalPriceText =
      doc.querySelector('#corePriceDisplay_desktop_feature_div [data-a-strike="true"] .a-offscreen')?.textContent ||
      doc.querySelector('.basisPrice .a-offscreen')?.textContent ||
      '';
    const originalPrice = parsePrice(originalPriceText);
    const availText = cleanText(doc.querySelector('#availability')?.textContent);
    const available = !/currently unavailable|out of stock/i.test(availText);
    const mainImg = doc.querySelector('#landingImage, #imgBlkFront');
    const imgSrc = mainImg?.getAttribute('data-old-hires') || mainImg?.getAttribute('src') || '';

    return {
      price,
      original_price: originalPrice,
      available,
      images: imgSrc ? [imgSrc.replace(/\._[A-Z0-9_,]+_\./i, '._AC_SL1500_.')] : [],
    };
  }

  function getTwisterContext(doc = document) {
    let parentAsin = '';
    let rid = '';
    const scripts = Array.from(doc.querySelectorAll('script'));
    for (const s of scripts) {
      const text = s.textContent || '';
      if (!parentAsin && text.includes('parentAsin')) {
        const m = text.match(/"parentAsin"\s*:\s*"([A-Z0-9]{10})"/);
        if (m) parentAsin = m[1];
      }
      if (!rid && (text.includes('requestId') || text.includes('rid='))) {
        const m =
          text.match(/"requestId"\s*:\s*"([A-Z0-9]{10,30})"/) ||
          text.match(/rid=([A-Z0-9]{10,30})/);
        if (m) rid = m[1];
      }
      if (parentAsin && rid) break;
    }
    if (!parentAsin) {
      parentAsin = (
        doc.querySelector('#ASIN')?.value ||
        extractAsin(doc.location?.href || window.location.href) ||
        ''
      )
        .trim()
        .toUpperCase();
    }
    let sid = '';
    try {
      const cookieMatch = String(doc.cookie || '').match(/(?:^|;\s*)session-id=([^;]+)/);
      if (cookieMatch) sid = decodeURIComponent(cookieMatch[1]);
    } catch {
      // ignore
    }
    return { parentAsin, rid, sid };
  }

  function extractPriceFromAjaxPayload(rawText, requestedAsin = null) {
    if (!rawText) return { price: null };
    if (/validateCaptcha|Type the characters you see in this image/i.test(rawText)) {
      return { price: null, blocked: true };
    }

    // Amazon /gp/twister/ajaxv2 returns "&&&"-delimited JSON feature chunks
    let htmlChunks = [];
    if (rawText.includes('&&&')) {
      const parts = rawText.split('&&&');
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        const obj = parseJsonSafe(trimmed);
        if (!obj || typeof obj !== 'object') continue;
        const val = obj.Value || obj.value;
        if (val && typeof val === 'object' && val.content && typeof val.content === 'object') {
          for (const v of Object.values(val.content)) {
            if (typeof v === 'string' && v.trim()) htmlChunks.push(v);
          }
        } else if (typeof val === 'string' && val.trim()) {
          htmlChunks.push(val);
        }
      }
    }

    const combinedHtml = htmlChunks.length > 0 ? htmlChunks.join('\n') : rawText;

    // Check if the fragment explicitly reports a different loaded ASIN
    if (requestedAsin) {
      const asinMatch = combinedHtml.match(/id=["']ASIN["'][^>]*value=["']([A-Z0-9]{10})["']/i);
      if (asinMatch && asinMatch[1].toUpperCase() !== String(requestedAsin).toUpperCase()) {
        return { price: null, redirected: true, loadedAsin: asinMatch[1].toUpperCase() };
      }
    }

    const parser = new DOMParser();
    const fragDoc = parser.parseFromString(combinedHtml, 'text/html');
    let { price } = extractAmazonPrice(fragDoc, window.location.hostname);

    if (price == null) {
      // Direct regex sweep over unescaped fragment text (catches JSON-embedded prices)
      const unescaped = rawText.replace(/\\"/g, '"').replace(/\\\//g, '/');
      const hiddenMatch =
        unescaped.match(/id="twister-plus-price-data-price"[^>]*value="([\d.,]+)"/i) ||
        unescaped.match(/value="([\d.,]+)"[^>]*id="twister-plus-price-data-price"/i) ||
        unescaped.match(/"priceAmount"\s*:\s*"?([\d.]+)"?/i) ||
        unescaped.match(/priceToPay[\s\S]{0,400}?a-offscreen[^>]*>\s*\$?([\d,]+\.\d{2})/i);
      if (hiddenMatch) {
        price = parsePrice(hiddenMatch[1]);
      }
    }

    const originalPriceText =
      fragDoc.querySelector('[data-a-strike="true"] .a-offscreen, .basisPrice .a-offscreen')?.textContent || '';
    const originalPrice = parsePrice(originalPriceText);
    const availText = cleanText(fragDoc.querySelector('#availability')?.textContent || '');
    const available = availText ? !/currently unavailable|out of stock/i.test(availText) : true;

    return {
      price,
      original_price: originalPrice,
      available,
      images: [],
    };
  }

  function extractPriceFromAodPayload(rawText) {
    if (!rawText) return { price: null, noOffer: true, snippet: 'Empty response body' };
    if (/validateCaptcha|Type the characters you see in this image/i.test(rawText)) {
      return { price: null, blocked: true };
    }

    const parser = new DOMParser();
    const doc = parser.parseFromString(rawText, 'text/html');

    const selectors = [
      '#aod-pinned-offer .a-price .a-offscreen',
      '#aod-price-0 .a-offscreen',
      '#aod-pinned-offer .a-offscreen',
      '#aod-offer-list #aod-offer .a-price .a-offscreen',
      '#aod-price-1 .a-offscreen',
      '.aod-offer-price .a-offscreen',
      '.a-price.priceToPay .a-offscreen',
      '.a-price .a-offscreen',
    ];

    let price = null;
    for (const sel of selectors) {
      const txt = doc.querySelector(sel)?.textContent;
      const parsed = parsePrice(txt);
      if (parsed != null && parsed > 0) {
        price = parsed;
        break;
      }
    }

    if (price == null) {
      const whole = cleanText(
        doc.querySelector('#aod-pinned-offer .a-price-whole, #aod-offer-list .a-price-whole, .a-price-whole')?.textContent
      ).replace(/[^\d]/g, '');
      const frac = cleanText(
        doc.querySelector('#aod-pinned-offer .a-price-fraction, #aod-offer-list .a-price-fraction, .a-price-fraction')?.textContent
      ).replace(/[^\d]/g, '');
      if (whole) {
        const combined = Number(`${whole}.${frac || '00'}`);
        if (Number.isFinite(combined) && combined > 0) price = combined;
      }
    }

    if (price == null) {
      const isAodFragment = /id=["']aod-|all-offers-display|aod-offer/i.test(rawText);
      const textSnippet = cleanText(doc.body?.textContent || rawText).slice(0, 180);
      return { price: null, noOffer: isAodFragment, snippet: textSnippet };
    }

    const origText = doc.querySelector('#aod-pinned-offer [data-a-strike="true"] .a-offscreen, .basisPrice .a-offscreen')?.textContent || '';
    return {
      price,
      original_price: parsePrice(origText),
      available: true,
      images: [],
    };
  }

  globalNS.amazon = {
    name: 'amazon',
    label: 'Amazon',
    matchesHost: (host) => /(^|\.)amazon\.(com|co\.uk|ca|de|fr)$/i.test(host),
    isProductPage,
    findProductCards,
    detectPageCurrency,
    createNonUsdError,
    extractProduct,
    extractPriceOnly,
    getTwisterContext,
    extractPriceFromAjaxPayload,
    extractPriceFromAodPayload,
  };
})();

