// YouTube genuine full-movie / full-episode direct stream & embed resolver.
// Zero-env-var, zero-PO-token architecture:
// 1) Searches YouTube InnerTube in parallel (Hindi + original query) with Long (>20 min) filter.
// 2) Strictly rejects trailers, reviews, explained videos, reactions, songs, clips,
//    summaries, fan-made edits, split parts, wrong sequels, and year mismatches.
// 3) Extracts ad-free direct HLS/MP4 streams via InnerTube + youtubei.js + public relays,
//    and returns a verified direct YouTube embed fallback when raw CDN URLs are bot-blocked.

import { Innertube, Log } from "youtubei.js";

Log.setLevel(Log.Level.NONE);

const YT_SEARCH_API = "https://www.youtube.com/youtubei/v1/search?prettyPrint=false";
const YT_PLAYER_API = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false";
const YT_UA_WEB =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const YT_CACHE = new Map(); // cacheKey -> { expiresAt, sources }
const YT_CACHE_TTL_MS = 8 * 60 * 1000;
const YT_MISS_TTL_MS = 2 * 60 * 1000;

let cachedPublicRelays = { expiresAt: 0, piped: [], invidious: [], cobalt: [] };
let cachedInnertube = { expiresAt: 0, client: null, promise: null };
let directBotBlockUntil = 0;
let publicRelaysFailUntil = 0;

const ytHealthState = {
  lastSuccessAt: 0,
  lastError: null,
};
let cachedYtHealth = { expiresAt: 0, data: null };

// Reads genuinely optional runtime overrides without declaring required secrets.
function getOptionalRuntimeEnv(key) {
  const raw = process.env && typeof process.env === "object" ? process.env[key] : "";
  return String(raw || "").trim();
}

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "in",
  "on",
  "at",
  "to",
  "for",
  "and",
  "or",
  "by",
  "is",
]);

const SEQUEL_WORDS = new Set([
  "2",
  "3",
  "4",
  "5",
  "ii",
  "iii",
  "iv",
  "phir",
  "returns",
  "reloaded",
  "revolutions",
  "revenge",
  "resurrection",
  "forever",
  "legacy",
  "redemption",
  "dobara",
]);

// Hard-reject anything that is NOT a genuine full movie / full episode upload
const REJECT_VIDEO_RE =
  /\b(trailer|teaser|explain|explained|explanation|explaination|review|revew|reaction|reacts|summary|recap|breakdown|analisis|analysis|roast|spoof|parody|jukebox|full\s*album|all\s*songs|audio\s*songs|soundtrack|bgm|ost|making\s*of|behind\s*the\s*scenes|interview|podcast|promo|clip|clips|scene|scenes|status|shorts|gameplay|walkthrough|fan\s*made|concept|tribute|lofi|slowed|reverb|karaoke|commentary|watch\s*along|ending\s*explained|story\s*explained|full\s*story|audio\s*story|movie\s*info|movie\s*information|movie\s*details|hidden\s*details|easter\s*eggs?|dubbing\s*artist|fact|facts|mistakes|box\s*office|verdict|collection|gossip|rumou?r|biography|documentary|shooting\s*location|live\s*stream|premiere|debate|news|deleted\s*scenes|bloopers|audition|press\s*conference|launch\s*event|success\s*party|music\s*launch|trailer\s*launch|dialogue\s*promo|mashup|mixtape|nonstop|medley|top\s*10|best\s*of|comedy\s*scenes|action\s*scenes|fight\s*scene|romantic\s*scenes|full\s*audio|audiobook|release\s*date|update|part\s*[1-9])\b/i;

const REJECT_CHANNEL_RE =
  /\b(fact|facts|review|revew|explain|story|news|filmy|gossip|update|reaction|roast|podcast|status|shorts|analisis|analysis|shikari|beast|zor|trivia)\b/i;

const FULL_MOVIE_HINT_RE =
  /\b(full\s*(?:hindi|english|tamil|telugu|dubbed|hd|comedy|action|drama|thriller|horror|romantic|bollywood|hollywood|south)?\s*movie|full\s*film|hindi\s*dubbed\s*movie|superhit\s*(?:hindi|south|bollywood)?\s*movie|blockbuster\s*(?:hindi|south|bollywood)?\s*movie|complete\s*movie)\b/i;

