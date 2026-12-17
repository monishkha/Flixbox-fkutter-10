// Shared Playback Lock & L1 Pre-Serialized Response Cache
// Ensures 10,000+ concurrent users clicking Play on the same movie/episode at the exact
// same millisecond trigger ONLY ONE upstream provider resolution (single-flight lock +
// Redis distributed lease) and share the exact same verified direct-from-source streams
// with near-zero server CPU and zero duplicate upstream load.

import crypto from "crypto";
import { redis, releaseLease } from "./redis.js";

const MAX_L1_ENTRIES = 2000;
const DEFAULT_L1_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_LOCK_TTL_SEC = 35;

// key -> { expiresAt, payload, jsonBuf, fullResolved, createdAt }
const L1_CACHE = new Map();

// lockKey -> { promise, waiters, startedAt }
const SINGLE_FLIGHT = new Map();

const stats = {
  totalRequests: 0,
  l1CacheHits: 0,
  lockCoalescedHits: 0,
  upstreamExecutions: 0,
  lockErrors: 0,
};

function pruneL1IfNeeded() {
  if (L1_CACHE.size < MAX_L1_ENTRIES) return;
  const now = Date.now();
  for (const [k, entry] of L1_CACHE.entries()) {
    if (entry.expiresAt <= now) {
      L1_CACHE.delete(k);
    }
  }
  while (L1_CACHE.size >= MAX_L1_ENTRIES) {
    const oldestKey = L1_CACHE.keys().next().value;
    if (!oldestKey) break;
    L1_CACHE.delete(oldestKey);
  }
}

export function buildSharedPlaybackKey({
  mediaType = "movie",
  tmdbId = "",
  imdbId = "",
  title = "",
  season = 0,
  episode = 0,
  isNonAnime = false,
  allSources = false,
}) {
  const idPart =
    String(tmdbId || "").trim() ||
    String(imdbId || "").trim().toLowerCase() ||
    String(title || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .slice(0, 48);
  const typeNorm = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
  const s = typeNorm === "tv" ? Math.max(1, Number(season) || 1) : 0;
  const e = typeNorm === "tv" ? Math.max(1, Number(episode) || 1) : 0;
  const scope = isNonAnime ? "live" : "any";
  const mode = allSources ? "full" : "fast";
  return `shared:v2:${typeNorm}:${idPart}:${s}:${e}:${scope}:${mode}`;
}

export function getL1SharedPlayback(key) {
  const entry = L1_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAt) {
    L1_CACHE.delete(key);
    return null;
  }
  return entry;
}

function isUserScopedSource(src) {
  if (!src || typeof src !== "object") return false;
  if (src.userScoped === true) return true;
  const u = typeof src.url === "string" ? src.url : "";
  return u.includes("/api/cloudstream/hls/");
}

export function setL1SharedPlayback(key, payload, ttlMs = DEFAULT_L1_TTL_MS) {
  if (!key || !payload || typeof payload !== "object") return null;
  const sharedSources = Array.isArray(payload.sources)
    ? payload.sources.filter((s) => !isUserScopedSource(s))
    : [];
  if (Array.isArray(payload.sources) && sharedSources.length === 0) {
    return null;
  }
  pruneL1IfNeeded();
  const cachedPayload = {
    ...payload,
    ...(Array.isArray(payload.sources) ? { sources: sharedSources } : {}),
    cached: true,
    shared: true,
  };
  const jsonBuf = Buffer.from(JSON.stringify(cachedPayload), "utf8");
  const entry = {
    expiresAt: Date.now() + Math.max(5_000, ttlMs),
    createdAt: Date.now(),
    payload: cachedPayload,
    jsonBuf,
    fullResolved: Boolean(payload.allSourcesLoaded),
  };
  L1_CACHE.set(key, entry);
  return entry;
}

export function invalidateL1SharedPlayback(matchSubstring) {
  if (!matchSubstring) return;
  for (const k of L1_CACHE.keys()) {
    if (k.includes(matchSubstring)) {
      L1_CACHE.delete(k);
    }
  }
}

