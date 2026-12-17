// PeerTube Federated Direct HLS/MP4 resolver via SepiaSearch.
// Searches 1,000+ federated PeerTube instances and returns 100% direct-from-source
// HLS (.m3u8) / MP4 streams with strict SSRF protection (blocks private/loopback IPs)
// and strict title/duration validation.

import dns from "dns/promises";
import net from "net";

const SEPIA_API = "https://sepiasearch.org/api/v1/search/videos";
const PT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const PT_CACHE = new Map();
const PT_CACHE_TTL_MS = 12 * 60 * 1000;
const PT_MISS_TTL_MS = 3 * 60 * 1000;

const ptHealth = {
  lastSuccessAt: 0,
  lastError: null,
};

const STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "by", "is",
]);

const REJECT_RE =
  /\b(trailer|teaser|promo|review|revew|reaction|explain|explained|explanation|analisis|analysis|recap|summary|breakdown|roast|spoof|parody|clips?|scenes?|podcast|interview|making\s*of|gameplay|walkthrough|commentary|live\s*stream|replay|lecture|sermon|webinar|conference|debate|news|highlights|match|documentary|facts?|movie\s*info|movie\s*information|movie\s*details|box\s*office|verdict|gossip|audio\s*story|audiobook|part\s*[1-9]\b)\b/i;

const PT_NOISE_WORDS = new Set([
  "full", "movie", "film", "hd", "1080p", "720p", "480p", "hindi", "english", "dubbed", "subtitles", "subs",
]);

function normalizeText(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(raw) {
  return normalizeText(raw).split(/\s+/).filter(Boolean);
}

function isPrivateIpAddress(ip) {
  const clean = String(ip || "").replace(/^::ffff:/i, "");
  const ver = net.isIP(clean);
  if (ver === 4) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ver === 6) {
    const low = clean.toLowerCase();
    return low === "::1" || low.startsWith("fc") || low.startsWith("fd") || low.startsWith("fe80");
  }
  return true;
}

async function assertSafePublicHttpsHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    !/^[a-z0-9.-]+$/.test(host) ||
    !host.includes(".")
  ) {
    return false;
  }
  if (net.isIP(host)) return !isPrivateIpAddress(host);
  try {
    const records = await dns.lookup(host, { all: true });
    if (!records.length) return false;
    return records.every((r) => !isPrivateIpAddress(r.address));
  } catch {
    return false;
  }
}

