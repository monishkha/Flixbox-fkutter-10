import { createHash } from "node:crypto";
import { fetchValidated } from "./aio-hls-proxy.js";
import { extractStreamtapeDirect, isStreamtapeUrl } from "./streamtape.js";
import { resolveUncompressedZipEpisode } from "./zip-slice-proxy.js";

function isAddonErrorPlaceholderStream(stream) {
  if (!stream || typeof stream !== "object") return true;
  const meta = `${stream.name || ""} ${stream.description || ""} ${stream.title || ""}`.toLowerCase();
  return (
    meta.includes("❌") ||
    meta.includes("failed to fetch manifest") ||
    meta.includes("unexpected token") ||
    meta.includes("is not valid json") ||
    meta.includes("no streams found") ||
    meta.includes("authentication is missing") ||
    meta.includes("invalid, or revoked") ||
    meta.includes("select this stream to") ||
    meta.includes("error fetching")
  );
}

const AIO_STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "by", "is", "part",
]);
const AIO_SEQUEL_MARKERS = new Set([
  "revenge", "returns", "resurrection", "reloaded", "revolutions",
  "sequel", "begins", "rises", "forever", "unleashed", "redemption", "legacy",
]);
const AIO_RELEASE_NOISE_RE =
  /\b(2160p|1440p|1080p|720p|576p|540p|480p|360p|4k|uhd|hdr10?|dv|dolby|vision|atmos|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|hdrip|dvdrip|hdtv|cam|hdcam|ts|telesync|hevc|x264|x265|h264|h265|avc|10bit|8bit|aac|ddp|dd\+?|ac3|eac3|dts|truehd|flac|mp3|opus|hindi|english|tamil|telugu|malayalam|kannada|bengali|marathi|punjabi|korean|japanese|spanish|french|dual|multi|audio|esub|esubs|msubs|subs|subtitles|nf|amzn|dsnp|jio|hs|zee5|mx|mkv|mp4|avi|webm|gb|mb|uncut|extended|remastered|imax|proper|repack|hc|hq|org|dubbed|dub|hin|eng|tam|tel|pixeldrain|vcloud|hubcloud|fsl|gdflix|hdhub4u|hdhub|4khdhub|moviesmod|vegamovies|katmoviehd|uhdmovies|mlwbd|mkvcinemas|bollyflix|skymovieshd|plavio|plaviohd|cncverse|remux|download|direct|server|fast|backup|series|season|complete|episode|uncensored|prime|video)\b/gi;

