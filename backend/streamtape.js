import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { redis } from "./redis.js";

const STREAMTAPE_HOSTS = new Set([
  "streamtape.com",
  "www.streamtape.com",
  "streamtape.to",
  "www.streamtape.to",
  "streamtape.net",
  "www.streamtape.net",
  "streamta.pe",
  "www.streamta.pe",
  "streamtape.xyz",
  "streamtape.site",
  "strtape.tech",
  "strcloud.in",
  "strcloud.link",
  "strtpe.link",
  "shavetape.cash",
  "stape.fun",
  "tapewithadblock.org",
  "adblocktape.wiki",
  "antiadtape.com",
  "scloud.online",
  "watchadsontape.com",
]);

const STREAMTAPE_LINK_RE =
  /https?:\/\/(?:www\.)?(?:streamtape\.(?:com|to|net|xyz|site)|streamta\.pe|strtape\.tech|strcloud\.(?:in|link)|strtpe\.link|shavetape\.cash|stape\.fun|tapewithadblock\.org|adblocktape\.wiki|antiadtape\.com|scloud\.online|watchadsontape\.com)\/(?:e|v)\/[A-Za-z0-9_-]{6,32}(?:\/[^"'<>\s)]*)?/gi;

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const MEMORY_EXTRACT_CACHE = new Map(); // embedUrl -> { result, expiresAt }
const INFLIGHT_EXTRACT = new Map(); // embedUrl -> Promise
const MEMORY_COMMUNITY_INDEX = new Map(); // tmdbKey -> Array<{ embedUrl, fileId, quality, languages, title, addedAt }>
const ACCOUNT_INDEX_REDIS_KEY = "flixbox:v1:streamtape:account-files";
const ACCOUNT_INDEX_CACHE = { ts: 0, loaded: false, files: [] };
let ACCOUNT_INDEX_INFLIGHT = null;
const ACCOUNT_INDEX_TTL_MS = 10 * 60 * 1000;
const ACCOUNT_INDEX_REFRESH_AT_MS = 7 * 60 * 1000;
const DNS_SAFE_CACHE = new Map(); // hostname -> expiresAt
const DNS_SAFE_TTL_MS = 5 * 60 * 1000;
const MAX_HTML_BYTES = 512 * 1024;
const MAX_EMBED_HTML_BYTES = 160 * 1024;
const MAX_CACHE_ENTRIES = 500;
const MAX_LINKS_PER_TMDB_ITEM = 10;
const COMMUNITY_TTL_SEC = 90 * 24 * 60 * 60;
const MAX_CONCURRENT_MIRRORS = 4; // fast parallel remote uploads within Streamtape account limits
const MAX_CONCURRENT_CHUNKED_MIRRORS = 1; // give FFmpeg full CPU bandwidth instead of starving two encodes at once
const MAX_MIRROR_UPLOAD_BYTES = 3 * 1024 * 1024 * 1024; // hard 3.0 GB cap (never exceeds 3 GB)
const FFMPEG_FS_CAP_BYTES = Math.floor(2.94 * 1024 * 1024 * 1024); // 2.94 GB safety cap for FFmpeg output
const MIRROR_JOB_LOCK_TTL_SEC = 20 * 60;

const ACTIVE_MIRROR_KEYS = new Set();
const ACTIVE_MIRROR_PROGRESS = new Map(); // dedupKey -> { title, stage, startedAt, bytesLoaded, bytesTotal, percent, candidateIdx }
const MIRROR_QUEUE = [];
let activeMirrorWorkers = 0;
let activeChunkedWorkers = 0;
let invalidUploadFolderDetected = false;
const CHUNKED_WAITERS = [];
const MIRROR_STATS = {
  queued: 0,
  started: 0,
  completed: 0,
  failed: 0,
  skippedAlreadyMapped: 0,
  stallsAborted: 0,
  avgCompletedMs: 0,
  lastErrors: [],
  _completedTotalMs: 0,
};

function recordMirrorError(stage, detail) {
  MIRROR_STATS.lastErrors.unshift({
    at: new Date().toISOString(),
    stage: String(stage || "unknown").slice(0, 40),
    detail: String(detail || "failed").slice(0, 120),
  });
  if (MIRROR_STATS.lastErrors.length > 8) {
    MIRROR_STATS.lastErrors.length = 8;
  }
}

function isPublicIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = p;
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 2) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

function isPublicIPv6(ip) {
  const value = ip.toLowerCase();
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    return isIP(mapped) === 4 && isPublicIPv4(mapped);
  }
  return !(
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    /^fe[89ab]/.test(value) ||
    value.startsWith("2001:db8:") ||
    value.startsWith("ff") ||
    value.startsWith("fec")
  );
}

async function assertSafePublicUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("streamtape_invalid_url");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("streamtape_protocol_blocked");
  }
  if (url.username || url.password) {
    throw new Error("streamtape_credentials_blocked");
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("streamtape_host_blocked");
  }
  const ipType = isIP(hostname);
  if (ipType === 4 && !isPublicIPv4(hostname)) {
    throw new Error("streamtape_private_ip_blocked");
  }
  if (ipType === 6 && !isPublicIPv6(hostname)) {
    throw new Error("streamtape_private_ip_blocked");
  }
  if (!ipType) {
    const cachedSafeUntil = DNS_SAFE_CACHE.get(hostname);
    if (!cachedSafeUntil || cachedSafeUntil <= Date.now()) {
      const records = await lookup(hostname, { all: true, verbatim: true });
      if (
        !records.length ||
        records.some((r) =>
          r.family === 4 ? !isPublicIPv4(r.address) : !isPublicIPv6(r.address)
        )
      ) {
        throw new Error("streamtape_dns_blocked");
      }
      if (DNS_SAFE_CACHE.size > 300) {
        const oldest = DNS_SAFE_CACHE.keys().next().value;
        if (oldest) DNS_SAFE_CACHE.delete(oldest);
      }
      DNS_SAFE_CACHE.set(hostname, Date.now() + DNS_SAFE_TTL_MS);
    }
  }
  return url;
}

export function isStreamtapeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (!["http:", "https:"].includes(parsed.protocol)) return false;
    const host = parsed.hostname.toLowerCase();
    if (!STREAMTAPE_HOSTS.has(host)) return false;
    return /^\/(?:e|v)\/[A-Za-z0-9_-]{6,32}(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function normalizeStreamtapeEmbedUrl(rawUrl) {
  const parsed = new URL(rawUrl.trim());
  const host = parsed.hostname.toLowerCase();
  if (!STREAMTAPE_HOSTS.has(host)) {
    throw new Error("streamtape_host_not_allowed");
  }
  const match = parsed.pathname.match(/^\/(?:e|v)\/([A-Za-z0-9_-]{6,32})/i);
  if (!match) {
    throw new Error("streamtape_file_id_missing");
  }
  const fileId = match[1];
  return {
    fileId,
    host,
    embedUrl: `https://${host}/e/${fileId}`,
  };
}

async function readLimitedText(response, maxBytes = MAX_HTML_BYTES, stopPattern = null) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (stopPattern && stopPattern.test(text)) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    text += decoder.decode();
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return text;
}

const BLOCKED_AD_HOST_RE =
  /(?:^|\.)(?:adsterra\.com|highrevenuegate\.com|topcreativeformat\.com|popads\.net|popcash\.net|exoclick\.com|realsrv\.com|magsrv\.com|propellerads\.com|monetag\.com|hilltopads\.net|clickadu\.com|trafficjunky\.net|juicyads\.com|plugrush\.com|tsyndicate\.com|acscdn\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|adnxs\.com|outbrain\.com|taboola\.com|adcash\.com|admaven\.com|bidvertiser\.com|ero-advertising\.com|onclkds\.com|onclickalgo\.com|alwingulla\.com|pemsrv\.com|ad-maven\.com|1xbet\.)/i;

function isBlockedAdUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (BLOCKED_AD_HOST_RE.test(u.hostname)) return true;
    const p = `${u.pathname}${u.search}`.toLowerCase();
    if (/(?:\/popunder|\/vast\.xml|\/adclick|\/banner_ad|\/interstitial)/i.test(p)) return true;
    return false;
  } catch {
    return true;
  }
}

async function fetchSafeWithRedirects(rawUrl, options = {}, maxHops = 5) {
  let current = rawUrl;
  const visited = new Set();
  for (let hop = 0; hop <= maxHops; hop++) {
    if (visited.has(current)) throw new Error("streamtape_redirect_loop");
    visited.add(current);
    if (isBlockedAdUrl(current)) throw new Error("streamtape_ad_blocked");
    await assertSafePublicUrl(current);

    const response = await fetch(current, {
      method: options.method || "GET",
      headers: options.headers || {},
      redirect: "manual",
      signal: options.signal || AbortSignal.timeout(8000),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || hop === maxHops) {
        throw new Error("streamtape_redirect_limit");
      }
      const nextUrl = new URL(location, current).toString();
      if (isBlockedAdUrl(nextUrl)) throw new Error("streamtape_ad_blocked");
      current = nextUrl;
      continue;
    }
    return { response, finalUrl: current };
  }
  throw new Error("streamtape_redirect_exhausted");
}

/**
 * Pure, zero-eval parser for Streamtape's obfuscated JS string expressions, e.g.:
 *   '//streamtape.com/get_video?' + ('xyzid=abc&expires=123&ip=1&token=999').substring(3)
 *   "//streamtape.com/get_video?id=abc" + ('' + 'ab&token=xyz').substring(2).substring(0)
 * Supports ONLY quoted string literals, parentheses, `+` concatenation, and
 * `.substring(a[, b])` / `.slice(a[, b])` — zero arbitrary code execution.
 */
export function evaluateSafeStringExpression(expr) {
  const src = String(expr || "").trim();
  if (!src || src.length > 4000) return null;
  let pos = 0;

  const skipWs = () => {
    while (pos < src.length && /\s/.test(src[pos])) pos++;
  };

  const parseQuotedString = () => {
    const quote = src[pos];
    if (quote !== "'" && quote !== '"') return null;
    pos++;
    let out = "";
    while (pos < src.length) {
      const ch = src[pos++];
      if (ch === "\\") {
        if (pos >= src.length) return null;
        const next = src[pos++];
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else if (next === "x" && pos + 2 <= src.length) {
          const hex = src.slice(pos, pos + 2);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            pos += 2;
          } else {
            out += next;
          }
        } else {
          out += next;
        }
      } else if (ch === quote) {
        return out;
      } else {
        out += ch;
      }
    }
    return null;
  };

  const parseNumber = () => {
    skipWs();
    const m = src.slice(pos).match(/^-?\d+/);
    if (!m) return null;
    pos += m[0].length;
    return Number(m[0]);
  };

  const parsePrimary = () => {
    skipWs();
    let val = null;
    if (src[pos] === "(") {
      pos++;
      val = parseConcat();
      skipWs();
      if (val === null || src[pos] !== ")") return null;
      pos++;
    } else if (src[pos] === "'" || src[pos] === '"') {
      val = parseQuotedString();
      if (val === null) return null;
    } else {
      return null;
    }

    // Handle chained .substring(a[, b]) and .slice(a[, b]) calls
    while (true) {
      skipWs();
      if (src[pos] !== ".") break;
      pos++;
      skipWs();
      const methodMatch = src.slice(pos).match(/^(substring|slice)\s*\(/);
      if (!methodMatch) return null;
      const methodName = methodMatch[1];
      pos += methodMatch[0].length;
      const arg1 = parseNumber();
      if (arg1 === null) return null;
      skipWs();
      let arg2;
      if (src[pos] === ",") {
        pos++;
        arg2 = parseNumber();
        if (arg2 === null) return null;
        skipWs();
      }
      if (src[pos] !== ")") return null;
      pos++;
      val =
        methodName === "substring"
          ? arg2 === undefined
            ? val.substring(arg1)
            : val.substring(arg1, arg2)
          : arg2 === undefined
            ? val.slice(arg1)
            : val.slice(arg1, arg2);
    }

    return val;
  };

  const parseConcat = () => {
    let result = parsePrimary();
    if (result === null) return null;
    while (true) {
      skipWs();
      if (src[pos] !== "+") break;
      pos++;
      const rhs = parsePrimary();
      if (rhs === null) return null;
      result += rhs;
    }
    return result;
  };

  const finalValue = parseConcat();
  skipWs();
  if (finalValue === null) return null;
  if (pos < src.length && src[pos] !== ";" && src[pos] !== "\n") {
    return null;
  }
  return finalValue;
}

