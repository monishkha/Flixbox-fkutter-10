// MX Player direct ad-free HLS source resolver (movies & web series episodes).
// Searches MX Player's catalog API, verifies exact title/year/episode match,
// and resolves the clean CloudFront HLS master playlist (zero ads, zero DRM).

const MX_SEARCH_API = "https://api.mxplayer.in/v1/web/search/resultv2";
const MX_DETAIL_VIDEO_API = "https://api.mxplayer.in/v1/web/detail/video";
const MX_DETAIL_COLLECTION_API = "https://api.mxplayer.in/v1/web/detail/collection";
const MX_EPISODES_API = "https://api.mxplayer.in/v1/web/detail/tab/tvshowepisodes";
const MX_CDN_BASE = "https://llvod.mxplay.com/";
const MX_CDN_FALLBACK_BASES = [
  "https://llvod.mxplay.com/",
  "https://d3sgzbosmwirao.cloudfront.net/",
];

const MX_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json",
  Referer: "https://www.mxplayer.in/",
  Origin: "https://www.mxplayer.in",
};

const MX_CACHE = new Map(); // cacheKey -> { expiresAt, sources }
const MX_SHOW_CACHE = new Map(); // showKey -> { expiresAt, show }
const MX_SEASON_EPISODES_CACHE = new Map(); // showId:seasonNum -> { expiresAt, episodes }
const MX_CACHE_TTL_MS = 10 * 60 * 1000;
const MX_SHOW_TTL_MS = 30 * 60 * 1000;
const MX_MISS_TTL_MS = 45 * 1000;

const mxHealthState = {
  consecutiveFailures: 0,
  circuitOpenUntil: 0,
  lastSuccessAt: 0,
  lastError: null,
};
let cachedMxHealth = { expiresAt: 0, data: null };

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
  "movie",
  "film",
  "hindi",
  "dubbed",
  "english",
  "tamil",
  "telugu",
]);

const SEQUEL_WORDS = new Set([
  "2",
  "3",
  "4",
  "5",
  "ii",
  "iii",
  "iv",
  "returns",
  "reloaded",
  "revolutions",
  "revenge",
  "resurrection",
  "forever",
  "legacy",
  "redemption",
  "phir",
  "dobara",
  "again",
  "part",
  "chapter",
]);

const DRM_MARKER_RE =
  /METHOD=SAMPLE-AES|SAMPLE-AES-CTR|SAMPLE-AES-CENC|com\.apple\.streamingkeydelivery|edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i;

