import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

const TOKEN_TTL = 10800;
const KEY_PREFIX = "jit:v1:aio-hls:";
const MAX_REDIRECTS = 8;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function isPublicIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;

  const [a, b] = p;

  return !(
    a === 0 || a === 10 || a === 127 ||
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
    value.startsWith("2001:db8:")
  );
}

async function validateUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("invalid_hls_url");
  }

  if (!["http:", "https:"].includes(url.protocol) ||
      url.username || url.password) {
    throw new Error("hls_scheme_blocked");
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");

  if (!hostname || hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal")) {
    throw new Error("hls_host_blocked");
  }

  const ipType = isIP(hostname);

  if (ipType === 4 && !isPublicIPv4(hostname))
    throw new Error("hls_private_ip_blocked");

  if (ipType === 6 && !isPublicIPv6(hostname))
    throw new Error("hls_private_ip_blocked");

  if (!ipType) {
    const records = await lookup(hostname, { all: true, verbatim: true });

    if (!records.length || records.some(record =>
      record.family === 4
        ? !isPublicIPv4(record.address)
        : !isPublicIPv6(record.address)
    )) {
      throw new Error("hls_dns_address_blocked");
    }
  }

  return url;
}

function safeHeaders(input = {}) {
  const output = {};

  for (const [name, value] of Object.entries(input || {})) {
    if (
      ["referer", "origin", "user-agent", "cookie", "authorization"].includes(name.toLowerCase()) &&
      typeof value === "string" &&
      !/[\r\n]/.test(value)
    ) {
      output[name] = value;
    }
  }

  return output;
}

function normalizePlaybackContext(context) {
  if (!context || typeof context !== "object") return null;

  const tmdbId = String(context.tmdbId ?? "");
  const mediaType = String(context.mediaType ?? "").toLowerCase();

  if (!/^\d{1,12}$/.test(tmdbId) || !["movie", "tv"].includes(mediaType)) {
    return null;
  }

  const season = Number(context.season ?? (mediaType === "tv" ? 1 : 0));
  const episode = Number(context.episode ?? (mediaType === "tv" ? 1 : 0));

  if (
    !Number.isInteger(season) || season < 0 ||
    !Number.isInteger(episode) || episode < 0
  ) return null;

  return { tmdbId, mediaType, season, episode };
}

export async function markAioFailure(redis, context, reason) {
  const identity = normalizePlaybackContext(context);
  if (!identity) return;

  const { tmdbId, mediaType, season, episode } = identity;
  const cacheKey =
    `jit:v1:aiostreams:playurl:${mediaType}:${tmdbId}:${season}:${episode}`;
  const failureKey =
    `jit:v1:aiostreams:failed:${mediaType}:${tmdbId}:${season}:${episode}`;

  try {
    await redis.set(failureKey, "1", { EX: 60 });
    await redis.del(cacheKey);
    console.warn("[AIOSTREAMS] Source marked failed; cache invalidated", {
      mediaType, tmdbId, season, episode, reason
    });
  } catch (error) {
    console.error("[AIOSTREAMS] Failure marker persistence failed:", error.message);
  }
}

async function saveResource(redis, url, headers, parentOrigin, playbackContext = null) {
  const token = randomBytes(24).toString("hex");

  await redis.set(
    `${KEY_PREFIX}${token}`,
    JSON.stringify({ url, headers: safeHeaders(headers), parentOrigin, playbackContext: normalizePlaybackContext(playbackContext) }),
    { EX: TOKEN_TTL }
  );

  return `/api/hls/${token}`;
}

async function readPlaylist(response) {
  const reader = response.body?.getReader();
  if (!reader) return "";

  const chunks = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      total += value.byteLength;
      if (total > MAX_PLAYLIST_BYTES) {
        await reader.cancel();
        throw new Error("hls_playlist_too_large");
      }

      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString("utf8");
}

function isPlaylist(contentType, body) {
  return (
    /mpegurl|application\/vnd\.apple\.mpegurl/i.test(contentType) ||
    body.trimStart().startsWith("#EXTM3U")
  );
}

