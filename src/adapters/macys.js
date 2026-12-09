(() => {
  const namespace = (window.LimitraAdapters = window.LimitraAdapters || {});
  const { cleanText, parsePrice, uniqueStrings, extractJsonLdProducts, extractWeightFields, labeledWeightSpecs } =
    namespace.utils;
  const matchesHost = (host) => /^(?:[a-z0-9-]+\.)*macys\.com$/i.test(host);

  function productUrl(url, base = window.location.href) {
    try {
      const parsed = new URL(url, base);
      if (parsed.protocol !== 'https:' || !matchesHost(parsed.hostname) || !/^\/shop\/product(?:\/|$)/i.test(parsed.pathname)) return null;
      const id = [...parsed.searchParams].find(([key]) => key.toLowerCase() === 'id')?.[1];
      if (!/^\d+$/.test(id ?? '')) return null;
      parsed.search = '';
      parsed.searchParams.set('ID', id);
      parsed.hash = '';
      return { id, url: parsed.href };
    } catch {
      return null;
    }
  }

  function findProductCards(doc = document) {
    const cards = [];
    const elements = new Set();
    for (const anchor of doc.querySelectorAll('a[href*="/shop/product"]')) {
      const product = productUrl(anchor.getAttribute('href'));
      if (!product) continue;
      const element = anchor.closest('[data-auto="product-thumbnail"], [data-testid="product-card"], .productThumbnail, article, li') || anchor;
      if (elements.has(element)) continue;
      elements.add(element);
      cards.push({ element, source: 'macys', externalId: product.id, productUrl: product.url });
    }
    return cards;
  }

  function extractProduct(doc = document, pageUrl = window.location.href) {
    const product = productUrl(pageUrl);
    if (!product) return null;
    const main = doc.querySelector('main') || doc;
    const structured = extractJsonLdProducts(doc);
    const listing = structured.find((value) => [value.url, value['@id']].some((url) => url && productUrl(url, pageUrl)?.id === product.id))
      || structured.find((value) => [].concat(value['@type']).includes('Product')) || structured[0];
    const title = cleanText(main.querySelector('h1')?.textContent || listing?.name);
    if (!title) return null;
    const offer = [].concat(listing?.offers || []).find((value) => value?.price != null);
    const priceNode = main.querySelector('[itemprop="price"], [data-auto="product-price"], [data-testid="current-price"], .price .sales');
    const rawPrice = offer?.price ?? priceNode?.getAttribute('content') ?? priceNode?.textContent;
    const price = parsePrice(rawPrice);
    const productDetails = main.querySelector('#productDetails, #product-details, [data-testid="product-details"]');
    const details = productDetails || main;
    const bulletPoints = Array.from(details.querySelectorAll('li')).map((row) => cleanText(row.textContent));
    const specs = bulletPoints.flatMap((row) => labeledWeightSpecs(row));
    const description = cleanText(listing?.description || doc.querySelector('meta[name="description"]')?.getAttribute('content'));
    const images = uniqueStrings([
      ...[].concat(listing?.image || []).map((image) => typeof image === 'string' ? image : image?.url || image?.contentUrl),
      doc.querySelector('meta[property="og:image"]')?.getAttribute('content'),
    ], 10);

    return {
      source: 'macys',
      external_product_id: product.id,
      product_url: product.url,
      title,
      brand: cleanText(listing?.brand?.name || (typeof listing?.brand === 'string' ? listing.brand : '')) || null,
      description,
      bullet_points: productDetails ? bulletPoints.filter(Boolean).slice(0, 20) : [],
      specifications: specs.slice(0, 12),
      price,
      currency: offer?.priceCurrency || priceNode?.getAttribute('currency') || 'USD',
      ...extractWeightFields(specs, product.url, listing?.weight),
      available: !/OutOfStock|SoldOut|Discontinued$/i.test(offer?.availability || ''),
      image_url: images[0] || '',
      images,
      variants: [],
    };
  }

  namespace.macys = {
    name: 'macys',
    matchesHost,
    isProductPage: (url) => Boolean(productUrl(url)),
    extractProduct,
    findProductCards,
  };
})();
