import { createRequire } from "node:module";
import express from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { config } from "./config.js";
import {
  resolveCanonicalMediaIdentity,
  resolveImdbId,
  resolveTmdbTitle,
  resolveTvSeriesDetail,
} from "./tmdb.js";
import { redis } from "./redis.js";
import { resolveImdbPlayback, resolveCloudstreamReady } from "./imdb-playback.js";
import {
  resolveAioStreamsDirect,
  resolveAioStreamsLiveDirect,
  resolveAioStreamsSources,
} from "./aiostreams.js";
import {
  normalizeAddonPlaybackIdentity,
  normalizeAddonLiveIdentity,
} from "./addon-playback-policy.js";
import { createAioHlsHandler } from "./aio-hls-proxy.js";
import { createCloudstreamHlsHandler } from "./cloudstream-hls-proxy.js";
import { createZipSliceHandler } from "./zip-slice-proxy.js";
import {
  clearUserCloudstreamCookie,
  getCloudstreamBaseUrl,
  hasExplicitCloudstreamConfig,
  hasUserCloudstreamCookie,
  loginUserCloudstreamSession,
} from "./cloudstream.js";
import { getExplicitUrlExpiryMs } from "./playback-cache-policy.js";
import { getSharedStreamCacheStats } from "./shared-stream-cache.js";
import {
  getOrCreateUserSession,
  verifySameOriginOrCustomHeader,
} from "./user-session.js";
import { getAdsConfig } from "./ads.js";
import { getIndiaLiveTvChannels } from "./live-tv.js";
import {
  enqueueBackgroundStreamtapeMirror,
  extractStreamtapeDirect,
  getCommunityStreamtapeLinks,
  getStreamtapeMirrorStats,
  getVerifiedStreamtapeCreds,
  hasStreamtapeDiscoveryConfig,
  isStreamtapeAutoMirrorEnabled,
  isStreamtapeUrl,
  resolveStreamtapeSources,
  saveCommunityStreamtapeLink,
  scoreTitleMatch,
} from "./streamtape.js";
import { checkMxPlayerHealth, resolveMxPlayerSources } from "./mxplayer.js";
import { checkYouTubeHealth, resolveYouTubeSources } from "./youtube.js";
import { checkDailymotionHealth, resolveDailymotionSources } from "./dailymotion.js";
import { checkArchiveOrgHealth, resolveArchiveOrgSources } from "./archive-org.js";
import { checkPeerTubeHealth, resolvePeerTubeSources } from "./peertube.js";
import {
  createSharedPlaybackLockMiddleware,
  getSharedPlaybackLockStats,
  invalidateL1SharedPlayback,
} from "./shared-playback-lock.js";

const require = createRequire(import.meta.url);
const { handleCatalogRoutes, checkCatalogTmdbHealth } = require("./catalogue/catalog.cjs");

export function hasStandalonePlaybackConfig() {
  return Boolean(
    process.env.AIOSTREAMS_MANIFEST_URL ||
      hasExplicitCloudstreamConfig()
  );
}

const ANIME_ONLY_SOURCE_RE =
  /\b(anikage|bakayaro\.live|hianime|aniwatch|gogoanime|animepahe|anikai|animekai|miruro|kaido\.to|zoro\.to|9anime|allanime|animeowl|aniwave|anix\.to)\b/i;

function isAnimeOnlySource(src) {
  if (!src || typeof src !== "object") return false;
  const hdrs = src.headers && typeof src.headers === "object" ? src.headers : {};
  const combined = [
    src.url,
    src.description,
    src.title,
    src.provider,
    hdrs.Referer,
    hdrs.referer,
    hdrs.Origin,
    hdrs.origin,
  ]
    .filter((v) => typeof v === "string" && v.trim())
    .join(" ");
  return ANIME_ONLY_SOURCE_RE.test(combined);
}

function isUserScopedPlaybackSource(src) {
  if (!src || typeof src !== "object") return false;
  if (src.userScoped === true) return true;
  const u = typeof src.url === "string" ? src.url : "";
  return u.includes("/api/cloudstream/hls/");
}

function filterGlobalCacheableSources(list) {
  return (Array.isArray(list) ? list : []).filter((s) => !isUserScopedPlaybackSource(s));
}

function attachCacheMeta(list, { runtimeSec = 0, imdbId = "", tmdbId = "" } = {}) {
  const clean = filterGlobalCacheableSources(list);
  if (!clean.length) return [];
  const safeRuntime = Number(runtimeSec) > 0 ? Math.round(Number(runtimeSec)) : 0;
  const safeImdb = typeof imdbId === "string" && /^tt\d{5,12}$/.test(imdbId.trim()) ? imdbId.trim() : "";
  const safeTmdb = typeof tmdbId === "string" && /^\d{1,12}$/.test(tmdbId.trim()) ? tmdbId.trim() : "";
  if (!safeRuntime && !safeImdb && !safeTmdb) return clean;
  return clean.map((s, idx) =>
    idx === 0
      ? {
          ...s,
          ...(safeRuntime > 0 ? { _runtimeSec: safeRuntime } : {}),
          ...(safeImdb ? { _imdbId: safeImdb } : {}),
          ...(safeTmdb ? { _tmdbId: safeTmdb } : {}),
        }
      : s
  );
}

function extractCacheMeta(list) {
  const arr = Array.isArray(list) ? list : [];
  let runtimeSec = 0;
  let imdbId = "";
  let tmdbId = "";
  for (const s of arr) {
    if (!s || typeof s !== "object") continue;
    const rt = Number(s._runtimeSec || 0);
    if (rt > 0 && runtimeSec <= 0) runtimeSec = rt;
    if (!imdbId && typeof s._imdbId === "string" && /^tt\d{5,12}$/.test(s._imdbId.trim())) {
      imdbId = s._imdbId.trim();
    }
    if (!tmdbId && typeof s._tmdbId === "string" && /^\d{1,12}$/.test(s._tmdbId.trim())) {
      tmdbId = s._tmdbId.trim();
    }
  }
  return { runtimeSec, imdbId, tmdbId };
}

function isDescriptiveReleaseLabel(rawTitle) {
  const s = String(rawTitle || "").trim();
  if (!s) return false;
  if (/\bS\d{1,2}\s*[.\-_ ]?\s*E\d{1,3}\b/i.test(s)) return true;
  if (/(?:^|[^0-9])(19\d{2}|20\d{2})(?![0-9])/.test(s)) return true;
  if (/[._]{2,}|[A-Za-z0-9]+\.[A-Za-z0-9]+\.[A-Za-z0-9]+/.test(s)) return true;
  return false;
}

function extractFilenameFromStreamUrl(rawUrl) {
  try {
    const pathname = new URL(String(rawUrl || "")).pathname || "";
    const last = pathname.split("/").filter(Boolean).pop() || "";
    const decoded = decodeURIComponent(last).trim();
    if (!decoded || /^[a-z0-9_-]{6,32}$/i.test(decoded)) return "";
    return decoded;
  } catch {
    return "";
  }
}

function isClearSourceTitleMismatch(src, { title = "", year = null, mediaType = "movie", season = 0, episode = 0, tmdbId = "", imdbId = "" } = {}) {
  if (!src || typeof src !== "object" || !title) return false;
  const probes = [
    String(src.title || "").trim(),
    String(src.filename || "").trim(),
    extractFilenameFromStreamUrl(src.url),
    String(src.description || "").trim(),
  ].filter((s) => isDescriptiveReleaseLabel(s));
  for (const probeText of probes) {
    const score = scoreTitleMatch(probeText, {
      title,
      year,
      mediaType,
      season,
      episode,
      tmdbId,
      imdbId,
    });
    if (score === 0) return true;
  }
  return false;
}

const NON_MOVIE_INFO_SPAM_RE =
  /\b(trailer|teaser|promo|review|revew|reaction|roast|spoof|parody|recap|summary|ending\s*explained|story\s*explained|explained|explaination|explanation|explain|analisis|analysis|fact|facts|unknown\s*facts|movie\s*info(?:rmation)?|movie\s*details|full\s*story|audio\s*story|box\s*office|verdict|gossip|making\s*of|behind\s*the\s*scenes|bts|interview|podcast|soundtrack|full\s*album|jukebox|lyrical|dialogue\s*promo|dubbing\s*artist|part\s*[1-9]\b)\b/i;

function isInfoSpamSource(src) {
  if (!src || typeof src !== "object") return false;
  const meta = `${String(src.title || "")} ${String(src.description || "")} ${String(src.filename || "")}`;
  return NON_MOVIE_INFO_SPAM_RE.test(meta);
}

function scoreHindiPriority(src) {
  let score = 0;
  let safeUrl = "";
  try {
    safeUrl = decodeURIComponent(String(src?.url || "")).replace(/[._/+&-]+/g, " ");
  } catch {
    safeUrl = String(src?.url || "");
  }
  const text = [
    ...(Array.isArray(src?.languages) ? src.languages.map(String) : []),
    String(src?.language || ""),
    String(src?.audio || ""),
    String(src?.title || ""),
    String(src?.description || ""),
    String(src?.filename || ""),
    String(src?.provider || ""),
    safeUrl,
  ]
    .join(" ")
    .toLowerCase();
  const isDual =
    /\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/.test(
      text
    );
  const hasHindi =
    isDual ||
    /(?:^|[\s._/([\-|])(?:hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)?|org[\s._-]*hin(?:di)?|hindi[\s._-]*(?:dub|dubbed|org)|hi-in)(?:$|[\s._/)\]\-|])/.test(
      text
    );
  const hasEnglish = isDual || /\b(english|eng)\b/.test(text);
  if (hasHindi && hasEnglish) score += 14000;
  else if (hasHindi) score += 12000;
  else if (/\bmulti[\s._-]*audio\b|\bmulti[\s._-]*lang/.test(text)) score += 4000;
  const prov = String(src?.provider || "").toLowerCase();
  const u = String(src?.url || "").toLowerCase();
  if (prov.includes("streamtape") || u.includes("tapecontent.net") || u.includes("streamtape")) score += 1500;
  const px = detectQualityPixels(src);
  if (px === 1080) score += 300;
  else if (px === 720) score += 200;
  else if (px > 1080) score += 160;
  else if (px === 480) score += 80;
  return score;
}

function filterValidMatchedSources(list, opts = {}) {
  const { isNonAnime = false, ...matchMeta } = opts;
  return (Array.isArray(list) ? list : [])
    .filter(
      (s) =>
        s &&
        typeof s.url === "string" &&
        s.url.length > 0 &&
        s.isYouTubeEmbed !== true &&
        String(s._detectedFormat || "").toLowerCase() !== "youtube-embed" &&
        !/youtube(?:-nocookie)?\.com\/(?:embed|watch|shorts)|youtu\.be\//i.test(s.url) &&
        !isInfoSpamSource(s) &&
        s._alive !== false &&
        s.verified !== false &&
        !(isNonAnime && isAnimeOnlySource(s)) &&
        !isClearSourceTitleMismatch(s, matchMeta)
    )
    .sort((a, b) => scoreHindiPriority(b) - scoreHindiPriority(a));
}

function queueZeroLoadStreamtapeSave(sources, { tmdbId = "", imdbId = "", mediaType = "movie", season = 0, episode = 0, title = "", year = null } = {}) {
  if (!isStreamtapeAutoMirrorEnabled()) return false;
  const candidates = pickFastMirrorCandidates(sources, 4).filter(
    (c) => c && !c.isHls && /^https?:\/\//i.test(c.url) && !/\.m3u8(?:[?#]|$)/i.test(c.url)
  );
  if (!candidates.length) return false;
  return enqueueBackgroundStreamtapeMirror({
    tmdbId,
    imdbId,
    mediaType,
    season,
    episode,
    title,
    year,
    candidates,
  });
}

function parseCandidateSizeBytes(s) {
  if (typeof s?._sizeBytes === "number" && Number.isFinite(s._sizeBytes) && s._sizeBytes > 0) {
    return s._sizeBytes;
  }
  const text = `${s?.description || ""} ${s?.title || ""} ${s?.quality || ""}`;
  const m = text.match(/\b(\d+(?:[.,]\d+)?)\s*(tib|tb|gib|gb|mib|mb)\b/i);
  if (!m) return null;
  const val = Number(m[1].replace(",", "."));
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith("t")) return Math.round(val * 1024 * 1024 * 1024 * 1024);
  if (unit.startsWith("g")) return Math.round(val * 1024 * 1024 * 1024);
  return Math.round(val * 1024 * 1024);
}

const FAST_CDN_HOST_RE =
  /(?:r2\.cloudflarestorage\.com|\.r2\.dev|b-cdn\.net|bunnycdn|hakunaymatata|pixeldrain|workers\.dev|cloudfront\.net|googleusercontent\.com|fastly\.net)/i;

const MAX_MIRROR_TARGET_BYTES = 3 * 1024 * 1024 * 1024; // 3 GB hard cap

function detectQualityPixels(s) {
  const text = `${s?.quality || ""} ${s?.description || ""} ${s?.title || ""}`.toLowerCase();
  if (/\b(2160p?|4k|uhd)\b/.test(text)) return 2160;
  if (/\b1440p?\b/.test(text)) return 1440;
  if (/\b1080p?\b/.test(text)) return 1080;
  if (/\b720p?\b/.test(text)) return 720;
  if (/\b480p?\b/.test(text)) return 480;
  if (/\b360p?\b/.test(text)) return 360;
  return 0;
}

function hasExplicitHdSource(sources) {
  if (!Array.isArray(sources)) return false;
  return sources.some((s) => {
    if (!s || typeof s.url !== "string" || isStreamtapeUrl(s.url) || /tapecontent\.net/i.test(s.url)) {
      return false;
    }
    const px = detectQualityPixels(s);
    return px === 1080 || px === 720;
  });
}

