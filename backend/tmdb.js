import { config } from "./config.js";

const TMDB_META_MEMORY_CACHE = new Map();
const TMDB_META_TTL_MS = 6 * 60 * 60 * 1000;

const TMDB_AUTH_FAIL_UNTIL = new Map();

function isLikelyTmdbV4Token(rawKey) {
  const k = String(rawKey || "").trim();
  return k.length > 48 && (k.startsWith("eyJ") || k.includes("."));
}

async function fetchTmdbJson(path, queryParams = {}, timeoutMs = 4500) {
  if (!config.legacyTmdbEnabled || (!config.tmdbApiKey && !config.tmdbRelayUrl)) {
    return null;
  }

  const candidates = [];
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(queryParams)) {
    if (v !== undefined && v !== null && v !== "") {
      qs.set(k, String(v));
    }
  }

  if (config.tmdbRelayUrl) {
    const relayQuery = qs.toString();
    const sep = config.tmdbRelayUrl.includes("?") ? "&" : "?";
    candidates.push({
      kind: "relay",
      url: `${config.tmdbRelayUrl}${path}${relayQuery ? `${sep}${relayQuery}` : ""}`,
      headers: { Accept: "application/json" },
    });
  }
  if (config.tmdbApiKey) {
    const key = config.tmdbApiKey.trim();
    const directUrl = new URL(`https://api.themoviedb.org/3${path}`);
    for (const [k, v] of qs.entries()) {
      directUrl.searchParams.set(k, v);
    }
    if (isLikelyTmdbV4Token(key)) {
      candidates.push({
        kind: "direct_bearer",
        url: directUrl.toString(),
        headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
      });
    } else {
      directUrl.searchParams.set("api_key", key);
      candidates.push({
        kind: "direct",
        url: directUrl.toString(),
        headers: { Accept: "application/json" },
      });
    }
  }

  const now = Date.now();
  const active = candidates.filter((c) => (TMDB_AUTH_FAIL_UNTIL.get(c.kind) || 0) <= now);
  const toTry = active.length > 0 ? active : candidates;

  for (const candidate of toTry) {
    try {
      const response = await fetch(candidate.url, {
        headers: candidate.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 401 || response.status === 403) {
        TMDB_AUTH_FAIL_UNTIL.set(candidate.kind, Date.now() + 5 * 60 * 1000);
        continue;
      }
      if (!response.ok) continue;
      const json = await response.json();
      if (!json || typeof json !== "object" || json.success === false) continue;
      return json;
    } catch {
      // try next TMDB endpoint
    }
  }
  return null;
}

function normalizeYear(dateStr) {
  const m = String(dateStr || "").match(/^(\d{4})/);
  if (!m) return null;
  const y = Number(m[1]);
  return Number.isInteger(y) && y >= 1888 && y <= 2100 ? y : null;
}

function extractRuntimeSec(data, mediaType) {
  if (!data || typeof data !== "object") return 0;
  if (mediaType === "movie") {
    const rt = Number(data.runtime || 0);
    return Number.isFinite(rt) && rt > 0 ? Math.round(rt * 60) : 0;
  }
  if (Array.isArray(data.episode_run_time) && data.episode_run_time.length > 0) {
    const rt = Number(data.episode_run_time[0] || 0);
    if (Number.isFinite(rt) && rt > 0) return Math.round(rt * 60);
  }
  const lastEpRt = Number(data.last_episode_to_air?.runtime || 0);
  if (Number.isFinite(lastEpRt) && lastEpRt > 0) return Math.round(lastEpRt * 60);
  return 0;
}

function rememberTmdbMeta(key, value) {
  if (!key || !value) return;
  if (TMDB_META_MEMORY_CACHE.size > 600) {
    const oldest = TMDB_META_MEMORY_CACHE.keys().next().value;
    if (oldest) TMDB_META_MEMORY_CACHE.delete(oldest);
  }
  TMDB_META_MEMORY_CACHE.set(key, { ts: Date.now(), value });
}

function getCachedTmdbMeta(key) {
  const hit = TMDB_META_MEMORY_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > TMDB_META_TTL_MS) {
    TMDB_META_MEMORY_CACHE.delete(key);
    return null;
  }
  return hit.value;
}