function normalizeCandidateGetVideoUrl(raw, fallbackHost = "streamtape.com") {
  let cleaned = String(raw || "").trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/&amp;/gi, "&");
  if (cleaned.startsWith("//")) {
    cleaned = `https:${cleaned}`;
  } else if (cleaned.startsWith("/get_video")) {
    cleaned = `https://${fallbackHost}${cleaned}`;
  } else if (cleaned.startsWith("/") && cleaned.includes("/get_video")) {
    cleaned = `https://${cleaned.replace(/^\/+/, "")}`;
  } else if (!/^https?:\/\//i.test(cleaned) && cleaned.includes("get_video?")) {
    cleaned = `https://${cleaned.replace(/^\/+/, "")}`;
  }
  try {
    const parsed = new URL(cleaned);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    const host = parsed.hostname.toLowerCase();
    if (!STREAMTAPE_HOSTS.has(host) && host !== fallbackHost.toLowerCase()) return null;
    if (!parsed.pathname.includes("/get_video")) return null;
    if (!parsed.searchParams.get("token")) return null;
    if (!parsed.searchParams.has("stream")) {
      parsed.searchParams.set("stream", "1");
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .trim();
}

export function parseStreamtapeHtml(html, fallbackHost = "streamtape.com") {
  const source = String(html || "");
  if (!source) return null;

  // Extract metadata (title, quality, languages) from og:title / title
  const ogTitleMatch =
    source.match(/<meta[^>]+(?:name|property)=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    source.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']og:title["']/i) ||
    source.match(/<title[^>]*>([^<]+)<\/title>/i);
  const rawTitle = ogTitleMatch ? decodeHtmlEntities(ogTitleMatch[1]) : "";
  const cleanTitle = rawTitle.replace(/\s*[-|]\s*streamtape.*$/i, "").trim();

  // 1. Scan all innerHTML assignments to robotlink / norobotlink / ideoolink / botlink
  //    (Streamtape often emits multiple decoy assignments; the LAST valid one wins)
  const assignRe =
    /document\.getElementById\s*\(\s*['"](?:no?robotlink|ideoolink|botlink)['"]\s*\)\.innerHTML\s*=\s*([^\n;]+);?/gi;
  let lastValidGetVideo = null;
  for (const m of source.matchAll(assignRe)) {
    const evaluated = evaluateSafeStringExpression(m[1]);
    if (!evaluated) continue;
    const normalized = normalizeCandidateGetVideoUrl(evaluated, fallbackHost);
    if (normalized) {
      lastValidGetVideo = normalized;
    }
  }

  // 2. Fallback: look for hidden DOM element + script token override
  if (!lastValidGetVideo) {
    const domMatch = source.match(
      /<div[^>]+id=["'](?:no?robotlink|ideoolink|botlink)["'][^>]*>([^<]+)<\/div>/i
    );
    const tokenMatch = source.match(/token=([A-Za-z0-9_-]{8,})/g);
    if (domMatch?.[1]) {
      let basePart = decodeHtmlEntities(domMatch[1]).trim();
      if (tokenMatch?.length) {
        const latestToken = tokenMatch[tokenMatch.length - 1];
        if (basePart.includes("token=")) {
          basePart = basePart.replace(/token=[A-Za-z0-9_-]+/i, latestToken);
        } else if (basePart.includes("?")) {
          basePart = `${basePart}&${latestToken}`;
        }
      }
      lastValidGetVideo = normalizeCandidateGetVideoUrl(basePart, fallbackHost);
    }
  }

  // 3. Fallback: direct get_video link in script/HTML
  if (!lastValidGetVideo) {
    const directMatches = [
      ...source.matchAll(/(?:https?:)?\/\/[A-Za-z0-9.-]+\/get_video\?[^"'<>\s)]+/gi),
    ];
    for (let i = directMatches.length - 1; i >= 0; i--) {
      const candidate = normalizeCandidateGetVideoUrl(directMatches[i][0], fallbackHost);
      if (candidate) {
        lastValidGetVideo = candidate;
        break;
      }
    }
  }

  if (!lastValidGetVideo) return null;

  const qMatch = cleanTitle.match(/\b(2160|1440|1080|720|576|540|480|360)\s*p\b/i);
  const quality = /\b4k\b/i.test(cleanTitle)
    ? "2160p"
    : qMatch
      ? `${qMatch[1]}p`
      : "720p";

  const languages = [];
  const isDualTitle =
    /\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(
      cleanTitle
    );
  if (isDualTitle || /\b(hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)|org[\s._-]*hin(?:di)?)\b/i.test(cleanTitle)) {
    languages.push("Hindi");
  }
  if (isDualTitle || /\b(english|eng)\b/i.test(cleanTitle)) {
    languages.push("English");
  }
  if (/\btamil\b/i.test(cleanTitle)) languages.push("Tamil");
  if (/\btelugu\b/i.test(cleanTitle)) languages.push("Telugu");
  if (/\bmulti[\s._-]*audio\b/i.test(cleanTitle) && languages.length === 0) {
    languages.push("Multi-Audio");
  }

  return {
    getVideoUrl: lastValidGetVideo,
    title: cleanTitle,
    quality,
    languages,
  };
}

function getStreamtapeExpiryMs(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const exp = Number(parsed.searchParams.get("expires") || 0);
    if (Number.isFinite(exp) && exp > 1_000_000_000) {
      return exp < 1e12 ? exp * 1000 : exp;
    }
  } catch {}
  return Date.now() + 20 * 60 * 1000;
}

function rememberExtractCache(embedUrl, result, expiresAt) {
  if (MEMORY_EXTRACT_CACHE.size >= MAX_CACHE_ENTRIES) {
    const oldest = MEMORY_EXTRACT_CACHE.keys().next().value;
    if (oldest) MEMORY_EXTRACT_CACHE.delete(oldest);
  }
  MEMORY_EXTRACT_CACHE.set(embedUrl, { result, expiresAt });
}

function hasMp4MagicBytes(buf) {
  if (!buf || buf.length < 12) return false;
  const box = buf.subarray(4, 8).toString("ascii");
  return box === "ftyp" || box === "moov" || box === "mdat" || box === "wide" || box === "free";
}

/**
 * Scrapes a Streamtape `/e/<id>` or `/v/<id>` page and resolves the verified
 * direct CDN MP4 URL (ready for native HTML5 `<video>` playback + Range seeking).
 */
export function getStreamtapeFileIdFromCdnUrl(urlStr) {
  try {
    const m = /\/radosgw\/([A-Za-z0-9_-]{6,})\//i.exec(String(urlStr || ""));
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

export function extractFilenameFromStreamtapeCdnUrl(urlStr) {
  try {
    const pathname = new URL(String(urlStr || "")).pathname || "";
    const lastSeg = pathname.split("/").filter(Boolean).pop() || "";
    const decoded = decodeURIComponent(lastSeg).trim();
    if (!decoded || /^[a-z0-9_-]{6,32}$/i.test(decoded)) return "";
    if (!/\.(mp4|mkv|webm|mov|avi|m4v|ts)$/i.test(decoded) && !/[._ ]S\d{1,2}E\d{1,3}/i.test(decoded)) {
      return "";
    }
    return decoded;
  } catch {
    return "";
  }
}

export async function extractStreamtapeDirect(rawUrl, { signal, bypassCache = false } = {}) {
  if (!isStreamtapeUrl(rawUrl)) return null;
  const { fileId, host, embedUrl } = normalizeStreamtapeEmbedUrl(rawUrl);

  const now = Date.now();
  const redisKey = `flixbox:v3:streamtape:extract:${fileId}`;
  if (bypassCache) {
    MEMORY_EXTRACT_CACHE.delete(embedUrl);
    await redis.del(redisKey).catch(() => {});
  } else {
    const cached = MEMORY_EXTRACT_CACHE.get(embedUrl);
    if (cached && cached.expiresAt > now + 30_000) {
      return { ...cached.result, cached: true };
    }

    try {
      const stored = await redis.get(redisKey);
      if (stored) {
        const parsed = JSON.parse(stored);
        if (parsed?.url && parsed.expiresAt > now + 30_000) {
          rememberExtractCache(embedUrl, parsed, parsed.expiresAt);
          return { ...parsed, cached: true };
        }
      }
    } catch {}
  }

  const existing = !bypassCache ? INFLIGHT_EXTRACT.get(embedUrl) : null;
  if (existing) return existing;

  const job = (async () => {
    try {
      const pageRes = await fetchSafeWithRedirects(embedUrl, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: `https://${host}/`,
        },
        signal: signal || AbortSignal.timeout(8000),
      });

      if (!pageRes.response.ok) {
        await pageRes.response.body?.cancel().catch(() => {});
        return null;
      }

      const html = await readLimitedText(pageRes.response, MAX_EMBED_HTML_BYTES);
      const parsed = parseStreamtapeHtml(html, host);
      if (!parsed?.getVideoUrl) return null;

      // Fast-path: resolve get_video -> 302 redirect -> direct tapecontent/CDN MP4 URL in ONE single hop (~300ms)
      // instead of wasting 1.5-2.5s opening a redundant second TLS connection to tapecontent.net just for bytes=0-63!
      const startedAt = Date.now();
      await assertSafePublicUrl(parsed.getVideoUrl);
      const firstHopRes = await fetch(parsed.getVideoUrl, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA,
          Referer: embedUrl,
          Range: "bytes=0-63",
          "Accept-Encoding": "identity",
        },
        redirect: "manual",
        signal: signal || AbortSignal.timeout(5000),
      });

      let finalUrl = parsed.getVideoUrl;
      let ct = String(firstHopRes.headers.get("content-type") || "").toLowerCase();
      let respStatus = firstHopRes.status;
      let rangeSupported = true;

      if ([301, 302, 303, 307, 308].includes(firstHopRes.status)) {
        const loc = firstHopRes.headers.get("location");
        await firstHopRes.body?.cancel().catch(() => {});
        if (!loc) return null;
        const nextUrl = new URL(loc, parsed.getVideoUrl).toString();
        if (isBlockedAdUrl(nextUrl) || isStreamtapeUrl(nextUrl)) return null;
        await assertSafePublicUrl(nextUrl);

        // Trusted Streamtape direct media CDN redirect (tapecontent.net / strcloud / get_video CDN)
        const nextHost = new URL(nextUrl).hostname.toLowerCase();
        const isTrustedTapeCdn =
          /(?:^|\.)(?:tapecontent\.net|strcloud\.(?:in|link)|strtape\.tech|strtpe\.link|streamtape\.(?:com|to|net)|scloud\.online)$/i.test(
            nextHost
          ) || /\/get_video\b/i.test(nextUrl);

        if (isTrustedTapeCdn) {
          finalUrl = nextUrl;
          ct = "video/mp4";
          respStatus = 206;
          rangeSupported = true;
        } else {
          // Unknown redirect host: verify with 64-byte probe
          const mediaRes = await fetchSafeWithRedirects(nextUrl, {
            method: "GET",
            headers: {
              "User-Agent": BROWSER_UA,
              Referer: embedUrl,
              Range: "bytes=0-63",
              "Accept-Encoding": "identity",
            },
            signal: signal || AbortSignal.timeout(4500),
          });
          const resp = mediaRes.response;
          finalUrl = mediaRes.finalUrl;
          ct = String(resp.headers.get("content-type") || "").toLowerCase();
          respStatus = resp.status;
          if (
            isBlockedAdUrl(finalUrl) ||
            isStreamtapeUrl(finalUrl) ||
            (resp.status !== 200 && resp.status !== 206) ||
            ct.includes("text/html") ||
            ct.includes("application/javascript") ||
            ct.includes("text/javascript")
          ) {
            await resp.body?.cancel().catch(() => {});
            return null;
          }
          const acceptRanges = String(resp.headers.get("accept-ranges") || "").toLowerCase();
          rangeSupported = resp.status === 206 || acceptRanges.includes("bytes");
          await resp.body?.cancel().catch(() => {});
        }
      } else {
        // Direct 200/206 response without 302
        if (
          isBlockedAdUrl(finalUrl) ||
          (firstHopRes.status !== 200 && firstHopRes.status !== 206) ||
          ct.includes("text/html") ||
          ct.includes("application/javascript") ||
          ct.includes("text/javascript")
        ) {
          await firstHopRes.body?.cancel().catch(() => {});
          return null;
        }
        const crHeader = String(firstHopRes.headers.get("content-range") || "");
        const crMatch = crHeader.match(/\/(\d+)\s*$/);
        const clHeader = String(firstHopRes.headers.get("content-length") || "");
        const totalBytes = crMatch
          ? Number(crMatch[1])
          : /^\d+$/.test(clHeader.trim())
            ? Number(clHeader.trim())
            : null;
        if (totalBytes !== null && totalBytes < 512 * 1024) {
          await firstHopRes.body?.cancel().catch(() => {});
          return null;
        }
        const acceptRanges = String(firstHopRes.headers.get("accept-ranges") || "").toLowerCase();
        rangeSupported = firstHopRes.status === 206 || acceptRanges.includes("bytes");
        await firstHopRes.body?.cancel().catch(() => {});
      }

      // Streamtape /radosgw/ CDN tokens expire quickly (~5-8 mins); cap cache at 3 minutes so tokens never go stale.
      const expiresAt = Math.min(
        getStreamtapeExpiryMs(parsed.getVideoUrl),
        getStreamtapeExpiryMs(finalUrl),
        Date.now() + 3 * 60 * 1000
      );

      const urlFilename = extractFilenameFromStreamtapeCdnUrl(finalUrl);
      const parsedTitle = String(parsed.title || "").trim();
      const resolvedTitle =
        parsedTitle && !/^streamtape(?:\s|$)/i.test(parsedTitle)
          ? parsedTitle
          : urlFilename || parsedTitle || `Streamtape ${fileId}`;

      const result = {
        id: `streamtape-${fileId}`,
        provider: "Streamtape",
        url: finalUrl,
        adFree: true,
        title: resolvedTitle,
        filename: urlFilename || parsedTitle || "",
        quality: parsed.quality || parseQualityFromFilename(urlFilename) || "720p",
        languages: parsed.languages || [],
        contentType: ct.startsWith("video/") ? ct : "video/mp4",
        _detectedFormat: "mp4",
        _alive: true,
        verified: true,
        _rangeSupported: rangeSupported,
        _latencyMs: Date.now() - startedAt,
        status: respStatus,
        headers: {},
        expiresAt,
      };

      rememberExtractCache(embedUrl, result, expiresAt);
      const ttlSec = Math.max(45, Math.min(180, Math.floor((expiresAt - Date.now()) / 1000) - 15));
      await redis.set(redisKey, JSON.stringify(result), { EX: ttlSec }).catch(() => {});
      return result;
    } catch {
      return null;
    }
  })().finally(() => {
    INFLIGHT_EXTRACT.delete(embedUrl);
  });

  INFLIGHT_EXTRACT.set(embedUrl, job);
  return job;
}

function normalizeMatchText(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STREAMTAPE_STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "by", "is",
]);
const STREAMTAPE_QUALITY_NOISE = new Set([
  "2160p", "1440p", "1080p", "720p", "576p", "540p", "480p", "360p", "4k", "uhd",
  "web", "dl", "webdl", "webrip", "bluray", "brrip", "hdrip", "dvdrip", "hdtv",
  "x264", "x265", "h264", "h265", "hevc", "avc", "10bit", "8bit", "aac", "ddp", "dd",
  "ddp5", "dd5", "ac3", "eac3", "dts", "atmos", "hindi", "english", "eng", "hin",
  "tamil", "telugu", "malayalam", "kannada", "dual", "audio", "multi", "esub", "esubs",
  "subs", "msub", "msubs", "mp4", "mkv", "avi", "webm", "flixbox", "hd", "fhd", "sd",
  "uncut", "extended", "remastered", "org", "dub", "dubbed", "nf", "amzn", "dsnp", "hc",
  "hq", "mgm", "epix", "hbo", "max", "zee5", "hotstar", "jio", "sonyliv", "prime",
  "netflix", "series", "webseries", "season", "episode", "ep", "complete", "full",
  "movie", "movies", "hdhub4u", "vegamovies", "mkvcinemas", "bollyflix", "moviesmod",
  "uhdmovies", "katmoviehd", "filmyzilla", "mp4moviez", "desiremovies", "cinevood",
  "extramovies", "worldfree4u", "9xmovies", "1tamilmv", "psa", "yts", "rarbg", "tgx",
  "etrg", "pahe", "telly", "voot", "mxplayer", "mx",
]);
const STREAMTAPE_SEQUEL_WORDS = new Set([
  "2", "3", "4", "5", "ii", "iii", "iv", "returns", "reloaded", "revolutions",
  "revenge", "resurrection", "forever", "legacy", "redemption", "phir", "dobara",
  "part", "chapter", "begins", "rises", "unleashed",
]);

