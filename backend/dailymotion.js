// Dailymotion direct HLS (.m3u8) movie & series resolver.
// Returns 100% direct-from-source CDN HLS URLs (cdndirector.dailymotion.com with ACAO: *)
// so the user's browser streams directly from Dailymotion's global CDN with ZERO server load.
// Strictly validates title, sequel tokens, year, season/episode, and full-length duration
// to reject trailers, clips, songs, reviews, and wrong titles.

const DM_SEARCH_API = "https://api.dailymotion.com/videos";
const DM_META_API = "https://www.dailymotion.com/player/metadata/video";
const DM_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DM_CACHE = new Map(); // cacheKey -> { expiresAt, sources }
const DM_CACHE_TTL_MS = 8 * 60 * 1000;
const DM_MISS_TTL_MS = 2 * 60 * 1000;

const dmHealthState = {
  lastSuccessAt: 0,
  lastError: null,
};

const STOP_WORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "and", "or", "by", "is",
]);

const GENERIC_SINGLE_WORDS = new Set([
  "from", "you", "her", "him", "his", "she", "they", "them", "this", "that", "what", "when", "where",
  "dark", "lost", "see", "run", "it", "us", "up", "in", "out", "one", "two", "day", "man", "men",
  "war", "god", "sin", "lie", "why", "who", "how", "now", "end", "all", "new", "old", "big", "bad",
  "red", "raw", "saw", "love", "life", "time", "home", "house", "game", "king", "queen", "hero",
  "girl", "boy", "fire", "blood", "dead", "evil", "good", "last", "next", "world", "night", "light",
  "heart", "dream", "story", "secret", "future", "family", "school", "office", "shadow", "broken",
  "hidden", "crazy", "sweet", "happy", "magic", "royal", "super", "power", "ghost", "devil", "angel",
  "black", "white", "blue", "gold", "wild", "free", "real", "true", "cold", "fast", "hard", "high",
  "deep", "long", "born", "fall", "rise", "burn", "turn", "play", "live", "open", "break", "fight",
  "truth", "trust", "faith", "peace", "pride", "glory", "crime", "money", "heist", "chase", "return",
  "revenge", "destiny", "karma", "scene", "alpha", "beta", "sigma", "delta", "omega", "inception",
  "rules", "rule", "bouma", "heartbeat", "beat",
]);

const RELEASE_NOISE_WORDS = new Set([
  "full", "movie", "film", "hindi", "english", "dubbed", "dub", "dual", "audio", "hd", "fhd", "uhd",
  "4k", "2160p", "1080p", "720p", "480p", "360p", "web", "dl", "webdl", "webrip", "bluray", "hdrip",
  "x264", "x265", "h264", "h265", "hevc", "avc", "aac", "ddp", "ddp5", "esub", "esubs", "subs",
  "subtitles", "nf", "amzn", "dsnp", "hq", "org", "uncut", "extended", "new", "latest", "bollywood",
  "hollywood", "south", "indian", "tamil", "telugu", "malayalam", "kannada", "punjabi", "urdu",
  "season", "episode", "ep", "part", "ext", "h", "264", "265", "5", "1",
]);

const SEQUEL_TOKENS = new Set([
  "2", "3", "4", "5", "ii", "iii", "iv", "phir", "returns", "reloaded",
  "revolutions", "revenge", "forever", "legacy", "dobara", "chapter",
]);

const REJECT_RE =
  /\b(trailer|teaser|promo|review|revew|reaction|explain|explained|explanation|explaination|analisis|analysis|recap|summary|breakdown|roast|spoof|parody|song|songs|jukebox|audio\s*book|audiobook|audio\s*story|full\s*story|movie\s*info|movie\s*information|movie\s*details|facts?|box\s*office|verdict|gossip|dubbing\s*artist|bgm|ost|making\s*of|behind\s*the\s*scenes|interview|podcast|clip|clips|scene|scenes|shorts|gameplay|walkthrough|fan\s*made|tribute|deleted\s*scenes|bloopers|news|debate|live\s*stream|livestream|replay|combat|karate|wrestling|boxing|ufc|mma|cricket|football|soccer|highlights|full\s*match|tournament|championship|vlog|sermon|lecture|webinar|press\s*conference|talk\s*show|music\s*video|official\s*video|lyrics|karaoke|natok|telefilm|ghostly\s*encounters|documentary|part\s*[1-9]\b|part\s*0[1-9]\b)\b/i;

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