export async function resolveImdbId(tmdbId, mediaType = "movie") {
  const id = String(tmdbId).trim();

  if (!/^\d{1,12}$/.test(id)) {
    throw Object.assign(new Error("Invalid TMDb ID"), { status: 400 });
  }
  if (!["movie", "tv"].includes(mediaType)) {
    throw Object.assign(new Error("Invalid media type"), { status: 400 });
  }
  if (!config.legacyTmdbEnabled || (!config.tmdbApiKey && !config.tmdbRelayUrl)) {
    throw Object.assign(new Error("TMDB lookup is disabled or not configured"), { status: 503 });
  }

  const data = await fetchTmdbJson(`/${mediaType}/${id}/external_ids`, {}, 6000);
  if (/^tt\d+$/.test(String(data?.imdb_id || ""))) {
    return data.imdb_id;
  }

  throw Object.assign(new Error("IMDb ID not found"), { status: 404 });
}

export async function resolveTmdbTitle(tmdbId, mediaType = "movie") {
  const id = String(tmdbId || "").trim();
  if (!/^\d{1,12}$/.test(id)) return null;
  if (!["movie", "tv"].includes(mediaType)) return null;

  const cacheKey = `detail:${mediaType}:${id}`;
  const cached = getCachedTmdbMeta(cacheKey);
  if (cached) return cached;

  const data = await fetchTmdbJson(
    `/${mediaType}/${id}`,
    { append_to_response: "external_ids" },
    4500
  );
  if (!data || typeof data !== "object") return null;

  const title = String(mediaType === "tv" ? data.name || "" : data.title || "").trim();
  const originalTitle = String(
    mediaType === "tv" ? data.original_name || "" : data.original_title || ""
  ).trim();
  const date = mediaType === "tv" ? data.first_air_date : data.release_date;
  const imdbId = /^tt\d{5,12}$/.test(String(data?.external_ids?.imdb_id || data?.imdb_id || ""))
    ? String(data?.external_ids?.imdb_id || data?.imdb_id)
    : "";
  const runtimeSec = extractRuntimeSec(data, mediaType);

  if (!title && !originalTitle) return null;

  const originalLanguage = String(data.original_language || "").trim().toLowerCase();
  const rawCountries = Array.isArray(data.origin_country)
    ? data.origin_country
    : Array.isArray(data.production_countries)
      ? data.production_countries.map((c) => c?.iso_3166_1).filter(Boolean)
      : [];
  const originCountries = [...new Set(rawCountries.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))];

  const meta = {
    tmdbId: id,
    imdbId,
    title: title || originalTitle,
    originalTitle: originalTitle || title,
    year: normalizeYear(date),
    runtimeSec,
    originalLanguage,
    originCountries,
  };
  rememberTmdbMeta(cacheKey, meta);
  if (imdbId) {
    rememberTmdbMeta(`imdb:${mediaType}:${imdbId}`, meta);
  }
  return meta;
}

export async function resolveTmdbByImdbId(imdbId, mediaType = "movie") {
  const cleanImdb = String(imdbId || "").trim();
  if (!/^tt\d{5,12}$/.test(cleanImdb)) return null;
  if (!["movie", "tv"].includes(mediaType)) return null;

  const cacheKey = `imdb:${mediaType}:${cleanImdb}`;
  const cached = getCachedTmdbMeta(cacheKey);
  if (cached) return cached;

  const data = await fetchTmdbJson(
    `/find/${encodeURIComponent(cleanImdb)}`,
    { external_source: "imdb_id" },
    4500
  );
  if (!data || typeof data !== "object") return null;

  const primaryList = mediaType === "tv" ? data.tv_results : data.movie_results;
  const fallbackList = mediaType === "tv" ? data.movie_results : data.tv_results;
  const hit =
    (Array.isArray(primaryList) && primaryList[0]) ||
    (Array.isArray(fallbackList) && fallbackList[0]) ||
    null;

  if (!hit || !hit.id) return null;

  const tmdbId = String(hit.id);
  const title = String(hit.title || hit.name || "").trim();
  const originalTitle = String(hit.original_title || hit.original_name || title).trim();
  const year = normalizeYear(hit.release_date || hit.first_air_date);

  const originalLanguage = String(hit.original_language || "").trim().toLowerCase();
  const originCountries = Array.isArray(hit.origin_country)
    ? [...new Set(hit.origin_country.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))]
    : [];

  const meta = {
    tmdbId,
    imdbId: cleanImdb,
    title,
    originalTitle,
    year,
    runtimeSec: 0,
    originalLanguage,
    originCountries,
  };
  rememberTmdbMeta(cacheKey, meta);
  return meta;
}

