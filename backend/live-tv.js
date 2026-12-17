import fs from "node:fs";
import os from "node:os";
import path from "node:path";

async function loadAdminChannels(db) {
  try {
    const { rows } = await db.query(
      `SELECT name, category, logo_url AS logo, stream_url AS "streamUrl"
       FROM live_tv_channels WHERE is_active = TRUE ORDER BY sort_order, name`
    );
    return rows.map((r) => ({
      id: `admin-${r.name}`,
      name: r.name,
      logo: r.logo || null,
      category: r.category || "General",
      streamUrl: r.streamUrl,
    }));
  } catch {
    return [];
  }
}

const PLAYLIST_URLS = [
  "https://iptv-org.github.io/iptv/countries/in.m3u",
  "https://raw.githubusercontent.com/iptv-org/iptv/master/streams/in.m3u",
];
const CACHE_KEY = "jit:v2:live-tv:india:channels";
const LOCK_KEY = "jit:v2:live-tv:india:refresh-lock";
const CACHE_TTL_SECONDS = 20 * 60;
const LOCK_TTL_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 12000;
const DISK_CACHE_FILE = path.join(os.tmpdir(), "flixbox-live-tv-v2.json");

let memoryCache = null;
let memoryCacheAt = 0;
let refreshPromise = null;
let probePromise = null;
const channelHealthMap = new Map(); // url -> { ok: boolean, ts: number }
const PROBE_TTL_MS = 15 * 60 * 1000;

function loadDiskCache() {
  try {
    if (!fs.existsSync(DISK_CACHE_FILE)) return null;
    const raw = fs.readFileSync(DISK_CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      Array.isArray(parsed.channels) &&
      parsed.channels.length > 0 &&
      Date.now() - Number(parsed.ts || 0) < 24 * 60 * 60 * 1000
    ) {
      return parsed.channels;
    }
  } catch {
    // ignore disk cache error
  }
  return null;
}

function saveDiskCache(channels) {
  if (!Array.isArray(channels) || channels.length === 0) return;
  try {
    fs.writeFileSync(
      DISK_CACHE_FILE,
      JSON.stringify({ ts: Date.now(), channels }),
      "utf8"
    );
  } catch {
    // ignore
  }
}

function findExtinfSplitIndex(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "," && !inQuotes) {
      return i;
    }
  }
  return line.indexOf(",");
}

function applyVlcOptLine(opts, line) {
  const rest = line.slice("#EXTVLCOPT:".length).trim();
  const eq = rest.indexOf("=");
  if (eq <= 0) return;
  const key = rest.slice(0, eq).trim().toLowerCase();
  const val = rest.slice(eq + 1).trim();
  if (!val) return;
  if (key === "http-user-agent" || key === "user-agent") {
    opts["User-Agent"] = val;
  } else if (key === "http-referrer" || key === "http-referer" || key === "referer" || key === "referrer") {
    opts.Referer = val;
  } else if (key === "http-origin" || key === "origin") {
    opts.Origin = val;
  }
}

function parseKodiHeaderSuffix(rawLine) {
  const pipeIdx = rawLine.indexOf("|");
  if (pipeIdx <= 0) return { rawUrl: rawLine.trim(), pipeHeaders: {} };
  const rawUrl = rawLine.slice(0, pipeIdx).trim();
  const queryPart = rawLine.slice(pipeIdx + 1).trim();
  const pipeHeaders = {};
  for (const part of queryPart.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = decodeURIComponent(part.slice(0, eq).trim()).toLowerCase();
    const v = decodeURIComponent(part.slice(eq + 1).trim());
    if (!v) continue;
    if (k === "user-agent") pipeHeaders["User-Agent"] = v;
    else if (k === "referer" || k === "referrer") pipeHeaders.Referer = v;
    else if (k === "origin") pipeHeaders.Origin = v;
  }
  return { rawUrl, pipeHeaders };
}

function normalizeChannelBaseKey(ch) {
  const tvgBase = String(ch.tvgId || "")
    .split("@")[0]
    .trim()
    .toLowerCase();
  if (tvgBase) return tvgBase;
  return String(ch.name || "")
    .replace(/\(\s*\d{3,4}p\s*\)/gi, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\b(hd|sd|uhd|4k)\b/gi, "")
    .replace(/[^a-z0-9]+/gi, " ")
    .trim()
    .toLowerCase();
}

function cleanDisplayName(raw) {
  let name = String(raw || "").trim();
  // Strip any accidental attribute fragments
  const lastQuoteComma = name.lastIndexOf('",');
  if (lastQuoteComma >= 0) {
    name = name.slice(lastQuoteComma + 2).trim();
  }
  return name || "Live Channel";
}

