(() => {
  const globalNS = (window.LimitraAdapters = window.LimitraAdapters || {});
  const {
    cleanText,
    parsePrice,
    detectCurrency,
    uniqueStrings,
    parseJsonSafe,
    extractJsonLdProducts,
    extractWeightFields,
    labeledWeightSpecs,
  } = globalNS.utils;

  function resolveWalmartProductUrl(href, itemId) {
    if (href) {
      try {
        const parsed = new URL(href, window.location.origin);
        if (parsed.pathname.includes('/sp/track')) {
          const rd =
            parsed.searchParams.get('rd') ||
            parsed.searchParams.get('url') ||
            parsed.searchParams.get('adUrl');
          if (rd) {
            const decoded = decodeURIComponent(rd);
            if (decoded.includes('/ip/')) {
              return decoded.split('?')[0];
            }
          }
        }
        if (parsed.pathname.includes('/ip/')) {
          return `${parsed.origin}${parsed.pathname}`;
        }
      } catch {
        // fall back below
      }
    }
    return itemId ? `${window.location.origin}/ip/${itemId}` : null;
  }

  function extractItemId(url) {
    const raw = String(url || '');
    const match = raw.match(/\/ip\/(?:[^/?#]+\/)?(\d{5,15})/i);
    if (match) return match[1];
    try {
      const parsed = new URL(raw, window.location.origin);
      const rd = parsed.searchParams.get('rd') || parsed.searchParams.get('url');
      if (rd) {
        const inner = decodeURIComponent(rd).match(/\/ip\/(?:[^/?#]+\/)?(\d{5,15})/i);
        if (inner) return inner[1];
      }
    } catch {
      // ignore
    }
    return null;
  }

  function isProductPage(url) {
    return Boolean(extractItemId(url));
  }

  function findProductCards(doc = document) {
    const cards = Array.from(
      doc.querySelectorAll(
        '[data-item-id], [data-testid="list-view"] > div, [data-testid="item-stack"] > div, [data-dca-type="product-card"], div[role="group"]:has(a[href*="/ip/"]), div[role="group"]:has(a[href*="/sp/track"])'
      )
    );
    const out = [];
    const seenElements = new Set();

    for (const card of cards) {
      // Skip nested wrappers if an ancestor/descendant already owns this card
      if (seenElements.has(card)) continue;
      if (card.parentElement?.closest('[data-item-id]')) continue;

      const link = card.querySelector('a[href*="/ip/"], a[href*="/sp/track"], a[link-identifier]');
      const href = link?.getAttribute('href') || '';
      const itemId = card.getAttribute('data-item-id') || extractItemId(href);
      const productUrl = resolveWalmartProductUrl(href, itemId);
      if (!itemId || !productUrl) continue;

      seenElements.add(card);
      out.push({
        element: card,
        externalId: String(itemId),
        productUrl,
        source: 'walmart',
      });
    }
    return out;
  }

  function findProductNode(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 6) return null;
    if (
      (obj.usItemId || obj.canonicalUrl) &&
      (obj.priceInfo || obj.variantsMap || obj.variantCriteria || obj.imageInfo)
    ) {
      return obj;
    }
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const found = findProductNode(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    for (const key of ['product', 'data', 'initialData', 'pageProps', 'item', 'contentLayout']) {
      if (obj[key] && typeof obj[key] === 'object') {
        const found = findProductNode(obj[key], depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  function extractFromNextData(doc) {
    const script = doc.querySelector('script#__NEXT_DATA__');
    if (!script) return null;
    const json = parseJsonSafe(script.textContent || '');
    if (!json) return null;
    const product = (
      json?.props?.pageProps?.initialData?.data?.product ||
      json?.props?.pageProps?.initialData?.product ||
      json?.props?.pageProps?.product ||
      findProductNode(json?.props?.pageProps) ||
      null
    );
    return product ? { ...product, idml: json?.props?.pageProps?.initialData?.data?.idml ?? product.idml } : null;
  }

  function extractWalmartPrice(priceObj, field = 'current') {
    if (priceObj == null) return null;
    if (typeof priceObj === 'number' || typeof priceObj === 'string') {
      return parsePrice(priceObj);
    }
    if (typeof priceObj !== 'object') return null;

    const candidates =
      field === 'was'
        ? [
            priceObj.wasPrice?.price,
            priceObj.wasPrice?.priceString,
            priceObj.wasPrice?.value,
            priceObj.comparisonPrice?.price,
            priceObj.comparisonPrice?.priceString,
          ]
        : [
            priceObj.currentPrice?.price,
            priceObj.currentPrice?.priceString,
            priceObj.currentPrice?.value,
            priceObj.price,
            priceObj.priceString,
            priceObj.linePrice,
            priceObj.minPrice?.price,
            priceObj.priceRange?.minPrice?.price,
            priceObj.priceRange?.minPrice?.priceString,
            priceObj.priceDisplayCodes?.finalCostByWeight,
          ];

    for (const c of candidates) {
      const parsed = parsePrice(c);
      if (parsed != null && parsed > 0) return parsed;
    }
    return null;
  }

  function prettifyCriterionKey(rawKey) {
    return cleanText(String(rawKey || '').replace(/^actual_/i, '').replace(/[_-]+/g, ' '))
      .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }

  function buildWalmartCriteriaLookups(productData) {
    const criterionById = {};
    const byProductId = {};
    const criteriaList = Array.isArray(productData?.variantCriteria)
      ? productData.variantCriteria
      : [];

    const registerProductMapping = (rawPid, groupName, valName, entryImages) => {
      const pid = String(rawPid || '').trim();
      if (!pid) return;
      if (!byProductId[pid]) byProductId[pid] = { selected: {}, images: [] };
      if (valName) byProductId[pid].selected[groupName] = valName;
      if (entryImages.length) byProductId[pid].images.push(...entryImages);
    };

    for (const group of criteriaList) {
      if (!group || typeof group !== 'object') continue;
      const groupName =
        cleanText(group.name || group.displayName || prettifyCriterionKey(group.type || group.id || 'Option')) ||
        'Option';
      const groupType = cleanText(group.type || group.id || '');
      const list = Array.isArray(group.variantList)
        ? group.variantList
        : Array.isArray(group.variants)
          ? group.variants
          : [];

      // Some Walmart schemas put options directly on variantCriteria items ({ name, selectedOption, usItemId })
      if (list.length === 0 && (group.usItemId || group.productId || group.id)) {
        const directVal = cleanText(group.selectedOption || group.value || group.displayName || '');
        if (directVal) {
          registerProductMapping(group.usItemId || group.productId || group.id, groupName, directVal, []);
        }
        continue;
      }

      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const valName = cleanText(entry.name || entry.displayName || entry.value || entry.label || '');
        const entryImages = uniqueStrings(
          [
            ...(Array.isArray(entry.images)
              ? entry.images.map((img) => (typeof img === 'string' ? img : img?.url))
              : []),
            entry.swatchImageUrl,
            entry.thumbnailUrl,
            entry.imageUrl,
          ],
          3
        );

        if (valName) {
          const meta = { groupName, valueName: valName, images: entryImages };
          const idCandidates = [
            entry.id,
            entry.criteriaId,
            groupType && entry.id != null ? `${groupType}-${entry.id}` : null,
            groupType && entry.rank != null ? `${groupType}-${entry.rank}` : null,
          ].filter((x) => x != null && String(x).trim() !== '');
          for (const cid of idCandidates) {
            criterionById[String(cid)] = meta;
          }
        }

        const prodIds = [
          ...(Array.isArray(entry.products) ? entry.products : []),
          ...(Array.isArray(entry.productIds) ? entry.productIds : []),
          entry.usItemId,
          entry.productId,
          entry.selectedProduct?.id,
          entry.selectedProduct?.usItemId,
        ];
        for (const rawPid of prodIds) {
          registerProductMapping(rawPid, groupName, valName, entryImages);
        }
      }
    }

    return { criterionById, byProductId };
  }

  function extractDomWalmartVariants(doc, currency, baseImages, basePrice) {
    const variants = [];
    const groups = Array.from(
      doc.querySelectorAll('[data-testid="variant-group"], [data-testid*="variant-selector"]')
    );
    const seen = new Set();

    for (const grp of groups) {
      const label =
        cleanText(
          grp.querySelector('span, label, h3, [data-testid*="label"]')?.textContent || 'Option'
        ).replace(/:.*$/, '') || 'Option';
      const buttons = Array.from(grp.querySelectorAll('button[aria-label], a[href*="/ip/"]'));
      for (const btn of buttons) {
        const rawText = cleanText(btn.getAttribute('aria-label') || btn.textContent || '');
        const val = cleanText(
          rawText
            .replace(/^selected\s+/i, '')
            .replace(/,\s*\$[\d,.]+.*$/i, '')
            .replace(/,\s*(?:out of stock|unavailable).*$/i, '')
        );
        if (!val || seen.has(`${label}:${val}`.toLowerCase())) continue;
        seen.add(`${label}:${val}`.toLowerCase());

        const href = btn.getAttribute('href') || '';
        const varId = extractItemId(href) || btn.getAttribute('data-item-id') || `${label}-${val}`;
        const inlinePrice = parsePrice(rawText.match(/\$[\d,.]+/)?.[0] || '');
        const imgUrl = btn.querySelector('img')?.getAttribute('src') || '';

        variants.push({
          id: String(varId),
          sku: String(varId),
          label,
          value: val,
          selected_options: { [label]: val },
          price: inlinePrice ?? basePrice ?? null,
          original_price: null,
          currency,
          available: !/out of stock|unavailable/i.test(rawText) && !btn.disabled,
          stock: null,
          images: imgUrl ? uniqueStrings([imgUrl], 2) : baseImages.slice(0, 1),
          needs_price_fetch: Boolean(inlinePrice == null && /^\d{5,15}$/.test(String(varId))),
        });
      }
    }

    if (variants.length > 0) return variants;

    const ldProducts = extractJsonLdProducts(doc);
    for (const prod of ldProducts) {
      const hasVariants = Array.isArray(prod.hasVariant) ? prod.hasVariant : [];
      for (const hv of hasVariants) {
        if (!hv || typeof hv !== 'object') continue;
        const val = cleanText(hv.name || hv.sku || '');
        if (!val) continue;
        const offer = Array.isArray(hv.offers) ? hv.offers[0] : hv.offers;
        const ownPrice = parsePrice(offer?.price);
        variants.push({
          id: String(hv.sku || val),
          sku: String(hv.sku || val),
          label: 'Option',
          value: val,
          selected_options: { Option: val },
          price: ownPrice ?? basePrice ?? null,
          original_price: null,
          currency: offer?.priceCurrency || currency,
          available: !/OutOfStock/i.test(String(offer?.availability || '')),
          stock: null,
          images: hv.image
            ? uniqueStrings(Array.isArray(hv.image) ? hv.image : [hv.image], 2)
            : baseImages.slice(0, 1),
          needs_price_fetch: Boolean(ownPrice == null && /^\d{5,15}$/.test(String(hv.sku || ''))),
        });
      }
    }

    return variants;
  }

  function extractProduct(doc = document, pageUrl = window.location.href) {
    const itemId = extractItemId(pageUrl);
    if (!itemId) return null;

    const productData = extractFromNextData(doc);
    if (productData) {
      const priceInfo = productData.priceInfo || {};
      const price = extractWalmartPrice(priceInfo, 'current');
      const originalPrice = extractWalmartPrice(priceInfo, 'was');
      const currency = priceInfo.currentPrice?.currencyUnit || 'USD';
      const activeItemId = String(productData.usItemId || itemId);

      const images = uniqueStrings(
        (productData.imageInfo?.allImages || []).map((img) => img?.url),
        10
      );

      const { criterionById, byProductId } = buildWalmartCriteriaLookups(productData);
      const sortedCriterionIds = Object.keys(criterionById).sort((a, b) => b.length - a.length);
      const variantsMap = productData.variantsMap || {};
      const variants = Object.entries(variantsMap).map(([mapKey, v]) => {
        const vid = String(v.usItemId || v.id || '');
        const selected = {};
        const varImages = [];

        // 1. Check direct attribute arrays on the variant object
        const rawSelected = [
          ...(Array.isArray(v.variantCriteria) ? v.variantCriteria : []),
          ...(Array.isArray(v.selectedVariants) ? v.selectedVariants : []),
          ...(Array.isArray(v.variants) ? v.variants : []),
          ...(Array.isArray(v.criteria) ? v.criteria : []),
        ];

        for (const sv of rawSelected) {
          if (sv && typeof sv === 'object' && sv.name && (sv.value || sv.displayName)) {
            selected[cleanText(sv.name)] = cleanText(sv.value || sv.displayName);
          } else if (typeof sv === 'string' || typeof sv === 'number') {
            const key = String(sv);
            const meta = criterionById[key];
            if (meta) {
              selected[meta.groupName] = meta.valueName;
              if (meta.images.length) varImages.push(...meta.images);
            } else if (key.includes('-') && !/^\d+$/.test(key)) {
              const dashIdx = key.indexOf('-');
              const kPart = prettifyCriterionKey(key.slice(0, dashIdx));
              const vPart = prettifyCriterionKey(key.slice(dashIdx + 1));
              if (kPart && vPart && !/^\d+$/.test(vPart)) selected[kPart] = vPart;
            }
          }
        }

        // 2. Check productData.variantCriteria[].variantList[].products using v.id, v.usItemId, v.productId, and mapKey
        if (Object.keys(selected).length === 0) {
          const lookupIds = [v.id, v.usItemId, v.productId, mapKey]
            .filter((x) => x != null && String(x).trim() !== '')
            .map((x) => String(x).trim());
          for (const lid of lookupIds) {
            if (byProductId[lid] && Object.keys(byProductId[lid].selected).length > 0) {
              Object.assign(selected, byProductId[lid].selected);
              if (byProductId[lid].images.length) varImages.push(...byProductId[lid].images);
              break;
            }
          }
        }

        // 3. Parse the variantsMap key itself (e.g. "actual_color-0_size-2" or "color-red|size-large")
        if (Object.keys(selected).length === 0 && mapKey && !/^\d+$/.test(String(mapKey))) {
          let remainingKey = String(mapKey);
          for (const cid of sortedCriterionIds) {
            if (remainingKey.includes(cid)) {
              const meta = criterionById[cid];
              if (meta && !selected[meta.groupName]) {
                selected[meta.groupName] = meta.valueName;
                if (meta.images.length) varImages.push(...meta.images);
              }
              remainingKey = remainingKey.replace(cid, '');
            }
          }
        }

        // 4. Fallback to variant-specific name/title if different from parent product title
        if (Object.keys(selected).length === 0 && v.name && cleanText(v.name) !== cleanText(productData.name)) {
          selected.Option = cleanText(v.name);
        }

        const directImgs = uniqueStrings(
          [
            ...(Array.isArray(v.imageInfo?.allImages) ? v.imageInfo.allImages.map((i) => i?.url) : []),
            v.imageInfo?.thumbnailUrl,
            ...varImages,
          ],
          3
        );

        const ownPrice = extractWalmartPrice(v.priceInfo, 'current');
        const resolvedVarPrice = ownPrice ?? price;
        const ownWasPrice = extractWalmartPrice(v.priceInfo, 'was');

        return {
          id: vid,
          sku: vid,
          label: Object.keys(selected).join(' / ') || 'Option',
          value: Object.values(selected).join(' / ') || vid,
          selected_options: selected,
          price: resolvedVarPrice,
          original_price: ownWasPrice,
          currency,
          available: v.availabilityStatus !== 'OUT_OF_STOCK',
          stock: null,
          images: directImgs.length > 0 ? directImgs : images.slice(0, 1),
          needs_price_fetch: Boolean(ownPrice == null && vid && vid !== activeItemId && /^\d{5,15}$/.test(vid)),
        };
      });

      const specs = (productData.idml?.specifications || []).map((s) => ({
        name: cleanText(s?.name),
        value: cleanText(s?.value),
      }));

      const descriptionDoc = new DOMParser().parseFromString(productData.idml?.longDescription || '', 'text/html');
      const descriptionSpecs = Array.from(descriptionDoc.querySelectorAll('li, p')).flatMap((entry) => labeledWeightSpecs(cleanText(entry.textContent)));
      const categoryPath = (productData.category?.path || []).map((c) => cleanText(c.name)).filter(Boolean);

      return {
        source: 'walmart',
        external_product_id: activeItemId,
        product_url: `${window.location.origin}/ip/${itemId}`,
        title: cleanText(productData.name) || `Walmart Product ${itemId}`,
        brand: cleanText(productData.brand) || null,
        description: cleanText(productData.shortDescription || productData.detailedDescription || ''),
        bullet_points: [],
        specifications: specs.filter((s) => s.name && s.value).slice(0, 12),
        price,
        original_price: originalPrice,
        currency,
        shipping_price: null,
        ...extractWeightFields([...specs, ...descriptionSpecs], pageUrl, extractJsonLdProducts(doc).find((entry) => entry.weight)?.weight),
        available: productData.availabilityStatus !== 'OUT_OF_STOCK',
        rating: productData.averageRating ? Number(productData.averageRating) : null,
        review_count: productData.numberOfReviews ? Number(productData.numberOfReviews) : null,
        category: categoryPath[categoryPath.length - 1] || null,
        category_path: categoryPath,
        image_url: images[0] || '',
        images,
        variants,
      };
    }

    // DOM fallback
    const title = cleanText(doc.querySelector('h1[itemprop="name"], h1')?.textContent);
    const priceText = doc.querySelector('[itemprop="price"], [data-testid="price-wrap"]')?.textContent || '';
    const currency = detectCurrency(priceText, window.location.hostname);
    const price = parsePrice(priceText);
    const images = uniqueStrings(
      Array.from(doc.querySelectorAll('[data-testid="media-thumbnail"] img, img[data-testid="hero-image"]')).map(
        (img) => img.getAttribute('src')
      ),
      10
    );
    const domVariants = extractDomWalmartVariants(doc, currency, images, price);

    return {
      source: 'walmart',
      external_product_id: itemId,
      product_url: `${window.location.origin}/ip/${itemId}`,
      title: title || `Walmart Product ${itemId}`,
      brand: null,
      description: cleanText(doc.querySelector('meta[name="description"]')?.getAttribute('content')),
      bullet_points: [],
      specifications: [],
      price,
      original_price: null,
      currency,
      shipping_price: null,
      ...extractWeightFields(Array.from(doc.querySelectorAll('main li')).flatMap((entry) => labeledWeightSpecs(cleanText(entry.textContent))), pageUrl, extractJsonLdProducts(doc).find((entry) => entry.weight)?.weight),
      available: true,
      category: null,
      category_path: [],
      image_url: images[0] || '',
      images,
      variants: domVariants,
    };
  }

  function extractPriceOnly(doc = document, pageUrl = window.location.href) {
    const bodyText = cleanText(doc.title || '') + ' ' + cleanText(doc.querySelector('h1')?.textContent || '');
    if (doc.querySelector('#px-captcha') || /robot or human\?|verify your identity/i.test(bodyText)) {
      return { price: null, blocked: true };
    }

    const requestedId = extractItemId(pageUrl);
    const productData = extractFromNextData(doc);
    if (productData) {
      const loadedId = productData.usItemId ? String(productData.usItemId) : null;
      if (requestedId && loadedId && loadedId !== String(requestedId)) {
        // Check if the requested variant exists in the loaded product's variantsMap with its own price
        const matchVar = Object.values(productData.variantsMap || {}).find(
          (v) => String(v?.usItemId || v?.id || '') === String(requestedId)
        );
        const matchPrice = matchVar ? extractWalmartPrice(matchVar.priceInfo, 'current') : null;
        if (matchPrice != null) {
          return {
            price: matchPrice,
            original_price: extractWalmartPrice(matchVar.priceInfo, 'was'),
            available: matchVar.availabilityStatus !== 'OUT_OF_STOCK',
            images: uniqueStrings((matchVar.imageInfo?.allImages || []).map((i) => i?.url), 2),
          };
        }
        return { price: null, redirected: true, loadedId };
      }

      return {
        price: extractWalmartPrice(productData.priceInfo, 'current'),
        original_price: extractWalmartPrice(productData.priceInfo, 'was'),
        available: productData.availabilityStatus !== 'OUT_OF_STOCK',
        images: uniqueStrings((productData.imageInfo?.allImages || []).map((i) => i?.url), 2),
      };
    }

    const priceText = doc.querySelector('[itemprop="price"], [data-testid="price-wrap"]')?.textContent || '';
    return {
      price: parsePrice(priceText),
      original_price: null,
      available: !/out of stock/i.test(doc.querySelector('[data-testid="add-to-cart-section"]')?.textContent || ''),
      images: [],
    };
  }

  globalNS.walmart = {
    name: 'walmart',
    label: 'Walmart',
    matchesHost: (host) => /(^|\.)walmart\.com$/i.test(host),
    isProductPage,
    findProductCards,
    extractProduct,
    extractPriceOnly,
    extractItemId,
  };
})();