const TRUSTED_MOVIE_CHANNEL_RE =
  /\b(goldmines|shemaroo|ultra|rajshri|nh\s*studioz|pen\s*movies|pen\s*multiplex|eros\s*now|zee\s*studios|zee\s*cinema|zee\s*music|t-series|sony\s*pictures|sony\s*max|sony\s*liv|paramount|lionsgate|universal|warner\s*bros|columbia\s*pictures|b4u|rkd|wamindia|ad-wise|popcornflix|maverick\s*movies|youtube\s*movies|filmrise|cinekorn|venus|tips|yrf|yash\s*raj|dharma|red\s*chillies|reliance|viacom|jiostudios|saregama|sun\s*nxt|aditya\s*movies|sri\s*balaji|volga|mango|bhavani|geetha\s*arts|mythri|eagle\s*home|wide\s*angle|drj\s*records|speed\s*records|white\s*hill|lokdhun|moserbaer|kableone|maddock|excel\s*movies|balaji\s*motion|svf|eskay|aashirvad|playeven|wave\s*movies)\b/i;

function normalizeText(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(raw) {
  return normalizeText(raw)
    .split(/\s+/)
    .filter(Boolean);
}

function parseDurationSeconds(lengthText) {
  const parts = String(lengthText || "")
    .trim()
    .split(":")
    .map((p) => Number(p));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return 0;
}

function extractYearsFromText(text) {
  const years = [];
  const re = /\b(19\d{2}|20\d{2})\b/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    years.push(Number(m[1]));
  }
  return years;
}

function detectLanguagesFromYtTitle(text) {
  const low = String(text || "").toLowerCase();
  const langs = [];
  if (/\bhindi\b/.test(low)) langs.push("Hindi");
  if (/\benglish\b/.test(low)) langs.push("English");
  if (/\btamil\b/.test(low)) langs.push("Tamil");
  if (/\btelugu\b/.test(low)) langs.push("Telugu");
  if (/\bmalayalam\b/.test(low)) langs.push("Malayalam");
  if (/\bkannada\b/.test(low)) langs.push("Kannada");
  if (/\bpunjabi\b/.test(low)) langs.push("Punjabi");
  if (/\bmarathi\b/.test(low)) langs.push("Marathi");
  if (/\bbengali\b/.test(low)) langs.push("Bengali");
  return langs;
}

function matchesEpisodeCode(videoTitle, season, episode) {
  const low = String(videoTitle || "").toLowerCase();
  const sPad = String(season).padStart(2, "0");
  const ePad = String(episode).padStart(2, "0");
  const patterns = [
    new RegExp(`\\bs0?${season}\\s*e0?${episode}\\b`, "i"),
    new RegExp(`\\bs${sPad}e${ePad}\\b`, "i"),
    new RegExp(`\\bseason\\s*0?${season}\\b[\\s\\S]{0,20}\\b(?:episode|ep)\\.?\\s*0?${episode}\\b`, "i"),
  ];
  if (patterns.some((re) => re.test(low))) return true;
  if (season === 1) {
    return new RegExp(`\\b(?:episode|ep)\\.?\\s*0?${episode}\\b`, "i").test(low);
  }
  return false;
}