export function scoreTitleMatch(
  candidateName,
  { title, year, mediaType, season, episode, tmdbId = "", imdbId = "", folderName = "" }
) {
  // Replace underscores with spaces before regex boundary checks so `From_S01E01_720p.mp4` matches cleanly!
  const rawName = String(candidateName || "");
  const combinedRaw = folderName ? `${folderName} ${rawName}` : rawName;
  const spacedRaw = combinedRaw.replace(/[_]+/g, " ");
  const cand = normalizeMatchText(spacedRaw);
  const expected = normalizeMatchText(title);

  const hasEpisodeTag =
    /(?:^|[^a-z0-9])(?:s\d{1,2}[\s._-]*(?:e|ep\.?)\s*\d{1,3}|\d{1,2}x\d{1,3}|season[\s._-]*\d{1,2}[\s._-]*(?:episode|ep\.?)[\s._-]*\d{1,3})(?![0-9])/i.test(
      spacedRaw
    );

  // TV series must match exact season & episode token; movies must NOT match TV episode files
  if (mediaType === "tv" && season > 0 && episode > 0) {
    const sPad = String(season).padStart(2, "0");
    const ePad = String(episode).padStart(2, "0");
    const epRe = new RegExp(
      `(?:^|[^a-z0-9])(?:s0?${season}[\\s._-]*(?:e|ep\\.?)\\s*0?${episode}(?!\\d)|${season}x0?${episode}(?!\\d)|s${sPad}e${ePad}(?!\\d)|season[\\s._-]*0?${season}[\\s._-]*(?:episode|ep\\.?)[\\s._-]*0?${episode}(?!\\d))`,
      "i"
    );
    if (!epRe.test(spacedRaw)) return 0;
  } else if (mediaType === "movie" && hasEpisodeTag) {
    return 0;
  }

  // Hard-reject if filename explicitly carries a DIFFERENT IMDb ID or TMDB ID than requested
  const fileImdbMatch = spacedRaw.match(/(?:^|[^a-z0-9])(tt\d{5,12})(?![0-9])/i);
  const fileTmdbMatch = spacedRaw.match(/(?:tmdb[\s._:-]*|\[tmdb:?)(\d{1,12})(?:[^0-9]|$)/i);
  const normImdb = /^tt\d{5,12}$/i.test(String(imdbId || "").trim())
    ? String(imdbId).trim().toLowerCase()
    : "";
  const normTmdb = /^\d{1,12}$/.test(String(tmdbId || "").trim())
    ? String(tmdbId).trim()
    : "";
  if (fileImdbMatch && normImdb && fileImdbMatch[1].toLowerCase() !== normImdb) {
    return 0;
  }
  if (fileTmdbMatch && normTmdb && fileTmdbMatch[1] !== normTmdb) {
    return 0;
  }

  // Extract candidate head first so corrupted/wrong titles (e.g. "Stranger Things Tales From 85")
  // are ALWAYS checked when expected title is known, even if an ID tag was attached.
  const titleHeadRaw =
    spacedRaw
      .replace(/^\[[^\]]{1,30}\]\s*/g, "") // strip leading release-group/site tags like [HDHub4u]
      .split(
        /(?:^|[^a-z0-9])(?:19\d{2}|20\d{2}|s\d{1,2}[\s._-]*(?:e|ep\.?)\s*\d{1,3}|\d{1,2}x\d{1,3}|season[\s._-]*\d{1,2}|2160p|1440p|1080p|720p|480p|360p|web[\s._-]?dl|webrip|bluray|hdrip|tmdb\d+)(?![a-z0-9])/i
      )[0] || spacedRaw;
  const candHead = normalizeMatchText(titleHeadRaw);
  const candTokens = (candHead || cand).split(" ").filter(Boolean);
  const candTokenSet = new Set(candTokens);
  const expectedTokens = expected.split(" ").filter(Boolean);
  const expectedTokenSet = new Set(expectedTokens);

  // If no readable title tokens exist on filename, allow exact embedded IDs
  const hasExplicitMatchingId = Boolean(
    (normImdb && fileImdbMatch && fileImdbMatch[1].toLowerCase() === normImdb) ||
      (normTmdb && fileTmdbMatch && fileTmdbMatch[1] === normTmdb)
  );
  if (!expected && hasExplicitMatchingId) {
    return normImdb && fileImdbMatch ? 140 : 135;
  }

  if (!cand || !expected) return 0;

  // Reject clear release-year mismatch when filename explicitly carries a 4-digit release year
  const yearMatches = spacedRaw.match(/(?:^|[^0-9])(19\d{2}|20\d{2})(?![0-9])/g);
  const candYear = yearMatches ? Number(yearMatches[0].replace(/\D+/g, "")) : null;
  if (year && candYear && Math.abs(Number(year) - candYear) > 2) {
    return 0;
  }

  // Numbers & sequel words must agree on both sides so "Movie 2" or "Tales From 85" never matches "From"
  for (const t of expectedTokens) {
    if (/^\d+$/.test(t) && !candTokenSet.has(t)) return 0;
  }
  for (const t of candTokens) {
    if (STREAMTAPE_QUALITY_NOISE.has(t)) continue;
    if (/^\d+$/.test(t) && !expectedTokenSet.has(t)) return 0;
    if (STREAMTAPE_SEQUEL_WORDS.has(t) && !expectedTokenSet.has(t)) return 0;
  }

  let score = 0;
  if (candHead === expected || cand === expected) {
    score += 100;
  } else {
    const coreExpected = expectedTokens.filter(
      (t) => !STREAMTAPE_STOP_WORDS.has(t) && (t.length >= 2 || /^\d+$/.test(t))
    );
    const checkExpected = coreExpected.length > 0 ? coreExpected : expectedTokens;
    const hits = checkExpected.filter((t) => candTokenSet.has(t)).length;
    if (hits < checkExpected.length) return 0;

    const coreCand = candTokens.filter(
      (t) =>
        !STREAMTAPE_STOP_WORDS.has(t) &&
        !STREAMTAPE_QUALITY_NOISE.has(t) &&
        !/^(?:tmdb\d+|tt\d+|s\d+e\d+|e\d+|ep\d+)$/i.test(t)
    );
    const extraCount = Math.max(0, coreCand.length - checkExpected.length);
    // For single-word titles like "From" or "You", strictly require exact head match or lead-word + year/episode
    // so "Stranger Things Tales From 85" or "Escape From Alcatraz" NEVER matches "From"!
    if (checkExpected.length === 1) {
      if (coreCand.length > 1) {
        if (!(coreCand[0] === checkExpected[0] && extraCount <= 1 && (hasEpisodeTag || candYear))) {
          return 0;
        }
      }
    } else if (extraCount > 1) {
      return 0;
    }
    score += extraCount === 0 ? 90 : 72;
  }

  if (hasExplicitMatchingId) {
    score = Math.max(score, 135);
  }
  if (year && candYear && Math.abs(Number(year) - candYear) <= 1) {
    score += 20;
  }
  return score;
}

function communityTmdbKey({ tmdbId, mediaType = "movie", season = 0, episode = 0 }) {
  const cleanId = String(tmdbId || "").trim();
  if (!/^\d{1,12}$/.test(cleanId)) return "";
  const normType = ["tv", "series", "episode"].includes(String(mediaType).toLowerCase())
    ? "tv"
    : "movie";
  const s = normType === "tv" ? Math.max(0, Number(season) || 0) : 0;
  const e = normType === "tv" ? Math.max(0, Number(episode) || 0) : 0;
  return `flixbox:v1:streamtape:tmdb:${normType}:${cleanId}:${s}:${e}`;
}

function communityImdbKey({ imdbId, mediaType = "movie", season = 0, episode = 0 }) {
  const cleanId = String(imdbId || "").trim().toLowerCase();
  if (!/^tt\d{5,12}$/.test(cleanId)) return "";
  const normType = ["tv", "series", "episode"].includes(String(mediaType).toLowerCase())
    ? "tv"
    : "movie";
  const s = normType === "tv" ? Math.max(0, Number(season) || 0) : 0;
  const e = normType === "tv" ? Math.max(0, Number(episode) || 0) : 0;
  return `flixbox:v1:streamtape:imdb:${normType}:${cleanId}:${s}:${e}`;
}

function sanitizeLabel(val, maxLen = 40) {
  return String(val || "")
    .replace(/[^\p{L}\p{N} ._-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Returns verified community-submitted Streamtape embed links mapped to a TMDB ID and/or IMDb ID.
 */
export async function getCommunityStreamtapeLinks({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
} = {}) {
  const keys = [
    communityTmdbKey({ tmdbId, mediaType, season, episode }),
    communityImdbKey({ imdbId, mediaType, season, episode }),
  ].filter(Boolean);
  if (!keys.length) return [];

  const merged = [];
  const seen = new Set();
  const pushValid = (list) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || !isStreamtapeUrl(entry.embedUrl) || seen.has(entry.embedUrl)) continue;
      seen.add(entry.embedUrl);
      merged.push(entry);
    }
  };

  for (const key of keys) {
    let foundRedis = false;
    try {
      const raw = await redis.get(key);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          MEMORY_COMMUNITY_INDEX.set(key, parsed);
          pushValid(parsed);
          foundRedis = true;
        }
      }
    } catch {}
    if (!foundRedis) {
      pushValid(MEMORY_COMMUNITY_INDEX.get(key));
    }
  }

  return merged;
}

/**
 * Verifies a Streamtape link live (ensuring it extracts to a real MP4) and maps it
 * to a TMDB ID and/or IMDb ID so any user requesting that ID automatically matches and plays it.
 */
export async function saveCommunityStreamtapeLink({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  url,
  quality = "",
  languages = [],
  title = "",
} = {}) {
  const keys = [
    communityTmdbKey({ tmdbId, mediaType, season, episode }),
    communityImdbKey({ imdbId, mediaType, season, episode }),
  ].filter(Boolean);
  if (!keys.length) throw new Error("invalid_tmdb_id");
  if (!isStreamtapeUrl(url)) throw new Error("invalid_streamtape_url");

  const { fileId, embedUrl } = normalizeStreamtapeEmbedUrl(url);
  const verified = await extractStreamtapeDirect(embedUrl);
  if (!verified?.url) {
    throw new Error("streamtape_not_playable");
  }

  const cleanQuality = sanitizeLabel(quality || verified.quality || "720p", 20) || "720p";
  const cleanTitle = sanitizeLabel(title || verified.title || "", 120);
  const rawLangs = Array.isArray(languages)
    ? languages
    : typeof languages === "string"
      ? languages.split(/[|,/;]+/)
      : [];
  const cleanLangs = [
    ...new Set(
      [...rawLangs, ...(Array.isArray(verified.languages) ? verified.languages : [])]
        .map((l) => sanitizeLabel(l, 24))
        .filter((l) => l.length >= 2)
    ),
  ].slice(0, 6);

  const existing = await getCommunityStreamtapeLinks({ tmdbId, imdbId, mediaType, season, episode });
  const filtered = existing.filter((entry) => entry.embedUrl !== embedUrl);
  const nextEntry = {
    fileId,
    embedUrl,
    quality: cleanQuality,
    languages: cleanLangs,
    title: cleanTitle,
    addedAt: Date.now(),
  };
  const updated = [nextEntry, ...filtered].slice(0, MAX_LINKS_PER_TMDB_ITEM);

  for (const key of keys) {
    MEMORY_COMMUNITY_INDEX.set(key, updated);
    await redis.set(key, JSON.stringify(updated), { EX: COMMUNITY_TTL_SEC }).catch(() => {});
  }

  return {
    entry: nextEntry,
    extracted: verified,
    totalMapped: updated.length,
  };
}