function extractYears(text) {
  const out = [];
  const re = /\b(19\d{2}|20\d{2})\b/g;
  let m;
  while ((m = re.exec(String(text || ""))) !== null) {
    out.push(Number(m[1]));
  }
  return out;
}

function detectLanguages(text) {
  const low = String(text || "").toLowerCase();
  const langs = [];
  if (/\bdual[\s._-]*audio\b|\bhin(?:di)?[\s._+/-]+eng(?:lish)?\b/i.test(low)) {
    langs.push("Hindi", "English");
    return langs;
  }
  if (/\bhindi\b|\bdubbed\b|\bbollywood\b|\burdu\b/.test(low)) langs.push("Hindi");
  if (/\benglish\b/.test(low)) langs.push("English");
  if (/\btamil\b/.test(low)) langs.push("Tamil");
  if (/\btelugu\b/.test(low)) langs.push("Telugu");
  if (/\bmalayalam\b/.test(low)) langs.push("Malayalam");
  if (/\bkannada\b/.test(low)) langs.push("Kannada");
  if (/\bpunjabi\b/.test(low)) langs.push("Punjabi");
  return langs;
}

function matchesRequestedEpisode(title, season, episode) {
  const low = String(title || "").toLowerCase();
  const s = Number(season);
  const e = Number(episode);
  const sPad = String(s).padStart(2, "0");
  const ePad = String(e).padStart(2, "0");
  const seExact = new RegExp(`(?:^|[^a-z0-9])s0*${s}[\\s._-]*e(?:p)?0*${e}(?:[^0-9]|$)`, "i");
  const xExact = new RegExp(`(?:^|[^0-9])${s}x0*${e}(?:[^0-9]|$)`, "i");
  const wordsExact = new RegExp(`season\\s*0*${s}\\b[^\\n]{0,30}\\bep(?:isode)?\\s*0*${e}\\b`, "i");
  if (seExact.test(low) || xExact.test(low) || wordsExact.test(low)) return true;
  if (s === 1) {
    const epOnly = new RegExp(`(?:^|[^a-z0-9])ep(?:isode)?[\\s._-]*0*${e}(?:[^0-9]|$)`, "i");
    const otherSeason = new RegExp(`\\b(?:season|s)\\s*0*(?!${s}\\b)[2-9]\\b`, "i");
    if (epOnly.test(low) && !otherSeason.test(low)) return true;
  }
  return low.includes(`s${sPad}e${ePad}`);
}

function extractLeadingTitlePortion(vTitle, mediaType) {
  // Strip everything from the first episode tag, release year, quality tag, or pipe/dash metadata onwards
  // so an episode subtitle like "Ghostly Encounters - S04E07 - Crimes From Beyond The Grave"
  // only compares "Ghostly Encounters" against the requested show title ("FROM")!
  const splitRe =
    mediaType === "tv"
      ? /\b(?:s0?\d{1,2}[\s._-]*e(?:p)?0?\d{1,3}|\d{1,2}x0?\d{1,3}|season[\s._-]*0?\d{1,2}|ep(?:isode)?[\s._-]*0?\d{1,3}|19\d{2}|20\d{2}|2160p|1080p|720p|480p|full\s*episode)\b/i
      : /\b(?:19\d{2}|20\d{2}|2160p|1080p|720p|480p|360p|full\s*(?:hindi|english|hd|bollywood|south)?\s*movie|hindi\s*dubbed|dual\s*audio|web[\s._-]?dl|webrip|bluray|hdrip)\b/i;
  const head = String(vTitle || "").split(splitRe)[0] || "";
  return head.replace(/[-–—:|•]+$/g, "").trim();
}

