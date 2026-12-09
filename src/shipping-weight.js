export function reportedWeight(item) {
  return item.reported_weight_lb ?? (!item.weight_source ? item.weight_lb : null);
}

export function resolveShippingWeight(item) {
  const candidates = [
    [item.weight_source ? item.weight_lb : null, item.weight_source],
    [item.item_weight_lb, 'Supplier item weight'],
    [reportedWeight(item), 'Supplier reported weight (type unspecified)'],
  ];

  for (const [value, source] of candidates) {
    const pounds = Number(value);
    if (Number.isFinite(pounds) && pounds > 0) {
      return { weight_lb: pounds, weight_source: source };
    }
  }

  return { weight_lb: null, weight_source: null };
}