function scoreVerifiedYouTubeCandidate(cand, { title, year, runtimeSec = 0, isTv, season, episode }) {
  const vidTitle = String(cand.title || "").trim();
  const channel = String(cand.channel || "").trim();
  const durSec = cand.durationSec || 0;
  if (!vidTitle || !cand.videoId) return -1;

  // 1. Strict duration gate + canonical runtime verification
  if (isTv) {
    if (durSec < 18 * 60 || durSec > 100 * 60) return -1;
    if (!matchesEpisodeCode(vidTitle, season, episode)) return -1;
  } else {
    if (durSec < 55 * 60 || durSec > 260 * 60) return -1;
    if (runtimeSec > 1800) {
      const ratio = durSec / runtimeSec;
      if (ratio < 0.65 || ratio > 1.38) return -1;
    }
  }

  // 2. Reject trailers, reviews, explained, movie info, facts, songs, clips, fan edits, split parts
  if (REJECT_VIDEO_RE.test(vidTitle)) return -1;
  if (channel && REJECT_CHANNEL_RE.test(channel) && !TRUSTED_MOVIE_CHANNEL_RE.test(channel)) {
    return -1;
  }

  // 3. Strict studio/official channel requirement for full movies (blocks random info/fake channels!)
  const isTrustedChannel = TRUSTED_MOVIE_CHANNEL_RE.test(channel);
  if (!isTv && !isTrustedChannel) {
    return -1;
  }

  // 4. Strict title token verification
  const targetTokens = tokenize(title);
  const coreTarget = targetTokens.filter(
    (t) => !STOP_WORDS.has(t) && (t.length >= 2 || /^\d+$/.test(t))
  );
  const checkTarget = coreTarget.length > 0 ? coreTarget : targetTokens;
  if (!checkTarget.length) return -1;

  // Check primary segment before separators (|, -, —, :) as well as full video title
  const primarySegment = vidTitle.split(/[|–—]| - /)[0] || vidTitle;
  const fullTokens = tokenize(vidTitle);
  const primaryTokens = tokenize(primarySegment);
  const fullSet = new Set(fullTokens);
  const targetSet = new Set(targetTokens);

  const allInFull = checkTarget.every((t) => fullSet.has(t));
  if (!allInFull) return -1;

  // Sequel safety on primary title segment (e.g. reject "Phir Hera Pheri" when target is "Hera Pheri")
  for (const t of targetTokens) {
    if (/^\d+$/.test(t) && !fullSet.has(t)) return -1;
  }
  for (const t of primaryTokens) {
    if (SEQUEL_WORDS.has(t) && !targetSet.has(t)) return -1;
  }

  // Exact normalized phrase check (prevents random word scattering)
  const normTarget = normalizeText(title);
  const normPrimary = normalizeText(primarySegment);
  const normFull = normalizeText(vidTitle);
  const phraseMatch = normPrimary.includes(normTarget) || normFull.includes(normTarget);
  if (!phraseMatch && checkTarget.length >= 2) return -1;

  // For single-word titles ("From", "You", "Dark", "Her"), require the primary title segment
  // (before year/SxxExx/Full Movie markers) to match tightly without unrelated title words
  if (checkTarget.length === 1) {
    const primaryHead = normalizeText(
      primarySegment.split(/\b(?:19\d{2}|20\d{2}|s\d{1,2}\s*e\d{1,3}|season\s*\d+|episode\s*\d+|ep\s*\d+|full\s*movie|hindi|english|dubbed|hd|1080p|720p|4k)\b/i)[0] || primarySegment
    );
    if (primaryHead !== normTarget) return -1;
  }

  // 5. Year mismatch rejection
  if (year) {
    const mentionedYears = extractYearsFromText(vidTitle);
    if (mentionedYears.length > 0) {
      const hasCloseYear = mentionedYears.some((y) => Math.abs(y - Number(year)) <= 1);
      if (!hasCloseYear) return -1;
    }
  }

  const hasFullMovieHint = FULL_MOVIE_HINT_RE.test(vidTitle);
  if (!isTv && !isTrustedChannel && !hasFullMovieHint) {
    return -1;
  }

  let score = 500;
  if (normPrimary.startsWith(normTarget)) score += 200;
  else if (normPrimary.includes(normTarget)) score += 140;
  if (hasFullMovieHint) score += 160;
  if (isTrustedChannel) score += 450;
  if (!isTv && durSec >= 80 * 60 && durSec <= 210 * 60) score += 120;
  if (/\bhindi\b/i.test(vidTitle)) score += 240;
  if (/\b(1080p|4k|uhd|full\s*hd|hd)\b/i.test(vidTitle)) score += 80;
  if (year && extractYearsFromText(vidTitle).some((y) => Math.abs(y - Number(year)) <= 1)) {
    score += 120;
  }
  return score;
}

