import {
  randomBytes,
  randomUUID,
  createHmac,
  timingSafeEqual
} from "node:crypto";

import { Readable, PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  getCloudstreamBaseUrl,
  getCloudstreamSessionCookie
} from "./cloudstream.js";
import { readUserSessionId } from "./user-session.js";

const SESSION_TTL = 3 * 60 * 60;


// CLOUDSTREAM_STREAMING_FANOUT_V2
// Shares one live upstream segment fetch between concurrent viewers
// within this Node.js process. Authenticated responses remain private.
const SEGMENT_CACHE_TTL_MS = 10000;
const SEGMENT_MAX_BYTES = 8 * 1024 * 1024;
const SEGMENT_CACHE_MAX_BYTES = 64 * 1024 * 1024;
const SEGMENT_INFLIGHT_BUFFER_MAX = 32 * 1024 * 1024;
const SEGMENT_JOIN_REPLAY_MAX = 2 * 1024 * 1024;

const segmentFlights = new Map();
const segmentCache = new Map();
let segmentCacheBytes = 0;
let segmentFlightBufferBytes = 0;

function getSegmentCache(key) {
  const item = segmentCache.get(key);
  if (!item) return null;

  if (item.expiresAt <= Date.now()) {
    segmentCache.delete(key);
    segmentCacheBytes -= item.body.length;
    return null;
  }

  segmentCache.delete(key);
  segmentCache.set(key, item);
  return item;
}

function saveSegmentCache(key, item) {
  if (!item.body.length || item.body.length > SEGMENT_MAX_BYTES) return;

  const previous = segmentCache.get(key);
  if (previous) {
    segmentCache.delete(key);
    segmentCacheBytes -= previous.body.length;
  }

  while (
    segmentCache.size &&
    segmentCacheBytes + item.body.length > SEGMENT_CACHE_MAX_BYTES
  ) {
    const oldestKey = segmentCache.keys().next().value;
    const oldest = segmentCache.get(oldestKey);
    segmentCache.delete(oldestKey);
    segmentCacheBytes -= oldest.body.length;
  }

  if (segmentCacheBytes + item.body.length > SEGMENT_CACHE_MAX_BYTES) return;

  segmentCache.set(key, {
    body: item.body,
    headers: item.headers,
    expiresAt: Date.now() + SEGMENT_CACHE_TTL_MS
  });
  segmentCacheBytes += item.body.length;
}

function clearFlightBuffer(flight) {
  if (flight.bufferedBytes) {
    segmentFlightBufferBytes -= flight.bufferedBytes;
    flight.bufferedBytes = 0;
  }
  flight.chunks = [];
}

function subscribeToFlight(flight, signal) {
  if (flight.done || flight.totalBytes > SEGMENT_JOIN_REPLAY_MAX) {
    return null;
  }

  const stream = new PassThrough({ highWaterMark: 512 * 1024 });

  // Replay bytes received before this viewer joined.
  for (const chunk of flight.chunks) {
    stream.write(chunk);
    if (stream.writableLength > 4 * 1024 * 1024) {
      stream.destroy(new Error("segment_viewer_replay_too_slow"));
      return null;
    }
  }

  flight.subscribers.add(stream);

  const remove = () => {
    flight.subscribers.delete(stream);
    if (!flight.done && flight.subscribers.size === 0) {
      flight.controller.abort(new Error("no_segment_viewers"));
    }
  };

  stream.once("close", remove);

  if (signal) {
    if (signal.aborted) {
      stream.destroy(new Error("viewer_disconnected"));
      return null;
    }

    signal.addEventListener("abort", () => {
      stream.destroy(new Error("viewer_disconnected"));
    }, { once: true });
  }

  return stream;
}