function priorityScoreForChannel(ch) {
  let score = 0;
  const u = String(ch.streamUrl || "");
  const name = String(ch.name || "").toLowerCase();
  const cat = String(ch.category || "").toLowerCase();
  const health = channelHealthMap.get(u);
  if (health) {
    score += health.ok ? 2000 : -5000;
  }
  if (/amagi\.tv/i.test(u)) {
    // Most amagi.tv Samsung TV Plus channels return 403 geo-block outside allowed IPs unless verified OK
    if (!health?.ok) score -= 900;
  }
  if (u.startsWith("https://")) score += 80;
  if (/\.m3u8(?:[?#]|$)/i.test(u)) score += 60;
  if (/\b(hd|1080p)\b/i.test(name)) score += 40;
  if (
    /\b(aaj tak|abp|ndtv|republic|india tv|zee news|news18|dd news|dd national|dd india|dd sports|9xm|9x jalwa|b4u|mastiii|zoom|mtv|ptc|sadhna|sanskar|aastha)\b/i.test(
      name
    )
  ) {
    score += 300;
  }
  if (["news", "entertainment", "movies", "music", "sports", "kids"].includes(cat)) {
    score += 120;
  }
  return score;
}

export function parseM3U(text) {
  const lines = String(text || "").split(/\r?\n/);
  const channels = [];
  let metadata = null;
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXTINF:")) {
      const splitIdx = findExtinfSplitIndex(line);
      const attributes = splitIdx >= 0 ? line.slice(0, splitIdx) : line;
      const displayName = splitIdx >= 0 ? line.slice(splitIdx + 1).trim() : "";

      const attr = (name) => {
        const match = attributes.match(
          new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i")
        );
        return match ? match[1].trim() : "";
      };

      const headers = {};
      const uaAttr = attr("http-user-agent") || attr("user-agent");
      const refAttr = attr("http-referrer") || attr("http-referer") || attr("referrer") || attr("referer");
      const orgAttr = attr("http-origin") || attr("origin");
      if (uaAttr) headers["User-Agent"] = uaAttr;
      if (refAttr) headers.Referer = refAttr;
      if (orgAttr) headers.Origin = orgAttr;

      metadata = {
        tvgId: attr("tvg-id"),
        logo: attr("tvg-logo"),
        category: attr("group-title").split(";")[0].trim() || "General",
        name: cleanDisplayName(displayName || attr("tvg-name") || "Live Channel"),
        headers,
      };
      continue;
    }

    if (line.startsWith("#EXTVLCOPT:")) {
      if (metadata) {
        applyVlcOptLine(metadata.headers, line);
      }
      continue;
    }

    if (line.startsWith("#")) continue;
    if (!metadata) continue;

    const { rawUrl, pipeHeaders } = parseKodiHeaderSuffix(line);
    let streamUrl;
    try {
      const parsed = new URL(rawUrl);
      if (!["http:", "https:"].includes(parsed.protocol)) {
        metadata = null;
        continue;
      }
      streamUrl = parsed.toString();
    } catch {
      metadata = null;
      continue;
    }

    const mergedHeaders = { ...metadata.headers, ...pipeHeaders };
    const uniqueKey = `${metadata.tvgId || metadata.name}:${streamUrl}`;
    if (!seen.has(uniqueKey)) {
      seen.add(uniqueKey);
      channels.push({
        id: metadata.tvgId ? `${metadata.tvgId}:${channels.length}` : `${metadata.name}:${streamUrl}`,
        tvgId: metadata.tvgId || "",
        name: metadata.name,
        logo: metadata.logo || null,
        category: metadata.category,
        streamUrl,
        ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
      });
    }
    metadata = null;
  }

  // Group streams sharing the same base channel so every channel gets alternate working backups!
  const byBase = new Map();
  for (const ch of channels) {
    const base = normalizeChannelBaseKey(ch);
    if (!base) continue;
    let group = byBase.get(base);
    if (!group) {
      group = [];
      byBase.set(base, group);
    }
    group.push({
      url: ch.streamUrl,
      ...(ch.headers ? { headers: ch.headers } : {}),
    });
  }

  for (const ch of channels) {
    const base = normalizeChannelBaseKey(ch);
    const group = byBase.get(base) || [];
    const fallbacks = group.filter((g) => g.url !== ch.streamUrl).slice(0, 4);
    if (fallbacks.length > 0) {
      ch.fallbackUrls = fallbacks;
    }
  }

  return sortAndPrioritizeChannels(channels);
}

function sortAndPrioritizeChannels(channels) {
  return [...channels].sort((a, b) => {
    const diff = priorityScoreForChannel(b) - priorityScoreForChannel(a);
    if (diff !== 0) return diff;
    return String(a.name || "").localeCompare(String(b.name || ""));
  });
}

async function probeSingleStreamUrl(ch) {
  const url = ch.streamUrl;
  if (!url) return false;
  try {
    const headers = {
      "User-Agent":
        ch.headers?.["User-Agent"] ||
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "*/*",
      ...(ch.headers || {}),
    };
    const resp = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(4500),
    });
    const ok = resp.ok;
    try {
      await resp.body?.cancel();
    } catch {
      // ignore
    }
    channelHealthMap.set(url, { ok, ts: Date.now() });
    return ok;
  } catch {
    channelHealthMap.set(url, { ok: false, ts: Date.now() });
    return false;
  }
}