async function searchYouTubeLongVideos(query) {
  try {
    const res = await fetch(YT_SEARCH_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": YT_UA_WEB,
        "Accept-Language": "en-US,en;q=0.9",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20250215.01.00",
            hl: "en",
            gl: "IN",
          },
        },
        query,
        params: "EgIYAg%3D%3D", // YouTube filter: Long (> 20 minutes)
      }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const json = await res.json();
    const sections =
      json?.contents?.twoColumnSearchResultsRenderer?.primaryContents
        ?.sectionListRenderer?.contents || [];
    const results = [];
    for (const sec of sections) {
      const contents = sec?.itemSectionRenderer?.contents || [];
      for (const item of contents) {
        const v = item?.videoRenderer;
        if (!v?.videoId) continue;
        // Skip livestreams / premieres (no lengthText)
        const lengthText = v.lengthText?.simpleText || "";
        const durationSec = parseDurationSeconds(lengthText);
        if (!durationSec) continue;
        results.push({
          videoId: String(v.videoId),
          title: Array.isArray(v.title?.runs)
            ? v.title.runs.map((r) => r.text || "").join("")
            : String(v.title?.simpleText || ""),
          lengthText,
          durationSec,
          channel: String(
            v.ownerText?.runs?.[0]?.text || v.longBylineText?.runs?.[0]?.text || ""
          ),
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

async function verifyStreamUrlLive(url, headers = {}) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const t0 = Date.now();
  const isHls = /\.m3u8(?:[?#]|$)|\/manifest\/hls_/i.test(url);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": headers["User-Agent"] || YT_UA_WEB,
        ...(isHls ? {} : { Range: "bytes=0-1023" }),
        ...headers,
      },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok && res.status !== 206) {
      try {
        await res.body?.cancel();
      } catch {}
      return null;
    }
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/html")) {
      try {
        await res.body?.cancel();
      } catch {}
      return null;
    }
    if (isHls || ct.includes("mpegurl") || ct.includes("m3u8")) {
      const txt = await res.text();
      if (!txt.includes("#EXTM3U")) return null;
      return { isHls: true, contentType: "application/vnd.apple.mpegurl", latencyMs: Date.now() - t0 };
    }
    try {
      await res.body?.cancel();
    } catch {}
    return {
      isHls: false,
      contentType: ct.startsWith("video/") ? ct.split(";")[0] : "video/mp4",
      latencyMs: Date.now() - t0,
    };
  } catch {
    return null;
  }
}

function qualityFromHeight(h) {
  const n = Number(h) || 0;
  if (n >= 2160) return "4K";
  if (n >= 1080) return "1080p";
  if (n >= 720) return "720p";
  if (n >= 480) return "480p";
  return "360p";
}

async function getInnertubeClient() {
  const now = Date.now();
  if (cachedInnertube.client && cachedInnertube.expiresAt > now) {
    return cachedInnertube.client;
  }
  if (cachedInnertube.promise) return cachedInnertube.promise;

  cachedInnertube.promise = (async () => {
    try {
      const cookies = getOptionalRuntimeEnv("YOUTUBE_COOKIES");
      const client = await Innertube.create({
        retrieve_player: true,
        ...(cookies ? { cookie: cookies } : {}),
      });
      cachedInnertube = { expiresAt: Date.now() + 2 * 60 * 60 * 1000, client, promise: null };
      return client;
    } catch {
      cachedInnertube = { expiresAt: Date.now() + 60_000, client: null, promise: null };
      return null;
    }
  })();

  return cachedInnertube.promise;
}

async function extractViaInnerTube(videoId) {
  const cookies = getOptionalRuntimeEnv("YOUTUBE_COOKIES");
  if (Date.now() < directBotBlockUntil && !cookies) {
    return null;
  }

  const clients = [
    {
      ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      clientId: "5",
      clientVer: "20.10.4",
      client: {
        clientName: "IOS",
        clientVersion: "20.10.4",
        deviceMake: "Apple",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
        hl: "en",
        gl: "IN",
      },
    },
    {
      ua: "com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
      clientId: "28",
      clientVer: "1.61.48",
      client: {
        clientName: "ANDROID_VR",
        clientVersion: "1.61.48",
        deviceMake: "Oculus",
        deviceModel: "Quest 3",
        osName: "Android",
        osVersion: "12L",
        androidSdkVersion: 32,
        hl: "en",
        gl: "IN",
      },
    },
    {
      ua: YT_UA_WEB,
      clientId: "2",
      clientVer: "2.20250215.01.00",
      client: {
        clientName: "MWEB",
        clientVersion: "2.20250215.01.00",
        hl: "en",
        gl: "IN",
      },
    },
  ];

  let botBlockedCount = 0;

  const attempt = async (cfg) => {
    const body = {
      context: { client: cfg.client },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    };
    const res = await fetch(YT_PLAYER_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": cfg.ua,
        "X-YouTube-Client-Name": cfg.clientId,
        "X-YouTube-Client-Version": cfg.clientVer,
        ...(cookies ? { Cookie: cookies } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2600),
    });
    if (!res.ok) throw new Error("yt_it_http");
    const json = await res.json();
    if (json?.playabilityStatus?.status !== "OK") {
      if (json?.playabilityStatus?.status === "LOGIN_REQUIRED") {
        botBlockedCount++;
      }
      throw new Error(json?.playabilityStatus?.status || "yt_unplayable");
    }
    const sd = json?.streamingData || {};

    if (typeof sd.hlsManifestUrl === "string" && /^https?:\/\//i.test(sd.hlsManifestUrl)) {
      const live = await verifyStreamUrlLive(sd.hlsManifestUrl, { "User-Agent": cfg.ua });
      if (live) {
        return {
          url: sd.hlsManifestUrl,
          quality: "1080p",
          isHls: true,
          contentType: live.contentType,
          latencyMs: live.latencyMs,
          headers: { "User-Agent": cfg.ua },
        };
      }
    }

    const muxed = (Array.isArray(sd.formats) ? sd.formats : [])
      .filter((f) => typeof f?.url === "string" && /^https?:\/\//i.test(f.url))
      .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));

    for (const fmt of muxed) {
      const live = await verifyStreamUrlLive(fmt.url, { "User-Agent": cfg.ua });
      if (live) {
        return {
          url: fmt.url,
          quality: qualityFromHeight(fmt.height),
          isHls: false,
          contentType: live.contentType,
          latencyMs: live.latencyMs,
          headers: { "User-Agent": cfg.ua },
        };
      }
    }
    throw new Error("yt_no_direct_stream");
  };

  try {
    return await Promise.any(clients.map(attempt));
  } catch {
    if (botBlockedCount >= clients.length) {
      directBotBlockUntil = Date.now() + 5 * 60 * 1000;
    }
    return null;
  }
}