function normalizeText(raw) {
  return String(raw || "")
    .toLowerCase()
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(raw) {
  return normalizeText(raw)
    .split(/\s+/)
    .filter(Boolean);
}

function extractReleaseYear(raw) {
  const m = String(raw || "").match(/\b(19\d{2}|20\d{2})\b/);
  return m ? Number(m[1]) : null;
}

const GENERIC_SINGLE_WORDS = new Set([
  "from", "you", "her", "him", "his", "she", "they", "them", "this", "that", "what", "when", "where",
  "dark", "lost", "see", "run", "it", "us", "up", "in", "out", "one", "two", "day", "man", "men",
  "war", "god", "sin", "lie", "why", "who", "how", "now", "end", "all", "new", "old", "big", "bad",
  "red", "raw", "saw", "the", "love", "life", "time", "home", "house", "game", "king", "queen", "hero",
  "girl", "boy", "fire", "blood", "dead", "evil", "good", "last", "next", "world", "night", "light",
  "heart", "dream", "story", "secret", "future", "family", "school", "office", "shadow", "broken",
  "hidden", "crazy", "sweet", "happy", "magic", "royal", "super", "power", "ghost", "devil", "angel",
  "black", "white", "blue", "gold", "wild", "free", "real", "true", "cold", "fast", "hard", "high",
  "deep", "long", "born", "fall", "rise", "burn", "turn", "play", "live", "open", "break", "fight",
  "truth", "trust", "faith", "peace", "pride", "glory", "crime", "money", "heist", "chase", "return",
  "revenge", "destiny", "karma", "pyaar", "ishq", "dil", "raaz", "khel", "jung", "yaar", "dost",
  "jaan", "maya", "raja", "rani", "bhai", "friends", "stranger", "things", "monster", "alien",
]);

function scoreTitleMatch(candidateTitle, candidateReleaseDate, targetTitle, targetYear) {
  const normCand = normalizeText(candidateTitle);
  const normTarget = normalizeText(targetTitle);
  if (!normCand || !normTarget) return -1;

  const candYear = extractReleaseYear(candidateReleaseDate);
  const yearDiff =
    targetYear && candYear ? Math.abs(Number(targetYear) - candYear) : null;

  // Hard reject release-year mismatches (> 1 year off)
  if (yearDiff !== null && yearDiff > 1) return -1;

  const candTokens = tokenize(candidateTitle);
  const targetTokens = tokenize(targetTitle);
  const candSet = new Set(candTokens);
  const targetSet = new Set(targetTokens);

  // Sequel / number safety: numbers & sequel markers must agree on both sides
  for (const t of targetTokens) {
    if (/^\d+$/.test(t) && !candSet.has(t)) return -1;
  }
  for (const t of candTokens) {
    if (/^\d+$/.test(t) && !targetSet.has(t)) return -1;
    if (SEQUEL_WORDS.has(t) && !targetSet.has(t)) return -1;
  }

  const coreTarget = targetTokens.filter(
    (t) => !STOP_WORDS.has(t) && (t.length >= 2 || /^\d+$/.test(t))
  );
  const checkTarget = coreTarget.length > 0 ? coreTarget : targetTokens;

  // Exact match
  if (normCand === normTarget) {
    // For short or generic 1-word titles ("From", "You", "Dark", "Her", "It"), require year verification
    if (
      checkTarget.length === 1 &&
      (checkTarget[0].length < 5 || GENERIC_SINGLE_WORDS.has(checkTarget[0])) &&
      targetYear &&
      (yearDiff === null || yearDiff > 1)
    ) {
      return -1;
    }
    return 1000 - (yearDiff || 0) * 20;
  }

  const matchedCount = checkTarget.filter((t) => candSet.has(t)).length;
  if (matchedCount < checkTarget.length) return -1;

  const coreCand = candTokens.filter((t) => !STOP_WORDS.has(t));
  const extraCount = Math.max(0, coreCand.length - checkTarget.length);

  // Single-word titles (like "From", "You", "Dark", "Aashram"):
  // NEVER allow extra words on short or generic words ("From" must NEVER match "You From The Future"!).
  // Only allow genuine MX prefix rebrands (e.g. "Ek Badnaam Aashram" ending with "aashram")
  // on distinctive >= 5-char words with an EXACT release year match.
  if (checkTarget.length === 1 && extraCount > 0) {
    const singleWord = checkTarget[0];
    const isDistinctive = singleWord.length >= 5 && !GENERIC_SINGLE_WORDS.has(singleWord);
    const isPrefixRebrand = normCand.endsWith(` ${normTarget}`);
    if (isDistinctive && isPrefixRebrand && extraCount <= 2 && yearDiff !== null && yearDiff === 0) {
      return 740 - extraCount * 40;
    }
    return -1;
  }

  // Multi-word titles: allow at most 1 extra token, and only as a clean prefix/suffix with matching year
  if (extraCount > 1) return -1;
  if (extraCount === 1) {
    const cleanBoundary =
      normCand.startsWith(`${normTarget} `) || normCand.endsWith(` ${normTarget}`);
    if (!cleanBoundary) return -1;
    if (targetYear && yearDiff !== null && yearDiff > 1) return -1;
  }

  let score = 850 - extraCount * 70;
  if (normCand.includes(normTarget)) score += 60;
  if (yearDiff !== null) score -= yearDiff * 25;
  return score;
}

function normalizeLanguageList(detail) {
  const langs = [];
  const rawList = Array.isArray(detail?.languagesDetails)
    ? detail.languagesDetails.map((l) => l?.name || l?.id)
    : Array.isArray(detail?.languages)
      ? detail.languages
      : [];
  for (const item of rawList) {
    const s = String(item || "").trim();
    if (!s) continue;
    const lower = s.toLowerCase();
    if (lower === "hi" || lower === "hindi") langs.push("Hindi");
    else if (lower === "en" || lower === "english") langs.push("English");
    else if (lower === "ta" || lower === "tamil") langs.push("Tamil");
    else if (lower === "te" || lower === "telugu") langs.push("Telugu");
    else if (lower === "ml" || lower === "malayalam") langs.push("Malayalam");
    else if (lower === "kn" || lower === "kannada") langs.push("Kannada");
    else if (lower === "mr" || lower === "marathi") langs.push("Marathi");
    else if (lower === "bn" || lower === "bengali") langs.push("Bengali");
    else if (lower === "pa" || lower === "punjabi") langs.push("Punjabi");
    else langs.push(s.charAt(0).toUpperCase() + s.slice(1));
  }
  return [...new Set(langs)];
}

function detectQualityFromMasterM3u8(playlistText) {
  let maxScore = 0;
  const re = /RESOLUTION=(\d+)x(\d+)/gi;
  let m;
  while ((m = re.exec(playlistText)) !== null) {
    const w = Number(m[1]) || 0;
    const h = Number(m[2]) || 0;
    // Account for cinema 2.35:1 aspect ratio (e.g. 1920x800 is 1080p, 1280x540 is 720p)
    const effective = w >= 1800 || h >= 950 ? 1080 : w >= 1200 || h >= 650 ? 720 : h >= 440 ? 480 : 360;
    if (effective > maxScore) maxScore = effective;
  }
  if (maxScore >= 1080) return "1080p";
  if (maxScore >= 720) return "720p";
  if (maxScore >= 480) return "480p";
  return "720p";
}

function toAbsoluteMxStreamUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) return s;
  return `${MX_CDN_BASE}${s.replace(/^\/+/, "")}`;
}