function scheduleBackgroundChannelProbe(channels) {
  if (probePromise || !Array.isArray(channels) || channels.length === 0) return;
  const now = Date.now();
  const candidates = channels
    .slice(0, 90)
    .filter((ch) => {
      const h = channelHealthMap.get(ch.streamUrl);
      return !h || now - h.ts > PROBE_TTL_MS;
    });
  if (candidates.length === 0) return;

  probePromise = (async () => {
    try {
      const CONCURRENCY = 6;
      for (let i = 0; i < candidates.length; i += CONCURRENCY) {
        await Promise.allSettled(
          candidates.slice(i, i + CONCURRENCY).map((ch) => probeSingleStreamUrl(ch))
        );
      }
      if (memoryCache?.length) {
        memoryCache = sortAndPrioritizeChannels(memoryCache);
        for (const ch of memoryCache) {
          if (Array.isArray(ch.fallbackUrls) && ch.fallbackUrls.length > 1) {
            ch.fallbackUrls.sort((a, b) => {
              const ha = channelHealthMap.get(a.url)?.ok ? 1 : 0;
              const hb = channelHealthMap.get(b.url)?.ok ? 1 : 0;
              return hb - ha;
            });
          }
        }
        saveDiskCache(memoryCache);
      }
    } finally {
      probePromise = null;
    }
  })();
}

async function readRedisCache(redis) {
  try {
    const raw = await redis.get(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch (error) {
    console.error("[Live TV] Redis cache read failed:", error?.message || error);
  }
  return null;
}

async function saveRedisCache(redis, channels) {
  try {
    await redis.set(CACHE_KEY, JSON.stringify(channels), {
      EX: CACHE_TTL_SECONDS
    });
  } catch (error) {
    console.error("[Live TV] Redis cache write failed:", error?.message || error);
  }
}

async function fetchPlaylistText() {
  let lastError = null;
  for (const url of PLAYLIST_URLS) {
    try {
      const response = await fetch(url, {
        headers: {
          Accept: "text/plain,*/*",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        lastError = new Error(`playlist_http_${response.status}`);
        continue;
      }
      const text = await response.text();
      if (!text.trimStart().startsWith("#EXTM3U")) {
        lastError = new Error("invalid_m3u_playlist");
        continue;
      }
      return text;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error("playlist_fetch_failed");
}

async function refreshChannels(redis) {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    let lockToken = null;

    try {
      lockToken = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
      const acquired = await redis.set(LOCK_KEY, lockToken, {
        NX: true,
        EX: LOCK_TTL_SECONDS
      }).catch(() => "OK");

      if (acquired !== "OK") {
        const cached = await readRedisCache(redis);
        if (cached) return cached;
        if (memoryCache?.length) return memoryCache;
      }

      const text = await fetchPlaylistText();
      const channels = parseM3U(text);
      if (!channels.length) throw new Error("playlist_has_no_channels");

      memoryCache = channels;
      memoryCacheAt = Date.now();
      saveDiskCache(channels);
      await saveRedisCache(redis, channels);
      scheduleBackgroundChannelProbe(channels);

      console.log(`[Live TV] India playlist refreshed: ${channels.length} channels`);
      return channels;
    } finally {
      if (lockToken) {
        try {
          await redis.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            { keys: [LOCK_KEY], arguments: [lockToken] }
          );
        } catch {
          // ignore lock cleanup failure
        }
      }
    }
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function getIndiaLiveTvChannels(redis, { forceRefresh = false } = {}) {
  try {
    const { db } = await import("./db.js");
    const adminChannels = await loadAdminChannels(db);
    if (adminChannels.length > 0) {
      return { channels: adminChannels, source: "admin_db", stale: false };
    }
  } catch {
    // skip optional postgres admin table
  }

  if (!forceRefresh) {
    if (memoryCache?.length && Date.now() - memoryCacheAt < CACHE_TTL_SECONDS * 1000) {
      scheduleBackgroundChannelProbe(memoryCache);
      return { channels: sortAndPrioritizeChannels(memoryCache), stale: false };
    }

    const cached = await readRedisCache(redis);
    if (cached) {
      memoryCache = sortAndPrioritizeChannels(cached);
      memoryCacheAt = Date.now();
      scheduleBackgroundChannelProbe(memoryCache);
      return { channels: memoryCache, stale: false };
    }

    const disk = loadDiskCache();
    if (disk) {
      memoryCache = sortAndPrioritizeChannels(disk);
      memoryCacheAt = Date.now();
      scheduleBackgroundChannelProbe(memoryCache);
      return { channels: memoryCache, stale: true };
    }
  }

  try {
    const channels = await refreshChannels(redis);
    return { channels, stale: false };
  } catch (error) {
    console.error("[Live TV] Playlist refresh failed:", error?.message || error);

    const fallback = await readRedisCache(redis);
    if (fallback) return { channels: sortAndPrioritizeChannels(fallback), stale: true };

    if (memoryCache?.length) return { channels: sortAndPrioritizeChannels(memoryCache), stale: true };

    const disk = loadDiskCache();
    if (disk) return { channels: sortAndPrioritizeChannels(disk), stale: true };

    throw error;
  }
}
