import 'dotenv/config';
import { ChildProcess, spawn } from 'child_process';
import express, { Express, Request, Response } from 'express';
import net from 'net';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'stream/web';
import { createRequire } from 'module';
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici';
import { createFlixboxBackendRouter, hasStandaloneCatalogConfig } from './backend/routes.js';
import {
  getCachedPlaylist,
  getCachedStreamHead,
  getSharedStreamChunk,
  saveCachedPlaylist,
  saveCachedStreamHead,
} from './backend/shared-stream-cache.js';
import {
  enqueueBackgroundStreamtapeMirror,
  extractStreamtapeDirect,
  getStreamtapeFileIdFromCdnUrl,
  hasStreamtapeDiscoveryConfig,
  isStreamtapeUrl,
  resolveStreamtapeSources,
  scoreTitleMatch,
} from './backend/streamtape.js';
import { resolveCanonicalMediaIdentity, resolveImdbId } from './backend/tmdb.js';
import { resolveMxPlayerSources } from './backend/mxplayer.js';
import { resolveYouTubeSources } from './backend/youtube.js';
import { resolveDailymotionSources } from './backend/dailymotion.js';
import { resolveArchiveOrgSources } from './backend/archive-org.js';
import { resolvePeerTubeSources } from './backend/peertube.js';

export { hasStandaloneCatalogConfig };

const require = createRequire(import.meta.url);
const {
  isBroadcastTvSerial,
  passesCatalogYearAndFameFilter,
} = require('./backend/catalogue/catalog.cjs') as {
  isBroadcastTvSerial: (item: Record<string, unknown>, brand?: string) => boolean;
  passesCatalogYearAndFameFilter: (item: Record<string, unknown>) => boolean;
};

const UPSTREAM_API = (
  process.env.UPSTREAM_API_URL ||
  process.env.VITE_API_TARGET ||
  ''
).replace(/\/+$/, '');

// Persistent HTTP/HTTPS keep-alive connection pool for upstream seeks & chunk fetches.
// Avoids repeated 400-800ms TCP+TLS handshakes whenever the user seeks forward!
const UPSTREAM_POOL_AGENT = new UndiciAgent({
  connections: 128,
  pipelining: 1,
  keepAliveTimeout: 60_000,
  keepAliveMaxTimeout: 120_000,
  connectTimeout: 6_000,
  headersTimeout: 15_000,
  bodyTimeout: 0,
});

interface CatalogCacheEntry {
  status: number;
  contentType: string;
  body: Buffer;
  ts: number;
}

const CATALOG_CACHE = new Map<string, CatalogCacheEntry>();
const INFLIGHT_CATALOG = new Map<string, Promise<CatalogCacheEntry>>();
const CATALOG_FRESH_MS = 5 * 60 * 1000;
const CATALOG_STALE_MS = 30 * 60 * 1000;

const PLAYBACK_CACHE = new Map<string, CatalogCacheEntry>();
const INFLIGHT_PLAYBACK = new Map<string, Promise<CatalogCacheEntry>>();
const PLAYBACK_TTL_MS = 10 * 60 * 1000;

interface StreamAudioTrackInfo {
  index: number;
  lang: string;
  title: string;
  codec: string;
  channels: number;
}

interface StreamMediaInfo {
  ok: boolean;
  durationSec: number;
  formatName: string;
  isMkv: boolean;
  isHls: boolean;
  videoCodec: string;
  audioCodec: string;
  needsRemux: boolean;
  needsVideoTranscode: boolean;
  audioTracks: StreamAudioTrackInfo[];
  ts: number;
}

const STREAM_INFO_CACHE = new Map<string, StreamMediaInfo>();
const INFLIGHT_STREAM_INFO = new Map<string, Promise<StreamMediaInfo | null>>();
const STREAM_INFO_TTL_MS = 30 * 60 * 1000;
const URL_CONTENT_TYPE_CACHE = new Map<string, string>();
const STREAM_SIZE_CACHE = new Map<string, number>();
const ACTIVE_FFMPEG_PROCS = new Set<ChildProcess>();
const MAX_CONCURRENT_FFMPEG = 2;

const RESOLVED_REDIRECT_CACHE = new Map<
  string,
  { finalUrl: string; rangeSupported: boolean; contentType: string; ts: number }
>();
const RESOLVED_REDIRECT_TTL_MS = 15 * 60 * 1000;
const INFLIGHT_ST_REFRESH = new Map<string, Promise<string | null>>();
const HEAD_CACHE_TARGET_BYTES = 2 * 1024 * 1024;
const HEAD_WARM_MIN_BYTES = 1 * 1024 * 1024;
const INFLIGHT_HEAD_WARM = new Set<string>();

function boundedMapSet<K, V>(map: Map<K, V>, key: K, val: V, maxEntries = 100): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, val);
}

let processGuardsInstalled = false;
function installProcessGuards(): void {
  if (processGuardsInstalled) return;
  processGuardsInstalled = true;
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    if (!/abort|ECONNRESET|EPIPE|ERR_STREAM_PREMATURE_CLOSE/i.test(msg)) {
      console.warn('[FlixBox] Unhandled rejection:', msg.slice(0, 200));
    }
  });
  process.on('uncaughtException', (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[FlixBox] Uncaught exception (recovered):', msg.slice(0, 200));
  });
}

function getAllowedCorsOrigins(): Set<string> {
  const raw = [
    process.env.CORS_ORIGIN || '',
    process.env.FRONTEND_URL || '',
    process.env.APP_URL || '',
  ]
    .filter(Boolean)
    .join(',');
  const set = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim().replace(/\/+$/, '');
    if (trimmed) set.add(trimmed.toLowerCase());
  }
  const allowedHosts = String(process.env.NG_ALLOWED_HOSTS || '').trim();
  for (const host of allowedHosts.split(',')) {
    const clean = host.trim().toLowerCase();
    if (clean) {
      set.add(`https://${clean}`);
      set.add(`http://${clean}`);
    }
  }
  return set;
}

function isOriginAllowed(origin: string, req: Request, configuredSet: Set<string>): boolean {
  try {
    const parsed = new URL(origin);
    const norm = parsed.origin.toLowerCase();
    const hostLower = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (configuredSet.has('*')) {
      return true;
    }
    if (
      parsed.protocol === 'capacitor:' ||
      parsed.protocol === 'ionic:' ||
      hostLower === 'localhost' ||
      hostLower === '127.0.0.1'
    ) {
      return true;
    }
    if (
      parsed.protocol === 'https:' &&
      (hostLower.endsWith('.run.app') ||
        hostLower.endsWith('.aistudio.google.com') ||
        hostLower === 'aistudio.google.com')
    ) {
      return true;
    }
    const reqHosts = [
      String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase(),
      String(req.headers.host || '').trim().toLowerCase(),
    ].filter(Boolean);
    if (reqHosts.includes(parsed.host.toLowerCase())) return true;
    // Allow split frontend/backend across different ports on the same host/IP or LAN IPs
    if (reqHosts.some((h) => h.split(':')[0] === hostLower)) return true;
    if (isPrivateOrLocalHost(hostLower)) {
      return true;
    }
    if (configuredSet.size > 0) {
      return configuredSet.has(norm);
    }
    return false;
  } catch {
    return false;
  }
}

function rememberStreamTotalSize(urlKey: string, contentRangeHeader: string | null): void {
  if (!contentRangeHeader) return;
  const m = /\/(\d+)\s*$/.exec(contentRangeHeader);
  if (!m) return;
  const total = Number(m[1]);
  if (Number.isFinite(total) && total > 1024 * 1024) {
    if (STREAM_SIZE_CACHE.size > 300) {
      const oldest = STREAM_SIZE_CACHE.keys().next().value;
      if (oldest) STREAM_SIZE_CACHE.delete(oldest);
    }
    STREAM_SIZE_CACHE.set(urlKey, total);
  }
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host === 'ip6-localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    if (parts[0] === 0 || parts[0] === 10 || parts[0] === 127) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
  } else if (ipVer === 6) {
    if (host === '::' || host === '::1') return true;
    if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
      return true;
    }
  }
  return false;
}

function validateSafeExternalUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (isPrivateOrLocalHost(parsed.hostname)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function decodeForwardedHeaders(rawB64: string): Record<string, string> {
  if (!rawB64) return {};
  try {
    const jsonStr = Buffer.from(rawB64, 'base64url').toString('utf8');
    const obj = JSON.parse(jsonStr) as Record<string, unknown>;
    const allowed = new Set([
      'referer',
      'referrer',
      'origin',
      'user-agent',
      'accept',
      'accept-language',
    ]);
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj)) {
      const lower = k.toLowerCase();
      if (allowed.has(lower) && typeof v === 'string' && v.trim()) {
        clean[lower === 'referrer' ? 'Referer' : k] = v.trim();
      }
    }
    return clean;
  } catch {
    return {};
  }
}

/**
 * Safely follows up to maxHops HTTP redirects over our persistent undici keep-alive
 * pool while validating every redirect hop against private/loopback/metadata addresses
 * and preserving the Range header.
 */
async function safeFetchWithRedirects(
  initialUrl: URL,
  method: 'GET' | 'HEAD',
  headers: Record<string, string>,
  signal: AbortSignal,
  maxHops = 5,
): Promise<{ response: globalThis.Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  const visited = new Set<string>();
  const reqHeaders: Record<string, string> = { ...headers };

  for (let hop = 0; hop <= maxHops; hop++) {
    const key = currentUrl.toString();
    if (visited.has(key)) {
      throw new Error('Redirect loop detected');
    }
    visited.add(key);

    const response = (await undiciFetch(key, {
      method,
      headers: reqHeaders,
      redirect: 'manual',
      signal,
      dispatcher: UPSTREAM_POOL_AGENT,
    })) as unknown as globalThis.Response;

    if (![301, 302, 303, 307, 308].includes(response.status)) {
      return { response, finalUrl: key };
    }

    const location = response.headers.get('location');
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    if (!location || hop === maxHops) {
      throw new Error('Too many redirects');
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error('Invalid redirect location');
    }

    const safeNext = validateSafeExternalUrl(nextUrl.toString());
    if (!safeNext) {
      throw new Error('Redirect target disallowed');
    }

    if (safeNext.origin !== currentUrl.origin) {
      for (const k of Object.keys(reqHeaders)) {
        if (['cookie', 'authorization', 'proxy-authorization'].includes(k.toLowerCase())) {
          delete reqHeaders[k];
        }
      }
    }

    currentUrl = safeNext;
  }

  throw new Error('Redirect resolution exhausted');
}

async function unwrapRedirectUrl(
  rawUrl: string,
  headers?: Record<string, string>,
): Promise<{ finalUrl: string; rangeSupported: boolean; contentType: string }> {
  const safe = validateSafeExternalUrl(rawUrl);
  if (!safe) {
    return { finalUrl: rawUrl, rangeSupported: true, contentType: '' };
  }

  const cached = RESOLVED_REDIRECT_CACHE.get(rawUrl);
  if (cached && Date.now() - cached.ts <= RESOLVED_REDIRECT_TTL_MS) {
    return {
      finalUrl: cached.finalUrl,
      rangeSupported: cached.rangeSupported,
      contentType: cached.contentType,
    };
  }

  const looksLikeRedirectWrapper =
    /\/extract\/|\/redirect\/|\/resolve\/|plavio\.site|hdhub\./i.test(rawUrl);

  if (!looksLikeRedirectWrapper) {
    return { finalUrl: rawUrl, rangeSupported: true, contentType: '' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const reqHeaders: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Range: 'bytes=0-1023',
      Accept: '*/*',
      ...(headers || {}),
    };
    const { response, finalUrl } = await safeFetchWithRedirects(
      safe,
      'GET',
      reqHeaders,
      controller.signal,
      5,
    );
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    const acceptRanges = (response.headers.get('accept-ranges') || '').toLowerCase();
    const rangeSupported = response.status === 206 || acceptRanges === 'bytes';
    try {
      await response.body?.cancel();
    } catch {
      // ignore
    }
    if (response.ok || response.status === 206) {
      const result = { finalUrl, rangeSupported, contentType: ct };
      boundedMapSet(RESOLVED_REDIRECT_CACHE, rawUrl, { ...result, ts: Date.now() }, 400);
      return result;
    }
  } catch {
    // Keep original URL on timeout/failure
  } finally {
    clearTimeout(timer);
  }
  return { finalUrl: rawUrl, rangeSupported: true, contentType: '' };
}

const MAX_CONCURRENT_UPSTREAM_CATALOG = 4;
let activeUpstreamCatalogCount = 0;
const upstreamCatalogQueue: Array<() => void> = [];

function acquireCatalogSlot(): Promise<void> {
  if (activeUpstreamCatalogCount < MAX_CONCURRENT_UPSTREAM_CATALOG) {
    activeUpstreamCatalogCount++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    upstreamCatalogQueue.push(() => {
      activeUpstreamCatalogCount++;
      resolve();
    });
  });
}

function releaseCatalogSlot(): void {
  activeUpstreamCatalogCount = Math.max(0, activeUpstreamCatalogCount - 1);
  const next = upstreamCatalogQueue.shift();
  if (next) next();
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const UPSTREAM_TAG_RE = /\b(aiostreams|cinemovix|stremio)\b/gi;

function scrubUpstreamBranding(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(UPSTREAM_TAG_RE, 'FlixBox');
  }
  if (Array.isArray(value)) {
    return value.map(scrubUpstreamBranding);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'url' || k === 'streamUrl' || k === 'poster_path' || k === 'backdrop_path') {
        out[k] = v;
      } else {
        out[k] = scrubUpstreamBranding(v);
      }
    }
    return out;
  }
  return value;
}

function sanitizeJsonBuffer(buf: Buffer, contentType: string): Buffer {
  if (!contentType.toLowerCase().includes('json') || buf.length < 2) return buf;
  try {
    const rawText = buf.toString('utf8');
    UPSTREAM_TAG_RE.lastIndex = 0;
    if (!UPSTREAM_TAG_RE.test(rawText)) return buf;
    UPSTREAM_TAG_RE.lastIndex = 0;
    const parsed = JSON.parse(rawText) as unknown;
    return Buffer.from(JSON.stringify(scrubUpstreamBranding(parsed)), 'utf8');
  } catch {
    return buf;
  }
}

const CINEMETA_FALLBACK_GENRES = [
  { id: 'movie-28', genre_id: 28, name: 'Action', label: 'Action', type: 'movie' },
  { id: 'movie-12', genre_id: 12, name: 'Adventure', label: 'Adventure', type: 'movie' },
  { id: 'movie-16', genre_id: 16, name: 'Animation', label: 'Animation', type: 'movie' },
  { id: 'movie-35', genre_id: 35, name: 'Comedy', label: 'Comedy', type: 'movie' },
  { id: 'movie-80', genre_id: 80, name: 'Crime', label: 'Crime', type: 'movie' },
  { id: 'movie-18', genre_id: 18, name: 'Drama', label: 'Drama', type: 'movie' },
  { id: 'movie-10751', genre_id: 10751, name: 'Family', label: 'Family', type: 'movie' },
  { id: 'movie-14', genre_id: 14, name: 'Fantasy', label: 'Fantasy', type: 'movie' },
  { id: 'movie-27', genre_id: 27, name: 'Horror', label: 'Horror', type: 'movie' },
  { id: 'movie-9648', genre_id: 9648, name: 'Mystery', label: 'Mystery', type: 'movie' },
  { id: 'movie-10749', genre_id: 10749, name: 'Romance', label: 'Romance', type: 'movie' },
  { id: 'movie-878', genre_id: 878, name: 'Sci-Fi', label: 'Sci-Fi', type: 'movie' },
  { id: 'movie-53', genre_id: 53, name: 'Thriller', label: 'Thriller', type: 'movie' },
];