function scoreCandidate(video, { title, year, mediaType, season, episode, runtimeSec }) {
  const vTitle = String(video?.title || "");
  const dur = Number(video?.duration || 0);
  if (!vTitle || !Number.isFinite(dur) || dur <= 0) return -1;
  if (REJECT_RE.test(vTitle)) return -1;

  // Reject videos with non-Latin scripts when searching a Latin title (prevents Urdu/Arabic/Bengali unrelated dramas)
  const targetIsAscii = /^[\x00-\x7F]+$/.test(String(title || ""));
  if (targetIsAscii && /[\u0600-\u06FF\u0980-\u09FF\u4E00-\u9FFF\u0400-\u04FF]/.test(vTitle)) {
    return -1;
  }

  // Strict duration gate: movies >= 50 min (3000s), episodes >= 18 min (1080s)
  const minDur = mediaType === "tv" ? 1080 : 3000;
  const maxDur = mediaType === "tv" ? 5400 : 16200;
  if (dur < minDur || dur > maxDur) return -1;

  // Enforce runtime match for BOTH movies and TV episodes when canonical TMDB runtime is known
  // (blocks 22-min documentaries/sitcoms from matching a 49-min drama like FROM!)
  if (runtimeSec > 900) {
    const ratio = dur / runtimeSec;
    if (ratio < 0.65 || ratio > 1.38) return -1;
  }

  if (mediaType === "tv" && season > 0 && episode > 0) {
    if (!matchesRequestedEpisode(vTitle, season, episode)) return -1;
  }

  const reqTokens = tokenize(title).filter((t) => !STOP_WORDS.has(t));
  if (!reqTokens.length) return -1;
  const reqSet = new Set(reqTokens);
  const normReq = normalizeText(title);

  // Compare strictly against the LEADING title portion before SxxExx / year / quality markers
  const headText = extractLeadingTitlePortion(vTitle, mediaType);
  if (!headText) return -1;
  const headTokens = tokenize(headText);
  const headSet = new Set(headTokens);

  let matched = 0;
  for (const t of reqTokens) {
    if (headSet.has(t)) matched += 1;
  }
  const coverage = matched / reqTokens.length;
  if (reqTokens.length <= 2 ? coverage < 1 : coverage < 0.85) return -1;

  // Reject unrelated extra content words in the leading title
  // (e.g. "Karate Combat: Inception" has extra ["karate", "combat"]; "Sasuri Bhayankari Bouma Biswa" has extra 3 words!)
  const extraHeadTokens = headTokens.filter(
    (t) =>
      !STOP_WORDS.has(t) &&
      !RELEASE_NOISE_WORDS.has(t) &&
      !reqSet.has(t) &&
      !/^(?:19\d{2}|20\d{2})$/.test(t)
  );
  if (reqTokens.length === 1) {
    // For single-word titles, the leading title MUST have ZERO extra content words!
    if (extraHeadTokens.length > 0) return -1;
    // For short or generic single words ("From", "Inception", "Alpha", "Scene", "Bouma"),
    // ALSO require either exact release year OR explicit full-movie/release-tag proof!
    const single = reqTokens[0];
    const isRiskySingle = single.length <= 5 || GENERIC_SINGLE_WORDS.has(single);
    if (isRiskySingle) {
      const foundYears = extractYears(vTitle);
      const hasExactYear = Boolean(year && foundYears.some((y) => Math.abs(y - year) <= 1));
      const hasMovieReleaseTag =
        mediaType === "movie" &&
        /\b(full\s*(?:hindi|english|hd)?\s*movie|web[\s._-]?dl|webrip|bluray|1080p|720p|dual\s*audio)\b/i.test(vTitle);
      if (mediaType === "tv" && !hasExactYear) {
        // Generic 1-word TV titles like "FROM" without release year match are too ambiguous on Dailymotion
        return -1;
      }
      if (mediaType === "movie" && !hasExactYear && !hasMovieReleaseTag) {
        return -1;
      }
    }
  } else if (reqTokens.length === 2) {
    // 2-word titles like "Home Alone" must NOT match "Home Not Alone" (extra word alters meaning)
    if (extraHeadTokens.length > 0) return -1;
  } else if (extraHeadTokens.length > 2) {
    return -1;
  }
  const SPOOF_EXTRA_WORDS = new Set([
    "not", "no", "never", "fake", "parody", "spoof", "memes", "meme",
    "discord", "exposed", "roast", "controversy", "podcast", "bouncer", "pakistan",
  ]);
  if (extraHeadTokens.some((t) => SPOOF_EXTRA_WORDS.has(t))) {
    return -1;
  }

  // Reject wrong sequel (e.g. searching "KGF" matching "KGF 3")
  const allVidTokens = tokenize(vTitle);
  const allVidSet = new Set(allVidTokens);
  for (const sq of SEQUEL_TOKENS) {
    if (headSet.has(sq) && !reqSet.has(sq)) {
      return -1;
    }
  }
  for (const t of reqTokens) {
    if (/^\d+$/.test(t) && !allVidSet.has(t)) return -1;
  }

  const foundYears = extractYears(vTitle);
  if (year && foundYears.length > 0 && !foundYears.some((y) => Math.abs(y - year) <= 1)) {
    return -1;
  }

  const normHead = normalizeText(headText);
  let score = Math.round(coverage * 100) - extraHeadTokens.length * 18;
  if (normHead === normReq) score += 30;
  if (year && foundYears.some((y) => Math.abs(y - year) <= 1)) score += 25;
  const langs = detectLanguages(vTitle);
  if (langs.includes("Hindi") && langs.includes("English")) score += 60;
  else if (langs.includes("Hindi")) score += 45;
  if (/\bfull\s*(?:hindi|english|hd)?\s*movie\b/i.test(vTitle)) score += 25;
  if (/\b(1080p|720p|hd)\b/i.test(vTitle)) score += 15;
  return score;
}