function startSegmentFlight(flight, fetcher) {
  void (async () => {
    try {
      const response = await fetcher(flight.controller.signal);
      const contentType = String(
        response.headers.get("content-type") || ""
      ).toLowerCase();

      // Playlists, partial responses and errors must use the normal proxy path.
      if (
        response.status !== 200 ||
        !response.body ||
        contentType.includes("mpegurl") ||
        contentType.includes("m3u8")
      ) {
        await response.body?.cancel().catch(() => {});
        flight.resolveHeaders(null);
        for (const subscriber of flight.subscribers) {
          if (!subscriber.destroyed) subscriber.destroy();
        }
        return;
      }

      const headers = {};
      for (const name of [
        "content-type",
        "content-length",
        "accept-ranges",
        "last-modified",
        "etag"
      ]) {
        const value = response.headers.get(name);
        if (value !== null) headers[name] = value;
      }

      flight.headers = headers;
      flight.resolveHeaders({ headers, status: response.status });

      const reader = response.body.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = Buffer.from(value);
        flight.totalBytes += chunk.length;

        // Retain a replay buffer only within strict per-flight/global limits.
        if (
          flight.cacheable &&
          flight.totalBytes <= SEGMENT_MAX_BYTES &&
          segmentFlightBufferBytes + chunk.length <= SEGMENT_INFLIGHT_BUFFER_MAX
        ) {
          flight.chunks.push(chunk);
          flight.bufferedBytes += chunk.length;
          segmentFlightBufferBytes += chunk.length;
        } else {
          flight.cacheable = false;
          clearFlightBuffer(flight);
        }

        // Fan out immediately. A slow viewer is disconnected rather than
        // being allowed to stall every other viewer.
        for (const subscriber of [...flight.subscribers]) {
          if (subscriber.destroyed) {
            flight.subscribers.delete(subscriber);
            continue;
          }

          subscriber.write(chunk);

          if (subscriber.writableLength > 4 * 1024 * 1024) {
            if (!subscriber.destroyed) {
              if (subscriber.listenerCount("error") > 0) subscriber.destroy(new Error("segment_viewer_backpressure"));
              else subscriber.destroy();
            }
          }
        }
      }

      // Verify complete segment before allowing it into cache.
      const declaredLength = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(declaredLength) &&
        declaredLength >= 0 &&
        flight.totalBytes !== declaredLength
      ) {
        throw new Error("cloudstream_segment_length_mismatch");
      }

      flight.done = true;

      for (const subscriber of flight.subscribers) {
        subscriber.end();
      }
      flight.subscribers.clear();

      if (flight.cacheable && flight.bufferedBytes > 0) {
        const body = Buffer.concat(flight.chunks, flight.bufferedBytes);
        saveSegmentCache(flight.key, { body, headers });
      }

      clearFlightBuffer(flight);
    } catch (error) {
      flight.resolveHeaders(null);
      for (const subscriber of flight.subscribers) {
        if (!subscriber.destroyed) {
          if (subscriber.listenerCount("error") > 0) subscriber.destroy(error);
          else subscriber.destroy();
        }
      }
      flight.subscribers.clear();
    } finally {
      flight.done = true;
      clearFlightBuffer(flight);

      if (segmentFlights.get(flight.key) === flight) {
        segmentFlights.delete(flight.key);
      }
    }
  })();
}

async function getSharedSegmentStream(key, fetcher, viewerSignal) {
  const cached = getSegmentCache(key);

  if (cached) {
    return {
      stream: Readable.from([cached.body]),
      headers: new Headers(cached.headers),
      status: 200
    };
  }

  let flight = segmentFlights.get(key);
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
      resolveHeaders: null,
      headersPromise: null
    };

    flight.headersPromise = new Promise(resolve => {
      flight.resolveHeaders = resolve;
    });

    segmentFlights.set(key, flight);
    isNew = true;
  }

  const stream = subscribeToFlight(flight, viewerSignal);
  if (!stream) return null;

  if (isNew) startSegmentFlight(flight, fetcher);

  const metadata = await flight.headersPromise;

  if (!metadata || stream.destroyed) {
    stream.destroy();
    return null;
  }

  return {
    stream,
    headers: new Headers(metadata.headers),
    status: metadata.status
  };
}

function sign(secret, encodedUrl) {
  return createHmac("sha256", secret)
    .update(encodedUrl)
    .digest("base64url");
}

function validateUpstreamUrl(value) {
  const base = getCloudstreamBaseUrl();
  if (!base) throw new Error("CloudStream URL missing");

  const url = new URL(value);
  const expected = new URL(base);

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.protocol !== expected.protocol ||
    url.origin !== expected.origin ||
    !url.pathname.startsWith("/proxy/")
  ) {
    throw new Error("CloudStream upstream URL rejected");
  }

  return url;
}