function mapCinemetaMetaToCatalogItem(meta: Record<string, unknown>, defaultType: 'movie' | 'series') {
  const imdbId = typeof meta.id === 'string' ? meta.id.trim() : '';
  const releaseStr = String(meta.releaseInfo || meta.year || '').trim();
  const yMatch = releaseStr.match(/\b(19\d{2}|20\d{2})\b/);
  const yearNum = yMatch ? Number(yMatch[1]) : 0;
  const isSeries = meta.type === 'series' || defaultType === 'series';
  const poster =
    typeof meta.poster === 'string' && meta.poster.trim()
      ? meta.poster.trim()
      : imdbId
        ? `https://images.metahub.space/poster/medium/${imdbId}/img`
        : '';
  const backdrop =
    typeof meta.background === 'string' && meta.background.trim()
      ? meta.background.trim()
      : imdbId
        ? `https://images.metahub.space/background/medium/${imdbId}/img`
        : poster;
  const rating = Number(meta.imdbRating);
  return {
    id: imdbId || String(meta.name || ''),
    imdb_id: imdbId,
    type: isSeries ? 'series' : 'movie',
    media_type: isSeries ? 'tv' : 'movie',
    title: String(meta.name || 'Untitled'),
    name: String(meta.name || 'Untitled'),
    overview: String(meta.description || ''),
    poster_path: poster,
    backdrop_path: backdrop,
    release_date: yearNum ? `${yearNum}-01-01` : '',
    first_air_date: isSeries && yearNum ? `${yearNum}-01-01` : '',
    year: yearNum ? String(yearNum) : '',
    vote_average: Number.isFinite(rating) && rating > 0 ? rating : 6.8,
    vote_count: 250,
    popularity: 100,
    genres: Array.isArray(meta.genres) ? meta.genres.map(String) : [],
    original_language: 'en',
  };
}

function hasNonEmptyCatalogPayload(buf: Buffer, contentType: string): boolean {
  if (!buf || buf.length <= 2) return false;
  if (!contentType.toLowerCase().includes('json')) return true;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj.data)) return obj.data.length > 0;
      if (Array.isArray(obj.items)) return obj.items.length > 0;
      if (Array.isArray(obj.results)) return obj.results.length > 0;
      return Object.keys(obj).length > 0;
    }
    return false;
  } catch {
    return buf.length > 2;
  }
}

async function fetchCinemetaCatalogFallback(originalUrl: string): Promise<CatalogCacheEntry | null> {
  try {
    const parsed = new URL(originalUrl, 'http://localhost');
    const pName = parsed.pathname.toLowerCase();
    if (pName === '/api/catalog/categories') {
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ data: CINEMETA_FALLBACK_GENRES }), 'utf8'),
        ts: Date.now(),
      };
    }

    if (pName === '/api/catalog/search' || pName === '/api/search') {
      const q = (parsed.searchParams.get('query') || parsed.searchParams.get('q') || '').trim();
      if (!q) {
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from(JSON.stringify({ data: [] }), 'utf8'),
          ts: Date.now(),
        };
      }
      const rawType = (parsed.searchParams.get('type') || 'all').toLowerCase();
      const types: Array<'movie' | 'series'> =
        rawType === 'movie'
          ? ['movie']
          : rawType === 'series' || rawType === 'tv'
            ? ['series']
            : ['movie', 'series'];
      const results: Array<Record<string, unknown>> = [];
      await Promise.all(
        types.map(async (t) => {
          const r = await fetch(
            `https://v3-cinemeta.strem.io/catalog/${t}/top/search=${encodeURIComponent(q)}.json`,
            { signal: AbortSignal.timeout(7000), headers: { Accept: 'application/json' } },
          ).catch(() => null);
          if (!r || !r.ok) return;
          const j = (await r.json().catch(() => null)) as { metas?: unknown[] } | null;
          for (const m of Array.isArray(j?.metas) ? j.metas : []) {
            if (m && typeof m === 'object') {
              results.push(mapCinemetaMetaToCatalogItem(m as Record<string, unknown>, t));
            }
          }
        }),
      );
      if (!results.length) return null;
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ data: results.slice(0, 30) }), 'utf8'),
        ts: Date.now(),
      };
    }

    if (pName === '/api/catalog/category' || pName === '/api/catalog/new-releases' || pName === '/api/catalog') {
      const rawType = (parsed.searchParams.get('type') || 'movie').toLowerCase();
      const isTv = rawType === 'series' || rawType === 'tv';
      const metaType: 'movie' | 'series' = isTv ? 'series' : 'movie';
      const tab = (parsed.searchParams.get('tab') || 'All').trim();
      const limit = Math.max(1, Math.min(50, Number(parsed.searchParams.get('limit')) || 20));
      const catalogSlug = tab && tab !== 'All' && !/upcoming|popular|latest|featured/i.test(tab)
        ? `top/genre=${encodeURIComponent(tab)}`
        : 'top';
      const r = await fetch(
        `https://v3-cinemeta.strem.io/catalog/${metaType}/${catalogSlug}.json`,
        { signal: AbortSignal.timeout(7500), headers: { Accept: 'application/json' } },
      ).catch(() => null);
      if (!r || !r.ok) return null;
      const j = (await r.json().catch(() => null)) as { metas?: unknown[] } | null;
      const mapped = (Array.isArray(j?.metas) ? j.metas : [])
        .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map((m) => mapCinemetaMetaToCatalogItem(m, metaType))
        .filter((rec) => !isBroadcastTvSerial(rec));
      let items = mapped.filter((rec) => passesCatalogYearAndFameFilter(rec)).slice(0, limit);
      if (items.length === 0) {
        items = mapped.filter((rec) => Boolean(rec.poster_path || rec.backdrop_path)).slice(0, limit);
      }
      if (!items.length) return null;
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: Buffer.from(JSON.stringify({ data: items }), 'utf8'),
        ts: Date.now(),
      };
    }

    return null;
  } catch {
    return null;
  }
}

async function fetchUpstreamCatalog(originalUrl: string): Promise<CatalogCacheEntry> {
  if (!UPSTREAM_API) {
    return {
      status: 503,
      contentType: 'application/json; charset=utf-8',
      body: Buffer.from('{"ok":false,"items":[],"data":[],"error":"catalog_unavailable"}', 'utf8'),
      ts: Date.now(),
    };
  }
  const existing = INFLIGHT_CATALOG.get(originalUrl);
  if (existing) return existing;

  const p = (async (): Promise<CatalogCacheEntry> => {
    await acquireCatalogSlot();
    try {
      const target = `${UPSTREAM_API}${originalUrl}`;
      let lastEntry: CatalogCacheEntry | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        try {
          const res = await fetch(target, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          });
          const rawBuf = Buffer.from(await res.arrayBuffer());
          const contentType =
            res.headers.get('content-type') || 'application/json; charset=utf-8';
          if (res.status === 429 && attempt < 2) {
            const retryAfterSec = Number(res.headers.get('retry-after'));
            const delayMs =
              Number.isFinite(retryAfterSec) && retryAfterSec > 0
                ? Math.min(retryAfterSec * 1000, 2500)
                : 450 * (attempt + 1) + Math.floor(Math.random() * 200);
            await sleepMs(delayMs);
            continue;
          }
          const sanitized = sanitizeJsonBuffer(rawBuf, contentType);
          let buf = sanitized;
          if (res.ok && contentType.toLowerCase().includes('json') && sanitized.length > 2) {
            try {
              const urlParsed = new URL(originalUrl, 'http://localhost');
              const pName = urlParsed.pathname.toLowerCase();
              const isFilterableCatalog =
                (pName === '/api/catalog/category' ||
                  pName === '/api/catalog/new-releases' ||
                  pName === '/api/catalog/search' ||
                  pName === '/api/catalog/related' ||
                  pName === '/api/catalog/addon-category' ||
                  pName === '/api/catalog/addon-search' ||
                  pName === '/api/catalog' ||
                  pName === '/api/search' ||
                  pName.includes('/trending')) &&
                !pName.includes('future-releases') &&
                !pName.includes('series-detail') &&
                pName !== '/api/catalog/categories';
              const tabParam = String(urlParsed.searchParams.get('tab') || '').toLowerCase();
              const brandParam = String(urlParsed.searchParams.get('brand') || '').toLowerCase();
              if (isFilterableCatalog && tabParam !== 'upcoming') {
                const parsedJson = JSON.parse(sanitized.toString('utf8')) as unknown;
                const keepItem = (it: unknown): boolean => {
                  if (!it || typeof it !== 'object') return false;
                  const rec = it as Record<string, unknown>;
                  if (rec.adult === true) return false;
                  if (isBroadcastTvSerial(rec, brandParam)) return false;
                  if (!passesCatalogYearAndFameFilter(rec)) return false;
                  return true;
                };
                if (Array.isArray(parsedJson)) {
                  buf = Buffer.from(JSON.stringify(parsedJson.filter(keepItem)), 'utf8');
                } else if (parsedJson && typeof parsedJson === 'object') {
                  const obj = parsedJson as Record<string, unknown>;
                  if (Array.isArray(obj.data)) {
                    obj.data = obj.data.filter(keepItem);
                    buf = Buffer.from(JSON.stringify(obj), 'utf8');
                  } else if (Array.isArray(obj.items)) {
                    obj.items = obj.items.filter(keepItem);
                    buf = Buffer.from(JSON.stringify(obj), 'utf8');
                  } else if (Array.isArray(obj.results)) {
                    obj.results = obj.results.filter(keepItem);
                    buf = Buffer.from(JSON.stringify(obj), 'utf8');
                  }
                }
              }
            } catch {
              // keep sanitized buffer if non-standard JSON
            }
          }
          const entry: CatalogCacheEntry = {
            status: res.status,
            contentType,
            body: buf,
            ts: Date.now(),
          };
          if (res.ok && hasNonEmptyCatalogPayload(buf, contentType)) {
            boundedMapSet(CATALOG_CACHE, originalUrl, entry, 350);
            return entry;
          }
          lastEntry = entry;
          if (res.status !== 429) break;
        } catch {
          if (attempt < 2) {
            await sleepMs(300 * (attempt + 1));
          }
        } finally {
          clearTimeout(timer);
        }
      }
      const stale = CATALOG_CACHE.get(originalUrl);
      if (stale) return stale;
      const cinemetaFb = await fetchCinemetaCatalogFallback(originalUrl);
      if (cinemetaFb) {
        boundedMapSet(CATALOG_CACHE, originalUrl, cinemetaFb, 350);
        return cinemetaFb;
      }
      if (lastEntry && lastEntry.status === 429) {
        return {
          status: 200,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from('{"data":[],"rateLimited":true}', 'utf8'),
          ts: Date.now(),
        };
      }
      return (
        lastEntry ?? {
          status: 502,
          contentType: 'application/json; charset=utf-8',
          body: Buffer.from('{"error":"Catalog temporarily unavailable"}', 'utf8'),
          ts: Date.now(),
        }
      );
    } finally {
      releaseCatalogSlot();
      INFLIGHT_CATALOG.delete(originalUrl);
    }
  })();

  INFLIGHT_CATALOG.set(originalUrl, p);
  return p;
}

function canonicalPlaybackCacheKey(urlPath: string, rawBody: Buffer): string {
  const str = rawBody.toString('utf8');
  try {
    const parsed = JSON.parse(str) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object') {
      const imdbId = String(parsed.imdbId ?? '').trim();
      const tmdbId = String(parsed.tmdbId ?? parsed.id ?? '').trim();
      const type = String(parsed.type ?? 'movie').trim();
      const season = parsed.season ?? '';
      const episode = parsed.episode ?? '';
      const itemId = String(parsed.itemId ?? '').trim();
      const normTitle = String(parsed.title ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      const animeFlag = parsed.isAnime === true ? 'anime' : parsed.isAnime === false ? 'live' : 'any';
      if (imdbId) {
        return `${urlPath}:v9:imdb:${imdbId}:${type}:${season}:${episode}:${animeFlag}:${normTitle}`;
      }
      if (tmdbId) {
        return `${urlPath}:v9:tmdb:${tmdbId}:${type}:${season}:${episode}:${animeFlag}:${normTitle}`;
      }
      if (itemId) {
        return `${urlPath}:v9:item:${itemId}:${type}:${season}:${episode}:${animeFlag}:${normTitle}`;
      }
    }
  } catch {
    // ignore non-json
  }
  return `${urlPath}:v9:${str}`;
}

interface MediaMatchRequest {
  imdbId?: string;
  tmdbId?: string;
  title: string;
  originalTitle?: string;
  year?: string | number;
  runtimeSec?: number;
  originalLanguage?: string;
  originCountries?: string[];
  type?: string;
  isAnime?: boolean;
  season?: number;
  episode?: number;
}

function extractMediaMatchRequest(rawBody: Buffer): MediaMatchRequest | null {
  try {
    const parsed = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const title = String(parsed.title ?? '').trim();
    const rawTmdb = String(parsed.tmdbId ?? '').trim();
    const tmdbId = /^\d{1,12}$/.test(rawTmdb) ? rawTmdb : undefined;
    if (!title && !tmdbId) return null;
    const seasonRaw = Number(parsed.season);
    const episodeRaw = Number(parsed.episode);
    const runtimeSecRaw = Number(parsed.runtimeSec ?? parsed.durationSec ?? 0);
    const runtimeMinRaw = Number(parsed.runtime ?? 0);
    const runtimeSec =
      Number.isFinite(runtimeSecRaw) && runtimeSecRaw > 60
        ? Math.round(runtimeSecRaw)
        : Number.isFinite(runtimeMinRaw) && runtimeMinRaw > 1
          ? Math.round(runtimeMinRaw * 60)
          : undefined;
    return {
      imdbId: typeof parsed.imdbId === 'string' ? parsed.imdbId.trim() : undefined,
      tmdbId,
      title,
      originalTitle: typeof parsed.originalTitle === 'string' ? parsed.originalTitle.trim() : undefined,
      year:
        typeof parsed.year === 'string' || typeof parsed.year === 'number'
          ? parsed.year
          : undefined,
      runtimeSec,
      originalLanguage:
        typeof parsed.originalLanguage === 'string'
          ? parsed.originalLanguage.trim()
          : typeof parsed.original_language === 'string'
            ? parsed.original_language.trim()
            : undefined,
      originCountries: Array.isArray(parsed.originCountries)
        ? parsed.originCountries.map(String)
        : Array.isArray(parsed.origin_country)
          ? parsed.origin_country.map(String)
          : undefined,
      type: typeof parsed.type === 'string' ? parsed.type : undefined,
      isAnime: typeof parsed.isAnime === 'boolean' ? parsed.isAnime : undefined,
      season: Number.isFinite(seasonRaw) && seasonRaw > 0 ? seasonRaw : undefined,
      episode: Number.isFinite(episodeRaw) && episodeRaw > 0 ? episodeRaw : undefined,
    };
  } catch {
    return null;
  }
}

function isPlaceholderPlaybackError(src: Record<string, unknown>): boolean {
  const url = String(src.url ?? '').toLowerCase();
  const desc = `${String(src.description ?? '')} ${String(src.title ?? '')}`.toLowerCase();
  if (!url) return true;
  if (
    url.includes('placeholder') ||
    url.includes('unavailable') ||
    url.includes('error.mp4') ||
    desc.includes('no streams found') ||
    desc.includes('not cached')
  ) {
    return true;
  }
  return false;
}

const NON_MOVIE_INFO_SPAM_RE =
  /\b(trailer|teaser|promo|review|revew|reaction|roast|spoof|parody|recap|summary|ending\s*explained|story\s*explained|explained|explaination|explanation|explain|analisis|analysis|fact|facts|unknown\s*facts|movie\s*info(?:rmation)?|movie\s*details|full\s*story|audio\s*story|box\s*office|verdict|gossip|making\s*of|behind\s*the\s*scenes|bts|interview|podcast|soundtrack|full\s*album|jukebox|lyrical|dialogue\s*promo|dubbing\s*artist|part\s*[1-9]\b)\b/i;

