export function getExplicitUrlExpiryMs(rawUrl) {
  try {
    const url = new URL(rawUrl);
    for (const name of ["expires", "exp", "expiry", "e"]) {
      const raw = url.searchParams.get(name);
      if (!raw || !/^\d{9,13}$/.test(raw)) continue;
      const numeric = Number(raw);
      return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    }
  } catch {}
  return null;
}

export function computePlaybackCacheTtl(url, nowMs = Date.now(), configuredTtl = 600) {
  const expiry = getExplicitUrlExpiryMs(url);
  if (expiry === null) return configuredTtl;
  return Math.max(0, Math.min(configuredTtl, Math.floor((expiry - nowMs) / 1000) - 60));
}

