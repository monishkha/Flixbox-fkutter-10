import {
  CatalogItem,
  getImdbId,
  getTmdbId,
  LiveChannel,
  parseCatalogItem,
  SeriesEpisode,
} from '../types/catalog';
import { isCapacitorNative } from './nativePlayer';

const CONFIGURED_API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/+$/, '');
const UPSTREAM_DIRECT_API = CONFIGURED_API_BASE || '/api';

function createTimeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => {
    try {
      ctrl.abort(new DOMException('TimeoutError', 'TimeoutError'));
    } catch {
      ctrl.abort();
    }
  }, ms);
  if (typeof timer === 'object' && timer && 'unref' in timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return ctrl.signal;
}

function mergeAbortSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b]);
  }
  const ctrl = new AbortController();
  const forward = (src: AbortSignal) => {
    if (!ctrl.signal.aborted) {
      ctrl.abort(src.reason);
    }
  };
  if (a.aborted) {
    forward(a);
    return ctrl.signal;
  }
  if (b.aborted) {
    forward(b);
    return ctrl.signal;
  }
  a.addEventListener('abort', () => forward(a), { once: true });
  b.addEventListener('abort', () => forward(b), { once: true });
  return ctrl.signal;
}

const API_BASE = (() => {
  const isNative = isCapacitorNative();
  const winProto = typeof window !== 'undefined' ? window.location?.protocol || '' : '';
  const winOrigin = typeof window !== 'undefined' ? window.location?.origin || '' : '';
  const isHostedWeb = typeof window !== 'undefined' && !isNative && /^https?:$/i.test(winProto);

  // In hosted browser mode (same-origin unified Vite/Express server), NEVER let an external or
  // insecure VITE_API_BASE_URL (e.g. http://80.96.108.239:9090) hijack browser /api requests.
  if (isHostedWeb) {
    if (CONFIGURED_API_BASE.startsWith('/')) {
      return CONFIGURED_API_BASE || '/api';
    }
    if (CONFIGURED_API_BASE.startsWith('http://') || CONFIGURED_API_BASE.startsWith('https://')) {
      try {
        const parsed = new URL(CONFIGURED_API_BASE);
        if (parsed.origin === winOrigin) {
          return !parsed.pathname || parsed.pathname === '/'
            ? `${parsed.origin}/api`
            : CONFIGURED_API_BASE;
        }
      } catch {
        // fall through to same-origin /api
      }
    }
    return '/api';
  }

  if (CONFIGURED_API_BASE.startsWith('http://') || CONFIGURED_API_BASE.startsWith('https://')) {
    try {
      const parsed = new URL(CONFIGURED_API_BASE);
      if (!parsed.pathname || parsed.pathname === '/') {
        return `${parsed.origin}/api`;
      }
    } catch {
      // fall through
    }
    return CONFIGURED_API_BASE;
  }
  return isNative ? UPSTREAM_DIRECT_API : CONFIGURED_API_BASE || '/api';
})();
const BACKEND_ORIGIN = (() => {
  if (API_BASE.startsWith('http://') || API_BASE.startsWith('https://')) {
    try {
      return new URL(API_BASE).origin;
    } catch {
      return '';
    }
  }
  return '';
})();

export function isBackendProxyUrl(url: string): boolean {
  const trimmed = url.trim();
  return (
    trimmed.startsWith('/api/') ||
    Boolean(BACKEND_ORIGIN && trimmed.startsWith(`${BACKEND_ORIGIN}/api/`))
  );
}

export function resolveBackendApiUrl(urlOrPath: string): string {
  const trimmed = urlOrPath.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith('/api/') && BACKEND_ORIGIN) {
    return `${BACKEND_ORIGIN}${trimmed}`;
  }
  return trimmed;
}
let worldRegionMode = false;

const GLOBAL_BRANDS = new Set([
  'apple',
  'aha',
]);

/* -------------------------------------------------------------------------- */
/* Fast In-Memory + Persistent LocalStorage SWR Cache + Request Deduplication */
/* -------------------------------------------------------------------------- */
interface CacheEntry<T = unknown> {
  ts: number;
  data: T;
}

const MEMORY_CACHE = new Map<string, CacheEntry>();
const INFLIGHT_MAP = new Map<string, Promise<unknown>>();
const STORAGE_PREFIX = 'flixbox_api_v12:';
const FRESH_TTL_MS = 60 * 60 * 1000; // 60 min fresh (zero redundant network reloads)
const STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hr stale-while-revalidate

function getPersistentStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // ignore private-mode storage error
  }
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // ignore
  }
  return null;
}

// Immediately purge stale pre-v11 cached catalogues
(() => {
  const storage = getPersistentStorage();
  if (!storage) return;
  try {
    const staleKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (
        k &&
        (k.startsWith('flixbox_api_v11:') ||
          k.startsWith('flixbox_api_v10:') ||
          k.startsWith('flixbox_api_v9:') ||
          k.startsWith('flixbox_api_v8:') ||
          k.startsWith('flixbox_api_v7:') ||
          k.startsWith('flixbox_api_v6:'))
      ) {
        staleKeys.push(k);
      }
    }
    for (const k of staleKeys) storage.removeItem(k);
  } catch {
    // ignore
  }
})();

function pruneOldCacheEntries(storage: Storage, removeCount = 12): void {
  try {
    const entries: Array<{ key: string; ts: number }> = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (!k) continue;
      if (
        k.startsWith('flixbox_api_v6:') ||
        k.startsWith('flixbox_api_v7:') ||
        k.startsWith('flixbox_api_v8:') ||
        k.startsWith('flixbox_api_v9:') ||
        k.startsWith('flixbox_api_v10:') ||
        k.startsWith('flixbox_api_v11:')
      ) {
        storage.removeItem(k);
        continue;
      }
      if (!k.startsWith(STORAGE_PREFIX)) continue;
      let ts = 0;
      try {
        const raw = storage.getItem(k);
        if (raw) {
          const parsed = JSON.parse(raw) as { ts?: number };
          if (typeof parsed?.ts === 'number') ts = parsed.ts;
        }
      } catch {
        ts = 0;
      }
      entries.push({ key: k, ts });
    }
    entries.sort((a, b) => a.ts - b.ts);
    for (let i = 0; i < Math.min(removeCount, entries.length); i++) {
      storage.removeItem(entries[i].key);
    }
  } catch {
    // ignore pruning errors
  }
}

function isEmptyCachedPayload(payload: unknown): boolean {
  if (payload == null) return true;
  if (Array.isArray(payload)) return payload.length === 0;
  if (typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.error === 'string' && obj.error.length > 0) return true;
    if (obj.rateLimited === true) return true;
    if (Array.isArray(obj.data)) return obj.data.length === 0;
    if (Array.isArray(obj.items)) return obj.items.length === 0;
    if (Array.isArray(obj.results)) return obj.results.length === 0;
    if (Array.isArray(obj.channels)) return obj.channels.length === 0;
  }
  return false;
}

function readCache<T>(key: string): { data: T; fresh: boolean } | null {
  const now = Date.now();
  const mem = MEMORY_CACHE.get(key);
  if (mem) {
    if (isEmptyCachedPayload(mem.data)) {
      MEMORY_CACHE.delete(key);
    } else {
      const age = now - mem.ts;
      if (age <= STALE_TTL_MS) {
        return { data: mem.data as T, fresh: age <= FRESH_TTL_MS };
      }
      MEMORY_CACHE.delete(key);
    }
  }

  const storage = getPersistentStorage();
  if (!storage) return null;

  try {
    const raw = storage.getItem(STORAGE_PREFIX + key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CacheEntry<T>;
    if (!parsed || typeof parsed.ts !== 'number') return null;
    if (isEmptyCachedPayload(parsed.data)) {
      storage.removeItem(STORAGE_PREFIX + key);
      return null;
    }
    const age = now - parsed.ts;
    if (age > STALE_TTL_MS) {
      storage.removeItem(STORAGE_PREFIX + key);
      return null;
    }
    MEMORY_CACHE.set(key, parsed);
    return { data: parsed.data, fresh: age <= FRESH_TTL_MS };
  } catch {
    return null;
  }
}

function isUrlCacheFresh(url: string): boolean {
  const cached = readCache<unknown>(url);
  return Boolean(cached && cached.fresh);
}

function writeCache<T>(key: string, data: T): void {
  if (isEmptyCachedPayload(data)) return;
  const entry: CacheEntry<T> = { ts: Date.now(), data };
  MEMORY_CACHE.set(key, entry);
  const storage = getPersistentStorage();
  if (!storage) return;
  try {
    const serialized = JSON.stringify(entry);
    if (serialized.length >= 600_000) return;
    try {
      storage.setItem(STORAGE_PREFIX + key, serialized);
    } catch {
      pruneOldCacheEntries(storage, 14);
      storage.setItem(STORAGE_PREFIX + key, serialized);
    }
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function setWorldRegionMode(world: boolean): void {
  worldRegionMode = world;
}

function buildUrl(
  path: string,
  params?: Record<string, string | number | undefined>,
  worldRegionOverride?: boolean,
): string {
  const query = new URLSearchParams();
  const cleanParams: Record<string, string> = {};

  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') {
        cleanParams[k] = String(v);
      }
    }
  }

  if (path.startsWith('/catalog/')) {
    const useWorld = worldRegionOverride ?? worldRegionMode;
    const brand = (cleanParams.brand ?? '').toLowerCase();
    const isGlobalBrand = GLOBAL_BRANDS.has(brand);

    if (useWorld) {
      delete cleanParams.language;
      cleanParams.region = 'WORLD';
    } else if (isGlobalBrand) {
      delete cleanParams.language;
      cleanParams.region = brand === 'aha' ? 'IN' : 'WORLD';
    } else {
      cleanParams.region = 'IN';
    }
  }

  for (const [k, v] of Object.entries(cleanParams)) {
    query.set(k, v);
  }

  const qs = query.toString();
  return `${API_BASE}${path}${qs ? `?${qs}` : ''}`;
}

async function fetchFreshJson<T>(
  url: string,
  cacheKey: string,
  bypassHttpCache = false,
): Promise<T> {
  const inflightKey = bypassHttpCache ? `fresh:${cacheKey}` : cacheKey;
  const existing = INFLIGHT_MAP.get(inflightKey);
  if (existing) return existing as Promise<T>;

  const isCategoryAllUrl =
    url.includes('/catalog/category') && /(?:[?&]tab=All(?:&|$))/i.test(url);

  const p = (async () => {
    let lastStatus = 0;
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, {
          credentials: 'include',
          cache: bypassHttpCache || attempt > 0 ? 'no-store' : 'default',
          signal: createTimeoutSignal(16000),
          headers: {
            Accept: 'application/json',
            'X-Requested-With': 'FlixBox',
            'X-Flixbox-Session': CLIENT_SESSION_ID,
          },
        });
        lastStatus = res.status;
        if ((res.status === 429 || res.status >= 502) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
          continue;
        }
        if (!res.ok) {
          throw new Error(`API HTTP ${res.status}: ${url}`);
        }
        const json = (await res.json()) as T;
        const rec =
          json && typeof json === 'object' ? (json as Record<string, unknown>) : null;
        const isEmptyRateLimited =
          Boolean(rec && rec.rateLimited === true) &&
          (!Array.isArray(rec?.data) || rec.data.length === 0);
        const isUnexpectedEmptyAll =
          isCategoryAllUrl && extractItems(json).length === 0;
        if ((isEmptyRateLimited || isUnexpectedEmptyAll) && attempt < 2) {
          await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
          continue;
        }
        if (!isEmptyCachedPayload(json)) {
          writeCache(cacheKey, json);
        }
        return json;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 450 * (attempt + 1)));
          continue;
        }
      }
    }
    if (lastErr instanceof Error) throw lastErr;
    throw new Error(`API HTTP ${lastStatus}: ${url}`);
  })().finally(() => {
    INFLIGHT_MAP.delete(inflightKey);
  });

  INFLIGHT_MAP.set(inflightKey, p);
  return p;
}

async function apiGet<T = unknown>(
  path: string,
  params?: Record<string, string | number | undefined>,
  worldRegionOverride?: boolean,
  forceRefresh = false,
): Promise<T> {
  const url = buildUrl(path, params, worldRegionOverride);
  const cacheKey = url;
  if (!forceRefresh) {
    const cached = readCache<T>(cacheKey);

    if (cached) {
      if (!cached.fresh) {
        // Stale-while-revalidate quietly in background
        void fetchFreshJson<T>(url, cacheKey).catch(() => {});
      }
      return cached.data;
    }
  }

  return fetchFreshJson<T>(url, cacheKey, forceRefresh);
}