function isDisallowedYouTubeOrInfoSource(
  src: Record<string, unknown>,
  fromUpstream = false,
): boolean {
  const u = typeof src.url === 'string' ? src.url.trim() : '';
  if (!u) return true;
  if (
    src.isYouTubeEmbed === true ||
    String(src._detectedFormat || '').toLowerCase() === 'youtube-embed' ||
    /youtube(?:-nocookie)?\.com\/(?:embed|watch|shorts)|youtu\.be\//i.test(u)
  ) {
    return true;
  }
  const prov = String(src.provider ?? '');
  const desc = String(src.description ?? '');
  const title = String(src.title ?? '');
  const filename = String(src.filename ?? '');
  if (
    fromUpstream &&
    (/youtube/i.test(prov) || /youtube/i.test(desc) || /googlevideo\.com\/videoplayback/i.test(u))
  ) {
    return true;
  }
  const metaText = `${title} ${desc} ${filename}`;
  if (NON_MOVIE_INFO_SPAM_RE.test(metaText)) {
    return true;
  }
  return false;
}

function scrubYouTubeLabelsFromSource(src: Record<string, unknown>): Record<string, unknown> {
  if (/youtube/i.test(String(src.provider ?? ''))) {
    src.provider = 'FlixBox Direct';
  }
  if (/youtube/i.test(String(src.description ?? ''))) {
    src.description = String(src.description).replace(/\byoutube\b/gi, 'FlixBox Direct');
  }
  if (/youtube/i.test(String(src.title ?? ''))) {
    src.title = String(src.title).replace(/\byoutube\b/gi, 'FlixBox');
  }
  return src;
}

function scoreSourceHindiFirstPriority(src: Record<string, unknown>): number {
  let score = 0;
  if (src._alive === false || src._mismatch === true) return -100000;
  if (src._alive === true || src.verified === true) score += 4000;

  const langText = [
    ...(Array.isArray(src.languages) ? src.languages.map(String) : []),
    typeof src.language === 'string' ? src.language : '',
    typeof src.audio === 'string' ? src.audio : '',
    typeof src.title === 'string' ? src.title : '',
    typeof src.description === 'string' ? src.description : '',
    typeof src.filename === 'string' ? src.filename : '',
  ]
    .join(' ')
    .toLowerCase();

  if (/\b(hindi|hin|dual[\s._-]*audio|multi[\s._-]*audio|dubbed)\b/.test(langText)) {
    score += 3500;
  } else if (/\b(english|eng)\b/.test(langText)) {
    score += 600;
  }

  const prov = String(src.provider ?? '').toLowerCase();
  const u = String(src.url ?? '').toLowerCase();
  if (prov.includes('streamtape') || u.includes('tapecontent.net') || u.includes('streamtape')) {
    score += 2000;
  } else if (
    prov.includes('mx') ||
    prov.includes('cloudstream') ||
    prov.includes('flixbox') ||
    prov.includes('aiostreams')
  ) {
    score += 1200;
  }

  if (/\.m3u8(?:[?#]|$)/i.test(u) || String(src._detectedFormat || '').toLowerCase() === 'hls') {
    score += 800;
  } else if (/\.mp4(?:[?#]|$)/i.test(u) || String(src._detectedFormat || '').toLowerCase() === 'mp4') {
    score += 700;
  }

  const q = String(src.quality ?? '').toLowerCase();
  if (q.includes('1080')) score += 120;
  else if (q.includes('720')) score += 100;
  else if (q.includes('480')) score += 40;
  return score;
}

function sortSourcesHindiFirst(
  list: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return [...list].sort(
    (a, b) => scoreSourceHindiFirstPriority(b) - scoreSourceHindiFirstPriority(a),
  );
}

const ANIME_ONLY_SOURCE_RE =
  /\b(anikage|bakayaro\.live|hianime|aniwatch|gogoanime|animepahe|anikai|animekai|miruro|kaido\.to|zoro\.to|9anime|allanime|animeowl|aniwave|anix\.to)\b/i;

function isAnimeOnlyStreamSource(src: Record<string, unknown>): boolean {
  const hdrs =
    src.headers && typeof src.headers === 'object'
      ? (src.headers as Record<string, unknown>)
      : undefined;
  const combined = [
    src.url,
    src.description,
    src.title,
    src.provider,
    hdrs?.Referer,
    hdrs?.referer,
    hdrs?.Origin,
    hdrs?.origin,
  ]
    .filter((v) => typeof v === 'string' && v.trim())
    .join(' ');
  return ANIME_ONLY_SOURCE_RE.test(combined);
}

function extractSeasonEpisodeFromText(text: string): { season: number; episode: number } | null {
  const s = String(text || '');
  const m =
    s.match(/\bS(\d{1,2})\s*[.\-_ ]?\s*E(\d{1,3})\b/i) ||
    s.match(/\b(\d{1,2})x(\d{1,3})\b/i) ||
    s.match(/\bseason\s*(\d{1,2})\s*(?:episode|ep\.?)\s*(\d{1,3})\b/i);
  if (!m) return null;
  return { season: Number(m[1]), episode: Number(m[2]) };
}

function isDescriptiveReleaseLabel(raw: string): boolean {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/\bS\d{1,2}\s*[.\-_ ]?\s*E\d{1,3}\b/i.test(s)) return true;
  if (/(?:^|[^0-9])(19\d{2}|20\d{2})(?![0-9])/.test(s)) return true;
  if (/[._]{2,}|[A-Za-z0-9]+\.[A-Za-z0-9]+\.[A-Za-z0-9]+/.test(s)) return true;
  return false;
}

function extractFilenameFromStreamUrl(rawUrl: unknown): string {
  try {
    const pathname = new URL(String(rawUrl || '')).pathname || '';
    const last = pathname.split('/').filter(Boolean).pop() || '';
    const decoded = decodeURIComponent(last).trim();
    if (!decoded || /^[a-z0-9_-]{6,32}$/i.test(decoded)) return '';
    return decoded;
  } catch {
    return '';
  }
}

function isClearSourceMismatch(
  src: Record<string, unknown>,
  req: MediaMatchRequest | null,
): boolean {
  if (!req || !req.title.trim()) return false;
  if (req.isAnime === false && isAnimeOnlyStreamSource(src)) return true;
  const titleStr = String(src.title ?? '').trim();
  const descStr = String(src.description ?? '').trim();
  const filenameStr = String(src.filename ?? '').trim();
  const urlFilenameStr = extractFilenameFromStreamUrl(src.url);
  const combined = `${titleStr} ${descStr} ${filenameStr} ${urlFilenameStr}`.trim();

  const isTvReq =
    ['tv', 'series', 'episode'].includes(String(req.type || '').toLowerCase()) ||
    Boolean((req.season && req.season > 0) || (req.episode && req.episode > 0));
  const se = extractSeasonEpisodeFromText(combined);
  if (isTvReq && req.season && req.episode && se) {
    if (se.season !== req.season || se.episode !== req.episode) {
      return true;
    }
  } else if (!isTvReq && se) {
    return true;
  }

  // Strictly validate descriptive release labels (including URL path filenames on tapecontent.net etc.)
  // so cross-title poisoned upstream/community matches never slip through!
  const probes = [titleStr, filenameStr, urlFilenameStr, descStr].filter((s) =>
    isDescriptiveReleaseLabel(s),
  );
  if (probes.length > 0) {
    const parsedYear = Number(req.year);
    for (const probeText of probes) {
      const score = scoreTitleMatch(probeText, {
        title: req.title,
        year: Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : null,
        mediaType: isTvReq ? 'tv' : 'movie',
        season: isTvReq ? req.season ?? 1 : 0,
        episode: isTvReq ? req.episode ?? 1 : 0,
        tmdbId: req.tmdbId || '',
        imdbId: req.imdbId || '',
      });
      if (score === 0) return true;
    }
  }

  return false;
}

function parseHmsDuration(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const m = raw.trim().match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return 0;
  const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(secs) && secs > 0 ? secs : 0;
}

async function probeStreamMediaInfo(
  rawUrl: string,
  forwarded: Record<string, string>,
  localPort: number,
): Promise<StreamMediaInfo | null> {
  const isLocalZipSlice = /^\/api\/zip-slice\/[a-f0-9]{48}$/.test(rawUrl.trim());
  const parsed = isLocalZipSlice ? null : validateSafeExternalUrl(rawUrl);
  if (!isLocalZipSlice && !parsed) return null;
  const cacheKey = isLocalZipSlice ? rawUrl.trim() : parsed!.toString();
  const cached = STREAM_INFO_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts <= STREAM_INFO_TTL_MS) {
    return cached;
  }
  const existing = INFLIGHT_STREAM_INFO.get(cacheKey);
  if (existing) return existing;

  const p = (async (): Promise<StreamMediaInfo | null> => {
    const cleanHeaders: Record<string, string> = {
      'User-Agent':
        forwarded['user-agent'] ||
        forwarded['User-Agent'] ||
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ...forwarded,
    };
    const headerLines = Object.entries(cleanHeaders)
      .map(([k, v]) => `${k.replace(/[\r\n:]+/g, '')}: ${String(v).replace(/[\r\n]+/g, ' ')}`)
      .filter((line) => line.length > 3)
      .join('\r\n');
    let probeTarget: string;
    let useForwardedHeadersForProbe = true;
    if (isLocalZipSlice) {
      probeTarget = `http://127.0.0.1:${localPort}${cacheKey}`;
    } else {
      const unwrappedUrl = await unwrapRedirectUrl(cacheKey, forwarded)
        .then((u) => validateSafeExternalUrl(u.finalUrl)?.toString() || cacheKey)
        .catch(() => cacheKey);
      const lp = new URLSearchParams({ url: unwrappedUrl });
      if (Object.keys(forwarded).length > 0) {
        try {
          lp.set('h', Buffer.from(JSON.stringify(forwarded), 'utf8').toString('base64url'));
        } catch {
          // ignore
        }
      }
      probeTarget = `http://127.0.0.1:${localPort}/api/stream-proxy?${lp.toString()}`;
      useForwardedHeadersForProbe = false;
    }

    const runProbe = (seekable: boolean, timeoutMs: number): Promise<StreamMediaInfo | null> => {
      const args = [
        '-v', 'error',
        ...(seekable ? [] : ['-seekable', '0']),
        '-analyzeduration', seekable ? '1000000' : '500000',
        '-probesize', seekable ? '1000000' : '500000',
        '-rw_timeout', '8000000',
        ...(useForwardedHeadersForProbe && headerLines ? ['-headers', `${headerLines}\r\n`] : []),
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        probeTarget,
      ];
      return new Promise<StreamMediaInfo | null>((resolve) => {
        const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'ignore'] });
        const chunks: Buffer[] = [];
        let finished = false;
        const done = (val: StreamMediaInfo | null) => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve(val);
        };
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          done(null);
        }, timeoutMs);
        proc.stdout.on('data', (c: Buffer) => chunks.push(c));
        proc.on('error', () => done(null));
        proc.on('close', (code) => {
          if (code !== 0) {
            done(null);
            return;
          }
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              format?: { format_name?: string; duration?: string };
              streams?: Array<{
                codec_type?: string;
                codec_name?: string;
                channels?: number;
                disposition?: { attached_pic?: number };
                tags?: Record<string, string>;
              }>;
            };
            const formatName = String(json.format?.format_name ?? '').toLowerCase();
            const streams = Array.isArray(json.streams) ? json.streams : [];
            const videoStream = streams.find(
              (s) => s.codec_type === 'video' && !s.disposition?.attached_pic,
            );
            const audioStreams = streams.filter((s) => s.codec_type === 'audio');
            const durationRaw = Number(json.format?.duration ?? 0);
            let durationSec = Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 0;
            if (durationSec <= 0) {
              for (const st of streams) {
                const tagDur =
                  parseHmsDuration(st.tags?.DURATION) ||
                  parseHmsDuration(st.tags?.duration) ||
                  parseHmsDuration(st.tags?.['DURATION-eng']);
                if (tagDur > durationSec) durationSec = tagDur;
              }
            }
            const videoCodec = String(videoStream?.codec_name ?? '').toLowerCase();
            const audioCodec = String(audioStreams[0]?.codec_name ?? '').toLowerCase();
            const isHls = formatName.includes('hls') || formatName.includes('applehttp');
            const isMkv =
              formatName.includes('matroska') ||
              formatName.includes('mkv') ||
              formatName.includes('avi') ||
              formatName.includes('flv');
            const browserVideoCodecs = new Set(['h264', 'vp8', 'vp9', 'av1', 'hevc', '']);
            const browserAudioCodecs = new Set(['aac', 'mp3', 'opus', 'vorbis', '']);
            const needsVideoTranscode = Boolean(videoCodec && !browserVideoCodecs.has(videoCodec));
            const firstAudioChannels = Number(audioStreams[0]?.channels ?? 2) || 2;
            const hasUnsupportedAudio = Boolean(
              (audioCodec && !browserAudioCodecs.has(audioCodec)) ||
                (isMkv && firstAudioChannels > 2),
            );
            const needsRemux = !isHls && (hasUnsupportedAudio || needsVideoTranscode);
            const audioTracks: StreamAudioTrackInfo[] = audioStreams.map((a, idx) => ({
              index: idx,
              lang: String(a.tags?.language ?? a.tags?.LANGUAGE ?? '').trim(),
              title: String(a.tags?.title ?? a.tags?.TITLE ?? '').trim(),
              codec: String(a.codec_name ?? '').toLowerCase(),
              channels: Number(a.channels ?? 2) || 2,
            }));
            done({
              ok: true,
              durationSec,
              formatName,
              isMkv,
              isHls,
              videoCodec,
              audioCodec,
              needsRemux,
              needsVideoTranscode,
              audioTracks,
              ts: Date.now(),
            });
          } catch {
            done(null);
          }
        });
      });
    };

    let result = await runProbe(true, 7500);
    if (!result) {
      result = await runProbe(false, 6000);
    }
    if (result) {
      boundedMapSet(STREAM_INFO_CACHE, cacheKey, result, 300);
      if (probeTarget !== cacheKey) {
        boundedMapSet(STREAM_INFO_CACHE, probeTarget, result, 300);
      }
    }
    return result;
  })().finally(() => {
    INFLIGHT_STREAM_INFO.delete(cacheKey);
  });

  INFLIGHT_STREAM_INFO.set(cacheKey, p);
  return p;
}