export async function resolveTmdbByTitle(title, mediaType = "movie", year = null) {
  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) return null;
  if (!["movie", "tv"].includes(mediaType)) return null;

  const cacheKey = `search:${mediaType}:${cleanTitle.toLowerCase()}:${year || ""}`;
  const cached = getCachedTmdbMeta(cacheKey);
  if (cached) return cached;

  const queryParams = { query: cleanTitle, include_adult: "false" };
  if (year && Number.isInteger(Number(year))) {
    queryParams[mediaType === "tv" ? "first_air_date_year" : "year"] = String(year);
  }
  const data = await fetchTmdbJson(`/search/${mediaType}`, queryParams, 4000);
  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) return null;

  const normTarget = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const scored = results
    .slice(0, 6)
    .map((r) => {
      const rTitle = String(r.title || r.name || "").trim();
      const rOrig = String(r.original_title || r.original_name || "").trim();
      const normR = rTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const normO = rOrig.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      const rYear = normalizeYear(r.release_date || r.first_air_date);
      let s = 0;
      if (normR === normTarget || normO === normTarget) s += 100;
      else if (normR.includes(normTarget) || normTarget.includes(normR)) s += 50;
      if (year && rYear && Math.abs(Number(year) - rYear) <= 1) s += 40;
      else if (year && rYear && Math.abs(Number(year) - rYear) > 2) s -= 60;
      s += Math.min(20, Math.round(Number(r.popularity || 0) / 10));
      return { r, s };
    })
    .filter((x) => x.s >= 40)
    .sort((a, b) => b.s - a.s);

  if (!scored.length) return null;
  const bestId = String(scored[0].r.id || "");
  if (!/^\d{1,12}$/.test(bestId)) return null;

  const detail = await resolveTmdbTitle(bestId, mediaType).catch(() => null);
  if (detail) {
    rememberTmdbMeta(cacheKey, detail);
    return detail;
  }
  return null;
}

const CINEMETA_BASE = String(
  process.env.CINEMETA_BASE_URL || "https://v3-cinemeta.strem.io"
).replace(/\/+$/, "");

function parseCinemetaRuntimeSec(rawRuntime) {
  if (typeof rawRuntime === "number" && Number.isFinite(rawRuntime) && rawRuntime > 0) {
    return rawRuntime <= 420 ? Math.round(rawRuntime * 60) : Math.round(rawRuntime);
  }
  const s = String(rawRuntime || "").trim().toLowerCase();
  if (!s) return 0;
  const hMatch = s.match(/(\d+)\s*h/);
  const mMatch = s.match(/(\d+)\s*m/);
  if (hMatch || mMatch) {
    const mins = (hMatch ? Number(hMatch[1]) * 60 : 0) + (mMatch ? Number(mMatch[1]) : 0);
    return mins > 0 ? mins * 60 : 0;
  }
  const num = Number(s.replace(/[^0-9.]/g, ""));
  if (Number.isFinite(num) && num > 0) {
    return num <= 420 ? Math.round(num * 60) : Math.round(num);
  }
  return 0;
}