export async function fetchValidated(urlValue, headers, range, ifRange, signal) {
  let url = await validateUrl(urlValue);
  const baseHeaders = safeHeaders(headers);
  const visited = new Set([url.toString()]);
  const redirectChain = [];

  const hasCustomUa = Object.keys(baseHeaders).some(
    (k) => k.toLowerCase() === "user-agent" && String(baseHeaders[k] || "").trim()
  );
  if (!hasCustomUa) {
    baseHeaders["User-Agent"] = DEFAULT_BROWSER_UA;
  }

  for (let attempt = 0; attempt <= MAX_REDIRECTS; attempt++) {
    const requestHeaders = {
      ...baseHeaders,
      Accept: "*/*",
      "Accept-Encoding": "identity"
    };

    if (range) requestHeaders.Range = range;
    if (ifRange) requestHeaders["If-Range"] = ifRange;

    const response = await fetch(url, {
      method: "GET",
      headers: requestHeaders,
      redirect: "manual",
      signal
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");

      redirectChain.push({
        status: response.status,
        host: url.hostname,
        hasLocation: Boolean(location)
      });

      await response.body?.cancel().catch(() => {});

      if (!location) {
        console.warn("[HLS REDIRECT FAILED]", {
          reason: "missing_location_header",
          status: response.status,
          host: url.hostname,
          chain: redirectChain
        });
        throw new Error("hls_redirect_missing_location");
      }

      if (attempt === MAX_REDIRECTS) {
        console.warn("[HLS REDIRECT FAILED]", {
          reason: "redirect_limit_exceeded",
          maxRedirects: MAX_REDIRECTS,
          chain: redirectChain
        });
        throw new Error("hls_redirect_limit");
      }

      const nextUrl = await validateUrl(
        new URL(location, url).toString()
      );

      if (visited.has(nextUrl.toString())) {
        console.warn("[HLS REDIRECT FAILED]", {
          reason: "redirect_loop",
          nextHost: nextUrl.hostname,
          chain: redirectChain
        });
        throw new Error("hls_redirect_loop");
      }

      visited.add(nextUrl.toString());

      if (nextUrl.origin !== url.origin) {
        for (const key of Object.keys(baseHeaders)) {
          if (
            ["cookie", "authorization", "proxy-authorization"]
              .includes(key.toLowerCase())
          ) {
            delete baseHeaders[key];
          }
        }
      }

      url = nextUrl;
      continue;
    }

    return { response, finalUrl: url };
  }

  throw new Error("hls_redirect_limit");
}

function rewritePlaylist(body, baseUrl, parentHeaders, parentOrigin, redis, playbackContext = null) {
  const lines = body.split(/\r?\n/);
  const resourcePromises = new Map();

  // Reuse one Redis token for repeated URLs within this playlist.
  function getProxyPath(absolute) {
    if (!resourcePromises.has(absolute)) {
      resourcePromises.set(
        absolute,
        saveResource(
          redis, absolute, parentHeaders, parentOrigin, playbackContext
        )
      );
    }
    return resourcePromises.get(absolute);
  }

  return Promise.all(lines.map(async line => {
    const trimmed = line.trim();

    if (!trimmed) return line;

    // Rewrite URI attributes concurrently, preserving original positions.
    if (trimmed.startsWith("#") && /URI="[^"]+"/i.test(line)) {
      const matches = [...line.matchAll(/URI="([^"]+)"/gi)];

      const replacements = await Promise.all(
        matches.map(async match => ({
          index: match.index + 5,
          length: match[1].length,
          path: await getProxyPath(
            new URL(match[1], baseUrl).toString()
          )
        }))
      );

      // Apply from right to left so earlier indexes remain valid.
      replacements.sort((a, b) => b.index - a.index);

      for (const item of replacements) {
        line =
          line.slice(0, item.index) +
          item.path +
          line.slice(item.index + item.length);
      }

      return line;
    }

    if (trimmed.startsWith("#")) return line;

    const absolute = new URL(trimmed, baseUrl).toString();
    const proxyPath = await getProxyPath(absolute);

    return line.replace(trimmed, proxyPath);
  })).then(rewritten => rewritten.join("\n"));
}