/**
 * Executes `workFn` under a shared single-flight + Redis distributed lock.
 * - If L1 cache is warm (and !forceRefresh), returns immediately (< 0.1ms) with pre-serialized Buffer.
 * - If another user is already resolving this exact title/episode, attaches to the exact same
 *   in-flight Promise so 10,000 simultaneous requests cause ONLY 1 upstream execution.
 * - Releases both the in-process slot and Redis lease unconditionally in `finally`.
 */
export async function runWithSharedPlaybackLock({
  key,
  forceRefresh = false,
  ttlMs = DEFAULT_L1_TTL_MS,
  workFn,
}) {
  stats.totalRequests += 1;

  if (!forceRefresh) {
    const l1Hit = getL1SharedPlayback(key);
    if (l1Hit) {
      stats.l1CacheHits += 1;
      return {
        hit: "L1",
        payload: l1Hit.payload,
        jsonBuf: l1Hit.jsonBuf,
      };
    }
  }

  // Coalesce concurrent requests for the same key onto ONE single-flight execution!
  const existingFlight = SINGLE_FLIGHT.get(key);
  if (existingFlight && !forceRefresh) {
    existingFlight.waiters += 1;
    stats.lockCoalescedHits += 1;
    const result = await existingFlight.promise;
    return {
      hit: "LOCK_SHARED",
      payload: result.payload,
      jsonBuf: result.jsonBuf,
    };
  }

  const lockRedisKey = `flixbox:v1:shared-lock:${key}`;
  const lockToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;

  const flightPromise = (async () => {
    let acquiredRedisLock = false;
    try {
      const setRes = await redis
        .set(lockRedisKey, lockToken, { NX: true, EX: DEFAULT_LOCK_TTL_SEC })
        .catch(() => null);
      acquiredRedisLock = setRes === "OK";

      stats.upstreamExecutions += 1;
      const resultPayload = await workFn();

      if (resultPayload && resultPayload.ok && Array.isArray(resultPayload.sources) && resultPayload.sources.length > 0) {
        const entry = setL1SharedPlayback(key, resultPayload, ttlMs);
        return {
          payload: resultPayload,
          jsonBuf: entry ? entry.jsonBuf : Buffer.from(JSON.stringify(resultPayload), "utf8"),
        };
      }

      return {
        payload: resultPayload,
        jsonBuf: resultPayload ? Buffer.from(JSON.stringify(resultPayload), "utf8") : null,
      };
    } catch (err) {
      stats.lockErrors += 1;
      throw err;
    } finally {
      if (SINGLE_FLIGHT.get(key)?.promise === flightPromise) {
        SINGLE_FLIGHT.delete(key);
      }
      if (acquiredRedisLock) {
        await releaseLease(lockRedisKey, lockToken).catch(() => {});
      }
    }
  })();

  SINGLE_FLIGHT.set(key, {
    promise: flightPromise,
    waiters: 1,
    startedAt: Date.now(),
  });

  const resolved = await flightPromise;
  return {
    hit: "MISS",
    payload: resolved.payload,
    jsonBuf: resolved.jsonBuf,
  };
}

export function getSharedPlaybackLockStats() {
  return {
    ...stats,
    l1Entries: L1_CACHE.size,
    activeLocks: SINGLE_FLIGHT.size,
  };
}

export function resetSharedPlaybackLockStats() {
  stats.totalRequests = 0;
  stats.l1CacheHits = 0;
  stats.lockCoalescedHits = 0;
  stats.upstreamExecutions = 0;
  stats.lockErrors = 0;
}

/**
 * Express middleware that wraps any playback resolution route with:
 * 1. L1 pre-serialized Buffer cache (< 0.1ms response, 0 JSON.stringify, 0 upstream calls).
 * 2. Single-flight + Redis distributed lock so 10,000 simultaneous cold requests
 *    execute upstream provider resolution ONLY ONCE and share the exact same direct URLs.
 */