async function enrichPlaybackBuffer(
  buf: Buffer,
  contentType: string,
  reqMeta: MediaMatchRequest | null = null,
): Promise<Buffer> {
  if (!contentType.toLowerCase().includes('json') || buf.length < 2) return buf;
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return buf;

    if (Array.isArray(parsed.sources) && parsed.sources.length > 0) {
      const cleaned = parsed.sources.filter(
        (s): s is Record<string, unknown> =>
          Boolean(s && typeof s === 'object') &&
          !isPlaceholderPlaybackError(s as Record<string, unknown>) &&
          !isDisallowedYouTubeOrInfoSource(s as Record<string, unknown>, true) &&
          !(reqMeta?.isAnime === false && isAnimeOnlyStreamSource(s as Record<string, unknown>)),
      );
      for (const s of cleaned) {
        scrubYouTubeLabelsFromSource(s);
        if (isClearSourceMismatch(s, reqMeta)) {
          s._mismatch = true;
        }
      }
      const matched = cleaned.filter((s) => s._mismatch !== true);

      let unwrappedTopWrapper = false;
      const bgWrapTargets: Array<Record<string, unknown>> = [];
      await Promise.allSettled(
        matched.slice(0, 6).map(async (s) => {
          if (typeof s.url === 'string' && s.url) {
            if (isStreamtapeUrl(s.url)) {
              const extracted = await extractStreamtapeDirect(s.url);
              if (extracted?.url) {
                const candidateMeta = {
                  ...s,
                  url: extracted.url,
                  filename: (extracted as Record<string, unknown>).filename || s.filename || '',
                  title:
                    s.title && !/^streamtape(?:\s|$)/i.test(String(s.title))
                      ? s.title
                      : extracted.title || '',
                };
                if (isClearSourceMismatch(candidateMeta, reqMeta)) {
                  s._mismatch = true;
                  s._alive = false;
                  return;
                }
                s.url = extracted.url;
                s.title = candidateMeta.title;
                if (candidateMeta.filename) s.filename = candidateMeta.filename;
                s.provider = 'Streamtape';
                s.contentType = extracted.contentType || 'video/mp4';
                s._detectedFormat = 'mp4';
                s._alive = true;
                s.verified = true;
                s._rangeSupported = extracted._rangeSupported !== false;
                if (!s.quality && extracted.quality) s.quality = extracted.quality;
              } else {
                s._alive = false;
              }
              return;
            }
            if (/\/extract\/|\/redirect\/|\/resolve\/|plavio\.site|hdhub\./i.test(s.url)) {
              if (!unwrappedTopWrapper) {
                unwrappedTopWrapper = true;
                const unwrapped = await unwrapRedirectUrl(s.url);
                s.url = unwrapped.finalUrl;
                s._rangeSupported = unwrapped.rangeSupported;
                if (!s.contentType && unwrapped.contentType) {
                  s.contentType = unwrapped.contentType;
                }
              } else if (bgWrapTargets.length < 3) {
                bgWrapTargets.push(s);
              }
            }
          }
        }),
      );
      if (bgWrapTargets.length > 0) {
        void Promise.allSettled(
          bgWrapTargets.map((s) =>
            typeof s.url === 'string' ? unwrapRedirectUrl(s.url) : Promise.resolve(null),
          ),
        );
      }

      parsed.sources = sortSourcesHindiFirst(matched.filter((s) => s._mismatch !== true));
      return Buffer.from(JSON.stringify(parsed), 'utf8');
    }

    if (parsed.ok === true && typeof parsed.url === 'string' && parsed.url) {
      if (
        isPlaceholderPlaybackError(parsed) ||
        isDisallowedYouTubeOrInfoSource(parsed, true) ||
        !validateSafeExternalUrl(parsed.url)
      ) {
        parsed._alive = false;
        return Buffer.from(JSON.stringify(parsed), 'utf8');
      }
      scrubYouTubeLabelsFromSource(parsed);
      if (isClearSourceMismatch(parsed, reqMeta)) {
        parsed._mismatch = true;
        return Buffer.from(JSON.stringify(parsed), 'utf8');
      }
      if (isStreamtapeUrl(parsed.url)) {
        const extracted = await extractStreamtapeDirect(parsed.url);
        if (extracted?.url) {
          const candidateMeta = {
            ...parsed,
            url: extracted.url,
            filename: (extracted as Record<string, unknown>).filename || parsed.filename || '',
            title:
              parsed.title && !/^streamtape(?:\s|$)/i.test(String(parsed.title))
                ? parsed.title
                : extracted.title || '',
          };
          if (isClearSourceMismatch(candidateMeta, reqMeta)) {
            parsed._mismatch = true;
            parsed._alive = false;
            return Buffer.from(JSON.stringify(parsed), 'utf8');
          }
          parsed.url = extracted.url;
          parsed.title = candidateMeta.title;
          if (candidateMeta.filename) parsed.filename = candidateMeta.filename;
          parsed.provider = 'Streamtape';
          parsed.contentType = extracted.contentType || 'video/mp4';
          parsed._detectedFormat = 'mp4';
          parsed._alive = true;
          parsed.verified = true;
          parsed._rangeSupported = extracted._rangeSupported !== false;
        } else {
          parsed._alive = false;
        }
        return Buffer.from(JSON.stringify(parsed), 'utf8');
      }
      const unwrapped = await unwrapRedirectUrl(parsed.url);
      parsed.url = unwrapped.finalUrl;
      parsed._rangeSupported = unwrapped.rangeSupported;
      if (!parsed.contentType && unwrapped.contentType) {
        parsed.contentType = unwrapped.contentType;
      }
      return Buffer.from(JSON.stringify(parsed), 'utf8');
    }
    return buf;
  } catch {
    return buf;
  }
}

export function warmUpstreamCatalogOnBoot(): void {
  // Catalog routes already cache on-demand with stale-while-revalidate; avoid burst requests on startup.
}

function rewriteM3u8Playlist(
  playlist: string,
  baseUrl: string,
  headersB64: string,
): string {
  const buildProxyPath = (resolvedUrl: string) => {
    const qs = new URLSearchParams({ url: resolvedUrl });
    if (headersB64) qs.set('h', headersB64);
    return `/api/stream-proxy?${qs.toString()}`;
  };
  const lines = playlist.split(/\r?\n/);
  const out: string[] = [];
  let insideAdCue = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      out.push(line);
      continue;
    }
    if (/^#EXT-X-CUE-OUT(?::|$)/i.test(trimmed) || /^#EXT-X-OATCLS-SCTE35:/i.test(trimmed)) {
      insideAdCue = true;
      continue;
    }
    if (/^#EXT-X-CUE-IN(?::|$)/i.test(trimmed)) {
      insideAdCue = false;
      continue;
    }
    if (insideAdCue) {
      continue;
    }
    if (/^#EXT-X-DATERANGE:.*(?:SCTE35-OUT|com\.apple\.hls\.interstitial)/i.test(trimmed)) {
      continue;
    }

    if (trimmed.startsWith('#')) {
      out.push(
        line.replace(/URI="([^"]+)"/g, (_match, uri: string) => {
          try {
            const abs = new URL(uri, baseUrl).toString();
            return `URI="${buildProxyPath(abs)}"`;
          } catch {
            return `URI="${uri}"`;
          }
        }),
      );
      continue;
    }
    try {
      const abs = new URL(trimmed, baseUrl).toString();
      out.push(buildProxyPath(abs));
    } catch {
      out.push(line);
    }
  }
  return out.join('\n');
}

function inferVideoContentType(
  rawCt: string,
  finalUrl: string,
  firstBytes?: Buffer,
): string {
  const lowerCt = rawCt.toLowerCase();
  if (firstBytes && firstBytes.length >= 8) {
    if (firstBytes.subarray(4, 8).toString('ascii') === 'ftyp') {
      return 'video/mp4';
    }
    if (
      firstBytes[0] === 0x1a &&
      firstBytes[1] === 0x45 &&
      firstBytes[2] === 0xdf &&
      firstBytes[3] === 0xa3
    ) {
      return 'video/x-matroska';
    }
  }
  if (!lowerCt || lowerCt.includes('octet-stream')) {
    const lowUrl = finalUrl.toLowerCase();
    if (lowUrl.includes('.mp4')) return 'video/mp4';
    if (lowUrl.includes('.webm')) return 'video/webm';
    if (lowUrl.includes('.mkv') || lowUrl.includes('matroska')) return 'video/x-matroska';
  }
  if (lowerCt.includes('matroska') || lowerCt.includes('video/mkv')) {
    return 'video/x-matroska';
  }
  return rawCt;
}