export async function createAioHlsEntry(redis, url, headers = {}, playbackContext = null) {
  const validated = await validateUrl(url);
  return saveResource(redis, validated.toString(), headers, validated.origin, playbackContext);
}

export function createAioHlsHandler(redis) {
  return async function aioHlsHandler(req, res) {
    const controller = new AbortController();

    const abortRequest = () => {
      if (!controller.signal.aborted) {
        controller.abort(new Error("hls_client_disconnected"));
      }
    };

    const abortResponseClose = () => {
      if (!res.writableFinished) {
        console.warn("[AIO HLS CLIENT DISCONNECT]", {
          method: req.method,
          path: req.path,
          range: req.headers.range || null,
          statusCode: res.statusCode,
          headersSent: res.headersSent,
          writableEnded: res.writableEnded,
          writableFinished: res.writableFinished,
          destroyed: res.destroyed,
          bytesWritten: res.bytesWritten,
          contentLength: res.getHeader("content-length") || null,
          timestamp: new Date().toISOString()
        });
        abortRequest();
      }
    };

    res.once("finish", () => {
      console.info("[AIO HLS RESPONSE FINISHED]", {
        method: req.method,
        path: req.path,
        range: req.headers.range || null,
        statusCode: res.statusCode,
        bytesWritten: res.bytesWritten,
        timestamp: new Date().toISOString()
      });
    });

    req.once("aborted", abortRequest);
    res.once("close", abortResponseClose);

    let resource = null;
    let bytesForwarded = 0;
    try {
      const token = String(req.params.token || "");

      if (!/^[a-f0-9]{48}$/.test(token)) {
        return res.status(404).end();
      }

      const redisStarted = performance.now();
      const raw = await redis.get(`${KEY_PREFIX}${token}`);
      console.info("[AIO HLS TIMING]", { stage: "redis_lookup", durationMs: Math.round(performance.now() - redisStarted) });
      if (!raw) return res.status(410).json({ error: "hls_token_expired" });

      resource = JSON.parse(raw);
      const headers = safeHeaders(resource.headers);

      const upstreamStarted = performance.now();
      const { response, finalUrl } = await fetchValidated(
        resource.url,
        headers,
        req.headers.range,
        req.headers["if-range"],
        controller.signal
      );
      console.info("[AIO HLS TIMING]", { stage: "upstream_headers", durationMs: Math.round(performance.now() - upstreamStarted), status: response.status });

      if (response.status >= 400) {
        let diagnosticUrl;
        try {
          const parsed = new URL(finalUrl);
          diagnosticUrl = {
            host: parsed.host,
            path: parsed.pathname,
            queryPresent: Boolean(parsed.search),
          };
        } catch {
          diagnosticUrl = { invalid: true };
        }

        console.error("[AIO HLS UPSTREAM FAILURE]", {
          status: response.status,
          resource: diagnosticUrl,
          rangeRequested: Boolean(req.headers.range),
          tokenFound: Boolean(resource),
        });
      }

      if (![200, 201, 206, 416].includes(response.status)) {
        await response.body?.cancel().catch(() => {});
        await markAioFailure(redis, resource.playbackContext, `upstream_http_${response.status}`);
        return res.status(502).json({ error: "hls_upstream_failed" });
      }

      const contentType = response.headers.get("content-type") || "";
      const looksLikePlaylist =
        /mpegurl/i.test(contentType) ||
        /\.m3u8?$/i.test(finalUrl.pathname);

      if (looksLikePlaylist && response.status !== 416) {
        const playlistStarted = performance.now();
        const body = await readPlaylist(response);
        console.info("[AIO HLS TIMING]", {
          stage: "playlist_download",
          durationMs: Math.round(performance.now() - playlistStarted),
          bytes: Buffer.byteLength(body)
        });

        const playlistDiagnostics = body.split(/\r?\n/).filter(Boolean).map(line => {
          const trimmed = line.trim();
          if (trimmed.startsWith("#")) {
            return trimmed.replace(/URI="([^"]+)"/gi, (_match, value) => {
              try {
                const parsed = new URL(value, finalUrl);
                return `URI="${parsed.host}${parsed.pathname}"`;
              } catch {
                return 'URI="[invalid]"';
              }
            });
          }
          try {
            const parsed = new URL(trimmed, finalUrl);
            return `RESOURCE ${parsed.host}${parsed.pathname}`;
          } catch {
            return "RESOURCE [invalid]";
          }
        });

        console.info("[AIO HLS PLAYLIST CONTENT]", {
          imdbContext: resource.playbackContext,
          entries: playlistDiagnostics,
        });

        if (!body.trimStart().startsWith("#EXTM3U")) {
          await markAioFailure(redis, resource.playbackContext, "invalid_hls_playlist");
          return res.status(502).json({ error: "invalid_hls_playlist" });
        }

        const rewritten = await rewritePlaylist(
          body,
          finalUrl.toString(),
          headers,
          resource.parentOrigin || finalUrl.origin,
          redis,
          resource.playbackContext
        );

        res.set("Content-Type", "application/vnd.apple.mpegurl");
        res.set("Cache-Control", "private, no-store");
        res.set("Referrer-Policy", "no-referrer");
        res.set("X-Content-Type-Options", "nosniff");
        return res.status(200).send(rewritten);
      }

      for (const name of [
        "content-type", "content-length", "content-range",
        "accept-ranges", "last-modified", "etag"
      ]) {
        const value = response.headers.get(name);
        if (value !== null) res.set(name, value);
      }

      res.set("Cache-Control", "private, no-store");
      res.set("Referrer-Policy", "no-referrer");
      res.set("X-Content-Type-Options", "nosniff");
      res.status(response.status);

      if (!response.body) return res.end();

      let firstByteLogged = false;
      const firstByteProbe = new Transform({
        transform(chunk, encoding, callback) {
          bytesForwarded += chunk.length;

          if (!firstByteLogged) {
            firstByteLogged = true;
            console.info("[AIO HLS TIMING]", {
              stage: "upstream_first_byte",
              durationMs: Math.round(performance.now() - upstreamStarted),
              bytes: chunk.length
            });
          }
          callback(null, chunk);
        }
      });

      await pipeline(Readable.fromWeb(response.body), firstByteProbe, res);
    } catch (error) {
      console.error("[AIO HLS Proxy DIAGNOSTIC]", {
        errorName: error?.name,
        errorCode: error?.code,
        errorMessage: error?.message,
        requestAborted: req.aborted,
        responseDestroyed: res.destroyed,
        responseFinished: res.writableFinished,
        controllerAborted: controller.signal.aborted,
        abortReason: controller.signal.reason?.message || null,
        bytesForwarded,
        range: req.headers.range || null,
        requestUrl: req.path,
        hasPlaybackContext: Boolean(resource?.playbackContext)
      });

      const clientDisconnected =
        req.aborted ||
        controller.signal.reason?.message === "hls_client_disconnected";

      if (!clientDisconnected) {
        await markAioFailure(
          redis,
          resource?.playbackContext,
          error?.message || error?.name || "proxy_error"
        );
      }

      console.error("[AIO HLS Proxy]", {
        name: error?.name,
        message: error?.message
      });

      if (res.headersSent) return res.destroy();

      const blocked = /blocked|required|invalid|redirect_limit/.test(
        error?.message || ""
      );

      return res.status(blocked ? 403 : 502).json({
        ok: false,
        error: "aio_hls_proxy_failed"
      });
    } finally {
      req.off("aborted", abortRequest);
      res.off("close", abortResponseClose);
    }
  };
}
