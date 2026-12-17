import { Readable, PassThrough } from "node:stream";

// Shared multi-user backend stream cache & live in-flight fanout engine.
// Serves concurrent viewers from a single upstream fetch + bounded RAM LRU cache
// so multiple users watching the same movie/HLS stream share cached bytes with zero duplicate upstream load.

const MAX_CACHE_BYTES = 16 * 1024 * 1024; // 16 MB shared RAM LRU (low-memory profile)
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;   // Max 2 MB per cached HLS segment / Range chunk
const MAX_INFLIGHT_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_JOIN_REPLAY_BYTES = 1 * 1024 * 1024;
const DEFAULT_TTL_MS = 10 * 60 * 1000;     // 10 min hot stream window
const PLAYLIST_TTL_MS = 2 * 60 * 1000;     // 2 min VOD playlist cache

const cache = new Map(); // key -> { body: Buffer, headers: Record<string, string>, status: number, expiresAt: number }
const inflight = new Map(); // key -> Flight
let cacheBytes = 0;
let inflightBufferBytes = 0;

function evictExpiredAndOverflow(neededBytes = 0) {
  const now = Date.now();
  for (const [k, entry] of cache) {
    if (entry.expiresAt <= now) {
      cache.delete(k);
      cacheBytes -= entry.body.length;
    }
  }
  while (cache.size > 0 && cacheBytes + neededBytes > MAX_CACHE_BYTES) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    const oldest = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldest) cacheBytes -= oldest.body.length;
  }
}

export function getCachedStreamChunk(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    cacheBytes -= entry.body.length;
    return null;
  }
  // Refresh LRU order
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

export function saveCachedStreamChunk(key, { body, headers, status = 200, ttlMs = DEFAULT_TTL_MS }) {
  if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_ENTRY_BYTES) {
    return;
  }
  const prev = cache.get(key);
  if (prev) {
    cache.delete(key);
    cacheBytes -= prev.body.length;
  }
  evictExpiredAndOverflow(body.length);
  if (cacheBytes + body.length > MAX_CACHE_BYTES) return;
  cache.set(key, {
    body,
    headers: { ...headers },
    status,
    expiresAt: Date.now() + ttlMs,
  });
  cacheBytes += body.length;
}

export function getCachedPlaylist(key) {
  const entry = getCachedStreamChunk(`m3u8:${key}`);
  return entry ? entry.body.toString("utf8") : null;
}

export function saveCachedPlaylist(key, text, isLive = false) {
  if (typeof text !== "string" || !text.length || text.length > 2 * 1024 * 1024) return;
  saveCachedStreamChunk(`m3u8:${key}`, {
    body: Buffer.from(text, "utf8"),
    headers: { "content-type": "application/vnd.apple.mpegurl; charset=utf-8" },
    status: 200,
    ttlMs: isLive ? 8_000 : PLAYLIST_TTL_MS,
  });
}

function clearFlightBuffer(flight) {
  if (flight.bufferedBytes > 0) {
    inflightBufferBytes = Math.max(0, inflightBufferBytes - flight.bufferedBytes);
    flight.bufferedBytes = 0;
  }
  flight.chunks = [];
}

function safeDestroyStream(stream, err) {
  if (!stream || stream.destroyed) return;
  if (err && stream.listenerCount("error") > 0) {
    stream.destroy(err);
  } else {
    stream.destroy();
  }
}

function subscribeToFlight(flight, viewerSignal) {
  if (flight.done || flight.totalBytes > MAX_JOIN_REPLAY_BYTES) {
    return null;
  }

  const stream = new PassThrough({ highWaterMark: 512 * 1024 });

  for (const chunk of flight.chunks) {
    stream.write(chunk);
    if (stream.writableLength > 4 * 1024 * 1024) {
      safeDestroyStream(stream);
      return null;
    }
  }

  flight.subscribers.add(stream);

  const remove = () => {
    flight.subscribers.delete(stream);
    if (!flight.done && flight.subscribers.size === 0) {
      flight.controller.abort(new Error("no_viewers"));
    }
  };

  stream.once("close", remove);

  if (viewerSignal) {
    if (viewerSignal.aborted) {
      safeDestroyStream(stream);
      return null;
    }
    viewerSignal.addEventListener(
      "abort",
      () => {
        safeDestroyStream(stream, new Error("viewer_disconnected"));
      },
      { once: true }
    );
  }

  return stream;
}

