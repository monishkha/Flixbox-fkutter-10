// Internet Archive (archive.org) direct-from-CDN MP4 movie & TV resolver.
// Streams 100% directly from archive.org's global CDN (zero server bandwidth load).
// Strictly validates title, year, sequel tokens, and full feature duration to avoid
// trailers, audio books, or mismatched titles.

const ARCHIVE_SCRAPE_API = "https://archive.org/services/search/v1/scrape";
const ARCHIVE_META_API = "https://archive.org/metadata";
const ARCHIVE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ARCHIVE_CACHE = new Map(); // cacheKey -> { expiresAt, sources }
const ARCHIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const ARCHIVE_MISS_TTL_MS = 4 * 60 * 1000;

const archiveHealth = {
  lastSuccessAt: 0,
  lastError: null,
};

const STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "by", "is",
]);

const REJECT_RE =
  /\b(trailer|teaser|preview|promo|clip|clips|review|revew|explain|explained|explanation|analisis|analysis|summary|recap|commentary|behind\s*the\s*scenes|interview|podcast|soundtrack|audio\s*book|audiobook|audio\s*story|movie\s*info|movie\s*information|facts?|radio\s*show|commercial|documentary)\b/i;

function normalizeText(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(raw) {
  return normalizeText(raw).split(/\s+/).filter(Boolean);
}

function sanitizeSolrQueryTerm(raw) {
  return String(raw || "")
    .replace(/[\\"'()\[\]{}:^~*?+!&|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function parseArchiveLengthSec(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  const s = String(val || "").trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s));
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

const ARCHIVE_NOISE_WORDS = new Set([
  "full", "movie", "film", "hd", "1080p", "720p", "480p", "hindi", "english", "dubbed", "dvdrip", "bluray",
]);

function scoreArchiveItem(item, { title, year, isTv = false }) {
  const itemTitle = String(item?.title || "");
  if (!itemTitle || REJECT_RE.test(itemTitle) || REJECT_RE.test(String(item?.identifier || ""))) {
    return -1;
  }
  const compareTitle = isTv
    ? (itemTitle.split(/\b(?:s[\s._-]*0?\d{1,2}|season[\s._-]*0?\d{1,2}|ep(?:isode)?[\s._-]*0?\d{1,3}|ft\.?|feat\.?|19\d{2}|20\d{2})\b/i)[0] || itemTitle)
    : itemTitle;
  const reqTokens = tokenize(title).filter((t) => !STOP_WORDS.has(t));
  const itemTokens = tokenize(compareTitle);
  const itemSet = new Set(itemTokens);
  const reqSet = new Set(reqTokens);
  if (!reqTokens.length) return -1;

  let matched = 0;
  for (const t of reqTokens) {
    if (itemSet.has(t)) matched += 1;
  }
  const coverage = matched / reqTokens.length;
  if (reqTokens.length <= 2 ? coverage < 1 : coverage < 0.85) return -1;

  // Reject sequel mismatches
  for (const t of reqTokens) {
    if (/^\d+$/.test(t) && !itemSet.has(t)) return -1;
  }

  const extraTokens = itemTokens.filter(
    (t) =>
      !STOP_WORDS.has(t) &&
      !ARCHIVE_NOISE_WORDS.has(t) &&
      !reqSet.has(t) &&
      !/^(?:19\d{2}|20\d{2})$/.test(t)
  );
  // Strict extra-word cap: 0 extra words for 1-word titles, max 1 for 2-word, max 2 for 3+ words
  const maxExtra = reqTokens.length === 1 ? 0 : reqTokens.length === 2 ? 1 : 2;
  if (extraTokens.length > maxExtra) return -1;

  const itemYear = Number(item?.year || 0);
  if (year && !isTv) {
    if (itemYear >= 1900 && itemYear <= 2100 && Math.abs(itemYear - year) > 1) {
      return -1;
    }
    // Single-word titles MUST confirm the release year on Archive.org
    if (reqTokens.length === 1 && (!itemYear || Math.abs(itemYear - year) > 1)) {
      return -1;
    }
  }

  let score = Math.round(coverage * 100) - extraTokens.length * 10;
  if (year && itemYear && Math.abs(itemYear - year) <= 1) score += 25;
  if (Number(item?.downloads || 0) > 1000) score += 10;
  return score;
}

function isSafeArchiveHost(host) {
  return /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.archive\.org$/i.test(String(host || "").trim());
}

export async function resolveArchiveOrgSources({
  title = "",
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  mediaType = "movie",
  season = 0,
  episode = 0,
} = {}) {
  const isTv = mediaType === "tv" || mediaType === "series";
  const cleanTitle = String(title || originalTitle || "").trim();
  const safeTerm = sanitizeSolrQueryTerm(cleanTitle);
  if (!safeTerm || safeTerm.length < 3) return [];

  const cacheKey = `${isTv ? "tv" : "movie"}:${cleanTitle.toLowerCase()}:${year || ""}:${season}:${episode}`;
  const cached = ARCHIVE_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources;
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 7000);

  try {
    const q = `mediatype:movies AND title:("${safeTerm}")`;
    const qs = new URLSearchParams({
      q,
      fields: "identifier,title,year,downloads",
      sorts: "downloads desc",
      count: "100",
    });
    const res = await fetch(`${ARCHIVE_SCRAPE_API}?${qs.toString()}`, {
      headers: { "User-Agent": ARCHIVE_UA, Accept: "application/json" },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const items = Array.isArray(data?.items) ? data.items : [];

    const scored = items
      .map((it) => ({ it, score: scoreArchiveItem(it, { title: cleanTitle, year, isTv }) }))
      .filter((x) => x.score >= 82)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    const verified = [];
    for (const { it } of scored) {
      if (abort.signal.aborted) break;
      const id = String(it.identifier || "").trim();
      if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) continue;

      const metaRes = await fetch(`${ARCHIVE_META_API}/${encodeURIComponent(id)}`, {
        headers: { "User-Agent": ARCHIVE_UA, Accept: "application/json" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3500)]),
      }).catch(() => null);
      if (!metaRes || !metaRes.ok) continue;
      const meta = await metaRes.json().catch(() => null);
      if (!meta || meta.is_dark === true || !Array.isArray(meta.files)) continue;

      const host = isSafeArchiveHost(meta.d1)
        ? meta.d1
        : isSafeArchiveHost(meta.server)
          ? meta.server
          : "archive.org";
      const dir = String(meta.dir || `/download/${id}`);

      const matchesArchiveEpisode = (fname) => {
        if (!isTv || !season || !episode) return true;
        const low = `${it.title || ""} ${fname || ""}`.toLowerCase();
        const s = Number(season);
        const e = Number(episode);
        const seRe = new RegExp(`(?:^|[^a-z0-9])s[\\s._-]*0*${s}[\\s._-]*e(?:p)?[\\s._-]*0*${e}(?:[^0-9]|$)`, "i");
        const xRe = new RegExp(`(?:^|[^0-9])${s}x0*${e}(?:[^0-9]|$)`, "i");
        if (seRe.test(low) || xRe.test(low)) return true;
        if (s === 1) {
          const epOnly = new RegExp(`(?:^|[^a-z0-9])e(?:p(?:isode)?)?[\\s._-]*0*${e}(?:[^0-9]|$)`, "i");
          const otherSeason = /\bs[\s._-]*0*[2-9]\b|\bseason[\s._-]*0*[2-9]\b/i;
          if (epOnly.test(low) && !otherSeason.test(low)) return true;
        }
        return false;
      };

      const mp4Files = meta.files
        .filter((f) => {
          const name = String(f?.name || "");
          if (!/\.(?:mp4|mkv)$/i.test(name)) return false;
          if (/\.ia\.mp4$/i.test(name) && meta.files.some((o) => /\.mp4$/i.test(o.name) && !/\.ia\.mp4$/i.test(o.name))) {
            return false;
          }
          if (isTv && !matchesArchiveEpisode(name)) return false;
          const size = Number(f?.size || 0);
          const len = parseArchiveLengthSec(f?.length);
          const minSize = isTv ? 25 * 1024 * 1024 : 60 * 1024 * 1024;
          const minLen = isTv ? 900 : 2400;
          if (size < minSize) return false;
          if (len > 0 && len < minLen) return false;
          if (!isTv && runtimeSec > 1800 && len > 0) {
            const ratio = len / runtimeSec;
            if (ratio < 0.6 || ratio > 1.4) return false;
          }
          return true;
        })
        .sort((a, b) => Number(b.height || 0) - Number(a.height || 0) || Number(b.size || 0) - Number(a.size || 0));

      const best = mp4Files[0];
      if (!best) continue;

      const directUrl = `https://${host}${dir}/${encodeURIComponent(best.name).replace(/%2F/g, "/")}`;
      // Quick live Range check (first 1KB)
      const probe = await fetch(directUrl, {
        headers: { "User-Agent": ARCHIVE_UA, Range: "bytes=0-1023" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
      }).catch(() => null);
      if (!probe || (probe.status !== 200 && probe.status !== 206)) {
        await probe?.body?.cancel().catch(() => {});
        continue;
      }
      await probe.body?.cancel().catch(() => {});

      const h = Number(best.height || 0);
      const quality = h >= 1080 ? "1080p" : h >= 720 ? "720p" : h >= 480 ? "480p" : "HD";
      const lowMeta = `${it.title || ""} ${best.name || ""}`.toLowerCase();
      const languages = /\bhindi\b/.test(lowMeta) ? ["Hindi"] : ["English"];

      verified.push({
        id: `archive-${id}`,
        provider: "Internet Archive",
        quality,
        languages,
        title: String(it.title || cleanTitle).slice(0, 140),
        description: `Direct MP4 · Internet Archive CDN`,
        url: directUrl,
        headers: {},
        contentType: "video/mp4",
        _detectedFormat: "mp4",
        _rangeSupported: true,
        _directPlay: true,
        _alive: true,
        verified: true,
        status: 200,
      });
      if (verified.length >= 2) break;
    }

    if (ARCHIVE_CACHE.size > 400) {
      const firstKey = ARCHIVE_CACHE.keys().next().value;
      if (firstKey) ARCHIVE_CACHE.delete(firstKey);
    }
    ARCHIVE_CACHE.set(cacheKey, {
      expiresAt: Date.now() + (verified.length ? ARCHIVE_CACHE_TTL_MS : ARCHIVE_MISS_TTL_MS),
      sources: verified,
    });
    if (verified.length > 0) {
      archiveHealth.lastSuccessAt = Date.now();
      archiveHealth.lastError = null;
    }
    return verified;
  } catch (err) {
    archiveHealth.lastError = String(err?.message || err);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function checkArchiveOrgHealth() {
  const t0 = Date.now();
  try {
    const r = await fetch(
      `${ARCHIVE_SCRAPE_API}?q=mediatype:movies&fields=identifier&count=100`,
      {
        headers: { "User-Agent": ARCHIVE_UA, Accept: "application/json" },
        signal: AbortSignal.timeout(4000),
      }
    );
    const ok = r.ok;
    return {
      provider: "archive_org",
      ok,
      status: ok ? "healthy" : "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastSuccessAt: archiveHealth.lastSuccessAt || null,
      lastError: ok ? null : archiveHealth.lastError || `http_${r.status}`,
    };
  } catch (err) {
    return {
      provider: "archive_org",
      ok: false,
      status: "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastError: String(err?.message || err),
    };
  }
}