async function searchDailymotion(query, minMinutes, signal) {
  const qs = new URLSearchParams({
    search: query,
    fields: "id,title,duration,language",
    longer_than: String(minMinutes),
    limit: "12",
  });
  const res = await fetch(`${DM_SEARCH_API}?${qs.toString()}`, {
    headers: { "User-Agent": DM_UA, Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data?.list) ? data.list : [];
}

async function extractDirectHls(videoId, signal) {
  if (!/^[A-Za-z0-9]{4,16}$/.test(String(videoId || ""))) return null;
  const res = await fetch(`${DM_META_API}/${encodeURIComponent(videoId)}`, {
    headers: { "User-Agent": DM_UA, Accept: "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
  });
  if (!res.ok) return null;
  const meta = await res.json();
  if (meta?.error || meta?.protected_delivery === true) return null;

  const autoList = Array.isArray(meta?.qualities?.auto) ? meta.qualities.auto : [];
  const m3u8Entry = autoList.find(
    (q) =>
      typeof q?.url === "string" &&
      /^https:\/\/[a-z0-9.-]*dailymotion\.com\//i.test(q.url) &&
      (q.type === "application/x-mpegURL" || q.url.includes(".m3u8"))
  );
  if (!m3u8Entry?.url) return null;

  // Live-verify the HLS playlist returns valid #EXTM3U
  const check = await fetch(m3u8Entry.url, {
    headers: { "User-Agent": DM_UA },
    signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
  });
  if (!check.ok) return null;
  const txt = await check.text();
  if (!txt.trimStart().startsWith("#EXTM3U")) return null;

  const maxResMatch = [...txt.matchAll(/RESOLUTION=\d+x(\d+)/gi)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n));
  const bestHeight = maxResMatch.length > 0 ? Math.max(...maxResMatch) : 720;
  const quality =
    bestHeight >= 1080 ? "1080p" : bestHeight >= 720 ? "720p" : bestHeight >= 480 ? "480p" : "Auto HD";

  return {
    url: m3u8Entry.url,
    quality,
    durationSec: Number(meta?.duration || 0) || 0,
  };
}

export async function resolveDailymotionSources({
  title = "",
  originalTitle = "",
  year = null,
  runtimeSec = 0,
  mediaType = "movie",
  season = 0,
  episode = 0,
} = {}) {
  const cleanTitle = String(title || originalTitle || "").trim();
  if (!cleanTitle || cleanTitle.length < 2) return [];

  const cacheKey = `${mediaType}:${cleanTitle.toLowerCase()}:${year || ""}:${season}:${episode}`;
  const cached = DM_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.sources;
  }

  const abort = new AbortController();
  const overallTimer = setTimeout(() => abort.abort(), 7500);

  try {
    const minMinutes = mediaType === "tv" ? 15 : 45;
    const epPad = String(episode).padStart(2, "0");
    const queries =
      mediaType === "tv" && season > 0 && episode > 0
        ? season === 1
          ? [
              `${cleanTitle} EP ${epPad}`,
              `${cleanTitle} season ${season} episode ${episode}`,
              `${cleanTitle} S${String(season).padStart(2, "0")}E${epPad}`,
            ]
          : [
              `${cleanTitle} season ${season} episode ${episode}`,
              `${cleanTitle} S${String(season).padStart(2, "0")}E${epPad}`,
            ]
        : [
            `${cleanTitle} ${year || ""} full movie hindi`.trim(),
            `${cleanTitle} ${year || ""} full movie`.trim(),
          ];

    const searchResults = await Promise.all(
      queries.map((q) => searchDailymotion(q, minMinutes, abort.signal).catch(() => []))
    );

    const seenIds = new Set();
    const scored = [];
    for (const list of searchResults) {
      for (const v of list) {
        if (!v?.id || seenIds.has(v.id)) continue;
        seenIds.add(v.id);
        const score = scoreCandidate(v, {
          title: cleanTitle,
          year,
          mediaType,
          season,
          episode,
          runtimeSec,
        });
        if (score >= 80) {
          scored.push({ video: v, score });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const topCandidates = scored.slice(0, 3);
    const verified = [];

    for (const item of topCandidates) {
      if (abort.signal.aborted) break;
      const extracted = await extractDirectHls(item.video.id, abort.signal).catch(() => null);
      if (!extracted?.url) continue;
      const langs = detectLanguages(item.video.title);
      verified.push({
        id: `dailymotion-${item.video.id}`,
        provider: "Dailymotion",
        quality: extracted.quality,
        languages: langs,
        title: String(item.video.title || cleanTitle).slice(0, 140),
        description: `Direct HLS · Dailymotion CDN`,
        url: extracted.url,
        headers: {},
        contentType: "application/vnd.apple.mpegurl",
        _detectedFormat: "hls",
        _rangeSupported: true,
        _directPlay: true,
        _alive: true,
        verified: true,
        status: 200,
      });
      if (verified.length >= 2) break;
    }

    if (DM_CACHE.size > 400) {
      const firstKey = DM_CACHE.keys().next().value;
      if (firstKey) DM_CACHE.delete(firstKey);
    }
    DM_CACHE.set(cacheKey, {
      expiresAt: Date.now() + (verified.length ? DM_CACHE_TTL_MS : DM_MISS_TTL_MS),
      sources: verified,
    });
    if (verified.length > 0) {
      dmHealthState.lastSuccessAt = Date.now();
      dmHealthState.lastError = null;
    }
    return verified;
  } catch (err) {
    dmHealthState.lastError = String(err?.message || err);
    return [];
  } finally {
    clearTimeout(overallTimer);
  }
}

export async function checkDailymotionHealth() {
  const t0 = Date.now();
  try {
    const r = await fetch(`${DM_SEARCH_API}?search=movie&fields=id,title&limit=1`, {
      headers: { "User-Agent": DM_UA, Accept: "application/json" },
      signal: AbortSignal.timeout(4000),
    });
    const ok = r.ok;
    return {
      provider: "dailymotion",
      ok,
      status: ok ? "healthy" : "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastSuccessAt: dmHealthState.lastSuccessAt || null,
      lastError: ok ? null : dmHealthState.lastError || `http_${r.status}`,
    };
  } catch (err) {
    return {
      provider: "dailymotion",
      ok: false,
      status: "degraded",
      directCdn: true,
      latencyMs: Date.now() - t0,
      lastError: String(err?.message || err),
    };
  }
}