async function verifyUnencryptedMxHls(m3u8Url) {
  const t0 = Date.now();
  try {
    const res = await fetch(m3u8Url, {
      headers: {
        "User-Agent": MX_HEADERS["User-Agent"],
        Referer: MX_HEADERS.Referer,
        Accept: "*/*",
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const masterText = await res.text();
    if (!masterText.includes("#EXTM3U")) return null;
    if (DRM_MARKER_RE.test(masterText)) return null;

    // Verify at least one variant sub-playlist is reachable and unencrypted (zero DRM)
    const firstVariant = masterText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (firstVariant) {
      const subUrl = new URL(firstVariant, m3u8Url).toString();
      const subRes = await fetch(subUrl, {
        headers: {
          "User-Agent": MX_HEADERS["User-Agent"],
          Referer: MX_HEADERS.Referer,
          Accept: "*/*",
        },
        signal: AbortSignal.timeout(3500),
      });
      if (!subRes.ok) return null;
      const subText = await subRes.text();
      if (!subText.includes("#EXTM3U") || DRM_MARKER_RE.test(subText)) {
        return null;
      }
    }

    return {
      url: m3u8Url,
      quality: detectQualityFromMasterM3u8(masterText),
      latencyMs: Date.now() - t0,
    };
  } catch {
    return null;
  }
}

async function extractMxStreamFromDetail(detail) {
  if (!detail || typeof detail !== "object") return null;

  const candidateUrls = [];
  const pushUnique = (u) => {
    const abs = toAbsoluteMxStreamUrl(u);
    if (abs && /\.m3u8(?:[?#]|$)/i.test(abs) && !candidateUrls.includes(abs)) {
      candidateUrls.push(abs);
    }
  };

  // 1. Official stream object (returned directly on Indian servers)
  const hls = detail?.stream?.hls || detail?.stream?.thirdParty?.hls;
  if (hls && typeof hls === "object") {
    pushUnique(hls.high);
    pushUnique(hls.main);
    pushUnique(hls.base);
  } else if (typeof hls === "string") {
    pushUnique(hls);
  }

  // 2. Clean CloudFront HLS path derived from MX video hash across primary + fallback CDN mirrors (zero ads)
  const serialized = JSON.stringify({
    gifVideoUrl: detail.gifVideoUrl,
    seekThumbnail: detail.seekThumbnail,
    stream: detail.stream,
  });
  const hashMatch = serialized.match(/video\/([a-f0-9]{32,64})\//i);
  if (hashMatch) {
    const hash = hashMatch[1];
    const relPaths = [
      `video/${hash}/1/hls/h264_high.m3u8`,
      `video/${hash}/2/hls/h264_high.m3u8`,
      `video/${hash}/1/hls/h264_main.m3u8`,
      `video/${hash}/1/hls/h264_baseline.m3u8`,
    ];
    for (const cdnBase of MX_CDN_FALLBACK_BASES) {
      for (const rel of relPaths) {
        pushUnique(`${cdnBase}${rel}`);
      }
    }
  }

  if (candidateUrls.length === 0) return null;

  // Race candidate master playlists — first verified unencrypted HLS wins!
  try {
    return await Promise.any(
      candidateUrls.slice(0, 8).map(async (u) => {
        const verified = await verifyUnencryptedMxHls(u);
        if (!verified) throw new Error("mx_hls_invalid");
        return verified;
      })
    );
  } catch {
    return null;
  }
}

async function fetchMxJson(url, method = "GET") {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method,
        headers:
          method === "POST" ? { ...MX_HEADERS, "Content-Type": "application/json" } : MX_HEADERS,
        ...(method === "POST" ? { body: "{}" } : {}),
        signal: AbortSignal.timeout(attempt === 0 ? 5500 : 6500),
      });
      if (res.ok) {
        mxHealthState.consecutiveFailures = 0;
        mxHealthState.circuitOpenUntil = 0;
        return await res.json().catch(() => null);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        lastErr = `mx_http_${res.status}`;
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
        continue;
      }
      lastErr = `mx_http_${res.status}`;
      return null;
    } catch (err) {
      lastErr = String(err?.message || "mx_fetch_failed");
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
      }
    }
  }
  mxHealthState.consecutiveFailures += 1;
  mxHealthState.lastError = lastErr;
  if (mxHealthState.consecutiveFailures >= 6) {
    mxHealthState.circuitOpenUntil = Date.now() + 45_000;
  }
  return null;
}

function pickEpisodeIdFromList(allSeasonEpisodes, episodeNum) {
  if (!Array.isArray(allSeasonEpisodes) || !allSeasonEpisodes.length) return null;
  const bySeq = allSeasonEpisodes.find((ep) => Number(ep?.sequence) === episodeNum);
  if (bySeq?.id) return bySeq.id;

  const epTitleRe = new RegExp(`\\b(?:episode|ep)\\s*0?${episodeNum}\\b`, "i");
  const byTitle = allSeasonEpisodes.find((ep) => epTitleRe.test(String(ep?.title || "")));
  if (byTitle?.id) return byTitle.id;

  const hasAnySeq = allSeasonEpisodes.some((ep) => Number(ep?.sequence) > 0);
  if (!hasAnySeq) {
    const byIdx = allSeasonEpisodes[episodeNum - 1];
    return byIdx?.id || null;
  }
  return null;
}

async function resolveMxEpisodeId(showId, seasonNum, episodeNum) {
  const seasonKey = `${showId}:${seasonNum}`;
  const cachedSeason = MX_SEASON_EPISODES_CACHE.get(seasonKey);
  if (cachedSeason && cachedSeason.expiresAt > Date.now()) {
    const hit = pickEpisodeIdFromList(cachedSeason.episodes, episodeNum);
    if (hit) return hit;
  }

  const colUrl = `${MX_DETAIL_COLLECTION_API}?type=tvshow&id=${encodeURIComponent(
    showId
  )}&platform=com.mxplay.desktop&content-languages=hi,en,ta,te,ml,kn,mr,bn,pa`;
  const col = await fetchMxJson(colUrl);
  if (!col || !Array.isArray(col.tabs)) return null;

  const epTab =
    col.tabs.find((t) => /episode/i.test(String(t?.title || ""))) || col.tabs[0];
  const containers = Array.isArray(epTab?.containers) ? epTab.containers : [];
  if (!containers.length) return null;

  // Match all containers belonging to the requested season (e.g., Season 3 Part 1 + Part 2)
  const seasonRe = new RegExp(`\\bseason\\s*0?${seasonNum}\\b`, "i");
  let seasonContainers = containers.filter((c) => seasonRe.test(String(c?.title || "")));

  // Sort Part 1 before Part 2
  seasonContainers.sort((a, b) => {
    const pa = Number((String(a?.title || "").match(/part\s*(\d+)/i) || [])[1] || 1);
    const pb = Number((String(b?.title || "").match(/part\s*(\d+)/i) || [])[1] || 1);
    return pa - pb;
  });

  if (!seasonContainers.length && seasonNum === 1) {
    // MX lists newest season first, so last container is typically Season 1
    seasonContainers = [containers[containers.length - 1]];
  }
  if (!seasonContainers.length) return null;

  const allSeasonEpisodes = [];
  for (const container of seasonContainers) {
    let nextQuery = `type=season&id=${encodeURIComponent(
      container.id
    )}&sortOrder=0&device-density=2&platform=com.mxplay.desktop&content-languages=hi,en,ta,te,ml,kn,mr,bn,pa`;
    for (let page = 0; page < 4 && nextQuery; page++) {
      const epJson = await fetchMxJson(`${MX_EPISODES_API}?${nextQuery}`);
      const items = Array.isArray(epJson?.items) ? epJson.items : [];
      allSeasonEpisodes.push(...items);

      nextQuery =
        typeof epJson?.next === "string" && epJson.next.trim()
          ? epJson.next.replace(/^\?/, "")
          : "";
    }
  }

  if (allSeasonEpisodes.length > 0) {
    if (MX_SEASON_EPISODES_CACHE.size > 150) {
      const oldest = MX_SEASON_EPISODES_CACHE.keys().next().value;
      if (oldest) MX_SEASON_EPISODES_CACHE.delete(oldest);
    }
    MX_SEASON_EPISODES_CACHE.set(seasonKey, {
      expiresAt: Date.now() + MX_SHOW_TTL_MS,
      episodes: allSeasonEpisodes,
    });
  }

  return pickEpisodeIdFromList(allSeasonEpisodes, episodeNum);
}

const INDIAN_TMDB_LANGS = new Set(["hi", "ta", "te", "ml", "kn", "mr", "bn", "pa", "gu", "or", "ur", "as", "bho"]);
const WESTERN_TMDB_LANGS = new Set(["en", "de", "es", "fr", "it", "pt", "sv", "da", "no", "nl", "pl", "ru", "cs", "hu"]);

function isMxLanguageCompatible(mxLanguages, { originalLanguage = "", originCountries = [], isTv = false, exactTitleMatch = false, exactYearMatch = false }) {
  const tmdbLang = String(originalLanguage || "").trim().toLowerCase();
  if (!tmdbLang || !Array.isArray(mxLanguages) || mxLanguages.length === 0) return true;

  const lowLangs = mxLanguages.map((l) => String(l || "").toLowerCase());
  const hasEnglish = lowLangs.some((l) => l.includes("english"));
  const hasEastAsianOrTurkish = lowLangs.some((l) =>
    /(chinese|mandarin|cantonese|korean|turkish|thai|japanese|indonesian|vietnamese|arabic)/i.test(l)
  );
  const hasChinese = lowLangs.some((l) => /(chinese|mandarin|cantonese)/i.test(l));
  const hasKorean = lowLangs.some((l) => l.includes("korean"));
  const hasTurkish = lowLangs.some((l) => l.includes("turkish"));
  const isIndianTmdb =
    INDIAN_TMDB_LANGS.has(tmdbLang) ||
    (Array.isArray(originCountries) && originCountries.includes("IN"));

  // Western/Hollywood shows & movies (e.g. FROM, Dark, Inception) must NEVER match C-drama / K-drama / Turkish dramas on MX
  if (WESTERN_TMDB_LANGS.has(tmdbLang) && !isIndianTmdb) {
    if (hasEastAsianOrTurkish) return false;
    // Non-Indian TV series on MX without English audio track are almost always colliding Hindi originals
    if (isTv && !hasEnglish && !(exactTitleMatch && exactYearMatch)) return false;
  }

  // Indian shows & movies must not match C-drama / K-drama / Turkish dramas
  if (isIndianTmdb && hasEastAsianOrTurkish) return false;

  // Cross-Asian language conflict (e.g. Korean TMDB show vs Chinese Mandarin MX show)
  if (tmdbLang === "ko" && (hasChinese || hasTurkish) && !hasKorean) return false;
  if (tmdbLang === "zh" && (hasKorean || hasTurkish) && !hasChinese) return false;
  if (tmdbLang === "tr" && (hasChinese || hasKorean) && !hasTurkish) return false;

  return true;
}

/**
 * @param {{ title: string, originalTitle?: string, year?: number | null, runtimeSec?: number, originalLanguage?: string, originCountries?: string[], mediaType?: string, season?: number, episode?: number }} params
 */
export async function resolveMxPlayerSources({
  title,
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  originalLanguage = "",
  originCountries = [],
  mediaType = "movie",
  season = 0,
  episode = 0,
}) {
  const cleanTitle = String(title || "").trim();
  const cleanOriginalTitle = String(originalTitle || "").trim();
  if (!cleanTitle) return [];

  const isTv = mediaType === "tv" || mediaType === "series";
  const normTitle = normalizeText(cleanTitle);
  const langKey = String(originalLanguage || "").trim().toLowerCase();
  const cacheKey = `${isTv ? "tv" : "movie"}:${normTitle}:${year || ""}:${langKey}:${season}:${episode}`;
  const cached = MX_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources;
  }
  if (Date.now() < mxHealthState.circuitOpenUntil) {
    return [];
  }

  try {
    let best = null;
    const showKey = `${isTv ? "tv" : "movie"}:${normTitle}:${year || ""}:${langKey}`;
    const cachedShow = MX_SHOW_CACHE.get(showKey);
    if (cachedShow && cachedShow.expiresAt > Date.now()) {
      best = cachedShow.show;
    }

    if (!best) {
      const searchUrl = `${MX_SEARCH_API}?query=${encodeURIComponent(
        cleanTitle
      )}&device-density=2&platform=com.mxplay.desktop&content-languages=hi,en,ta,te,ml,kn,mr,bn,pa&userid=0&kids-mode-enabled=false`;
      const searchJson = await fetchMxJson(searchUrl, "POST");
      // Transient search fetch failure: do NOT cache as a miss so immediate retry succeeds!
      if (!searchJson) return [];

      const sections = Array.isArray(searchJson?.sections) ? searchJson.sections : [];
      const items = sections.flatMap((s) => (Array.isArray(s?.items) ? s.items : []));
      const wantedType = isTv ? "tvshow" : "movie";

      const ranked = items
        .filter((item) => item && item.id && item.type === wantedType)
        .map((item) => {
          const primaryScore = scoreTitleMatch(item.title, item.releaseDate, cleanTitle, year);
          const origScore =
            cleanOriginalTitle && normalizeText(cleanOriginalTitle) !== normTitle
              ? scoreTitleMatch(item.title, item.releaseDate, cleanOriginalTitle, year)
              : -1;
          return {
            item,
            score: Math.max(primaryScore, origScore),
          };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score);

      if (!ranked.length) {
        MX_CACHE.set(cacheKey, { expiresAt: Date.now() + MX_MISS_TTL_MS, sources: [] });
        return [];
      }

      best = ranked[0].item;
      if (MX_SHOW_CACHE.size > 200) {
        const oldest = MX_SHOW_CACHE.keys().next().value;
        if (oldest) MX_SHOW_CACHE.delete(oldest);
      }
      MX_SHOW_CACHE.set(showKey, { expiresAt: Date.now() + MX_SHOW_TTL_MS, show: best });
    }

    let videoType = "movie";
    let videoId = best.id;

    if (isTv) {
      if (!season || !episode) {
        return [];
      }
      const epId = await resolveMxEpisodeId(best.id, season, episode);
      if (!epId) {
        // Do NOT cache transient episode list lookup failures as long misses
        return [];
      }
      videoType = "episode";
      videoId = epId;
    }

    const detailUrl = `${MX_DETAIL_VIDEO_API}?type=${videoType}&id=${encodeURIComponent(
      videoId
    )}&platform=com.mxplay.desktop&content-languages=hi,en,ta,te,ml,kn,mr,bn,pa`;
    const detail = await fetchMxJson(detailUrl);
    if (!detail) {
      // Transient detail fetch failure: never poison negative cache
      return [];
    }

    const languages = normalizeLanguageList(detail);
    const normBest = normalizeText(best.title || "");
    const bestYear = extractReleaseYear(best.releaseDate || detail.releaseDate);
    const exactTitleMatch =
      normBest === normTitle ||
      (Boolean(cleanOriginalTitle) && normBest === normalizeText(cleanOriginalTitle));
    const exactYearMatch = Boolean(year && bestYear && Number(year) === bestYear);

    // Language & origin safeguard: block C-dramas/K-dramas/Turkish dramas or non-matching Indian titles
    // from hijacking Western/Hollywood or differently-originated TMDB titles!
    if (
      !isMxLanguageCompatible(languages, {
        originalLanguage,
        originCountries,
        isTv,
        exactTitleMatch,
        exactYearMatch,
      })
    ) {
      MX_SHOW_CACHE.delete(showKey);
      MX_CACHE.set(cacheKey, { expiresAt: Date.now() + MX_MISS_TTL_MS, sources: [] });
      return [];
    }

    // Strict runtime safeguard against TMDB canonical runtimeSec:
    // movies (±20%) and TV episodes (±55% to catch short clips/mini-dramas vs full episodes)
    const expectedRuntime = Number(runtimeSec || 0);
    const mxDuration = Number(detail?.duration || 0);
    if (expectedRuntime >= 1200 && mxDuration > 0) {
      const relDiff = Math.abs(mxDuration - expectedRuntime) / expectedRuntime;
      const maxAllowedDiff = isTv ? 0.55 : 0.2;
      if (relDiff > maxAllowedDiff) {
        MX_CACHE.set(cacheKey, { expiresAt: Date.now() + MX_MISS_TTL_MS, sources: [] });
        return [];
      }
    }

    const verified = await extractMxStreamFromDetail(detail);
    if (!verified) {
      MX_CACHE.set(cacheKey, { expiresAt: Date.now() + 12_000, sources: [] });
      return [];
    }

    const langTag = languages.length ? languages.join(" · ") : "Hindi";
    const resolvedTitle = String(best.title || cleanTitle).trim();
    const sources = [
      {
        id: `mxplayer-${videoId}`,
        provider: "MX Player",
        title: `${resolvedTitle} (${verified.quality} · Ad-Free)`,
        description: `MX Player · ${verified.quality} · ${langTag} · HLS`,
        quality: verified.quality,
        languages,
        url: verified.url,
        headers: {
          Referer: MX_HEADERS.Referer,
          Origin: MX_HEADERS.Origin,
          "User-Agent": MX_HEADERS["User-Agent"],
        },
        contentType: "application/vnd.apple.mpegurl",
        _detectedFormat: "hls",
        _latencyMs: verified.latencyMs,
        _alive: true,
        verified: true,
        status: 200,
      },
    ];

    if (MX_CACHE.size > 300) {
      const oldest = MX_CACHE.keys().next().value;
      if (oldest) MX_CACHE.delete(oldest);
    }
    mxHealthState.lastSuccessAt = Date.now();
    mxHealthState.lastError = null;
    MX_CACHE.set(cacheKey, { expiresAt: Date.now() + MX_CACHE_TTL_MS, sources });
    return sources;
  } catch (err) {
    mxHealthState.lastError = String(err?.message || "mx_resolve_error");
    return [];
  }
}

export async function checkMxPlayerHealth({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedMxHealth.data && cachedMxHealth.expiresAt > now) {
    return cachedMxHealth.data;
  }
  const t0 = Date.now();
  let apiReachable = false;
  let sampleItems = 0;
  let error = null;

  try {
    const probeUrl = `${MX_SEARCH_API}?query=hera%20pheri&device-density=2&platform=com.mxplay.desktop&content-languages=hi,en&userid=0&kids-mode-enabled=false`;
    const res = await fetch(probeUrl, {
      method: "POST",
      headers: { ...MX_HEADERS, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const json = await res.json().catch(() => null);
      const sections = Array.isArray(json?.sections) ? json.sections : [];
      sampleItems = sections.reduce(
        (acc, s) => acc + (Array.isArray(s?.items) ? s.items.length : 0),
        0
      );
      apiReachable = true;
      mxHealthState.consecutiveFailures = 0;
      mxHealthState.circuitOpenUntil = 0;
    } else {
      error = `mx_http_${res.status}`;
    }
  } catch (err) {
    error = String(err?.message || "mx_health_probe_failed");
  }

  const circuitOpen = Date.now() < mxHealthState.circuitOpenUntil;
  const report = {
    provider: "mxplayer",
    ok: apiReachable && !circuitOpen,
    status: apiReachable && !circuitOpen ? "healthy" : "unavailable",
    envRequired: false,
    apiReachable,
    sampleItems,
    cdnMirrors: MX_CDN_FALLBACK_BASES,
    circuitOpen,
    latencyMs: Date.now() - t0,
    cacheEntries: MX_CACHE.size,
    lastSuccessAt: mxHealthState.lastSuccessAt || null,
    lastError: error || mxHealthState.lastError,
    checkedAt: new Date().toISOString(),
  };

  cachedMxHealth = { expiresAt: Date.now() + 60_000, data: report };
  return report;
}
