(() => {
  const globalNS = (window.LimitraAdapters = window.LimitraAdapters || {});

  function getAdapterForHost(hostname = window.location.hostname) {
    const candidates = [globalNS.amazon, globalNS.ebay, globalNS.walmart, globalNS.macys].filter(Boolean);
    return candidates.find((adapter) => adapter.matchesHost(hostname)) || null;
  }

  globalNS.getAdapterForHost = getAdapterForHost;
})();