function startSharedFlight(flight, fetcher, ttlMs) {
  void (async () => {
    try {
      const result = await fetcher(flight.controller.signal);
      const response = result?.response || result;
      if (!response || (response.status !== 200 && response.status !== 206) || !response.body) {
        await response?.body?.cancel?.().catch(() => {});
        flight.resolveMeta(null);
        for (const sub of flight.subscribers) {
          safeDestroyStream(sub);
        }
        flight.subscribers.clear();
        return;
      }

      const contentType = String(response.headers.get("content-type") || "").toLowerCase();
      if (contentType.includes("text/html") || contentType.includes("mpegurl") || contentType.includes("m3u8")) {
        await response.body.cancel().catch(() => {});
        flight.resolveMeta(null);
        for (const sub of flight.subscribers) {
          safeDestroyStream(sub);
        }
        flight.subscribers.clear();
        return;
      }

      const headers = {};
      for (const name of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "last-modified",
        "etag",
      ]) {
        const val = response.headers.get(name);
        if (val !== null) headers[name] = val;
      }

      flight.headers = headers;
      flight.status = response.status;
      flight.resolveMeta({
        headers,
        status: response.status,
        finalUrl: result?.finalUrl || "",
      });

      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        flight.totalBytes += chunk.length;

        if (
          flight.cacheable &&
          flight.totalBytes <= MAX_ENTRY_BYTES &&
          inflightBufferBytes + chunk.length <= MAX_INFLIGHT_BUFFER_BYTES
        ) {
          flight.chunks.push(chunk);
          flight.bufferedBytes += chunk.length;
          inflightBufferBytes += chunk.length;
        } else {
          flight.cacheable = false;
          clearFlightBuffer(flight);
        }

        for (const sub of [...flight.subscribers]) {
          if (sub.destroyed) {
            flight.subscribers.delete(sub);
            continue;
          }
          sub.write(chunk);
          if (sub.writableLength > 4 * 1024 * 1024) {
            safeDestroyStream(sub, new Error("viewer_backpressure"));
          }
        }
      }

      const declaredLen = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(declaredLen) &&
        declaredLen >= 0 &&
        flight.totalBytes !== declaredLen
      ) {
        throw new Error("shared_stream_length_mismatch");
      }

      flight.done = true;
      for (const sub of flight.subscribers) {
        sub.end();
      }
      flight.subscribers.clear();

      if (flight.cacheable && flight.bufferedBytes > 0) {
        const body = Buffer.concat(flight.chunks, flight.bufferedBytes);
        saveCachedStreamChunk(flight.key, {
          body,
          headers,
          status: response.status,
          ttlMs,
        });
      }

      clearFlightBuffer(flight);
    } catch (err) {
      flight.resolveMeta(null);
      for (const sub of flight.subscribers) {
        safeDestroyStream(sub, err);
      }
      flight.subscribers.clear();
    } finally {
      flight.done = true;
      clearFlightBuffer(flight);
      if (inflight.get(flight.key) === flight) {
        inflight.delete(flight.key);
      }
    }
  })();
}

/**
 * Serves a shared cached chunk/segment from RAM if present, or joins an existing
 * live upstream flight (fanout), or initiates a single shared upstream fetch.
 */