function pickFastMirrorCandidates(sources, limit = 3) {
  if (!Array.isArray(sources) || sources.length === 0) return [];
  const playable = sources.filter(
    (s) =>
      s &&
      typeof s.url === "string" &&
      /^https?:\/\//i.test(s.url) &&
      !isStreamtapeUrl(s.url) &&
      !/tapecontent\.net/i.test(s.url) &&
      // Never auto-mirror title-search-only providers into Streamtape's ID-indexed library!
      !/^(mx player|mxplayer|youtube|dailymotion|internet archive|archive_org|peertube)$/i.test(String(s.provider || "").trim()) &&
      !/mxplay\.com|googlevideo\.com|dailymotion\.com|archive\.org|cloudfront\.net\/video\/[0-9a-f]{32,}\//i.test(s.url)
  );
  if (!playable.length) return [];

  // Strict priority rule:
  // 1) If ANY 1080p or 720p source exists, ONLY mirror from HD (1080p > 720p) — never 360p/480p.
  // 2) Else if 1440p/4K or Auto HD exists, mirror from those (FFmpeg scales >1080p to 1080p <= 3GB).
  // 3) ONLY if a title solely has 480p/360p (single/SD-only quality), upload that SD source (480p > 360p).
  const hd1080Or720 = playable.filter((s) => {
    const px = detectQualityPixels(s);
    return px === 1080 || px === 720;
  });
  const hdOrAuto = playable.filter((s) => {
    const px = detectQualityPixels(s);
    return px === 0 || px >= 720;
  });
  const pool = hd1080Or720.length > 0 ? hd1080Or720 : hdOrAuto.length > 0 ? hdOrAuto : playable;

  const rank = (s) => {
    const targetUrl = String(s._finalUrl || s.url);
    const meta = `${s.quality || ""} ${s.description || ""} ${s.title || ""} ${targetUrl}`.toLowerCase();
    const px = detectQualityPixels(s);
    const isHls = s._detectedFormat === "hls" || /\.m3u8(?:[?#]|$)/i.test(targetUrl);
    const isMp4 = s._detectedFormat === "mp4" || /\.mp4(?:[?#]|$)/i.test(targetUrl);
    const isHevcOrRemux = /\b(x265|h\.?265|hevc|10bit|remux|bluray\s*remux|bdremux)\b/i.test(meta);
    const sizeBytes = parseCandidateSizeBytes(s);
    const under3Gb = sizeBytes !== null && sizeBytes > 0 && sizeBytes <= MAX_MIRROR_TARGET_BYTES;
    const over3Gb = sizeBytes !== null && sizeBytes > MAX_MIRROR_TARGET_BYTES;
    const sizeGb = sizeBytes ? sizeBytes / (1024 * 1024 * 1024) : null;

    let score = 0;

    // 1. Strict quality priority: 1080p FIRST, 720p SECOND, then 1440p/4K/Auto HD; 480p > 360p only in SD fallback
    if (px === 1080) score += 3000;
    else if (px === 720) score += 2200;
    else if (px === 1440) score += 1300; // FFmpeg scales cleanly to 1080p <= 3GB
    else if (px >= 2160) score += 1100; // FFmpeg scales cleanly to 1080p <= 3GB
    else if (px === 0) score += 900; // Auto HD
    else if (px === 480) score += 400; // SD-only fallback
    else score += 100; // 360p SD-only fallback

    // 2. Strongly prefer <= 3 GB files so remotedl or FFmpeg copy-remux finishes ultra-fast
    if (under3Gb) {
      score += 650;
      if (sizeGb !== null && sizeGb <= 2.4) score += 150;
    } else if (over3Gb) {
      if (sizeGb !== null && sizeGb <= 6.0) score -= 250;
      else if (sizeGb !== null && sizeGb <= 12.0) score -= 600;
      else score -= 1400; // huge 20-50GB remuxes take too long to download/transcode
    }

    // 3. Container & codec speed bonus (direct MP4/MKV <= 3GB uploads in ~20-30s)
    if (isMp4 && !isHevcOrRemux) score += 350;
    else if (!isHls && !isHevcOrRemux) score += 250;
    else if (isHls) score += 180;
    if (isHevcOrRemux) score -= 280;

    if (FAST_CDN_HOST_RE.test(targetUrl)) score += 150;
    if (typeof s._latencyMs === "number" && s._latencyMs > 0 && s._latencyMs < 1500) {
      score += 80;
    }
    return score;
  };

  const ranked = [...pool].sort((a, b) => rank(b) - rank(a));
  // Ensure BOTH 1080p and 720p candidates are represented when both exist so Streamtape can save both tiers
  const selected = [];
  const pickedUrls = new Set();
  const pushItem = (item) => {
    if (!item || pickedUrls.has(item.url) || selected.length >= limit) return;
    pickedUrls.add(item.url);
    selected.push(item);
  };
  const top1080 = ranked.filter((s) => detectQualityPixels(s) === 1080);
  const top720 = ranked.filter((s) => detectQualityPixels(s) === 720);
  if (top1080.length > 0 && top720.length > 0) {
    pushItem(top1080[0]);
    pushItem(top720[0]);
    for (const s of top1080.slice(1)) pushItem(s);
    for (const s of top720.slice(1)) pushItem(s);
  }
  for (const s of ranked) pushItem(s);

  return selected.map((s) => {
      const targetUrl = String(s._finalUrl || s.url);
      const meta = `${s.quality || ""} ${s.description || ""} ${s.title || ""} ${targetUrl}`.toLowerCase();
      const sizeBytes = parseCandidateSizeBytes(s);
      const px = detectQualityPixels(s);
      const isHls = s._detectedFormat === "hls" || /\.m3u8(?:[?#]|$)/i.test(targetUrl);
      const isMp4 = s._detectedFormat === "mp4" || /\.mp4(?:[?#]|$)/i.test(targetUrl);
      const isHevc = /\b(x265|h\.?265|hevc|10bit|av1|vp9)\b/i.test(meta);
      const cleanQuality =
        px === 1080
          ? "1080p"
          : px === 720
            ? "720p"
            : px === 480
              ? "480p"
              : px === 360
                ? "360p"
                : s.quality || "";
      return {
        url: String(s.url),
        headers: s.headers || {},
        quality: cleanQuality,
        qualityPx: px,
        languages: Array.isArray(s.languages) ? s.languages : [],
        isHls,
        isMp4,
        isHevc,
        format: s._detectedFormat || (isHls ? "hls" : isMp4 ? "mp4" : "mkv"),
        sizeBytes,
      };
    });
}

const BG_QUALITY_SCAN_COOLDOWN = new Map(); // dedupKey -> expiresAt
const BG_QUALITY_SCAN_TTL_MS = 30 * 60 * 1000;

const BG_FULL_ENRICH_INFLIGHT = new Map(); // scanKey -> Promise<Array<object>>

function getSourceLanguagePriority(s) {
  const langs = Array.isArray(s?.languages)
    ? s.languages.map((l) => String(l || "").toLowerCase())
    : [];
  let safeUrl = "";
  try {
    safeUrl = decodeURIComponent(String(s?.url || "")).replace(/[._/+&-]+/g, " ");
  } catch {
    safeUrl = String(s?.url || "");
  }
  const meta = [
    s?.title || "",
    s?.description || "",
    s?.provider || "",
    safeUrl,
    langs.join(" "),
  ]
    .join(" ")
    .toLowerCase();
  const isDual =
    /\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(
      meta
    );
  const hasHindi =
    isDual ||
    langs.some((l) => l === "hindi" || l === "hin" || l === "hi") ||
    /(?:^|[\s._/([\-|])(?:hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)?|org[\s._-]*hin(?:di)?|hindi[\s._-]*(?:dub|dubbed|org)|hi-in)(?:$|[\s._/)\]\-|])/i.test(
      meta
    );
  const hasEnglish =
    isDual ||
    langs.some((l) => l === "english" || l === "eng" || l === "en") ||
    /\b(english|eng)\b/i.test(meta);
  if (hasHindi && hasEnglish) return 10000;
  if (hasHindi) return 8000;
  if (/\bmulti[\s._-]*audio\b|\bmulti[\s._-]*lang/i.test(meta)) return 2500;
  return 0;
}

function sortStreamtapeHdFirst(list) {
  if (!Array.isArray(list) || list.length <= 1) return Array.isArray(list) ? list : [];
  const score = (s) => {
    const langBonus = getSourceLanguagePriority(s);
    const px = detectQualityPixels(s);
    let qScore = 40;
    if (px === 1080) qScore = 300;
    else if (px === 720) qScore = 200;
    else if (px === 0) qScore = 150;
    else if (px > 1080) qScore = 180;
    else if (px === 480) qScore = 80;
    return langBonus + qScore;
  };
  return [...list].sort((a, b) => score(b) - score(a));
}

/**
 * When a movie/episode is already playing hand-to-hand from Streamtape (e.g. 1080p is present,
 * or 720p is present), silently scan AIOStreams + CloudStream in the background to save the
 * missing HD tier (720p if 1080p is present, or 1080p if 720p is present) to Streamtape.
 * Zero latency added to active playback; deduplicated with a 30-min cooldown per title.
 */
/**
 * Gives ID-exact providers (Streamtape TMDB/IMDb, AIOStreams IMDb/TMDB, CloudStream ID)
 * priority over title-search-only providers (MX Player, YouTube).
 * If all ID-exact providers finish empty, title-search wins immediately (0ms extra wait);
 * otherwise title-search waits up to `graceMs` so an ID-exact match can win cleanly first.
 */
function waitForIdExactPriority(titlePromise, idExactSettledPromise, graceMs = 1800, timerBag = null) {
  return titlePromise.then(async (result) => {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, graceMs);
      if (Array.isArray(timerBag)) timerBag.push(timer);
      void idExactSettledPromise.then(finish, finish);
    });
    return result;
  });
}

function triggerBackgroundMissingQualityMirror({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  title = "",
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  originalLanguage = "",
  originCountries = [],
  isNonAnime = false,
  userSessionId = "",
  existingSources = [],
  cacheKeys = [],
  redisClient = null,
  forceFullScan = false,
}) {
  const idPart = tmdbId || imdbId || title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 40);
  if (!idPart) return Promise.resolve(existingSources);

  const scanKey = `${mediaType}:${idPart}:${season}:${episode}:${isNonAnime ? "live" : "any"}`;
  const inflightExisting = BG_FULL_ENRICH_INFLIGHT.get(scanKey);
  if (inflightExisting) return inflightExisting;

  const now = Date.now();
  const until = BG_QUALITY_SCAN_COOLDOWN.get(scanKey) || 0;
  if (!forceFullScan && until > now) {
    return Promise.resolve(existingSources);
  }
  if (BG_QUALITY_SCAN_COOLDOWN.size > 400) {
    const oldest = BG_QUALITY_SCAN_COOLDOWN.keys().next().value;
    if (oldest) BG_QUALITY_SCAN_COOLDOWN.delete(oldest);
  }
  BG_QUALITY_SCAN_COOLDOWN.set(scanKey, now + BG_QUALITY_SCAN_TTL_MS);

  const promise = (async () => {
    try {
      const tasks = [];
      if ((imdbId || tmdbId) && process.env.AIOSTREAMS_MANIFEST_URL) {
        tasks.push(
          resolveAioStreamsSources(imdbId || `tmdb:${tmdbId}`, mediaType, season, episode, {
            tmdbId,
            title,
            originalTitle: originalTitle || title,
            year,
            originalLanguage,
            runtimeSec,
            collectAll: true,
          })
            .then((list) =>
              (Array.isArray(list) ? list : []).filter(
                (s) => s && s._alive === true && s.verified === true && !(isNonAnime && isAnimeOnlySource(s))
              )
            )
            .catch(() => [])
        );
      }
      if (hasExplicitCloudstreamConfig() && title) {
        tasks.push(
          resolveCloudstreamReady({
            imdbId: imdbId || `tmdb:${tmdbId}`,
            mediaType,
            season,
            episode,
            title,
            year,
            userSessionId,
          })
            .then((cs) => {
              if (!cs || !cs.url || (isNonAnime && isAnimeOnlySource(cs))) return [];
              const isHls = Boolean(cs.proxied) || /\.m3u8(?:[?#]|$)/i.test(cs.url);
              return [
                {
                  id: "cloudstream-bg",
                  provider: cs.provider || "cloudstream",
                  quality: cs.quality || "Auto HD",
                  url: cs.url,
                  headers: cs.headers || {},
                  contentType: isHls ? "application/vnd.apple.mpegurl" : "",
                  _detectedFormat: isHls ? "hls" : undefined,
                  ...(cs.proxied ? { userScoped: true } : {}),
                  _alive: true,
                  verified: true,
                },
              ];
            })
            .catch(() => [])
        );
      }
      const isIndianTitle =
        String(originalLanguage || "").toLowerCase() === "hi" ||
        (Array.isArray(originCountries) && originCountries.includes("IN"));
      if (title && isIndianTitle) {
        tasks.push(
          resolveMxPlayerSources({
            title,
            originalTitle: originalTitle || title,
            year,
            runtimeSec,
            originalLanguage,
            originCountries,
            mediaType,
            season,
            episode,
          }).catch(() => [])
        );
      }
      if (tmdbId || hasStreamtapeDiscoveryConfig()) {
        tasks.push(
          resolveStreamtapeSources({
            tmdbId,
            imdbId,
            mediaType,
            season,
            episode,
            title,
            year,
          })
            .then((list) => sortStreamtapeHdFirst(Array.isArray(list) ? list : []))
            .catch(() => [])
        );
      }

      const settled = await Promise.race([
        Promise.allSettled(tasks),
        new Promise((resolve) => setTimeout(() => resolve([]), 13500)),
      ]);

      const discovered = [];
      for (const r of Array.isArray(settled) ? settled : []) {
        if (r && r.status === "fulfilled" && Array.isArray(r.value)) {
          discovered.push(...r.value);
        }
      }

      const merged = [];
      const seenUrls = new Set();
      const pushUnique = (item) => {
        if (!item || typeof item.url !== "string" || !item.url || seenUrls.has(item.url)) return;
        if (isNonAnime && isAnimeOnlySource(item)) return;
        seenUrls.add(item.url);
        merged.push(item);
      };
      for (const s of existingSources) pushUnique(s);
      for (const s of discovered) pushUnique(s);

      // Only fall back to fuzzy title-search web providers if ID-exact sources are completely empty
      if (merged.length === 0 && title) {
        const fbTasks = [
          resolveMxPlayerSources({
            title,
            originalTitle: originalTitle || title,
            year,
            runtimeSec,
            originalLanguage,
            originCountries,
            mediaType,
            season,
            episode,
          }).catch(() => []),
          resolveDailymotionSources({
            title,
            originalTitle: originalTitle || title,
            year,
            runtimeSec,
            mediaType,
            season,
            episode,
          }).catch(() => []),
          resolveYouTubeSources({
            title,
            originalTitle: originalTitle || title,
            year,
            runtimeSec,
            mediaType,
            season,
            episode,
          }).catch(() => []),
        ];
        if (mediaType === "movie") {
          fbTasks.push(
            resolveArchiveOrgSources({
              title,
              originalTitle: originalTitle || title,
              year,
              runtimeSec,
              mediaType,
            }).catch(() => []),
            resolvePeerTubeSources({
              title,
              originalTitle: originalTitle || title,
              year,
              runtimeSec,
              mediaType,
            }).catch(() => [])
          );
        }
        const fbSettled = await Promise.allSettled(fbTasks);
        for (const r of fbSettled) {
          if (r && r.status === "fulfilled" && Array.isArray(r.value)) {
            for (const s of r.value) pushUnique(s);
          }
        }
      }

      // Save full merged multi-provider list back into Redis so player Quality/Sources menu gets every quality!
      if (merged.length > 0) {
        merged.sort((a, b) => scoreHindiPriority(b) - scoreHindiPriority(a));
      }
      const cacheableMerged = filterGlobalCacheableSources(merged);
      if (cacheableMerged.length > 0) {
        cacheableMerged.sort((a, b) => scoreHindiPriority(b) - scoreHindiPriority(a));
      }
      const cacheableWithMeta = attachCacheMeta(cacheableMerged, { runtimeSec, imdbId, tmdbId });
      if (redisClient && Array.isArray(cacheKeys) && cacheKeys.length > 0 && cacheableWithMeta.length > 0) {
        for (const ck of cacheKeys) {
          if (!ck) continue;
          await redisClient.set(ck, JSON.stringify(cacheableWithMeta), { EX: 600 }).catch(() => {});
          await redisClient.set(`${ck}:full`, "1", { EX: 600 }).catch(() => {});
        }
        if (cacheableWithMeta.length > existingSources.length) {
          invalidateL1SharedPlayback(`:${idPart}:`);
        }
      }

      return merged;
    } catch {
      return existingSources;
    } finally {
      BG_FULL_ENRICH_INFLIGHT.delete(scanKey);
    }
  })();

  BG_FULL_ENRICH_INFLIGHT.set(scanKey, promise);
  return promise;
}

export function hasStandaloneCatalogConfig() {
  return Boolean(
    process.env.TMDB_API_KEY ||
      process.env.TMDB_RELAY_URL
  );
}

export function createFlixboxBackendRouter() {
  const router = express.Router();

  const rateLimitKeyGenerator = (req) => {
    const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const rawIp = fwd || req.ip || req.socket?.remoteAddress || "127.0.0.1";
    return ipKeyGenerator(rawIp);
  };

  const limiter = rateLimit({
    windowMs: 60 * 1000,
    max: 180,
    standardHeaders: true,
    legacyHeaders: false,
    validate: {
      xForwardedForHeader: false,
      forwardedHeader: false,
      trustProxy: false,
    },
    keyGenerator: rateLimitKeyGenerator,
  });

  // High-concurrency session-aware playback limiter (supports thousands of concurrent users
  // behind mobile carrier NAT / shared proxies while protecting against single-client abuse)
  const playbackLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 600,
    standardHeaders: true,
    legacyHeaders: false,
    validate: {
      xForwardedForHeader: false,
      forwardedHeader: false,
      trustProxy: false,
    },
    keyGenerator: (req) => {
      const baseIp = rateLimitKeyGenerator(req);
      const sess = String(
        req.headers["x-flixbox-session"] ||
          req.headers["x-user-id"] ||
          req.headers["x-forwarded-for"] ||
          ""
      )
        .trim()
        .slice(0, 80);
      return sess ? `${baseIp}:${sess}` : baseIp;
    },
  });

  const imdbSourcesSharedLock = createSharedPlaybackLockMiddleware({ routeTag: "imdb-sources" });
  const tmdbSharedLock = createSharedPlaybackLockMiddleware({ routeTag: "tmdb" });

  // Cache-Control for /api/catalog/* is set by each handler only when non-empty 200 responses are returned.

  // Sort OTT category browse results: latest year first, Indian + international balance
  router.use((req, res, next) => {
    const pathname = String(req.path || req.url || "").split("?")[0];
    if (pathname !== "/api/catalog/category") return next();

    function sortCatalogue(value) {
      if (Array.isArray(value)) {
        const items = value.map(sortCatalogue);
        const dateOf = (x) =>
          String(
            x?.release_date ||
              x?.first_air_date ||
              x?.releaseDate ||
              x?.firstAirDate ||
              x?.year ||
              ""
          ).slice(0, 10);
        const yearOf = (x) => {
          const y = parseInt(dateOf(x).slice(0, 4), 10);
          return Number.isFinite(y) ? y : 0;
        };
        const indianLanguages = new Set([
          "hi", "ta", "te", "ml", "kn", "bn", "mr",
          "pa", "gu", "ur", "or", "as", "mai", "ks", "sd",
        ]);
        const isIndian = (x) => {
          const countries = Array.isArray(x?.original_country)
            ? x.original_country
            : Array.isArray(x?.origin_country)
              ? x.origin_country
              : [];
          return (
            countries.includes("IN") ||
            indianLanguages.has(String(x?.original_language || "").toLowerCase())
          );
        };
        const isCatalog =
          items.length > 1 &&
          items.filter(
            (x) => x && typeof x === "object" && !Array.isArray(x) && yearOf(x) > 0
          ).length >= 2;
        if (!isCatalog) return items;

        const years = [...new Set(items.map(yearOf).filter(Boolean))].sort((a, b) => b - a);
        const result = [];
        for (const year of years) {
          const group = items.filter((x) => yearOf(x) === year);
          const byDatePopularity = (a, b) =>
            dateOf(b).localeCompare(dateOf(a)) ||
            (Number(b?.popularity) || 0) - (Number(a?.popularity) || 0);
          const indian = group.filter(isIndian).sort(byDatePopularity);
          const international = group.filter((x) => !isIndian(x)).sort(byDatePopularity);
          while (indian.length || international.length) {
            if (indian.length) result.push(indian.shift());
            if (international.length) result.push(international.shift());
          }
        }
        result.push(...items.filter((x) => !yearOf(x)));
        return result;
      }
      if (value && typeof value === "object") {
        const result = { ...value };
        for (const key of Object.keys(result)) {
          result[key] = sortCatalogue(result[key]);
        }
        return result;
      }
      return value;
    }

    const originalJson = res.json.bind(res);
    res.json = (body) => originalJson(sortCatalogue(body));
    next();
  });

  // Dedicated full multi-season + episode detail route for TV series (TMDB + Cinemeta fallback).
  // Runs BEFORE standalone/hybrid catalog fallthrough so Search, Home, Related, and Continue Watching
  // series cards ALWAYS display all real seasons and exact episode lists (e.g. Asur S1-S2, FROM S1-S3).
  router.get("/api/catalog/series-detail", async (req, res) => {
    try {
      const tmdbId = String(req.query.tmdbId || req.query.id || "").trim();
      const imdbId = String(req.query.imdbId || "").trim();
      const title = String(req.query.title || "").trim().slice(0, 200);
      const rawYear = Number(req.query.year);
      const year =
        Number.isInteger(rawYear) && rawYear >= 1888 && rawYear <= 2100 ? rawYear : null;

      if (!tmdbId && !imdbId && !title) {
        return res.status(400).json({ ok: false, error: "tmdbId, imdbId, or title required" });
      }

      const detail = await resolveTvSeriesDetail({ tmdbId, imdbId, title, year });
      if (!detail || !Array.isArray(detail.seasons) || detail.seasons.length === 0) {
        return res.status(404).json({ ok: false, error: "Series seasons unavailable" });
      }
      res.setHeader("Cache-Control", "public, max-age=3600, stale-while-revalidate=7200");
      return res.json(detail);
    } catch {
      return res.status(502).json({ ok: false, error: "Series detail lookup failed" });
    }
  });

  router.get("/api/catalog/health", async (_req, res) => {
    try {
      const report = await checkCatalogTmdbHealth();
      res.set("Cache-Control", "no-store");
      return res.json(report);
    } catch (err) {
      res.set("Cache-Control", "no-store");
      return res.status(500).json({ ok: false, error: String(err?.message || "catalog_health_error") });
    }
  });

  // Mount standalone catalog routes when local TMDB credentials exist (or AIOStreams addon catalog endpoints);
  // otherwise fall through cleanly to server-core upstream/Cinemeta catalog handler.
  router.use((req, res, next) => {
    if (!req.path.startsWith("/api/catalog") && !req.path.startsWith("/api/search")) {
      return next();
    }
    const isAddonCatalog =
      req.path === "/api/catalog/addon-category" || req.path === "/api/catalog/addon-search";
    if (!hasStandaloneCatalogConfig() && !(isAddonCatalog && process.env.AIOSTREAMS_MANIFEST_URL)) {
      return next();
    }
    const urlObj = new URL(req.originalUrl, `http://${req.headers.host || "localhost"}`);
    Promise.resolve(handleCatalogRoutes(req, res, urlObj))
      .then((handled) => {
        if (!handled && !res.headersSent) next();
      })
      .catch(() => {
        if (!res.headersSent) next();
      });
  });

  let standaloneReachabilityCache = { ts: 0, reachable: false, checked: false };
  let standaloneReachabilityInflight = null;

  async function isStandalonePlaybackReachable() {
    if (!hasStandalonePlaybackConfig()) return false;
    const now = Date.now();
    const ttlMs = standaloneReachabilityCache.reachable ? 60_000 : 5 * 60_000;
    if (standaloneReachabilityCache.checked && now - standaloneReachabilityCache.ts < ttlMs) {
      return standaloneReachabilityCache.reachable;
    }
    if (standaloneReachabilityInflight) return standaloneReachabilityInflight;

    standaloneReachabilityInflight = (async () => {
      const checks = [];
      const aioUrl = String(process.env.AIOSTREAMS_MANIFEST_URL || "").trim();
      if (aioUrl) {
        checks.push(
          fetch(aioUrl, { signal: AbortSignal.timeout(1000) })
            .then((r) => r.ok)
            .catch(() => false)
        );
      }
      if (hasExplicitCloudstreamConfig()) {
        const csUrl = getCloudstreamBaseUrl();
        checks.push(
          fetch(`${csUrl}/`, { signal: AbortSignal.timeout(1000) })
            .then((r) => r.ok || r.status < 500)
            .catch(() => false)
        );
      }
      const results = await Promise.all(checks);
      const reachable = results.some(Boolean);
      standaloneReachabilityCache = { ts: Date.now(), reachable, checked: true };
      return reachable;
    })().finally(() => {
      standaloneReachabilityInflight = null;
    });
    return standaloneReachabilityInflight;
  }

  const hasExternalUpstreamProxy = Boolean(
    String(process.env.UPSTREAM_API_URL || process.env.VITE_API_TARGET || "").trim()
  );

  // Non-blocking startup warm-up only when external upstream proxy exists
  if (hasExternalUpstreamProxy && hasStandalonePlaybackConfig()) {
    setTimeout(() => {
      void isStandalonePlaybackReachable().catch(() => {});
    }, 300);
  }

  const requireStandalonePlayback = (_req, _res, next) => {
    // In standalone mode (no external UPSTREAM_API_URL), routes.js is ALWAYS the primary
    // playback handler across Streamtape, AIOStreams, CloudStream, MX Player, Dailymotion,
    // Archive.org, PeerTube, and YouTube Direct — never skip to server-core fallback.
    if (!hasExternalUpstreamProxy) return next();
    if (!hasStandalonePlaybackConfig()) return next("route");
    void isStandalonePlaybackReachable()
      .then((reachable) => {
        if (!reachable) return next("route");
        return next();
      })
      .catch(() => next("route"));
  };

  const requireSameOriginPost = (req, res, next) => {
    if (!verifySameOriginOrCustomHeader(req)) {
      return res.status(403).json({ ok: false, error: "origin_not_allowed" });
    }
    return next();
  };

  // Standalone IMDb playback route (when local AIOStreams/CloudStream env is configured)
  router.post("/api/playback/imdb", requireStandalonePlayback, requireSameOriginPost, limiter, express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const userSessionId = getOrCreateUserSession(req, res);
      const isNonAnime = req.body?.isAnime === false;
      const result = await resolveImdbPlayback({
        imdbId: req.body?.imdbId,
        tmdbId: req.body?.tmdbId,
        mediaType: req.body?.type || req.body?.mediaType || "movie",
        title: req.body?.title,
        year: req.body?.year,
        season: req.body?.season,
        episode: req.body?.episode,
        forceRefresh: req.body?.forceRefresh === true,
        userSessionId,
      });
      if (result.status === "ready" && !(isNonAnime && isAnimeOnlySource(result))) {
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          status: "ready",
          imdbId: result.imdbId,
          type: result.mediaType,
          season: result.season,
          episode: result.episode,
          provider: result.provider,
          url: result.url,
          headers: result.headers || {},
          quality: result.quality || null,
          cached: Boolean(result.cached),
        });
      }
      if (result.status === "processing") {
        return res.status(202).json({ ok: true, status: "processing" });
      }
      // Fallback: check multi-source AIOStreams list (filtered for non-anime) so titles with 720p/480p/MKV resolve immediately
      const rawImdbId = String(req.body?.imdbId || "").trim();
      const rawType = String(req.body?.type || req.body?.mediaType || "movie").toLowerCase();
      const normType = ["series", "tv", "episode"].includes(rawType) ? "tv" : "movie";
      const sNum = normType === "tv" ? Number(req.body?.season) : 0;
      const eNum = normType === "tv" ? Number(req.body?.episode) : 0;
      if (/^tt\d{5,12}$/.test(rawImdbId)) {
        const altSources = await resolveAioStreamsSources(rawImdbId, normType, sNum, eNum, {
          title: String(req.body?.title || "").trim(),
          year: req.body?.year ?? null,
        });
        const filteredAlt = isNonAnime ? altSources.filter((s) => !isAnimeOnlySource(s)) : altSources;
        if (filteredAlt.length > 0) {
          const top = filteredAlt[0];
          res.set("Cache-Control", "no-store");
          return res.json({
            ok: true,
            status: "ready",
            imdbId: rawImdbId,
            type: normType,
            season: sNum,
            episode: eNum,
            provider: top.provider || "FlixBox",
            url: top.url,
            headers: top.headers || {},
            quality: top.quality || null,
            languages: top.languages || [],
            description: top.description || "",
            contentType: top.contentType || "",
            cached: false,
          });
        }
      }
      // Automatic zero-config fallback: race MX Player (1080p Ad-Free HLS) + YouTube (Verified Ad-Free)
      const fbTitle = String(req.body?.title || "").trim().slice(0, 200);
      const fbRawYear = req.body?.year == null ? null : Number(req.body.year);
      const fbYear =
        Number.isInteger(fbRawYear) && fbRawYear >= 1888 && fbRawYear <= 2100 ? fbRawYear : null;
      if (fbTitle) {
        const directFallback = await Promise.any([
          resolveMxPlayerSources({
            title: fbTitle,
            year: fbYear,
            mediaType: normType,
            season: sNum,
            episode: eNum,
          }).then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("mx_empty");
            return list[0];
          }),
          resolveYouTubeSources({
            title: fbTitle,
            year: fbYear,
            mediaType: normType,
            season: sNum,
            episode: eNum,
          }).then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("yt_empty");
            return list[0];
          }),
        ]).catch(() => null);
        if (directFallback?.url) {
          res.set("Cache-Control", "no-store");
          return res.json({
            ok: true,
            status: "ready",
            ...(rawImdbId ? { imdbId: rawImdbId } : {}),
            type: normType,
            season: sNum,
            episode: eNum,
            provider: directFallback.provider,
            url: directFallback.url,
            headers: directFallback.headers || {},
            quality: directFallback.quality || null,
            languages: directFallback.languages || [],
            description: directFallback.description || "",
            contentType: directFallback.contentType || "",
            cached: false,
            fallbackUsed: true,
          });
        }
      }
      return res.status(404).json({
        ok: false,
        status: "unavailable",
        reason: result.reason || "no_playable_source",
      });
    } catch (error) {
      const message = String(error?.message || "playback_error");
      const clientError = [
        "invalid_imdb_id",
        "invalid_media_type",
        "invalid_episode",
        "invalid_year",
      ].includes(message);
      return res.status(clientError ? 400 : 502).json({
        ok: false,
        error: clientError ? message : "playback_resolution_failed",
      });
    }
  });

  router.post("/api/playback/addon", requireStandalonePlayback, requireSameOriginPost, limiter, express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const userSessionId = getOrCreateUserSession(req, res);
      const rawAddonBody = req.body && typeof req.body === "object" ? { ...req.body } : {};
      if (!rawAddonBody.itemId) {
        rawAddonBody.itemId =
          rawAddonBody.imdbId || rawAddonBody.tmdbId || rawAddonBody.id || "";
      }
      const { itemId, mediaType, season, episode } = normalizeAddonPlaybackIdentity(rawAddonBody);
      const canonical = await resolveCanonicalMediaIdentity({
        tmdbId: /^\d{1,12}$/.test(itemId) ? itemId : req.body?.tmdbId,
        imdbId: /^tt\d{5,12}$/.test(itemId) ? itemId : req.body?.imdbId,
        mediaType,
        title: req.body?.title,
        year: req.body?.year,
      });
      let streamId = canonical.imdbId || itemId;
      let resolvedImdbId = canonical.imdbId || null;
      if (!resolvedImdbId && /^\d{1,12}$/.test(itemId)) {
        const imdbCacheKey = `flixbox:v1:tmdb-imdb:${mediaType}:${itemId}`;
        const cachedImdbId = await redis.get(imdbCacheKey).catch(() => null);
        if (cachedImdbId && /^tt\d+$/.test(cachedImdbId)) {
          resolvedImdbId = cachedImdbId;
        } else {
          try {
            resolvedImdbId = await resolveImdbId(itemId, mediaType);
            await redis.set(imdbCacheKey, resolvedImdbId, { EX: 604800 }).catch(() => {});
          } catch {}
        }
        if (resolvedImdbId) streamId = resolvedImdbId;
      }
      const isNonAnime = req.body?.isAnime === false;
      const addonTitle = canonical.title || String(req.body?.title || "").trim();
      const addonOriginalTitle = canonical.originalTitle || addonTitle;
      const addonYear = canonical.year ?? (req.body?.year ? Number(req.body.year) : null);

      // Step 1/2/3 unified on /api/playback/addon: race ID-exact + direct providers with 0ms artificial delay
      const aioLeg =
        (resolvedImdbId || canonical.tmdbId) && process.env.AIOSTREAMS_MANIFEST_URL
          ? resolveAioStreamsSources(
              resolvedImdbId || `tmdb:${canonical.tmdbId}`,
              mediaType,
              season,
              episode,
              {
                tmdbId: canonical.tmdbId,
                title: addonTitle,
                originalTitle: addonOriginalTitle,
                year: addonYear,
                originalLanguage: canonical.originalLanguage || "",
                runtimeSec: canonical.runtimeSec || 0,
                allowColdRetry: false,
              }
            ).then((list) => {
              const clean = filterValidMatchedSources(list, {
                title: addonTitle,
                year: addonYear,
                mediaType,
                season,
                episode,
                tmdbId: canonical.tmdbId || "",
                imdbId: resolvedImdbId || "",
                isNonAnime,
              });
              if (!clean.length) throw new Error("aio_empty");
              return { provider: "aiostreams", sources: clean };
            })
          : Promise.reject(new Error("no_id"));

      const stLeg =
        canonical.tmdbId || resolvedImdbId || hasStreamtapeDiscoveryConfig()
          ? resolveStreamtapeSources({
              tmdbId: canonical.tmdbId,
              imdbId: resolvedImdbId || "",
              mediaType,
              season,
              episode,
              title: addonTitle,
              year: addonYear,
            }).then((list) => {
              const clean = filterValidMatchedSources(list, {
                title: addonTitle,
                year: addonYear,
                mediaType,
                season,
                episode,
                tmdbId: canonical.tmdbId || "",
                imdbId: resolvedImdbId || "",
                isNonAnime,
              });
              if (!clean.length) throw new Error("st_empty");
              return { provider: "streamtape", sources: clean };
            })
          : Promise.reject(new Error("no_st"));

      const csLeg =
        hasExplicitCloudstreamConfig() && addonTitle
          ? resolveCloudstreamReady({
              imdbId: resolvedImdbId || (canonical.tmdbId ? `tmdb:${canonical.tmdbId}` : itemId),
              mediaType,
              season,
              episode,
              title: addonTitle,
              year: addonYear,
              userSessionId,
            }).then((cs) => {
              if (!cs?.url || (isNonAnime && isAnimeOnlySource(cs))) throw new Error("cs_empty");
              return { provider: cs.provider || "cloudstream", sources: [cs] };
            })
          : Promise.reject(new Error("no_cs"));

      const mxLeg = addonTitle
        ? resolveMxPlayerSources({
            title: addonTitle,
            originalTitle: addonOriginalTitle,
            year: addonYear,
            runtimeSec: canonical.runtimeSec || 0,
            originalLanguage: canonical.originalLanguage || "",
            originCountries: canonical.originCountries || [],
            mediaType,
            season,
            episode,
          }).then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("mx_empty");
            return { provider: "mxplayer", sources: list };
          })
        : Promise.reject(new Error("no_title"));

      const ytLeg = addonTitle
        ? resolveYouTubeSources({
            title: addonTitle,
            originalTitle: addonOriginalTitle,
            year: addonYear,
            runtimeSec: canonical.runtimeSec || 0,
            mediaType,
            season,
            episode,
          }).then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("yt_empty");
            return { provider: "flixbox-direct", sources: list };
          })
        : Promise.reject(new Error("no_yt"));

      const dmLeg = addonTitle
        ? resolveDailymotionSources({
            title: addonTitle,
            originalTitle: addonOriginalTitle,
            year: addonYear,
            runtimeSec: canonical.runtimeSec || 0,
            mediaType,
            season,
            episode,
          }).then((list) => {
            if (!Array.isArray(list) || !list.length) throw new Error("dm_empty");
            return { provider: "dailymotion", sources: list };
          })
        : Promise.reject(new Error("no_dm"));

      const win = await Promise.any([aioLeg, stLeg, csLeg, mxLeg, ytLeg, dmLeg]).catch(() => null);
      if (!win || !win.sources.length) {
        return res.status(404).json({
          ok: true,
          status: "unavailable",
          reason: "NO_PLAYABLE_SOURCE",
          itemId,
          ...(resolvedImdbId ? { imdbId: resolvedImdbId } : {}),
        });
      }
      if (win.provider !== "streamtape") {
        queueZeroLoadStreamtapeSave(win.sources, {
          tmdbId: canonical.tmdbId || "",
          imdbId: resolvedImdbId || "",
          mediaType,
          season,
          episode,
          title: addonTitle,
          year: addonYear,
        });
      }
      const top = win.sources[0];
      res.set("Cache-Control", "no-store");
      return res.json({
        ok: true,
        status: "ready",
        itemId,
        ...(canonical.tmdbId ? { tmdbId: canonical.tmdbId } : {}),
        ...(resolvedImdbId ? { imdbId: resolvedImdbId } : {}),
        ...(canonical.runtimeSec > 0 ? { runtimeSec: canonical.runtimeSec } : {}),
        type: mediaType,
        season,
        episode,
        provider: win.provider,
        url: top.url,
        headers: top.headers || {},
        quality: top.quality || null,
        sources: win.sources,
      });
    } catch (error) {
      const message = String(error?.message || "addon_playback_resolution_failed");
      const clientError = [
        "invalid_addon_item_id",
        "unsupported_addon_playback_type",
        "invalid_episode",
      ].includes(message);
      return res.status(clientError ? 400 : 502).json({
        ok: false,
        error: clientError ? message : "addon_playback_resolution_failed",
      });
    }
  });

  router.post("/api/playback/addon-live", requireStandalonePlayback, limiter, express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const { itemId, mediaType } = normalizeAddonLiveIdentity(req.body || {});
      const result = await resolveAioStreamsLiveDirect(itemId, mediaType);
      if (!result?.url || result.verified !== true) {
        return res.status(404).json({
          ok: false,
          status: "unavailable",
          reason: "AIOSTREAMS_NO_VERIFIED_LIVE_SOURCE",
        });
      }
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, status: "ready", ...result });
    } catch (error) {
      const message = String(error?.message || "live_playback_error");
      const clientError = ["invalid_live_item_id", "unsupported_live_media_type"].includes(message);
      return res.status(clientError ? 400 : 502).json({
        ok: false,
        error: clientError ? message : "live_playback_resolution_failed",
      });
    }
  });

  router.post("/api/playback/imdb/refresh", requireStandalonePlayback, requireSameOriginPost, limiter, express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const userSessionId = getOrCreateUserSession(req, res);
      const result = await resolveImdbPlayback({
        imdbId: req.body?.imdbId,
        mediaType: req.body?.type || req.body?.mediaType || "movie",
        title: req.body?.title,
        year: req.body?.year,
        season: req.body?.season,
        episode: req.body?.episode,
        forceRefresh: true,
        userSessionId,
      });
      if (result.status === "ready") {
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          status: "ready",
          imdbId: result.imdbId,
          type: result.mediaType,
          season: result.season,
          episode: result.episode,
          provider: result.provider,
          url: result.url,
          headers: result.headers || {},
          quality: result.quality || null,
          refreshed: true,
        });
      }
      if (result.status === "processing") {
        return res.status(202).json({ ok: true, status: "processing" });
      }
      return res.status(404).json({
        ok: false,
        status: "unavailable",
        reason: result.reason || "no_playable_source",
      });
    } catch (error) {
      const message = String(error?.message || "playback_error");
      const clientError = [
        "invalid_imdb_id",
        "invalid_media_type",
        "invalid_episode",
        "invalid_year",
      ].includes(message);
      return res.status(clientError ? 400 : 502).json({
        ok: false,
        error: clientError ? message : "playback_refresh_failed",
      });
    }
  });

  router.post(
    "/api/playback/imdb/sources",
    requireStandalonePlayback,
    requireSameOriginPost,
    playbackLimiter,
    express.json({ limit: "32kb" }),
    imdbSourcesSharedLock,
    async (req, res) => {
    try {
      const userSessionId = getOrCreateUserSession(req, res);
      const imdbId = String(req.body?.imdbId || "").trim();
      const typeRaw = String(req.body?.type || req.body?.mediaType || "movie").toLowerCase();
      const mediaType = ["series", "tv", "episode"].includes(typeRaw) ? "tv" : typeRaw;
      const season = mediaType === "tv" ? Number(req.body?.season) : 0;
      const episode = mediaType === "tv" ? Number(req.body?.episode) : 0;
      if (!/^tt\d{5,12}$/.test(imdbId)) {
        return res.status(400).json({ ok: false, error: "invalid_imdb_id" });
      }
      if (!["movie", "tv"].includes(mediaType)) {
        return res.status(400).json({ ok: false, error: "invalid_media_type" });
      }
      if (
        mediaType === "tv" &&
        (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1)
      ) {
        return res.status(400).json({ ok: false, error: "invalid_episode" });
      }
      const isNonAnime = req.body?.isAnime === false;
      const key = `flixbox:v10:imdb-sources:${mediaType}:${imdbId}:${season}:${episode}:${isNonAnime ? "live" : "any"}`;
      const isSourceUnexpired = (s) => {
        if (!s || typeof s.url !== "string" || !s.url) return false;
        if (s._alive === false || s.verified === false) return false;
        if (/^https?:\/\//i.test(s.url)) {
          const exp = getExplicitUrlExpiryMs(s.url);
          if (exp !== null && exp <= Date.now() + 60_000) return false;
        }
        return true;
      };
      const rawTmdb = String(req.body?.tmdbId || "").trim();
      const cleanRawTmdb = /^\d{1,12}$/.test(rawTmdb) ? rawTmdb : "";
      const rawTitle = String(req.body?.title || "").trim().slice(0, 200);
      const rawYear = req.body?.year == null ? null : Number(req.body.year);
      const initYear = Number.isInteger(rawYear) && rawYear >= 1888 && rawYear <= 2100 ? rawYear : null;
      const fallbackCanonical = {
        tmdbId: cleanRawTmdb,
        imdbId,
        title: rawTitle,
        originalTitle: rawTitle,
        year: initYear,
        runtimeSec: 0,
        originalLanguage: "",
        originCountries: [],
      };
      const canonicalPromise = resolveCanonicalMediaIdentity({
        tmdbId: rawTmdb,
        imdbId,
        mediaType,
        title: rawTitle,
        year: initYear,
      }).catch(() => fallbackCanonical);

      // STEP 1: Launch CANONICAL TMDB + REDIS CACHE + STREAMTAPE CHECK SIMULTANEOUSLY at t=0!
      const missKey = `${key}:miss`;
      const wantAllSourcesImdb = req.body?.allSources === true;
      const tmdbTwinKeyImdbInitial = cleanRawTmdb
        ? `flixbox:v10:tmdb-sources:${mediaType}:${cleanRawTmdb}:${season}:${episode}:${isNonAnime ? "live" : "any"}`
        : "";
      const shouldCheckFastPath = req.body?.forceRefresh !== true;
      const redisCachePromise = shouldCheckFastPath
        ? redis.get(key).catch(() => null)
        : Promise.resolve(null);
      const sharedStPromise =
        cleanRawTmdb || hasStreamtapeDiscoveryConfig()
          ? resolveStreamtapeSources({
              tmdbId: cleanRawTmdb,
              imdbId,
              mediaType,
              season,
              episode,
              title: rawTitle,
              year: initYear,
            })
              .then((list) => sortStreamtapeHdFirst(Array.isArray(list) ? list : []))
              .catch(() => [])
          : Promise.resolve([]);

      if (shouldCheckFastPath) {
        const cached = await redisCachePromise;
        if (cached) {
          try {
            const parsed = JSON.parse(cached);
            if (Array.isArray(parsed)) {
              const cachedMeta = extractCacheMeta(parsed);
              const metaWaitMs = cachedMeta.runtimeSec > 0 && rawTitle ? 250 : 1200;
              const fastMeta =
                (await Promise.race([
                  canonicalPromise,
                  new Promise((resolve) => setTimeout(() => resolve(fallbackCanonical), metaWaitMs)),
                ])) || fallbackCanonical;
              const fastTmdbId = fastMeta.tmdbId || cleanRawTmdb || cachedMeta.tmdbId;
              const fastTitle = fastMeta.title || rawTitle;
              const fastOrigTitle = fastMeta.originalTitle || fastTitle;
              const fastYear = fastMeta.year ?? initYear;
              const fastRuntime = fastMeta.runtimeSec || cachedMeta.runtimeSec || 0;
              const fastOrigLang = fastMeta.originalLanguage || "";
              const fastCountries = fastMeta.originCountries || [];
              const fastTwinKey = fastTmdbId
                ? `flixbox:v10:tmdb-sources:${mediaType}:${fastTmdbId}:${season}:${episode}:${isNonAnime ? "live" : "any"}`
                : tmdbTwinKeyImdbInitial;
              const validCached = filterValidMatchedSources(
                parsed.filter(isSourceUnexpired),
                {
                  title: fastTitle,
                  year: fastYear,
                  mediaType,
                  season,
                  episode,
                  tmdbId: fastTmdbId,
                  imdbId,
                  isNonAnime,
                }
              );
              if (validCached.length > 0) {
                const isFullCached = Boolean(await redis.get(`${key}:full`).catch(() => null));
                if (wantAllSourcesImdb && !isFullCached) {
                  const enriched = await triggerBackgroundMissingQualityMirror({
                    tmdbId: fastTmdbId,
                    imdbId,
                    mediaType,
                    season,
                    episode,
                    title: fastTitle,
                    originalTitle: fastOrigTitle,
                    year: fastYear,
                    runtimeSec: fastRuntime,
                    originalLanguage: fastOrigLang,
                    originCountries: fastCountries,
                    isNonAnime,
                    userSessionId,
                    existingSources: validCached,
                    cacheKeys: [key, fastTwinKey].filter(Boolean),
                    redisClient: redis,
                    forceFullScan: true,
                  });
                  res.set("Cache-Control", "no-store");
                  return res.json({
                    ok: true,
                    status: "ready",
                    imdbId,
                    ...(fastTmdbId ? { tmdbId: fastTmdbId } : {}),
                    ...(fastRuntime > 0 ? { runtimeSec: fastRuntime } : {}),
                    type: mediaType,
                    season,
                    episode,
                    sources: enriched,
                    cached: false,
                    allSourcesLoaded: true,
                    hasMoreSources: false,
                  });
                }
                return res.json({
                  ok: true,
                  status: "ready",
                  imdbId,
                  ...(fastTmdbId ? { tmdbId: fastTmdbId } : {}),
                  ...(fastRuntime > 0 ? { runtimeSec: fastRuntime } : {}),
                  type: mediaType,
                  season,
                  episode,
                  sources: validCached,
                  cached: true,
                  shared: true,
                  allSourcesLoaded: isFullCached,
                  hasMoreSources: !isFullCached,
                });
              }
            }
          } catch {}
        }

        if ((cleanRawTmdb || hasStreamtapeDiscoveryConfig()) && !wantAllSourcesImdb) {
          const directSt = await Promise.race([
            sharedStPromise,
            new Promise((resolve) => setTimeout(() => resolve([]), 1100)),
          ]);
          if (directSt.length > 0) {
            const stMeta =
              (await Promise.race([
                canonicalPromise,
                new Promise((resolve) => setTimeout(() => resolve(fallbackCanonical), 1100)),
              ])) || fallbackCanonical;
            const stTmdbId = stMeta.tmdbId || cleanRawTmdb;
            const stRuntime = stMeta.runtimeSec || 0;
            const cleanDirectSt = filterValidMatchedSources(directSt, {
              title: stMeta.title || rawTitle,
              year: stMeta.year ?? initYear,
              mediaType,
              season,
              episode,
              tmdbId: stTmdbId,
              imdbId,
              isNonAnime,
            });
            if (cleanDirectSt.length > 0) {
              const stHasHindi = cleanDirectSt.some((s) => getSourceLanguagePriority(s) >= 8000);
              const cachedPayload = attachCacheMeta(cleanDirectSt, {
                runtimeSec: stRuntime,
                imdbId,
                tmdbId: stTmdbId,
              });
              if (cachedPayload.length > 0) {
                await redis.set(key, JSON.stringify(cachedPayload), { EX: 600 }).catch(() => {});
              }
              res.set("Cache-Control", "no-store");
              return res.json({
                ok: true,
                status: "ready",
                imdbId,
                ...(stTmdbId ? { tmdbId: stTmdbId } : {}),
                ...(stRuntime > 0 ? { runtimeSec: stRuntime } : {}),
                type: mediaType,
                season,
                episode,
                provider: "streamtape",
                sources: cleanDirectSt,
                cached: false,
                streamtapeDirectHit: true,
                hasMoreSources: !stHasHindi,
                allSourcesLoaded: stHasHindi,
              });
            }
          }
        }
      }

      const canonical = (await canonicalPromise) || fallbackCanonical;
      const tmdbId = canonical.tmdbId || cleanRawTmdb;
      const title = canonical.title || rawTitle;
      const originalTitle = canonical.originalTitle || title;
      const year = canonical.year ?? initYear;
      const runtimeSec = canonical.runtimeSec || 0;
      const originalLanguage = canonical.originalLanguage || "";
      const originCountries = canonical.originCountries || [];
      const tmdbTwinKeyImdb = tmdbId
        ? `flixbox:v10:tmdb-sources:${mediaType}:${tmdbId}:${season}:${episode}:${isNonAnime ? "live" : "any"}`
        : tmdbTwinKeyImdbInitial;
      const hasCloudstream = Boolean(hasExplicitCloudstreamConfig() && title);

      const toCloudstreamSource = (cs) => {
        if (!cs || !cs.url || (isNonAnime && isAnimeOnlySource(cs))) return null;
        const isHls = Boolean(cs.proxied) || /\.m3u8(?:[?#]|$)/i.test(cs.url);
        return {
          id: "cloudstream-primary",
          provider: cs.provider || "cloudstream",
          quality: cs.quality || "Auto HD",
          url: cs.url,
          headers: cs.headers || {},
          contentType: isHls ? "application/vnd.apple.mpegurl" : "",
          _detectedFormat: isHls ? "hls" : undefined,
          ...(cs.proxied ? { userScoped: true } : {}),
          _alive: true,
          verified: true,
          status: 200,
        };
      };

      // Coalesce simultaneous cold requests for the exact same title into ONE upstream race
      let inflight = router._inflightSources?.get(key);
      if (!inflight) {
        if (!router._inflightSources) router._inflightSources = new Map();
        inflight = (async () => {
          const handleAioBackgroundMore = (moreList) => {
            const cleanMore = (Array.isArray(moreList) ? moreList : []).filter(
              (s) => s && s._alive === true && s.verified === true && !(isNonAnime && isAnimeOnlySource(s))
            );
            if (!cleanMore.length) return;
            void (async () => {
              try {
                const existingRaw = await redis.get(key).catch(() => null);
                const existing = existingRaw ? JSON.parse(existingRaw) : [];
                const merged = [];
                const seenUrls = new Set();
                const pushUnique = (item) => {
                  if (!item || !item.url || seenUrls.has(item.url)) return;
                  seenUrls.add(item.url);
                  merged.push(item);
                };
                for (const s of cleanMore) pushUnique(s);
                if (Array.isArray(existing)) {
                  for (const s of existing) pushUnique(s);
                }
                if (merged.length > 0) {
                  await redis.set(key, JSON.stringify(merged), { EX: 600 }).catch(() => {});
                }
              } catch {}
            })();
          };

          const raceStartedAt = Date.now();
          const aioPromise = resolveAioStreamsSources(imdbId, mediaType, season, episode, {
            tmdbId,
            title,
            originalTitle,
            year,
            originalLanguage,
            runtimeSec,
            bypassCache: req.body?.forceRefresh === true,
            onMoreSources: handleAioBackgroundMore,
          })
            .then((list) =>
              (Array.isArray(list) ? list : []).filter(
                (s) => s && s._alive === true && s.verified === true && !(isNonAnime && isAnimeOnlySource(s))
              )
            )
            .catch(() => []);

          const csPromise = hasCloudstream
            ? resolveCloudstreamReady({
                imdbId,
                mediaType,
                season,
                episode,
                title,
                year,
                userSessionId,
              })
                .then(toCloudstreamSource)
                .catch(() => null)
            : Promise.resolve(null);

          const stPromise = sharedStPromise;

          const mxPromise = title
            ? resolveMxPlayerSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                originalLanguage,
                originCountries,
                mediaType,
                season,
                episode,
              }).catch(() => [])
            : Promise.resolve([]);

          const ytPromise = title
            ? resolveYouTubeSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                mediaType,
                season,
                episode,
              }).catch(() => [])
            : Promise.resolve([]);

          const dmPromise = title
            ? resolveDailymotionSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                mediaType,
                season,
                episode,
              }).catch(() => [])
            : Promise.resolve([]);

          const archivePromise =
            title && mediaType === "movie"
              ? resolveArchiveOrgSources({
                  title,
                  originalTitle,
                  year,
                  runtimeSec,
                  mediaType,
                }).catch(() => [])
              : Promise.resolve([]);

          const ptPromise =
            title && mediaType === "movie"
              ? resolvePeerTubeSources({
                  title,
                  originalTitle,
                  year,
                  runtimeSec,
                  mediaType,
                }).catch(() => [])
              : Promise.resolve([]);

          // STEP 3: True parallel race across ALL remaining providers — first verified link wins IMMEDIATELY (0ms delay)!
          const matchOpts = { title, year, mediaType, season, episode, tmdbId, imdbId, isNonAnime };
          let firstWin = await Promise.any([
            aioPromise.then((list) => {
              const clean = filterValidMatchedSources(list, matchOpts);
              if (!clean.length) throw new Error("aio_empty");
              return { provider: "FlixBox", sources: clean, ttlSec: 600 };
            }),
            csPromise.then((csSrc) => {
              if (!csSrc) throw new Error("cs_empty");
              return { provider: "cloudstream", sources: [csSrc], ttlSec: 300 };
            }),
            stPromise.then((stList) => {
              const clean = filterValidMatchedSources(stList, matchOpts);
              if (!clean.length) throw new Error("streamtape_empty");
              return { provider: "streamtape", sources: clean, ttlSec: 600 };
            }),
            mxPromise.then((list) => {
              if (!list.length) throw new Error("mx_empty");
              return { provider: "mxplayer", sources: list, ttlSec: 600 };
            }),
            dmPromise.then((list) => {
              if (!list.length) throw new Error("dm_empty");
              return { provider: "dailymotion", sources: list, ttlSec: 480 };
            }),
            archivePromise.then((list) => {
              if (!list.length) throw new Error("archive_empty");
              return { provider: "archive_org", sources: list, ttlSec: 900 };
            }),
            ptPromise.then((list) => {
              if (!list.length) throw new Error("peertube_empty");
              return { provider: "peertube", sources: list, ttlSec: 720 };
            }),
            ytPromise.then((list) => {
              if (!list.length) throw new Error("yt_empty");
              return { provider: "flixbox-direct", sources: list, ttlSec: 420 };
            }),
          ]).catch(() => null);

          if (!firstWin && Date.now() - raceStartedAt < 18000) {
            const retryAio = resolveAioStreamsSources(imdbId, mediaType, season, episode, {
              tmdbId,
              title,
              originalTitle,
              year,
              originalLanguage,
              runtimeSec,
              allowColdRetry: false,
              allowTransientRetry: false,
              bypassCache: true,
              onMoreSources: handleAioBackgroundMore,
            })
              .then((list) => filterValidMatchedSources(list, matchOpts))
              .catch(() => []);
            const retryMx = title
              ? resolveMxPlayerSources({
                  title,
                  originalTitle,
                  year,
                  runtimeSec,
                  originalLanguage,
                  originCountries,
                  mediaType,
                  season,
                  episode,
                }).catch(() => [])
              : Promise.resolve([]);
            firstWin = await Promise.any([
              retryAio.then((list) => {
                if (!list.length) throw new Error("aio_retry_empty");
                return { provider: "FlixBox", sources: list, ttlSec: 600 };
              }),
              retryMx.then((list) => {
                if (!list.length) throw new Error("mx_retry_empty");
                return { provider: "mxplayer", sources: list, ttlSec: 600 };
              }),
            ]).catch(() => null);
          }

          if (firstWin && firstWin.sources.length) {
            const initialCacheable = attachCacheMeta(firstWin.sources, {
              runtimeSec,
              imdbId,
              tmdbId,
            });
            if (initialCacheable.length > 0) {
              await redis.set(key, JSON.stringify(initialCacheable), { EX: firstWin.ttlSec });
              await redis.del(missKey).catch(() => {});
            }

            if (firstWin.provider !== "streamtape") {
              queueZeroLoadStreamtapeSave(firstWin.sources, {
                tmdbId,
                imdbId,
                mediaType,
                season,
                episode,
                title,
                year,
              });
            }

            // Quietly collect remaining settled legs into Redis (and queue Streamtape remote save if available)
            void Promise.allSettled([
              aioPromise,
              csPromise,
              stPromise,
              mxPromise,
              dmPromise,
              archivePromise,
              ptPromise,
              ytPromise,
            ]).then(async ([aioRes, csRes, stRes, mxRes, dmRes, arRes, ptRes, ytRes]) => {
              const merged = [];
              const seenUrls = new Set();
              const pushUnique = (item) => {
                if (!item || !item.url || seenUrls.has(item.url)) return;
                if (item.isYouTubeEmbed === true || /youtube(?:-nocookie)?\.com\/(?:embed|watch|shorts)|youtu\.be\//i.test(item.url)) return;
                if (isInfoSpamSource(item)) return;
                if (isNonAnime && isAnimeOnlySource(item)) return;
                if (isClearSourceTitleMismatch(item, { title, year, mediaType, season, episode, tmdbId, imdbId })) return;
                seenUrls.add(item.url);
                merged.push(item);
              };
              for (const s of firstWin.sources) pushUnique(s);
              if (stRes.status === "fulfilled" && Array.isArray(stRes.value)) {
                for (const s of stRes.value) pushUnique(s);
              }
              if (aioRes.status === "fulfilled" && Array.isArray(aioRes.value)) {
                for (const s of aioRes.value) pushUnique(s);
              }
              if (csRes.status === "fulfilled" && csRes.value) {
                pushUnique(csRes.value);
              }
              if (mxRes.status === "fulfilled" && Array.isArray(mxRes.value)) {
                for (const s of mxRes.value) pushUnique(s);
              }
              if (dmRes.status === "fulfilled" && Array.isArray(dmRes.value)) {
                for (const s of dmRes.value) pushUnique(s);
              }
              if (arRes.status === "fulfilled" && Array.isArray(arRes.value)) {
                for (const s of arRes.value) pushUnique(s);
              }
              if (ptRes.status === "fulfilled" && Array.isArray(ptRes.value)) {
                for (const s of ptRes.value) pushUnique(s);
              }
              if (ytRes.status === "fulfilled" && Array.isArray(ytRes.value)) {
                for (const s of ytRes.value) pushUnique(s);
              }
              const cacheableMerged = filterGlobalCacheableSources(merged);
              if (cacheableMerged.length > 0) {
                cacheableMerged.sort((a, b) => scoreHindiPriority(b) - scoreHindiPriority(a));
                const cachePayload = attachCacheMeta(cacheableMerged, { runtimeSec, imdbId, tmdbId });
                await redis.set(key, JSON.stringify(cachePayload), { EX: 600 }).catch(() => {});
                await redis.set(`${key}:full`, "1", { EX: 600 }).catch(() => {});
                if (tmdbTwinKeyImdb) {
                  await redis.set(tmdbTwinKeyImdb, JSON.stringify(cachePayload), { EX: 600 }).catch(() => {});
                  await redis.set(`${tmdbTwinKeyImdb}:full`, "1", { EX: 600 }).catch(() => {});
                }
              }
              if (!merged.some((s) => isStreamtapeUrl(s.url) || /tapecontent\.net/i.test(s.url))) {
                queueZeroLoadStreamtapeSave(merged, {
                  tmdbId,
                  imdbId,
                  mediaType,
                  season,
                  episode,
                  title,
                  year,
                });
              }
            });
            return firstWin;
          }
          return null;
        })().finally(() => {
          router._inflightSources?.delete(key);
        });
        router._inflightSources.set(key, inflight);
      }

      const firstWin = await inflight;
      if (firstWin && firstWin.sources.length) {
        let responseSources = firstWin.sources;
        let allSourcesLoaded = false;
        if (wantAllSourcesImdb) {
          responseSources = await triggerBackgroundMissingQualityMirror({
            tmdbId,
            imdbId,
            mediaType,
            season,
            episode,
            title,
            originalTitle,
            year,
            runtimeSec,
            originalLanguage,
            originCountries,
            isNonAnime,
            userSessionId,
            existingSources: firstWin.sources,
            cacheKeys: [key, tmdbTwinKeyImdb].filter(Boolean),
            redisClient: redis,
            forceFullScan: true,
          });
          allSourcesLoaded = true;
        }
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          status: "ready",
          imdbId,
          ...(tmdbId ? { tmdbId } : {}),
          ...(runtimeSec > 0 ? { runtimeSec } : {}),
          type: mediaType,
          season,
          episode,
          provider: firstWin.provider,
          sources: responseSources,
          cached: false,
          hasMoreSources: !allSourcesLoaded,
          allSourcesLoaded,
        });
      }
      if (hasExternalUpstreamProxy) return next("route");
      return res.status(404).json({
        ok: true,
        status: "unavailable",
        reason: "NO_PLAYABLE_SOURCE",
        imdbId,
        ...(tmdbId ? { tmdbId } : {}),
        ...(runtimeSec > 0 ? { runtimeSec } : {}),
        type: mediaType,
        season,
        episode,
        sources: [],
      });
    } catch (error) {
      console.error("[IMDB-SOURCES] discovery failed:", error?.message || String(error));
      if (hasExternalUpstreamProxy) return next("route");
      return res.status(502).json({
        ok: false,
        status: "unavailable",
        error: "imdb_sources_discovery_failed",
        sources: [],
      });
    }
  });

  router.get("/api/ads/config", limiter, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    return res.json({ ok: true, ads: getAdsConfig() });
  });

  router.get("/api/live-tv/channels", async (req, res, next) => {
    try {
      const forceRefresh = req.query?.refresh === "1" || req.query?.refresh === "true";
      const result = await getIndiaLiveTvChannels(redis, { forceRefresh });
      const channels = Array.isArray(result?.channels) ? result.channels : [];
      if (channels.length > 0) {
        res.set("Cache-Control", forceRefresh ? "no-store" : "public, max-age=120");
        res.set("X-Live-TV-Cache", result?.stale ? "stale" : "fresh");
        return res.json({ ok: true, country: "IN", count: channels.length, channels });
      }
      return next();
    } catch {
      return next();
    }
  });

  router.get("/api/cloudstream/session", limiter, async (req, res) => {
    const userSessionId = getOrCreateUserSession(req, res);
    const hasCloudstreamCookie = await hasUserCloudstreamCookie(userSessionId);
    res.set("Cache-Control", "private, no-store");
    return res.json({
      ok: true,
      sessionActive: true,
      hasCloudstreamCookie,
      multiUserIsolation: true,
      sharedCredentialsUsed: false,
    });
  });

  router.post(
    "/api/cloudstream/session",
    limiter,
    express.json({ limit: "16kb" }),
    async (req, res) => {
      const userSessionId = getOrCreateUserSession(req, res);
      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "").trim();
      const sessionCookie = String(req.body?.sessionCookie || "").trim();
      const minted = await loginUserCloudstreamSession(userSessionId, {
        username,
        password,
        sessionCookie,
      });
      res.set("Cache-Control", "private, no-store");
      if (!minted) {
        return res.status(400).json({ ok: false, error: "cloudstream_session_failed" });
      }
      return res.json({
        ok: true,
        sessionActive: true,
        hasCloudstreamCookie: true,
        multiUserIsolation: true,
      });
    }
  );

  router.delete("/api/cloudstream/session", limiter, async (req, res) => {
    const userSessionId = getOrCreateUserSession(req, res);
    await clearUserCloudstreamCookie(userSessionId);
    res.set("Cache-Control", "private, no-store");
    return res.json({
      ok: true,
      sessionActive: true,
      hasCloudstreamCookie: false,
      multiUserIsolation: true,
    });
  });

  const submitLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 25,
    standardHeaders: true,
    legacyHeaders: false,
    validate: {
      xForwardedForHeader: false,
      forwardedHeader: false,
      trustProxy: false,
    },
    keyGenerator: rateLimitKeyGenerator,
  });

  // Direct TMDB ID playback matcher: resolves TMDB ID -> IMDb ID + canonical title/year,
  // then races AIOStreams + CloudStream + Streamtape (community TMDB links, library & indexers).
  router.post(
    "/api/playback/tmdb",
    requireStandalonePlayback,
    requireSameOriginPost,
    playbackLimiter,
    express.json({ limit: "32kb" }),
    tmdbSharedLock,
    async (req, res) => {
      try {
        const userSessionId = getOrCreateUserSession(req, res);
        let tmdbId = String(req.body?.tmdbId || req.body?.id || "").trim();
        if (tmdbId && !/^\d{1,12}$/.test(tmdbId)) {
          tmdbId = "";
        }
        const typeRaw = String(req.body?.type || req.body?.mediaType || "movie").toLowerCase();
        const mediaType = ["series", "tv", "episode"].includes(typeRaw) ? "tv" : typeRaw;
        if (!["movie", "tv"].includes(mediaType)) {
          return res.status(400).json({ ok: false, error: "invalid_media_type" });
        }
        const season = mediaType === "tv" ? Number(req.body?.season) : 0;
        const episode = mediaType === "tv" ? Number(req.body?.episode) : 0;
        if (
          mediaType === "tv" &&
          (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1)
        ) {
          return res.status(400).json({ ok: false, error: "invalid_episode" });
        }
        const isNonAnime = req.body?.isAnime === false;
        let title = String(req.body?.title || "").trim().slice(0, 200);
        const rawYear = req.body?.year == null ? null : Number(req.body.year);
        let year = Number.isInteger(rawYear) && rawYear >= 1888 && rawYear <= 2100 ? rawYear : null;
        let imdbId = /^tt\d{5,12}$/.test(String(req.body?.imdbId || "").trim())
          ? String(req.body.imdbId).trim()
          : "";

        if (!tmdbId && !imdbId && !title) {
          return res.status(400).json({ ok: false, error: "invalid_tmdb_id" });
        }

        // STEP 1: Launch CANONICAL TMDB + REDIS CACHE + STREAMTAPE CHECK SIMULTANEOUSLY at t=0!
        const fallbackCanonicalTmdb = {
          tmdbId,
          imdbId,
          title,
          originalTitle: title,
          year,
          runtimeSec: 0,
          originalLanguage: "",
          originCountries: [],
        };
        const canonicalPromise = resolveCanonicalMediaIdentity({
          tmdbId,
          imdbId,
          mediaType,
          title,
          year,
        }).catch(() => fallbackCanonicalTmdb);

        const wantAllSourcesTmdb = req.body?.allSources === true;
        const cacheIdPartInitial = tmdbId || imdbId || title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 48);
        const cacheKeyInitial = `flixbox:v10:tmdb-sources:${mediaType}:${cacheIdPartInitial}:${season}:${episode}:${isNonAnime ? "live" : "any"}`;
        const shouldCheckFastPathTmdb = req.body?.forceRefresh !== true;
        const redisCachePromiseTmdb = shouldCheckFastPathTmdb
          ? redis.get(cacheKeyInitial).catch(() => null)
          : Promise.resolve(null);
        const sharedStPromise = resolveStreamtapeSources({
          tmdbId,
          imdbId,
          mediaType,
          season,
          episode,
          title,
          year,
        })
          .then((list) => sortStreamtapeHdFirst(Array.isArray(list) ? list : []))
          .catch(() => []);

        if (shouldCheckFastPathTmdb) {
          const cached = await redisCachePromiseTmdb;
          if (cached) {
            try {
              const parsed = JSON.parse(cached);
              if (Array.isArray(parsed) && parsed.length > 0) {
                const cachedMeta = extractCacheMeta(parsed);
                const metaWaitMs = cachedMeta.runtimeSec > 0 && (cachedMeta.imdbId || imdbId) && title ? 250 : 1200;
                const fastMeta =
                  (await Promise.race([
                    canonicalPromise,
                    new Promise((resolve) => setTimeout(() => resolve(fallbackCanonicalTmdb), metaWaitMs)),
                  ])) || fallbackCanonicalTmdb;
                const fTmdbId = tmdbId || fastMeta.tmdbId || cachedMeta.tmdbId || "";
                const fImdbId = fastMeta.imdbId || imdbId || cachedMeta.imdbId;
                const fTitle = fastMeta.title || title;
                const fOrigTitle = fastMeta.originalTitle || fTitle;
                const fYear = year || fastMeta.year || null;
                const fRuntime = fastMeta.runtimeSec || cachedMeta.runtimeSec || 0;
                const fOrigLang = fastMeta.originalLanguage || "";
                const fCountries = fastMeta.originCountries || [];
                const fTwinImdb = fImdbId
                  ? `flixbox:v10:imdb-sources:${mediaType}:${fImdbId}:${season}:${episode}:${isNonAnime ? "live" : "any"}`
                  : "";
                const valid = filterValidMatchedSources(
                  parsed.filter((s) => {
                    if (!s || typeof s.url !== "string" || !s.url) return false;
                    if (/^https?:\/\//i.test(s.url)) {
                      const exp = getExplicitUrlExpiryMs(s.url);
                      if (exp !== null && exp <= Date.now() + 60_000) return false;
                    }
                    return true;
                  }),
                  { title: fTitle, year: fYear, mediaType, season, episode, tmdbId: fTmdbId, imdbId: fImdbId, isNonAnime }
                );
                if (valid.length > 0) {
                  const isFullCached = Boolean(await redis.get(`${cacheKeyInitial}:full`).catch(() => null));
                  if (wantAllSourcesTmdb && !isFullCached) {
                    const enriched = await triggerBackgroundMissingQualityMirror({
                      tmdbId: fTmdbId,
                      imdbId: fImdbId,
                      mediaType,
                      season,
                      episode,
                      title: fTitle,
                      originalTitle: fOrigTitle,
                      year: fYear,
                      runtimeSec: fRuntime,
                      originalLanguage: fOrigLang,
                      originCountries: fCountries,
                      isNonAnime,
                      userSessionId,
                      existingSources: valid,
                      cacheKeys: [cacheKeyInitial, fTwinImdb].filter(Boolean),
                      redisClient: redis,
                      forceFullScan: true,
                    });
                    res.set("Cache-Control", "no-store");
                    return res.json({
                      ok: true,
                      status: "ready",
                      tmdbId: fTmdbId,
                      ...(fImdbId ? { imdbId: fImdbId } : {}),
                      ...(fRuntime > 0 ? { runtimeSec: fRuntime } : {}),
                      type: mediaType,
                      season,
                      episode,
                      title: fTitle,
                      year: fYear,
                      sources: enriched,
                      cached: false,
                      allSourcesLoaded: true,
                      hasMoreSources: false,
                    });
                  }
                  return res.json({
                    ok: true,
                    status: "ready",
                    tmdbId: fTmdbId,
                    ...(fImdbId ? { imdbId: fImdbId } : {}),
                    ...(fRuntime > 0 ? { runtimeSec: fRuntime } : {}),
                    type: mediaType,
                    season,
                    episode,
                    title: fTitle,
                    year: fYear,
                    sources: valid,
                    cached: true,
                    allSourcesLoaded: isFullCached,
                    hasMoreSources: !isFullCached,
                  });
                }
              }
            } catch {}
          }

          if (!wantAllSourcesTmdb) {
            const directSt = await Promise.race([
              sharedStPromise,
              new Promise((resolve) => setTimeout(() => resolve([]), 1100)),
            ]);
            if (directSt.length > 0) {
              const stMeta =
                (await Promise.race([
                  canonicalPromise,
                  new Promise((resolve) => setTimeout(() => resolve(fallbackCanonicalTmdb), 1100)),
                ])) || fallbackCanonicalTmdb;
              const sTmdbId = tmdbId || stMeta.tmdbId || "";
              const sImdbId = stMeta.imdbId || imdbId;
              const sTitle = stMeta.title || title;
              const sYear = year || stMeta.year || null;
              const sRuntime = stMeta.runtimeSec || 0;
              const cleanDirectSt = filterValidMatchedSources(directSt, {
                title: sTitle,
                year: sYear,
                mediaType,
                season,
                episode,
                tmdbId: sTmdbId,
                imdbId: sImdbId,
                isNonAnime,
              });
              if (cleanDirectSt.length > 0) {
                const stHasHindi = cleanDirectSt.some((s) => getSourceLanguagePriority(s) >= 8000);
                const cachedPayload = attachCacheMeta(cleanDirectSt, {
                  runtimeSec: sRuntime,
                  imdbId: sImdbId,
                  tmdbId: sTmdbId,
                });
                if (cachedPayload.length > 0) {
                  await redis.set(cacheKeyInitial, JSON.stringify(cachedPayload), { EX: 600 }).catch(() => {});
                }
                res.set("Cache-Control", "no-store");
                return res.json({
                  ok: true,
                  status: "ready",
                  tmdbId: sTmdbId,
                  ...(sImdbId ? { imdbId: sImdbId } : {}),
                  ...(sRuntime > 0 ? { runtimeSec: sRuntime } : {}),
                  type: mediaType,
                  season,
                  episode,
                  title: sTitle,
                  year: sYear,
                  provider: "streamtape",
                  sources: cleanDirectSt,
                  cached: false,
                  streamtapeDirectHit: true,
                  hasMoreSources: !stHasHindi,
                  allSourcesLoaded: stHasHindi,
                });
              }
            }
          }
        }

        const canonical = (await canonicalPromise) || fallbackCanonicalTmdb;
        if (!tmdbId && canonical.tmdbId) tmdbId = canonical.tmdbId;
        if (canonical.imdbId) imdbId = canonical.imdbId;
        if (canonical.title) title = canonical.title;
        const originalTitle = canonical.originalTitle || title;
        if (!year && canonical.year) year = canonical.year;
        const runtimeSec = canonical.runtimeSec || 0;
        const originalLanguage = canonical.originalLanguage || "";
        const originCountries = canonical.originCountries || [];
        const cacheIdPart = tmdbId || imdbId || title.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 48);
        const cacheKey = `flixbox:v10:tmdb-sources:${mediaType}:${cacheIdPart}:${season}:${episode}:${isNonAnime ? "live" : "any"}`;
        const imdbTwinKey = imdbId
          ? `flixbox:v10:imdb-sources:${mediaType}:${imdbId}:${season}:${episode}:${isNonAnime ? "live" : "any"}`
          : "";

        const handleTmdbAioBackgroundMore = (moreList) => {
          const cleanMore = (Array.isArray(moreList) ? moreList : []).filter(
            (s) => s && s._alive === true && s.verified === true && !(isNonAnime && isAnimeOnlySource(s))
          );
          if (!cleanMore.length) return;
          void (async () => {
            try {
              const existingRaw = await redis.get(cacheKey).catch(() => null);
              const existing = existingRaw ? JSON.parse(existingRaw) : [];
              const merged = [];
              const seenUrls = new Set();
              const pushUnique = (item) => {
                if (!item || !item.url || seenUrls.has(item.url)) return;
                seenUrls.add(item.url);
                merged.push(item);
              };
              for (const s of cleanMore) pushUnique(s);
              if (Array.isArray(existing)) {
                for (const s of existing) pushUnique(s);
              }
              if (merged.length > 0) {
                await redis.set(cacheKey, JSON.stringify(merged), { EX: 600 }).catch(() => {});
              }
            } catch {}
          })();
        };

        const tmdbRaceStartedAt = Date.now();
        const aioPromise =
          (imdbId || tmdbId) && process.env.AIOSTREAMS_MANIFEST_URL
            ? resolveAioStreamsSources(imdbId || `tmdb:${tmdbId}`, mediaType, season, episode, {
                tmdbId,
                title,
                originalTitle,
                year,
                originalLanguage,
                runtimeSec,
                bypassCache: req.body?.forceRefresh === true,
                onMoreSources: handleTmdbAioBackgroundMore,
              })
                .then((list) =>
                  (Array.isArray(list) ? list : []).filter(
                    (s) =>
                      s &&
                      s._alive === true &&
                      s.verified === true &&
                      !(isNonAnime && isAnimeOnlySource(s))
                  )
                )
                .catch(() => [])
            : Promise.resolve([]);

        const csPromise =
          hasExplicitCloudstreamConfig() && title
            ? resolveCloudstreamReady({
                imdbId: imdbId || `tmdb:${tmdbId}`,
                mediaType,
                season,
                episode,
                title,
                year,
                userSessionId,
              })
                .then((cs) => {
                  if (!cs || !cs.url || (isNonAnime && isAnimeOnlySource(cs))) return null;
                  const isHls = Boolean(cs.proxied) || /\.m3u8(?:[?#]|$)/i.test(cs.url);
                  return {
                    id: "cloudstream-primary",
                    provider: cs.provider || "cloudstream",
                    quality: cs.quality || "Auto HD",
                    url: cs.url,
                    headers: cs.headers || {},
                    contentType: isHls ? "application/vnd.apple.mpegurl" : "",
                    _detectedFormat: isHls ? "hls" : undefined,
                    ...(cs.proxied ? { userScoped: true } : {}),
                    _alive: true,
                    verified: true,
                    status: 200,
                  };
                })
                .catch(() => null)
            : Promise.resolve(null);

        const stPromise = sharedStPromise;

        const mxPromise = title
          ? resolveMxPlayerSources({
              title,
              originalTitle,
              year,
              runtimeSec,
              originalLanguage,
              originCountries,
              mediaType,
              season,
              episode,
            }).catch(() => [])
          : Promise.resolve([]);

        const ytPromise = title
          ? resolveYouTubeSources({
              title,
              originalTitle,
              year,
              runtimeSec,
              mediaType,
              season,
              episode,
            }).catch(() => [])
          : Promise.resolve([]);

        const dmPromise = title
          ? resolveDailymotionSources({
              title,
              originalTitle,
              year,
              runtimeSec,
              mediaType,
              season,
              episode,
            }).catch(() => [])
          : Promise.resolve([]);

        const archivePromise =
          title && mediaType === "movie"
            ? resolveArchiveOrgSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                mediaType,
              }).catch(() => [])
            : Promise.resolve([]);

        const ptPromise =
          title && mediaType === "movie"
            ? resolvePeerTubeSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                mediaType,
              }).catch(() => [])
            : Promise.resolve([]);

        // STEP 3: True parallel race across ALL remaining providers — first verified link wins IMMEDIATELY (0ms delay)!
        const tmdbMatchOpts = { title, year, mediaType, season, episode, tmdbId, imdbId, isNonAnime };
        let firstWin = await Promise.any([
          stPromise.then((list) => {
            const clean = filterValidMatchedSources(list, tmdbMatchOpts);
            if (!clean.length) throw new Error("streamtape_empty");
            return { provider: "streamtape", sources: clean, ttlSec: 600 };
          }),
          aioPromise.then((list) => {
            const clean = filterValidMatchedSources(list, tmdbMatchOpts);
            if (!clean.length) throw new Error("aio_empty");
            return { provider: "FlixBox", sources: clean, ttlSec: 600 };
          }),
          csPromise.then((csSrc) => {
            if (!csSrc) throw new Error("cs_empty");
            return { provider: "cloudstream", sources: [csSrc], ttlSec: 300 };
          }),
          mxPromise.then((list) => {
            if (!list.length) throw new Error("mx_empty");
            return { provider: "mxplayer", sources: list, ttlSec: 600 };
          }),
          dmPromise.then((list) => {
            if (!list.length) throw new Error("dm_empty");
            return { provider: "dailymotion", sources: list, ttlSec: 480 };
          }),
          archivePromise.then((list) => {
            if (!list.length) throw new Error("archive_empty");
            return { provider: "archive_org", sources: list, ttlSec: 900 };
          }),
          ptPromise.then((list) => {
            if (!list.length) throw new Error("peertube_empty");
            return { provider: "peertube", sources: list, ttlSec: 720 };
          }),
          ytPromise.then((list) => {
            if (!list.length) throw new Error("yt_empty");
            return { provider: "flixbox-direct", sources: list, ttlSec: 420 };
          }),
        ]).catch(() => null);

        if (!firstWin && Date.now() - tmdbRaceStartedAt < 18000) {
          const retryAio =
            (imdbId || tmdbId) && process.env.AIOSTREAMS_MANIFEST_URL
              ? resolveAioStreamsSources(imdbId || `tmdb:${tmdbId}`, mediaType, season, episode, {
                  tmdbId,
                  title,
                  originalTitle,
                  year,
                  originalLanguage,
                  runtimeSec,
                  allowColdRetry: false,
                  allowTransientRetry: false,
                  bypassCache: true,
                  onMoreSources: handleTmdbAioBackgroundMore,
                })
                  .then((list) => filterValidMatchedSources(list, tmdbMatchOpts))
                  .catch(() => [])
              : Promise.resolve([]);
          const retryMx = title
            ? resolveMxPlayerSources({
                title,
                originalTitle,
                year,
                runtimeSec,
                originalLanguage,
                originCountries,
                mediaType,
                season,
                episode,
              }).catch(() => [])
            : Promise.resolve([]);
          firstWin = await Promise.any([
            retryAio.then((list) => {
              if (!list.length) throw new Error("aio_retry_empty");
              return { provider: "FlixBox", sources: list, ttlSec: 600 };
            }),
            retryMx.then((list) => {
              if (!list.length) throw new Error("mx_retry_empty");
              return { provider: "mxplayer", sources: list, ttlSec: 600 };
            }),
          ]).catch(() => null);
        }

        if (firstWin && firstWin.sources.length) {
          const initialTmdbCacheable = attachCacheMeta(firstWin.sources, {
            runtimeSec,
            imdbId,
            tmdbId,
          });
          if (initialTmdbCacheable.length > 0) {
            await redis.set(cacheKey, JSON.stringify(initialTmdbCacheable), { EX: firstWin.ttlSec }).catch(() => {});
          }

          if (firstWin.provider !== "streamtape") {
            queueZeroLoadStreamtapeSave(firstWin.sources, {
              tmdbId,
              imdbId,
              mediaType,
              season,
              episode,
              title,
              year,
            });
          }

          void Promise.allSettled([
            stPromise,
            aioPromise,
            csPromise,
            mxPromise,
            dmPromise,
            archivePromise,
            ptPromise,
            ytPromise,
          ]).then(async ([stRes, aioRes, csRes, mxRes, dmRes, arRes, ptRes, ytRes]) => {
            const merged = [];
            const seenUrls = new Set();
            const pushUnique = (item) => {
              if (!item || !item.url || seenUrls.has(item.url)) return;
              if (item.isYouTubeEmbed === true || /youtube(?:-nocookie)?\.com\/(?:embed|watch|shorts)|youtu\.be\//i.test(item.url)) return;
              if (isInfoSpamSource(item)) return;
              if (isNonAnime && isAnimeOnlySource(item)) return;
              if (isClearSourceTitleMismatch(item, { title, year, mediaType, season, episode, tmdbId, imdbId })) return;
              seenUrls.add(item.url);
              merged.push(item);
            };
            for (const s of firstWin.sources) pushUnique(s);
            if (stRes.status === "fulfilled" && Array.isArray(stRes.value)) {
              for (const s of stRes.value) pushUnique(s);
            }
            if (aioRes.status === "fulfilled" && Array.isArray(aioRes.value)) {
              for (const s of aioRes.value) pushUnique(s);
            }
            if (csRes.status === "fulfilled" && csRes.value) {
              pushUnique(csRes.value);
            }
            if (mxRes.status === "fulfilled" && Array.isArray(mxRes.value)) {
              for (const s of mxRes.value) pushUnique(s);
            }
            if (dmRes.status === "fulfilled" && Array.isArray(dmRes.value)) {
              for (const s of dmRes.value) pushUnique(s);
            }
            if (arRes.status === "fulfilled" && Array.isArray(arRes.value)) {
              for (const s of arRes.value) pushUnique(s);
            }
            if (ptRes.status === "fulfilled" && Array.isArray(ptRes.value)) {
              for (const s of ptRes.value) pushUnique(s);
            }
            if (ytRes.status === "fulfilled" && Array.isArray(ytRes.value)) {
              for (const s of ytRes.value) pushUnique(s);
            }
            const cacheableMerged = filterGlobalCacheableSources(merged);
            if (cacheableMerged.length > 0) {
              cacheableMerged.sort((a, b) => scoreHindiPriority(b) - scoreHindiPriority(a));
              const cachePayload = attachCacheMeta(cacheableMerged, { runtimeSec, imdbId, tmdbId });
              await redis.set(cacheKey, JSON.stringify(cachePayload), { EX: 600 }).catch(() => {});
              await redis.set(`${cacheKey}:full`, "1", { EX: 600 }).catch(() => {});
              if (imdbTwinKey) {
                await redis.set(imdbTwinKey, JSON.stringify(cachePayload), { EX: 600 }).catch(() => {});
                await redis.set(`${imdbTwinKey}:full`, "1", { EX: 600 }).catch(() => {});
              }
            }
            if (!merged.some((s) => isStreamtapeUrl(s.url) || /tapecontent\.net/i.test(s.url))) {
              queueZeroLoadStreamtapeSave(merged, {
                tmdbId,
                imdbId,
                mediaType,
                season,
                episode,
                title,
                year,
              });
            }
          });

          let finalSources = firstWin.sources;
          let allSourcesLoaded = false;
          if (wantAllSourcesTmdb) {
            finalSources = await triggerBackgroundMissingQualityMirror({
              tmdbId,
              imdbId,
              mediaType,
              season,
              episode,
              title,
              originalTitle,
              year,
              runtimeSec,
              originalLanguage,
              originCountries,
              isNonAnime,
              userSessionId,
              existingSources: firstWin.sources,
              cacheKeys: [cacheKey, imdbTwinKey].filter(Boolean),
              redisClient: redis,
              forceFullScan: true,
            });
            allSourcesLoaded = true;
          }

          res.set("Cache-Control", "no-store");
          return res.json({
            ok: true,
            status: "ready",
            tmdbId,
            ...(imdbId ? { imdbId } : {}),
            ...(runtimeSec > 0 ? { runtimeSec } : {}),
            type: mediaType,
            season,
            episode,
            title,
            year,
            provider: firstWin.provider,
            sources: finalSources,
            cached: false,
            hasMoreSources: !allSourcesLoaded,
            allSourcesLoaded,
          });
        }

        if (hasExternalUpstreamProxy) return next("route");
        return res.status(404).json({
          ok: true,
          status: "unavailable",
          reason: "NO_PLAYABLE_SOURCE",
          ...(tmdbId ? { tmdbId } : {}),
          ...(imdbId ? { imdbId } : {}),
          ...(runtimeSec > 0 ? { runtimeSec } : {}),
          type: mediaType,
          season,
          episode,
          title,
          year,
          sources: [],
        });
      } catch (error) {
        console.error("[TMDB-PLAYBACK] discovery failed:", error?.message || String(error));
        if (hasExternalUpstreamProxy) return next("route");
        return res.status(502).json({
          ok: false,
          status: "unavailable",
          error: "tmdb_playback_discovery_failed",
          sources: [],
        });
      }
    }
  );

  // Register a live-verified Streamtape link for a TMDB ID so any user playing that TMDB ID matches it
  router.post(
    "/api/playback/streamtape/submit",
    requireSameOriginPost,
    submitLimiter,
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const tmdbId = String(req.body?.tmdbId || "").trim();
        const url = String(req.body?.url || "").trim();
        const typeRaw = String(req.body?.type || req.body?.mediaType || "movie").toLowerCase();
        const mediaType = ["series", "tv", "episode"].includes(typeRaw) ? "tv" : "movie";
        const season = mediaType === "tv" ? Number(req.body?.season) : 0;
        const episode = mediaType === "tv" ? Number(req.body?.episode) : 0;

        if (!/^\d{1,12}$/.test(tmdbId)) {
          return res.status(400).json({ ok: false, error: "invalid_tmdb_id" });
        }
        if (!isStreamtapeUrl(url)) {
          return res.status(400).json({ ok: false, error: "invalid_streamtape_url" });
        }
        if (
          mediaType === "tv" &&
          (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1)
        ) {
          return res.status(400).json({ ok: false, error: "invalid_episode" });
        }

        const saved = await saveCommunityStreamtapeLink({
          tmdbId,
          mediaType,
          season,
          episode,
          url,
          quality: req.body?.quality,
          languages: req.body?.languages ?? req.body?.language,
          title: req.body?.title,
        });

        // Clear cached TMDB source misses so the newly submitted link plays immediately
        await redis
          .del(`flixbox:v9:tmdb-sources:${mediaType}:${tmdbId}:${season}:${episode}:live`)
          .catch(() => {});
        await redis
          .del(`flixbox:v9:tmdb-sources:${mediaType}:${tmdbId}:${season}:${episode}:any`)
          .catch(() => {});

        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          tmdbId,
          type: mediaType,
          season,
          episode,
          entry: saved.entry,
          totalMapped: saved.totalMapped,
        });
      } catch (error) {
        const msg = String(error?.message || "");
        if (msg === "streamtape_not_playable") {
          return res.status(422).json({ ok: false, error: "streamtape_link_not_playable" });
        }
        return res.status(400).json({ ok: false, error: msg || "streamtape_submit_failed" });
      }
    }
  );

  router.post(
    "/api/playback/streamtape",
    requireSameOriginPost,
    limiter,
    express.json({ limit: "16kb" }),
    async (req, res) => {
      try {
        const rawUrl = String(req.body?.url || "").trim();
        if (!isStreamtapeUrl(rawUrl)) {
          return res.status(400).json({ ok: false, error: "invalid_streamtape_url" });
        }
        const extracted = await extractStreamtapeDirect(rawUrl);
        if (!extracted?.url) {
          return res.status(404).json({ ok: false, status: "unavailable", reason: "streamtape_extract_failed" });
        }
        res.set("Cache-Control", "no-store");
        return res.json({
          ok: true,
          status: "ready",
          provider: "Streamtape",
          url: extracted.url,
          title: extracted.title,
          quality: extracted.quality,
          languages: extracted.languages,
          contentType: extracted.contentType,
          headers: extracted.headers || {},
          verified: true,
          _alive: true,
          _rangeSupported: extracted._rangeSupported !== false,
          cached: Boolean(extracted.cached),
        });
      } catch {
        return res.status(502).json({ ok: false, error: "streamtape_resolution_failed" });
      }
    }
  );

  router.get("/api/playback/streamtape/mirror-status", limiter, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const force = req.query?.refresh === "1" || req.query?.refresh === "true";
    await getVerifiedStreamtapeCreds(force).catch(() => null);
    return res.json({
      ok: true,
      ...getStreamtapeMirrorStats(),
    });
  });

  router.get("/api/hls/:token", limiter, createAioHlsHandler(redis));
  router.get("/api/cloudstream/hls/:token", createCloudstreamHlsHandler(redis));
  const zipSliceHandler = createZipSliceHandler();
  router.get("/api/zip-slice/:token", zipSliceHandler);
  router.head("/api/zip-slice/:token", zipSliceHandler);

  router.get("/api/playback/sources/health", limiter, async (req, res) => {
    try {
      const forceRefresh = req.query?.refresh === "1" || req.query?.refresh === "true";
      const t0 = Date.now();
      const csBaseUrl = hasExplicitCloudstreamConfig() ? getCloudstreamBaseUrl() : "";
      const aioManifestUrl = String(process.env.AIOSTREAMS_MANIFEST_URL || "").trim();

      const [mxHealth, ytHealth, dmHealth, archiveHealth, ptHealth, csProbe, aioProbe] = await Promise.all([
        checkMxPlayerHealth({ forceRefresh }).catch((err) => ({
          provider: "mxplayer",
          ok: false,
          status: "unavailable",
          envRequired: false,
          lastError: String(err?.message || "mx_health_error"),
        })),
        checkYouTubeHealth({ forceRefresh }).catch((err) => ({
          provider: "youtube",
          ok: false,
          status: "unavailable",
          envRequired: false,
          lastError: String(err?.message || "yt_health_error"),
        })),
        checkDailymotionHealth().catch((err) => ({
          provider: "dailymotion",
          ok: false,
          status: "unavailable",
          directCdn: true,
          lastError: String(err?.message || "dm_health_error"),
        })),
        checkArchiveOrgHealth().catch((err) => ({
          provider: "archive_org",
          ok: false,
          status: "unavailable",
          directCdn: true,
          lastError: String(err?.message || "archive_health_error"),
        })),
        checkPeerTubeHealth().catch((err) => ({
          provider: "peertube",
          ok: false,
          status: "unavailable",
          directCdn: true,
          lastError: String(err?.message || "peertube_health_error"),
        })),
        csBaseUrl
          ? fetch(`${csBaseUrl.replace(/\/+$/, "")}/`, { signal: AbortSignal.timeout(2500) })
              .then((r) => ({
                provider: "cloudstream",
                configured: true,
                ok: r.ok || r.status < 500,
                status: r.ok || r.status < 500 ? "healthy" : "degraded",
              }))
              .catch((err) => ({
                provider: "cloudstream",
                configured: true,
                ok: false,
                status: "unavailable",
                lastError: String(err?.message || "cloudstream_unreachable"),
              }))
          : Promise.resolve({
              provider: "cloudstream",
              configured: false,
              ok: false,
              status: "optional_not_configured",
            }),
        aioManifestUrl
          ? fetch(aioManifestUrl, { signal: AbortSignal.timeout(3000) })
              .then((r) => ({
                provider: "aiostreams",
                configured: true,
                ok: r.ok,
                status: r.ok ? "healthy" : "degraded",
              }))
              .catch((err) => ({
                provider: "aiostreams",
                configured: true,
                ok: false,
                status: "unavailable",
                lastError: String(err?.message || "aiostreams_unreachable"),
              }))
          : Promise.resolve({
              provider: "aiostreams",
              configured: false,
              ok: false,
              status: "optional_not_configured",
            }),
      ]);

      const streamtapeHealth = {
        provider: "streamtape",
        ok: true,
        status: "healthy",
        envRequired: false,
        discoveryConfigured: hasStreamtapeDiscoveryConfig(),
        autoMirrorEnabled: isStreamtapeAutoMirrorEnabled(),
      };

      const sources = {
        streamtape: streamtapeHealth,
        aiostreams: aioProbe,
        mxplayer: mxHealth,
        dailymotion: dmHealth,
        archive_org: archiveHealth,
        peertube: ptHealth,
        youtube: ytHealth,
        cloudstream: csProbe,
      };
      const healthyCount = Object.values(sources).filter((s) => s && s.ok === true).length;

      res.set("Cache-Control", "no-store");
      return res.json({
        ok: healthyCount > 0,
        zeroConfigReady: Boolean(mxHealth.ok || dmHealth.ok || archiveHealth.ok || ptHealth.ok || streamtapeHealth.ok),
        healthyCount,
        totalSources: Object.keys(sources).length,
        fallbackOrder: [
          "shared-l1-lock",
          "redis-cache",
          "streamtape",
          "aiostreams",
          "cloudstream",
          "mxplayer",
          "dailymotion",
          "archive_org",
          "peertube",
          "youtube",
        ],
        latencyMs: Date.now() - t0,
        sources,
      });
    } catch (error) {
      return res.status(500).json({
        ok: false,
        error: String(error?.message || "sources_health_check_failed"),
      });
    }
  });

  router.get("/api/playback/mxplayer/health", limiter, async (req, res) => {
    const forceRefresh = req.query?.refresh === "1" || req.query?.refresh === "true";
    const health = await checkMxPlayerHealth({ forceRefresh }).catch((err) => ({
      provider: "mxplayer",
      ok: false,
      status: "unavailable",
      envRequired: false,
      lastError: String(err?.message || "mx_health_error"),
    }));
    res.set("Cache-Control", "no-store");
    return res.json(health);
  });

  router.get("/api/playback/youtube/health", limiter, async (req, res) => {
    const forceRefresh = req.query?.refresh === "1" || req.query?.refresh === "true";
    const health = await checkYouTubeHealth({ forceRefresh }).catch((err) => ({
      provider: "youtube",
      ok: false,
      status: "unavailable",
      envRequired: false,
      lastError: String(err?.message || "yt_health_error"),
    }));
    res.set("Cache-Control", "no-store");
    return res.json(health);
  });

  router.post(
    "/api/playback/mirror-source",
    requireSameOriginPost,
    limiter,
    express.json({ limit: "32kb" }),
    (req, res) => {
      if (!isStreamtapeAutoMirrorEnabled()) {
        return res.json({ ok: true, queued: false, reason: "mirror_not_configured" });
      }
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const sourceUrl = String(body.sourceUrl || body.url || "").trim();
      if (!/^https?:\/\//i.test(sourceUrl) || /\.m3u8(?:[?#]|$)/i.test(sourceUrl) || isStreamtapeUrl(sourceUrl) || /tapecontent\.net/i.test(sourceUrl)) {
        return res.json({ ok: true, queued: false, reason: "non_direct_or_already_streamtape" });
      }
      const typeRaw = String(body.mediaType || body.type || "movie").toLowerCase();
      const mediaType = ["series", "tv", "episode"].includes(typeRaw) ? "tv" : "movie";
      const season = mediaType === "tv" ? Math.max(0, Number(body.season) || 0) : 0;
      const episode = mediaType === "tv" ? Math.max(0, Number(body.episode) || 0) : 0;
      const queued = enqueueBackgroundStreamtapeMirror({
        tmdbId: String(body.tmdbId || "").trim(),
        imdbId: String(body.imdbId || "").trim(),
        mediaType,
        season,
        episode,
        title: String(body.title || "").trim().slice(0, 200),
        year: body.year ? Number(body.year) : null,
        sourceUrl,
        headers: body.headers && typeof body.headers === "object" ? body.headers : {},
        quality: String(body.quality || "").trim().slice(0, 24),
        languages: Array.isArray(body.languages) ? body.languages.slice(0, 6).map(String) : [],
        isHls: false,
      });
      return res.json({ ok: true, queued });
    }
  );

  const healthHandler = async (_req, res) => {
    await redis.ping();
    res.json({
      ok: true,
      service: "flixbox",
      mode: hasStandalonePlaybackConfig() ? "standalone" : "ready",
      zeroConfigPlayback: true,
      sourcesHealthEndpoint: "/api/playback/sources/health",
      aiostreamsAllHostsAllowed: true,
      adsEnabled: false,
      multiUserCloudstreamSessions: true,
      sharedStreamCache: getSharedStreamCacheStats(),
      sharedPlaybackLock: getSharedPlaybackLockStats(),
      integrations: {
        aiostreams: Boolean(process.env.AIOSTREAMS_MANIFEST_URL),
        cloudstream: hasExplicitCloudstreamConfig(),
        streamtape: true,
        streamtapeDiscovery: hasStreamtapeDiscoveryConfig(),
        streamtapeAutoMirror: isStreamtapeAutoMirrorEnabled(),
        mxplayer: true,
        dailymotion: true,
        archive_org: true,
        peertube: true,
        youtube: true,
        tmdbPlayback: true,
        tmdb: Boolean(config.legacyTmdbEnabled && (config.tmdbApiKey || config.tmdbRelayUrl)),
      },
    });
  };

  router.get("/health", healthHandler);
  router.get("/api/health", healthHandler);

  return router;
}