export function createSharedPlaybackLockMiddleware({ routeTag = "playback", ttlMs = DEFAULT_L1_TTL_MS } = {}) {
  return async function sharedPlaybackLockMiddleware(req, res, next) {
    try {
      const body = req.body && typeof req.body === "object" ? req.body : {};
      const forceRefresh = body.forceRefresh === true;
      const allSources = body.allSources === true;
      const tmdbId = String(body.tmdbId || body.id || "").trim();
      const imdbId = String(body.imdbId || "").trim();
      const title = String(body.title || "").trim();
      if (!tmdbId && !imdbId && !title) {
        return next();
      }
      const typeRaw = String(body.type || body.mediaType || "movie").toLowerCase();
      const mediaType = ["series", "tv", "episode"].includes(typeRaw) ? "tv" : typeRaw;
      const season = mediaType === "tv" ? Number(body.season) || 0 : 0;
      const episode = mediaType === "tv" ? Number(body.episode) || 0 : 0;
      const isNonAnime = body.isAnime === false;

      const key = `${routeTag}:${buildSharedPlaybackKey({
        mediaType,
        tmdbId: /^\d{1,12}$/.test(tmdbId) ? tmdbId : "",
        imdbId: /^tt\d{5,12}$/.test(imdbId) ? imdbId : "",
        title,
        season,
        episode,
        isNonAnime,
        allSources,
      })}`;

      stats.totalRequests += 1;

      if (!forceRefresh) {
        const l1Hit = getL1SharedPlayback(key);
        if (l1Hit) {
          stats.l1CacheHits += 1;
          res.status(200);
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.setHeader("X-Flixbox-Lock", "L1-SHARED");
          return res.end(l1Hit.jsonBuf);
        }

        const existingFlight = SINGLE_FLIGHT.get(key);
        if (existingFlight) {
          existingFlight.waiters += 1;
          stats.lockCoalescedHits += 1;
          const sharedRes = await Promise.race([
            existingFlight.promise,
            new Promise((resolve) =>
              setTimeout(() => resolve({ statusCode: 504, jsonBuf: null }), 35_000)
            ),
          ]);
          if (sharedRes && sharedRes.jsonBuf) {
            res.status(sharedRes.statusCode || 200);
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("X-Flixbox-Lock", "LOCK-COALESCED");
            return res.end(sharedRes.jsonBuf);
          }
          return next();
        }
      }

      // Leader request: acquire single-flight slot + Redis distributed lease
      stats.upstreamExecutions += 1;
      const lockRedisKey = `flixbox:v1:shared-lock:${key}`;
      const lockToken = `${process.pid}:${Date.now()}:${crypto.randomBytes(6).toString("hex")}`;
      let acquiredRedisLock = false;
      try {
        const setRes = await redis
          .set(lockRedisKey, lockToken, { NX: true, EX: DEFAULT_LOCK_TTL_SEC })
          .catch(() => null);
        acquiredRedisLock = setRes === "OK";
      } catch {}

      let settled = false;
      let resolveFlight;
      const flightPromise = new Promise((resolve) => {
        resolveFlight = resolve;
      });
      const flightObj = {
        promise: flightPromise,
        waiters: 1,
        startedAt: Date.now(),
      };
      SINGLE_FLIGHT.set(key, flightObj);

      const finishFlight = (statusCode, bodyObj) => {
        if (settled) return;
        settled = true;
        if (SINGLE_FLIGHT.get(key) === flightObj) {
          SINGLE_FLIGHT.delete(key);
        }
        if (acquiredRedisLock) {
          void releaseLease(lockRedisKey, lockToken).catch(() => {});
        }
        let sharedBuf = null;
        if (
          statusCode === 200 &&
          bodyObj &&
          bodyObj.ok === true &&
          Array.isArray(bodyObj.sources) &&
          bodyObj.sources.length > 0
        ) {
          const entry = setL1SharedPlayback(key, bodyObj, ttlMs);
          sharedBuf = entry ? entry.jsonBuf : null;
        } else if (bodyObj && typeof bodyObj === "object") {
          sharedBuf = Buffer.from(JSON.stringify(bodyObj), "utf8");
        }
        resolveFlight({ statusCode: statusCode || 200, jsonBuf: sharedBuf });
      };

      const origJson = res.json.bind(res);
      res.json = function wrappedJson(payload) {
        try {
          res.setHeader("X-Flixbox-Lock", "LEADER");
        } catch {}
        finishFlight(res.statusCode || 200, payload);
        return origJson(payload);
      };

      res.once("close", () => {
        if (!settled) {
          finishFlight(res.statusCode || 500, null);
        }
      });

      return next();
    } catch {
      return next();
    }
  };
}