async function extractViaYouTubeJs(videoId) {
  if (Date.now() < directBotBlockUntil && !getOptionalRuntimeEnv("YOUTUBE_COOKIES")) {
    return null;
  }
  try {
    const yt = await Promise.race([
      getInnertubeClient(),
      new Promise((resolve) => setTimeout(() => resolve(null), 2400)),
    ]);
    if (!yt) return null;

    for (const clientType of ["IOS", "ANDROID_VR", "TV"]) {
      try {
        const info = await Promise.race([
          yt.getBasicInfo(videoId, { client: clientType }),
          new Promise((_, rej) => setTimeout(() => rej(new Error("ytjs_timeout")), 2400)),
        ]);
        if (info?.playability_status?.status !== "OK") continue;
        const sd = info?.streaming_data;
        if (typeof sd?.hls_manifest_url === "string" && /^https?:\/\//i.test(sd.hls_manifest_url)) {
          const live = await verifyStreamUrlLive(sd.hls_manifest_url);
          if (live) {
            return {
              url: sd.hls_manifest_url,
              quality: "1080p",
              isHls: true,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
        const fmts = (Array.isArray(sd?.formats) ? sd.formats : []).sort(
          (a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
        );
        for (const fmt of fmts) {
          let rawUrl = fmt?.url || "";
          if (!rawUrl && typeof fmt?.decipher === "function" && yt.session?.player) {
            try {
              rawUrl = await fmt.decipher(yt.session.player);
            } catch {}
          }
          if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
          const live = await verifyStreamUrlLive(rawUrl);
          if (live) {
            return {
              url: rawUrl,
              quality: qualityFromHeight(fmt.height),
              isHls: false,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

async function discoverGitHubPublicRelays() {
  const now = Date.now();
  if (cachedPublicRelays.expiresAt > now) {
    return cachedPublicRelays;
  }

  const [invRes, pipedRes, cobaltRes] = await Promise.allSettled([
    // 1. Official Invidious public instance directory
    fetch("https://api.invidious.io/instances.json?sort_by=health", {
      signal: AbortSignal.timeout(2400),
    })
      .then((r) => (r.ok ? r.json() : []))
      .then((list) =>
        (Array.isArray(list) ? list : [])
          .filter(([, meta]) => meta?.type === "https")
          .slice(0, 5)
          .map(([host]) => `https://${host}`)
      ),
    // 2. Official Piped public instance directory (JSON + GitHub markdown fallback)
    (async () => {
      try {
        const r = await fetch("https://piped-instances.kavin.rocks/", {
          signal: AbortSignal.timeout(2200),
        });
        if (r.ok) {
          const arr = await r.json();
          const urls = (Array.isArray(arr) ? arr : [])
            .map((x) => String(x?.api_url || "").trim().replace(/\/+$/, ""))
            .filter((u) => /^https:\/\//i.test(u));
          if (urls.length > 0) return urls.slice(0, 5);
        }
      } catch {}
      const md = await fetch(
        "https://raw.githubusercontent.com/TeamPiped/documentation/main/content/docs/public-instances/index.md",
        { signal: AbortSignal.timeout(2400) }
      ).then((r) => (r.ok ? r.text() : ""));
      const matches = [...md.matchAll(/\|\s*(https:\/\/[^\s|]+api[^\s|]*)\s*\|/gi)].map((m) =>
        m[1].replace(/\/+$/, "")
      );
      return [...new Set(matches)].slice(0, 5);
    })(),
    // 3. GitHub cobalt.directory open instance directory (filters out Turnstile-locked hosts)
    (async () => {
      const txt = await fetch(
        "https://raw.githubusercontent.com/7054555/cobalt.directory/master/backend/instances",
        { signal: AbortSignal.timeout(2400) }
      ).then((r) => (r.ok ? r.text() : ""));
      const candidates = txt
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("#"))
        .map((line) => {
          const [apiHost, , proto] = line.split(",");
          if (!apiHost) return "";
          return `${(proto || "https").trim()}://${apiHost.trim().replace(/\/+$/, "")}`;
        })
        .filter(Boolean)
        .slice(0, 12);

      const openHosts = [];
      await Promise.all(
        candidates.map(async (base) => {
          try {
            const infoRes = await fetch(`${base}/`, {
              headers: { Accept: "application/json" },
              signal: AbortSignal.timeout(1800),
            });
            if (!infoRes.ok) return;
            const info = await infoRes.json().catch(() => null);
            if (info?.cobalt && !info.cobalt.turnstileSitekey) {
              openHosts.push(base);
            }
          } catch {}
        })
      );
      return openHosts.slice(0, 4);
    })(),
  ]);

  cachedPublicRelays = {
    expiresAt: now + 30 * 60 * 1000,
    invidious: invRes.status === "fulfilled" ? invRes.value : [],
    piped: pipedRes.status === "fulfilled" ? pipedRes.value : [],
    cobalt: cobaltRes.status === "fulfilled" ? cobaltRes.value : [],
  };
  return cachedPublicRelays;
}

async function getConfiguredAndPublicExtractors() {
  const pipedEnv = getOptionalRuntimeEnv("PIPED_API_URL")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const invidiousEnv = getOptionalRuntimeEnv("INVIDIOUS_API_URL")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  const cobaltEnv = getOptionalRuntimeEnv("COBALT_API_URL")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);

  const pub =
    pipedEnv.length && invidiousEnv.length && cobaltEnv.length
      ? { piped: [], invidious: [], cobalt: [] }
      : await discoverGitHubPublicRelays();

  return {
    piped: pipedEnv.length > 0 ? pipedEnv : pub.piped,
    invidious: invidiousEnv.length > 0 ? invidiousEnv : pub.invidious,
    cobalt: cobaltEnv.length > 0 ? cobaltEnv : pub.cobalt,
  };
}

async function extractViaExternalRelays(videoId) {
  const hasCustomRelay = Boolean(
    getOptionalRuntimeEnv("PIPED_API_URL") ||
      getOptionalRuntimeEnv("INVIDIOUS_API_URL") ||
      getOptionalRuntimeEnv("COBALT_API_URL")
  );
  if (!hasCustomRelay && Date.now() < publicRelaysFailUntil) {
    return null;
  }
  const { piped, invidious, cobalt } = await getConfiguredAndPublicExtractors();
  const tasks = [];

  for (const base of piped) {
    tasks.push(
      (async () => {
        const res = await fetch(`${base}/streams/${videoId}`, {
          headers: { Accept: "application/json", "User-Agent": YT_UA_WEB },
          signal: AbortSignal.timeout(2600),
        });
        if (!res.ok) throw new Error("piped_http");
        const j = await res.json();
        if (typeof j?.hls === "string" && /^https?:\/\//i.test(j.hls)) {
          const live = await verifyStreamUrlLive(j.hls);
          if (live) {
            return {
              url: j.hls,
              quality: "1080p",
              isHls: true,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
        const vids = (Array.isArray(j?.videoStreams) ? j.videoStreams : [])
          .filter((s) => s?.url && s.videoOnly === false)
          .sort((a, b) => (Number(b.height) || 0) - (Number(a.height) || 0));
        for (const v of vids) {
          const live = await verifyStreamUrlLive(v.url);
          if (live) {
            return {
              url: v.url,
              quality: qualityFromHeight(v.height || parseInt(String(v.quality || ""), 10)),
              isHls: false,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
        throw new Error("piped_empty");
      })()
    );
  }

  for (const base of invidious) {
    tasks.push(
      (async () => {
        const res = await fetch(`${base}/api/v1/videos/${videoId}`, {
          headers: { Accept: "application/json", "User-Agent": YT_UA_WEB },
          signal: AbortSignal.timeout(2600),
        });
        if (res.ok) {
          const j = await res.json().catch(() => null);
          if (typeof j?.hlsUrl === "string" && /^https?:\/\//i.test(j.hlsUrl)) {
            const live = await verifyStreamUrlLive(j.hlsUrl);
            if (live) {
              return {
                url: j.hlsUrl,
                quality: "1080p",
                isHls: true,
                contentType: live.contentType,
                latencyMs: live.latencyMs,
                headers: {},
              };
            }
          }
          const fmts = (Array.isArray(j?.formatStreams) ? j.formatStreams : [])
            .filter((s) => typeof s?.url === "string" && /^https?:\/\//i.test(s.url))
            .sort(
              (a, b) =>
                parseInt(String(b.qualityLabel || ""), 10) -
                parseInt(String(a.qualityLabel || ""), 10)
            );
          for (const f of fmts) {
            const proxiedUrl = f.itag
              ? `${base}/latest_version?id=${encodeURIComponent(videoId)}&itag=${encodeURIComponent(f.itag)}&local=true`
              : f.url;
            const liveProxied = await verifyStreamUrlLive(proxiedUrl);
            const live = liveProxied || (await verifyStreamUrlLive(f.url));
            if (live) {
              return {
                url: liveProxied ? proxiedUrl : f.url,
                quality: qualityFromHeight(parseInt(String(f.qualityLabel || ""), 10)),
                isHls: false,
                contentType: live.contentType,
                latencyMs: live.latencyMs,
                headers: {},
              };
            }
          }
        }
        // Fallback: direct proxied Invidious local tunnel
        for (const itag of [22, 18]) {
          const tunnelUrl = `${base}/latest_version?id=${encodeURIComponent(videoId)}&itag=${itag}&local=true`;
          const live = await verifyStreamUrlLive(tunnelUrl);
          if (live) {
            return {
              url: tunnelUrl,
              quality: itag === 22 ? "720p" : "360p",
              isHls: false,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
        throw new Error("inv_empty");
      })()
    );
  }

  for (const base of cobalt) {
    tasks.push(
      (async () => {
        const res = await fetch(`${base}/`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({
            url: `https://www.youtube.com/watch?v=${videoId}`,
            videoQuality: "1080",
          }),
          signal: AbortSignal.timeout(2800),
        });
        if (!res.ok) throw new Error("cobalt_http");
        const j = await res.json();
        if (typeof j?.url === "string" && /^https?:\/\//i.test(j.url)) {
          const live = await verifyStreamUrlLive(j.url);
          if (live) {
            return {
              url: j.url,
              quality: "1080p",
              isHls: live.isHls,
              contentType: live.contentType,
              latencyMs: live.latencyMs,
              headers: {},
            };
          }
        }
        throw new Error("cobalt_empty");
      })()
    );
  }

  if (!tasks.length) {
    if (!hasCustomRelay) publicRelaysFailUntil = Date.now() + 3 * 60 * 1000;
    return null;
  }
  try {
    return await Promise.any(tasks);
  } catch {
    if (!hasCustomRelay) publicRelaysFailUntil = Date.now() + 3 * 60 * 1000;
    return null;
  }
}

async function extractAdFreeYouTubeStream(videoId) {
  try {
    const directBlocked = Date.now() < directBotBlockUntil && !getOptionalRuntimeEnv("YOUTUBE_COOKIES");
    const relaysBlocked =
      Date.now() < publicRelaysFailUntil &&
      !getOptionalRuntimeEnv("PIPED_API_URL") &&
      !getOptionalRuntimeEnv("INVIDIOUS_API_URL") &&
      !getOptionalRuntimeEnv("COBALT_API_URL");
    if (directBlocked && relaysBlocked) {
      return null;
    }

    const directRace = directBlocked
      ? Promise.reject(new Error("yt_direct_cooldown"))
      : Promise.any([
          extractViaInnerTube(videoId).then((r) => {
            if (!r) throw new Error("yt_it_none");
            return r;
          }),
          extractViaYouTubeJs(videoId).then((r) => {
            if (!r) throw new Error("yt_js_none");
            return r;
          }),
        ]);

    return await Promise.race([
      Promise.any([
        directRace,
        extractViaExternalRelays(videoId).then((r) => {
          if (!r) throw new Error("yt_ext_none");
          return r;
        }),
      ]),
      new Promise((resolve) => setTimeout(() => resolve(null), 4200)),
    ]);
  } catch {
    return null;
  }
}

export async function findVerifiedYouTubeVideos({
  title,
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  mediaType = "movie",
  season = 0,
  episode = 0,
}) {
  const cleanTitle = String(title || originalTitle || "").trim();
  if (!cleanTitle) return [];
  const isTv = mediaType === "tv" || mediaType === "series";
  const queries = isTv
    ? [
        `${cleanTitle} season ${season} episode ${episode} hindi`,
        `${cleanTitle} season ${season} episode ${episode} full episode`,
      ]
    : [
        `${cleanTitle} ${year ? year + " " : ""}hindi full movie`,
        `${cleanTitle} ${year ? year + " " : ""}full movie`,
      ];

  const batches = await Promise.all(queries.map((q) => searchYouTubeLongVideos(q)));
  const merged = [];
  const seenIds = new Set();
  for (const list of batches) {
    for (const cand of list) {
      if (!cand?.videoId || seenIds.has(cand.videoId)) continue;
      seenIds.add(cand.videoId);
      merged.push(cand);
    }
  }

  return merged
    .map((cand) => ({
      ...cand,
      score: scoreVerifiedYouTubeCandidate(cand, {
        title: cleanTitle,
        year,
        runtimeSec,
        isTv,
        season,
        episode,
      }),
    }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

/**
 * @param {{ title: string, originalTitle?: string, year?: number | null, runtimeSec?: number, mediaType?: string, season?: number, episode?: number }} params
 */
export async function resolveYouTubeSources({
  title,
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  mediaType = "movie",
  season = 0,
  episode = 0,
}) {
  const cleanTitle = String(title || originalTitle || "").trim();
  if (!cleanTitle) return [];

  const isTv = mediaType === "tv" || mediaType === "series";
  const cacheKey = `${isTv ? "tv" : "movie"}:${normalizeText(cleanTitle)}:${year || ""}:${season}:${episode}`;
  const cached = YT_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources;
  }

  try {
    const verifiedMatches = await findVerifiedYouTubeVideos({
      title: cleanTitle,
      originalTitle,
      year,
      runtimeSec,
      mediaType,
      season,
      episode,
    });
    if (!verifiedMatches.length) {
      YT_CACHE.set(cacheKey, { expiresAt: Date.now() + YT_MISS_TTL_MS, sources: [] });
      return [];
    }

    // Race top verified official studio matches in parallel (up to 3) for direct MP4/HLS stream extraction ONLY.
    // Never emit iframe embed fallback so everything always plays in FlixBox's normal <video> player.
    let extracted = null;
    let winnerMeta = null;
    try {
      const win = await Promise.any(
        verifiedMatches.slice(0, 3).map(async (cand) => {
          const stream = await extractAdFreeYouTubeStream(cand.videoId);
          if (!stream?.url) throw new Error("yt_cand_none");
          return { stream, cand };
        })
      );
      extracted = win.stream;
      winnerMeta = win.cand;
    } catch {}

    if (!extracted?.url || !winnerMeta) {
      YT_CACHE.set(cacheKey, { expiresAt: Date.now() + YT_MISS_TTL_MS, sources: [] });
      return [];
    }

    const languages = detectLanguagesFromYtTitle(winnerMeta.title);
    const channelLabel = winnerMeta.channel ? ` · ${winnerMeta.channel}` : "";
    const sources = [
      {
        id: `flixbox-direct-${winnerMeta.videoId}`,
        provider: "FlixBox Direct",
        title: `${cleanTitle} (${extracted.quality})`,
        description: `Direct HD${channelLabel} · ${extracted.quality} · ${winnerMeta.lengthText}`,
        quality: extracted.quality,
        languages,
        url: extracted.url,
        headers: extracted.headers || {},
        contentType: extracted.contentType,
        _detectedFormat: extracted.isHls ? "hls" : "mp4",
        _latencyMs: extracted.latencyMs,
        _alive: true,
        verified: true,
        status: 200,
      },
    ];

    if (YT_CACHE.size > 300) {
      const oldest = YT_CACHE.keys().next().value;
      if (oldest) YT_CACHE.delete(oldest);
    }
    ytHealthState.lastSuccessAt = Date.now();
    ytHealthState.lastError = null;
    YT_CACHE.set(cacheKey, { expiresAt: Date.now() + YT_CACHE_TTL_MS, sources });
    return sources;
  } catch (err) {
    ytHealthState.lastError = String(err?.message || "youtube_resolve_error");
    YT_CACHE.set(cacheKey, { expiresAt: Date.now() + 30_000, sources: [] });
    return [];
  }
}

export async function checkYouTubeHealth({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedYtHealth.data && cachedYtHealth.expiresAt > now) {
    return cachedYtHealth.data;
  }
  const t0 = Date.now();
  let searchReachable = false;
  let searchResultsCount = 0;
  let streamExtractable = false;
  let error = null;

  try {
    const [searchRes, probedStream] = await Promise.all([
      searchYouTubeLongVideos("shemaroo full hindi movie").catch(() => []),
      extractAdFreeYouTubeStream("YE7VzlLtp-4").catch(() => null),
    ]);
    if (Array.isArray(searchRes)) {
      searchResultsCount = searchRes.length;
      searchReachable = searchResultsCount > 0;
    }
    streamExtractable = Boolean(probedStream?.url);
  } catch (err) {
    error = String(err?.message || "youtube_health_probe_failed");
  }

  const ready = streamExtractable;
  const status = streamExtractable ? "healthy" : "direct_unavailable";

  const report = {
    provider: "direct_studio",
    ok: ready,
    status,
    envRequired: false,
    poTokenRequired: false,
    searchReachable,
    searchResultsCount,
    streamExtractable,
    embedFallbackReady: false,
    latencyMs: Date.now() - t0,
    cacheEntries: YT_CACHE.size,
    lastSuccessAt: ytHealthState.lastSuccessAt || null,
    lastError: error || ytHealthState.lastError,
    checkedAt: new Date().toISOString(),
  };

  cachedYtHealth = { expiresAt: Date.now() + 60_000, data: report };
  return report;
}