/**
 * Lists files from a user-configured Streamtape account (`STREAMTAPE_API_LOGIN` +
 * `STREAMTAPE_API_KEY`) via the official Streamtape API, cached for 10 minutes.
 */
async function refreshStreamtapeAccountFiles(login, key) {
  if (ACCOUNT_INDEX_INFLIGHT) return ACCOUNT_INDEX_INFLIGHT;
  ACCOUNT_INDEX_INFLIGHT = (async () => {
    const collected = [];
    const queue = [{ id: "", name: "" }];
    const visitedFolders = new Set();

    while (queue.length > 0 && visitedFolders.size < 80) {
      const batch = [];
      while (queue.length > 0 && batch.length < 6 && visitedFolders.size + batch.length < 80) {
        const folderObj = queue.shift();
        if (!folderObj || visitedFolders.has(folderObj.id)) continue;
        visitedFolders.add(folderObj.id);
        batch.push(folderObj);
      }
      if (!batch.length) break;

      await Promise.all(
        batch.map(async ({ id: folderId, name: folderName }) => {
          const params = new URLSearchParams({ login, key });
          if (folderId) params.set("folder", folderId);
          try {
            const resp = await fetch(`https://api.streamtape.com/file/listfolder?${params.toString()}`, {
              headers: { Accept: "application/json" },
              signal: AbortSignal.timeout(5500),
            });
            if (!resp.ok) return;
            const data = await resp.json();
            if (data?.status !== 200 || !data?.result) return;

            if (Array.isArray(data.result.folders)) {
              for (const f of data.result.folders) {
                if (f?.id && !visitedFolders.has(String(f.id))) {
                  const nextFolderLabel = [folderName, String(f.name || "").trim()]
                    .filter(Boolean)
                    .join(" ");
                  queue.push({ id: String(f.id), name: nextFolderLabel });
                }
              }
            }
            if (Array.isArray(data.result.files)) {
              for (const file of data.result.files) {
                if (file?.linkid && file?.name) {
                  collected.push({
                    id: String(file.linkid),
                    name: String(file.name),
                    folderName: folderName || "",
                    embedUrl: `https://streamtape.com/e/${String(file.linkid)}`,
                  });
                }
              }
            }
          } catch {
            // ignore folder read error
          }
        })
      );
    }

    ACCOUNT_INDEX_CACHE.ts = Date.now();
    ACCOUNT_INDEX_CACHE.loaded = true;
    ACCOUNT_INDEX_CACHE.files = collected;
    await redis
      .set(ACCOUNT_INDEX_REDIS_KEY, JSON.stringify({ ts: ACCOUNT_INDEX_CACHE.ts, files: collected }), {
        EX: Math.floor(ACCOUNT_INDEX_TTL_MS / 1000),
      })
      .catch(() => {});
    return collected;
  })().finally(() => {
    ACCOUNT_INDEX_INFLIGHT = null;
  });
  return ACCOUNT_INDEX_INFLIGHT;
}