function scoreVideo(v, { title, year, mediaType, runtimeSec }) {
  const name = String(v?.name || "");
  const dur = Number(v?.duration || 0);
  if (!name || REJECT_RE.test(name)) return -1;
  const minDur = mediaType === "tv" ? 1080 : 3000;
  const maxDur = mediaType === "tv" ? 5400 : 16200;
  if (dur < minDur || dur > maxDur) return -1;
  if (runtimeSec > 1800 && mediaType === "movie") {
    const ratio = dur / runtimeSec;
    if (ratio < 0.65 || ratio > 1.38) return -1;
  }

  const reqTokens = tokenize(title).filter((t) => !STOP_WORDS.has(t));
  const vidTokens = tokenize(name);
  const vidSet = new Set(vidTokens);
  const reqSet = new Set(reqTokens);
  if (!reqTokens.length) return -1;

  let matched = 0;
  for (const t of reqTokens) {
    if (vidSet.has(t)) matched += 1;
  }
  const coverage = matched / reqTokens.length;
  if (reqTokens.length <= 2 ? coverage < 1 : coverage < 0.85) return -1;

  const extraTokens = vidTokens.filter(
    (t) =>
      !STOP_WORDS.has(t) &&
      !PT_NOISE_WORDS.has(t) &&
      !reqSet.has(t) &&
      !/^(?:19\d{2}|20\d{2})$/.test(t)
  );
  const maxExtra = reqTokens.length === 1 ? 0 : reqTokens.length === 2 ? 1 : 2;
  if (extraTokens.length > maxExtra) return -1;

  for (const t of reqTokens) {
    if (/^\d+$/.test(t) && !vidSet.has(t)) return -1;
  }

  const yrs = [...name.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((m) => Number(m[1]));
  if (year) {
    if (yrs.length > 0 && !yrs.some((y) => Math.abs(y - year) <= 1)) return -1;
    if (reqTokens.length === 1 && !yrs.some((y) => Math.abs(y - year) <= 1)) return -1;
  }

  return Math.round(coverage * 100) - extraTokens.length * 10;
}

export async function resolvePeerTubeSources({
  title = "",
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  mediaType = "movie",
} = {}) {
  if (mediaType !== "movie") return [];
  const cleanTitle = String(title || originalTitle || "").trim();
  if (!cleanTitle || cleanTitle.length < 3) return [];

  const cacheKey = `${cleanTitle.toLowerCase()}:${year || ""}`;
  const cached = PT_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources;
  }

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 7000);

  try {
    const qs = new URLSearchParams({
      search: cleanTitle,
      durationMin: "2400",
      count: "8",
      nsfw: "false",
    });
    const res = await fetch(`${SEPIA_API}?${qs.toString()}`, {
      headers: { "User-Agent": PT_UA, Accept: "application/json" },
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
    });
    if (!res.ok) return [];
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];

    const scored = list
      .map((v) => ({ v, score: scoreVideo(v, { title: cleanTitle, year, mediaType, runtimeSec }) }))
      .filter((x) => x.score >= 85)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);

    const verified = [];
    for (const { v } of scored) {
      if (abort.signal.aborted) break;
      const host = String(v?.account?.host || "").trim().toLowerCase();
      const uuid = String(v?.uuid || "").trim();
      if (!host || !/^[0-9a-f-]{8,40}$/i.test(uuid)) continue;
      if (!(await assertSafePublicHttpsHost(host))) continue;

      const detRes = await fetch(`https://${host}/api/v1/videos/${encodeURIComponent(uuid)}`, {
        headers: { "User-Agent": PT_UA, Accept: "application/json" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3500)]),
      }).catch(() => null);
      if (!detRes || !detRes.ok) continue;
      const det = await detRes.json().catch(() => null);
      if (!det) continue;

      const hlsUrl = det?.streamingPlaylists?.[0]?.playlistUrl || "";
      const mp4Files = [
        ...(Array.isArray(det?.files) ? det.files : []),
        ...(Array.isArray(det?.streamingPlaylists?.[0]?.files) ? det.streamingPlaylists[0].files : []),
      ]
        .filter((f) => typeof f?.fileUrl === "string" && f.fileUrl.startsWith("https://"))
        .sort((a, b) => Number(b?.resolution?.id || 0) - Number(a?.resolution?.id || 0));

      const candidateUrl =
        hlsUrl && hlsUrl.startsWith("https://")
          ? hlsUrl
          : mp4Files[0]?.fileUrl || "";
      if (!candidateUrl) continue;

      let parsedUrl;
      try {
        parsedUrl = new URL(candidateUrl);
      } catch {
        continue;
      }
      if (parsedUrl.protocol !== "https:" || !(await assertSafePublicHttpsHost(parsedUrl.hostname))) {
        continue;
      }

      const isHls = /\.m3u8(?:[?#]|$)/i.test(candidateUrl);
      const probe = await fetch(candidateUrl, {
        headers: isHls ? { "User-Agent": PT_UA } : { "User-Agent": PT_UA, Range: "bytes=0-1023" },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(3000)]),
      }).catch(() => null);
      if (!probe || (probe.status !== 200 && probe.status !== 206)) {
        await probe?.body?.cancel().catch(() => {});
        continue;
      }
      if (isHls) {
        const txt = await probe.text().catch(() => "");
        if (!txt.trimStart().startsWith("#EXTM3U")) continue;
      } else {
        await probe.body?.cancel().catch(() => {});
      }

      const bestRes = Number(mp4Files[0]?.resolution?.id || 720);
      const quality = bestRes >= 1080 ? "1080p" : bestRes >= 720 ? "720p" : bestRes >= 480 ? "480p" : "HD";
      const lowName = String(v.name || "").toLowerCase();
      const languages = /\bhindi\b/.test(lowName) ? ["Hindi"] : ["English"];

      verified.push({
        id: `peertube-${uuid.slice(0, 12)}`,
        provider: "PeerTube",
        quality,
        languages,
        title: String(v.name || cleanTitle).slice(0, 140),
        description: `Direct ${isHls ? "HLS" : "MP4"} · PeerTube CDN`,
        url: candidateUrl,
        headers: {},
        contentType: isHls ? "application/vnd.apple.mpegurl" : "video/mp4",
        _detectedFormat: isHls ? "hls" : "mp4",
        _rangeSupported: true,
        _directPlay: true,
        _alive: true,
        verified: true,
        status: 200,
      });
      if (verified.length >= 2) break;
    }

    if (PT_CACHE.size > 400) {
      const firstKey = PT_CACHE.keys().next().value;
      if (firstKey) PT_CACHE.delete(firstKey);
    }
    PT_CACHE.set(cacheKey, {
      expiresAt: Date.now() + (verified.length ? PT_CACHE_TTL_MS : PT_MISS_TTL_MS),
      sources: verified,
    });
    if (verified.length > 0) {
      ptHealth.lastSuccessAt = Date.now();
      ptHealth.lastError = null;
    }
    return verified;
  } catch (err) {
    ptHealth.lastError = String(err?.message || err);
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export async function checkPeerTubeHealth() {
  const t0 = Date.now();
  try {
    const r = await fetch(`${SEPIA_API}?search=movie&count=1`, {
      headers: { "User-Agent": PT_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    const ok = r.ok;
    return {
      provider: "peertube",
      ok,
      status: ok ? "healthy" : "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastSuccessAt: ptHealth.lastSuccessAt || null,
      lastError: ok ? null : ptHealth.lastError || `http_${r.status}`,
    };
  } catch (err) {
    return {
      provider: "peertube",
      ok: false,
      status: "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastError: String(err?.message || err),
    };
  }
}