async function makeSignedUrl(redis, token, secret, upstreamUrl) {
  const encoded = Buffer.from(upstreamUrl).toString("base64url");
  const signature = sign(secret, encoded);

  return `/api/cloudstream/hls/${token}?u=${encoded}&s=${signature}`;
}

export async function createCloudstreamHlsEntry(
  redis,
  upstreamUrl,
  { userSessionId = "" } = {}
) {
  const validated = validateUpstreamUrl(upstreamUrl);
  const token = randomUUID();
  const secret = randomBytes(32).toString("base64url");

  await redis.set(
    `jit:v1:cloudstream:hls:${token}`,
    JSON.stringify({ secret, userSessionId: String(userSessionId || "") }),
    { EX: SESSION_TTL }
  );

  return makeSignedUrl(redis, token, secret, validated.toString());
}

function signedUrlIsValid(secret, encoded, signature) {
  const expected = Buffer.from(sign(secret, encoded));
  const actual = Buffer.from(String(signature || ""));

  return expected.length === actual.length &&
    timingSafeEqual(expected, actual);
}

function proxyPath(token, secret, upstreamUrl) {
  const encoded = Buffer.from(upstreamUrl).toString("base64url");
  const signature = sign(secret, encoded);

  return `/api/cloudstream/hls/${token}?u=${encoded}&s=${signature}`;
}

function rewritePlaylist(body, token, secret, playlistUrl) {
  const rewrite = raw => {
    const resolved = new URL(raw, playlistUrl);
    validateUpstreamUrl(resolved.toString());
    return proxyPath(token, secret, resolved.toString());
  };

  return body
    .split(/\r?\n/)
    .map(line => {
      const trimmed = line.trim();

      if (!trimmed) return line;

      if (trimmed.startsWith("#")) {
        return line.replace(
          /URI="([^"]+)"/g,
          (_, uri) => `URI="${rewrite(uri)}"`
        );
      }

      return rewrite(trimmed);
    })
    .join("\n");
}