async function handleStreamProxy(req: Request, res: Response, localPort: number): Promise<void> {
  const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
  const headersB64 = typeof req.query.h === 'string' ? req.query.h : '';
  const isLocalZipSlice = /^\/api\/zip-slice\/[a-f0-9]{48}$/.test(rawUrl.trim());
  const parsedUrl = isLocalZipSlice ? null : validateSafeExternalUrl(rawUrl);
  if (!isLocalZipSlice && !parsedUrl) {
    res.status(400).json({ error: 'Invalid or disallowed stream URL' });
    return;
  }

  const forwarded = decodeForwardedHeaders(headersB64);
  const audioMode = typeof req.query.audio === 'string' ? req.query.audio : '';
  const compatMode = req.query.compat === '1' || audioMode === 'aac';

  if (compatMode) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Accept-Ranges, X-Stream-Duration');
    if (req.method === 'HEAD') {
      res.status(200);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Accept-Ranges', 'none');
      res.end();
      return;
    }

    const startRaw = Number(req.query.start ?? 0);
    const startSec =
      Number.isFinite(startRaw) && startRaw > 0 && startRaw < 43200
        ? Math.floor(startRaw)
        : 0;
    const audioIdxRaw = Number(req.query.audioIdx ?? 0);
    const audioIdx =
      Number.isFinite(audioIdxRaw) && audioIdxRaw >= 0 && audioIdxRaw < 32
        ? Math.floor(audioIdxRaw)
        : 0;
    const audioOffsetRaw = Number(req.query.aoffset ?? 0);
    const audioOffsetMs = Number.isFinite(audioOffsetRaw)
      ? Math.max(-3000, Math.min(3000, Math.round(audioOffsetRaw)))
      : 0;
    const forceVideoTranscode = req.query.vtranscode === '1';

    let targetForFf: string;
    let localProxyInputUrl: string;
    if (isLocalZipSlice) {
      targetForFf = rawUrl.trim();
      localProxyInputUrl = `http://127.0.0.1:${localPort}${targetForFf}`;
    } else {
      const unwrapped = await unwrapRedirectUrl(parsedUrl!.toString(), forwarded);
      targetForFf = validateSafeExternalUrl(unwrapped.finalUrl)?.toString() || parsedUrl!.toString();
      const localProxyParams = new URLSearchParams({ url: targetForFf });
      if (headersB64) localProxyParams.set('h', headersB64);
      localProxyInputUrl = `http://127.0.0.1:${localPort}/api/stream-proxy?${localProxyParams.toString()}`;
    }

    const isLikelyMp4Target = /\.mp4(?:[?#]|$)/i.test(targetForFf);
    const ffArgs: string[] = [
      '-hide_banner',
      '-loglevel', 'error',
      '-threads', forceVideoTranscode ? '4' : '2',
      '-multiple_requests', '1',
      ...(startSec === 0 && !isLikelyMp4Target ? ['-seekable', '0'] : []),
      '-analyzeduration', startSec > 0 ? '1000000' : '600000',
      '-probesize', startSec > 0 ? '1200000' : '800000',
      '-fflags', '+fastseek+nobuffer+discardcorrupt',
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '2',
      '-rw_timeout', '15000000',
    ];
    if (startSec > 0) {
      if (!forceVideoTranscode) {
        ffArgs.push('-noaccurate_seek');
      }
      ffArgs.push('-ss', String(startSec));
    }
    ffArgs.push(
      '-copyts',
      '-start_at_zero',
      '-i', localProxyInputUrl,
      '-map', '0:V:0',
      '-map', `0:a:${audioIdx}?`,
      '-map_chapters', '-1',
      '-sn',
      '-dn',
    );
    const cachedProbe =
      STREAM_INFO_CACHE.get(targetForFf) ||
      (parsedUrl ? STREAM_INFO_CACHE.get(parsedUrl.toString()) : undefined);
    if (forceVideoTranscode) {
      ffArgs.push(
        '-vf', "scale='min(1280,iw)':-2",
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-tune', 'zerolatency',
        '-crf', '24',
        '-g', '48',
        '-pix_fmt', 'yuv420p',
      );
    } else {
      ffArgs.push('-c:v', 'copy');
      if (cachedProbe?.videoCodec === 'hevc') {
        ffArgs.push('-tag:v', 'hvc1');
      }
    }

    const activeTrackProbe = cachedProbe?.audioTracks?.[audioIdx];
    const activeAudioCodec = activeTrackProbe?.codec || (audioIdx === 0 ? cachedProbe?.audioCodec : '');
    const activeAudioChannels = activeTrackProbe?.channels ?? 2;
    const canCopyAacDirect =
      audioOffsetMs === 0 &&
      activeAudioCodec === 'aac' &&
      activeAudioChannels <= 2;

    if (canCopyAacDirect) {
      ffArgs.push('-c:a', 'copy');
    } else {
      const audioFilters: string[] = [
        startSec === 0 ? 'aresample=async=1:first_pts=0' : 'aresample=async=1000',
      ];
      if (audioOffsetMs > 0) {
        audioFilters.push(`adelay=${audioOffsetMs}|${audioOffsetMs}`);
      } else if (audioOffsetMs < 0) {
        audioFilters.push(`atrim=start=${(Math.abs(audioOffsetMs) / 1000).toFixed(3)},asetpts=PTS-STARTPTS`);
      }

      ffArgs.push(
        '-af', audioFilters.join(','),
        '-c:a', 'aac',
        '-ac', '2',
        '-b:a', '192k',
        '-ar', '48000',
      );
    }

    ffArgs.push(
      '-max_muxing_queue_size', '1024',
      '-flush_packets', '1',
      '-frag_duration', '500000',
      '-f', 'mp4',
      '-movflags', 'empty_moov+default_base_moof+negative_cts_offsets',
      'pipe:1',
    );

    while (ACTIVE_FFMPEG_PROCS.size >= MAX_CONCURRENT_FFMPEG) {
      const oldest = ACTIVE_FFMPEG_PROCS.values().next().value;
      if (!oldest) break;
      ACTIVE_FFMPEG_PROCS.delete(oldest);
      try { oldest.kill('SIGKILL'); } catch { /* ignore */ }
    }

    const ff = spawn('ffmpeg', ffArgs, { stdio: ['ignore', 'pipe', 'ignore'] });
    ACTIVE_FFMPEG_PROCS.add(ff);

    let headersSent = false;
    let firstByteTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      firstByteTimer = null;
      if (!headersSent) {
        ACTIVE_FFMPEG_PROCS.delete(ff);
        try { ff.kill('SIGKILL'); } catch { /* ignore */ }
        if (!res.headersSent) {
          res.status(504).json({ error: 'Stream remux timed out' });
        }
      }
    }, 22000);

    const stopFf = () => {
      ACTIVE_FFMPEG_PROCS.delete(ff);
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
      if (!ff.killed) {
        try { ff.kill('SIGKILL'); } catch { /* ignore */ }
      }
    };

    req.on('close', stopFf);
    res.on('close', stopFf);
    res.socket?.setNoDelay(true);

    ff.stdout.on('data', (chunk: Buffer) => {
      if (!headersSent) {
        headersSent = true;
        if (firstByteTimer) {
          clearTimeout(firstByteTimer);
          firstByteTimer = null;
        }
        res.status(200);
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Accept-Ranges', 'none');
        res.setHeader('Cache-Control', 'no-store');
        if (cachedProbe?.durationSec && cachedProbe.durationSec > 0) {
          res.setHeader('X-Stream-Duration', String(Math.round(cachedProbe.durationSec)));
        }
      }
      if (!res.writableEnded) {
        const ok = res.write(chunk);
        if (!ok) {
          ff.stdout.pause();
          res.once('drain', () => {
            if (!ff.killed) ff.stdout.resume();
          });
        }
      }
    });

    ff.on('error', () => {
      stopFf();
      if (!headersSent && !res.headersSent) {
        res.status(502).json({ error: 'FFmpeg unavailable' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });

    ff.on('close', () => {
      ACTIVE_FFMPEG_PROCS.delete(ff);
      if (firstByteTimer) {
        clearTimeout(firstByteTimer);
        firstByteTimer = null;
      }
      if (!headersSent && !res.headersSent) {
        res.status(502).json({ error: 'Could not remux media stream' });
      } else if (!res.writableEnded) {
        res.end();
      }
    });
    return;
  }

  if (!parsedUrl) {
    if (isLocalZipSlice) {
      res.redirect(307, rawUrl.trim());
      return;
    }
    res.status(400).json({ error: 'Invalid or disallowed stream URL' });
    return;
  }

  const upstreamHeaders: Record<string, string> = {
    'User-Agent':
      forwarded['user-agent'] ||
      forwarded['User-Agent'] ||
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    Accept: '*/*',
    ...forwarded,
  };
  const rawRangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : '';
  if (rawRangeHeader && rawRangeHeader.length <= 200) {
    upstreamHeaders.Range = rawRangeHeader;
  }
  if (typeof req.headers['if-range'] === 'string' && req.headers['if-range'].length <= 500) {
    upstreamHeaders['If-Range'] = req.headers['if-range'];
  }

  const parsedUrlStr = parsedUrl.toString();
  const playlistCacheKey = `${parsedUrlStr}|${headersB64}`;
  const looksLikeM3u8Url = /\.m3u8(\?|$)/i.test(parsedUrl.pathname);
  const looksLikeHlsSegmentUrl =
    !rawRangeHeader &&
    /\.(?:ts|m4s|m4a|m4v|aac|mp3|vtt|cmfv|cmfa)(\?|$)/i.test(parsedUrl.pathname);

  const cachedRedirectForHead = RESOLVED_REDIRECT_CACHE.get(parsedUrlStr);
  const cachedFinalUrlStr =
    cachedRedirectForHead && Date.now() - cachedRedirectForHead.ts <= RESOLVED_REDIRECT_TTL_MS
      ? cachedRedirectForHead.finalUrl
      : '';
  const knownTotalSize =
    STREAM_SIZE_CACHE.get(parsedUrlStr) ||
    (cachedFinalUrlStr ? STREAM_SIZE_CACHE.get(cachedFinalUrlStr) : 0) ||
    0;

  let parsedRangeStart: number | null = null;
  let parsedRangeEnd: number | null = null;
  if (req.method === 'GET' && !looksLikeM3u8Url) {
    if (!rawRangeHeader) {
      parsedRangeStart = 0;
      parsedRangeEnd = null;
    } else {
      const m = /^bytes=(\d+)-(\d*)$/i.exec(rawRangeHeader);
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Number(m[2]) : null;
        if (Number.isFinite(s) && s >= 0 && (e === null || (Number.isFinite(e) && e >= s))) {
          parsedRangeStart = s;
          parsedRangeEnd = e;
        }
      }
    }
  }

  let sharedRange: { start: number; end: number; rangeHeader: string } | null = null;
  if (
    req.method === 'GET' &&
    rawRangeHeader &&
    !looksLikeM3u8Url &&
    parsedRangeStart !== null &&
    !/tapecontent\.net/i.test(parsedUrlStr)
  ) {
    const start = parsedRangeStart;
    const rawEnd = parsedRangeEnd;
    if (
      rawEnd === null &&
      knownTotalSize > 8 * 1024 * 1024 &&
      start >= knownTotalSize - 6 * 1024 * 1024 &&
      start < knownTotalSize
    ) {
      const end = knownTotalSize - 1;
      sharedRange = { start, end, rangeHeader: `bytes=${start}-${end}` };
    } else if (rawEnd !== null && rawEnd - start + 1 <= 512 * 1024) {
      sharedRange = { start, end: rawEnd, rangeHeader: `bytes=${start}-${rawEnd}` };
    }
  }

  if (req.method === 'GET' && looksLikeM3u8Url) {
    const cachedPlaylist = getCachedPlaylist(playlistCacheKey);
    if (cachedPlaylist) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Type, Content-Length, Content-Range, Accept-Ranges, X-Stream-Cache',
      );
      res.setHeader('X-Stream-Cache', 'HIT');
      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(cachedPlaylist);
      return;
    }
  }

  if (
    req.method === 'GET' &&
    !looksLikeM3u8Url &&
    parsedRangeStart !== null &&
    parsedRangeStart < HEAD_CACHE_TARGET_BYTES
  ) {
    const headEntry =
      getCachedStreamHead(parsedUrlStr) ||
      (cachedFinalUrlStr ? getCachedStreamHead(cachedFinalUrlStr) : null);
    if (headEntry && parsedRangeStart < headEntry.body.length && headEntry.totalSize > 0) {
      const start = parsedRangeStart;
      const totalSize = headEntry.totalSize;
      const isBoundedInHead = parsedRangeEnd !== null && parsedRangeEnd < headEntry.body.length;
      const isCompleteInHead = headEntry.body.length >= totalSize;
      const isOpenEnded = parsedRangeEnd === null;

      if (isBoundedInHead || isCompleteInHead || isOpenEnded) {
        const end =
          parsedRangeEnd !== null ? Math.min(parsedRangeEnd, totalSize - 1) : totalSize - 1;
        const responseLen = end - start + 1;
        const headSliceEnd = Math.min(end + 1, headEntry.body.length);
        const headSlice = headEntry.body.subarray(start, headSliceEnd);

        res.socket?.setNoDelay(true);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader(
          'Access-Control-Expose-Headers',
          'Content-Type, Content-Length, Content-Range, Accept-Ranges, X-Stream-Cache',
        );
        res.setHeader('X-Stream-Cache', 'HEAD-HIT');
        res.status(rawRangeHeader ? 206 : 200);
        if (headEntry.contentType) res.setHeader('Content-Type', headEntry.contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Length', String(responseLen));
        if (rawRangeHeader) {
          res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        }

        if (headSliceEnd >= end + 1) {
          res.end(headSlice);
          return;
        }

        let clientClosed = false;
        const contCtrl = new AbortController();
        const onClientClose = () => {
          clientClosed = true;
          contCtrl.abort();
        };
        req.on('close', onClientClose);
        res.on('close', onClientClose);

        const CHUNK_SZ = 65536;
        for (let off = 0; off < headSlice.length; off += CHUNK_SZ) {
          if (clientClosed || res.writableEnded) return;
          const chunk = headSlice.subarray(off, Math.min(off + CHUNK_SZ, headSlice.length));
          const ok = res.write(chunk);
          if (!ok) {
            await new Promise<void>((resolve) => {
              const onDone = () => {
                res.off('drain', onDone);
                res.off('close', onDone);
                resolve();
              };
              res.once('drain', onDone);
              res.once('close', onDone);
            });
          }
        }

        await new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            res.off('close', onDone);
            resolve();
          }, 6);
          const onDone = () => {
            clearTimeout(t);
            resolve();
          };
          res.once('close', onDone);
        });
        if (clientClosed || req.destroyed || res.writableEnded) {
          return;
        }

        const contHeaders: Record<string, string> = {
          ...upstreamHeaders,
          Range: `bytes=${headSliceEnd}-${end}`,
        };
        const contTarget =
          (cachedFinalUrlStr ? validateSafeExternalUrl(cachedFinalUrlStr) : null) || parsedUrl;
        const contTimer = setTimeout(() => contCtrl.abort(), 18000);
        try {
          const contFetched = await safeFetchWithRedirects(
            contTarget,
            'GET',
            contHeaders,
            contCtrl.signal,
            8,
          ).catch(async () => {
            if (contCtrl.signal.aborted) throw new Error('aborted');
            RESOLVED_REDIRECT_CACHE.delete(parsedUrlStr);
            return safeFetchWithRedirects(parsedUrl, 'GET', contHeaders, contCtrl.signal, 8);
          });
          clearTimeout(contTimer);
          if (contFetched.response.status !== 206 || !contFetched.response.body) {
            try { await contFetched.response.body?.cancel(); } catch { /* ignore */ }
            if (!res.writableEnded) res.end();
            return;
          }
          const contNodeStream = Readable.fromWeb(
            contFetched.response.body as unknown as NodeWebReadableStream<Uint8Array>,
            { highWaterMark: 512 * 1024 },
          );
          const stopCont = () => {
            if (!contNodeStream.destroyed) contNodeStream.destroy();
            contCtrl.abort();
          };
          req.on('close', stopCont);
          res.on('close', stopCont);
          contNodeStream.on('error', () => {
            if (!res.writableEnded) res.end();
          });
          contNodeStream.pipe(res);
          return;
        } catch {
          clearTimeout(contTimer);
          if (!res.writableEnded) res.end();
          return;
        }
      }
    }
  }

  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), 18000);
  req.on('close', () => {
    clearTimeout(connectTimer);
    controller.abort();
  });

  if (req.method === 'GET' && (looksLikeHlsSegmentUrl || sharedRange !== null)) {
    const cacheKey = sharedRange
      ? `rng:${parsedUrlStr}|${sharedRange.rangeHeader}`
      : `seg:${parsedUrlStr}`;
    try {
      const shared = await getSharedStreamChunk(
        cacheKey,
        async (flightSignal: AbortSignal) => {
          const fetchHeaders: Record<string, string> = { ...upstreamHeaders };
          if (sharedRange) {
            fetchHeaders.Range = sharedRange.rangeHeader;
          }
          const fetched = await safeFetchWithRedirects(
            parsedUrl,
            'GET',
            fetchHeaders,
            flightSignal,
            8,
          );
          if (sharedRange && fetched.response.status !== 206) {
            try { await fetched.response.body?.cancel(); } catch { /* ignore */ }
            return null;
          }
          return fetched;
        },
        controller.signal,
      );

      if (shared && !res.headersSent) {
        clearTimeout(connectTimer);
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader(
          'Access-Control-Expose-Headers',
          'Content-Type, Content-Length, Content-Range, Accept-Ranges, X-Stream-Cache',
        );
        res.setHeader('X-Stream-Cache', shared.cacheStatus);
        res.status(shared.status);

        const rawCt = shared.headers.get('content-type') || '';
        const normCt = inferVideoContentType(rawCt, shared.finalUrl || parsedUrlStr);
        if (normCt) res.setHeader('Content-Type', normCt);
        res.setHeader(
          'Accept-Ranges',
          shared.status === 206 ? 'bytes' : shared.headers.get('accept-ranges') || 'bytes',
        );
        const contentLength = shared.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        const contentRange = shared.headers.get('content-range');
        if (contentRange) {
          res.setHeader('Content-Range', contentRange);
          rememberStreamTotalSize(parsedUrlStr, contentRange);
        }

        try {
          await pipeline(shared.stream, res);
        } catch {
          if (!res.writableEnded) res.end();
        }
        return;
      }
    } catch {
      if (controller.signal.aborted || res.headersSent) {
        clearTimeout(connectTimer);
        return;
      }
    }
  }

  try {
    const cachedRedirect = RESOLVED_REDIRECT_CACHE.get(parsedUrlStr);
    const cachedFinalParsed =
      cachedRedirect && Date.now() - cachedRedirect.ts <= RESOLVED_REDIRECT_TTL_MS
        ? validateSafeExternalUrl(cachedRedirect.finalUrl)
        : null;
    const targetUrl = cachedFinalParsed || parsedUrl;

    let fetchedUpstream: { response: globalThis.Response; finalUrl: string };
    try {
      fetchedUpstream = await safeFetchWithRedirects(
        targetUrl,
        req.method === 'HEAD' ? 'HEAD' : 'GET',
        upstreamHeaders,
        controller.signal,
        8,
      );
    } catch (firstErr) {
      if (controller.signal.aborted) throw firstErr;
      RESOLVED_REDIRECT_CACHE.delete(parsedUrlStr);
      fetchedUpstream = await safeFetchWithRedirects(
        parsedUrl,
        req.method === 'HEAD' ? 'HEAD' : 'GET',
        upstreamHeaders,
        controller.signal,
        8,
      );
    }
    const firstStatus = fetchedUpstream.response.status;
    if (
      (cachedFinalParsed && (firstStatus === 403 || firstStatus === 404 || firstStatus === 410)) ||
      firstStatus === 502 ||
      firstStatus === 503 ||
      firstStatus === 504
    ) {
      RESOLVED_REDIRECT_CACHE.delete(parsedUrlStr);
      try { await fetchedUpstream.response.body?.cancel(); } catch { /* ignore */ }
      fetchedUpstream = await safeFetchWithRedirects(
        parsedUrl,
        req.method === 'HEAD' ? 'HEAD' : 'GET',
        upstreamHeaders,
        controller.signal,
        8,
      );
    }
    if (
      (fetchedUpstream.response.status === 403 ||
        fetchedUpstream.response.status === 410 ||
        fetchedUpstream.response.status === 500) &&
      (/tapecontent\.net/i.test(parsedUrlStr) || /\/radosgw\//i.test(parsedUrlStr))
    ) {
      const stFileId =
        getStreamtapeFileIdFromCdnUrl(fetchedUpstream.finalUrl) ||
        getStreamtapeFileIdFromCdnUrl(parsedUrlStr);
      if (stFileId) {
        try { await fetchedUpstream.response.body?.cancel(); } catch { /* ignore */ }
        let refreshJob = INFLIGHT_ST_REFRESH.get(stFileId);
        if (!refreshJob) {
          refreshJob = (async () => {
            try {
              const refreshed = await extractStreamtapeDirect(`https://streamtape.com/e/${stFileId}`, {
                bypassCache: true,
              });
              return refreshed?.url ? String(refreshed.url) : null;
            } catch {
              return null;
            } finally {
              INFLIGHT_ST_REFRESH.delete(stFileId);
            }
          })();
          INFLIGHT_ST_REFRESH.set(stFileId, refreshJob);
        }
        const freshUrlStr = await refreshJob;
        const freshParsed = freshUrlStr ? validateSafeExternalUrl(freshUrlStr) : null;
        if (freshParsed && !controller.signal.aborted) {
          boundedMapSet(RESOLVED_REDIRECT_CACHE, parsedUrlStr, {
            finalUrl: freshParsed.toString(),
            rangeSupported: true,
            contentType: 'video/mp4',
            ts: Date.now(),
          }, 400);
          fetchedUpstream = await safeFetchWithRedirects(
            freshParsed,
            req.method === 'HEAD' ? 'HEAD' : 'GET',
            upstreamHeaders,
            controller.signal,
            8,
          );
        }
      }
    }
    if (
      upstreamHeaders.Range &&
      (fetchedUpstream.response.status === 405 || fetchedUpstream.response.status === 416)
    ) {
      try { await fetchedUpstream.response.body?.cancel(); } catch { /* ignore */ }
      const noRangeHeaders = { ...upstreamHeaders };
      delete noRangeHeaders.Range;
      delete noRangeHeaders['If-Range'];
      fetchedUpstream = await safeFetchWithRedirects(
        parsedUrl,
        req.method === 'HEAD' ? 'HEAD' : 'GET',
        noRangeHeaders,
        controller.signal,
        8,
      );
    }
    const { response: upstreamRes, finalUrl } = fetchedUpstream;
    clearTimeout(connectTimer);
    res.socket?.setNoDelay(true);
    rememberStreamTotalSize(parsedUrlStr, upstreamRes.headers.get('content-range'));
    if (finalUrl && finalUrl !== parsedUrlStr) {
      rememberStreamTotalSize(finalUrl, upstreamRes.headers.get('content-range'));
    }
    if (finalUrl && finalUrl !== parsedUrlStr && (upstreamRes.ok || upstreamRes.status === 206)) {
      boundedMapSet(RESOLVED_REDIRECT_CACHE, parsedUrlStr, {
        finalUrl,
        rangeSupported: upstreamRes.status === 206 || /bytes/i.test(upstreamRes.headers.get('accept-ranges') || ''),
        contentType: upstreamRes.headers.get('content-type') || '',
        ts: Date.now(),
      }, 400);
    }

    const contentType = upstreamRes.headers.get('content-type') || '';
    const ctLower = contentType.toLowerCase();

    if (!upstreamRes.ok && upstreamRes.status !== 206 && upstreamRes.status !== 416) {
      try { await upstreamRes.body?.cancel(); } catch { /* ignore */ }
      res.status(upstreamRes.status).json({ error: `Stream HTTP ${upstreamRes.status}` });
      return;
    }

    if (ctLower.includes('text/html')) {
      try { await upstreamRes.body?.cancel(); } catch { /* ignore */ }
      res.status(502).json({ error: 'Invalid media stream response' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Content-Type, Content-Length, Content-Range, Accept-Ranges',
    );

    if (req.method === 'HEAD') {
      const normCt = inferVideoContentType(contentType, finalUrl);
      res.status(upstreamRes.status);
      if (normCt) res.setHeader('Content-Type', normCt);
      res.setHeader('Accept-Ranges', upstreamRes.headers.get('accept-ranges') || 'bytes');
      const cl = upstreamRes.headers.get('content-length');
      if (cl) res.setHeader('Content-Length', cl);
      const cr = upstreamRes.headers.get('content-range');
      if (cr) res.setHeader('Content-Range', cr);
      res.end();
      return;
    }

    const looksLikeM3u8Header =
      ctLower.includes('mpegurl') ||
      ctLower.includes('m3u8') ||
      /\.m3u8(\?|$)/i.test(finalUrl);

    if (looksLikeM3u8Header) {
      const text = await upstreamRes.text();
      const rewritten = rewriteM3u8Playlist(text, finalUrl, headersB64);
      const isVodPlaylist = rewritten.includes('#EXT-X-ENDLIST');
      const isMasterPlaylist = rewritten.includes('#EXT-X-STREAM-INF');
      if (isVodPlaylist || isMasterPlaylist) {
        saveCachedPlaylist(playlistCacheKey, rewritten, !isVodPlaylist);
      }
      res.setHeader('X-Stream-Cache', 'MISS');
      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
      return;
    }

    if (!upstreamRes.body) {
      res.status(upstreamRes.status).end();
      return;
    }

    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : '';
    const isMidRangeSeek =
      Boolean(rangeHeader) && !/^bytes=0-(?:$|1023$|65535$)/i.test(rangeHeader.trim());
    const cachedMime = URL_CONTENT_TYPE_CACHE.get(finalUrl) || URL_CONTENT_TYPE_CACHE.get(parsedUrl.toString());
    const isKnownDirectBinary =
      ctLower.startsWith('video/') ||
      ctLower.startsWith('audio/') ||
      ctLower.includes('octet-stream') ||
      Boolean(cachedMime);

    if (isKnownDirectBinary && (isMidRangeSeek || Boolean(cachedMime) || !ctLower.includes('octet-stream'))) {
      res.status(upstreamRes.status);
      const normCt = cachedMime || inferVideoContentType(contentType, finalUrl);
      if (normCt) res.setHeader('Content-Type', normCt);
      const acceptRanges =
        upstreamRes.status === 206
          ? 'bytes'
          : upstreamRes.headers.get('accept-ranges') || 'bytes';
      res.setHeader('Accept-Ranges', acceptRanges);
      const contentLength = upstreamRes.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);
      const cacheCtrl = upstreamRes.headers.get('cache-control');
      if (cacheCtrl) res.setHeader('Cache-Control', cacheCtrl);
      res.flushHeaders();

      const isHeadZeroStream =
        req.method === 'GET' &&
        (parsedRangeStart === 0) &&
        (upstreamRes.status === 200 || upstreamRes.status === 206);
      const totalFromHeaders =
        STREAM_SIZE_CACHE.get(parsedUrlStr) ||
        STREAM_SIZE_CACHE.get(finalUrl) ||
        (upstreamRes.status === 200 && contentLength ? Number(contentLength) : 0);
      const shouldCaptureHead =
        isHeadZeroStream &&
        totalFromHeaders > 1024 * 1024 &&
        (!getCachedStreamHead(parsedUrlStr) ||
          (getCachedStreamHead(parsedUrlStr)?.body.length ?? 0) < HEAD_WARM_MIN_BYTES);

      if (shouldCaptureHead) {
        const reader = upstreamRes.body.getReader();
        const headChunks: Buffer[] = [];
        let headBytes = 0;
        let headSaved = false;
        let clientGone = false;

        const commitHead = () => {
          if (headBytes < 32 * 1024) return;
          const buf = Buffer.concat(headChunks, headBytes);
          saveCachedStreamHead(parsedUrlStr, {
            body: buf,
            totalSize: totalFromHeaders,
            contentType: normCt || contentType,
          });
          if (finalUrl && finalUrl !== parsedUrlStr) {
            saveCachedStreamHead(finalUrl, {
              body: buf,
              totalSize: totalFromHeaders,
              contentType: normCt || contentType,
            });
          }
        };

        const onClientDisconnect = () => {
          clientGone = true;
          commitHead();
          if (headBytes >= HEAD_WARM_MIN_BYTES || INFLIGHT_HEAD_WARM.has(parsedUrlStr)) {
            controller.abort();
            void reader.cancel().catch(() => {});
          }
        };
        req.removeAllListeners('close');
        req.on('close', onClientDisconnect);
        res.on('close', onClientDisconnect);

        void (async () => {
          let warmTimer: ReturnType<typeof setTimeout> | null = null;
          let warming = false;
          try {
            while (true) {
              if (clientGone) {
                if (headBytes >= HEAD_WARM_MIN_BYTES || INFLIGHT_HEAD_WARM.has(parsedUrlStr)) {
                  break;
                }
                if (!warming) {
                  warming = true;
                  INFLIGHT_HEAD_WARM.add(parsedUrlStr);
                  warmTimer = setTimeout(() => {
                    controller.abort();
                    void reader.cancel().catch(() => {});
                  }, 2600);
                }
              }
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.length > 0) {
                const buf = Buffer.from(value);
                if (!headSaved && headBytes < HEAD_CACHE_TARGET_BYTES) {
                  const remain = HEAD_CACHE_TARGET_BYTES - headBytes;
                  const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
                  headChunks.push(slice);
                  headBytes += slice.length;
                  if (headBytes >= HEAD_CACHE_TARGET_BYTES) {
                    headSaved = true;
                    commitHead();
                    headChunks.length = 0;
                    if (clientGone) break;
                  } else if (clientGone && headBytes >= HEAD_WARM_MIN_BYTES) {
                    headSaved = true;
                    commitHead();
                    headChunks.length = 0;
                    break;
                  }
                }
                if (!clientGone && !res.writableEnded) {
                  const ok = res.write(buf);
                  if (!ok) {
                    await new Promise<void>((resolve) => {
                      const onDone = () => {
                        res.off('drain', onDone);
                        res.off('close', onDone);
                        resolve();
                      };
                      res.once('drain', onDone);
                      res.once('close', onDone);
                    });
                  }
                }
              }
            }
          } catch {
            // ignore client abort / warm timeout
          } finally {
            if (warmTimer) clearTimeout(warmTimer);
            if (warming) INFLIGHT_HEAD_WARM.delete(parsedUrlStr);
            if (!headSaved && headBytes >= 32 * 1024) {
              commitHead();
            }
            controller.abort();
            void reader.cancel().catch(() => {});
            if (!res.writableEnded) res.end();
          }
        })();
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstreamRes.body as unknown as NodeWebReadableStream<Uint8Array>,
        { highWaterMark: 512 * 1024 },
      );
      const cleanupPipe = () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
        controller.abort();
      };
      req.on('close', cleanupPipe);
      res.on('close', cleanupPipe);
      nodeStream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      nodeStream.pipe(res);
      return;
    }

    const reader = upstreamRes.body.getReader();
    const cancelReader = () => {
      controller.abort();
      void reader.cancel().catch(() => {});
    };
    req.on('close', cancelReader);

    const first = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Stream first-byte timeout')), 12000),
      ),
    ]);
    const firstBytes = first.value ? Buffer.from(first.value) : Buffer.alloc(0);
    const startsWithExm3u =
      firstBytes.length >= 7 &&
      firstBytes.subarray(0, 16).toString('utf8').trimStart().startsWith('#EXTM3U');

    if (startsWithExm3u) {
      const chunks: Buffer[] = [firstBytes];
      let totalBytes = firstBytes.length;
      while (!first.done && totalBytes < 2 * 1024 * 1024) {
        const next = await reader.read();
        if (next.value) {
          const b = Buffer.from(next.value);
          chunks.push(b);
          totalBytes += b.length;
        }
        if (next.done) break;
      }
      const playlistText = Buffer.concat(chunks).toString('utf8');
      const rewritten = rewriteM3u8Playlist(playlistText, finalUrl, headersB64);
      const isVodPlaylist = rewritten.includes('#EXT-X-ENDLIST');
      const isMasterPlaylist = rewritten.includes('#EXT-X-STREAM-INF');
      if (isVodPlaylist || isMasterPlaylist) {
        saveCachedPlaylist(playlistCacheKey, rewritten, !isVodPlaylist);
      }
      res.setHeader('X-Stream-Cache', 'MISS');
      res.status(200);
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(rewritten);
      return;
    }

    const normCt = inferVideoContentType(contentType, finalUrl, firstBytes);
    if (normCt && !normCt.toLowerCase().includes('octet-stream')) {
      boundedMapSet(URL_CONTENT_TYPE_CACHE, finalUrl, normCt, 400);
      boundedMapSet(URL_CONTENT_TYPE_CACHE, parsedUrl.toString(), normCt, 400);
    }

    res.status(upstreamRes.status);
    if (normCt) res.setHeader('Content-Type', normCt);
    const acceptRanges =
      upstreamRes.status === 206
        ? 'bytes'
        : upstreamRes.headers.get('accept-ranges') || 'bytes';
    res.setHeader('Accept-Ranges', acceptRanges);
    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) res.setHeader('Content-Range', contentRange);

    const totalFromSniff =
      STREAM_SIZE_CACHE.get(parsedUrlStr) ||
      STREAM_SIZE_CACHE.get(finalUrl) ||
      (upstreamRes.status === 200 && contentLength ? Number(contentLength) : 0);
    const captureSniffHead =
      req.method === 'GET' &&
      parsedRangeStart === 0 &&
      (upstreamRes.status === 200 || upstreamRes.status === 206) &&
      totalFromSniff > 1024 * 1024;

    const headChunks: Buffer[] = [];
    let headBytes = 0;
    let headSaved = false;
    let clientGone = false;

    const commitSniffHead = () => {
      if (!captureSniffHead || headBytes < 32 * 1024) return;
      const buf = Buffer.concat(headChunks, headBytes);
      saveCachedStreamHead(parsedUrlStr, {
        body: buf,
        totalSize: totalFromSniff,
        contentType: normCt || contentType,
      });
      if (finalUrl && finalUrl !== parsedUrlStr) {
        saveCachedStreamHead(finalUrl, {
          body: buf,
          totalSize: totalFromSniff,
          contentType: normCt || contentType,
        });
      }
    };

    if (firstBytes.length > 0) {
      if (captureSniffHead && headBytes < HEAD_CACHE_TARGET_BYTES) {
        const slice =
          firstBytes.length > HEAD_CACHE_TARGET_BYTES
            ? firstBytes.subarray(0, HEAD_CACHE_TARGET_BYTES)
            : firstBytes;
        headChunks.push(slice);
        headBytes += slice.length;
      }
      res.write(firstBytes);
    }
    if (first.done) {
      commitSniffHead();
      res.end();
      return;
    }

    if (captureSniffHead) {
      const onSniffClientClose = () => {
        clientGone = true;
        commitSniffHead();
        if (headBytes >= HEAD_WARM_MIN_BYTES || INFLIGHT_HEAD_WARM.has(parsedUrlStr)) {
          controller.abort();
          void reader.cancel().catch(() => {});
        }
      };
      req.removeAllListeners('close');
      req.on('close', onSniffClientClose);
      res.on('close', onSniffClientClose);
    }

    const pump = async () => {
      let warmTimer: ReturnType<typeof setTimeout> | null = null;
      let warming = false;
      try {
        while (true) {
          if (clientGone) {
            if (!captureSniffHead || headBytes >= HEAD_WARM_MIN_BYTES || INFLIGHT_HEAD_WARM.has(parsedUrlStr)) {
              break;
            }
            if (!warming) {
              warming = true;
              INFLIGHT_HEAD_WARM.add(parsedUrlStr);
              warmTimer = setTimeout(() => {
                controller.abort();
                void reader.cancel().catch(() => {});
              }, 2600);
            }
          } else if (res.writableEnded || controller.signal.aborted) {
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.length > 0) {
            const buf = Buffer.from(value);
            if (captureSniffHead && !headSaved && headBytes < HEAD_CACHE_TARGET_BYTES) {
              const remain = HEAD_CACHE_TARGET_BYTES - headBytes;
              const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
              headChunks.push(slice);
              headBytes += slice.length;
              if (headBytes >= HEAD_CACHE_TARGET_BYTES) {
                headSaved = true;
                commitSniffHead();
                headChunks.length = 0;
                if (clientGone) break;
              } else if (clientGone && headBytes >= HEAD_WARM_MIN_BYTES) {
                headSaved = true;
                commitSniffHead();
                headChunks.length = 0;
                break;
              }
            }
            if (!clientGone && !res.writableEnded) {
              const ok = res.write(buf);
              if (!ok) {
                await new Promise<void>((resolve) => {
                  const onDone = () => {
                    res.off('drain', onDone);
                    res.off('close', onDone);
                    resolve();
                  };
                  res.once('drain', onDone);
                  res.once('close', onDone);
                });
              }
            }
          }
        }
      } catch {
        // ignore client abort
      } finally {
        if (warmTimer) clearTimeout(warmTimer);
        if (warming) INFLIGHT_HEAD_WARM.delete(parsedUrlStr);
        if (captureSniffHead && !headSaved && headBytes >= 32 * 1024) {
          commitSniffHead();
        }
        controller.abort();
        void reader.cancel().catch(() => {});
        if (!res.writableEnded) res.end();
      }
    };
    void pump();
  } catch (err) {
    clearTimeout(connectTimer);
    if (!res.headersSent) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Stream proxy error',
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

export function createApiApp(opts: { port?: number } = {}): Express {
  installProcessGuards();
  const localPort = opts.port || Number(process.env.PORT) || 3000;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const allowedCorsOrigins = getAllowedCorsOrigins();
  app.use((req, res, next) => {
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    res.setHeader('Vary', 'Origin');
    if (origin && isOriginAllowed(origin, req, allowedCorsOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,HEAD,POST,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Accept, Range, If-Range, X-Requested-With, X-Flixbox-Session',
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Type, Content-Length, Content-Range, Accept-Ranges, X-Stream-Cache, X-Cache, X-Stream-Duration',
      );
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // 1. Local stream media info & Range/FFmpeg-seek proxy endpoints
  app.get('/api/stream-info', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
    const headersB64 = typeof req.query.h === 'string' ? req.query.h : '';
    const forwarded = decodeForwardedHeaders(headersB64);
    const info = await probeStreamMediaInfo(rawUrl, forwarded, localPort);
    if (!info) {
      res.status(200).json({
        ok: false,
        needsRemux: false,
        needsVideoTranscode: false,
        durationSec: 0,
        audioTracks: [],
      });
      return;
    }
    res.status(200).json(info);
  });

  app.get('/api/stream-proxy', (req, res) => {
    void handleStreamProxy(req, res, localPort);
  });
  app.head('/api/stream-proxy', (req, res) => {
    void handleStreamProxy(req, res, localPort);
  });

  // 2. Mount the in-process FlixBox Backend router (handles standalone mode,
  //    Streamtape, YouTube/MX health, /health, /api/ads/config, /api/live-tv/channels, /api/hls/*)
  app.use(createFlixboxBackendRouter());

  // 3. Fast server-side SWR cache for catalog + live channel GET endpoints (hybrid fallback)
  app.get(['/api/catalog/*', '/api/live-tv/channels'], async (req, res) => {
    const key = req.originalUrl;
    const now = Date.now();
    const cached = CATALOG_CACHE.get(key);
    if (cached && now - cached.ts <= CATALOG_STALE_MS) {
      if (now - cached.ts > CATALOG_FRESH_MS) {
        void fetchUpstreamCatalog(key).catch(() => {});
      }
      res.status(cached.status);
      res.setHeader('Content-Type', cached.contentType);
      res.setHeader(
        'Cache-Control',
        cached.status === 200 && hasNonEmptyCatalogPayload(cached.body, cached.contentType)
          ? 'public, max-age=1800, stale-while-revalidate=3600'
          : 'no-store',
      );
      res.setHeader('X-Cache', 'HIT');
      res.send(cached.body);
      return;
    }
    try {
      const fresh = await fetchUpstreamCatalog(key);
      res.status(fresh.status);
      res.setHeader('Content-Type', fresh.contentType);
      res.setHeader(
        'Cache-Control',
        fresh.status === 200 && hasNonEmptyCatalogPayload(fresh.body, fresh.contentType)
          ? 'public, max-age=1800, stale-while-revalidate=3600'
          : 'no-store',
      );
      res.setHeader('X-Cache', 'MISS');
      res.send(fresh.body);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.status(502).json({ error: 'Catalog temporarily unavailable' });
    }
  });

  const TMDB_TO_IMDB_CACHE = new Map<string, { imdbId: string; ts: number }>();

  // 4. Fast cached + deduplicated + parallel 3-step playback orchestrator for POST /api/playback/*
  app.post(
    '/api/playback/*',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response) => {
      const bodyBuf = Buffer.isBuffer(req.body)
        ? req.body
        : req.body && typeof req.body === 'object' && Object.keys(req.body as Record<string, unknown>).length > 0
          ? Buffer.from(JSON.stringify(req.body), 'utf8')
          : Buffer.alloc(0);
      let parsedBody: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(bodyBuf.toString('utf8'));
        if (parsed && typeof parsed === 'object') {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        // non-json body
      }
      const forceRefresh = parsedBody.forceRefresh === true;
      const reqMeta = extractMediaMatchRequest(bodyBuf);
      const cacheKey = canonicalPlaybackCacheKey(req.originalUrl, bodyBuf);
      const now = Date.now();
      const cached = !forceRefresh ? PLAYBACK_CACHE.get(cacheKey) : undefined;
      const isStaleStreamtapePlayback =
        cached &&
        now - cached.ts > 2.5 * 60 * 1000 &&
        cached.body.includes('tapecontent.net');
      if (cached && now - cached.ts <= PLAYBACK_TTL_MS && !isStaleStreamtapePlayback) {
        res.status(cached.status);
        res.setHeader('Content-Type', cached.contentType);
        res.setHeader('X-Cache', 'HIT');
        res.send(cached.body);
        return;
      }

      const existing = !forceRefresh ? INFLIGHT_PLAYBACK.get(cacheKey) : undefined;
      if (existing) {
        try {
          const hit = await existing;
          res.status(hit.status);
          res.setHeader('Content-Type', hit.contentType);
          res.setHeader('X-Cache', 'COALESCED');
          res.send(hit.body);
          return;
        } catch {
          // fall through
        }
      }

      const headers: Record<string, string> = {};
      if (typeof req.headers['content-type'] === 'string') {
        headers['Content-Type'] = req.headers['content-type'];
      }
      if (typeof req.headers.accept === 'string') {
        headers.Accept = req.headers.accept;
      }

      const p = (async (): Promise<CatalogCacheEntry> => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 35000);
        try {
          const isTmdbRoute = /^\/api\/playback\/tmdb(?:[?#]|$)/i.test(req.originalUrl);
          const isSourcesLikeEndpoint = /\/(?:sources|tmdb)(?:[?#]|$)/i.test(req.originalUrl);
          const isPlaybackResolveRoute =
            /^\/api\/playback\/(?:imdb(?:\/sources)?|tmdb|addon|resolve)(?:[?#]|$)/i.test(
              req.originalUrl,
            );
          const parsedYear = Number(reqMeta?.year);
          const safeYear = Number.isFinite(parsedYear) && parsedYear > 0 ? parsedYear : null;
          const isTv = ['tv', 'series', 'episode'].includes(String(reqMeta?.type || '').toLowerCase());
          const validImdbId =
            reqMeta?.imdbId && /^tt\d{5,12}$/.test(reqMeta.imdbId) ? reqMeta.imdbId : '';

          let canonicalPromise: Promise<{
            tmdbId: string;
            imdbId: string;
            title: string;
            originalTitle: string;
            year: number | null;
            runtimeSec: number;
          } | null> | null = null;
          if (reqMeta?.tmdbId || validImdbId || reqMeta?.title) {
            canonicalPromise = resolveCanonicalMediaIdentity({
              tmdbId: reqMeta?.tmdbId || '',
              imdbId: validImdbId,
              mediaType: isTv ? 'tv' : 'movie',
              title: reqMeta?.title || '',
              year: safeYear,
            }).catch(() => null);
          }

          const formatSourcesEntry = (
            sourcesList: Array<Record<string, unknown>>,
            providerName: string,
            extraImdbId = '',
            extraRuntimeSec = 0,
          ): CatalogCacheEntry => {
            const orderedList = sortSourcesHindiFirst(
              sourcesList.map((s) => scrubYouTubeLabelsFromSource({ ...s })),
            );
            const top = orderedList[0] || {};
            const finalImdb = extraImdbId || validImdbId;
            const finalRuntime =
              extraRuntimeSec > 0
                ? extraRuntimeSec
                : Number(reqMeta?.runtimeSec || 0) > 0
                  ? Number(reqMeta?.runtimeSec || 0)
                  : 0;
            const safeProviderName = /youtube/i.test(providerName)
              ? 'FlixBox Direct'
              : providerName;
            const payload = isSourcesLikeEndpoint
              ? {
                  ok: true,
                  status: 'ready',
                  ...(finalImdb ? { imdbId: finalImdb } : {}),
                  ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                  ...(finalRuntime > 0 ? { runtimeSec: finalRuntime } : {}),
                  type: isTv ? 'tv' : 'movie',
                  season: isTv ? reqMeta?.season ?? 1 : 0,
                  episode: isTv ? reqMeta?.episode ?? 1 : 0,
                  provider: safeProviderName,
                  sources: orderedList,
                  cached: false,
                }
              : {
                  ok: true,
                  status: 'ready',
                  ...(finalImdb ? { imdbId: finalImdb } : {}),
                  ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                  ...(finalRuntime > 0 ? { runtimeSec: finalRuntime } : {}),
                  type: isTv ? 'tv' : 'movie',
                  season: isTv ? reqMeta?.season ?? 1 : 0,
                  episode: isTv ? reqMeta?.episode ?? 1 : 0,
                  provider: String(top.provider || safeProviderName),
                  url: String(top.url || ''),
                  headers: (top.headers as Record<string, string>) || {},
                  quality: String(top.quality || '1080p'),
                  languages: Array.isArray(top.languages) ? top.languages : [],
                  description: String(top.description || ''),
                  contentType: String(top.contentType || ''),
                  sources: orderedList,
                  cached: false,
                };
            return {
              status: 200,
              contentType: 'application/json; charset=utf-8',
              body: Buffer.from(JSON.stringify(payload), 'utf8'),
              ts: Date.now(),
            };
          };

          const isValidDirectPlayable = (s: Record<string, unknown>): boolean => {
            const u = typeof s.url === 'string' ? s.url : '';
            if (!u || s._alive === false || s._mismatch === true) return false;
            if (isDisallowedYouTubeOrInfoSource(s, false)) return false;
            return true;
          };

          const entryHasPlayable = (e: CatalogCacheEntry): boolean => {
            if (e.status < 200 || e.status >= 300 || e.body.length <= 2) return false;
            try {
              const parsed = JSON.parse(e.body.toString('utf8')) as Record<string, unknown>;
              return Boolean(
                (Array.isArray(parsed.sources) &&
                  parsed.sources.some(
                    (s) => s && typeof s === 'object' && isValidDirectPlayable(s as Record<string, unknown>),
                  )) ||
                  (parsed.ok === true && isValidDirectPlayable(parsed)),
              );
            } catch {
              return false;
            }
          };

          let streamtapeSaveQueued = false;
          const triggerZeroLoadStreamtapeRemoteSave = (e: CatalogCacheEntry, fallbackImdb = '') => {
            if (streamtapeSaveQueued || !hasStreamtapeDiscoveryConfig()) return;
            try {
              const parsed = JSON.parse(e.body.toString('utf8')) as Record<string, unknown>;
              const rawSources: Array<Record<string, unknown>> = [];
              if (Array.isArray(parsed.sources)) {
                for (const s of parsed.sources) {
                  if (s && typeof s === 'object') rawSources.push(s as Record<string, unknown>);
                }
              } else if (typeof parsed.url === 'string' && parsed.url) {
                rawSources.push(parsed);
              }
              const directCandidates = rawSources
                .filter((s) => {
                  const u = typeof s.url === 'string' ? s.url : '';
                  const prov = String(s.provider || '').toLowerCase();
                  return (
                    /^https?:\/\//i.test(u) &&
                    !/\.m3u8(?:[?#]|$)/i.test(u) &&
                    !isStreamtapeUrl(u) &&
                    s.isYouTubeEmbed !== true &&
                    !/tapecontent\.net|googlevideo\.com|dailymotion\.com|youtube(?:-nocookie)?\.com|mxplay\.com|cloudfront\.net\/video\/[0-9a-f]{32,}\//i.test(u) &&
                    !/^(mx player|mxplayer|youtube|dailymotion|internet archive|archive_org|peertube)$/i.test(prov) &&
                    s._alive !== false &&
                    s._mismatch !== true
                  );
                })
                .slice(0, 3)
                .map((s) => ({
                  url: String(s.url),
                  headers: (s.headers && typeof s.headers === 'object' ? s.headers : {}) as Record<string, string>,
                  quality: String(s.quality || ''),
                  languages: Array.isArray(s.languages) ? s.languages.map(String) : [],
                  isHls: false,
                }));
              if (directCandidates.length === 0) return;
              const resolvedImdb =
                (typeof parsed.imdbId === 'string' && parsed.imdbId.trim()) ||
                fallbackImdb ||
                validImdbId;
              const queued = (enqueueBackgroundStreamtapeMirror as (opts: Record<string, unknown>) => boolean)({
                tmdbId: reqMeta?.tmdbId || '',
                imdbId: resolvedImdb,
                mediaType: isTv ? 'tv' : 'movie',
                season: isTv ? reqMeta?.season ?? 1 : 0,
                episode: isTv ? reqMeta?.episode ?? 1 : 0,
                title: reqMeta?.title || '',
                year: safeYear,
                candidates: directCandidates,
              });
              if (queued) {
                streamtapeSaveQueued = true;
              }
            } catch {
              // ignore
            }
          };

          // Start Streamtape fast-path immediately without sequential hasQuickStreamtapeMatch wait
          const shouldRaceStFastPath =
            isPlaybackResolveRoute &&
            !forceRefresh &&
            (hasStreamtapeDiscoveryConfig() || reqMeta?.tmdbId || validImdbId);
          const sharedStFastPromise = shouldRaceStFastPath
            ? resolveStreamtapeSources({
                tmdbId: reqMeta?.tmdbId || '',
                imdbId: validImdbId,
                title: reqMeta?.title || '',
                year: safeYear,
                mediaType: isTv ? 'tv' : 'movie',
                season: isTv ? reqMeta?.season ?? 1 : 0,
                episode: isTv ? reqMeta?.episode ?? 1 : 0,
              })
                .then((arr) =>
                  Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : [],
                )
                .catch(() => [])
            : Promise.resolve<Array<Record<string, unknown>>>([]);

          if (shouldRaceStFastPath) {
            const stDirect = await Promise.race([
              sharedStFastPromise,
              new Promise<Array<Record<string, unknown>>>((resolve) =>
                setTimeout(() => resolve([]), 1100),
              ),
            ]);
            if (stDirect.length > 0) {
              const canonMeta = canonicalPromise
                ? await Promise.race([
                    canonicalPromise,
                    new Promise<null>((resolve) => setTimeout(() => resolve(null), 900)),
                  ])
                : null;
              const stEntry = formatSourcesEntry(
                stDirect,
                'streamtape',
                canonMeta?.imdbId || validImdbId,
                canonMeta?.runtimeSec || 0,
              );
              boundedMapSet(PLAYBACK_CACHE, cacheKey, stEntry, 100);
              return stEntry;
            }
          }

          const fetchJsonUpstream = async (
            pathSuffix: string,
            payloadObj: Record<string, unknown>,
            timeoutMs = 24000,
          ): Promise<{ status: number; ok: boolean; ct: string; buf: Buffer } | null> => {
            if (!UPSTREAM_API) return null;
            const subCtrl = new AbortController();
            const subTimer = setTimeout(() => subCtrl.abort(), timeoutMs);
            try {
              const r = await fetch(`${UPSTREAM_API}${pathSuffix}`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Accept: 'application/json',
                },
                body: JSON.stringify(payloadObj),
                signal: subCtrl.signal,
              });
              const rawBuf = Buffer.from(await r.arrayBuffer());
              const ct = r.headers.get('content-type') || 'application/json; charset=utf-8';
              return { status: r.status, ok: r.ok, ct, buf: sanitizeJsonBuffer(rawBuf, ct) };
            } catch {
              return null;
            } finally {
              clearTimeout(subTimer);
            }
          };

          const resolveUpstreamPrimary = async (): Promise<CatalogCacheEntry> => {
            let upEntry: CatalogCacheEntry = {
              status: 502,
              contentType: 'application/json; charset=utf-8',
              body: Buffer.from('{"ok":false,"status":"unavailable","sources":[]}', 'utf8'),
              ts: Date.now(),
            };

            if (isTmdbRoute || isPlaybackResolveRoute) {
              const extractSourcesFromJson = (obj: Record<string, unknown>): Array<Record<string, unknown>> => {
                const out: Array<Record<string, unknown>> = [];
                if (Array.isArray(obj.sources)) {
                  for (const s of obj.sources) {
                    if (s && typeof s === 'object') out.push(s as Record<string, unknown>);
                  }
                }
                if (typeof obj.url === 'string' && obj.url.trim()) {
                  out.push({
                    url: obj.url.trim(),
                    provider: obj.provider || 'FlixBox',
                    quality: obj.quality || '1080p',
                    languages: Array.isArray(obj.languages) ? obj.languages : [],
                    headers: obj.headers && typeof obj.headers === 'object' ? obj.headers : {},
                    contentType: obj.contentType || '',
                    description: obj.description || '',
                    _alive: true,
                    verified: true,
                  });
                }
                return out;
              };

              const buildCombinedUpstreamEntry = async (
                sourcesList: Array<Record<string, unknown>>,
                resolvedImdb: string,
              ): Promise<CatalogCacheEntry> => {
                const combinedPayload = {
                  ok: true,
                  status: 'ready',
                  ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                  ...(resolvedImdb ? { imdbId: resolvedImdb } : {}),
                  type: isTv ? 'tv' : 'movie',
                  season: isTv ? reqMeta?.season ?? 1 : 0,
                  episode: isTv ? reqMeta?.episode ?? 1 : 0,
                  sources: sourcesList,
                };
                const rawCombined = Buffer.from(JSON.stringify(combinedPayload), 'utf8');
                const enriched = await enrichPlaybackBuffer(
                  rawCombined,
                  'application/json; charset=utf-8',
                  { ...(reqMeta || { title: '' }), ...(resolvedImdb ? { imdbId: resolvedImdb } : {}) },
                );
                return {
                  status: 200,
                  contentType: 'application/json; charset=utf-8',
                  body: enriched,
                  ts: Date.now(),
                };
              };

              let initialImdbId = validImdbId;
              if (!initialImdbId && reqMeta?.tmdbId) {
                const tmdbCacheKey = `${isTv ? 'tv' : 'movie'}:${reqMeta.tmdbId}`;
                const cachedImdb = TMDB_TO_IMDB_CACHE.get(tmdbCacheKey);
                if (cachedImdb && Date.now() - cachedImdb.ts < 24 * 60 * 60 * 1000) {
                  initialImdbId = cachedImdb.imdbId;
                }
              }

              const addonPromise =
                reqMeta?.tmdbId || initialImdbId
                  ? fetchJsonUpstream(
                      '/api/playback/addon',
                      {
                        itemId: reqMeta?.tmdbId || initialImdbId,
                        ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                        ...(initialImdbId ? { imdbId: initialImdbId } : {}),
                        type: isTv ? 'series' : 'movie',
                        ...(isTv ? { season: reqMeta?.season ?? 1, episode: reqMeta?.episode ?? 1 } : {}),
                        ...(reqMeta?.title ? { title: reqMeta.title } : {}),
                        ...(safeYear ? { year: safeYear } : {}),
                        ...(forceRefresh ? { forceRefresh: true } : {}),
                      },
                      18000,
                    )
                  : Promise.resolve(null);

              let resolvedImdbForRace = initialImdbId;
              const imdbSourcesPromise = (async () => {
                let targetImdb = initialImdbId;
                if (!targetImdb && reqMeta?.tmdbId) {
                  try {
                    const found = await Promise.race([
                      resolveImdbId(reqMeta.tmdbId, isTv ? 'tv' : 'movie'),
                      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2200)),
                    ]);
                    if (typeof found === 'string' && /^tt\d{5,12}$/.test(found.trim())) {
                      targetImdb = found.trim();
                      resolvedImdbForRace = targetImdb;
                      boundedMapSet(
                        TMDB_TO_IMDB_CACHE,
                        `${isTv ? 'tv' : 'movie'}:${reqMeta.tmdbId}`,
                        { imdbId: targetImdb, ts: Date.now() },
                        500,
                      );
                    }
                  } catch {
                    // ignore
                  }
                }
                if (!targetImdb) return null;
                return fetchJsonUpstream(
                  '/api/playback/imdb/sources',
                  {
                    ...parsedBody,
                    imdbId: targetImdb,
                    ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                    type: isTv ? 'tv' : 'movie',
                    ...(isTv ? { season: reqMeta?.season ?? 1, episode: reqMeta?.episode ?? 1 } : {}),
                  },
                  18000,
                );
              })();

              const parseUpstreamSources = (
                resObj: { status: number; ok: boolean; ct: string; buf: Buffer } | null,
              ): { sources: Array<Record<string, unknown>>; imdbId: string; status: number } => {
                if (!resObj) return { sources: [], imdbId: '', status: 502 };
                try {
                  const j = JSON.parse(resObj.buf.toString('utf8')) as Record<string, unknown>;
                  const rImdb =
                    typeof j.imdbId === 'string' && /^tt\d{5,12}$/.test(j.imdbId.trim())
                      ? j.imdbId.trim()
                      : '';
                  return {
                    sources: resObj.ok ? extractSourcesFromJson(j) : [],
                    imdbId: rImdb,
                    status: resObj.status,
                  };
                } catch {
                  return { sources: [], imdbId: '', status: resObj.status };
                }
              };

              const fastUpstreamWin = await Promise.any<{
                sources: Array<Record<string, unknown>>;
                imdbId: string;
              }>([
                imdbSourcesPromise.then((r) => {
                  const parsed = parseUpstreamSources(r);
                  if (!parsed.sources.length) throw new Error('imdb_empty');
                  return { sources: parsed.sources, imdbId: parsed.imdbId || resolvedImdbForRace };
                }),
                addonPromise.then((r) => {
                  const parsed = parseUpstreamSources(r);
                  if (parsed.imdbId && reqMeta?.tmdbId && !resolvedImdbForRace) {
                    resolvedImdbForRace = parsed.imdbId;
                    boundedMapSet(
                      TMDB_TO_IMDB_CACHE,
                      `${isTv ? 'tv' : 'movie'}:${reqMeta.tmdbId}`,
                      { imdbId: parsed.imdbId, ts: Date.now() },
                      500,
                    );
                  }
                  if (!parsed.sources.length) throw new Error('addon_empty');
                  return { sources: parsed.sources, imdbId: parsed.imdbId || resolvedImdbForRace };
                }),
              ]).catch(() => null);

              if (fastUpstreamWin) {
                upEntry = await buildCombinedUpstreamEntry(
                  fastUpstreamWin.sources,
                  fastUpstreamWin.imdbId,
                );
              } else {
                const addonRes = await addonPromise;
                const parsedAddon = parseUpstreamSources(addonRes);
                if (parsedAddon.imdbId && !resolvedImdbForRace) {
                  if (reqMeta?.tmdbId) {
                    boundedMapSet(
                      TMDB_TO_IMDB_CACHE,
                      `${isTv ? 'tv' : 'movie'}:${reqMeta.tmdbId}`,
                      { imdbId: parsedAddon.imdbId, ts: Date.now() },
                      500,
                    );
                  }
                  const retryImdb = await fetchJsonUpstream(
                    '/api/playback/imdb/sources',
                    {
                      imdbId: parsedAddon.imdbId,
                      ...(reqMeta?.tmdbId ? { tmdbId: reqMeta.tmdbId } : {}),
                      type: isTv ? 'tv' : 'movie',
                      ...(isTv ? { season: reqMeta?.season ?? 1, episode: reqMeta?.episode ?? 1 } : {}),
                      ...(reqMeta?.title ? { title: reqMeta.title } : {}),
                      ...(safeYear ? { year: safeYear } : {}),
                    },
                    14000,
                  );
                  const parsedRetry = parseUpstreamSources(retryImdb);
                  if (parsedRetry.sources.length > 0) {
                    upEntry = await buildCombinedUpstreamEntry(
                      parsedRetry.sources,
                      parsedAddon.imdbId,
                    );
                  }
                }
              }
            } else if (UPSTREAM_API) {
              const targetUrl = `${UPSTREAM_API}${req.originalUrl}`;
              let upstream: globalThis.Response | null = null;
              try {
                upstream = await fetch(targetUrl, {
                  method: 'POST',
                  headers,
                  body: bodyBuf.length > 0 ? (bodyBuf as unknown as BodyInit) : undefined,
                  signal: controller.signal,
                });
              } catch {
                upstream = null;
              }
              if (upstream) {
                const rawBuf = Buffer.from(await upstream.arrayBuffer());
                const ct = upstream.headers.get('content-type') || 'application/json; charset=utf-8';
                const sanitized = sanitizeJsonBuffer(rawBuf, ct);
                const buf = upstream.ok ? await enrichPlaybackBuffer(sanitized, ct, reqMeta) : sanitized;
                upEntry = {
                  status: upstream.status,
                  contentType: ct,
                  body: buf,
                  ts: Date.now(),
                };
              }
            }
            return upEntry;
          };

          // STEP 3: Not in Cache & not on Streamtape -> RACE ALL PROVIDERS IN PURE PARALLEL WITH ZERO HOLDS!
          const upstreamPromise = resolveUpstreamPrimary();

          let entry: CatalogCacheEntry;
          if (!isPlaybackResolveRoute || !reqMeta?.title) {
            entry = await upstreamPromise;
          } else {
            const mediaArgs = {
              title: reqMeta.title,
              originalTitle: reqMeta.originalTitle || '',
              year: safeYear,
              runtimeSec: reqMeta.runtimeSec || 0,
              originalLanguage: reqMeta.originalLanguage || '',
              originCountries: reqMeta.originCountries || [],
              mediaType: isTv ? 'tv' : 'movie',
              season: isTv ? reqMeta.season ?? 1 : 0,
              episode: isTv ? reqMeta.episode ?? 1 : 0,
            };
            const mxPromise = resolveMxPlayerSources(mediaArgs)
              .then((arr) => (Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : []))
              .catch(() => []);
            const dmPromise = (resolveDailymotionSources as (opts: Record<string, unknown>) => Promise<unknown>)(mediaArgs)
              .then((arr) => (Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : []))
              .catch(() => []);
            const ytPromise = resolveYouTubeSources(mediaArgs)
              .then((arr) => (Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : []))
              .catch(() => []);
            const archivePromise = (resolveArchiveOrgSources as (opts: Record<string, unknown>) => Promise<unknown>)(mediaArgs)
              .then((arr) => (Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : []))
              .catch(() => []);
            const ptPromise = !isTv
              ? (resolvePeerTubeSources as (opts: Record<string, unknown>) => Promise<unknown>)(mediaArgs)
                  .then((arr) => (Array.isArray(arr) ? (arr as unknown as Array<Record<string, unknown>>) : []))
                  .catch(() => [])
              : Promise.resolve([] as Array<Record<string, unknown>>);

            const resolvedCanon = canonicalPromise
              ? await Promise.race([
                  canonicalPromise,
                  new Promise<null>((resolve) => setTimeout(() => resolve(null), 750)),
                ])
              : null;
            const canonImdb = resolvedCanon?.imdbId || validImdbId;
            const canonRuntime = resolvedCanon?.runtimeSec || reqMeta?.runtimeSec || 0;

            const firstWin = await Promise.any<CatalogCacheEntry>([
              upstreamPromise.then((e) => {
                if (!entryHasPlayable(e)) throw new Error('upstream_empty');
                return e;
              }),
              mxPromise.then((list) => {
                if (!list.length) throw new Error('mx_empty');
                return formatSourcesEntry(list, 'MX Player', canonImdb, canonRuntime);
              }),
              dmPromise.then((list) => {
                if (!list.length) throw new Error('dm_empty');
                return formatSourcesEntry(list, 'Dailymotion', canonImdb, canonRuntime);
              }),
              ytPromise.then((list) => {
                if (!list.length) throw new Error('yt_empty');
                return formatSourcesEntry(list, 'FlixBox Direct', canonImdb, canonRuntime);
              }),
              archivePromise.then((list) => {
                if (!list.length) throw new Error('archive_empty');
                return formatSourcesEntry(list, 'Archive.org', canonImdb, canonRuntime);
              }),
              ptPromise.then((list) => {
                if (!list.length) throw new Error('peertube_empty');
                return formatSourcesEntry(list, 'PeerTube', canonImdb, canonRuntime);
              }),
            ]).catch(() => null);

            if (firstWin) {
              entry = firstWin;
              void Promise.allSettled([upstreamPromise, mxPromise, dmPromise, ytPromise, archivePromise, ptPromise]).then(
                ([upRes, mxRes, dmRes, ytRes, arRes, ptRes]) => {
                  try {
                    const base = JSON.parse(firstWin.body.toString('utf8')) as Record<string, unknown>;
                    const merged: Array<Record<string, unknown>> = [];
                    const seen = new Set<string>();
                    const addSrc = (s: unknown) => {
                      if (!s || typeof s !== 'object') return;
                      const rec = s as Record<string, unknown>;
                      const u = typeof rec.url === 'string' ? rec.url.trim() : '';
                      if (
                        !u ||
                        seen.has(u) ||
                        rec._alive === false ||
                        rec._mismatch === true ||
                        isDisallowedYouTubeOrInfoSource(rec, false)
                      ) {
                        return;
                      }
                      seen.add(u);
                      merged.push(scrubYouTubeLabelsFromSource({ ...rec }));
                    };
                    if (Array.isArray(base.sources)) base.sources.forEach(addSrc);
                    if (upRes.status === 'fulfilled' && entryHasPlayable(upRes.value)) {
                      const upJson = JSON.parse(upRes.value.body.toString('utf8')) as Record<string, unknown>;
                      if (Array.isArray(upJson.sources)) upJson.sources.forEach(addSrc);
                      else if (typeof upJson.url === 'string') addSrc(upJson);
                    }
                    if (mxRes.status === 'fulfilled') mxRes.value.forEach(addSrc);
                    if (dmRes.status === 'fulfilled') dmRes.value.forEach(addSrc);
                    if (ytRes.status === 'fulfilled') ytRes.value.forEach(addSrc);
                    if (arRes.status === 'fulfilled') arRes.value.forEach(addSrc);
                    if (ptRes.status === 'fulfilled') ptRes.value.forEach(addSrc);
                    if (merged.length > 0 && isSourcesLikeEndpoint) {
                      base.sources = sortSourcesHindiFirst(merged);
                      const updatedEntry: CatalogCacheEntry = {
                        status: 200,
                        contentType: 'application/json; charset=utf-8',
                        body: Buffer.from(JSON.stringify(base), 'utf8'),
                        ts: Date.now(),
                      };
                      boundedMapSet(PLAYBACK_CACHE, cacheKey, updatedEntry, 100);
                      triggerZeroLoadStreamtapeRemoteSave(updatedEntry);
                    }
                  } catch {
                    // ignore
                  }
                },
              );
            } else {
              entry = await upstreamPromise;
            }
          }

          if (entryHasPlayable(entry)) {
            try {
              const parsed = JSON.parse(entry.body.toString('utf8')) as Record<string, unknown>;
              const hasUserScoped =
                Array.isArray(parsed.sources) &&
                parsed.sources.some((s) => {
                  if (!s || typeof s !== 'object') return false;
                  const rec = s as Record<string, unknown>;
                  return (
                    rec.userScoped === true ||
                    (typeof rec.url === 'string' && rec.url.includes('/api/cloudstream/hls/'))
                  );
                });
              if (parsed.status !== 'processing' && !hasUserScoped) {
                boundedMapSet(PLAYBACK_CACHE, cacheKey, entry, 100);
              }
            } catch {
              // ignore
            }
            triggerZeroLoadStreamtapeRemoteSave(entry);
          }

          return entry;
        } finally {
          clearTimeout(timer);
          INFLIGHT_PLAYBACK.delete(cacheKey);
        }
      })();

      INFLIGHT_PLAYBACK.set(cacheKey, p);
      try {
        const entry = await p;
        res.status(entry.status);
        res.setHeader('Content-Type', entry.contentType);
        res.setHeader('X-Cache', 'MISS');
        res.send(entry.body);
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Upstream playback proxy error',
        });
      }
    },
  );

  // 5. Fallback handler for any unmatched /api routes
  app.use(
    '/api',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req: Request, res: Response) => {
      if (!UPSTREAM_API) {
        res.status(404).json({ ok: false, error: 'api_route_not_found' });
        return;
      }
      try {
        const targetUrl = `${UPSTREAM_API}${req.originalUrl}`;
        const headers: Record<string, string> = {};
        if (typeof req.headers['content-type'] === 'string') {
          headers['Content-Type'] = req.headers['content-type'];
        }
        if (typeof req.headers.accept === 'string') {
          headers.Accept = req.headers.accept;
        }
        const hasBody =
          req.method !== 'GET' &&
          req.method !== 'HEAD' &&
          Buffer.isBuffer(req.body) &&
          req.body.length > 0;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 24000);
        try {
          const upstream = await fetch(targetUrl, {
            method: req.method,
            headers,
            body: hasBody ? (req.body as unknown as BodyInit) : undefined,
            signal: controller.signal,
          });
          const rawBuf = Buffer.from(await upstream.arrayBuffer());
          const ct = upstream.headers.get('content-type') || '';
          const buf = sanitizeJsonBuffer(rawBuf, ct);
          res.status(upstream.status);
          if (ct) res.setHeader('Content-Type', ct);
          res.send(buf);
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        res.status(502).json({
          error: err instanceof Error ? err.message : 'Upstream proxy error',
        });
      }
    },
  );

  return app;
}