const CLIENT_SESSION_STORAGE_KEY = 'flixbox_user_sid_v1';
const CLIENT_SESSION_ID = (() => {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(CLIENT_SESSION_STORAGE_KEY) || '';
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(saved)) {
        return saved.toLowerCase();
      }
      const created =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().toLowerCase()
          : '';
      if (created) {
        window.localStorage.setItem(CLIENT_SESSION_STORAGE_KEY, created);
        return created;
      }
    }
  } catch {
    // ignore storage restriction
  }
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().toLowerCase()
    : '00000000-0000-4000-8000-000000000001';
})();

async function apiPost<T = unknown>(
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const timeoutSignal = createTimeoutSignal(60000);
  const combinedSignal = signal
    ? mergeAbortSignals(signal, timeoutSignal)
    : timeoutSignal;

  const res = await fetch(`${API_BASE}${path}`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Requested-With': 'FlixBox',
      'X-Flixbox-Session': CLIENT_SESSION_ID,
    },
    body: JSON.stringify(body),
    signal: combinedSignal,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      data && typeof data === 'object' && 'error' in data
        ? String((data as Record<string, unknown>).error)
        : `API HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return data as T;
}

function extractItems(payload: unknown): CatalogItem[] {
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? ((payload as Record<string, unknown>).data ??
        (payload as Record<string, unknown>).items ??
        (payload as Record<string, unknown>).results ??
        [])
      : [];

  if (!Array.isArray(list)) return [];
  return list
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((entry) => parseCatalogItem(entry))
    .filter((item) => {
      const y = Number(String(item.year || '').slice(0, 4));
      return !Number.isFinite(y) || y === 0 || y >= 2000;
    });
}

export function peekCachedBrowse(
  type: 'movie' | 'series',
  apiBrand: string,
  tab = 'All',
  limit = 0,
  worldRegion?: boolean,
): CatalogItem[] | null {
  const params: Record<string, string | number | undefined> = {
    type,
    brand: apiBrand || 'all',
    tab: tab || 'All',
  };
  if (limit > 0) params.limit = limit;
  const url = buildUrl('/catalog/category', params, worldRegion);
  const cached = readCache<unknown>(url);
  if (!cached) return null;
  const items = extractItems(cached.data);
  return limit > 0 ? items.slice(0, limit) : items;
}

export function peekCachedLanguage(
  type: 'movie' | 'series',
  brand: string,
  language: string,
): CatalogItem[] | null {
  const url = buildUrl(
    '/catalog/category',
    {
      type,
      brand: brand || 'all',
      tab: 'All',
      language,
    },
    false,
  );
  const cached = readCache<unknown>(url);
  if (!cached) return null;
  return extractItems(cached.data);
}

export async function loadDashboardCategories(apiBrand: string): Promise<string[]> {
  try {
    const res = await apiGet<unknown>('/catalog/categories', {
      brand: apiBrand || 'none',
    });
    const list = Array.isArray(res)
      ? res
      : res && typeof res === 'object' && Array.isArray((res as Record<string, unknown>).data)
        ? ((res as Record<string, unknown>).data as unknown[])
        : [];
    const seen = new Set<string>();
    const names: string[] = [];
    for (const entry of list) {
      const label =
        typeof entry === 'string'
          ? entry
          : entry && typeof entry === 'object'
            ? String(
                (entry as Record<string, unknown>).name ??
                  (entry as Record<string, unknown>).label ??
                  '',
              )
            : '';
      if (label && !seen.has(label.toLowerCase())) {
        seen.add(label.toLowerCase());
        names.push(label);
      }
    }
    return names.length > 0 ? names : ['All'];
  } catch {
    return ['All'];
  }
}

export async function loadBrowseData(
  type: 'movie' | 'series',
  apiBrand: string,
  tab = 'All',
  limit = 0,
  worldRegion?: boolean,
  forceRefresh = false,
): Promise<CatalogItem[]> {
  const params: Record<string, string | number | undefined> = {
    type,
    brand: apiBrand || 'all',
    tab: tab || 'All',
  };
  if (limit > 0) {
    params.limit = limit;
  }
  const data = await apiGet<unknown>('/catalog/category', params, worldRegion, forceRefresh);
  const items = extractItems(data);
  return limit > 0 ? items.slice(0, limit) : items;
}

export async function loadLanguageData(
  type: 'movie' | 'series',
  brand: string,
  language: string,
  forceRefresh = false,
): Promise<CatalogItem[]> {
  const data = await apiGet<unknown>(
    '/catalog/category',
    {
      type,
      brand: brand || 'all',
      tab: 'All',
      language,
    },
    false,
    forceRefresh,
  );
  return extractItems(data);
}

export async function loadBrandLanguageMerged(
  apiBrand: string,
  langCode: string,
): Promise<CatalogItem[]> {
  if (langCode === 'all') {
    const [m, s] = await Promise.all([
      loadBrowseData('movie', apiBrand, 'All', 0).catch(() => []),
      loadBrowseData('series', apiBrand, 'All', 0).catch(() => []),
    ]);
    return [...m, ...s];
  }
  const [m, s] = await Promise.all([
    loadLanguageData('movie', apiBrand, langCode).catch(() => []),
    loadLanguageData('series', apiBrand, langCode).catch(() => []),
  ]);
  return [...m, ...s];
}

export const ALL_OTT_BRANDS = [
  'netflix',
  'prime',
  'jiohotstar',
  'zee5',
  'apple',
  'sonyliv',
  'aha',
] as const;

export function peekCachedOttIndia(
  type: 'movie' | 'series',
  apiBrand: string,
): CatalogItem[] | null {
  const brand = apiBrand || 'all';
  const hi = peekCachedLanguage(type, brand, 'hi') ?? [];
  const te = peekCachedLanguage(type, brand, 'te') ?? [];
  const ta = peekCachedLanguage(type, brand, 'ta') ?? [];
  const ml = peekCachedLanguage(type, brand, 'ml') ?? [];
  const combined = [...hi, ...ta, ...te, ...ml];
  if (combined.length === 0) return null;
  const seen = new Set<string>();
  return combined.filter((item) => {
    const k = `${item.type}:${getTmdbId(item) || item.id || item.title.toLowerCase()}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export async function loadOttIndiaCatalog(
  type: 'movie' | 'series',
  apiBrand: string,
  onProgress?: (items: CatalogItem[]) => void,
  forceRefresh = false,
): Promise<CatalogItem[]> {
  const brand = apiBrand || 'all';
  const dedupe = (list: CatalogItem[]) => {
    const seen = new Set<string>();
    return list.filter((item) => {
      const k = `${item.type}:${getTmdbId(item) || item.id || item.title.toLowerCase()}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };

  // Run just 2 fast requests in parallel: Hindi + All Indian Languages (TMDB IN All already returns hi|te|ta|ml|kn|en!)
  const [hiItems, allIndiaItems] = await Promise.all([
    loadLanguageData(type, brand, 'hi', forceRefresh)
      .then((res) => {
        if (res.length > 0 && onProgress) onProgress(res);
        return res;
      })
      .catch(() => [] as CatalogItem[]),
    loadBrowseData(type, brand, 'All', 0, false, forceRefresh)
      .then((res) => {
        if (res.length > 0 && onProgress) onProgress(res);
        return res;
      })
      .catch(() => [] as CatalogItem[]),
  ]);

  const combined = dedupe([...hiItems, ...allIndiaItems]);
  if (combined.length >= 16) return combined;

  const extra = await Promise.all(
    ['te', 'ta', 'ml'].map((l) => loadLanguageData(type, brand, l, forceRefresh).catch(() => [])),
  );
  return dedupe([...combined, ...extra.flat()]);
}

export async function loadAllIndianLanguages(apiBrand: string): Promise<CatalogItem[]> {
  const langs = ['hi', 'te', 'ta', 'ml'];
  const brand = apiBrand || 'none';
  const requests = langs.flatMap((l) => [
    loadLanguageData('movie', brand, l).catch(() => []),
    loadLanguageData('series', brand, l).catch(() => []),
  ]);
  const results = await Promise.all(requests);
  const merged = results.flat();
  const seen = new Set<string>();
  return merged.filter((item) => {
    const key = `${item.type}:${getTmdbId(item) || item.title.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function isOttCatalogFresh(
  apiBrand: string,
  worldRegion: boolean,
  useIndiaCatalog: boolean,
): boolean {
  const brand = apiBrand || 'all';
  if (useIndiaCatalog) {
    const hiMovUrl = buildUrl('/catalog/category', { type: 'movie', brand, tab: 'All', language: 'hi' }, false);
    const hiSerUrl = buildUrl('/catalog/category', { type: 'series', brand, tab: 'All', language: 'hi' }, false);
    const fallbackMovUrl = buildUrl('/catalog/category', { type: 'movie', brand, tab: 'All' }, false);
    return (isUrlCacheFresh(hiMovUrl) && isUrlCacheFresh(hiSerUrl)) || isUrlCacheFresh(fallbackMovUrl);
  }
  const movUrl = buildUrl('/catalog/category', { type: 'movie', brand, tab: 'All' }, worldRegion);
  const serUrl = buildUrl('/catalog/category', { type: 'series', brand, tab: 'All' }, worldRegion);
  return isUrlCacheFresh(movUrl) && isUrlCacheFresh(serUrl);
}

export function isUnifiedCatalogFresh(): boolean {
  const worldMovUrl = buildUrl('/catalog/category', { type: 'movie', brand: 'all', tab: 'All' }, true);
  const worldSerUrl = buildUrl('/catalog/category', { type: 'series', brand: 'all', tab: 'All' }, true);
  const hiMovUrl = buildUrl('/catalog/category', { type: 'movie', brand: 'all', tab: 'All', language: 'hi' }, false);
  const hiSerUrl = buildUrl('/catalog/category', { type: 'series', brand: 'all', tab: 'All', language: 'hi' }, false);
  const teMovUrl = buildUrl('/catalog/category', { type: 'movie', brand: 'all', tab: 'All', language: 'te' }, false);
  return (
    isUrlCacheFresh(worldMovUrl) &&
    isUrlCacheFresh(worldSerUrl) &&
    isUrlCacheFresh(hiMovUrl) &&
    isUrlCacheFresh(hiSerUrl) &&
    isUrlCacheFresh(teMovUrl)
  );
}

export async function loadIndustryCatalog(
  industry: 'Bollywood' | 'Hollywood' | 'Tollywood',
): Promise<CatalogItem[]> {
  let batches: CatalogItem[][];
  if (industry === 'Bollywood') {
    batches = await Promise.all([
      loadLanguageData('movie', 'all', 'hi').catch(() => []),
      loadLanguageData('series', 'all', 'hi').catch(() => []),
      loadLanguageData('movie', 'none', 'hi').catch(() => []),
      loadLanguageData('series', 'none', 'hi').catch(() => []),
    ]);
  } else if (industry === 'Tollywood') {
    batches = await Promise.all([
      loadLanguageData('movie', 'all', 'te').catch(() => []),
      loadLanguageData('series', 'all', 'te').catch(() => []),
      loadLanguageData('movie', 'none', 'te').catch(() => []),
      loadLanguageData('series', 'none', 'te').catch(() => []),
    ]);
  } else {
    batches = await Promise.all([
      loadBrowseData('movie', 'all', 'All', 0, true).catch(() => []),
      loadBrowseData('series', 'all', 'All', 0, true).catch(() => []),
      loadBrowseData('movie', 'none', 'All', 0, true).catch(() => []),
      loadBrowseData('series', 'none', 'All', 0, true).catch(() => []),
    ]);
  }
  const seen = new Set<string>();
  return batches.flat().filter((item) => {
    const key = `${item.type}:${getTmdbId(item) || item.id || item.title.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function peekUnifiedCatalogCaches(worldRegion: boolean): CatalogItem[][] {
  const lists: CatalogItem[][] = [
    // Always include BOTH Global/Hollywood and India/Bollywood/Tollywood so neither is ever missing!
    peekCachedBrowse('movie', 'all', 'All', 0, true) ?? [],
    peekCachedBrowse('series', 'all', 'All', 0, true) ?? [],
    peekCachedBrowse('movie', 'all', 'All', 0, false) ?? [],
    peekCachedBrowse('series', 'all', 'All', 0, false) ?? [],
    peekCachedBrowse('movie', 'none', 'All', 0, true) ?? [],
    peekCachedBrowse('series', 'none', 'All', 0, true) ?? [],
    peekCachedBrowse('movie', 'none', 'All', 0, false) ?? [],
    peekCachedBrowse('series', 'none', 'All', 0, false) ?? [],
    peekCachedLanguage('movie', 'all', 'hi') ?? [],
    peekCachedLanguage('series', 'all', 'hi') ?? [],
    peekCachedLanguage('movie', 'none', 'hi') ?? [],
    peekCachedLanguage('series', 'none', 'hi') ?? [],
    peekCachedLanguage('movie', 'all', 'te') ?? [],
    peekCachedLanguage('series', 'all', 'te') ?? [],
    peekCachedLanguage('movie', 'none', 'te') ?? [],
    peekCachedLanguage('series', 'none', 'te') ?? [],
    peekCachedLanguage('movie', 'all', 'ta') ?? [],
    peekCachedLanguage('movie', 'all', 'ml') ?? [],
  ];
  for (const brand of ALL_OTT_BRANDS) {
    lists.push(peekCachedBrowse('movie', brand, 'All', 0, worldRegion) ?? []);
    lists.push(peekCachedBrowse('series', brand, 'All', 0, worldRegion) ?? []);
  }
  return lists.filter((l) => l.length > 0);
}

export async function loadAllOttAndNonOttCatalogs(
  worldRegion: boolean,
  onBatch: (items: CatalogItem[]) => void,
  forceRefresh = false,
): Promise<number> {
  let foundCount = 0;
  const emit = (batch: CatalogItem[]) => {
    if (batch.length > 0) {
      foundCount += batch.length;
      onBatch(batch);
    }
  };

  // 0. Fast First-Paint Stage: load World movies + series + Hindi movies (shares cache key with server pre-warm!)
  const hasAnyCached = !forceRefresh && peekUnifiedCatalogCaches(worldRegion).length > 0;
  if (!hasAnyCached) {
    await Promise.race([
      Promise.allSettled([
        loadBrowseData('movie', 'all', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
        loadBrowseData('series', 'all', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
        loadLanguageData('movie', 'all', 'hi', forceRefresh).then(emit).catch(() => {}),
      ]),
      new Promise((r) => setTimeout(r, 2600)),
    ]);
  }

  // 1. Primary catalog loads (paced gently so we never queue-starve OTT clicks)
  const primaryTasks: Array<() => Promise<void>> = [
    () => loadBrowseData('movie', 'all', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
    () => loadBrowseData('series', 'all', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('movie', 'all', 'hi', forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('series', 'all', 'hi', forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('movie', 'all', 'te', forceRefresh).then(emit).catch(() => {}),
    () => loadBrowseData('movie', 'all', 'All', 0, false, forceRefresh).then(emit).catch(() => {}),
    () => loadBrowseData('series', 'all', 'All', 0, false, forceRefresh).then(emit).catch(() => {}),
  ];

  // 2. Light secondary enrichment quietly streams in background
  const secondaryTasks: Array<() => Promise<void>> = [
    () => loadBrowseData('movie', 'none', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
    () => loadBrowseData('series', 'none', 'All', 0, true, forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('movie', 'none', 'hi', forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('movie', 'all', 'ta', forceRefresh).then(emit).catch(() => {}),
    () => loadLanguageData('movie', 'all', 'ml', forceRefresh).then(emit).catch(() => {}),
  ];

  const runBatched = async (
    tasks: Array<() => Promise<void>>,
    concurrency = 2,
    pauseMs = 160,
  ) => {
    for (let i = 0; i < tasks.length; i += concurrency) {
      const slice = tasks.slice(i, i + concurrency);
      await Promise.allSettled(slice.map((fn) => fn()));
      if (i + concurrency < tasks.length) {
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  };

  if (foundCount > 0) {
    void runBatched(primaryTasks, 2, 160).then(() => runBatched(secondaryTasks, 2, 220));
    return foundCount;
  }

  await runBatched(primaryTasks, 3, 120);

  if (foundCount === 0) {
    await Promise.allSettled([
      loadBrowseData('movie', 'netflix', 'All', 0, worldRegion, true).then(emit).catch(() => {}),
      loadBrowseData('movie', 'prime', 'All', 0, worldRegion, true).then(emit).catch(() => {}),
    ]);
    await runBatched(secondaryTasks, 2, 160);
  } else {
    void runBatched(secondaryTasks, 2, 220);
  }

  return foundCount;
}

let prefetchStarted = false;
export function warmTopPlatformsCache(
  brands: string[],
  worldRegion: boolean,
): void {
  if (prefetchStarted) return;
  prefetchStarted = true;

  const queue = [...brands.filter(Boolean)];
  const step = async () => {
    const brand = queue.shift();
    if (!brand) return;
    try {
      await Promise.allSettled([
        loadBrowseData('movie', brand, 'All', 0, worldRegion),
        loadBrowseData('series', brand, 'All', 0, worldRegion),
      ]);
    } catch {
      // ignore background errors
    }
    if (queue.length > 0) {
      window.setTimeout(() => {
        void step();
      }, 650);
    }
  };

  window.setTimeout(() => {
    void step();
  }, 4500);
}

const SEARCH_RESULT_CACHE = new Map<string, { ts: number; items: CatalogItem[] }>();
const SEARCH_CACHE_TTL_MS = 3 * 60 * 1000;

export async function searchMovies(
  query: string,
  skip = 0,
  limit = 24,
  signal?: AbortSignal,
): Promise<CatalogItem[]> {
  const cleanQ = query.trim();
  if (!cleanQ) return [];
  const cacheKey = `${cleanQ.toLowerCase()}|${skip}|${limit}|${worldRegionMode ? 'W' : 'IN'}`;
  const hit = SEARCH_RESULT_CACHE.get(cacheKey);
  if (hit && Date.now() - hit.ts < SEARCH_CACHE_TTL_MS) {
    return hit.items;
  }

  const url = buildUrl('/catalog/search', {
    query: cleanQ,
    skip,
    limit,
  });

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    const timeoutSig = createTimeoutSignal(15000);
    const combinedSignal = signal ? mergeAbortSignals(signal, timeoutSig) : timeoutSig;
    try {
      const res = await fetch(url, {
        credentials: 'include',
        signal: combinedSignal,
        headers: {
          Accept: 'application/json',
          'X-Requested-With': 'FlixBox',
        },
      });
      if ((res.status === 429 || res.status >= 502) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      if (!res.ok) {
        throw new Error(`Search HTTP ${res.status}`);
      }
      const data = (await res.json()) as unknown;
      const items = extractItems(data).slice(0, limit);
      if (items.length > 0) {
        if (SEARCH_RESULT_CACHE.size > 120) {
          const oldest = SEARCH_RESULT_CACHE.keys().next().value;
          if (oldest) SEARCH_RESULT_CACHE.delete(oldest);
        }
        SEARCH_RESULT_CACHE.set(cacheKey, { ts: Date.now(), items });
      }
      return items;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Search failed');
}

const VALID_CATALOG_BRANDS = new Set([
  'all',
  'netflix',
  'prime',
  'jiohotstar',
  'hotstar',
  'zee5',
  'apple',
  'sonyliv',
  'aha',
  'discovery',
  'none',
]);

export async function loadRelatedCatalog(
  item: CatalogItem,
  apiBrand: string,
  limit = 16,
): Promise<CatalogItem[]> {
  const tmdbId = getTmdbId(item);
  const type: 'movie' | 'series' =
    item.type === 'series' || item.type === 'tv' ? 'series' : 'movie';
  const rawBrand = String(apiBrand || 'all').toLowerCase();
  const safeBrand = VALID_CATALOG_BRANDS.has(rawBrand) ? rawBrand : 'all';

  try {
    if (tmdbId && /^\d+$/.test(tmdbId)) {
      const data = await apiGet<unknown>('/catalog/related', {
        id: tmdbId,
        type,
        brand: safeBrand,
        limit: limit + 2,
      });
      const items = extractItems(data).filter(
        (x) => getTmdbId(x) !== tmdbId && x.id !== item.id,
      );
      if (items.length > 0) {
        return items.slice(0, limit);
      }
    }
  } catch {
    // Fall through cleanly to platform browse fallback
  }

  try {
    const fallback = await loadBrowseData(type, safeBrand, 'All', limit + 4);
    return fallback
      .filter((x) => getTmdbId(x) !== tmdbId && x.id !== item.id)
      .slice(0, limit);
  } catch {
    return [];
  }
}

function parseSeasonNum(val: unknown, fallback: number): number {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function parseEpisodeObj(
  ep: Record<string, unknown>,
  fallbackSeason: number,
  fallbackEpNum = 1,
): SeriesEpisode {
  const season = parseSeasonNum(ep.season ?? ep.season_number, fallbackSeason);
  const epRaw = Number(ep.episode ?? ep.episode_number ?? fallbackEpNum);
  const episode = Number.isFinite(epRaw) && epRaw > 0 ? epRaw : fallbackEpNum;
  const rawTitle = String(ep.title ?? ep.name ?? '').trim();
  const title =
    rawTitle && !rawTitle.includes('${') && !rawTitle.includes('{episode}')
      ? rawTitle
      : `Episode ${episode}`;
  return {
    season,
    episode,
    title,
    overview: String(ep.overview ?? ep.description ?? ''),
    thumbnail: String(ep.still_path ?? ep.thumbnail ?? ep.image ?? ''),
    url: String(ep.url ?? ep.link ?? ''),
    durationMin: Number(ep.runtime) || undefined,
  };
}

export async function loadSeriesDetail(
  item: CatalogItem,
): Promise<{ seasons: number[]; episodes: SeriesEpisode[] }> {
  const raw = item.raw ?? {};
  const episodes: SeriesEpisode[] = [];
  const seenEp = new Set<string>();

  const pushUniqueEp = (ep: SeriesEpisode) => {
    const k = `${ep.season}:${ep.episode}`;
    if (seenEp.has(k)) return;
    seenEp.add(k);
    episodes.push(ep);
  };

  const ingestSeasonsArray = (seasonsArr: unknown[]) => {
    for (const sVal of seasonsArr) {
      if (!sVal || typeof sVal !== 'object') continue;
      const sObj = sVal as Record<string, unknown>;
      const sNum = parseSeasonNum(sObj.season_number ?? sObj.season, 1);
      if (sNum <= 0) continue;
      if (Array.isArray(sObj.episodes) && sObj.episodes.length > 0) {
        sObj.episodes.forEach((epVal, idx) => {
          if (epVal && typeof epVal === 'object') {
            pushUniqueEp(
              parseEpisodeObj(epVal as Record<string, unknown>, sNum, idx + 1),
            );
          }
        });
      } else {
        const count = Number(sObj.episode_count ?? 0);
        if (Number.isFinite(count) && count > 0) {
          const capped = Math.min(Math.floor(count), 50);
          for (let eNum = 1; eNum <= capped; eNum++) {
            pushUniqueEp({
              season: sNum,
              episode: eNum,
              title: `Episode ${eNum}`,
              overview: String(sObj.overview ?? ''),
              thumbnail: String(sObj.poster_path ?? item.backdropPath ?? item.posterPath ?? ''),
              url: '',
            });
          }
        }
      }
    }
  };

  // Fetch authoritative multi-season + episode list from backend (/api/catalog/series-detail)
  // so Search, Home, Related, and Continue Watching series cards ALWAYS show ALL real seasons
  // (e.g. Asur S1-S2, FROM S1-S3, Aashram S1-S3, Breaking Bad S1-S5) instead of falling back to Season 1!
  const tmdbId = getTmdbId(item);
  const imdbId = getImdbId(item);
  if (tmdbId || imdbId || item.title) {
    try {
      const detail = await apiGet<Record<string, unknown>>(
        '/catalog/series-detail',
        {
          tmdbId: /^\d+$/.test(tmdbId) ? tmdbId : undefined,
          imdbId: imdbId || undefined,
          title: item.title || undefined,
          year: item.year || undefined,
        },
      );
      if (detail && typeof detail === 'object') {
        if (typeof detail.imdbId === 'string' && /^tt\d+$/i.test(detail.imdbId) && !raw.imdb_id) {
          raw.imdb_id = detail.imdbId;
        }
        if (typeof detail.number_of_seasons === 'number' && detail.number_of_seasons > 0) {
          raw.number_of_seasons = detail.number_of_seasons;
        }
        if (typeof detail.number_of_episodes === 'number' && detail.number_of_episodes > 0) {
          raw.number_of_episodes = detail.number_of_episodes;
        }
        if (Array.isArray(detail.seasons) && detail.seasons.length > 0) {
          ingestSeasonsArray(detail.seasons);
        }
      }
    } catch {
      // Fall back cleanly to any embedded catalog item seasons/episodes below
    }
  }

  if (episodes.length === 0 && Array.isArray(raw.seasons)) {
    ingestSeasonsArray(raw.seasons);
  }

  if (episodes.length === 0 && Array.isArray(raw.episodes)) {
    raw.episodes.forEach((epVal, idx) => {
      if (epVal && typeof epVal === 'object') {
        pushUniqueEp(
          parseEpisodeObj(epVal as Record<string, unknown>, 1, idx + 1),
        );
      }
    });
  }

  if (episodes.length === 0 && Array.isArray(raw.videos)) {
    raw.videos.forEach((epVal, idx) => {
      if (epVal && typeof epVal === 'object') {
        pushUniqueEp(
          parseEpisodeObj(epVal as Record<string, unknown>, 1, idx + 1),
        );
      }
    });
  }

  // Fallback synthesis when upstream gives season/episode totals without episode objects
  if (episodes.length === 0) {
    const totalSeasons = Math.min(Math.max(Number(raw.number_of_seasons ?? 1) || 1, 1), 10);
    const totalEps = Number(raw.number_of_episodes ?? 0);
    const perSeason = totalEps > 0 ? Math.min(Math.max(Math.ceil(totalEps / totalSeasons), 1), 24) : 10;
    for (let s = 1; s <= totalSeasons; s++) {
      for (let e = 1; e <= perSeason; e++) {
        pushUniqueEp({
          season: s,
          episode: e,
          title: `Episode ${e}`,
          overview: item.overview || '',
          thumbnail: item.backdropPath || item.posterPath || '',
          url: '',
        });
      }
    }
  }

  const regular = episodes.filter((e) => e.season > 0);
  const finalEpisodes = regular.length > 0 ? regular : episodes;
  const seasons = Array.from(new Set(finalEpisodes.map((e) => e.season))).sort(
    (a, b) => a - b,
  );
  return { seasons, episodes: finalEpisodes };
}

export async function loadLiveTvChannels(forceRefresh = false): Promise<LiveChannel[]> {
  const data = await apiGet<Record<string, unknown>>(
    '/live-tv/channels',
    forceRefresh ? { refresh: 1 } : undefined,
    undefined,
    forceRefresh,
  );
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data.channels)
      ? data.channels
      : Array.isArray(data.data)
        ? data.data
        : [];

  const cleanHeadersObj = (raw: unknown): Record<string, string> | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k.trim()] = v.trim();
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };

  return rawList
    .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === 'object'))
    .map((ch, idx) => {
      const streamUrl = String(ch.streamUrl ?? ch.url ?? '').trim();
      const headers = cleanHeadersObj(ch.headers);
      const fallbackUrls = Array.isArray(ch.fallbackUrls)
        ? ch.fallbackUrls
            .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object' && typeof (f as Record<string, unknown>).url === 'string'))
            .map((f) => ({
              url: String(f.url).trim(),
              headers: cleanHeadersObj(f.headers),
            }))
            .filter((f) => Boolean(f.url))
        : undefined;
      return {
        id: String(ch.id ?? `ch-${idx}`),
        name: String(ch.name ?? 'Live Channel'),
        category: String(ch.category ?? 'General'),
        logo: String(ch.logo ?? ''),
        streamUrl,
        url: streamUrl,
        ...(headers ? { headers } : {}),
        ...(fallbackUrls && fallbackUrls.length > 0 ? { fallbackUrls } : {}),
      };
    })
    .filter((ch) => Boolean(ch.url));
}

export interface PlaybackCandidate {
  url: string;
  directUrl: string;
  label: string;
  quality: string;
  languages: string[];
  contentType?: string;
  headers?: Record<string, unknown>;
  isHls: boolean;
  isMkv?: boolean;
  hasUnsupportedAudio?: boolean;
  isAudioFixed?: boolean;
  rangeSupported?: boolean;
  score?: number;
  isRelayFallback?: boolean;
  runtimeSec?: number;
  subtitles?: Array<{ url: string; lang: string }>;
}

export interface StreamAudioTrackInfo {
  index: number;
  lang: string;
  title: string;
  codec: string;
  channels: number;
}

export interface StreamMediaInfo {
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
}

function encodeHeadersBase64Url(headers?: Record<string, unknown>): string {
  if (!headers || typeof headers !== 'object') return '';
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === 'string' && v.trim()) {
      clean[k] = v.trim();
    }
  }
  if (Object.keys(clean).length === 0) return '';
  try {
    const json = JSON.stringify(clean);
    const bytes = new TextEncoder().encode(json);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  } catch {
    return '';
  }
}

export function buildStreamProxyUrl(
  rawUrl: string,
  headers?: Record<string, unknown>,
  opts?: {
    compat?: boolean;
    audioFix?: boolean;
    startSec?: number;
    audioIdx?: number;
    audioOffsetMs?: number;
    vtranscode?: boolean;
    forceProxy?: boolean;
  },
): string {
  if (!rawUrl || isBackendProxyUrl(rawUrl)) return resolveBackendApiUrl(rawUrl);
  const hParam = encodeHeadersBase64Url(headers);
  const hasAudioOffset = typeof opts?.audioOffsetMs === 'number' && opts.audioOffsetMs !== 0;
  const needsCompat = Boolean(
    opts?.compat ||
      opts?.audioFix ||
      opts?.vtranscode ||
      hasAudioOffset ||
      (typeof opts?.startSec === 'number' && opts.startSec > 0),
  );
  const needsProxy = needsCompat || Boolean(opts?.forceProxy) || Boolean(hParam);
  if (!needsProxy) {
    return rawUrl;
  }
  const qs = new URLSearchParams({ url: rawUrl });
  if (hParam) qs.set('h', hParam);
  if (needsCompat) qs.set('compat', '1');
  if (opts?.audioFix) qs.set('audio', 'aac');
  if (typeof opts?.startSec === 'number' && opts.startSec > 0) {
    qs.set('start', String(Math.floor(opts.startSec)));
  }
  if (typeof opts?.audioIdx === 'number' && opts.audioIdx >= 0) {
    qs.set('audioIdx', String(Math.floor(opts.audioIdx)));
  }
  if (hasAudioOffset) {
    qs.set('aoffset', String(Math.round(opts!.audioOffsetMs!)));
  }
  if (opts?.vtranscode) qs.set('vtranscode', '1');
  return `${API_BASE}/stream-proxy?${qs.toString()}`;
}

export async function fetchStreamInfo(
  rawUrl: string,
  headers?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<StreamMediaInfo | null> {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  try {
    const qs = new URLSearchParams({ url: rawUrl });
    const hParam = encodeHeadersBase64Url(headers);
    if (hParam) qs.set('h', hParam);
    const res = await fetch(`${API_BASE}/stream-info?${qs.toString()}`, {
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as StreamMediaInfo;
    return data && data.ok ? data : null;
  } catch {
    return null;
  }
}

interface RawPlaybackSource {
  url?: unknown;
  _detectedFormat?: unknown;
  isYouTubeEmbed?: unknown;
  provider?: unknown;
  quality?: unknown;
  languages?: unknown;
  language?: unknown;
  audio?: unknown;
  title?: unknown;
  subtitles?: unknown;
  contentType?: unknown;
  description?: unknown;
  headers?: unknown;
  behaviorHints?: unknown;
  status?: unknown;
  verified?: unknown;
  _alive?: unknown;
  _mismatch?: unknown;
  _rangeSupported?: unknown;
  _resolvedFilename?: unknown;
  _latencyMs?: unknown;
  _runtimeSec?: unknown;
}

function extractHeadersFromSource(
  src: RawPlaybackSource,
): Record<string, unknown> | undefined {
  const merged: Record<string, string> = {};
  const ingest = (obj: unknown) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        merged[k.trim()] = v.trim();
      }
    }
  };
  const bh =
    src.behaviorHints && typeof src.behaviorHints === 'object'
      ? (src.behaviorHints as Record<string, unknown>)
      : undefined;
  const proxyHdrs =
    bh?.proxyHeaders && typeof bh.proxyHeaders === 'object'
      ? (bh.proxyHeaders as Record<string, unknown>)
      : undefined;
  ingest(proxyHdrs?.request);
  ingest(src.headers);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

const ANIME_ONLY_SOURCE_RE =
  /\b(anikage|bakayaro\.live|hianime|aniwatch|gogoanime|animepahe|anikai|animekai|miruro|kaido\.to|zoro\.to|9anime|allanime|animeowl|aniwave|anix\.to)\b/i;

function isAnimeCatalogItem(item: CatalogItem): boolean {
  const raw = (item.raw ?? {}) as Record<string, unknown>;
  const origLang = String(raw.original_language ?? '').toLowerCase();
  if (origLang === 'ja' || origLang === 'jpn') return true;
  const genres: unknown[] = [
    ...(Array.isArray(item.genres) ? item.genres : []),
    ...(Array.isArray(raw.genres) ? raw.genres : []),
    ...(Array.isArray(raw.genre_ids) ? raw.genre_ids : []),
  ];
  for (const g of genres) {
    if (g === 16 || g === '16') return true;
    if (typeof g === 'string' && /\b(animation|anime)\b/i.test(g)) return true;
    if (g && typeof g === 'object') {
      const obj = g as Record<string, unknown>;
      if (obj.id === 16 || String(obj.id) === '16') return true;
      if (typeof obj.name === 'string' && /\b(animation|anime)\b/i.test(obj.name)) return true;
    }
  }
  return false;
}

function isAnimeOnlyStreamSource(src: RawPlaybackSource): boolean {
  const hdrs = extractHeadersFromSource(src);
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

interface MediaMatchCriteria {
  title: string;
  year?: string;
  isSeries: boolean;
  isAnime?: boolean;
  season?: number;
  episode?: number;
}

function sourceMatchesMedia(
  src: RawPlaybackSource,
  req?: MediaMatchCriteria,
): boolean {
  if (src._alive === false || src._mismatch === true) return false;
  if (req && req.isAnime === false && isAnimeOnlyStreamSource(src)) {
    return false;
  }
  // Backend ZIP-sliced episodes are already matched to the exact season/episode inside the ZIP central directory
  if (typeof src.url === 'string' && isBackendProxyUrl(src.url) && src.url.includes('/api/zip-slice/')) {
    return true;
  }
  if (req) {
    const meta = [src.title, src.description, src._resolvedFilename]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ');
    if (meta) {
      if (req.isSeries && req.season && req.episode) {
        const rangeMatches = [
          ...meta.matchAll(
            /\bs0?(\d{1,2})[\s._-]*(?:ep?\.?[\s._-]*)0?(\d{1,3})\s*[-–~to]+\s*(?:s0?\d{1,2}[\s._-]*)?(?:ep?\.?[\s._-]*)?0?(\d{1,3})(?!\d)/gi,
          ),
        ];
        const inRange = rangeMatches.some(
          (m) =>
            Number(m[1]) === req.season &&
            req.episode! >= Number(m[2]) &&
            req.episode! <= Number(m[3]),
        );
        if (!inRange) {
          const seMatches = [...meta.matchAll(/\bs0?(\d{1,2})[\s._-]*e0?(\d{1,3})(?!\d)/gi)];
          const xMatches = [...meta.matchAll(/\b(\d{1,2})x0?(\d{1,3})(?!\d)/gi)];
          const pairs = [
            ...seMatches.map((m) => [Number(m[1]), Number(m[2])]),
            ...xMatches.map((m) => [Number(m[1]), Number(m[2])]),
          ];
          if (
            pairs.length > 0 &&
            !pairs.some(([s, e]) => s === req.season && e === req.episode)
          ) {
            return false;
          }
        }
      } else if (!req.isSeries && /\bs\d{1,2}[\s._-]*e\d{1,3}\b/i.test(meta)) {
        return false;
      }
    }
  }
  return true;
}

const LANGUAGE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'Hindi', regex: /\b(hindi|hin)\b/i },
  { name: 'English', regex: /\b(english|eng)\b/i },
  { name: 'Tamil', regex: /\b(tamil|tam)\b/i },
  { name: 'Telugu', regex: /\b(telugu|tel)\b/i },
  { name: 'Malayalam', regex: /\b(malayalam|mal)\b/i },
  { name: 'Kannada', regex: /\b(kannada|kan)\b/i },
  { name: 'Bengali', regex: /\b(bengali|bangla|ben)\b/i },
  { name: 'Marathi', regex: /\b(marathi|mar)\b/i },
  { name: 'Punjabi', regex: /\b(punjabi|pan)\b/i },
  { name: 'Gujarati', regex: /\b(gujarati|guj)\b/i },
  { name: 'Urdu', regex: /\b(urdu|urd)\b/i },
  { name: 'Spanish', regex: /\b(spanish|espanol|spa)\b/i },
  { name: 'French', regex: /\b(french|francais|fre|fra)\b/i },
  { name: 'Japanese', regex: /\b(japanese|jpn)\b/i },
  { name: 'Korean', regex: /\b(korean|kor)\b/i },
  { name: 'German', regex: /\b(german|deutsch|ger|deu)\b/i },
  { name: 'Arabic', regex: /\b(arabic|ara)\b/i },
  { name: 'Portuguese', regex: /\b(portuguese|por)\b/i },
  { name: 'Italian', regex: /\b(italian|ita)\b/i },
  { name: 'Russian', regex: /\b(russian|rus)\b/i },
  { name: 'Chinese', regex: /\b(chinese|mandarin|cantonese|chi|zho)\b/i },
  { name: 'Indonesian', regex: /\b(indonesian|ind)\b/i },
  { name: 'Thai', regex: /\b(thai|tha)\b/i },
  { name: 'Turkish', regex: /\b(turkish|tur)\b/i },
];

const ISO_LANG_MAP: Record<string, string> = {
  hi: 'Hindi',
  hin: 'Hindi',
  en: 'English',
  eng: 'English',
  ta: 'Tamil',
  tam: 'Tamil',
  te: 'Telugu',
  tel: 'Telugu',
  ml: 'Malayalam',
  mal: 'Malayalam',
  kn: 'Kannada',
  kan: 'Kannada',
  bn: 'Bengali',
  ben: 'Bengali',
  mr: 'Marathi',
  mar: 'Marathi',
  pa: 'Punjabi',
  pan: 'Punjabi',
  gu: 'Gujarati',
  guj: 'Gujarati',
  ur: 'Urdu',
  urd: 'Urdu',
  es: 'Spanish',
  spa: 'Spanish',
  fr: 'French',
  fre: 'French',
  fra: 'French',
  ja: 'Japanese',
  jpn: 'Japanese',
  ko: 'Korean',
  kor: 'Korean',
  de: 'German',
  ger: 'German',
  deu: 'German',
  ar: 'Arabic',
  ara: 'Arabic',
  pt: 'Portuguese',
  por: 'Portuguese',
  it: 'Italian',
  ita: 'Italian',
  ru: 'Russian',
  rus: 'Russian',
  zh: 'Chinese',
  chi: 'Chinese',
  zho: 'Chinese',
  id: 'Indonesian',
  ind: 'Indonesian',
  th: 'Thai',
  tha: 'Thai',
  tr: 'Turkish',
  tur: 'Turkish',
  nl: 'Dutch',
  dut: 'Dutch',
  nld: 'Dutch',
};

export function normalizeLanguageDisplay(raw: string): string | null {
  const cleaned = raw
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\.(srt|vtt|ass|ssa)$/i, '')
    .trim();
  if (!cleaned) return null;
  const code = cleaned.toLowerCase().split(/[-_\s]/)[0];
  if (ISO_LANG_MAP[code]) return ISO_LANG_MAP[code];
  for (const { name, regex } of LANGUAGE_PATTERNS) {
    if (regex.test(cleaned)) return name;
  }
  return null;
}

function canonicalizeLanguages(langs: string[]): string[] {
  const rank = (l: string): number => {
    const low = l.toLowerCase();
    if (low === 'hindi') return 0;
    if (low === 'english') return 1;
    if (low === 'tamil') return 2;
    if (low === 'telugu') return 3;
    if (low === 'malayalam') return 4;
    if (low === 'kannada') return 5;
    if (low === 'bengali') return 6;
    if (low === 'marathi') return 7;
    if (low === 'punjabi') return 8;
    return 20;
  };
  return [...langs].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function getLanguagePriorityScore(languages: string[], metaText = ''): number {
  const lower = languages.map((l) => l.toLowerCase());
  const isDual =
    /\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(
      metaText,
    );
  const hasHindi =
    isDual ||
    lower.includes('hindi') ||
    /(?:^|[\s._/([\-|])(?:hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)?|org[\s._-]*hin(?:di)?|hindi[\s._-]*(?:dub|dubbed|org)|hi-in)(?:$|[\s._/)\]\-|])/i.test(
      metaText,
    );
  const hasEnglish =
    isDual || lower.includes('english') || /\b(english|eng)\b/i.test(metaText);
  const isMulti =
    lower.includes('multi-audio') || /\bmulti[\s._-]*audio\b/i.test(metaText);
  // Always prioritize Dual Audio (Hindi + English) and Hindi first, falling back smoothly otherwise
  if (hasHindi && hasEnglish) return 32_000;
  if (hasHindi) return 28_000;
  if (isMulti) return 9_000;
  if (/\boriginal\b/i.test(metaText)) return 1_400;
  if (hasEnglish) return 1_000;
  return lower.length > 0 ? 200 : 0;
}

function isPlaceholderErrorSource(src: RawPlaybackSource): boolean {
  const url = String(src.url ?? '').toLowerCase();
  const meta = `${String(src.description ?? '')} ${String(src.title ?? '')}`.toLowerCase();
  return (
    url.includes('pengu.uk/signin') ||
    meta.includes('authentication is missing') ||
    meta.includes('invalid, or revoked') ||
    meta.includes('select this stream to')
  );
}

function extractLanguagesFromSource(src: RawPlaybackSource): string[] {
  const langs: string[] = [];
  const addLang = (l: string | null) => {
    if (l && !langs.includes(l)) langs.push(l);
  };

  if (Array.isArray(src.languages)) {
    for (const entry of src.languages) {
      if (typeof entry === 'string') {
        addLang(normalizeLanguageDisplay(entry) ?? (entry.trim() || null));
      }
    }
  }
  if (typeof src.language === 'string' && src.language.trim()) {
    addLang(normalizeLanguageDisplay(src.language));
  }
  if (Array.isArray(src.audio)) {
    for (const entry of src.audio) {
      if (typeof entry === 'string') {
        addLang(normalizeLanguageDisplay(entry));
      }
    }
  }

  let safeUrlPath = '';
  try {
    safeUrlPath = decodeURIComponent(String(src.url ?? '')).replace(/[._/+&-]+/g, ' ');
  } catch {
    safeUrlPath = String(src.url ?? '').replace(/[._/+&-]+/g, ' ');
  }

  const metaText = [src.description, src.title, src.provider, safeUrlPath]
    .filter((v) => typeof v === 'string')
    .join(' ');

  if (metaText) {
    for (const { name, regex } of LANGUAGE_PATTERNS) {
      if (regex.test(metaText)) addLang(name);
    }
    if (
      /\bdual[\s._-]*audio\b/i.test(metaText) ||
      /\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b/i.test(metaText) ||
      /\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(metaText)
    ) {
      addLang('Hindi');
      addLang('English');
    } else if (
      /(?:^|[\s._/([\-|])(?:hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)|org[\s._-]*hin(?:di)?|hindi[\s._-]*(?:dub|dubbed|org)?|hin)(?:$|[\s._/)\]\-|])/i.test(
        metaText,
      )
    ) {
      addLang('Hindi');
    } else if (langs.length === 0 && /\bmulti[\s._-]*audio\b/i.test(metaText)) {
      addLang('Multi-Audio');
    }
  }

  return canonicalizeLanguages(langs);
}

function extractCleanQuality(src: RawPlaybackSource): string {
  const combined = [src.quality, src.description, src.title, src.url]
    .filter((v) => typeof v === 'string')
    .join(' ');
  if (/\b(2160p?|4k|uhd)\b/i.test(combined)) return '2160p (4K)';
  if (/\b1440p?\b/i.test(combined)) return '1440p';
  if (/\b1080p?\b/i.test(combined)) return '1080p';
  if (/\b720p?\b/i.test(combined)) return '720p';
  if (/\b480p?\b/i.test(combined)) return '480p';
  if (/\b360p?\b/i.test(combined)) return '360p';
  const q = String(src.quality ?? '').trim();
  return /^(?:hd|fhd|uhd|sd|web-dl|bluray|\d{3,4}p)$/i.test(q) ? q : 'Auto HD';
}

function formatQualityWithLanguages(quality: string, languages: string[]): string {
  if (languages.length === 0) return quality;
  const low = languages.map((l) => l.toLowerCase());
  if (low.includes('hindi') && low.includes('english')) {
    return `${quality} · Dual (${languages.join(', ')})`;
  }
  return `${quality} (${languages.join(', ')})`;
}

function extractSubtitlesFromSource(
  rawSubs: unknown,
  headers?: Record<string, unknown>,
): Array<{ url: string; lang: string }> {
  if (!Array.isArray(rawSubs)) return [];
  const out: Array<{ url: string; lang: string }> = [];
  const seen = new Set<string>();
  for (const sub of rawSubs) {
    if (!sub || typeof sub !== 'object') continue;
    const obj = sub as Record<string, unknown>;
    const rawUrl = String(obj.url ?? obj.src ?? obj.file ?? '').trim();
    if (!/^https?:\/\//i.test(rawUrl)) continue;
    const langLabel =
      normalizeLanguageDisplay(String(obj.lang ?? obj.language ?? obj.label ?? '')) ??
      normalizeLanguageDisplay(rawUrl) ??
      'Subtitles';
    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    const subUrl =
      isHttpsPage && /^http:\/\//i.test(rawUrl)
        ? buildStreamProxyUrl(rawUrl, headers, { forceProxy: true })
        : rawUrl;
    const dedupKey = `${langLabel}:${rawUrl}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ url: subUrl, lang: langLabel });
  }
  return out;
}

const RAW_STREAMTAPE_EMBED_RE =
  /^https?:\/\/(?:www\.)?(?:streamtape\.(?:com|to|net|xyz|site)|streamta\.pe|strtape\.tech|strcloud\.(?:in|link)|strtpe\.link|shavetape\.cash|stape\.fun|tapewithadblock\.org|adblocktape\.wiki|antiadtape\.com|scloud\.online|watchadsontape\.com)\/(?:e|v)\//i;

const BLOCKED_PLAYER_AD_URL_RE =
  /^https?:\/\/(?:[^/]*\.)?(?:adsterra\.com|highrevenuegate\.com|topcreativeformat\.com|popads\.net|popcash\.net|exoclick\.com|realsrv\.com|magsrv\.com|propellerads\.com|monetag\.com|hilltopads\.net|clickadu\.com|trafficjunky\.net|juicyads\.com|plugrush\.com|tsyndicate\.com|acscdn\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|adnxs\.com|outbrain\.com|taboola\.com|adcash\.com|admaven\.com|ad-maven\.com|onclkds\.com|onclickalgo\.com|alwingulla\.com|pemsrv\.com|1xbet\.)/i;

function isPlayableStreamUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  // Never allow ad-laden raw Streamtape embed/watch pages, known ad URLs, or YouTube iframe embeds
  if (
    RAW_STREAMTAPE_EMBED_RE.test(trimmed) ||
    BLOCKED_PLAYER_AD_URL_RE.test(trimmed) ||
    /youtube(?:-nocookie)?\.com\/embed\//i.test(trimmed)
  ) {
    return false;
  }
  return (
    /^https?:\/\//i.test(trimmed) ||
    trimmed.startsWith('/api/cloudstream/hls/') ||
    trimmed.startsWith('/api/hls/') ||
    trimmed.startsWith('/api/zip-slice/')
  );
}

function isHlsStream(url: string, contentType: string): boolean {
  const u = url.toLowerCase();
  const ct = contentType.toLowerCase();
  return (
    u.includes('/api/cloudstream/hls/') ||
    u.includes('/api/hls/') ||
    ct.includes('mpegurl') ||
    ct.includes('m3u8') ||
    /\.m3u8(\?|$)/i.test(u)
  );
}

function isMkvStream(url: string, contentType: string, metaText: string): boolean {
  const u = url.toLowerCase();
  const ct = contentType.toLowerCase();
  return (
    ct.includes('matroska') ||
    ct.includes('mkv') ||
    /\.mkv(\?|$)/i.test(u) ||
    metaText.toLowerCase().includes('.mkv')
  );
}

function hasLikelyUnsupportedAudioCodec(metaText: string): boolean {
  const low = metaText.toLowerCase();
  const explicitlyAac = /\b(aac|mp4a|opus|2\.0|stereo)\b/.test(low);
  if (explicitlyAac) return false;
  if (/\b(dd\+|ddp[\s._-]*5\.1|ddp|dd[\s._-]*5\.1|eac3|e-ac-3|ac3|ac-3|dts|truehd|atmos)\b/.test(low)) {
    return true;
  }
  if (/\b5\.1\b/.test(low)) {
    return true;
  }
  return false;
}

function parseFileSizeGb(metaText: string): number | null {
  const m = metaText.match(/(\d+(?:\.\d+)?)\s*(gb|mb)\b/i);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val)) return null;
  return m[2].toLowerCase() === 'gb' ? val : val / 1024;
}

function evaluateSourceCompatibility(src: RawPlaybackSource, langs: string[]): {
  score: number;
  isMkv: boolean;
  hasUnsupportedAudio: boolean;
} {
  const url = String(src.url ?? '').toLowerCase();
  const ct = String(src.contentType ?? '').toLowerCase();
  const desc = String(src.description ?? '').toLowerCase();
  const title = String(src.title ?? '').toLowerCase();
  const quality = String(src.quality ?? '').toLowerCase();
  const detectedFormat = String(src._detectedFormat ?? '').toLowerCase();
  const isYtEmbed =
    src.isYouTubeEmbed === true ||
    detectedFormat === 'youtube-embed' ||
    /youtube(?:-nocookie)?\.com\/embed\//i.test(url);
  const combinedMeta = `${desc} ${title} ${url}`;

  const hls = !isYtEmbed && (detectedFormat === 'hls' || isHlsStream(url, ct));
  const mkv = !isYtEmbed && !hls && (detectedFormat === 'mkv' || isMkvStream(url, ct, combinedMeta));
  const mp4 =
    !isYtEmbed &&
    !hls &&
    !mkv &&
    (detectedFormat === 'mp4' || ct.includes('video/mp4') || /\.mp4(\?|$)/i.test(url));
  const webm = !isYtEmbed && !hls && !mkv && (ct.includes('video/webm') || /\.webm(\?|$)/i.test(url));
  const unsupportedAudio = !isYtEmbed && hasLikelyUnsupportedAudioCodec(combinedMeta);

  // Verified live playable sources ALWAYS dominate over any unverified/unprobed entry
  let score = 0;
  if (src._alive === false) {
    score -= 50_000;
  } else if (src._alive === true || src.verified === true) {
    score += 25_000;
    const lat = Number(src._latencyMs);
    if (Number.isFinite(lat) && lat >= 0) {
      score += Math.max(0, Math.round(800 - Math.min(800, lat / 2)));
    }
  }

  if (hls) score += 12_000;
  else if (mp4) score += 10_500;
  else if (webm) score += 9_500;
  else if (mkv) score += 0;
  else if (ct.includes('octet-stream')) score += 2_000;
  else score += 4_500;

  if (unsupportedAudio) {
    score -= 3_800;
  } else if (/\b(aac|mp4a|opus|2\.0|stereo)\b/.test(combinedMeta)) {
    score += 700;
  }

  if (/(?:^|[\/._-])(?:hevc|h\.?265|x265|10bit|dolby[\s._-]*vision|dv)(?:$|[\/._-])/i.test(combinedMeta)) {
    score -= 4_500;
  } else if (/\b(x264|avc|h\.264)\b/.test(combinedMeta)) {
    score += 350;
  }

  // Prefer fast, reasonably sized files over 10GB-35GB remuxes that buffer endlessly
  const sizeGb = parseFileSizeGb(combinedMeta);
  if (sizeGb !== null) {
    if (sizeGb > 10) score -= 2_500;
    else if (sizeGb > 5) score -= 1_200;
    else if (sizeGb <= 2.6) score += 500;
  }

  // ID-Exact Trust Priority: never allow fuzzy title-search web providers (Dailymotion/YouTube/
  // PeerTube/Internet Archive) to outrank real IMDb/TMDB-verified Streamtape/AIOStreams/CloudStream sources!
  const provLow = String(src.provider ?? '').toLowerCase();
  const isFuzzyTitleSearchProvider =
    provLow.includes('dailymotion') ||
    provLow.includes('peertube') ||
    provLow.includes('internet archive') ||
    provLow.includes('archive_org') ||
    provLow.includes('youtube') ||
    url.includes('dailymotion.com') ||
    url.includes('googlevideo.com');
  if (isYtEmbed) {
    score -= 26_000;
  } else if (isFuzzyTitleSearchProvider) {
    score -= 22_000;
  }

  // Prefer fast streaming CDNs — Streamtape saved library always wins #1!
  const isStreamtapeCdn =
    url.includes('tapecontent.net') ||
    url.includes('streamtape') ||
    provLow.includes('streamtape');
  if (isStreamtapeCdn) {
    score += 4_500;
  } else if (
    url.includes('hakunaymatata') ||
    url.includes('bakayaro') ||
    url.includes('flonub') ||
    url.includes('b-cdn.net') ||
    url.includes('r2.dev') ||
    url.includes('mxplay.com') ||
    url.includes('d3sgzbosmwirao.cloudfront.net')
  ) {
    score += 400;
  }
  if (url.includes('googleusercontent.com') && src._alive !== true) score -= 2_500;
  if (mkv && url.includes('plavio.site')) score -= 900;
  if (mkv && url.includes('pixeldrain')) score -= 150;

  // Language preference within browser-playable tier
  score += getLanguagePriorityScore(langs, combinedMeta);

  // Quality tie-breaker
  if (quality.includes('1080')) score += 120;
  else if (quality.includes('720')) score += 110;
  else if (quality.includes('4k') || quality.includes('2160')) score += 40;
  else if (quality.includes('480')) score += 60;

  if (src.verified === true) score += 40;
  if (src.status === 200 || src.status === 206) score += 20;

  return { score, isMkv: mkv, hasUnsupportedAudio: unsupportedAudio };
}

function scorePlaybackCandidate(c: PlaybackCandidate): number {
  if (typeof c.score === 'number') return c.score;
  const url = c.directUrl.toLowerCase();
  const ct = (c.contentType ?? '').toLowerCase();
  const mkv = c.isMkv ?? (!c.isHls && isMkvStream(url, ct, url));
  let score = getLanguagePriorityScore(c.languages, c.label);

  if (c.isHls || isHlsStream(url, ct)) score += 12_000;
  else if (!mkv && (ct.includes('video/mp4') || /\.mp4(\?|$)/i.test(url))) score += 10_500;
  else if (!mkv && (ct.includes('video/webm') || /\.webm(\?|$)/i.test(url))) score += 9_500;
  else if (!mkv) score += 4_500;

  if (c.hasUnsupportedAudio) score -= 3_800;
  if (c.quality.includes('1080')) score += 120;
  else if (c.quality.includes('720')) score += 110;
  else if (c.quality.includes('4K') || c.quality.includes('2160')) score += 40;

  return score;
}

const NON_MOVIE_INFO_SPAM_CLIENT_RE =
  /\b(trailer|teaser|promo|review|revew|reaction|roast|spoof|parody|recap|summary|ending\s*explained|story\s*explained|explained|explaination|explanation|explain|analisis|analysis|fact|facts|unknown\s*facts|movie\s*info(?:rmation)?|movie\s*details|full\s*story|audio\s*story|box\s*office|verdict|gossip|making\s*of|behind\s*the\s*scenes|bts|interview|podcast|soundtrack|full\s*album|jukebox|lyrical|dialogue\s*promo|dubbing\s*artist|part\s*[1-9]\b)\b/i;

function buildCandidatesFromSources(
  sources: RawPlaybackSource[],
  topLevelSubs?: unknown,
  matchCriteria?: MediaMatchCriteria,
  topLevelRuntimeSec?: number,
): PlaybackCandidate[] {
  const valid = sources.filter((s) => {
    if (!s || s.isYouTubeEmbed === true) return false;
    if (String(s._detectedFormat ?? '').toLowerCase() === 'youtube-embed') return false;
    if (!isPlayableStreamUrl(s.url) || isPlaceholderErrorSource(s)) return false;
    const meta = `${String(s.title ?? '')} ${String(s.description ?? '')} ${String(s._resolvedFilename ?? '')}`;
    if (NON_MOVIE_INFO_SPAM_CLIENT_RE.test(meta)) return false;
    return sourceMatchesMedia(s, matchCriteria);
  });
  const aliveOrUnprobed = valid.filter((s) => s._alive !== false);
  if (aliveOrUnprobed.length === 0) return [];
  const strictlyVerified = aliveOrUnprobed.filter((s) => s._alive === true || s.verified === true);
  const pool = strictlyVerified.length > 0 ? strictlyVerified : aliveOrUnprobed;

  const scored = pool.map((s) => {
    const langs = extractLanguagesFromSource(s);
    const compat = evaluateSourceCompatibility(s, langs);
    return { s, langs, compat };
  });
  scored.sort((a, b) => b.compat.score - a.compat.score);

  const out: PlaybackCandidate[] = [];
  const seenUrls = new Set<string>();
  const labelCounts = new Map<string, number>();

  for (const { s, langs, compat } of scored) {
    const rawUrl = String(s.url).trim();
    if (!rawUrl || seenUrls.has(rawUrl)) continue;
    seenUrls.add(rawUrl);

    const ct = String(s.contentType ?? '');
    const hls =
      String(s._detectedFormat ?? '').toLowerCase() === 'hls' || isHlsStream(rawUrl, ct);
    const hdrObj = extractHeadersFromSource(s);
    const quality = extractCleanQuality(s);
    const label = formatQualityWithLanguages(quality, langs);

    // Keep all distinct sources (up to 20) so the user sees every resolved source and can click to switch
    if (out.length >= 20) break;
    const countForLabel = labelCounts.get(label) ?? 0;
    labelCounts.set(label, countForLabel + 1);
    const displayLabel = countForLabel > 0 ? `${label} #${countForLabel + 1}` : label;

    // Proxy OFF by default (zero server load): stream directly from source CDN.
    // /api/stream-proxy is engaged only when custom request headers or http:// mixed-content require it,
    // or automatically in VideoPlayerModal if direct CDN playback hits CORS/network errors.
    const subtitles = extractSubtitlesFromSource(s.subtitles ?? topLevelSubs, hdrObj);
    const isHttpsPage =
      typeof window !== 'undefined' && window.location?.protocol === 'https:';
    const isMixedContentHttp = isHttpsPage && /^http:\/\//i.test(rawUrl);
    // Only pre-proxy when custom browser-blocked headers (Referer/Origin/Cookie/Authorization) are mandatory;
    // public User-Agent/Accept dicts play directly from CDN in <video> with automatic proxy retry if needed.
    const requiredHeaderKeys = new Set(['referer', 'referrer', 'origin', 'cookie', 'authorization']);
    const hasRequiredHeaders = Boolean(
      hdrObj &&
        Object.keys(hdrObj).some((k) => requiredHeaderKeys.has(k.trim().toLowerCase())),
    );
    const playUrl = isBackendProxyUrl(rawUrl)
      ? resolveBackendApiUrl(rawUrl)
      : isMixedContentHttp || hasRequiredHeaders
        ? buildStreamProxyUrl(rawUrl, hdrObj, { forceProxy: true })
        : rawUrl;

    out.push({
      url: playUrl,
      directUrl: rawUrl,
      label: displayLabel,
      quality,
      languages: langs,
      contentType: ct || undefined,
      headers: hdrObj,
      isHls: hls,
      isMkv: compat.isMkv,
      hasUnsupportedAudio: compat.hasUnsupportedAudio,
      rangeSupported: s._rangeSupported !== false,
      score: compat.score,
      isRelayFallback: false,
      runtimeSec:
        typeof topLevelRuntimeSec === 'number' && topLevelRuntimeSec > 30
          ? topLevelRuntimeSec
          : typeof s._runtimeSec === 'number' && s._runtimeSec > 30
            ? s._runtimeSec
            : undefined,
      subtitles: subtitles.length > 0 ? subtitles : undefined,
    });
  }

  return out;
}

const PLAYBACK_CANDIDATE_CACHE = new Map<
  string,
  { ts: number; data: PlaybackCandidate[]; fullResolved?: boolean }
>();
const PLAYBACK_INFLIGHT = new Map<string, Promise<PlaybackCandidate[]>>();
const BACKGROUND_SOURCES_INFLIGHT = new Map<string, Promise<PlaybackCandidate[]>>();
const BACKGROUND_LISTENERS = new Map<
  string,
  Set<(fullList: PlaybackCandidate[], isFinal: boolean) => void>
>();
const PLAYBACK_CACHE_TTL_MS = 4 * 60 * 1000;
const WARMED_STREAM_URLS = new Set<string>();

function addBackgroundListener(
  key: string,
  cb?: (fullList: PlaybackCandidate[], isFinal: boolean) => void,
): void {
  if (!cb) return;
  let set = BACKGROUND_LISTENERS.get(key);
  if (!set) {
    set = new Set();
    BACKGROUND_LISTENERS.set(key, set);
  }
  set.add(cb);
}

function notifyBackgroundListeners(
  key: string,
  fullList: PlaybackCandidate[],
  isFinal: boolean,
): void {
  const set = BACKGROUND_LISTENERS.get(key);
  if (!set || set.size === 0) return;
  for (const cb of Array.from(set)) {
    try {
      cb(fullList, isFinal);
    } catch {
      // ignore subscriber error
    }
  }
  if (isFinal) {
    BACKGROUND_LISTENERS.delete(key);
  }
}

function playbackCacheKey(
  item: CatalogItem,
  isSeries: boolean,
  season?: number,
  episode?: number,
): string {
  const id = getImdbId(item) || getTmdbId(item) || item.id || item.title.toLowerCase();
  const titleSlug = item.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `v3:${id}:${isSeries ? 'tv' : 'movie'}:${season ?? ''}:${episode ?? ''}:${titleSlug}`;
}

export function warmTopCandidateStream(candidate: PlaybackCandidate | undefined): void {
  if (!candidate || WARMED_STREAM_URLS.has(candidate.url)) return;
  if (!isBackendProxyUrl(candidate.url)) return;
  WARMED_STREAM_URLS.add(candidate.url);
  if (candidate.isHls) {
    void fetch(candidate.url, { method: 'GET', credentials: 'include' }).catch(() => {});
  } else {
    void fetch(candidate.url, {
      method: 'GET',
      credentials: 'include',
      headers: { Range: 'bytes=0-131071' },
    }).catch(() => {});
  }
}

export function peekCachedPlaybackCandidates(
  item: CatalogItem,
  season?: number,
  episode?: number,
): PlaybackCandidate[] | null {
  const isSeries =
    (season !== undefined && episode !== undefined) ||
    item.type === 'series' ||
    item.raw.media_type === 'tv' ||
    Boolean(item.raw.first_air_date);
  const key = playbackCacheKey(
    item,
    isSeries,
    isSeries ? season ?? 1 : undefined,
    isSeries ? episode ?? 1 : undefined,
  );
  const hit = PLAYBACK_CANDIDATE_CACHE.get(key);
  if (hit && Date.now() - hit.ts <= PLAYBACK_CACHE_TTL_MS) {
    return hit.data;
  }
  return null;
}

export function invalidatePlaybackCache(
  item: CatalogItem,
  season?: number,
  episode?: number,
): void {
  const isSeries =
    (season !== undefined && episode !== undefined) ||
    item.type === 'series' ||
    item.raw.media_type === 'tv' ||
    Boolean(item.raw.first_air_date);
  const key = playbackCacheKey(
    item,
    isSeries,
    isSeries ? season ?? 1 : undefined,
    isSeries ? episode ?? 1 : undefined,
  );
  PLAYBACK_CANDIDATE_CACHE.delete(key);
  PLAYBACK_INFLIGHT.delete(key);
  BACKGROUND_SOURCES_INFLIGHT.delete(key);
}

export function prefetchPlaybackCandidates(
  item: CatalogItem,
  season?: number,
  episode?: number,
): void {
  const existing = peekCachedPlaybackCandidates(item, season, episode);
  if (existing) {
    warmTopCandidateStream(existing[0]);
    return;
  }
  void resolvePlaybackCandidates(item, season, episode)
    .then((cands) => {
      warmTopCandidateStream(cands[0]);
    })
    .catch(() => {});
}

function mergeUniqueCandidates(
  primary: PlaybackCandidate[],
  extra: PlaybackCandidate[],
): PlaybackCandidate[] {
  const directSeen = new Set<string>();
  const relaySeen = new Set<string>();
  const directList: PlaybackCandidate[] = [];
  const relayList: PlaybackCandidate[] = [];

  for (const cand of [...primary, ...extra]) {
    if (cand.isRelayFallback) {
      if (!relaySeen.has(cand.directUrl)) {
        relaySeen.add(cand.directUrl);
        relayList.push(cand);
      }
    } else if (!directSeen.has(cand.directUrl)) {
      directSeen.add(cand.directUrl);
      directList.push(cand);
    }
  }
  directList.sort((a, b) => scorePlaybackCandidate(b) - scorePlaybackCandidate(a));
  relayList.sort((a, b) => scorePlaybackCandidate(b) - scorePlaybackCandidate(a));

  // Normalize duplicate display labels cleanly after merging across providers
  const baseLabelCounts = new Map<string, number>();
  const dedupDirect: PlaybackCandidate[] = [];
  for (const c of directList) {
    const base = c.label.replace(/\s+#\d+$/, '');
    const count = baseLabelCounts.get(base) ?? 0;
    if (count >= 4) continue;
    baseLabelCounts.set(base, count + 1);
    dedupDirect.push(count > 0 ? { ...c, label: `${base} #${count + 1}` } : { ...c, label: base });
    if (dedupDirect.length >= 24) break;
  }
  return [...dedupDirect, ...relayList];
}

export async function resolvePlaybackCandidates(
  item: CatalogItem,
  season?: number,
  episode?: number,
  onAllSourcesReady?: (fullList: PlaybackCandidate[], isFinal: boolean) => void,
  signal?: AbortSignal,
  forceRefresh = false,
): Promise<PlaybackCandidate[]> {
  const isSeries =
    (season !== undefined && episode !== undefined) ||
    item.type === 'series' ||
    item.raw.media_type === 'tv' ||
    Boolean(item.raw.first_air_date);

  const resolvedSeason = isSeries ? season ?? 1 : undefined;
  const resolvedEpisode = isSeries ? episode ?? 1 : undefined;
  const key = playbackCacheKey(item, isSeries, resolvedSeason, resolvedEpisode);

  const raceWithCallerSignal = <T,>(p: Promise<T>): Promise<T> => {
    if (!signal) return p;
    if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      p.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  };

  if (forceRefresh) {
    PLAYBACK_CANDIDATE_CACHE.delete(key);
    PLAYBACK_INFLIGHT.delete(key);
  } else {
    const cached = PLAYBACK_CANDIDATE_CACHE.get(key);
    if (cached && Date.now() - cached.ts <= PLAYBACK_CACHE_TTL_MS) {
      if (!cached.fullResolved && onAllSourcesReady) {
        if (BACKGROUND_SOURCES_INFLIGHT.has(key)) {
          addBackgroundListener(key, onAllSourcesReady);
        } else {
          onAllSourcesReady(cached.data, true);
        }
      }
      return cached.data;
    }

    const inflight = PLAYBACK_INFLIGHT.get(key);
    if (inflight) {
      addBackgroundListener(key, onAllSourcesReady);
      return raceWithCallerSignal(inflight);
    }
  }

  const imdbId = getImdbId(item);
  const yearNum = Number(item.year);
  const isAnime = isAnimeCatalogItem(item);

  const rawOrigTitle = String(item.raw?.original_title ?? item.raw?.original_name ?? '').trim();
  const rawRuntime = Number(item.raw?.runtime ?? 0);
  const rawOrigLang = String(item.raw?.original_language ?? '').trim();

  const body: Record<string, unknown> = {
    type: isSeries ? 'tv' : 'movie',
    title: item.title,
    ...(rawOrigTitle ? { originalTitle: rawOrigTitle } : {}),
    ...(Number.isFinite(rawRuntime) && rawRuntime > 0 ? { runtime: rawRuntime } : {}),
    ...(rawOrigLang ? { originalLanguage: rawOrigLang } : {}),
    isAnime,
    ...(forceRefresh ? { forceRefresh: true } : {}),
  };
  const tmdbId = getTmdbId(item);
  if (tmdbId) {
    body.tmdbId = tmdbId;
  }
  if (item.year) {
    body.year = Number.isFinite(yearNum) && yearNum > 0 ? yearNum : item.year;
  }
  if (isSeries) {
    body.season = resolvedSeason;
    body.episode = resolvedEpisode;
  }

  const catalogResolveBody: Record<string, unknown> = {
    ...body,
    type: isSeries ? 'series' : 'movie',
    itemId: String(item.id || tmdbId || imdbId || item.title),
    catalogId: String(item.raw?.catalog_id ?? item.raw?.catalogId ?? ''),
    catalogType: String(item.raw?.catalog_type ?? (isSeries ? 'series' : 'movie')),
  };

  const matchCriteria: MediaMatchCriteria = {
    title: item.title,
    year: item.year,
    isSeries,
    isAnime,
    season: resolvedSeason,
    episode: resolvedEpisode,
  };

  const matchesRequestedMedia = (res: Record<string, unknown>): boolean => {
    if (res._alive === false || res._mismatch === true) return false;
    if (imdbId && typeof res.imdbId === 'string' && res.imdbId.trim()) {
      if (res.imdbId.trim().toLowerCase() !== imdbId.trim().toLowerCase()) {
        return false;
      }
    }
    return true;
  };

  // Note: shared PLAYBACK_INFLIGHT requests intentionally do NOT pass caller `signal` to apiPost,
  // so unmounting/StrictMode/quick-switching never aborts or poisons an in-flight Next-EP resolution!
  const tryImdbSingle = async (): Promise<PlaybackCandidate[]> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await apiPost<Record<string, unknown>>('/playback/imdb', body);
      if (res.status === 'processing' && attempt < 3) {
        await new Promise((r) => setTimeout(r, 650));
        continue;
      }
      if (!matchesRequestedMedia(res)) {
        throw new Error('Playback stream mismatch or unavailable');
      }
      if (isPlayableStreamUrl(res.url)) {
        const resRuntime = Number(res.runtimeSec ?? 0) || undefined;
        const ranked = buildCandidatesFromSources(
          [
            {
              url: res.url,
              provider: res.provider,
              quality: res.quality,
              languages: res.languages,
              description: res.description,
              title: res.title,
              headers: res.headers,
              behaviorHints: res.behaviorHints,
              contentType: res.contentType,
              subtitles: res.subtitles,
              _alive: res._alive,
              _mismatch: res._mismatch,
              _rangeSupported: res._rangeSupported,
            },
          ],
          res.subtitles,
          matchCriteria,
          resRuntime,
        );
        if (ranked.length > 0) return ranked;
      }
      break;
    }
    throw new Error('No direct stream available');
  };

  let responseHasMoreSources = false;

  const tryImdbSources = async (): Promise<PlaybackCandidate[]> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await apiPost<Record<string, unknown>>('/playback/imdb/sources', body);
      if (res.status === 'processing' && attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      if (!matchesRequestedMedia(res)) {
        throw new Error('Multi-quality streams mismatched');
      }
      const resRuntime = Number(res.runtimeSec ?? 0) || undefined;
      if (res.streamtapeDirectHit === true || res.hasMoreSources === true || res.allSourcesLoaded === false) {
        responseHasMoreSources = true;
      }
      if (Array.isArray(res.sources) && res.sources.length > 0) {
        const ranked = buildCandidatesFromSources(
          res.sources as RawPlaybackSource[],
          res.subtitles,
          matchCriteria,
          resRuntime,
        );
        if (ranked.length > 0) return ranked;
      }
      if (typeof res.url === 'string' && res.url) {
        const ranked = buildCandidatesFromSources(
          [res as unknown as RawPlaybackSource],
          res.subtitles,
          matchCriteria,
          resRuntime,
        );
        if (ranked.length > 0) return ranked;
      }
      break;
    }
    throw new Error('No multi-quality streams available');
  };

  const tryCatalogEndpoint = async (): Promise<PlaybackCandidate[]> => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await apiPost<Record<string, unknown>>('/playback/addon', catalogResolveBody);
      if (result.status === 'processing' && attempt < 2) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      if (!matchesRequestedMedia(result)) {
        throw new Error('Catalog stream mismatch');
      }
      const resRuntime = Number(result.runtimeSec ?? 0) || undefined;
      if (Array.isArray(result.sources) && result.sources.length > 0) {
        const ranked = buildCandidatesFromSources(
          result.sources as RawPlaybackSource[],
          result.subtitles,
          matchCriteria,
          resRuntime,
        );
        if (ranked.length > 0) return ranked;
      }
      if (isPlayableStreamUrl(result.url)) {
        const ranked = buildCandidatesFromSources(
          [
            {
              url: result.url,
              provider: result.provider,
              quality: result.quality,
              languages: result.languages,
              description: result.description,
              title: result.title,
              headers: result.headers,
              behaviorHints: result.behaviorHints,
              contentType: result.contentType,
              subtitles: result.subtitles,
              _alive: result._alive,
              _mismatch: result._mismatch,
              _rangeSupported: result._rangeSupported,
            },
          ],
          result.subtitles,
          matchCriteria,
          resRuntime,
        );
        if (ranked.length > 0) return ranked;
      }
      throw new Error(
        String(
          result.error ??
            result.reason ??
            'Playback stream unavailable for this title.',
        ),
      );
    }
    throw new Error('Playback stream unavailable for this title.');
  };

  const tryTmdbEndpoint = async (): Promise<PlaybackCandidate[]> => {
    if (!tmdbId) throw new Error('No TMDB ID available');
    const res = await apiPost<Record<string, unknown>>('/playback/tmdb', {
      ...body,
      ...(imdbId ? { imdbId } : {}),
      tmdbId,
    });
    if (!matchesRequestedMedia(res)) {
      throw new Error('TMDB stream mismatch');
    }
    const resRuntime = Number(res.runtimeSec ?? 0) || undefined;
    if (res.streamtapeDirectHit === true || res.hasMoreSources === true || res.allSourcesLoaded === false) {
      responseHasMoreSources = true;
    }
    if (Array.isArray(res.sources) && res.sources.length > 0) {
      const ranked = buildCandidatesFromSources(
        res.sources as RawPlaybackSource[],
        res.subtitles,
        matchCriteria,
        resRuntime,
      );
      if (ranked.length > 0) return ranked;
    }
    if (isPlayableStreamUrl(res.url)) {
      const ranked = buildCandidatesFromSources(
        [res as unknown as RawPlaybackSource],
        res.subtitles,
        matchCriteria,
        resRuntime,
      );
      if (ranked.length > 0) return ranked;
    }
    throw new Error('No TMDB-matched stream available');
  };

  addBackgroundListener(key, onAllSourcesReady);

  const promise = (async (): Promise<PlaybackCandidate[]> => {
    let firstAvailable: PlaybackCandidate[] = [];
    const resolveStartMs = Date.now();

    const runStep = async (fn: () => Promise<PlaybackCandidate[]>): Promise<boolean> => {
      try {
        const res = await fn();
        if (res.length > 0) {
          firstAvailable = res;
          return true;
        }
      } catch {
        // try next fallback step
      }
      return false;
    };

    const runPass = async (): Promise<boolean> => {
      // Both /playback/imdb/sources and /playback/tmdb cross-resolve IMDb+TMDB+Title+Year
      // and race all providers in parallel; always allow TMDB/addon fallback if primary returned empty!
      if (imdbId) {
        body.imdbId = imdbId;
        if (await runStep(tryImdbSources)) return true;
        if (tmdbId && Date.now() - resolveStartMs < 32000 && (await runStep(tryTmdbEndpoint))) {
          return true;
        }
        if (Date.now() - resolveStartMs < 36000 && (await runStep(tryImdbSingle))) return true;
      } else if (tmdbId) {
        if (await runStep(tryTmdbEndpoint)) return true;
        if (Date.now() - resolveStartMs < 34000 && (await runStep(tryCatalogEndpoint))) return true;
      } else {
        if (await runStep(tryCatalogEndpoint)) return true;
      }
      return false;
    };

    const foundFirstPass = await runPass();
    // Automatic forceRefresh recovery pass if pass 1 returned empty due to cold upstream scrape / transient timeout
    if (!foundFirstPass && Date.now() - resolveStartMs < 38000) {
      await new Promise((r) => setTimeout(r, 350));
      body.forceRefresh = true;
      catalogResolveBody.forceRefresh = true;
      if (imdbId) {
        body.imdbId = imdbId;
        if (!(await runStep(tryImdbSources)) && tmdbId) {
          await runStep(tryTmdbEndpoint);
        }
      } else if (tmdbId) {
        if (!(await runStep(tryTmdbEndpoint))) {
          await runStep(tryCatalogEndpoint);
        }
      } else {
        await runStep(tryCatalogEndpoint);
      }
    }

    if (firstAvailable.length === 0) {
      BACKGROUND_LISTENERS.delete(key);
      throw new Error('Playback stream unavailable for this title.');
    }

    // If fast provider (e.g. Streamtape direct hit or first winner) returned early, mark fullResolved
    // only when backend confirms allSourcesLoaded === true (and has no more pending background sources).
    const isAlreadyFullyResolved = !responseHasMoreSources && firstAvailable.length >= 4;

    PLAYBACK_CANDIDATE_CACHE.set(key, {
      ts: Date.now(),
      data: firstAvailable,
      fullResolved: isAlreadyFullyResolved,
    });
    warmTopCandidateStream(firstAvailable[0]);
    notifyBackgroundListeners(key, firstAvailable, isAlreadyFullyResolved);
    return firstAvailable;
  })()
    .catch((err) => {
      BACKGROUND_LISTENERS.delete(key);
      throw err;
    })
    .finally(() => {
      PLAYBACK_INFLIGHT.delete(key);
    });

  PLAYBACK_INFLIGHT.set(key, promise);
  return raceWithCallerSignal(promise);
}