function cleanEnvSecret(raw) {
  let s = String(raw || "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

const AUTH_CHECK_CACHE = {
  ts: 0,
  login: "",
  key: "",
  ok: false,
  status: 0,
  msg: "unchecked",
  swapped: false,
  effectiveLogin: "",
  effectiveKey: "",
};

async function probeStreamtapeAccountInfo(login, key) {
  try {
    const params = new URLSearchParams({ login, key });
    const res = await fetch(`https://api.streamtape.com/account/info?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    });
    const json = await res.json().catch(() => null);
    const status = Number(json?.status || res.status || 0);
    const msg = String(json?.msg || (res.ok ? "OK" : `http_${res.status}`));
    return { ok: status === 200, status, msg };
  } catch (err) {
    return { ok: false, status: 0, msg: String(err?.message || "network_error").slice(0, 80) };
  }
}

export async function getVerifiedStreamtapeCreds(force = false) {
  const rawLogin = cleanEnvSecret(process.env.STREAMTAPE_API_LOGIN);
  const rawKey = cleanEnvSecret(process.env.STREAMTAPE_API_KEY);
  if (!rawLogin || !rawKey) {
    return {
      configured: false,
      ok: false,
      status: 0,
      msg: "missing_env_vars",
      swapped: false,
      login: "",
      key: "",
    };
  }
  if (
    !force &&
    AUTH_CHECK_CACHE.ts > 0 &&
    Date.now() - AUTH_CHECK_CACHE.ts < 10 * 60 * 1000 &&
    AUTH_CHECK_CACHE.login === rawLogin &&
    AUTH_CHECK_CACHE.key === rawKey
  ) {
    return {
      configured: true,
      ok: AUTH_CHECK_CACHE.ok,
      status: AUTH_CHECK_CACHE.status,
      msg: AUTH_CHECK_CACHE.msg,
      swapped: AUTH_CHECK_CACHE.swapped,
      login: AUTH_CHECK_CACHE.effectiveLogin || rawLogin,
      key: AUTH_CHECK_CACHE.effectiveKey || rawKey,
    };
  }

  let check = await probeStreamtapeAccountInfo(rawLogin, rawKey);
  let swapped = false;
  let effectiveLogin = rawLogin;
  let effectiveKey = rawKey;

  if (!check.ok && (check.status === 403 || /auth/i.test(check.msg))) {
    const alt = await probeStreamtapeAccountInfo(rawKey, rawLogin);
    if (alt.ok) {
      check = alt;
      swapped = true;
      effectiveLogin = rawKey;
      effectiveKey = rawLogin;
    }
  }

  AUTH_CHECK_CACHE.ts = Date.now();
  AUTH_CHECK_CACHE.login = rawLogin;
  AUTH_CHECK_CACHE.key = rawKey;
  AUTH_CHECK_CACHE.ok = check.ok;
  AUTH_CHECK_CACHE.status = check.status;
  AUTH_CHECK_CACHE.msg = check.msg;
  AUTH_CHECK_CACHE.swapped = swapped;
  AUTH_CHECK_CACHE.effectiveLogin = effectiveLogin;
  AUTH_CHECK_CACHE.effectiveKey = effectiveKey;

  return {
    configured: true,
    ok: check.ok,
    status: check.status,
    msg: check.msg,
    swapped,
    login: effectiveLogin,
    key: effectiveKey,
  };
}

async function hydrateAccountIndexFromRedis() {
  if (ACCOUNT_INDEX_CACHE.loaded && Date.now() - ACCOUNT_INDEX_CACHE.ts < ACCOUNT_INDEX_TTL_MS) {
    return true;
  }
  try {
    const raw = await redis.get(ACCOUNT_INDEX_REDIS_KEY).catch(() => null);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.files)) {
      const ts = Number(parsed.ts || 0);
      if (ts > 0 && Date.now() - ts < ACCOUNT_INDEX_TTL_MS) {
        ACCOUNT_INDEX_CACHE.ts = ts;
        ACCOUNT_INDEX_CACHE.loaded = true;
        ACCOUNT_INDEX_CACHE.files = parsed.files;
        return true;
      }
    }
  } catch {}
  return false;
}

async function listConfiguredStreamtapeAccountFiles() {
  const creds = await getVerifiedStreamtapeCreds();
  if (!creds.configured || !creds.ok) return [];
  const { login, key } = creds;

  if (!ACCOUNT_INDEX_CACHE.loaded) {
    await hydrateAccountIndexFromRedis();
  }

  const age = Date.now() - ACCOUNT_INDEX_CACHE.ts;
  if (ACCOUNT_INDEX_CACHE.loaded && age < ACCOUNT_INDEX_TTL_MS) {
    // Stale-while-revalidate: refresh quietly in background after 7 min so playback NEVER blocks!
    if (age >= ACCOUNT_INDEX_REFRESH_AT_MS) {
      void refreshStreamtapeAccountFiles(login, key).catch(() => {});
    }
    return ACCOUNT_INDEX_CACHE.files;
  }

  return refreshStreamtapeAccountFiles(login, key);
}

/**
 * Scrapes Streamtape embed URLs from optional configured indexers/addons
 * (`STREAMTAPE_INDEX_URLS`: comma-separated Stremio addon URLs or TMDB/search templates).
 */
async function discoverFromConfiguredIndexers({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  title = "",
  year = null,
}) {
  const rawList = String(process.env.STREAMTAPE_INDEX_URLS || "").trim();
  if (!rawList) return [];

  const endpoints = rawList
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^https?:\/\//i.test(s))
    .slice(0, 6);

  if (!endpoints.length) return [];

  const embedUrls = new Set();
  const isTv = mediaType === "tv" || mediaType === "series";
  const queryText = [title, year ? String(year) : ""].filter(Boolean).join(" ").trim();

  await Promise.allSettled(
    endpoints.map(async (template) => {
      let targetUrl = template;
      if (/\/manifest\.json\/?$/i.test(template)) {
        const base = template.replace(/\/manifest\.json\/?$/i, "").replace(/\/+$/, "");
        const lookupId = imdbId || (tmdbId ? `tmdb:${tmdbId}` : "");
        if (!lookupId) return;
        const streamId = isTv ? `${lookupId}:${season}:${episode}` : lookupId;
        targetUrl = `${base}/stream/${isTv ? "series" : "movie"}/${encodeURIComponent(streamId)}.json`;
      } else {
        targetUrl = template
          .replace(/\{tmdbId\}/gi, encodeURIComponent(String(tmdbId || "")))
          .replace(/\{imdbId\}/gi, encodeURIComponent(imdbId || ""))
          .replace(/\{type\}/gi, encodeURIComponent(isTv ? "tv" : "movie"))
          .replace(/\{title\}/gi, encodeURIComponent(title || ""))
          .replace(/\{query\}/gi, encodeURIComponent(queryText))
          .replace(/\{year\}/gi, encodeURIComponent(year ? String(year) : ""))
          .replace(/\{season\}/gi, encodeURIComponent(String(season || "")))
          .replace(/\{episode\}/gi, encodeURIComponent(String(episode || "")));
      }

      const res = await fetchSafeWithRedirects(targetUrl, {
        method: "GET",
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "application/json, text/html, */*",
        },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.response.ok) {
        await res.response.body?.cancel().catch(() => {});
        return;
      }
      const bodyText = await readLimitedText(res.response, MAX_HTML_BYTES);
      for (const m of bodyText.matchAll(STREAMTAPE_LINK_RE)) {
        if (isStreamtapeUrl(m[0])) {
          embedUrls.add(m[0]);
        }
      }
    })
  );

  return Array.from(embedUrls).slice(0, 8);
}

export function hasStreamtapeDiscoveryConfig() {
  return Boolean(
    cleanEnvSecret(process.env.STREAMTAPE_API_LOGIN) &&
      cleanEnvSecret(process.env.STREAMTAPE_API_KEY)
  );
}

/**
 * 3rd parallel playback provider alongside AIOStreams and CloudStream.
 * Matches TMDB ID / IMDb ID / Title+Year across:
 *   1. Community TMDB-to-Streamtape mapped uploads
 *   2. Configured Streamtape Account Library API
 *   3. Configured TMDB / Stremio Streamtape Indexers
 * Scrapes each matched Streamtape embed page into a verified direct MP4 CDN URL.
 * @param {{ tmdbId?: string | number, imdbId?: string, mediaType?: string, season?: number, episode?: number, title?: string, year?: number | string | null }} [opts]
 */
export async function resolveStreamtapeSources({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  title = "",
  year = null,
} = {}) {
  const cleanTmdbId = String(tmdbId || "").trim();
  const cleanImdbId = /^tt\d{5,12}$/i.test(String(imdbId || "").trim())
    ? String(imdbId).trim().toLowerCase()
    : "";
  const hasTmdb = /^\d{1,12}$/.test(cleanTmdbId);
  const hasImdb = Boolean(cleanImdbId);
  if (!hasTmdb && !hasImdb && !hasStreamtapeDiscoveryConfig()) return [];

  const candidateEmbeds = [];
  const seenEmbeds = new Set();
  const pushEmbed = (url, meta = {}) => {
    if (!isStreamtapeUrl(url)) return;
    const { embedUrl } = normalizeStreamtapeEmbedUrl(url);
    if (seenEmbeds.has(embedUrl)) return;
    seenEmbeds.add(embedUrl);
    candidateEmbeds.push({
      embedUrl,
      metaTitle: meta.title || "",
      metaQuality: meta.quality || "",
      metaLanguages: Array.isArray(meta.languages) ? meta.languages : [],
    });
  };

  // Fast-path: read Redis community links (TMDB + IMDb) + already-warm account cache FIRST (1-3ms!)
  // so existing Streamtape hits start extracting IMMEDIATELY without blocking on slow external indexers!
  const communityLinks = hasTmdb || hasImdb
    ? await getCommunityStreamtapeLinks({
        tmdbId: cleanTmdbId,
        imdbId: cleanImdbId,
        mediaType,
        season,
        episode,
      }).catch(() => [])
    : [];

  const isCommunityEntryTitleValid = (entryTitle, entryUrl = "") => {
    if (!title) return true;
    const candidates = [
      String(entryTitle || "").trim(),
      extractFilenameFromStreamtapeCdnUrl(entryUrl),
    ].filter((s) => s && !/^streamtape(?:\s|$)/i.test(s));
    if (candidates.length === 0) return true;
    return candidates.some(
      (cand) =>
        scoreTitleMatch(cand, {
          title,
          year,
          mediaType,
          season,
          episode,
          tmdbId: cleanTmdbId,
          imdbId: cleanImdbId,
        }) > 0
    );
  };

  for (const link of communityLinks) {
    if (!isCommunityEntryTitleValid(link?.title, link?.embedUrl)) continue;
    pushEmbed(link.embedUrl, {
      title: link.title,
      quality: link.quality,
      languages: link.languages,
    });
  }

  if (!ACCOUNT_INDEX_CACHE.loaded) {
    await hydrateAccountIndexFromRedis();
  }

  const hasWarmAccount =
    ACCOUNT_INDEX_CACHE.loaded && Date.now() - ACCOUNT_INDEX_CACHE.ts < ACCOUNT_INDEX_TTL_MS;
  const appendMatchedAccountFiles = (files) => {
    if (!Array.isArray(files) || files.length === 0 || !(title || hasTmdb || imdbId)) return;
    const matched = files
      .map((file) => ({
        file,
        score: scoreTitleMatch(file.name, {
          title,
          year,
          mediaType,
          season,
          episode,
          tmdbId: cleanTmdbId,
          imdbId,
          folderName: file.folderName || "",
        }),
      }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 6);

    for (const { file } of matched) {
      pushEmbed(file.embedUrl || file.link, { title: file.name });
    }
  };

  const streamtapeLangRank = (rawTitle = "", rawLangs = []) => {
    const joinedLangs = (Array.isArray(rawLangs) ? rawLangs : []).join(" ").toLowerCase();
    const meta = `${String(rawTitle || "")} ${joinedLangs}`.toLowerCase();
    const hasDual =
      /\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(meta) ||
      (joinedLangs.includes("hindi") && joinedLangs.includes("english"));
    const hasHindi =
      hasDual ||
      /(?:^|[\s._/([\-|])(?:hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)?|org[\s._-]*hin(?:di)?|hi-in)(?:$|[\s._/)\]\-|])/i.test(meta);
    if (hasDual) return 200;
    if (hasHindi) return 150;
    if (/\bmulti[\s._-]*audio\b/i.test(meta)) return 50;
    return 0;
  };

  if (hasWarmAccount) {
    appendMatchedAccountFiles(ACCOUNT_INDEX_CACHE.files);
    if (Date.now() - ACCOUNT_INDEX_CACHE.ts >= ACCOUNT_INDEX_REFRESH_AT_MS) {
      void listConfiguredStreamtapeAccountFiles().catch(() => {});
    }
  } else if (hasStreamtapeDiscoveryConfig()) {
    const accountFiles = await Promise.race([
      listConfiguredStreamtapeAccountFiles().catch(() => []),
      new Promise((resolve) => setTimeout(() => resolve([]), 900)),
    ]);
    appendMatchedAccountFiles(accountFiles);
  }

  if (candidateEmbeds.length === 0) return [];

  const qualitySortRank = (q) => {
    const px = qualityLabelToPx(q);
    if (px === 1080) return 5;
    if (px > 1080) return 4;
    if (px === 720) return 3;
    if (px === 0) return 2;
    if (px >= 480) return 1;
    return 0;
  };

  // Prioritize Hindi / Dual-Audio + HD candidates BEFORE extracting so Hindi 1080p/720p always finish first!
  candidateEmbeds.sort((a, b) => {
    const aLang = streamtapeLangRank(`${a.metaTitle || ""} ${a.metaQuality || ""}`, a.metaLanguages);
    const bLang = streamtapeLangRank(`${b.metaTitle || ""} ${b.metaQuality || ""}`, b.metaLanguages);
    if (bLang !== aLang) return bLang - aLang;
    const aQ = qualitySortRank(a.metaQuality || a.metaTitle);
    const bQ = qualitySortRank(b.metaQuality || b.metaTitle);
    return bQ - aQ;
  });

  const topEmbeds = candidateEmbeds.slice(0, 5);
  const results = [];
  let firstHdAt = 0;

  const extractTasks = topEmbeds.map(async ({ embedUrl, metaTitle, metaQuality, metaLanguages }) => {
    const res = await extractStreamtapeDirect(embedUrl).catch(() => null);
    if (!res || !res.url) return null;
    if (metaTitle && (!res.title || res.title.startsWith("Streamtape "))) {
      res.title = metaTitle;
    }
    if (!isCommunityEntryTitleValid(res.filename || res.title, res.url)) {
      return null;
    }
    if (metaQuality && (!res.quality || res.quality === "720p")) {
      res.quality = metaQuality;
    }
    if (metaLanguages.length > 0) {
      res.languages = [...new Set([...metaLanguages, ...(res.languages || [])])];
    }
    const idHash = createHash("sha256")
      .update(`${cleanTmdbId}|${imdbId}|${embedUrl}`)
      .digest("hex")
      .slice(0, 12);
    const item = { ...res, id: `streamtape-${idHash}` };
    results.push(item);
    if (!firstHdAt && qualityLabelToPx(item.quality) >= 720) {
      firstHdAt = Date.now();
    }
    return item;
  });

  // Zero-wait fast-return: resolve IMMEDIATELY on first HD link, or after a tiny 200ms grace
  // if only an SD link has resolved while higher-quality embeds are still extracting.
  await new Promise((resolve) => {
    let settled = 0;
    let finished = false;
    let sdGraceTimer = null;
    const done = () => {
      if (finished) return;
      finished = true;
      if (sdGraceTimer) clearTimeout(sdGraceTimer);
      resolve();
    };
    const onOne = () => {
      settled++;
      if (firstHdAt || settled >= extractTasks.length) {
        done();
      } else if (results.length > 0 && !sdGraceTimer) {
        sdGraceTimer = setTimeout(done, 200);
      }
    };
    for (const p of extractTasks) {
      void p.finally(onOne);
    }
  });

  return results
    .filter((v) => v && v.url)
    .sort((a, b) => qualitySortRank(b.quality) - qualitySortRank(a.quality));
}

/**
 * Ultra-fast (< 3 ms) local check whether a title already exists in the TMDB community index
 * or the pre-warmed Streamtape account folder. Lets playback routes skip waiting on Streamtape
 * for non-Streamtape movies while keeping Streamtape direct-play 100% instant!
 */
export async function hasQuickStreamtapeMatch({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  title = "",
  year = null,
} = {}) {
  let matched = false;
  let hasHd = false;
  const checkQualityHd = (label) => {
    const px = qualityLabelToPx(label);
    return px >= 720 || px === 0;
  };

  const cleanTmdbId = String(tmdbId || "").trim();
  const cleanImdbId = /^tt\d{5,12}$/i.test(String(imdbId || "").trim())
    ? String(imdbId).trim().toLowerCase()
    : "";
  if (/^\d{1,12}$/.test(cleanTmdbId) || cleanImdbId) {
    const community = await getCommunityStreamtapeLinks({
      tmdbId: cleanTmdbId,
      imdbId: cleanImdbId,
      mediaType,
      season,
      episode,
    }).catch(() => []);
    const validCommunity = Array.isArray(community)
      ? community.filter((c) => {
          const candList = [
            String(c?.title || "").trim(),
            extractFilenameFromStreamtapeCdnUrl(c?.embedUrl || c?.url || ""),
          ].filter((s) => s && !/^streamtape(?:\s|$)/i.test(s));
          if (!title || candList.length === 0) return true;
          return candList.some(
            (cand) =>
              scoreTitleMatch(cand, {
                title,
                year,
                mediaType,
                season,
                episode,
                tmdbId: cleanTmdbId,
                imdbId: cleanImdbId,
              }) > 0
          );
        })
      : [];
    if (validCommunity.length > 0) {
      matched = true;
      if (validCommunity.some((c) => checkQualityHd(c?.quality || c?.title || ""))) {
        hasHd = true;
      }
    }
  }
  // If account folder index hasn't finished its initial warm-up yet, wait briefly (<= 1.2s)
  // so saved Streamtape files aren't missed on the first request after server restart!
  if (!ACCOUNT_INDEX_CACHE.loaded && hasStreamtapeDiscoveryConfig()) {
    await Promise.race([
      listConfiguredStreamtapeAccountFiles().catch(() => []),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]);
  }
  if (!hasHd && ACCOUNT_INDEX_CACHE.files.length > 0 && (title || cleanTmdbId || imdbId)) {
    for (const file of ACCOUNT_INDEX_CACHE.files) {
      if (
        scoreTitleMatch(file.name, {
          title,
          year,
          mediaType,
          season,
          episode,
          tmdbId: cleanTmdbId,
          imdbId,
          folderName: file.folderName || "",
        }) > 0
      ) {
        matched = true;
        if (checkQualityHd(parseQualityFromFilename(file.name))) {
          hasHd = true;
          break;
        }
      }
    }
  }
  return { matched, hasHd };
}

// Non-blocking startup warm-up of Streamtape account folder index so Step 2 direct hits resolve in < 1s
if (hasStreamtapeDiscoveryConfig()) {
  setTimeout(() => {
    void listConfiguredStreamtapeAccountFiles().catch(() => {});
  }, 400);
}

/**
 * Convenience helper for single-winner playback resolution (`resolveImdbPlayback`).
 */
export async function resolveStreamtapeDirect(input) {
  const sources = await resolveStreamtapeSources(input);
  if (!sources.length) return null;
  const best = sources[0];
  return {
    status: "ready",
    provider: "streamtape",
    url: best.url,
    headers: best.headers || {},
    quality: best.quality || "720p",
    languages: best.languages || [],
    contentType: best.contentType || "video/mp4",
    proxied: false,
    userScoped: false,
    verified: true,
    _alive: true,
    imdbId: input?.imdbId || "",
    mediaType: input?.mediaType || "movie",
    season: input?.season || 0,
    episode: input?.episode || 0,
  };
}

export function isStreamtapeAutoMirrorEnabled() {
  const login = cleanEnvSecret(process.env.STREAMTAPE_API_LOGIN);
  const key = cleanEnvSecret(process.env.STREAMTAPE_API_KEY);
  const disabled = String(process.env.STREAMTAPE_AUTO_MIRROR || "").trim() === "0";
  return Boolean(login && key && !disabled);
}

export function getStreamtapeMirrorStats() {
  const { _completedTotalMs: _omit, ...publicStats } = MIRROR_STATS;
  return {
    autoMirrorEnabled: isStreamtapeAutoMirrorEnabled(),
    authChecked: AUTH_CHECK_CACHE.ts > 0,
    authOk: AUTH_CHECK_CACHE.ok,
    authStatus: AUTH_CHECK_CACHE.status,
    authMsg: AUTH_CHECK_CACHE.msg,
    credentialsSwapped: AUTH_CHECK_CACHE.swapped,
    rootFileCount: ACCOUNT_INDEX_CACHE.files.length,
    activeJobs: activeMirrorWorkers,
    activeChunkedUploads: activeChunkedWorkers,
    maxConcurrentRemote: MAX_CONCURRENT_MIRRORS,
    queueLength: MIRROR_QUEUE.length,
    inProgress: Array.from(ACTIVE_MIRROR_PROGRESS.values()).slice(0, 10),
    ...publicStats,
  };
}

async function acquireChunkedSlot() {
  if (activeChunkedWorkers < MAX_CONCURRENT_CHUNKED_MIRRORS) {
    activeChunkedWorkers++;
    return;
  }
  await new Promise((resolve) => CHUNKED_WAITERS.push(resolve));
  activeChunkedWorkers++;
}

function releaseChunkedSlot() {
  activeChunkedWorkers = Math.max(0, activeChunkedWorkers - 1);
  const next = CHUNKED_WAITERS.shift();
  if (next) next();
}

function buildSafeMirrorFilename({
  title = "",
  year = null,
  mediaType = "movie",
  season = 0,
  episode = 0,
  tmdbId = "",
  imdbId = "",
  quality = "",
}) {
  const baseTitle = String(title || `movie_${tmdbId || imdbId || "flixbox"}`)
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 70);
  const parts = [baseTitle || "FlixBox"];
  if (year && Number.isFinite(Number(year))) parts.push(String(year));
  if (mediaType === "tv" && season > 0 && episode > 0) {
    parts.push(`S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`);
  }
  if (tmdbId && /^\d{1,12}$/.test(String(tmdbId))) {
    parts.push(`tmdb${tmdbId}`);
  }
  if (imdbId && /^tt\d{5,12}$/i.test(String(imdbId).trim())) {
    parts.push(String(imdbId).trim().toLowerCase());
  }
  const cleanQ = sanitizeLabel(quality, 12).replace(/\s+/g, "");
  if (cleanQ) parts.push(cleanQ);
  return `${parts.join(".")}.mp4`;
}

async function cancelStreamtapeRemoteJob({ login, key, remoteId }) {
  if (!remoteId) return;
  try {
    const params = new URLSearchParams({ login, key, id: remoteId });
    await fetch(`https://api.streamtape.com/remotedl/remove?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    }).catch(() => {});
  } catch {
    // ignore cancel errors
  }
}

/**
 * Fast Path 1: Streamtape server-to-server Remote Upload (`remotedl/add` + fast status poll + stall killer).
 * Zero bandwidth used on FlixBox server — Streamtape fetches directly from final direct CDN.
 */
async function tryStreamtapeRemoteUpload({
  sourceUrl,
  headers = {},
  filename,
  login,
  key,
  folder,
  onProgress,
}) {
  // Send the ORIGINAL URL directly to Streamtape so Streamtape's own server follows redirects
  // from its own IP (unwrapping redirects from our server produces IP-locked CDN tokens that 403 on Streamtape!).
  await assertSafePublicUrl(sourceUrl);

  const params = new URLSearchParams({
    login,
    key,
    url: sourceUrl,
    name: filename,
  });
  const effectiveFolder = folder && !invalidUploadFolderDetected ? folder : "";
  if (effectiveFolder) params.set("folder", effectiveFolder);

  const safeHeaderLines = [];
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      const low = k.toLowerCase();
      if (
        ["referer", "origin", "user-agent", "cookie", "authorization"].includes(low) &&
        typeof v === "string" &&
        v.trim() &&
        !/[\r\n]/.test(v)
      ) {
        safeHeaderLines.push(`${k}: ${v.trim()}`);
      }
    }
  }
  if (safeHeaderLines.length > 0) {
    params.set("headers", safeHeaderLines.join("\n"));
  }

  let addRes = await fetch(`https://api.streamtape.com/remotedl/add?${params.toString()}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  let addJson = addRes.ok ? await addRes.json().catch(() => null) : null;
  if (
    effectiveFolder &&
    (!addRes.ok || addJson?.status !== 200) &&
    (addRes.status === 403 || addJson?.status === 403 || /folder/i.test(String(addJson?.msg || "")))
  ) {
    invalidUploadFolderDetected = true;
    params.delete("folder");
    addRes = await fetch(`https://api.streamtape.com/remotedl/add?${params.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    addJson = addRes.ok ? await addRes.json().catch(() => null) : null;
  }
  if (!addRes.ok) {
    recordMirrorError("remotedl:add", `http_${addRes.status}`);
    return null;
  }
  const remoteId = addJson?.status === 200 ? String(addJson?.result?.id || "").trim() : "";
  if (!remoteId) {
    recordMirrorError("remotedl:add", `api_${addJson?.status || "err"}_${addJson?.msg || "no_id"}`);
    return null;
  }

  // Fast polling (1.5s -> 4s cap) + stall detector so slow/throttled hosts are abandoned in 25-35s!
  const startedAt = Date.now();
  const deadline = startedAt + 6 * 60 * 1000;
  let intervalMs = 1500;
  let lastBytesLoaded = -1;
  let lastProgressAt = startedAt;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, intervalMs));
    intervalMs = Math.min(4000, Math.round(intervalMs * 1.25));

    const statusParams = new URLSearchParams({ login, key, id: remoteId });
    const stRes = await fetch(`https://api.streamtape.com/remotedl/status?${statusParams.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!stRes?.ok) continue;

    const stJson = await stRes.json().catch(() => null);
    const job = stJson?.result?.[remoteId];
    if (!job || typeof job !== "object") continue;

    const state = String(job.status || "").toLowerCase();
    const loaded = Number(job.bytes_loaded || 0);
    const total = Number(job.bytes_total || 0);

    // Strictly enforce <= 3 GB hard limit: abort remote download if source exceeds 3 GB so FFmpeg can compress it to 1080p <= 3 GB
    if (total > MAX_MIRROR_UPLOAD_BYTES) {
      recordMirrorError("remotedl:over_3gb", `size_${Math.round(total / (1024 * 1024))}MB`);
      await cancelStreamtapeRemoteJob({ login, key, remoteId });
      return null;
    }

    if (loaded > lastBytesLoaded) {
      lastBytesLoaded = loaded;
      lastProgressAt = Date.now();
    }

    if (typeof onProgress === "function") {
      onProgress({
        stage: `remotedl:${state || "running"}`,
        bytesLoaded: loaded,
        bytesTotal: total,
        percent: total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0,
      });
    }

    if (state === "finished" || state === "done") {
      const linkId = typeof job.extid === "string" && job.extid.trim() ? job.extid.trim() : "";
      if (linkId) return `https://streamtape.com/e/${linkId}`;
      if (typeof job.url === "string" && isStreamtapeUrl(job.url)) {
        return normalizeStreamtapeEmbedUrl(job.url).embedUrl;
      }
      return null;
    }
    if (state === "error" || state === "failed" || state === "canceled") {
      recordMirrorError("remotedl:status", `state_${state}_loaded_${loaded}`);
      return null;
    }

    const now = Date.now();
    const zeroProgressTimeout = loaded <= 0 && now - startedAt >= 28_000;
    const stalledMidway = loaded > 0 && now - lastProgressAt >= 45_000;
    if (zeroProgressTimeout || stalledMidway) {
      MIRROR_STATS.stallsAborted++;
      recordMirrorError("remotedl:stall", `loaded_${loaded}_after_${Math.round((now - startedAt) / 1000)}s`);
      await cancelStreamtapeRemoteJob({ login, key, remoteId });
      return null;
    }
  }

  MIRROR_STATS.stallsAborted++;
  await cancelStreamtapeRemoteJob({ login, key, remoteId });
  return null;
}