export async function getSharedStreamChunk(key, fetcher, viewerSignal, { ttlMs = DEFAULT_TTL_MS } = {}) {
  const hit = getCachedStreamChunk(key);
  if (hit) {
    return {
      stream: Readable.from([hit.body]),
      headers: new Headers(hit.headers),
      status: hit.status,
      cacheStatus: "HIT",
    };
  }

  let flight = inflight.get(key);
  let isNew = false;

  if (!flight) {
    flight = {
      key,
      controller: new AbortController(),
      subscribers: new Set(),
      chunks: [],
      bufferedBytes: 0,
      totalBytes: 0,
      cacheable: true,
      done: false,
      headers: null,
      status: 200,
      resolveMeta: null,
      metaPromise: null,
    };
    flight.metaPromise = new Promise((resolve) => {
      flight.resolveMeta = resolve;
    });
    inflight.set(key, flight);
    isNew = true;
  }

  const stream = subscribeToFlight(flight, viewerSignal);
  if (!stream) return null;

  if (isNew) {
    startSharedFlight(flight, fetcher, ttlMs);
  }

  const meta = await flight.metaPromise;
  if (!meta || stream.destroyed) {
    stream.destroy();
    return null;
  }

  return {
    stream,
    headers: new Headers(meta.headers),
    status: meta.status,
    finalUrl: meta.finalUrl || "",
    cacheStatus: isNew ? "MISS" : "SHARED-FANOUT",
  };
}

export function getSharedStreamCacheStats() {
  return {
    entries: cache.size,
    usedBytes: cacheBytes,
    maxBytes: MAX_CACHE_BYTES,
    headEntries: headCache.size,
    headUsedBytes: headCacheBytes,
    headMaxBytes: MAX_HEAD_CACHE_BYTES,
    activeFlights: inflight.size,
  };
}

// Dedicated Head-Prefix LRU cache (first 0..4MB of active streams).
// Allows instant 0ms RAM responses for FFmpeg/browser `Range: bytes=0-` and early header seeks
// without opening redundant upstream TLS connections on every mid-movie seek.
const MAX_HEAD_CACHE_BYTES = 12 * 1024 * 1024;
const MAX_HEAD_ENTRY_BYTES = 2 * 1024 * 1024;
const HEAD_TTL_MS = 10 * 60 * 1000;

const headCache = new Map(); // urlKey -> { body: Buffer, totalSize: number, contentType: string, expiresAt: number }
let headCacheBytes = 0;

function evictHeadCache(neededBytes = 0) {
  const now = Date.now();
  for (const [k, entry] of headCache) {
    if (entry.expiresAt <= now) {
      headCache.delete(k);
      headCacheBytes -= entry.body.length;
    }
  }
  while (headCache.size > 0 && headCacheBytes + neededBytes > MAX_HEAD_CACHE_BYTES) {
    const oldestKey = headCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = headCache.get(oldestKey);
    headCache.delete(oldestKey);
    if (oldest) headCacheBytes -= oldest.body.length;
  }
}

export function getCachedStreamHead(key) {
  if (!key) return null;
  const entry = headCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    headCache.delete(key);
    headCacheBytes -= entry.body.length;
    return null;
  }
  headCache.delete(key);
  headCache.set(key, entry);
  return entry;
}

export function saveCachedStreamHead(key, { body, totalSize, contentType = "", ttlMs = HEAD_TTL_MS }) {
  if (!key || !Buffer.isBuffer(body) || body.length < 16 * 1024) return;
  const trimmed = body.length > MAX_HEAD_ENTRY_BYTES ? body.subarray(0, MAX_HEAD_ENTRY_BYTES) : body;
  const prev = headCache.get(key);
  if (prev && prev.expiresAt > Date.now() && prev.body.length > trimmed.length) {
    // Never downgrade a larger cached head prefix (e.g. 2MB) to a smaller one (e.g. 64KB)
    if (totalSize > 0 && !prev.totalSize) prev.totalSize = totalSize;
    if (contentType && !prev.contentType) prev.contentType = contentType;
    return;
  }
  if (prev) {
    headCache.delete(key);
    headCacheBytes -= prev.body.length;
  }
  evictHeadCache(trimmed.length);
  if (headCacheBytes + trimmed.length > MAX_HEAD_CACHE_BYTES) return;
  headCache.set(key, {
    body: trimmed,
    totalSize: Number.isFinite(totalSize) && totalSize > 0 ? totalSize : 0,
    contentType,
    expiresAt: Date.now() + ttlMs,
  });
  headCacheBytes += trimmed.length;
}

