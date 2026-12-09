(() => {
  const globalNS = (window.LimitraAdapters = window.LimitraAdapters || {});

  function cleanText(value) {
    return String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parsePrice(text) {
    if (typeof text === 'number' && Number.isFinite(text)) return text;
    const raw = String(text || '').trim();
    if (!raw) return null;
    const match = raw.replace(/,/g, '').match(/(\d+(?:\.\d{1,2})?)/);
    if (!match) return null;
    const num = Number(match[1]);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  function detectCurrency(text, hostname = '') {
    const raw = String(text || '').toUpperCase();
    if (raw.includes('₦') || raw.includes('NGN')) return 'NGN';
    if (raw.includes('£') || raw.includes('GBP')) return 'GBP';
    if (raw.includes('€') || raw.includes('EUR')) return 'EUR';
    if (raw.includes('CA$') || raw.includes('CAD')) return 'CAD';
    if (raw.includes('$') || raw.includes('USD')) return 'USD';

    const host = String(hostname || '').toLowerCase();
    if (host.endsWith('.co.uk')) return 'GBP';
    if (host.endsWith('.ca')) return 'CAD';
    if (host.endsWith('.de') || host.endsWith('.fr')) return 'EUR';
    return 'USD';
  }

  function parseWeightLb(input, hostname = '') {
    const raw = typeof input === 'object' && input !== null
      ? [input.value, input.unitText || input.unitCode || input.unit].join(' ')
      : String(input ?? '');
    const text = raw.normalize('NFKC').trim();
    const match = text.match(/^(\d+(?:[., \u00a0]\d+)*|[.,]\d+)\s*(kilograms?|kilogramm|kgs?|kgm|grams?|gramm|grm|g|pounds?|lbs?|lbr|ounces?|oz|onz)(?=\b|\d)(?:[.,]?\s*(\d+(?:[.,]\d+)?)\s*(ounces?|oz|grams?|g)\b)?/i);
    if (!match) return null;
    const quantity = (value) => {
      const compact = value.replace(/\s/g, '');
      const commaDecimal = /\.de$/i.test(hostname) || (compact.includes(',') && !/,[0-9]{3}(?:\.|$)/.test(compact));
      return Number(commaDecimal && compact.includes(',')
        ? compact.replace(/\./g, '').replace(',', '.')
        : compact.replace(/,/g, ''));
    };
    const factor = (unit) => /^kg|^kilo/i.test(unit) ? 1 / 0.45359237
      : /^g/i.test(unit) ? 1 / 453.59237
        : /^o/i.test(unit) ? 1 / 16 : 1;
    const primary = factor(match[2]);
    const secondary = match[4] ? factor(match[4]) : null;
    if (secondary !== null && !((primary === 1 && secondary === 1 / 16) || (primary === 1 / 0.45359237 && secondary === 1 / 453.59237))) return null;
    const remainder = text.slice(match[0].length).trim();
    if (/^(?:[-\u2013\u2014]|to\b|or\b)\s*\d/i.test(remainder)) return null;
    const weight = quantity(match[1]) * primary + (match[3] ? quantity(match[3]) * secondary : 0);
    return Number.isFinite(weight) && weight > 0 ? Number(weight.toFixed(6)) || null : null;
  }

  function extractWeightFields(specs, pageUrl, structuredWeight = null) {
    const hostname = new URL(pageUrl).hostname;
    const candidates = { shipping: null, package: null, item: null, unspecified: null };
    const kinds = [
      ['shipping', /^(?:shipping|packed|gross shipment) weight$|^versandgewicht$/i],
      ['package', /^(?:item |product )?packag(?:e|ing) weight$|^verpackungsgewicht$/i],
      ['item', /^(?:(?:assembled )?product|item|net|unit|approx(?:imate)?(?: item| product)?) weight$|^(?:artikel|produkt|netto)gewicht$/i],
      ['unspecified', /^(?:weight|gewicht)$/i],
    ];
    for (const { name, value } of specs) {
      const normalizedLabel = cleanText(name).replace(/[\u200e\u200f\u200b]/g, '').replace(/[_-]+/g, ' ').replace(/[.:]+$/g, '').replace(/\.\s+/g, ' ');
      const labeledUnit = normalizedLabel.match(/\s*\((kg|g|lbs?|oz|pounds?|ounces?|kilograms?|grams?)\)$/i);
      const label = labeledUnit ? normalizedLabel.slice(0, labeledUnit.index) : normalizedLabel;
      if (/\bdimensions?\b|abmessungen/i.test(label)) {
        const combined = typeof value === 'string' ? value.split(';') : [];
        const weight = combined.length > 1 ? parseWeightLb(combined.at(-1).trim(), hostname) : null;
        if (weight) {
          const kind = /package|verpackung/i.test(label) ? 'package' : 'item';
          candidates[kind] ??= { pounds: weight, label };
        }
        continue;
      }
      const kind = kinds.find(([, pattern]) => pattern.test(label))?.[0];
      const unitlessValue = labeledUnit && /^[\d.,\s]+$/.test(String(value));
      const pounds = kind ? parseWeightLb(unitlessValue ? value + ' ' + labeledUnit[1] : value, hostname) : null;
      if (pounds) candidates[kind] ??= { pounds, label };
    }
    const structuredLb = parseWeightLb(structuredWeight, hostname);
    if (structuredLb) candidates.item ??= { pounds: structuredLb, label: 'Product.weight' };
    const packed = candidates.shipping || candidates.package;
    return {
      weight_lb: packed?.pounds ?? null,
      weight_source: packed?.label ?? null,
      item_weight_lb: candidates.item?.pounds ?? null,
      reported_weight_lb: candidates.unspecified?.pounds ?? null,
    };
  }

  function labeledWeightSpecs(text) {
    const matches = String(text || '').matchAll(/(?:^|[;\n])\s*((?:assembled product|product|shipping|package|item|net|approx\.?|approximate) weight)\s*[:–—-]\s*([^;\n]+)/gim);
    return Array.from(matches, ([, name, value]) => ({ name, value }));
  }

  function uniqueStrings(arr, limit = 12) {
    const seen = new Set();
    const out = [];
    for (const item of arr || []) {
      const val = String(item || '').trim();
      if (!val || !/^https?:\/\//i.test(val) || seen.has(val)) continue;
      seen.add(val);
      out.push(val);
      if (out.length >= limit) break;
    }
    return out;
  }

  function parseJsonSafe(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function extractBalancedJson(text, keyPattern) {
    if (!text) return null;
    const match = text.match(keyPattern);
    if (!match) return null;
    const afterKey = match.index + match[0].length;
    let start = -1;
    let openChar = '';
    let closeChar = '';
    for (let i = afterKey; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '{' || ch === '[') {
        start = i;
        openChar = ch;
        closeChar = ch === '{' ? '}' : ']';
        break;
      }
      if (!/\s/.test(ch)) break;
    }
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
      if (ch === openChar) depth += 1;
      else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) {
          const raw = text.slice(start, i + 1);
          const direct = parseJsonSafe(raw);
          if (direct) return direct;
          const normalized = raw
            .replace(/([{,]\s*)'([^']+?)'\s*:/g, '$1"$2":')
            .replace(/:\s*'([^']*?)'(\s*[,}\]])/g, ':"$1"$2');
          return parseJsonSafe(normalized);
        }
      }
    }
    return null;
  }

  function extractJsonLdProducts(doc) {
    const scripts = Array.from(doc.querySelectorAll('script[type="application/ld+json"]'));
    const products = [];
    for (const script of scripts) {
      const data = parseJsonSafe(script.textContent || '');
      if (!data) continue;
      const items = Array.isArray(data) ? data : data['@graph'] ? data['@graph'] : [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const type = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
        if (type.includes('Product') || type.includes('ProductGroup')) {
          products.push(item);
        }
      }
    }
    return products;
  }

  globalNS.utils = {
    cleanText,
    parsePrice,
    detectCurrency,
    parseWeightLb,
    extractWeightFields,
    labeledWeightSpecs,
    uniqueStrings,
    parseJsonSafe,
    extractBalancedJson,
    extractJsonLdProducts,
  };
})();