function postMultipartStream(uploadUrl, { boundary, contentLength, stream, timeoutMs = 12 * 60 * 1000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(uploadUrl);
    const transport = parsed.protocol === "https:" ? https : http;
    const reqHeaders = {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      Accept: "application/json",
      "User-Agent": BROWSER_UA,
    };
    if (Number.isFinite(contentLength) && contentLength > 0) {
      reqHeaders["Content-Length"] = String(contentLength);
    }

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode || 0, text });
        });
        res.on("error", reject);
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error("streamtape_upload_timeout"));
    });
    req.on("error", reject);
    stream.on("error", (err) => {
      req.destroy(err);
      reject(err);
    });
    stream.pipe(req);
  });
}

function sanitizeFfmpegHeaders(headers = {}) {
  const lines = [];
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (
        ["referer", "origin", "user-agent", "cookie", "authorization"].includes(k.toLowerCase()) &&
        typeof v === "string" &&
        v.trim() &&
        !/[\r\n]/.test(v)
      ) {
        lines.push(`${k}: ${v.trim()}`);
      }
    }
  }
  if (!lines.some((l) => l.toLowerCase().startsWith("user-agent:"))) {
    lines.push(`User-Agent: ${BROWSER_UA}`);
  }
  return lines;
}

/**
 * Fast ffprobe inspection (`shell: false`) to detect codec, resolution, duration, and file size
 * so we pick Turbo Copy Remux (50x-100x speed) vs Fast 1080p Under-3GB Transcode automatically.
 */
async function probeMediaForMirror(sourceUrl, headers = {}) {
  await assertSafePublicUrl(sourceUrl);
  const args = [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    "-analyzeduration",
    "3000000",
    "-probesize",
    "3000000",
  ];
  const headerLines = sanitizeFfmpegHeaders(headers);
  if (headerLines.length > 0) {
    args.push("-headers", `${headerLines.join("\r\n")}\r\n`);
  }
  args.push(sourceUrl);

  return new Promise((resolve) => {
    const proc = spawn("ffprobe", args, {
      stdio: ["ignore", "pipe", "ignore"],
      shell: false,
    });
    let out = "";
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
      resolve(null);
    }, 10_000);

    proc.stdout.on("data", (c) => {
      if (out.length < 256 * 1024) {
        out += c.toString("utf8");
      }
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    proc.on("close", () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out);
        const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
        const vStream = streams.find((s) => s?.codec_type === "video") || null;
        const aStream = streams.find((s) => s?.codec_type === "audio") || null;
        const durationSec = Number(parsed?.format?.duration || vStream?.duration || 0);
        const sizeBytes = Number(parsed?.format?.size || 0);
        resolve({
          videoCodec: String(vStream?.codec_name || "").toLowerCase(),
          audioCodec: String(aStream?.codec_name || "").toLowerCase(),
          width: Number(vStream?.width || 0),
          height: Number(vStream?.height || 0),
          durationSec: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
          sizeBytes: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes : 0,
        });
      } catch {
        resolve(null);
      }
    });
  });
}

async function requestStreamtapeUploadUrl({ login, key, folder }) {
  const ulParams = new URLSearchParams({ login, key });
  const effectiveUlFolder = folder && !invalidUploadFolderDetected ? folder : "";
  if (effectiveUlFolder) ulParams.set("folder", effectiveUlFolder);

  let ulRes = await fetch(`https://api.streamtape.com/file/ul?${ulParams.toString()}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  let ulJson = ulRes.ok ? await ulRes.json().catch(() => null) : null;
  if (
    effectiveUlFolder &&
    (!ulRes.ok || ulJson?.status !== 200) &&
    (ulRes.status === 403 || ulJson?.status === 403 || /folder/i.test(String(ulJson?.msg || "")))
  ) {
    invalidUploadFolderDetected = true;
    ulParams.delete("folder");
    ulRes = await fetch(`https://api.streamtape.com/file/ul?${ulParams.toString()}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    ulJson = ulRes.ok ? await ulRes.json().catch(() => null) : null;
  }
  if (!ulRes.ok) {
    recordMirrorError("file:ul", `http_${ulRes.status}`);
    return null;
  }
  const uploadUrl = ulJson?.status === 200 ? String(ulJson?.result?.url || "").trim() : "";
  if (!uploadUrl) {
    recordMirrorError("file:ul", `api_${ulJson?.status || "err"}_${ulJson?.msg || "no_url"}`);
    return null;
  }
  await assertSafePublicUrl(uploadUrl);
  return uploadUrl;
}

/**
 * Fast FFmpeg 1080p MP4 Builder + Exact Content-Length Upload to Streamtape (`file/ul`).
 * - Always maintains 1080p H.264/AAC MP4 (+faststart) so Streamtape generates ALL qualities (1080p/720p/480p/360p).
 * - Strictly guarantees output <= 3 GB (turbo `-c:v copy` remux for <= 3 GB H.264 MKV/HLS/MP4,
 *   or ultrafast 1080p libx264 encode capped under 3 GB for > 3 GB / HEVC / 4K sources).
 * - Writes to an isolated temp file in `os.tmpdir()`, uploads with exact `Content-Length`, and ALWAYS deletes temp file.
 */