function normalizeAioTokens(raw) {
  return String(raw || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/(?:^|\s)(?:www\.)?[a-z0-9-]+\.(?:com|net|org|tv|in|io|nl|cc|me|to|ws|ag|site|club|lol|fun|pro|dev|mov|mx|xyz|info)\b/gi, " ")
    .replace(AIO_RELEASE_NOISE_RE, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function extractReleaseCandidateHead(stream) {
  // Preserve leading '[' and '(' so bracketed hoster/size prefixes like "[PixelDrain] [💾 9.1 GB] Wednesday S01E05..."
  // stay balanced and are cleanly removed instead of leaking "pixeldrain" into the candidate title!
  const stripLeadingDecor = (s) =>
    String(s || "")
      .replace(/^[^\p{L}\p{N}\[\(]+/u, "")
      .replace(/^(?:\[[^\]]*\]\s*|\([^)]*\)\s*)+/g, "")
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .trim();

  const filename = String(stream?.behaviorHints?.filename || "").trim();
  if (filename && filename.length >= 4) return stripLeadingDecor(filename);
  const desc = String(stream?.description || "").trim();
  if (desc) {
    // Take the filename-like line from Stremio descriptions (often line 1 or line with .mkv/.mp4/1080p/year)
    const lines = desc.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const fileLine = lines.find((l) =>
      /\.(mkv|mp4|avi|webm)\b/i.test(l) ||
      /\b(?:s\d{1,2}[\s._-]*e\d{1,3}|19\d{2}|20\d{2})\b/i.test(l)
    );
    if (fileLine) return stripLeadingDecor(fileLine);
  }
  return "";
}

const AIO_REGION_SUFFIXES = new Set(["us", "uk", "in", "au", "ca", "usa"]);

function isAioStreamMediaMatch(
  stream,
  {
    imdbId = "",
    title = "",
    originalTitle = "",
    year = null,
    mediaType = "movie",
    season = 0,
    episode = 0,
    originalLanguage = "",
    runtimeSec = 0,
  } = {}
) {
  if (!stream || typeof stream !== "object") return false;
  const filename = String(stream?.behaviorHints?.filename || "").trim();
  const desc = String(stream?.description || "").trim();
  const name = String(stream?.name || "").trim();
  const combined = `${filename} ${desc} ${name}`;

  const isTv = mediaType === "tv" || mediaType === "series";
  const rawStreamUrl = String(stream?.url || "").trim();
  const isZipCandidate =
    /\.zip(?:\b|[?#]|$)/i.test(filename || desc) || /\.zip(?:[?#]|$)/i.test(rawStreamUrl);
  // Reject non-streamable archive formats outright (allow .zip on TV so uncompressed STORE season packs can be episode-sliced)
  if (isTv && season > 0 && episode > 0) {
    if (/\.(?:rar|7z|tar|gz)(?:\b|$)/i.test(filename || desc)) return false;
  } else if (/\.(?:zip|rar|7z|tar|gz)(?:\b|$)/i.test(filename || desc)) {
    return false;
  }
  if (isTv && season > 0 && episode > 0) {
    // Guard against short Japanese anime colliding with live-action Western dramas
    // (e.g. a 23m40s "Hindi | Japanese" anime returned under FROM's IMDb ID when canonical runtime is 49m).
    const origLang = String(originalLanguage || "").trim().toLowerCase();
    if (origLang && origLang !== "ja" && Number(runtimeSec) >= 2400) {
      const durMatch = desc.match(/⏱️?\s*(?:(\d+)h[:\s]*)?(\d{1,3})m/i);
      if (durMatch) {
        const descMinutes = (Number(durMatch[1] || 0) * 60) + Number(durMatch[2] || 0);
        const descSec = descMinutes * 60;
        const mentionsJapanese = /\b(?:japanese|jpn)\b/i.test(desc);
        const mentionsEnglish = /\b(?:english|eng)\b/i.test(desc);
        if (mentionsJapanese && !mentionsEnglish && descSec > 0 && descSec < Number(runtimeSec) * 0.65) {
          return false;
        }
      }
    }

    // Reject explicit multi-episode/season pack labels ONLY for non-ZIP streams (uncompressed .zip packs
    // are sliced to the exact requested episode via resolveUncompressedZipEpisode during probing).
    if (!isZipCandidate && /\b(?:complete\s*season|all\s*episodes|full\s*season|season\s*pack)\b/i.test(combined)) {
      const exactEpRe = new RegExp(`\\b(?:s0?${season}[\\s._-]*(?:ep?\\.?[\\s._-]*)0?${episode}(?!\\d)|${season}x0?${episode}(?!\\d))\\b`, "i");
      if (!exactEpRe.test(combined)) return false;
    }

    // Check explicit episode range packs like S02E01-E10 or S02E01-10 (valid for .zip packs or exact episode inside range)
    const rangeMatches = [
      ...combined.matchAll(/\bs0?(\d{1,2})[\s._-]*(?:ep?\.?[\s._-]*)0?(\d{1,3})\s*[-–~to]+\s*(?:s0?\d{1,2}[\s._-]*)?(?:ep?\.?[\s._-]*)?0?(\d{1,3})(?!\d)/gi),
    ];
    const inExplicitRange = rangeMatches.some(
      (m) =>
        Number(m[1]) === Number(season) &&
        Number(episode) >= Number(m[2]) &&
        Number(episode) <= Number(m[3])
    );

    if (!inExplicitRange) {
      // Check explicit SxxExx, SxxEpXX, or NxNN tokens in filename/description
      const seMatches = [...combined.matchAll(/\bs0?(\d{1,2})[\s._-]*(?:ep?\.?[\s._-]*)0?(\d{1,3})(?!\d)/gi)];
      const xMatches = [...combined.matchAll(/\b(\d{1,2})x0?(\d{1,3})(?!\d)/gi)];
      const allPairs = [
        ...seMatches.map((m) => [Number(m[1]), Number(m[2])]),
        ...xMatches.map((m) => [Number(m[1]), Number(m[2])]),
      ];
      if (allPairs.length > 0) {
        const hasExact = allPairs.some(([s, e]) => s === Number(season) && e === Number(episode));
        if (!hasExact) return false;
      } else {
        // Check standalone "Season N", "S02", or "Episode N" / "Ep N" mismatch
        const seasonOnly = [
          ...combined.matchAll(/\bseason[\s._-]*0?(\d{1,2})(?!\d)/gi),
          ...(isZipCandidate ? [...combined.matchAll(/\bs0?(\d{1,2})(?![\s._-]*e|\d)/gi)] : []),
        ].map((m) => Number(m[1]));
        if (seasonOnly.length > 0 && !seasonOnly.includes(Number(season))) return false;
        if (!isZipCandidate) {
          const epOnly = [
            ...combined.matchAll(/\b(?:episode|ep\.?)[\s._-]*0?(\d{1,3})(?!\d)/gi),
            ...filename.matchAll(/(?<![a-z0-9])e0?(\d{1,3})(?!\d)/gi),
          ].map((m) => Number(m[1]));
          if (epOnly.length > 0 && !epOnly.includes(Number(episode))) return false;
        }
      }
    }
  } else if (!isTv) {
    // Movies should not match explicit TV episode files like S01E03
    if (/\bs\d{1,2}[\s._-]*(?:ep?\.?[\s._-]*)\d{1,3}\b/i.test(filename || desc)) return false;
  }

  // Verify title/year ONLY when the stream actually exposes a filename/release title
  const releaseLine = extractReleaseCandidateHead(stream);
  const candidateTargets = [title, originalTitle].map((t) => String(t || "").trim()).filter(Boolean);
  if (!releaseLine || candidateTargets.length === 0) return true;

  // Reject explicit year mismatch on movies when filename has a clear release year (> 3 years off)
  if (!isTv && year && Number.isInteger(Number(year))) {
    const yearsInFile = [...releaseLine.matchAll(/\b(19\d{2}|20\d{2})\b/g)]
      .map((m) => Number(m[1]))
      .filter((y) => y !== 2160 && y !== 1080);
    if (yearsInFile.length > 0) {
      const closestDiff = Math.min(...yearsInFile.map((y) => Math.abs(y - Number(year))));
      if (closestDiff > 3) return false;
    }
  }

  // Reject if stream explicitly embeds a DIFFERENT IMDb ID than requested
  const cleanReqImdb = /^tt\d{5,12}$/i.test(String(imdbId || "").trim())
    ? String(imdbId).trim().toLowerCase()
    : "";
  const streamImdbMatch = combined.match(/\b(tt\d{5,12})\b/i);
  if (cleanReqImdb && streamImdbMatch && streamImdbMatch[1].toLowerCase() !== cleanReqImdb) {
    return false;
  }

  // Extract the title portion before year / SxxExx / Season / Episode / quality marker.
  // CRITICAL: If a season-pack episode file starts directly with S01E05 / Episode 05 / 1x05
  // (no series title prefix before the episode token), `splitHead` is empty — trust the IMDb ID + S/E match
  // instead of falling back to matching the episode's subtitle ("The Wedding Gift") against the show title!
  const splitParts = releaseLine.split(
    /\b(?:19\d{2}|20\d{2}|s\d{1,2}[\s._-]*(?:ep?\.?[\s._-]*)\d{1,3}|s0?\d{1,2}|\d{1,2}x\d{1,3}|season[\s._-]*\d{1,2}|episode[\s._-]*\d{1,3}|ep\.?[\s._-]*\d{1,3}|e0?\d{1,3}|2160p|1440p|1080p|720p|480p|360p|web[\s._-]?dl|webrip|bluray|hdrip)\b/i
  );
  const headText = String(splitParts[0] || "").trim();
  if (!headText) return true;

  const candTokens = normalizeAioTokens(headText);
  if (candTokens.length === 0) return true;
  // Episode files named like "05 - The Wedding Gift.mkv" start with just the episode number
  if (isTv && candTokens.length === 1 && /^\d{1,3}$/.test(candTokens[0])) return true;

  const candSet = new Set(candTokens);
  const coreCand = candTokens.filter((t) => !AIO_STOP_WORDS.has(t) && (t.length >= 2 || /^\d+$/.test(t)));

  const matchesOneTitle = (target) => {
    const reqTokens = normalizeAioTokens(target);
    if (reqTokens.length === 0) return true;
    const reqSet = new Set(reqTokens);
    const coreReq = reqTokens.filter((t) => !AIO_STOP_WORDS.has(t) && (t.length >= 2 || /^\d+$/.test(t)));
    const checkReq = coreReq.length > 0 ? coreReq : reqTokens;
    const matched = checkReq.filter((t) => candSet.has(t)).length;
    if (matched / checkReq.length < 0.5) return false;

    // Precision safeguard: reject unrelated longer titles that merely contain a short target word
    // (e.g. target "From" must NEVER match "From.Dusk.Till.Dawn.S01E01" or "You.From.The.Future.S01E01")
    const extraCand = coreCand.filter((t) => !reqSet.has(t) && !AIO_REGION_SUFFIXES.has(t));
    if (checkReq.length === 1) {
      if (matched < 1 || extraCand.length > 0) return false;
    } else if (checkReq.length === 2) {
      if (matched < 2 || extraCand.length > 2) return false;
    } else if (matched / checkReq.length < 0.6 || extraCand.length > Math.max(3, checkReq.length)) {
      return false;
    }

    // Reject obvious sequel mismatch (e.g. requested "Deadpool 2" vs file "Deadpool" or vice versa),
    // while allowing roman numerals ("II" for "2") and titled sequels ("Pushpa: The Rule" for "Pushpa 2: The Rule").
    const romanMap = { "2": "ii", "3": "iii", "4": "iv", "5": "v" };
    const nonNumCoreReq = checkReq.filter((t) => !/^\d+$/.test(t));
    const nonNumMatched = nonNumCoreReq.filter((t) => candSet.has(t)).length;
    for (const t of reqTokens) {
      if (/^\d+$/.test(t) && !candSet.has(t)) {
        const roman = romanMap[t];
        const hasRoman = roman && candSet.has(roman);
        const hasDistinctSubtitle = nonNumCoreReq.length >= 2 && nonNumMatched === nonNumCoreReq.length;
        if (!hasRoman && !hasDistinctSubtitle) return false;
      }
    }
    for (const t of candTokens) {
      if (AIO_SEQUEL_MARKERS.has(t) && !reqSet.has(t)) return false;
    }
    return true;
  };

  return candidateTargets.some(matchesOneTitle);
}

function parseSizeBytesFromText(text) {
  const s = String(text || "");
  const m = s.match(/\b(\d+(?:[.,]\d+)?)\s*(tib|tb|gib|gb|mib|mb|kib|kb)\b/i);
  if (!m) return null;
  const value = Number(m[1].replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith("t")) return Math.round(value * 1024 * 1024 * 1024 * 1024);
  if (unit.startsWith("g")) return Math.round(value * 1024 * 1024 * 1024);
  if (unit.startsWith("m")) return Math.round(value * 1024 * 1024);
  if (unit.startsWith("k")) return Math.round(value * 1024);
  return null;
}

const AIO_MANIFEST_CACHE = new Map();
const AIO_MANIFEST_INFLIGHT = new Map();
const AIO_MANIFEST_POSITIVE_TTL_MS = 60_000;
const AIO_MANIFEST_EMPTY_TTL_MS = 2_000;

function hasRealCandidateStream(streams) {
  if (!Array.isArray(streams) || streams.length === 0) return false;
  return streams.some(
    (s) =>
      !isAddonErrorPlaceholderStream(s) &&
      ((typeof s?.url === "string" && /^https?:\/\//i.test(s.url.trim())) ||
        (typeof s?.externalUrl === "string" && isStreamtapeUrl(s.externalUrl.trim())))
  );
}

function hasTransientAddonErrors(streams) {
  if (!Array.isArray(streams) || streams.length === 0) return false;
  return streams.some((s) => {
    if (!isAddonErrorPlaceholderStream(s)) return false;
    const msg = `${s?.name || ""} ${s?.description || ""}`.toLowerCase();
    return /(?:429|too many requests|timeout|aborted|500|502|503|504|temporarily|rate limit)/i.test(msg);
  });
}

async function fetchAioStreamsManifestCached(
  endpointStr,
  timeoutMs = 10500,
  allowColdRetry = true,
  bypassCache = false
) {
  const now = Date.now();
  if (!bypassCache) {
    const cached = AIO_MANIFEST_CACHE.get(endpointStr);
    if (cached) {
      const ttl = cached.hasReal ? AIO_MANIFEST_POSITIVE_TTL_MS : AIO_MANIFEST_EMPTY_TTL_MS;
      if (now - cached.ts <= ttl) {
        return {
          streams: cached.streams,
          fromCache: true,
          hadTransientErrors: Boolean(cached.hadTransientErrors),
        };
      }
      AIO_MANIFEST_CACHE.delete(endpointStr);
    }
  } else {
    AIO_MANIFEST_CACHE.delete(endpointStr);
  }

  if (!bypassCache) {
    const inflight = AIO_MANIFEST_INFLIGHT.get(endpointStr);
    if (inflight) {
      return inflight;
    }
  }

  const runFetchOnce = async (ms) => {
    const started = Date.now();
    try {
      const response = await fetch(endpointStr, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(ms),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, status: response.status, streams: [], elapsedMs: Date.now() - started };
      }
      const data = await response.json().catch(() => null);
      const streams = Array.isArray(data?.streams) ? data.streams : [];
      return { ok: true, status: response.status, streams, elapsedMs: Date.now() - started };
    } catch {
      return { ok: false, status: 0, streams: [], elapsedMs: Date.now() - started, timedOut: true };
    }
  };

  const task = (async () => {
    let res = await runFetchOnce(timeoutMs);
    const hasRealFirst = hasRealCandidateStream(res.streams);
    // Cold titles often populate AIOStreams cache right after an empty/error response or initial flake;
    // retry once quickly when it failed/timed out OR returned zero real streams within 9.5s.
    if (
      allowColdRetry &&
      !hasRealFirst &&
      ((!res.ok && !res.timedOut) || (res.ok && res.elapsedMs < 9500))
    ) {
      await new Promise((r) => setTimeout(r, 400));
      res = await runFetchOnce(8500);
    }

    const hasReal = hasRealCandidateStream(res.streams);
    const hadTransientErrors = hasTransientAddonErrors(res.streams) || Boolean(res.timedOut);
    // Never cache error-only / empty manifests for 60s (prevents poisoning retries after 429/timeout bursts!)
    if (hasReal) {
      if (AIO_MANIFEST_CACHE.size > 120) {
        const oldestKey = AIO_MANIFEST_CACHE.keys().next().value;
        if (oldestKey) AIO_MANIFEST_CACHE.delete(oldestKey);
      }
      AIO_MANIFEST_CACHE.set(endpointStr, {
        ts: Date.now(),
        streams: res.streams,
        hasReal: true,
        hadTransientErrors,
      });
    } else {
      AIO_MANIFEST_CACHE.delete(endpointStr);
    }
    return {
      streams: res.streams,
      fromCache: false,
      hadTransientErrors,
      hadTimeout: Boolean(res.timedOut),
    };
  })().finally(() => {
    if (AIO_MANIFEST_INFLIGHT.get(endpointStr) === task) {
      AIO_MANIFEST_INFLIGHT.delete(endpointStr);
    }
  });

  if (!bypassCache) {
    AIO_MANIFEST_INFLIGHT.set(endpointStr, task);
  }
  return task;
}

export async function resolveAioStreamsDirect(
  imdbId,
  mediaType,
  season = 0,
  episode = 0,
  options = {}
) {
  const startedAt = Date.now();

  try {
    const manifestUrl = process.env.AIOSTREAMS_MANIFEST_URL;
    if (!manifestUrl || !imdbId) return null;

    const endpoint = new URL(manifestUrl);
    endpoint.pathname = endpoint.pathname
      .replace(/\/manifest\.json\/?$/i, "")
      .replace(/\/+$/, "");

    const isTv = mediaType === "tv" || mediaType === "series";
    const streamId = isTv
      ? `${imdbId}:${season}:${episode}`
      : imdbId;

    endpoint.pathname +=
      `/stream/${isTv ? "series" : "movie"}/${encodeURIComponent(streamId)}.json`;
    endpoint.search = "";

    const manifestStartedAt = Date.now();
    const { streams: rawStreams, fromCache } = await fetchAioStreamsManifestCached(
      endpoint.toString(),
      8000,
      false
    );

    console.info("[STARTUP TIMING] AIO manifest response:", {
      durationMs: Date.now() - manifestStartedAt,
      streamCount: rawStreams.length,
      fromCache,
    });

    if (!Array.isArray(rawStreams) || !rawStreams.length) {
      console.info("[AIOSTREAMS] NO STREAMS:", imdbId);
      return null;
    }

    const data = { streams: rawStreams };


    const validRawStreams = data.streams.filter(
      (stream) =>
        !isAddonErrorPlaceholderStream(stream) &&
        isAioStreamMediaMatch(stream, {
          title: options?.title || "",
          originalTitle: options?.originalTitle || "",
          year: options?.year ?? null,
          mediaType,
          season,
          episode,
        })
    );

    if (process.env.DEBUG_STREAM_PROBES === "1") {
      console.debug("[AIOSTREAMS] SAFE STREAM SHAPE DIAGNOSTIC:", JSON.stringify({
        streams: validRawStreams.map((stream, index) => ({
          index,
          keys: stream && typeof stream === "object" ? Object.keys(stream) : [],
          urlFields: Object.keys(stream || {}).filter(key =>
            /url/i.test(key) && typeof stream[key] === "string"
          ),
          urlHosts: Object.entries(stream || {})
            .filter(([key, value]) => /url/i.test(key) && typeof value === "string")
            .map(([key, value]) => {
              try { return { field: key, host: new URL(value).hostname }; }
              catch { return { field: key, host: "invalid-url" }; }
            }),
          qualityText: [
            stream?.name || "",
            stream?.description || "",
            stream?.behaviorHints?.filename || ""
          ].join(" ").slice(0, 180)
        }))
      }, null, 2));
    }

    const qualityTier = stream => {
      const label = [
        stream?.name || "",
        stream?.description || "",
        stream?.behaviorHints?.filename || "",
      ].join(" ").toLowerCase();

      // Priority:
      // 0 = 1080p
      // 1 = 720p
      // 2 = 480p and other known resolutions from 480p to 1079p
      // 3 = 1440p and other known resolutions from 1080p to 2159p
      // 4 = 2160p / 4K and above
      // 5 = resolution unknown (last priority)

      const match = label.match(/\b(\d{3,4})\s*p\b/);

      if (/\b4k\b/.test(label)) return 4;

      if (!match) return 5;

      const resolution = Number(match[1]);

      if (resolution >= 2160) return 4;
      if (resolution === 1080) return 0;
      if (resolution === 720) return 1;
      if (resolution < 1080) return 2;
      return 3;
    };

    const streamList = validRawStreams;

    const rejectedNotWebReady = streamList.filter(
      stream => stream?.behaviorHints?.notWebReady === true
    ).length;

    const externalUrlOnly = streamList.filter(
      stream =>
        typeof stream?.url !== "string" &&
        typeof stream?.externalUrl === "string"
    ).length;

    const missingOrInvalidDirectUrl = streamList.filter(
      stream =>
        typeof stream?.url !== "string" ||
        !/^https?:\/\//i.test(stream.url)
    ).length;

    console.info("[AIOSTREAMS] DIRECT URL FILTER DIAGNOSTIC:", {
      totalStreams: streamList.length,
      rejectedNotWebReady,
      externalUrlOnly,
      missingOrInvalidDirectUrl
    });

    const isHdHubDirectResolver = stream => {
      try {
        const url = new URL(stream?.url);
        return (
          (url.protocol === "http:" || url.protocol === "https:") &&
          url.hostname.toLowerCase() === "hdhub.thevolecitor.qzz.io"
        );
      } catch {
        return false;
      }
    };

    const candidates = streamList
      .map((stream, originalIndex) => {
        const directUrl =
          typeof stream?.url === "string" && /^https?:\/\//i.test(stream.url)
            ? stream.url
            : typeof stream?.externalUrl === "string" && isStreamtapeUrl(stream.externalUrl)
              ? stream.externalUrl
              : "";
        return {
          stream: directUrl && directUrl !== stream?.url ? { ...stream, url: directUrl } : stream,
          originalIndex,
          tier: qualityTier(stream),
        };
      })
      .filter(item =>
        item.tier >= 0 &&
        typeof item.stream?.url === "string" &&
        /^https?:\/\//i.test(item.stream.url)
      );

    console.info("[AIOSTREAMS] QUALITY CANDIDATES:", {
      imdbId,
      total: candidates.length,
      counts: {
        "1080p": candidates.filter(item => item.tier === 0).length,
        "720p": candidates.filter(item => item.tier === 1).length,
        "480p-1079p": candidates.filter(item => item.tier === 2).length,
        "1081p-2159p": candidates.filter(item => item.tier === 3).length,
        "2160p+": candidates.filter(item => item.tier === 4).length,
        "unknown-resolution": candidates.filter(item => item.tier === 5).length,
      },
      priority: ["1080p", "720p", "480p", "1440p+", "2160p+", "unknown"],
      minimumKnownResolution: 480,
      selectionMode: "sequential_quality_priority",
    });

    async function probeCandidate(candidate, signal) {
      const { stream, originalIndex } = candidate;
      const rawHeaders =
        stream?.behaviorHints?.proxyHeaders?.request || {};

      const allowed = new Set([
        "referer", "origin", "user-agent", "cookie", "authorization",
      ]);

      const providerHeaders = {};

      if (
        rawHeaders &&
        typeof rawHeaders === "object" &&
        !Array.isArray(rawHeaders)
      ) {
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (
            allowed.has(name.toLowerCase()) &&
            typeof value === "string" &&
            !/[\r\n]/.test(value)
          ) {
            providerHeaders[name] = value;
          }
        }
      }

      // Scrape Streamtape embed/watch URLs directly to verified MP4 CDN URL
      if (isStreamtapeUrl(stream.url)) {
        const extracted = await extractStreamtapeDirect(stream.url, { signal });
        if (!extracted?.url) {
          throw new Error("streamtape_extract_failed");
        }
        return {
          url: extracted.url,
          headers: extracted.headers || {},
          contentType: extracted.contentType || "video/mp4",
          quality: extracted.quality || null,
          provider: "Streamtape",
          originalIndex,
        };
      }

      const initialLooksHls = /\.m3u8(?:[?#]|$)/i.test(stream.url) || stream.url.toLowerCase().includes("/m3u8/");
      let probeResult = await fetchValidated(
        stream.url,
        providerHeaders,
        initialLooksHls ? null : "bytes=0-4095",
        null,
        signal
      );
      if (
        !initialLooksHls &&
        [403, 405, 416, 501, 502].includes(probeResult.response.status)
      ) {
        await probeResult.response.body?.cancel().catch(() => {});
        probeResult = await fetchValidated(
          stream.url,
          providerHeaders,
          null,
          null,
          signal
        );
      }
      const probe = probeResult.response;
      const resolvedFinalUrl = String(probeResult.finalUrl || probe.url || stream.url);

      if (probe.status !== 200 && probe.status !== 206) {
        await probe.body?.cancel().catch(() => {});
        throw new Error(`probe_http_${probe.status}`);
      }

      const contentType = (
        probe.headers.get("content-type") || ""
      ).toLowerCase();

      const isHls =
          /mpegurl/.test(contentType) ||
          /\.m3u8(?:[?#]|$)/i.test(resolvedFinalUrl);

      const isVideo =
        contentType.startsWith("video/") ||
        contentType.includes("application/octet-stream") ||
        contentType.includes("binary/octet-stream") ||
        contentType.includes("application/x-matroska") ||
        contentType.includes("application/mp4") ||
        (!contentType && /\.(?:mp4|mkv|webm|m4v|mov|ts)(?:[?#]|$)/i.test(resolvedFinalUrl));

      if (isHls) {
        const reader = probe.body?.getReader();

        if (!reader) {
          await probe.body?.cancel().catch(() => {});
          throw new Error("hls_probe_body_missing");
        }

        let masterText = "";
        let totalBytes = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            totalBytes += value.length;
            if (totalBytes > 256 * 1024) {
              throw new Error("hls_master_playlist_too_large");
            }

            masterText += new TextDecoder().decode(value);
          }
        } finally {
          try { reader.releaseLock(); } catch {}
        }

        masterText = masterText.replace(/^\uFEFF/, "").trimStart();

        if (!masterText.startsWith("#EXTM3U")) {
          throw new Error("invalid_hls_playlist");
        }

        const masterBase = resolvedFinalUrl;
        const lines = masterText.split(/\r?\n/);
        const childPlaylists = new Set();

        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;

          if (line.startsWith("#") && /URI="/i.test(line)) {
            for (const match of line.matchAll(/URI="([^"]+)"/gi)) {
              if (/\.m3u8(?:[?#]|$)/i.test(match[1])) {
                childPlaylists.add(
                  new URL(match[1], masterBase).toString()
                );
              }
            }
          }

          if (line.startsWith("#EXT-X-STREAM-INF")) {
            for (let j = i + 1; j < lines.length; j++) {
              const next = lines[j].trim();
              if (!next || next.startsWith("#")) continue;

              // A variant playlist URI does not need a .m3u8 extension.
              // Its actual playlist content is verified below.
              try {
                childPlaylists.add(
                  new URL(next, masterBase).toString()
                );
              } catch {
                throw new Error("invalid_hls_variant_url");
              }

              break;
            }
          }
        }

        const hasVariant = lines.some(line =>
          line.trim().startsWith("#EXT-X-STREAM-INF")
        );

        if (hasVariant && childPlaylists.size === 0) {
          throw new Error("hls_master_has_no_child_playlists");
        }

        const childControllers = [];

          const childChecks = [...childPlaylists].map(async childUrl => {
            const controller = new AbortController();
            childControllers.push(controller);

            const childSignal = signal
              ? AbortSignal.any([signal, controller.signal])
              : controller.signal;

            const childFetch = await fetchValidated(
              childUrl,
              providerHeaders,
              null,
              null,
              childSignal
            );

            const response = childFetch.response;

            if (!response.ok) {
              await response.body?.cancel().catch(() => {});
              throw new Error(`hls_child_playlist_http_${response.status}`);
            }

            const reader = response.body?.getReader();
            if (!reader) {
              await response.body?.cancel().catch(() => {});
              throw new Error("hls_child_playlist_body_missing");
            }

            let text = "";
            let bytes = 0;

            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.length;
                if (bytes > 256 * 1024) {
                  throw new Error("hls_child_playlist_too_large");
                }
                text += new TextDecoder().decode(value);
              }
            } finally {
              try { reader.releaseLock(); } catch {}
            }

            if (!text.replace(/^\\uFEFF/, "").trimStart().startsWith("#EXTM3U")) {
              throw new Error("invalid_hls_child_playlist");
            }

            return {
              controller,
              finalUrl: childFetch.finalUrl || childUrl
            };
          });

          let verifiedChild;

          try {
            verifiedChild = await Promise.any(childChecks);
          } catch (error) {
            for (const controller of childControllers) controller.abort();

            const reasons = error?.errors
              ?.map(item => item?.message)
              .filter(Boolean)
              .join(",");

            throw new Error(
              `hls_no_valid_child_playlist:${reasons || "all_children_failed"}`
            );
          }

          for (const controller of childControllers) {
            if (controller !== verifiedChild.controller) controller.abort();
          }

          console.info("[AIOSTREAMS] HLS CHILD VERIFIED:", {
            imdbId,
            index: originalIndex,
            host: new URL(verifiedChild.finalUrl).host
          });


        await probe.body?.cancel().catch(() => {});
      } else {
        if (!isVideo) {
          await probe.body?.cancel().catch(() => {});
          throw new Error(`invalid_video_content_type:${contentType}`);
        }
        const reader = probe.body?.getReader();
        let head = Buffer.alloc(0);
        if (reader) {
          try {
            const { value } = await reader.read();
            if (value) head = Buffer.from(value);
          } finally {
            try { await reader.cancel(); } catch {}
          }
        }
        if (head.length < 4) {
          throw new Error("empty_video_probe");
        }
        if (
          (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07)) ||
          (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) ||
          (head.length >= 6 && head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) ||
          (head[0] === 0x1f && head[1] === 0x8b)
        ) {
          throw new Error("archive_not_playable_video");
        }
        const headTxt = head.subarray(0, Math.min(head.length, 64)).toString("utf8").trimStart();
        if (/^(?:<!doctype|<html|<\?xml|\{|\[)/i.test(headTxt)) {
          throw new Error("html_or_json_not_video");
        }
      }

      return {
        url: probe.url || stream.url,
        headers: providerHeaders,
        originalIndex,
        provider: String(stream.name || "unknown").trim(),
        status: probe.status,
        contentType,
      };
    }

    async function probeGroup(items, signal, quality) {
      if (!items.length) return null;

      const attempts = items.map(candidate => {
        const candidateTimeout = AbortSignal.timeout(6500);
        const candidateSignal = signal
          ? AbortSignal.any([signal, candidateTimeout])
          : candidateTimeout;

        return probeCandidate(candidate, candidateSignal).catch(error => {
          if (process.env.DEBUG_STREAM_PROBES === "1" && !signal?.aborted) {
            console.debug("[AIOSTREAMS] probe skipped:", imdbId, candidate.originalIndex, quality, error?.message || "skipped");
          }
          throw error;
        });
      });

      return Promise.any(attempts).catch(() => null);
    }

    // Fast-start: race top HD (1080p + 720p) non-CAM candidates together in parallel
    // so the very first fast, verified source wins immediately without sequential waits.
    const parallelStartedAt = Date.now();
    const selectionDeadlineMs = 10500;
    const selectionDeadline = parallelStartedAt + selectionDeadlineMs;

    let selected = null;
    let candidatesProbedInParallel = 0;

    const qualityOrder = [
      [2, "480p_TO_1079p"],
      [3, "1081p_TO_2159p"],
      [4, "2160p_PLUS"],
      [5, "UNKNOWN_RESOLUTION"],
    ];

    const isCamCandidate = candidate => {
      const stream = candidate.stream || {};
      const hints = stream.behaviorHints || {};
      const sourceText = [
        stream.name,
        stream.description,
        hints.filename,
      ].filter(Boolean).join(" ");

      return /\b(cam|hdcam|hd-ts|telesync|telecine|predvd|workprint)\b/i
        .test(sourceText);
    };

    const nonCamCandidates = candidates.filter(
      candidate => !isCamCandidate(candidate)
    );

    const camCandidates = candidates.filter(
      candidate => isCamCandidate(candidate)
    );

    const selectionGroups = [];

    // Combined fast HD tier: race 1080p and 720p together for fastest possible first play
    const fastHdItems = nonCamCandidates.filter(
      candidate => candidate.tier === 0 || candidate.tier === 1
    );
    if (fastHdItems.length) {
      selectionGroups.push({ items: fastHdItems, quality: "1080p_720p_FAST_RACE" });
    }

    for (const [tier, label] of qualityOrder) {
      const items = nonCamCandidates.filter(
        candidate => candidate.tier === tier
      );
      if (items.length) {
        selectionGroups.push({ items, quality: label });
      }
    }

    const camAllOrder = [
      [0, "1080p"],
      [1, "720p"],
      ...qualityOrder,
    ];
    for (const [tier, label] of camAllOrder) {
      const items = camCandidates.filter(
        candidate => candidate.tier === tier
      );
      if (items.length) {
        selectionGroups.push({
          items,
          quality: `${label}_CAM_FALLBACK`,
        });
      }
    }

    for (const group of selectionGroups) {
      const remainingMs = selectionDeadline - Date.now();
      if (remainingMs <= 0) break;

      const groupController = new AbortController();
      let groupTimer;

      const groupTimeout = new Promise(resolve => {
        groupTimer = setTimeout(() => {
          groupController.abort(
            new Error("selection_deadline_exceeded")
          );
          resolve(null);
        }, remainingMs);
      });

      candidatesProbedInParallel += group.items.length;

      try {
        const groupPromise = probeGroup(
          group.items,
          groupController.signal,
          group.quality
        );

        selected = await Promise.race([
          groupPromise,
          groupTimeout,
        ]);
      } finally {
        clearTimeout(groupTimer);
        groupController.abort(
          new Error(
            selected
              ? "preferred_playable_source_selected"
              : "quality_group_finished"
          )
        );
      }

      if (selected) break;
    }

    const selectionDurationMs = Date.now() - parallelStartedAt;

    const selectedQualityTier = selected
      ? candidates.find(item =>
          item.originalIndex === selected.originalIndex
        )?.tier
      : null;

    const selectedCandidate = selected
      ? candidates.find(item => item.originalIndex === selected.originalIndex)
      : null;

    const selectedQuality = selectedCandidate
      ? ({
          0: "1080p",
          1: "720p",
          2: "480p_TO_1079p",
          3: "1081p_TO_2159p",
          4: "2160p_PLUS",
          5: "UNKNOWN_RESOLUTION",
        }[selectedCandidate.tier] || "UNKNOWN")
      : null;

    console.info("[AIOSTREAMS] FIRST PLAYABLE SELECTION:", {
      imdbId,
      selected: Boolean(selected),
      provider: selected?.provider || null,
      quality: selectedQuality,
      candidatesProbedInParallel,
      durationMs: Date.now() - parallelStartedAt,
      deadlineMs: selectionDeadlineMs,
    });

    if (!selected) {
      console.info("[AIOSTREAMS] NO VERIFIED PLAYABLE STREAM:", {
        imdbId,
        durationMs: Date.now() - startedAt,
      });
      return null;
    }

    console.info("[AIOSTREAMS] VERIFIED PLAYABLE STREAM:", {
      imdbId,
      index: selected.originalIndex,
      status: selected.status,
      contentType: selected.contentType,
      provider: selected.provider,
      quality: selectedQuality,
      totalResolutionMs: Date.now() - startedAt,
    });

    return {
      url: selected.url,
      headers: selected.headers,
    };
  } catch (error) {
    console.warn("[AIOSTREAMS] ERROR:", {
      message: error.message,
      durationMs: Date.now() - startedAt,
    });
    return null;
  }
}

// Discover and verify every direct AIOStreams source for the quality/source picker.
// This is intentionally separate from resolveAioStreamsDirect(), which remains the
// fast single-source startup path.

// Bounded worker pool. Results stay in input order; failures do not stop
// other candidates. Used only by source discovery and live playback.
async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let cursor = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (true) {
        const index = cursor++;
        if (index >= items.length) return;

        try {
          results[index] = await mapper(items[index], index);
        } catch {
          results[index] = null;
        }
      }
    }
  );

  await Promise.all(workers);
  return results;
}

// Probe a limited number of live candidates at once. Return immediately
// when the first candidate is verified and abort the remaining fetches.
async function firstVerifiedWithConcurrency(items, concurrency, verify) {
  if (!items.length) return null;

  const controller = new AbortController();
  let cursor = 0;
  let winnerFound = false;
  let resolveWinner;

  const winnerPromise = new Promise(resolve => {
    resolveWinner = resolve;
  });

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (!controller.signal.aborted) {
        const index = cursor++;
        if (index >= items.length) return;

        try {
          const result = await verify(items[index], controller.signal);
          if (result && !winnerFound) {
            winnerFound = true;
            resolveWinner(result);
            controller.abort();
            return;
          }
        } catch {
          // A failed candidate must not prevent trying the next one.
        }
      }
    }
  );

  const exhaustedPromise = Promise.all(workers).then(() => null);
  const winner = await Promise.race([winnerPromise, exhaustedPromise]);

  if (!controller.signal.aborted) controller.abort();
  return winner;
}

export async function resolveAioStreamsSources(imdbId, mediaType, season = 0, episode = 0, options = {}) {
  const manifestUrl = process.env.AIOSTREAMS_MANIFEST_URL;
  const rawPrimary = String(imdbId || "").trim();
  const cleanImdb = /^tt\d{5,12}$/i.test(rawPrimary) ? rawPrimary.toLowerCase() : "";
  const rawTmdbOption = String(
    options?.tmdbId ||
      (/^tmdb:\d{1,12}$/i.test(rawPrimary) ? rawPrimary.slice(5) : /^\d{1,12}$/.test(rawPrimary) ? rawPrimary : "")
  ).trim();
  const cleanTmdb = /^\d{1,12}$/.test(rawTmdbOption) ? rawTmdbOption : "";

  const lookupIds = [];
  if (cleanImdb) lookupIds.push(cleanImdb);
  if (cleanTmdb) lookupIds.push(`tmdb:${cleanTmdb}`);
  if (!manifestUrl || lookupIds.length === 0) return [];

  const onMoreSources = typeof options?.onMoreSources === "function" ? options.onMoreSources : null;
  const baseEndpoint = new URL(manifestUrl);
  baseEndpoint.pathname = baseEndpoint.pathname.replace(/\/manifest\.json\/?$/i, "").replace(/\/+$/, "");
  const isTv = mediaType === "tv" || mediaType === "series";

  const extractDirectLinksFromHtml = (htmlText, baseUrl) => {
    if (!htmlText) return [];
    const found = [];
    const seenLinks = new Set();
    const pushUrl = (raw) => {
      if (!raw || typeof raw !== "string") return;
      const cleaned = raw.replace(/&amp;/gi, "&").trim();
      if (!cleaned || cleaned.startsWith("#") || cleaned.startsWith("javascript:")) return;
      let abs = "";
      try {
        abs = new URL(cleaned, baseUrl).toString();
      } catch {
        return;
      }
      if (!/^https?:\/\//i.test(abs)) return;
      if (/\b(github\.com|t\.me|telegram\.me|discord\.gg|facebook\.com|twitter\.com|instagram\.com|google\.com\/recaptcha|cloudflare\.com\/cdn-cgi)\b/i.test(abs)) {
        return;
      }
      if (/\.(?:css|js|png|jpg|jpeg|gif|svg|ico|woff2?|ttf)(?:[?#]|$)/i.test(abs)) return;
      if (seenLinks.has(abs)) return;
      seenLinks.add(abs);
      found.push(abs);
    };

    const patterns = [
      /href\s*=\s*["'](https?:\/\/[^"'\s<>]+)["']/gi,
      /(?:window\.location(?:\.href)?|location\.replace)\s*(?:=|\()\s*["'](https?:\/\/[^"'\s<>]+)["']/gi,
      /(?:file|url|src|link)\s*[:=]\s*["'](https?:\/\/[^"'\s<>]+)["']/gi,
    ];
    for (const re of patterns) {
      for (const m of htmlText.matchAll(re)) {
        pushUrl(m[1]);
      }
    }
    // Prioritize known direct video/CDN hosts first
    const scoreLink = (u) => {
      const l = u.toLowerCase();
      if (/\.(?:mp4|mkv|webm|m3u8)(?:[?#]|$)/i.test(l)) return 100;
      if (/pixeldrain\.(?:dev|com)\/api\/file|r2\.cloudflarestorage\.com|\.r2\.dev|workers\.dev|googleusercontent\.com|fsl\.|gigabytes|b-cdn\.net|fastly|cdn\./i.test(l)) return 90;
      if (/hubcloud\.|vcloud\.|gamerxyt\.|carnewz\.|cryptoinsights\./i.test(l)) return 60;
      return 10;
    };
    return found
      .filter((u) => scoreLink(u) >= 60 && u !== baseUrl)
      .sort((a, b) => scoreLink(b) - scoreLink(a))
      .slice(0, 4);
  };

  const inspectMediaSignature = (buf, ctLower, finalUrl, totalSize = null) => {
    if (!buf || buf.length < 4) return { playable: false, reason: "empty_body" };

    if (buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) {
      const zipMethod = buf.length >= 10 ? buf.readUInt16LE(8) : -1;
      return { playable: false, reason: `zip_archive_m${zipMethod}` };
    }
    if (buf[0] === 0x52 && buf[1] === 0x61 && buf[2] === 0x72 && buf[3] === 0x21) {
      return { playable: false, reason: "rar_archive" };
    }
    if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf) {
      return { playable: false, reason: "7z_archive" };
    }
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      return { playable: false, reason: "gzip" };
    }
    if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
      return { playable: false, reason: "pdf" };
    }
    if (
      (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
      (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
      (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38)
    ) {
      return { playable: false, reason: "image" };
    }

    const headText = buf.subarray(0, Math.min(buf.length, 256))
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimStart();

    if (headText.startsWith("#EXTM3U")) {
      return { playable: true, format: "hls", contentType: "application/vnd.apple.mpegurl" };
    }

    if (
      /^(?:<!doctype|<html|<head|<body|<\?xml|<error|\{|\[)/i.test(headText) ||
      /^(?:error|404|403|500|502|503|not found|access denied|forbidden|bad gateway|rate limit)/i.test(headText)
    ) {
      return { playable: false, reason: "text_or_html" };
    }

    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      const isWebm = ctLower.includes("webm") || buf.subarray(0, 64).includes(Buffer.from("webm"));
      return {
        playable: true,
        format: isWebm ? "webm" : "mkv",
        contentType: isWebm ? "video/webm" : "video/x-matroska",
      };
    }

    if (buf.length >= 8) {
      const box = buf.subarray(4, 8).toString("ascii");
      if (["ftyp", "moov", "mdat", "free", "wide", "styp", "sidx"].includes(box)) {
        return { playable: true, format: "mp4", contentType: "video/mp4" };
      }
    }

    if (buf[0] === 0x47 && (buf.length < 189 || buf[188] === 0x47)) {
      return { playable: true, format: "ts", contentType: "video/mp2t" };
    }

    if (buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56) {
      return { playable: true, format: "flv", contentType: "video/x-flv" };
    }

    if (
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "AVI "
    ) {
      return { playable: true, format: "avi", contentType: "video/x-msvideo" };
    }

    if (buf.subarray(0, 4).toString("ascii") === "OggS") {
      return { playable: true, format: "ogg", contentType: "video/ogg" };
    }

    const lowerUrl = String(finalUrl || "").toLowerCase();
    const isBinaryMedia =
      ctLower.startsWith("video/") ||
      ctLower.includes("octet-stream") ||
      ctLower.includes("matroska") ||
      ctLower.includes("application/mp4") ||
      (!ctLower && /\.(?:mp4|mkv|webm|m4v|mov|ts)(?:[?#]|$)/.test(lowerUrl));

    if (
      isBinaryMedia &&
      buf.length >= 16 &&
      (ctLower.startsWith("video/") ||
        /\.(?:mp4|mkv|webm|m4v|mov|ts)(?:[?#]|$)/.test(lowerUrl) ||
        (typeof totalSize === "number" && totalSize >= 2 * 1024 * 1024))
    ) {
      const fmt = ctLower.includes("mp4") || /\.mp4(?:[?#]|$)/.test(lowerUrl)
        ? "mp4"
        : ctLower.includes("matroska") || ctLower.includes("mkv") || /\.mkv(?:[?#]|$)/.test(lowerUrl)
          ? "mkv"
          : ctLower.includes("webm") || /\.webm(?:[?#]|$)/.test(lowerUrl)
            ? "webm"
            : "video";
      return {
        playable: true,
        format: fmt,
        contentType: ctLower.startsWith("video/")
          ? ctLower
          : fmt === "mp4"
            ? "video/mp4"
            : fmt === "mkv"
              ? "video/x-matroska"
              : fmt === "webm"
                ? "video/webm"
                : "video/mp4",
      };
    }

    return { playable: false, reason: "unrecognized_payload" };
  };

  const readPrefixBytes = async (body, maxBytes, signal) => {
    if (!body) return Buffer.alloc(0);
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done || !value) break;
        const chunk = Buffer.from(value);
        chunks.push(chunk);
        total += chunk.length;
      }
    } finally {
      try { await reader.cancel(); } catch {}
    }
    return chunks.length ? Buffer.concat(chunks, total) : Buffer.alloc(0);
  };

  const parseTotalSizeBytes = (resp) => {
    const cr = resp.headers.get("content-range") || "";
    const crMatch = cr.match(/\/(\d+)\s*$/);
    if (crMatch) return Number(crMatch[1]);
    const cl = resp.headers.get("content-length") || "";
    if (/^\d+$/.test(cl.trim())) return Number(cl.trim());
    return null;
  };

  const MAX_PREFERRED_BYTES = 3 * 1024 * 1024 * 1024;
  const parseQualityPixels = (src) => {
    const q = String(src?.quality || "").toLowerCase();
    if (q.includes("4320") || q.includes("8k")) return 4320;
    if (q.includes("2160") || q.includes("4k")) return 2160;
    if (q.includes("1440")) return 1440;
    if (q.includes("1080")) return 1080;
    if (q.includes("720")) return 720;
    if (q.includes("480")) return 480;
    if (q.includes("360")) return 360;
    return 0;
  };
  const getHindiDualLanguageBoost = (src) => {
    const langs = Array.isArray(src?.languages)
      ? src.languages.map((l) => String(l || "").toLowerCase())
      : [];
    const meta = [
      src?.provider || "",
      src?.description || "",
      src?.title || "",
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
      /\b(hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)|org[\s._-]*hin(?:di)?)\b/i.test(
        meta
      );
    const hasEnglish =
      isDual ||
      langs.some((l) => l === "english" || l === "eng" || l === "en") ||
      /\b(english|eng)\b/i.test(meta);
    if (hasHindi && hasEnglish) return 320;
    if (hasHindi) return 240;
    if (/\bmulti[\s._-]*audio\b|\bmulti[\s._-]*lang/i.test(meta)) return 140;
    return 0;
  };
  const qualityPriorityRank = (src) => {
    const px = parseQualityPixels(src);
    const sz = typeof src?._sizeBytes === "number" ? src._sizeBytes : null;
    const under3Gb = sz !== null && sz > 0 && sz <= MAX_PREFERRED_BYTES;
    const langBoost = getHindiDualLanguageBoost(src);
    if (px === 1080) return langBoost + (under3Gb ? 100 : 88);
    if (px === 720) return langBoost + (under3Gb ? 76 : 70);
    if (px === 0) return langBoost + 60;
    if (px === 1440) return langBoost + 52;
    if (px >= 2160) return langBoost + 46;
    if (px === 480) return langBoost + 28;
    return langBoost + 15;
  };
  const sortVerified = (list) =>
    [...list].sort((a, b) => {
      const qDiff = qualityPriorityRank(b) - qualityPriorityRank(a);
      if (qDiff !== 0) return qDiff;
      const rankFmt = (fmt) => (fmt === "hls" ? 3 : fmt === "mp4" || fmt === "webm" ? 2 : 1);
      const diff = rankFmt(b._detectedFormat) - rankFmt(a._detectedFormat);
      if (diff !== 0) return diff;
      return (a._latencyMs || 9999) - (b._latencyMs || 9999);
    });

  const resolveForLookup = async (lookupId, { timeoutMs, allowColdRetry, bypassCache }) => {
    const endpoint = new URL(baseEndpoint.toString());
    const streamId = isTv ? `${lookupId}:${season}:${episode}` : lookupId;
    endpoint.pathname += `/stream/${isTv ? "series" : "movie"}/${encodeURIComponent(streamId)}.json`;
    endpoint.search = "";
    const endpointStr = endpoint.toString();

    const fetched = await fetchAioStreamsManifestCached(
      endpointStr,
      timeoutMs,
      allowColdRetry,
      bypassCache
    );
    const rawStreams = Array.isArray(fetched?.streams) ? fetched.streams : [];
    const hadTransientErrors = Boolean(fetched?.hadTransientErrors);

    if (!rawStreams.length) {
      AIO_MANIFEST_CACHE.delete(endpointStr);
      return { sources: [], hadTransientErrors };
    }

    const allowedHeaderNames = new Set([
      "referer", "origin", "user-agent", "cookie", "authorization",
    ]);

    const output = [];
    const seen = new Set();

    for (let index = 0; index < rawStreams.length && output.length < 50; index++) {
      const stream = rawStreams[index];
      const rawUrl =
        typeof stream?.url === "string" && /^https?:\/\//i.test(stream.url.trim())
          ? stream.url.trim()
          : typeof stream?.externalUrl === "string" && isStreamtapeUrl(stream.externalUrl.trim())
            ? stream.externalUrl.trim()
            : "";

      if (!rawUrl || seen.has(rawUrl)) continue;
      if (/\b(github\.com|t\.me|telegram\.me|discord\.gg|pengu\.uk\/signin)\b/i.test(rawUrl)) {
        continue;
      }

      if (isAddonErrorPlaceholderStream(stream)) {
        continue;
      }
      if (
        !isAioStreamMediaMatch(stream, {
          imdbId: cleanImdb,
          title: options?.title || "",
          originalTitle: options?.originalTitle || "",
          year: options?.year ?? null,
          mediaType,
          season,
          episode,
          originalLanguage: options?.originalLanguage || "",
          runtimeSec: options?.runtimeSec || 0,
        })
      ) {
        continue;
      }
      seen.add(rawUrl);

      const rawHeaders = stream?.behaviorHints?.proxyHeaders?.request || {};
      const providerHeaders = {};
      if (rawHeaders && typeof rawHeaders === "object" && !Array.isArray(rawHeaders)) {
        for (const [name, value] of Object.entries(rawHeaders)) {
          if (
            allowedHeaderNames.has(name.toLowerCase()) &&
            typeof value === "string" &&
            !/[\r\n]/.test(value)
          ) {
            providerHeaders[name] = value;
          }
        }
      }

      const text = [
        stream.name,
        stream.description,
        stream.behaviorHints?.filename,
      ].filter(Boolean).join(" ").slice(0, 500);

      const q = text.match(/\b(\d{3,4})\s*p\b/i);
      const quality = /\b8k\b/i.test(text)
        ? "4320p"
        : (/\b4k\b/i.test(text)
            ? "2160p"
            : (q ? `${q[1]}p` : "Auto HD"));

      const metadataLines = [
        stream.name || "",
        stream.description || "",
        stream.behaviorHints?.filename || "",
      ].join("\n").split(/\r?\n/);

      const languageFragments = [];
      for (const line of metadataLines) {
        const explicit = line.match(
          /(?:🌎|(?:audio|languages?|language|dub(?:bed)?(?:\s+in)?))\s*[:：=-]?\s*(.+)$/i
        );
        if (explicit) languageFragments.push(explicit[1]);

        const sizeLabel = line.match(
          /^\s*([^|·•]{2,50}?)\s*[·•]\s*\d+(?:[.,]\d+)?\s*(?:GB|MB|KB)\b/i
        );
        if (sizeLabel) languageFragments.push(sizeLabel[1]);
      }

      const rawLanguageFields = [
        stream.language,
        stream.languages,
        stream.audio,
        stream.behaviorHints?.language,
        stream.behaviorHints?.languages,
      ];
      for (const value of rawLanguageFields) {
        if (typeof value === "string") languageFragments.push(value);
        else if (Array.isArray(value)) {
          languageFragments.push(...value.filter(item => typeof item === "string"));
        }
      }

      const languages = [...new Set(
        languageFragments
          .flatMap(fragment => fragment.split(/\s*[|,/;+&]\s*/))
          .map(value => value
            .replace(/^[\s🌎🎧📦📁]+|[\s🎧📦📁]+$/g, "")
            .replace(/\s+/g, " ")
            .trim()
          )
          .filter(value =>
            value.length > 1 &&
            value.length <= 40 &&
            /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(value)
          )
      )];

      // Also capture explicit Dual Audio / Hindi / English tags from title/description/filename
      const addNormLang = (name) => {
        if (!languages.some((l) => l.toLowerCase() === name.toLowerCase())) {
          languages.push(name);
        }
      };
      if (/\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b|\beng(?:lish)?[\s._+/-]+hin(?:di)?\b/i.test(text)) {
        addNormLang("Hindi");
        addNormLang("English");
      } else {
        if (/\b(hindi|hin[\s._-]*(?:org|dub|dubbed|dd|aac|5\.1|2\.0)|org[\s._-]*hin(?:di)?)\b/i.test(text)) {
          addNormLang("Hindi");
        }
        if (/\b(english|eng)\b/i.test(text)) {
          addNormLang("English");
        }
        if (languages.length === 0 && /\bmulti[\s._-]*audio\b/i.test(text)) {
          addNormLang("Multi-Audio");
        }
      }

      const sourceName = String(stream.name || "FlixBox")
        .replace(/[\r\n]/g, " ")
        .slice(0, 100);

      const lowerUrl = rawUrl.toLowerCase();
      const lowerFilename = String(stream.behaviorHints?.filename || text).toLowerCase();
      const isHls = /\.m3u8(?:[?#]|$)/i.test(lowerUrl) || lowerUrl.includes("/m3u8/") || lowerUrl.includes("m3u8");
      const isMkv = /\.mkv(?:[?#]|$)/i.test(lowerUrl) || lowerFilename.includes(".mkv");
      const contentType = isHls
        ? "application/vnd.apple.mpegurl"
        : isMkv
          ? "video/x-matroska"
          : /\.mp4(?:[?#]|$)/i.test(lowerUrl)
            ? "video/mp4"
            : "";

      const sourceId = createHash("sha256")
        .update(`${lookupId}|${mediaType}|${season}|${episode}|${index}|${rawUrl}`)
        .digest("hex")
        .slice(0, 16);

      output.push({
        id: sourceId,
        provider: sourceName,
        quality,
        languages,
        description: String(stream.description || "").slice(0, 240),
        url: rawUrl,
        headers: providerHeaders,
        contentType,
        _sizeBytes: parseSizeBytesFromText(text),
        status: 200,
        verified: false,
      });
    }

    if (!output.length) {
      AIO_MANIFEST_CACHE.delete(endpointStr);
      return { sources: [], hadTransientErrors };
    }

    output.sort((a, b) => qualityPriorityRank(b) - qualityPriorityRank(a));
    const hostBuckets = new Map();
    for (const cand of output) {
      let hostKey = "other";
      try {
        hostKey = new URL(cand.url).hostname.toLowerCase();
      } catch {}
      if (!hostBuckets.has(hostKey)) hostBuckets.set(hostKey, []);
      hostBuckets.get(hostKey).push(cand);
    }
    const diverseOrdered = [];
    let addedInPass = true;
    while (addedInPass && diverseOrdered.length < output.length) {
      addedInPass = false;
      for (const bucket of hostBuckets.values()) {
        if (bucket.length > 0) {
          diverseOrdered.push(bucket.shift());
          addedInPass = true;
        }
      }
    }
    const candidatesToProbe = diverseOrdered.slice(0, 36);
    const wave2Candidates = diverseOrdered.slice(36, 60);

    const bgAbort = new AbortController();
    const verifiedList = [];
    const isPreferredFastHd = (src) => {
      const px = parseQualityPixels(src);
      return px === 1080 || px === 720 || px === 0;
    };
    const totalHdCandidates = candidatesToProbe.filter(isPreferredFastHd).length;
    let settledHdCandidates = 0;

    let firstWinResolved = false;
    let sdGraceTimer = null;
    let resolveFirstWin;
    const firstWinPromise = new Promise((resolve) => {
      resolveFirstWin = resolve;
    });

    const triggerFirstWin = () => {
      if (firstWinResolved) return;
      firstWinResolved = true;
      if (sdGraceTimer) {
        clearTimeout(sdGraceTimer);
        sdGraceTimer = null;
      }
      resolveFirstWin(sortVerified(verifiedList));
    };

    const hasHindiDualCandidates = candidatesToProbe.some((c) => getHindiDualLanguageBoost(c) >= 200);
    const onVerifiedSource = (src) => {
      verifiedList.push(src);
      if (firstWinResolved) return;
      const isHindiOrDual = getHindiDualLanguageBoost(src) >= 200;
      if ((isPreferredFastHd(src) && (isHindiOrDual || !hasHindiDualCandidates)) || settledHdCandidates >= totalHdCandidates) {
        triggerFirstWin();
        return;
      }
      // If an English-only HD link returned first while a Dual Audio / Hindi Dubbed link is still probing,
      // wait briefly (up to 650ms) so the Dual/Hindi link can win primary playback cleanly!
      if (!sdGraceTimer) {
        sdGraceTimer = setTimeout(triggerFirstWin, hasHindiDualCandidates && !isHindiOrDual ? 650 : 300);
      }
    };

    const probeDirectMediaUrl = async (targetUrl, headers, probeSignal, allowHtmlUnwrapDepth = 1) => {
      const initialLooksHls =
        /\.m3u8(?:[?#]|$)/i.test(targetUrl) || targetUrl.toLowerCase().includes("/m3u8/");
      let probeRes = await fetchValidated(
        targetUrl,
        headers || {},
        initialLooksHls ? null : "bytes=0-4095",
        null,
        probeSignal
      );

      if (
        !initialLooksHls &&
        [400, 403, 405, 416, 500, 501, 502, 503].includes(probeRes.response.status)
      ) {
        await probeRes.response.body?.cancel().catch(() => {});
        probeRes = await fetchValidated(
          targetUrl,
          headers || {},
          null,
          null,
          probeSignal
        );
      }

      const resp = probeRes.response;
      const ct = String(resp.headers.get("content-type") || "").toLowerCase();
      const finalUrl = String(probeRes.finalUrl || targetUrl);

      // Direct PixelDrain page URL -> direct CDN file API (/u/{id} -> /api/file/{id}?download)
      const pdMatch = finalUrl.match(/^https?:\/\/pixeldrain\.(?:com|net|dev)\/u\/([A-Za-z0-9_-]{6,20})(?:[/?#]|$)/i);
      if (allowHtmlUnwrapDepth > 0 && pdMatch && ct.includes("text/html")) {
        await resp.body?.cancel().catch(() => {});
        const directPd = `https://pixeldrain.com/api/file/${pdMatch[1]}?download`;
        try {
          const sub = await probeDirectMediaUrl(directPd, headers, probeSignal, allowHtmlUnwrapDepth - 1);
          if (sub?.ok) return sub;
        } catch {}
        return { ok: false, status: resp.status, ct, finalUrl, reason: "pixeldrain_unwrap_failed" };
      }

      // Unwrap HubCloud / VCloud / GDFlix / HubDrive / Filepress / Buzzheavier HTML download landing pages into direct CDN links!
      if (
        allowHtmlUnwrapDepth > 0 &&
        (resp.status === 200 || resp.status === 206) &&
        ct.includes("text/html") &&
        /(?:hubcloud\.|vcloud\.|gamerxyt\.|carnewz\.|cryptoinsights\.|gdflix\.|hubdrive\.|filepress\.|buzzheavier\.|fastdl\.|gpdl\.)/i.test(finalUrl)
      ) {
        const htmlBuf = await readPrefixBytes(resp.body, 131072, probeSignal);
        const htmlText = htmlBuf.toString("utf8");
        const directLinks = extractDirectLinksFromHtml(htmlText, finalUrl);
        for (const nextLink of directLinks) {
          if (probeSignal.aborted) break;
          try {
            const sub = await probeDirectMediaUrl(nextLink, headers, probeSignal, allowHtmlUnwrapDepth - 1);
            if (sub?.ok) return sub;
          } catch {}
        }
        return { ok: false, status: resp.status, ct, finalUrl, reason: "hubcloud_no_direct_link" };
      }

      const allowZipSlice = isTv && season > 0 && episode > 0;
      if (
        (resp.status !== 200 && resp.status !== 206) ||
        ct.includes("text/html") ||
        ct.includes("application/json") ||
        (!allowZipSlice && ct.includes("application/zip")) ||
        ct.includes("application/x-rar") ||
        ct.includes("application/x-7z")
      ) {
        await resp.body?.cancel().catch(() => {});
        return { ok: false, status: resp.status, ct, finalUrl, reason: "bad_status_or_ct" };
      }

      const totalSize = parseTotalSizeBytes(resp);
      const looksM3u8 =
        ct.includes("mpegurl") ||
        ct.includes("m3u8") ||
        /\.m3u8(?:[?#]|$)/i.test(finalUrl);
      const prefixBuf = await readPrefixBytes(resp.body, looksM3u8 ? 65536 : 4096, probeSignal);
      const sig = inspectMediaSignature(prefixBuf, ct, finalUrl, totalSize);
      if (!sig.playable) {
        // Uncompressed (STORE / method 0) ZIP season-pack archives on R2/CDNs can be
        // natively sliced by HTTP byte-range to stream the exact requested episode!
        if (
          allowZipSlice &&
          sig.reason === "zip_archive_m0" &&
          typeof totalSize === "number" &&
          totalSize >= 20 * 1024 * 1024 &&
          (resp.status === 206 || /bytes/i.test(resp.headers.get("accept-ranges") || ""))
        ) {
          try {
            const sliced = await resolveUncompressedZipEpisode({
              url: finalUrl,
              headers,
              totalSize,
              season,
              episode,
              signal: probeSignal,
            });
            if (sliced?.sliceUrl) {
              return {
                ok: true,
                status: 206,
                ct: sliced.contentType,
                finalUrl: sliced.sliceUrl,
                sig: {
                  playable: true,
                  format: sliced.format,
                  contentType: sliced.contentType,
                },
                totalSize: sliced.totalSize,
                rangeSupported: true,
                isZipSlice: true,
              };
            }
          } catch {}
        }
        return {
          ok: false,
          status: resp.status,
          ct,
          finalUrl,
          reason: `sig:${sig.reason}`,
          len: prefixBuf.length,
          sz: totalSize,
        };
      }

      if (sig.format === "hls") {
        const playlistText = prefixBuf.toString("utf8").replace(/^\uFEFF/, "");
        const lines = playlistText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const isMaster = lines.some(l => l.startsWith("#EXT-X-STREAM-INF"));
        const hasSegments = lines.some(l => l.startsWith("#EXTINF"));
        if (!isMaster && !hasSegments) {
          return { ok: false, status: resp.status, ct, finalUrl, reason: "hls_empty" };
        }
        if (isMaster) {
          const childUrls = [];
          for (let i = 0; i < lines.length && childUrls.length < 4; i++) {
            if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
              for (let j = i + 1; j < lines.length; j++) {
                if (lines[j] && !lines[j].startsWith("#")) {
                  try {
                    childUrls.push(new URL(lines[j], finalUrl).toString());
                  } catch {}
                  break;
                }
              }
            }
          }
          if (!childUrls.length) {
            return { ok: false, status: resp.status, ct, finalUrl, reason: "hls_no_children" };
          }
          const anyChildOk = await Promise.any(
            childUrls.map(async (childUrl) => {
              const childRes = await fetchValidated(
                childUrl,
                headers || {},
                null,
                null,
                AbortSignal.any([probeSignal, AbortSignal.timeout(2500)])
              );
              const childResp = childRes.response;
              const childBuf = await readPrefixBytes(
                childResp.body,
                8192,
                AbortSignal.any([probeSignal, AbortSignal.timeout(2200)])
              );
              const childTxt = childBuf.toString("utf8").replace(/^\uFEFF/, "").trimStart();
              if (!childResp.ok || !childTxt.startsWith("#EXTM3U")) {
                throw new Error("invalid_hls_child");
              }
              return true;
            })
          ).catch(() => false);
          if (!anyChildOk) {
            return { ok: false, status: resp.status, ct, finalUrl, reason: "hls_child_failed" };
          }
        }
      } else {
        if (totalSize !== null && totalSize < 100 * 1024) {
          return { ok: false, status: resp.status, ct, finalUrl, reason: "tiny_file", sz: totalSize };
        }
      }

      return {
        ok: true,
        status: resp.status,
        ct,
        finalUrl,
        sig,
        totalSize,
        rangeSupported: resp.status === 206 || /bytes/i.test(resp.headers.get("accept-ranges") || ""),
      };
    };

    const probeOneSource = async (src) => {
      const started = Date.now();
      // 9.5s ceiling: adds 0ms to fast links (first-link-wins resolves immediately),
      // while rescuing slower cold resolvers like fyvio / HubCloud / PixelDrain that need 7-9s.
      const timeoutSig = AbortSignal.timeout(9500);
      const probeSignal = AbortSignal.any([bgAbort.signal, timeoutSig]);
      const countsAsHdCandidate = isPreferredFastHd(src);
      try {
        if (isStreamtapeUrl(src.url)) {
          const extracted = await extractStreamtapeDirect(src.url, { signal: probeSignal });
          if (!extracted?.url) {
            src._alive = false;
            src.verified = false;
            return;
          }
          src.url = extracted.url;
          src.provider = "Streamtape";
          src.contentType = extracted.contentType || "video/mp4";
          src._detectedFormat = "mp4";
          src._alive = true;
          src.verified = true;
          src._rangeSupported = extracted._rangeSupported !== false;
          src._latencyMs = Date.now() - started;
          src.status = extracted.status || 206;
          src.headers = extracted.headers || {};
          if ((!src.quality || src.quality === "Auto HD") && extracted.quality) {
            src.quality = extracted.quality;
          }
          if ((!Array.isArray(src.languages) || src.languages.length === 0) && extracted.languages?.length) {
            src.languages = extracted.languages;
          }
          onVerifiedSource(src);
          return;
        }

        const probed = await probeDirectMediaUrl(src.url, src.headers || {}, probeSignal, 2);
        if (!probed?.ok) {
          src._alive = false;
          src.verified = false;
          src.status = probed?.status || 0;
          return;
        }

        src._alive = true;
        src.verified = true;
        src._latencyMs = Date.now() - started;
        src.status = probed.status;
        src.contentType = probed.sig.contentType || probed.ct;
        src._detectedFormat = probed.sig.format;
        src._finalUrl = probed.finalUrl;
        if (probed.sig.format !== "hls") {
          src._rangeSupported = probed.rangeSupported;
          if (probed.totalSize !== null) {
            src._sizeBytes = probed.totalSize;
          }
        }
        if (
          probed.finalUrl &&
          (/^https?:\/\//i.test(probed.finalUrl) || probed.finalUrl.startsWith("/api/zip-slice/")) &&
          probed.finalUrl !== src.url
        ) {
          src.url = probed.finalUrl;
          if (probed.isZipSlice) {
            src.headers = {};
          }
        }
        onVerifiedSource(src);
      } catch {
        src._alive = false;
        src.verified = false;
      } finally {
        if (countsAsHdCandidate) {
          settledHdCandidates++;
          if (!firstWinResolved && verifiedList.length > 0 && settledHdCandidates >= totalHdCandidates) {
            triggerFirstWin();
          }
        }
      }
    };

    const collectAll = Boolean(options?.collectAll);
    const allProbesPromise = mapWithConcurrency(candidatesToProbe, 10, (cand) => probeOneSource(cand)).then(async () => {
      if (
        (verifiedList.length === 0 || (collectAll && verifiedList.length < 8)) &&
        wave2Candidates.length > 0 &&
        !bgAbort.signal.aborted
      ) {
        await mapWithConcurrency(wave2Candidates, 8, (cand) => probeOneSource(cand));
      }
      if (!firstWinResolved) {
        firstWinResolved = true;
        if (sdGraceTimer) {
          clearTimeout(sdGraceTimer);
          sdGraceTimer = null;
        }
        resolveFirstWin(sortVerified(verifiedList));
      }
      return sortVerified(verifiedList);
    });

    if (collectAll) {
      const capTimer = setTimeout(() => {
        bgAbort.abort();
      }, 9000);
      try {
        await Promise.race([
          allProbesPromise,
          new Promise((resolve) => setTimeout(resolve, 9200)),
        ]);
      } finally {
        clearTimeout(capTimer);
        bgAbort.abort();
      }
      const allSorted = sortVerified(verifiedList);
      if (allSorted.length === 0) {
        AIO_MANIFEST_CACHE.delete(endpointStr);
      }
      return { sources: allSorted, hadTransientErrors };
    }

    const initialWinner = await firstWinPromise;
    if (initialWinner.length === 0) {
      // Never leave a manifest that yielded 0 playable links cached for 60s!
      AIO_MANIFEST_CACHE.delete(endpointStr);
    }

    if (initialWinner.length > 0 && onMoreSources) {
      const bgCapTimer = setTimeout(() => {
        bgAbort.abort();
      }, 6500);
      void allProbesPromise
        .then((fullSorted) => {
          clearTimeout(bgCapTimer);
          if (fullSorted.length > initialWinner.length) {
            try {
              onMoreSources(fullSorted);
            } catch {}
          }
        })
        .catch(() => {
          clearTimeout(bgCapTimer);
        });
    } else if (initialWinner.length > 0) {
      bgAbort.abort();
    }

    return { sources: initialWinner, hadTransientErrors };
  };

  try {
    const overallStarted = Date.now();
    let anyTransientErrors = false;

    for (let i = 0; i < lookupIds.length; i++) {
      // Allow secondary tmdb: ID fallback whenever primary ID yielded 0 verified playable links
      if (i > 0 && Date.now() - overallStarted > 16000) break;
      const attempt = await resolveForLookup(lookupIds[i], {
        timeoutMs: i === 0 ? 15500 : 6500,
        allowColdRetry: options?.allowColdRetry !== false && i === 0,
        bypassCache: Boolean(options?.bypassCache),
      });
      if (attempt.hadTransientErrors) anyTransientErrors = true;
      if (attempt.sources.length > 0) {
        return attempt.sources;
      }
    }

    // If upstream AIOStreams addons hit transient 429/timeout bursts or a cold scrape warmed right as pass 1 timed out,
    // wait briefly and run ONE fresh uncached pass on primary ID so warmed/rate-limited addons succeed cleanly.
    if (
      anyTransientErrors &&
      options?.allowTransientRetry !== false &&
      Date.now() - overallStarted < 21500
    ) {
      await new Promise((r) => setTimeout(r, 550));
      const retryAttempt = await resolveForLookup(lookupIds[0], {
        timeoutMs: 8500,
        allowColdRetry: false,
        bypassCache: true,
      });
      if (retryAttempt.sources.length > 0) {
        return retryAttempt.sources;
      }
    }

    return [];
  } catch (error) {
    console.warn("[AIOSTREAMS] source discovery failed:", error?.message || String(error));
    return [];
  }
}

// Export helper for existing Play resolver integration
// ============================================================



// Dedicated AIOStreams adapter for live TV and sports catalogue items.
// It intentionally accepts only direct HTTP(S) stream URLs and verifies the
// upstream response before exposing a URL to the player.
export async function resolveAioStreamsLiveDirect(itemId, mediaType) {
  const startedAt = Date.now();
  const id = String(itemId || "").trim();
  const type = String(mediaType || "").toLowerCase();

  if (!id || id.length > 300 || /[\\\r\n]/.test(id)) {
    throw new Error("invalid_live_item_id");
  }
  if (!["tv", "sport"].includes(type)) {
    throw new Error("unsupported_live_media_type");
  }

  const manifestUrl = process.env.AIOSTREAMS_MANIFEST_URL;
  if (!manifestUrl) return null;

  try {
    const endpoint = new URL(manifestUrl);
    if (endpoint.protocol !== "https:") {
      throw new Error("aiostreams_manifest_must_use_https");
    }

    endpoint.pathname = endpoint.pathname
      .replace(/\/manifest\.json\/?$/i, "")
      .replace(/\/+$/, "");
    endpoint.pathname += `/stream/${type}/${encodeURIComponent(id)}.json`;
    endpoint.search = "";

    const manifestStartedAt = Date.now();
    const response = await fetch(endpoint, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000)
    });

    console.info("[AIOSTREAMS-LIVE] manifest response:", {
      durationMs: Date.now() - manifestStartedAt,
      status: response.status
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const payload = await response.json();
    if (!Array.isArray(payload?.streams)) return null;

    const candidates = payload.streams
      .slice(0, 30)
      .filter(stream =>
        stream?.behaviorHints?.notWebReady !== true &&
        typeof stream?.url === "string" &&
        /^https?:\/\//i.test(stream.url)
      );

    const probeCandidate = async (stream, signal) => {
      const raw = stream?.behaviorHints?.proxyHeaders?.request || {};
      const headers = {};
      const allowed = new Set([
        "referer", "origin", "user-agent", "authorization", "cookie"
      ]);

      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (
            allowed.has(key.toLowerCase()) &&
            typeof value === "string" &&
            !/[\r\n]/.test(value)
          ) {
            headers[key] = value;
          }
        }
      }

      const timeoutSignal = AbortSignal.timeout(7000);
      const probeSignal = AbortSignal.any([signal, timeoutSignal]);

      const probe = await fetchValidated(
        stream.url,
        headers,
        "bytes=0-1023",
        null,
        probeSignal
      );

      const upstream = probe.response;
      const finalUrl = probe.finalUrl || stream.url;
      const contentType = (
        upstream.headers.get("content-type") || ""
      ).toLowerCase();

      const isHls =
        /mpegurl/.test(contentType) ||
        /\.m3u8(?:[?#]|$)/i.test(finalUrl);
      const isDash =
        /dash\+xml/.test(contentType) ||
        /\.mpd(?:[?#]|$)/i.test(finalUrl);
      const isVideo =
        contentType.startsWith("video/") ||
        /application\/(?:octet-stream|x-matroska|mp4)/.test(contentType);

      const validStatus =
        upstream.status === 200 || upstream.status === 206;

      await upstream.body?.cancel().catch(() => {});

      if (!validStatus || !(isHls || isDash || isVideo)) {
        throw new Error("live_candidate_not_playable");
      }

      return {
        itemId: id,
        type,
        url: finalUrl,
        headers,
        provider: String(stream.name || "AIOStreams")
          .replace(/[\r\n]/g, " ")
          .slice(0, 100),
        quality:
          String(stream.name || stream.description || "")
            .match(/\b(?:2160|1440|1080|720|576|540|480|360|240)p\b/i)?.[0]
          || "Live",
        contentType: isHls
          ? "application/vnd.apple.mpegurl"
          : isDash
            ? "application/dash+xml"
            : contentType,
        verified: true,
        isLive: true
      };
    };

    console.info("[AIOSTREAMS-LIVE] bounded parallel probing:", {
      candidates: candidates.length,
      concurrency: 6
    });

    const selected = await firstVerifiedWithConcurrency(
      candidates,
      6,
      probeCandidate
    );

    console.info("[AIOSTREAMS-LIVE] selection complete:", {
      selected: Boolean(selected),
      provider: selected?.provider || null,
      quality: selected?.quality || null,
      durationMs: Date.now() - startedAt
    });

    return selected;
  } catch (error) {
    console.warn("[AIOSTREAMS-LIVE] resolve failed:", {
      error: error?.message || String(error),
      durationMs: Date.now() - startedAt
    });
    return null;
  }
}