async function resolveCinemetaMediaFallback({ imdbId = "", mediaType = "movie", title = "", year = null } = {}) {
  const kind = mediaType === "tv" ? "series" : "movie";
  const cleanImdb = /^tt\d{5,12}$/i.test(String(imdbId || "").trim())
    ? String(imdbId).trim().toLowerCase()
    : "";
  const cleanTitle = String(title || "").trim();
  const cKey = cleanImdb
    ? `cinemeta:id:${kind}:${cleanImdb}`
    : cleanTitle
      ? `cinemeta:search:${kind}:${cleanTitle.toLowerCase()}:${year || ""}`
      : "";
  if (!cKey) return null;
  const cached = getCachedTmdbMeta(cKey);
  if (cached) return cached;

  let resolvedImdb = cleanImdb;
  let resolvedRuntimeSec = 0;
  let resolvedYear = year;

  try {
    if (!resolvedImdb && cleanTitle) {
      const sResp = await fetch(
        `${CINEMETA_BASE}/catalog/${kind}/top/search=${encodeURIComponent(cleanTitle)}.json`,
        {
          headers: { Accept: "application/json", "User-Agent": "FlixBox/1.0" },
          signal: AbortSignal.timeout(2200),
        }
      );
      if (sResp.ok) {
        const sData = await sResp.json().catch(() => null);
        const metas = Array.isArray(sData?.metas) ? sData.metas : [];
        const normTarget = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
        const best = metas
          .slice(0, 8)
          .map((m) => {
            const mId = String(m?.id || m?.imdb_id || "").trim();
            if (!/^tt\d{5,12}$/i.test(mId)) return null;
            const normM = String(m?.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
            const mYear = normalizeYear(m?.year || m?.releaseInfo);
            let sc = 0;
            if (normM === normTarget) sc += 100;
            else if (normM.includes(normTarget) || normTarget.includes(normM)) sc += 50;
            if (year && mYear) {
              if (Math.abs(Number(year) - mYear) <= 1) sc += 40;
              else if (Math.abs(Number(year) - mYear) > 2) sc -= 60;
            }
            return { m, mId: mId.toLowerCase(), mYear, sc };
          })
          .filter((x) => x && x.sc >= 50)
          .sort((a, b) => b.sc - a.sc)[0];
        if (best) {
          resolvedImdb = best.mId;
          if (!resolvedYear && best.mYear) resolvedYear = best.mYear;
          resolvedRuntimeSec = parseCinemetaRuntimeSec(best.m?.runtime);
        }
      }
    }

    if (resolvedImdb && resolvedRuntimeSec <= 0) {
      const mResp = await fetch(
        `${CINEMETA_BASE}/meta/${kind}/${encodeURIComponent(resolvedImdb)}.json`,
        {
          headers: { Accept: "application/json", "User-Agent": "FlixBox/1.0" },
          signal: AbortSignal.timeout(2200),
        }
      );
      if (mResp.ok) {
        const mJson = await mResp.json().catch(() => null);
        const meta = mJson?.meta;
        if (meta && typeof meta === "object") {
          const rt = parseCinemetaRuntimeSec(meta.runtime);
          if (rt > 0) resolvedRuntimeSec = rt;
          if (!resolvedYear) {
            const my = normalizeYear(meta.year || meta.releaseInfo);
            if (my) resolvedYear = my;
          }
        }
      }
    }
  } catch {
    // non-fatal metadata fallback
  }

  if (!resolvedImdb && resolvedRuntimeSec <= 0) return null;
  const out = { imdbId: resolvedImdb, runtimeSec: resolvedRuntimeSec, year: resolvedYear };
  rememberTmdbMeta(cKey, out);
  return out;
}

/**
 * Cross-resolves canonical { tmdbId, imdbId, title, originalTitle, year, runtimeSec }
 * from whichever subset of identifiers the caller has, so every playback provider
 * (AIOStreams, Streamtape, MX Player, YouTube, CloudStream) matches the exact title.
 * @param {{ tmdbId?: string, imdbId?: string, mediaType?: string, title?: string, year?: number | null }} [params]
 */
export async function resolveCanonicalMediaIdentity({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  title = "",
  year = null,
} = {}) {
  let outTmdb = /^\d{1,12}$/.test(String(tmdbId || "").trim()) ? String(tmdbId).trim() : "";
  let outImdb = /^tt\d{5,12}$/.test(String(imdbId || "").trim()) ? String(imdbId).trim() : "";
  let outTitle = String(title || "").trim().slice(0, 200);
  let outOriginalTitle = outTitle;
  const numYear = year == null ? null : Number(year);
  let outYear =
    Number.isInteger(numYear) && numYear >= 1888 && numYear <= 2100 ? numYear : null;
  let outRuntimeSec = 0;
  let outOriginalLanguage = "";
  let outOriginCountries = [];

  try {
    if (outTmdb) {
      const detail = await resolveTmdbTitle(outTmdb, mediaType).catch(() => null);
      if (detail) {
        if (!outImdb && detail.imdbId) outImdb = detail.imdbId;
        if (detail.title) outTitle = detail.title;
        if (detail.originalTitle) outOriginalTitle = detail.originalTitle;
        if (!outYear && detail.year) outYear = detail.year;
        if (detail.runtimeSec > 0) outRuntimeSec = detail.runtimeSec;
        if (detail.originalLanguage) outOriginalLanguage = detail.originalLanguage;
        if (Array.isArray(detail.originCountries) && detail.originCountries.length) {
          outOriginCountries = detail.originCountries;
        }
      } else if (!outImdb) {
        const lookedUp = await resolveImdbId(outTmdb, mediaType).catch(() => "");
        if (lookedUp) outImdb = lookedUp;
      }
    } else if (outImdb) {
      const found = await resolveTmdbByImdbId(outImdb, mediaType).catch(() => null);
      if (found) {
        if (found.tmdbId) outTmdb = found.tmdbId;
        if (!outTitle && found.title) outTitle = found.title;
        if (found.originalTitle) outOriginalTitle = found.originalTitle;
        if (!outYear && found.year) outYear = found.year;
        if (found.originalLanguage) outOriginalLanguage = found.originalLanguage;
        if (Array.isArray(found.originCountries) && found.originCountries.length) {
          outOriginCountries = found.originCountries;
        }
        if (outTmdb && outRuntimeSec <= 0) {
          const detail = await resolveTmdbTitle(outTmdb, mediaType).catch(() => null);
          if (detail) {
            if (detail.title) outTitle = detail.title;
            if (detail.originalTitle) outOriginalTitle = detail.originalTitle;
            if (!outYear && detail.year) outYear = detail.year;
            if (detail.runtimeSec > 0) outRuntimeSec = detail.runtimeSec;
            if (detail.originalLanguage) outOriginalLanguage = detail.originalLanguage;
            if (Array.isArray(detail.originCountries) && detail.originCountries.length) {
              outOriginCountries = detail.originCountries;
            }
          }
        }
      }
    } else if (outTitle) {
      const found = await resolveTmdbByTitle(outTitle, mediaType, outYear).catch(() => null);
      if (found) {
        if (found.tmdbId) outTmdb = found.tmdbId;
        if (found.imdbId) outImdb = found.imdbId;
        if (found.title) outTitle = found.title;
        if (found.originalTitle) outOriginalTitle = found.originalTitle;
        if (!outYear && found.year) outYear = found.year;
        if (found.runtimeSec > 0) outRuntimeSec = found.runtimeSec;
        if (found.originalLanguage) outOriginalLanguage = found.originalLanguage;
        if (Array.isArray(found.originCountries) && found.originCountries.length) {
          outOriginCountries = found.originCountries;
        }
      }
    }

    if ((!outImdb || outRuntimeSec <= 0) && (outImdb || outTitle)) {
      const cm = await resolveCinemetaMediaFallback({
        imdbId: outImdb,
        mediaType,
        title: outTitle,
        year: outYear,
      }).catch(() => null);
      if (cm) {
        if (!outImdb && cm.imdbId) outImdb = cm.imdbId;
        if (outRuntimeSec <= 0 && cm.runtimeSec > 0) outRuntimeSec = cm.runtimeSec;
        if (!outYear && cm.year) outYear = cm.year;
      }
    }
  } catch {
    // Keep caller-provided identifiers cleanly
  }

  return {
    tmdbId: outTmdb,
    imdbId: outImdb,
    title: outTitle,
    originalTitle: outOriginalTitle || outTitle,
    year: outYear,
    runtimeSec: outRuntimeSec,
    originalLanguage: outOriginalLanguage,
    originCountries: outOriginCountries,
  };
}

function isFutureAirDate(dateStr, graceDays = 2) {
  const s = String(dateStr || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const ts = Date.parse(`${s}T00:00:00Z`);
  if (!Number.isFinite(ts)) return false;
  return ts > Date.now() + graceDays * 24 * 60 * 60 * 1000;
}

async function fetchCinemetaSeriesSeasons(imdbId) {
  const cleanImdb = String(imdbId || "").trim();
  if (!/^tt\d{5,12}$/i.test(cleanImdb)) return null;
  try {
    const resp = await fetch(
      `${CINEMETA_BASE}/meta/series/${encodeURIComponent(cleanImdb)}.json`,
      {
        headers: { Accept: "application/json", "User-Agent": "FlixBox/1.0" },
        signal: AbortSignal.timeout(4500),
      }
    );
    if (!resp.ok) return null;
    const payload = await resp.json().catch(() => null);
    const meta = payload?.meta;
    const videos = Array.isArray(meta?.videos) ? meta.videos : [];
    if (!videos.length) return null;

    const seasonMap = new Map();
    for (const v of videos) {
      if (!v || typeof v !== "object") continue;
      const sNum = Number(v.season);
      const eNum = Number(v.episode ?? v.number);
      if (!Number.isInteger(sNum) || sNum < 1 || !Number.isInteger(eNum) || eNum < 1) continue;
      if (isFutureAirDate(v.released || v.firstAired)) continue;

      if (!seasonMap.has(sNum)) {
        seasonMap.set(sNum, {
          season_number: sNum,
          name: `Season ${sNum}`,
          overview: "",
          poster_path: meta?.poster || "",
          episodes: [],
          _seen: new Set(),
        });
      }
      const bucket = seasonMap.get(sNum);
      if (bucket._seen.has(eNum)) continue;
      bucket._seen.add(eNum);

      const rawTitle = String(v.name || v.title || "").trim();
      bucket.episodes.push({
        season_number: sNum,
        episode_number: eNum,
        name: rawTitle || `Episode ${eNum}`,
        overview: String(v.overview || v.description || "").trim(),
        still_path: String(v.thumbnail || "").trim(),
        air_date: String(v.released || v.firstAired || "").slice(0, 10),
        runtime: Number(v.runtime) > 0 ? Number(v.runtime) : undefined,
      });
    }

    const seasons = [...seasonMap.values()]
      .filter((s) => s.episodes.length > 0)
      .sort((a, b) => a.season_number - b.season_number)
      .map((s) => {
        s.episodes.sort((a, b) => a.episode_number - b.episode_number);
        return {
          season_number: s.season_number,
          name: s.name,
          overview: s.overview,
          poster_path: s.poster_path,
          episode_count: s.episodes.length,
          episodes: s.episodes,
        };
      });

    if (!seasons.length) return null;
    return {
      title: String(meta?.name || "").trim(),
      imdbId: cleanImdb,
      seasons,
    };
  } catch {
    return null;
  }
}

/**
 * Fetches full multi-season + episode metadata for any TV series using TMDB
 * (primary, with bounded parallel season fetches) and Cinemeta (fast fallback/enrichment).
 */
export async function resolveTvSeriesDetail({
  tmdbId = "",
  imdbId = "",
  title = "",
  year = null,
} = {}) {
  const identity = await resolveCanonicalMediaIdentity({
    tmdbId,
    imdbId,
    mediaType: "tv",
    title,
    year,
  });

  const cleanTmdb = identity.tmdbId || "";
  const cleanImdb = identity.imdbId || "";
  if (!cleanTmdb && !cleanImdb) return null;

  const cacheKey = `tv_seasons:${cleanTmdb || cleanImdb}`;
  const cached = getCachedTmdbMeta(cacheKey);
  if (cached) return cached;

  let tmdbSeasons = [];
  let showMeta = null;

  if (cleanTmdb) {
    showMeta = await fetchTmdbJson(
      `/tv/${cleanTmdb}`,
      { append_to_response: "external_ids" },
      5500
    ).catch(() => null);

    const rawSeasons = Array.isArray(showMeta?.seasons)
      ? showMeta.seasons
          .filter(
            (s) =>
              s &&
              Number.isInteger(Number(s.season_number)) &&
              Number(s.season_number) >= 1 &&
              Number(s.episode_count || 0) > 0 &&
              !isFutureAirDate(s.air_date)
          )
          .sort((a, b) => Number(a.season_number) - Number(b.season_number))
          .slice(0, 30)
      : [];

    if (rawSeasons.length > 0) {
      const fetchedSeasons = [];
      const BATCH_SIZE = 6;
      for (let i = 0; i < rawSeasons.length; i += BATCH_SIZE) {
        const chunk = rawSeasons.slice(i, i + BATCH_SIZE);
        const batchResults = await Promise.all(
          chunk.map(async (sInfo) => {
            const sNum = Number(sInfo.season_number);
            const detail = await fetchTmdbJson(
              `/tv/${cleanTmdb}/season/${sNum}`,
              {},
              5000
            ).catch(() => null);
            const rawEps = Array.isArray(detail?.episodes) ? detail.episodes : [];
            const airedEps = rawEps.filter(
              (ep) =>
                ep &&
                Number.isInteger(Number(ep.episode_number)) &&
                Number(ep.episode_number) >= 1 &&
                !isFutureAirDate(ep.air_date)
            );
            const usableEps = airedEps.length > 0 ? airedEps : rawEps;
            const episodes = usableEps
              .filter(
                (ep) =>
                  ep &&
                  Number.isInteger(Number(ep.episode_number)) &&
                  Number(ep.episode_number) >= 1
              )
              .sort((a, b) => Number(a.episode_number) - Number(b.episode_number))
              .map((ep) => ({
                season_number: sNum,
                episode_number: Number(ep.episode_number),
                name: String(ep.name || "").trim() || `Episode ${ep.episode_number}`,
                overview: String(ep.overview || "").trim(),
                still_path: String(ep.still_path || "").trim(),
                air_date: String(ep.air_date || "").slice(0, 10),
                runtime: Number(ep.runtime) > 0 ? Number(ep.runtime) : undefined,
              }));

            if (episodes.length > 0) {
              return {
                season_number: sNum,
                name: String(detail?.name || sInfo.name || `Season ${sNum}`).trim(),
                overview: String(detail?.overview || sInfo.overview || "").trim(),
                poster_path: String(detail?.poster_path || sInfo.poster_path || "").trim(),
                air_date: String(detail?.air_date || sInfo.air_date || "").slice(0, 10),
                episode_count: episodes.length,
                episodes,
              };
            }

            const count = Math.min(Math.max(Number(sInfo.episode_count || 0), 0), 50);
            if (count <= 0) return null;
            return {
              season_number: sNum,
              name: String(sInfo.name || `Season ${sNum}`).trim(),
              overview: String(sInfo.overview || "").trim(),
              poster_path: String(sInfo.poster_path || "").trim(),
              air_date: String(sInfo.air_date || "").slice(0, 10),
              episode_count: count,
              episodes: Array.from({ length: count }, (_, idx) => ({
                season_number: sNum,
                episode_number: idx + 1,
                name: `Episode ${idx + 1}`,
                overview: String(sInfo.overview || "").trim(),
                still_path: String(sInfo.poster_path || "").trim(),
                air_date: "",
              })),
            };
          })
        );
        for (const item of batchResults) {
          if (item && item.episodes.length > 0) fetchedSeasons.push(item);
        }
      }
      tmdbSeasons = fetchedSeasons.sort((a, b) => a.season_number - b.season_number);
    }
  }

  let finalSeasons = tmdbSeasons;
  const resolvedImdb =
    cleanImdb ||
    (/^tt\d{5,12}$/.test(String(showMeta?.external_ids?.imdb_id || ""))
      ? String(showMeta.external_ids.imdb_id)
      : "");

  // Fallback or enrich from Cinemeta when TMDB didn't return full seasons
  if (finalSeasons.length === 0 && resolvedImdb) {
    const cinemeta = await fetchCinemetaSeriesSeasons(resolvedImdb);
    if (cinemeta?.seasons?.length) {
      finalSeasons = cinemeta.seasons;
    }
  }

  if (finalSeasons.length === 0) return null;

  const totalEpisodes = finalSeasons.reduce((sum, s) => sum + s.episodes.length, 0);
  const result = {
    ok: true,
    tmdbId: cleanTmdb,
    imdbId: resolvedImdb,
    title: String(showMeta?.name || identity.title || "").trim(),
    overview: String(showMeta?.overview || "").trim(),
    poster_path: String(showMeta?.poster_path || "").trim(),
    backdrop_path: String(showMeta?.backdrop_path || "").trim(),
    number_of_seasons: finalSeasons.length,
    number_of_episodes: totalEpisodes,
    episode_run_time: Array.isArray(showMeta?.episode_run_time) ? showMeta.episode_run_time : [],
    seasons: finalSeasons,
  };

  rememberTmdbMeta(cacheKey, result);
  if (resolvedImdb) {
    rememberTmdbMeta(`tv_seasons:${resolvedImdb}`, result);
  }
  return result;
}