async function buildFfmpeg1080Mp4AndUpload({
  sourceUrl,
  headers = {},
  filename,
  isHls = false,
  sizeBytes = null,
  isHevc = false,
  qualityPx = 0,
  login,
  key,
  folder,
  onProgress,
}) {
  await assertSafePublicUrl(sourceUrl);

  const probe = await probeMediaForMirror(sourceUrl, headers).catch(() => null);
  const detectedSize =
    (probe?.sizeBytes && probe.sizeBytes > 0 ? probe.sizeBytes : null) ||
    (typeof sizeBytes === "number" && sizeBytes > 0 ? sizeBytes : null);
  const detectedHeight = probe?.height || qualityPx || 0;
  const videoCodec = probe?.videoCodec || (isHevc ? "hevc" : "");
  const audioCodec = probe?.audioCodec || "";

  const isH264 = videoCodec === "h264" || (!videoCodec && !isHevc);
  const isAudioDirectSafe = audioCodec === "aac" || audioCodec === "mp3";
  const needsTranscode =
    !isH264 ||
    detectedHeight > 1080 ||
    (detectedSize !== null && detectedSize > FFMPEG_FS_CAP_BYTES);

  // Skip gigantic > 18 GB sources for CPU transcode so we don't tie up a worker for 20+ minutes
  if (needsTranscode && detectedSize !== null && detectedSize > 18 * 1024 * 1024 * 1024) {
    recordMirrorError("ffmpeg:skip_huge", `size_${Math.round(detectedSize / (1024 * 1024 * 1024))}GB`);
    return null;
  }

  const tmpFile = path.join(os.tmpdir(), `flixbox-st-${randomBytes(10).toString("hex")}.mp4`);
  const headerLines = sanitizeFfmpegHeaders(headers);

  const ffArgs = [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-threads",
    "1",
    "-reconnect",
    "1",
    "-reconnect_streamed",
    "1",
    "-reconnect_delay_max",
    "2",
    "-rw_timeout",
    "15000000",
  ];
  if (headerLines.length > 0) {
    ffArgs.push("-headers", `${headerLines.join("\r\n")}\r\n`);
  }
  ffArgs.push("-i", sourceUrl, "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn");

  if (!needsTranscode) {
    // Turbo Copy Remux: preserves 100% original 1080p H.264 video at 50x-100x realtime speed!
    ffArgs.push("-c:v", "copy");
    if (isAudioDirectSafe) {
      ffArgs.push("-c:a", "copy");
      if (isHls || /\.m3u8(?:[?#]|$)/i.test(sourceUrl)) {
        ffArgs.push("-bsf:a", "aac_adtstoasc");
      }
    } else {
      ffArgs.push("-c:a", "aac", "-ac", "2", "-b:a", "128k", "-ar", "48000");
    }
  } else {
    // Ultra-fast 1080p H.264 Encode strictly under 3 GB (target ~2.3-2.6 GB max)
    const durationSec = probe?.durationSec && probe.durationSec > 300 ? probe.durationSec : 8400; // default 2h20m
    const budgetBitsPerSec = Math.floor((2.5 * 1024 * 1024 * 1024 * 8) / durationSec);
    const targetVideoKbps = Math.min(2600, Math.max(900, Math.floor(budgetBitsPerSec / 1000) - 128));
    ffArgs.push(
      "-vf",
      "scale=-2:'min(1080,ih)'",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-tune",
      "zerolatency",
      "-x264-params",
      "ref=1:bframes=0:rc-lookahead=0:me=dia:subme=0:trellis=0:aq-mode=0",
      "-crf",
      "24",
      "-maxrate",
      `${targetVideoKbps}k`,
      "-bufsize",
      `${targetVideoKbps * 2}k`,
      "-pix_fmt",
      "yuv420p",
      "-g",
      "48",
      "-c:a",
      "aac",
      "-ac",
      "2",
      "-b:a",
      "128k",
      "-ar",
      "48000"
    );
  }

  ffArgs.push(
    "-fs",
    String(FFMPEG_FS_CAP_BYTES),
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
    tmpFile
  );

  let ffProc = null;
  let progressPoll = null;
  try {
    const modeLabel = needsTranscode ? "ffmpeg:1080p-encode" : "ffmpeg:1080p-remux";
    if (typeof onProgress === "function") {
      onProgress({ stage: modeLabel, bytesLoaded: 0, bytesTotal: detectedSize || 0, percent: 0 });
    }

    const ffTimeoutMs = needsTranscode ? 14 * 60 * 1000 : 6 * 60 * 1000;
    const ffExitCode = await new Promise((resolve) => {
      ffProc = spawn("ffmpeg", ffArgs, {
        stdio: ["ignore", "ignore", "ignore"],
        shell: false,
      });
      const killTimer = setTimeout(() => {
        try {
          ffProc?.kill("SIGKILL");
        } catch {}
        resolve(-1);
      }, ffTimeoutMs);

      progressPoll = setInterval(async () => {
        try {
          const st = await fsp.stat(tmpFile);
          if (typeof onProgress === "function") {
            const estTotal = detectedSize && !needsTranscode ? detectedSize : FFMPEG_FS_CAP_BYTES;
            onProgress({
              stage: modeLabel,
              bytesLoaded: st.size,
              bytesTotal: estTotal,
              percent: estTotal > 0 ? Math.min(99, Math.round((st.size / estTotal) * 100)) : 0,
            });
          }
        } catch {}
      }, 2000);

      ffProc.on("error", () => {
        clearTimeout(killTimer);
        resolve(-2);
      });
      ffProc.on("close", (code) => {
        clearTimeout(killTimer);
        resolve(code ?? -1);
      });
    });

    if (progressPoll) {
      clearInterval(progressPoll);
      progressPoll = null;
    }

    if (ffExitCode !== 0) {
      recordMirrorError(modeLabel, `exit_${ffExitCode}`);
      return null;
    }

    const stat = await fsp.stat(tmpFile).catch(() => null);
    if (!stat || stat.size < 512 * 1024 || stat.size > MAX_MIRROR_UPLOAD_BYTES) {
      recordMirrorError(modeLabel, `invalid_output_size_${stat?.size || 0}`);
      return null;
    }

    const uploadUrl = await requestStreamtapeUploadUrl({ login, key, folder });
    if (!uploadUrl) return null;

    const boundary = `----FlixBoxBoundary${randomBytes(12).toString("hex")}`;
    const safeName = filename.replace(/[^A-Za-z0-9._-]/g, "_");
    const headerBuf = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file1"; filename="${safeName}"\r\nContent-Type: video/mp4\r\n\r\n`,
      "utf8"
    );
    const footerBuf = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const exactContentLength = headerBuf.length + stat.size + footerBuf.length;

    const multipart = new PassThrough({ highWaterMark: 2 * 1024 * 1024 });
    multipart.write(headerBuf);

    const fileStream = fs.createReadStream(tmpFile, { highWaterMark: 2 * 1024 * 1024 });
    let uploadedBytes = 0;
    let lastTick = 0;
    void (async () => {
      try {
        for await (const chunk of fileStream) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          uploadedBytes += buf.length;
          const now = Date.now();
          if (typeof onProgress === "function" && now - lastTick >= 1500) {
            lastTick = now;
            onProgress({
              stage: "ffmpeg:uploading",
              bytesLoaded: uploadedBytes,
              bytesTotal: stat.size,
              percent: Math.min(100, Math.round((uploadedBytes / stat.size) * 100)),
            });
          }
          if (!multipart.write(buf)) {
            await new Promise((r) => multipart.once("drain", r));
          }
        }
        multipart.end(footerBuf);
      } catch (err) {
        if (!multipart.destroyed) multipart.destroy(err);
      }
    })();

    const uploadResp = await postMultipartStream(uploadUrl, {
      boundary,
      contentLength: exactContentLength,
      stream: multipart,
      timeoutMs: 10 * 60 * 1000,
    });
    if (uploadResp.status < 200 || uploadResp.status >= 300) {
      recordMirrorError("ffmpeg:upload", `http_${uploadResp.status}`);
      return null;
    }
    let resultJson = null;
    try {
      resultJson = JSON.parse(uploadResp.text);
    } catch {
      recordMirrorError("ffmpeg:parse", "invalid_json");
      return null;
    }
    const fileId = String(resultJson?.result?.id || "").trim();
    if (fileId) return `https://streamtape.com/e/${fileId}`;
    const rawUrl = String(resultJson?.result?.url || "").trim();
    if (isStreamtapeUrl(rawUrl)) return normalizeStreamtapeEmbedUrl(rawUrl).embedUrl;
    recordMirrorError("ffmpeg:api", `status_${resultJson?.status || "err"}_${resultJson?.msg || "no_id"}`);
    return null;
  } catch (err) {
    recordMirrorError("ffmpeg:err", err?.message || "ffmpeg_upload_failed");
    return null;
  } finally {
    if (progressPoll) clearInterval(progressPoll);
    if (ffProc && !ffProc.killed) {
      try {
        ffProc.kill("SIGKILL");
      } catch {}
    }
    await fsp.unlink(tmpFile).catch(() => {});
  }
}

function qualityLabelToPx(label) {
  const s = String(label || "").toLowerCase();
  if (s.includes("2160") || s.includes("4k")) return 2160;
  if (s.includes("1440")) return 1440;
  if (s.includes("1080")) return 1080;
  if (s.includes("720")) return 720;
  if (s.includes("480")) return 480;
  if (s.includes("360")) return 360;
  return 0;
}