export function createCloudstreamHlsHandler(redis) {
  return async function cloudstreamHlsHandler(req, res) {
    const token = req.params.token;
    const encoded = String(req.query.u || "");
    const signature = String(req.query.s || "");

    if (
      !/^[0-9a-f-]{36}$/i.test(token) ||
      !/^[A-Za-z0-9_-]{1,8192}$/.test(encoded) ||
      !/^[A-Za-z0-9_-]{40,64}$/.test(signature)
    ) {
      return res.status(400).json({ error: "invalid_proxy_request" });
    }

    let session;
    try {
      const raw = await redis.get(`jit:v1:cloudstream:hls:${token}`);
      if (!raw) {
        return res.status(410).json({ error: "proxy_session_expired" });
      }
      session = JSON.parse(raw);
    } catch {
      return res.status(410).json({ error: "proxy_session_unavailable" });
    }

    if (!session?.secret || !signedUrlIsValid(session.secret, encoded, signature)) {
      return res.status(403).json({ error: "invalid_proxy_signature" });
    }

    const requestUserSessionId = readUserSessionId(req) || "";
    const boundUserSessionId = typeof session.userSessionId === "string" ? session.userSessionId : "";
    if (boundUserSessionId && requestUserSessionId && boundUserSessionId !== requestUserSessionId) {
      return res.status(403).json({ error: "cloudstream_session_mismatch" });
    }
    const effectiveSessionId = boundUserSessionId || requestUserSessionId;

    let upstreamUrl;
    try {
      upstreamUrl = validateUpstreamUrl(
        Buffer.from(encoded, "base64url").toString("utf8")
      );
    } catch {
      return res.status(403).json({ error: "upstream_url_rejected" });
    }

    const controller = new AbortController();
    let sharedStream = null;

    const abort = () => {
      if (!res.writableFinished && !controller.signal.aborted) {
        controller.abort(new Error("cloudstream_client_disconnected"));
      }
      if (sharedStream && !sharedStream.destroyed) {
        sharedStream.destroy(new Error("cloudstream_client_disconnected"));
      }
    };

    req.once("aborted", abort);
    res.once("close", abort);

    try {
      const buildUpstreamHeaders = async (sessionId, forceRefresh = false) => {
        const cookie = await getCloudstreamSessionCookie(sessionId, { forceRefresh });
        const hdrs = {
          Accept: "*/*",
          ...(cookie ? { Cookie: `cs_session=${cookie}` } : {}),
        };
        if (req.headers.range) hdrs.Range = req.headers.range;
        if (req.headers["if-range"]) hdrs["If-Range"] = req.headers["if-range"];
        return hdrs;
      };

      const headers = await buildUpstreamHeaders(effectiveSessionId, false);

      let upstream = null;
      let responseHeaders = null;
      let responseStatus = 200;

      // Global multi-user segment fanout: all viewers watching this stream share one upstream
      // fetch + RAM segment cache so server load and buffering stay minimal.
      const isSegmentRequest =
        !req.headers.range &&
        /\.(?:ts|m4s|mp4|m4a|aac|ac3|cmfv|cmfa|vtt|webvtt)$/i
          .test(upstreamUrl.pathname);

      if (isSegmentRequest) {
        const shared = await getSharedSegmentStream(
          upstreamUrl.toString(),
          signal => fetch(upstreamUrl, {
            headers,
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(30000)
            ]),
            redirect: "error"
          }),
          controller.signal
        );

        if (shared) {
          sharedStream = shared.stream;
          responseHeaders = shared.headers;
          responseStatus = shared.status;
        }
      }

      // Unsupported paths, late joiners outside the replay window,
      // and non-shareable responses fall back to direct proxy.
      if (!sharedStream) {
        upstream = await fetch(upstreamUrl, {
          headers,
          signal: controller.signal,
          redirect: "error"
        });

        // If the session expired, try the requester's own session or refresh once cleanly
        if ((upstream.status === 401 || upstream.status === 403) && (requestUserSessionId || effectiveSessionId)) {
          await upstream.body?.cancel().catch(() => {});
          const fallbackId = requestUserSessionId || effectiveSessionId;
          const refreshedHeaders = await buildUpstreamHeaders(fallbackId, true);
          upstream = await fetch(upstreamUrl, {
            headers: refreshedHeaders,
            signal: controller.signal,
            redirect: "error"
          });
        }

        if (![200, 206, 416].includes(upstream.status)) {
          await upstream.body?.cancel().catch(() => {});
          return res.status(502).json({ error: "cloudstream_upstream_failed" });
        }

        responseHeaders = upstream.headers;
        responseStatus = upstream.status;
      }

      const contentType = String(responseHeaders.get("content-type") || "");
      const isPlaylist =
        contentType.toLowerCase().includes("mpegurl") ||
        contentType.toLowerCase().includes("m3u8") ||
        /\.m3u8$/i.test(upstreamUrl.pathname);

      res.set("Cache-Control", "private, no-store");
      res.set("Referrer-Policy", "no-referrer");
      res.set("X-Content-Type-Options", "nosniff");

      if (isPlaylist && responseStatus === 200) {
        const body = await upstream.text();

        const playlistBody = body.replace(/^\uFEFF/, "").trimStart();

        if (!playlistBody.startsWith("#EXTM3U")) {
          return res.status(502).json({ error: "invalid_hls_playlist" });
        }

        let rewritten;
        try {
          rewritten = rewritePlaylist(playlistBody, token, session.secret, upstreamUrl);
        } catch {
          return res.status(502).json({ error: "playlist_rewrite_failed" });
        }

        res.status(200);
        res.type("application/vnd.apple.mpegurl");
        return res.send(rewritten);
      }

      for (const name of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
        "last-modified",
        "etag"
      ]) {
        const value = responseHeaders?.get(name);
        if (value !== null && value !== undefined) {
          res.set(name, value);
        }
      }

      res.status(responseStatus);

      if (sharedStream) {
        await pipeline(sharedStream, res);
        return;
      }

      if (!upstream?.body) return res.end();

      await pipeline(Readable.fromWeb(upstream.body), res);
    } catch (error) {
      if (controller.signal.aborted && (req.aborted || res.destroyed)) return;

      console.error("[CLOUDSTREAM HLS PROXY]", {
        error: error?.message || "unknown",
        upstreamPath: upstreamUrl.pathname
      });

      if (res.headersSent) res.destroy();
      else res.status(502).json({ error: "cloudstream_proxy_failed" });
    } finally {
      req.off("aborted", abort);
      res.off("close", abort);
    }
  };
}