export async function loadBackgroundPlaybackSources(
  item: CatalogItem,
  season?: number,
  episode?: number,
  onAllSourcesReady?: (fullList: PlaybackCandidate[], isFinal: boolean) => void,
): Promise<PlaybackCandidate[]> {
  const isSeries =
    (season !== undefined && episode !== undefined) ||
    item.type === 'series' ||
    item.raw.media_type === 'tv' ||
    Boolean(item.raw.first_air_date);

  const resolvedSeason = isSeries ? season ?? 1 : undefined;
  const resolvedEpisode = isSeries ? episode ?? 1 : undefined;
  const key = playbackCacheKey(item, isSeries, resolvedSeason, resolvedEpisode);

  const cached = PLAYBACK_CANDIDATE_CACHE.get(key);
  if (cached?.fullResolved && Date.now() - cached.ts <= PLAYBACK_CACHE_TTL_MS) {
    onAllSourcesReady?.(cached.data, true);
    return cached.data;
  }

  addBackgroundListener(key, onAllSourcesReady);

  const existingBg = BACKGROUND_SOURCES_INFLIGHT.get(key);
  if (existingBg) return existingBg;

  const imdbId = getImdbId(item);
  const bgTmdbId = getTmdbId(item);
  if (!imdbId && !bgTmdbId) {
    const data = cached?.data ?? [];
    notifyBackgroundListeners(key, data, true);
    return data;
  }

  const yearNum = Number(item.year);
  const isAnime = isAnimeCatalogItem(item);
  const bgOrigTitle = String(item.raw?.original_title ?? item.raw?.original_name ?? '').trim();
  const bgRuntime = Number(item.raw?.runtime ?? 0);
  const bgOrigLang = String(item.raw?.original_language ?? '').trim();
  const body: Record<string, unknown> = {
    type: isSeries ? 'tv' : 'movie',
    title: item.title,
    ...(bgOrigTitle ? { originalTitle: bgOrigTitle } : {}),
    ...(Number.isFinite(bgRuntime) && bgRuntime > 0 ? { runtime: bgRuntime } : {}),
    ...(bgOrigLang ? { originalLanguage: bgOrigLang } : {}),
    ...(imdbId ? { imdbId } : {}),
    ...(bgTmdbId ? { tmdbId: bgTmdbId } : {}),
    isAnime,
    allSources: true,
  };
  if (item.year) {
    body.year = Number.isFinite(yearNum) && yearNum > 0 ? yearNum : item.year;
  }
  if (isSeries) {
    body.season = resolvedSeason;
    body.episode = resolvedEpisode;
  }

  const bgMatchCriteria: MediaMatchCriteria = {
    title: item.title,
    year: item.year,
    isSeries,
    isAnime,
    season: resolvedSeason,
    episode: resolvedEpisode,
  };

  const bgPromise = (async (): Promise<PlaybackCandidate[]> => {
    const baseList = PLAYBACK_CANDIDATE_CACHE.get(key)?.data ?? [];
    try {
      // Allow server's background Promise.allSettled to finish merging remaining legs into cache
      // so this background fetch hits X-Cache: HIT without re-scraping upstream servers.
      await new Promise((r) => setTimeout(r, 1800));
      let extra: PlaybackCandidate[] = [];
      const endpoint = imdbId ? '/playback/imdb/sources' : '/playback/tmdb';
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await apiPost<Record<string, unknown>>(endpoint, body);
        if (res.status === 'processing' && attempt < 1) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        if (res._mismatch === true) break;
        if (imdbId && typeof res.imdbId === 'string' && res.imdbId.trim()) {
          if (res.imdbId.trim().toLowerCase() !== imdbId.trim().toLowerCase()) {
            break;
          }
        }
        const resRuntime = Number(res.runtimeSec ?? 0) || undefined;
        if (Array.isArray(res.sources) && res.sources.length > 0) {
          extra = buildCandidatesFromSources(
            res.sources as RawPlaybackSource[],
            res.subtitles,
            bgMatchCriteria,
            resRuntime,
          );
          break;
        }
        if (typeof res.url === 'string' && res.url) {
          extra = buildCandidatesFromSources(
            [res as unknown as RawPlaybackSource],
            res.subtitles,
            bgMatchCriteria,
            resRuntime,
          );
          break;
        }
        break;
      }
      const merged =
        extra.length > 0 ? mergeUniqueCandidates(baseList, extra) : baseList;
      PLAYBACK_CANDIDATE_CACHE.set(key, {
        ts: Date.now(),
        data: merged,
        fullResolved: true,
      });
      notifyBackgroundListeners(key, merged, true);
      return merged;
    } catch {
      PLAYBACK_CANDIDATE_CACHE.set(key, {
        ts: Date.now(),
        data: baseList,
        fullResolved: true,
      });
      notifyBackgroundListeners(key, baseList, true);
      return baseList;
    } finally {
      BACKGROUND_SOURCES_INFLIGHT.delete(key);
    }
  })();

  BACKGROUND_SOURCES_INFLIGHT.set(key, bgPromise);
  return bgPromise;
}

export function isPlaybackFullyResolved(
  item: CatalogItem,
  season?: number,
  episode?: number,
): boolean {
  const isSeries =
    (season !== undefined && episode !== undefined) ||
    item.type === 'series' ||
    item.raw.media_type === 'tv' ||
    Boolean(item.raw.first_air_date);
  const key = playbackCacheKey(
    item,
    isSeries,
    isSeries ? season ?? 1 : undefined,
    isSeries ? episode ?? 1 : undefined,
  );
  const hit = PLAYBACK_CANDIDATE_CACHE.get(key);
  return Boolean(hit?.fullResolved) && !BACKGROUND_SOURCES_INFLIGHT.has(key);
}

export async function resolvePlaybackSource(
  item: CatalogItem,
  season?: number,
  episode?: number,
): Promise<{ url: string; label: string }> {
  const candidates = await resolvePlaybackCandidates(item, season, episode);
  return {
    url: candidates[0].url,
    label: candidates[0].label,
  };
}

export function requestStreamtapeMirrorForCandidate(
  _item: CatalogItem,
  _candidate: PlaybackCandidate | undefined,
  _season?: number,
  _episode?: number,
): void {
  // Background mirroring intentionally disabled to prevent server load.
}