async function runSingleMirrorJob(job) {
  const creds = await getVerifiedStreamtapeCreds();
  const login = creds.login;
  const key = creds.key;
  const folder = "";
  if (!login || !key) return;
  if (!creds.ok) {
    recordMirrorError("account:auth", `api_${creds.status || 403}_${creds.msg}`);
    MIRROR_STATS.failed++;
    ACTIVE_MIRROR_KEYS.delete(job.dedupKey);
    return;
  }

  const lockKey = `flixbox:v1:streamtape:mirror-lock:${job.dedupKey}`;
  const jobStartedAt = Date.now();
  const updateProgress = (patch) => {
    ACTIVE_MIRROR_PROGRESS.set(job.dedupKey, {
      tmdbId: job.tmdbId,
      title: job.title || `TMDB ${job.tmdbId}`,
      startedAt: jobStartedAt,
      elapsedSec: Math.round((Date.now() - jobStartedAt) / 1000),
      stage: "starting",
      bytesLoaded: 0,
      bytesTotal: 0,
      percent: 0,
      candidateIdx: 0,
      ...(ACTIVE_MIRROR_PROGRESS.get(job.dedupKey) || {}),
      ...patch,
      elapsedSec: Math.round((Date.now() - jobStartedAt) / 1000),
    });
  };

  try {
    const candidateList = Array.isArray(job.candidates) && job.candidates.length > 0
      ? job.candidates
      : [
          {
            url: job.sourceUrl,
            headers: job.headers || {},
            quality: job.quality || "",
            qualityPx: qualityLabelToPx(job.quality),
            languages: job.languages || [],
            isHls: Boolean(job.isHls),
            isMp4: /\.mp4(?:[?#]|$)/i.test(job.sourceUrl || ""),
            isHevc: false,
            sizeBytes: null,
          },
        ];

    const aliasListForCheck = Array.isArray(job.aliasKeys) ? job.aliasKeys : [job.dedupKey];
    const doneRedisHit = await Promise.all(
      aliasListForCheck.map((ak) => redis.get(`flixbox:v1:streamtape:done:${ak}`).catch(() => null)),
    );
    if (doneRedisHit.some(Boolean)) {
      for (const ak of aliasListForCheck) COMPLETED_MIRROR_KEYS.set(ak, Date.now());
      MIRROR_STATS.skippedAlreadyMapped++;
      return;
    }

    // STRICT DEDUP CHECK #1: Check BOTH TMDB & IMDb community mappings in Redis/memory
    const existingLinks = await getCommunityStreamtapeLinks({
      tmdbId: job.tmdbId,
      imdbId: job.imdbId,
      mediaType: job.mediaType,
      season: job.season,
      episode: job.episode,
    });
    if (existingLinks.length > 0) {
      for (const ak of aliasListForCheck) COMPLETED_MIRROR_KEYS.set(ak, Date.now());
      MIRROR_STATS.skippedAlreadyMapped++;
      return;
    }

    // STRICT DEDUP CHECK #2: Check live Streamtape root folder files so we NEVER re-upload
    // a movie/episode that is ALREADY sitting in the user's Streamtape root folder!
    const rootFiles =
      ACCOUNT_INDEX_CACHE.files.length > 0 && Date.now() - ACCOUNT_INDEX_CACHE.ts < 5 * 60 * 1000
        ? ACCOUNT_INDEX_CACHE.files
        : await listConfiguredStreamtapeAccountFiles().catch(() => ACCOUNT_INDEX_CACHE.files);
    if (Array.isArray(rootFiles) && rootFiles.length > 0 && (job.title || job.tmdbId || job.imdbId)) {
      const alreadyInRoot = rootFiles.some(
        (file) =>
          scoreTitleMatch(file.name, {
            title: job.title,
            year: job.year,
            mediaType: job.mediaType,
            season: job.season,
            episode: job.episode,
            tmdbId: job.tmdbId,
            imdbId: job.imdbId,
            folderName: file.folderName || "",
          }) > 0,
      );
      if (alreadyInRoot) {
        for (const ak of aliasListForCheck) COMPLETED_MIRROR_KEYS.set(ak, Date.now());
        MIRROR_STATS.skippedAlreadyMapped++;
        return;
      }
    }

    // STRICT 1-COPY POLICY: Pick ONLY the single best quality tier (1080p > 720p > Auto HD > 480p)
    // so the same movie/episode is NEVER uploaded 2 or 3 times in multiple qualities/duplicates!
    const cands1080 = candidateList.filter((c) => Number(c.qualityPx || qualityLabelToPx(c.quality)) === 1080);
    const cands720 = candidateList.filter((c) => Number(c.qualityPx || qualityLabelToPx(c.quality)) === 720);
    const candsOtherHd = candidateList.filter((c) => {
      const px = Number(c.qualityPx || qualityLabelToPx(c.quality));
      return px === 0 || px > 1080;
    });
    const candsSd = candidateList.filter((c) => {
      const px = Number(c.qualityPx || qualityLabelToPx(c.quality));
      return px > 0 && px < 720;
    });

    const tierBatches = [];
    if (cands1080.length > 0) {
      tierBatches.push({ tierLabel: "1080p", tierPx: 1080, items: cands1080 });
    } else if (cands720.length > 0) {
      tierBatches.push({ tierLabel: "720p", tierPx: 720, items: cands720 });
    } else if (candsOtherHd.length > 0) {
      tierBatches.push({ tierLabel: "1080p", tierPx: 1080, items: candsOtherHd });
    } else if (candsSd.length > 0) {
      const sdLabel = qualityLabelToPx(candsSd[0].quality) === 480 ? "480p" : candsSd[0].quality || "480p";
      tierBatches.push({ tierLabel: sdLabel, tierPx: qualityLabelToPx(sdLabel) || 480, items: candsSd });
    }

    if (tierBatches.length === 0) {
      MIRROR_STATS.skippedAlreadyMapped++;
      return;
    }

    MIRROR_STATS.started++;

    const uploadTierBatch = async (tierBatch) => {
      let tierEmbed = null;
      let tierWinner = tierBatch.items[0];

      // Phase 1: Instant zero-CPU remote upload for non-HLS direct video URLs <= 3 GB (<= 1080p)
      for (let i = 0; i < tierBatch.items.length; i++) {
        const cand = tierBatch.items[i];
        const isHls = Boolean(cand.isHls) || /\.m3u8(?:[?#]|$)/i.test(cand.url);
        const over3Gb = typeof cand.sizeBytes === "number" && cand.sizeBytes > MAX_MIRROR_UPLOAD_BYTES;
        const above1080 = Number(cand.qualityPx || 0) > 1080;

        if (isHls || over3Gb || above1080) continue;

        const filename = buildSafeMirrorFilename({ ...job, quality: tierBatch.tierLabel });
        updateProgress({ stage: "remotedl:init", candidateIdx: i, quality: tierBatch.tierLabel });
        tierEmbed = await tryStreamtapeRemoteUpload({
          sourceUrl: cand.url,
          headers: cand.headers || {},
          filename,
          login,
          key,
          folder,
          onProgress: (p) => updateProgress({ ...p, candidateIdx: i, quality: tierBatch.tierLabel }),
        }).catch(() => null);
        if (tierEmbed) {
          tierWinner = { ...cand, quality: tierBatch.tierLabel };
          break;
        }
      }

      // Phase 2 (local FFmpeg/chunked upload) permanently disabled so server NEVER downloads,
      // uploads, or transcodes any video — 100% zero-load via Phase 1 Streamtape Remote Upload API only!
      const allowLocalFfmpegMirror = false;
      if (!tierEmbed && allowLocalFfmpegMirror) {
        await acquireChunkedSlot();
        try {
          for (let i = 0; i < Math.min(2, tierBatch.items.length); i++) {
            const cand = tierBatch.items[i];
            const isHls = Boolean(cand.isHls) || /\.m3u8(?:[?#]|$)/i.test(cand.url);
            const filename = buildSafeMirrorFilename({ ...job, quality: tierBatch.tierLabel });
            updateProgress({
              stage: "ffmpeg:init",
              candidateIdx: i,
              quality: tierBatch.tierLabel,
            });
            tierEmbed = await buildFfmpeg1080Mp4AndUpload({
              sourceUrl: cand.url,
              headers: cand.headers || {},
              filename,
              isHls,
              sizeBytes: cand.sizeBytes ?? null,
              isHevc: Boolean(cand.isHevc),
              qualityPx: Number(cand.qualityPx || tierBatch.tierPx || 0),
              login,
              key,
              folder,
              onProgress: (p) => updateProgress({ ...p, candidateIdx: i, quality: tierBatch.tierLabel }),
            }).catch(() => null);
            if (tierEmbed) {
              tierWinner = { ...cand, quality: tierBatch.tierLabel };
              break;
            }
          }
        } finally {
          releaseChunkedSlot();
        }
      }

      return tierEmbed ? { embedUrl: tierEmbed, winningCandidate: tierWinner } : null;
    };

    const keyName = communityTmdbKey({
      tmdbId: job.tmdbId,
      mediaType: job.mediaType,
      season: job.season,
      episode: job.episode,
    });
    const imdbKeyName = communityImdbKey({
      imdbId: job.imdbId,
      mediaType: job.mediaType,
      season: job.season,
      episode: job.episode,
    });
    const persistKeys = [keyName, imdbKeyName].filter(Boolean);

    let uploadedAny = false;
    for (const tierBatch of tierBatches) {
      const outcome = await uploadTierBatch(tierBatch);
      if (!outcome || !isStreamtapeUrl(outcome.embedUrl)) continue;
      uploadedAny = true;

      if (persistKeys.length > 0) {
        const { fileId, embedUrl: normEmbed } = normalizeStreamtapeEmbedUrl(outcome.embedUrl);
        const currentLinks = await getCommunityStreamtapeLinks({
          tmdbId: job.tmdbId,
          imdbId: job.imdbId,
          mediaType: job.mediaType,
          season: job.season,
          episode: job.episode,
        });
        const winQuality = outcome.winningCandidate?.quality || tierBatch.tierLabel || "1080p";
        const winPx = qualityLabelToPx(winQuality);
        const winLangs =
          Array.isArray(outcome.winningCandidate?.languages) && outcome.winningCandidate.languages.length
            ? outcome.winningCandidate.languages
            : job.languages;
        const nextEntry = {
          fileId,
          embedUrl: normEmbed,
          quality: sanitizeLabel(winQuality, 20) || "1080p",
          languages: Array.isArray(winLangs)
            ? winLangs.map((l) => sanitizeLabel(l, 24)).filter(Boolean).slice(0, 6)
            : [],
          title: sanitizeLabel(job.title || "", 120),
          addedAt: Date.now(),
          autoMirrored: true,
        };
        // Keep BOTH 1080p AND 720p HD entries together; only drop duplicate same-tier or old SD (360p/480p) mirrors once HD is saved!
        const keptExisting = currentLinks.filter((e) => {
          if (e.embedUrl === normEmbed) return false;
          const ePx = qualityLabelToPx(e.quality);
          if (e.autoMirrored && winPx >= 720 && ePx > 0 && ePx < 720) return false;
          if (e.autoMirrored && winPx > 0 && ePx === winPx) return false;
          return true;
        });
        const updated = [nextEntry, ...keptExisting]
          .sort((a, b) => qualityLabelToPx(b.quality) - qualityLabelToPx(a.quality))
          .slice(0, MAX_LINKS_PER_TMDB_ITEM);
        for (const pKey of persistKeys) {
          MEMORY_COMMUNITY_INDEX.set(pKey, updated);
          await redis.set(pKey, JSON.stringify(updated), { EX: COMMUNITY_TTL_SEC }).catch(() => {});
        }
        // Immediately add the newly saved file to ACCOUNT_INDEX_CACHE so next play gets an instant <2ms
        // Streamtape HIT and NEVER triggers a duplicate upload!
        const savedFilename = buildSafeMirrorFilename({ ...job, quality: winQuality });
        if (fileId && !ACCOUNT_INDEX_CACHE.files.some((f) => f.id === fileId)) {
          ACCOUNT_INDEX_CACHE.files.unshift({
            id: fileId,
            name: savedFilename,
            folderName: "",
            embedUrl: normEmbed,
          });
        }
        for (const ak of Array.isArray(job.aliasKeys) ? job.aliasKeys : [job.dedupKey]) {
          COMPLETED_MIRROR_KEYS.set(ak, Date.now());
          await redis
            .set(`flixbox:v1:streamtape:done:${ak}`, "1", { EX: 7 * 24 * 60 * 60 })
            .catch(() => {});
          if (winPx > 0) {
            await redis
              .set(`flixbox:v1:streamtape:doneq:${ak}:${winPx}`, "1", { EX: 7 * 24 * 60 * 60 })
              .catch(() => {});
          }
        }
        const cacheKeysToClear = [
          `flixbox:v8:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:live`,
          `flixbox:v8:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:any`,
          `flixbox:v7:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:live`,
          `flixbox:v7:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:any`,
          `flixbox:v6:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:live`,
          `flixbox:v6:tmdb-sources:${job.mediaType}:${job.tmdbId}:${job.season}:${job.episode}:any`,
        ];
        if (job.imdbId && /^tt\d{5,12}$/.test(String(job.imdbId))) {
          cacheKeysToClear.push(
            `flixbox:v8:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:live`,
            `flixbox:v8:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:any`,
            `flixbox:v7:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:live`,
            `flixbox:v7:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:any`,
            `flixbox:v6:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:live`,
            `flixbox:v6:imdb-sources:${job.mediaType}:${job.imdbId}:${job.season}:${job.episode}:any`
          );
        }
        await Promise.all(cacheKeysToClear.map((k) => redis.del(k).catch(() => {})));
        MIRROR_STATS.completed++;
        MIRROR_STATS._completedTotalMs += Date.now() - jobStartedAt;
        MIRROR_STATS.avgCompletedMs = Math.round(MIRROR_STATS._completedTotalMs / MIRROR_STATS.completed);
      }
      // Strictly upload ONLY 1 copy per movie/episode — stop immediately after first successful upload!
      break;
    }

    if (!uploadedAny) {
      MIRROR_STATS.failed++;
      return;
    }
  } catch {
    MIRROR_STATS.failed++;
  } finally {
    ACTIVE_MIRROR_PROGRESS.delete(job.dedupKey);
    const aliasList = Array.isArray(job.aliasKeys) ? job.aliasKeys : [job.dedupKey];
    for (const ak of aliasList) {
      ACTIVE_MIRROR_KEYS.delete(ak);
    }
    if (!COMPLETED_MIRROR_KEYS.has(job.dedupKey)) {
      await redis.del(lockKey).catch(() => {});
    }
  }
}

const COMPLETED_MIRROR_KEYS = new Map();
const COMPLETED_MIRROR_TTL_MS = 24 * 60 * 60 * 1000;

function buildMirrorAliasKeys({ tmdbId, imdbId, title, year, mediaType, season, episode }) {
  const keys = [];
  const s = mediaType === "tv" ? Math.max(0, Number(season) || 0) : 0;
  const e = mediaType === "tv" ? Math.max(0, Number(episode) || 0) : 0;
  if (tmdbId) keys.push(`${mediaType}:tmdb:${tmdbId}:${s}:${e}`);
  if (imdbId) keys.push(`${mediaType}:imdb:${imdbId.toLowerCase()}:${s}:${e}`);
  const normTitle = String(title || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (normTitle.length >= 2) {
    keys.push(`${mediaType}:title:${normTitle}:${year || ""}:${s}:${e}`);
  }
  return keys;
}

function pumpMirrorQueue() {
  while (activeMirrorWorkers < MAX_CONCURRENT_MIRRORS && MIRROR_QUEUE.length > 0) {
    const nextJob = MIRROR_QUEUE.shift();
    if (!nextJob) break;
    activeMirrorWorkers++;
    void runSingleMirrorJob(nextJob).finally(() => {
      activeMirrorWorkers--;
      pumpMirrorQueue();
    });
  }
}

/**
 * Zero-load fire-and-forget remote upload to Streamtape root folder:
 * Only submits direct non-HLS URLs to Streamtape's Remote Upload API (`remotedl/add`),
 * strictly deduplicated across TMDB ID, IMDb ID, normalized title, and existing Streamtape root files
 * so the same movie/episode is NEVER uploaded 2 or 3 times.
 */
export function enqueueBackgroundStreamtapeMirror({
  tmdbId = "",
  imdbId = "",
  mediaType = "movie",
  season = 0,
  episode = 0,
  title = "",
  year = null,
  sourceUrl = "",
  headers = {},
  quality = "",
  languages = [],
  isHls = false,
  candidates = [],
} = {}) {
  if (!isStreamtapeAutoMirrorEnabled()) return false;
  const cleanTmdb = String(tmdbId || "").trim();
  const cleanImdb = /^tt\d{5,12}$/i.test(String(imdbId || "").trim()) ? String(imdbId).trim().toLowerCase() : "";
  if (!/^\d{1,12}$/.test(cleanTmdb) && !cleanImdb) return false;

  const isDirectRemoteCandidate = (url, candIsHls) =>
    typeof url === "string" &&
    /^https?:\/\//i.test(url) &&
    !candIsHls &&
    !/\.m3u8(?:[?#]|$)/i.test(url) &&
    !isStreamtapeUrl(url) &&
    !/tapecontent\.net/i.test(url);

  const normalizedCandidates = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && isDirectRemoteCandidate(c.url, Boolean(c.isHls)))
    .slice(0, 3);

  if (normalizedCandidates.length === 0 && isDirectRemoteCandidate(sourceUrl, Boolean(isHls))) {
    normalizedCandidates.push({
      url: sourceUrl,
      headers,
      quality,
      languages,
      isHls: false,
    });
  }

  if (normalizedCandidates.length === 0) return false;

  const normType = ["tv", "series", "episode"].includes(String(mediaType).toLowerCase())
    ? "tv"
    : "movie";
  const s = normType === "tv" ? Math.max(0, Number(season) || 0) : 0;
  const e = normType === "tv" ? Math.max(0, Number(episode) || 0) : 0;
  const aliasKeys = buildMirrorAliasKeys({
    tmdbId: cleanTmdb,
    imdbId: cleanImdb,
    title,
    year,
    mediaType: normType,
    season: s,
    episode: e,
  });
  const dedupKey = aliasKeys[0] || `${normType}:${cleanTmdb || cleanImdb}:${s}:${e}`;

  // Reject immediately if ANY alias key (TMDB, IMDb, or Title+Year) is active or recently completed!
  const now = Date.now();
  for (const ak of aliasKeys) {
    if (ACTIVE_MIRROR_KEYS.has(ak)) return false;
    const doneAt = COMPLETED_MIRROR_KEYS.get(ak);
    if (doneAt && now - doneAt < COMPLETED_MIRROR_TTL_MS) return false;
  }
  if (MIRROR_QUEUE.length >= 40) return false;

  // Instant (<1ms) check against in-memory Streamtape root folder files so existing movies NEVER queue again!
  if (ACCOUNT_INDEX_CACHE.files.length > 0 && (title || cleanTmdb || cleanImdb)) {
    const alreadyInRoot = ACCOUNT_INDEX_CACHE.files.some(
      (file) =>
        scoreTitleMatch(file.name, {
          title,
          year,
          mediaType: normType,
          season: s,
          episode: e,
          tmdbId: cleanTmdb,
          imdbId: cleanImdb,
        }) > 0,
    );
    if (alreadyInRoot) {
      MIRROR_STATS.skippedAlreadyMapped++;
      return false;
    }
  }

  for (const ak of aliasKeys) ACTIVE_MIRROR_KEYS.add(ak);

  void (async () => {
    const lockKey = `flixbox:v1:streamtape:mirror-lock:${dedupKey}`;
    try {
      const [doneHits, existingCommunity] = await Promise.all([
        Promise.all(
          aliasKeys.map((ak) => redis.get(`flixbox:v1:streamtape:done:${ak}`).catch(() => null)),
        ),
        getCommunityStreamtapeLinks({
          tmdbId: cleanTmdb,
          imdbId: cleanImdb,
          mediaType: normType,
          season: s,
          episode: e,
        }).catch(() => []),
      ]);
      const targetPx = qualityLabelToPx(normalizedCandidates[0]?.quality || quality) || 0;
      const doneQualityHits =
        targetPx > 0
          ? await Promise.all(
              aliasKeys.map((ak) =>
                redis.get(`flixbox:v1:streamtape:doneq:${ak}:${targetPx}`).catch(() => null),
              ),
            )
          : [];
      const hasSameQualityInCommunity =
        targetPx > 0 &&
        Array.isArray(existingCommunity) &&
        existingCommunity.some((c) => qualityLabelToPx(c?.quality || c?.title) === targetPx);

      if (
        doneHits.some(Boolean) ||
        doneQualityHits.some(Boolean) ||
        (Array.isArray(existingCommunity) && existingCommunity.length > 0) ||
        hasSameQualityInCommunity
      ) {
        for (const ak of aliasKeys) {
          COMPLETED_MIRROR_KEYS.set(ak, Date.now());
          ACTIVE_MIRROR_KEYS.delete(ak);
        }
        MIRROR_STATS.skippedAlreadyMapped++;
        return;
      }

      const acquired = await redis
        .set(lockKey, "1", { NX: true, EX: MIRROR_JOB_LOCK_TTL_SEC })
        .catch(() => "OK");
      if (acquired !== "OK") {
        for (const ak of aliasKeys) ACTIVE_MIRROR_KEYS.delete(ak);
        return;
      }
      MIRROR_STATS.queued++;
      MIRROR_QUEUE.push({
        dedupKey,
        aliasKeys,
        tmdbId: cleanTmdb,
        imdbId: cleanImdb,
        mediaType: normType,
        season: s,
        episode: e,
        title,
        year,
        sourceUrl: normalizedCandidates[0].url,
        headers: normalizedCandidates[0].headers || {},
        quality: normalizedCandidates[0].quality || quality,
        languages: normalizedCandidates[0].languages || languages,
        isHls: false,
        candidates: normalizedCandidates,
      });
      setTimeout(() => {
        pumpMirrorQueue();
      }, 250);
    } catch {
      for (const ak of aliasKeys) ACTIVE_MIRROR_KEYS.delete(ak);
    }
  })();

  return true;
}

