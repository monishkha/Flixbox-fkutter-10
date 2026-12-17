"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.handleCatalogRoutes = handleCatalogRoutes;
exports.isBroadcastTvSerial = isBroadcastTvSerial;
exports.passesCatalogYearAndFameFilter = passesCatalogYearAndFameFilter;
exports.checkCatalogTmdbHealth = checkCatalogTmdbHealth;
const TMDB_KEY = process.env.TMDB_API_KEY || '';
const { handleAioStreamsCatalogRoute } = require("./aiostreams-catalog.cjs");
const TMDB_RELAY = String(process.env.TMDB_RELAY_URL || '').replace(/\/+$/, '');
const TMDB_BASE = String(process.env.TMDB_API_BASE_URL || 'https://api.themoviedb.org/3').replace(/\/+$/, '');
const SPORT_SCORE_BASE = 'https://sportscore.com';
// 15-मिनट इन-मेमोरी रैम कैश ताकि कैटलॉग लोड पर चाबियाँ सुरक्षित रहें
const memoryCache = {};
const MAX_MEMORY_CACHE_KEYS = 400;
function setMemoryCache(key, data) {
  const keys = Object.keys(memoryCache);
  if (keys.length >= MAX_MEMORY_CACHE_KEYS) {
    const now = Date.now();
    let pruned = 0;
    for (const k of keys) {
      if (!memoryCache[k] || memoryCache[k].expiry <= now) {
        delete memoryCache[k];
        pruned++;
      }
    }
    if (pruned === 0 && keys[0]) {
      delete memoryCache[keys[0]];
    }
  }
  memoryCache[key] = { data, expiry: Date.now() + CACHE_DURATION };
}
const CACHE_DURATION = 30 * 60 * 1000;
const REDIS_CATALOG_TTL_SEC = 60 * 60; // 1 hour persistent Redis cache
const fs = require("fs");
const path = require("path");
const os = require("os");
const DISK_CATALOG_CACHE_FILE = path.join(os.tmpdir(), "flixbox-catalog-warm-v2.json");
let diskSnapshotDirty = false;
let diskSnapshotTimer = null;

function loadDiskCatalogWarmCache() {
  try {
    if (!fs.existsSync(DISK_CATALOG_CACHE_FILE)) return;
    const raw = fs.readFileSync(DISK_CATALOG_CACHE_FILE, "utf8");
    if (!raw || raw.length < 4) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed)) {
      if (
        v &&
        typeof v === "object" &&
        Number(v.expiry || 0) > now &&
        v.data != null &&
        (!Array.isArray(v.data) || v.data.length > 0)
      ) {
        memoryCache[k] = { data: v.data, expiry: Number(v.expiry) };
      }
    }
  } catch {
    // ignore corrupt disk warm cache
  }
}

function scheduleDiskCatalogSave() {
  diskSnapshotDirty = true;
  if (diskSnapshotTimer) return;
  diskSnapshotTimer = setTimeout(() => {
    diskSnapshotTimer = null;
    if (!diskSnapshotDirty) return;
    diskSnapshotDirty = false;
    try {
      const now = Date.now();
      const out = {};
      let count = 0;
      for (const [k, v] of Object.entries(memoryCache)) {
        if (!v || Number(v.expiry || 0) <= now) continue;
        if (k.includes("/search")) continue;
        if (Array.isArray(v.data) && v.data.length === 0) continue;
        out[k] = v;
        if (++count >= 80) break;
      }
      fs.writeFileSync(DISK_CATALOG_CACHE_FILE, JSON.stringify(out), "utf8");
    } catch {
      // ignore disk cache write errors
    }
  }, 1500);
  if (typeof diskSnapshotTimer.unref === "function") {
    diskSnapshotTimer.unref();
  }
}

loadDiskCatalogWarmCache();
let _redisModPromise = null;
async function getCatalogRedis() {
  if (!_redisModPromise) {
    _redisModPromise = import("../redis.js").then((m) => m.redis).catch(() => null);
  }
  return _redisModPromise;
}
// TMDB TV season/episode metadata cache (6 hours).
const tvEpisodesCache = new Map();
const TV_EPISODES_CACHE_TTL = 6 * 60 * 60 * 1000;



function isPornographicCatalogueItem(item) {
  const text = [
    item?.title, item?.name, item?.original_title,
    item?.overview, item?.tagline
  ].filter(Boolean).join(" ").toLowerCase();

  return /(?:\bporn(?:ographic)?\b|\bxxx\b|\bhentai\b|\bhardcore\s+porn\b|\badult\s+video\b|\bsex\s+video\b|\berotic\s+video\b|\bonlyfans\b|\bbrazzers\b|\bpornhub\b|\bxvideos\b|\bxnxx\b|\bredtube\b|\byouporn\b|\brule\s*34\b)/i.test(text);
}

const TV_SERIAL_GENRE_IDS = new Set([10766, 10767, 10763, 10764, 99, 10762]); // Soap, Talk, News, Reality, Documentary TV, Kids TV
// Only keep mainstream cinema languages in India (Hindi, Telugu, Tamil, Malayalam, Kannada)
const ALLOWED_INDIAN_LANG_SET = new Set(["hi", "te", "ta", "ml", "kn"]);
// Explicitly block regional filler languages (Gujarati, Bengali, Marathi, Marwadi/Rajasthani, Punjabi, Bhojpuri, Odia, Assamese, Urdu, etc.)
const BLOCKED_REGIONAL_LANG_SET = new Set([
  "gu", "bn", "mr", "pa", "or", "as", "ur", "ne", "si", "sd", "bho", "raj", "mai", "mni", "ks"
]);

const TV_SERIAL_TITLE_RE =
  /(?:\bc\.?\s*i\.?\s*d\.?\b|cid\s*2\b|bhabh?iji\s+ghar\s+par|ta+rak\s+mehta|tmkoc\b|anupama+|kundali\s+bhagya|kumkum\s+bhagya|bhagya\s+lakshmi|yeh?\s*risht?a\s+kya\s+keh?l?ata|pya+r\s+ka\s+pehla\s+naam|radha\s+mohan|titlie\b|aashiqana\b|crime\s+patrol|savdhaan\s+india|kapil\s+sharma|kaun\s+banega\s+crorepati|\bkbc\b|bigg\s+boss|indian\s+idol|super\s+dancer|jhalak\s+dikhh?la|khatron\s+ke\s+khiladi|laughter\s+chefs|happu\s+ki\s+ultan\s+paltan|pushpa\s+impossible|wagle\s+ki\s+duniya|tenali\s+rama|aladdin[\s:-]+naam\s+toh\s+suna|baal\s*veer|balveer\b|adaalat|pavitra\s+rishta|jodha\s*(?:&|and)?\s*akbar|qubool\s+hai|jamai\s+raja|jamai\s+no\.?\s*1|tujhse\s+hai\s+raabta|balika\s+vadhu|kasautii?\s+zindagii?|gh?um\s+hai\s+kisikey|radha\s*krishn|devon\s+ke\s+dev|mahadev\b|mahabharat|ramayan|sh?rimad\s+ramayan|bade\s+achhe\s+lagte|kuch\s+rang\s+pya+r\s+ke|ek\s+du+je\s+ke\s+vaaste|ek\s+hazaaron\s+mein|yeh\s+un\s+dinon\s+ki\s+baat|geet\s+hui\s+sabse\s+parayi|saath\s+nibhaana\s+saathiya|sasural\s+simar|motu\s+patlu|chhota\s+bheem|little\s+singham|vir\s+the\s+robot|pakdam\s+pakdai|gattu\s+battu|shaka\s+laka\s+boom|kya\s+haal.*paanchal|ganga\s+mai\s+ki\s+betiyan|kaise\s+mujhe\s+tum\s+mil|guddan[\s:-]+tumse\s+na\s+ho|yehh?\s+jadu\s+hai\s+jinn|baa\s+bahoo\s+aur\s+baby|jassi\s+jaissi\s+koi\s+nahin|diya\s+aur\s+baati|yeh?\s+hai\s+mohabbatein|yeh?\s+hai\s+chahatein|sa\s+re\s+ga\s+ma\s+pa|dance\s+india\s+dance|splitsvilla|mtv\s+roadies|masterchef\s+india|shark\s+tank\s+india|india'?s\s+got\s+talent|superstar\s+singer|comedy\s+nights|jeena\s+isi\s+ka\s+naam|great\s+emperor\s+ashoka|maharana\s+pratap|queen\s+of\s+jhansi|ek\s+mahanayak|kasam[\s:-]+tere\s+pyaar|kasamh\s+se|naagin\b|imlie\b|pandya\s+store|udaariyaan|parineetii|patiala\s+babes|beyhadh|mere\s+dad\s+ki\s+dulhan|katha\s+ankahee|barsatein|kyunki\s+saas|kahaani\s+ghar\s+ghar|shaktimaan|son\s+pari|shararat|sarabhai\s+vs\s+sarabhai|lapataganj|chidiya\s+ghar|maddam\s+sir|jijaji\s+chhat|may\s+i\s+come\s+in\s+madam|sajan\s+re\s+jhoot|badi\s+door\s+se\s+aaye|tera\s+yaar\s+hoon\s+main|aahat\b|fear\s+files|sankat\s+mochan|vighnaharta\s+ganesh|suryaputra\s+karn|chakravartin\s+ashoka|jhanak\b|mangal\s+lakshmi|shiv\s+shakti|udne\s+ki\s+aasha|teri\s+meri\s+doriyaan+|doree\b|megha\s+barsenge|suhaagan\b|vasudha\b|jagriti\b|suman\s+indori|rabb\s+se\s+hai\s+dua|mera\s+balam\s+thanedaar|mishri\b|aai\s+kuthe\s+kay\s+karte|vanshaj\b|dhruv\s+tara|dabangii|mehendi\s+wala\s+ghar|aangan\s+aapno\s+ka|kavya[\s:-]+ek\s+jazbaa|badall?\s+pe\s+paon|maati\s+se\s+bandhi|advocate\s+anjali|do\s+dooni\s+pyaar|iss\s+ishq\s+ka\s+rabb|deewaniyat\b|jaane\s+anjaane\s+hum|la[kx]sh?mi\s+niwas|ram\s+bhavan|tumm?\s+se\s+tumm?\s+tak|mann\s+(?:ati)?sundar|sindoor\s+ki\s+keemat|kaisa\s+hai\s+yeh\s+rishta|qayaamat\s+se\s+qayaamat|dharampatnii|junooniyatt|saavi\s+ki\s+savaari|sherdil\s+shergill|spy\s+bahu|choti\s+bahu|bahu\s+begum|bahu\s+hamari|saas\s+bahu|sapna\s+babul|bidaai\b|pratigya\b|uttaran\b|choti\s+sarrdaarni|barrister\s+babu|ishqbaaaz|shakti[\s:-]+astitva|thapki\b|swaragini|udaan\b|ishq\s+mein\s+marjawan|bepannaah|molkki|namak\s+issk|iss\s+pyaar\s+ko\s+kya\s+naam|comedy\s+circus|dance\s+plus|hunarbaaz|daily\s+soap|madhubala|rangrasiya|beintehaa|saraswatichandra|mere\s+sai|porus\b|chandragupta\s+maurya|hatim\b|khichdi\b|office\s+office|f\.?\s*i\.?\s*r\.?\b|hum\s+paanch|tu\s+tu\s+main\s+main|shriman\s+shrimati|dekh\s+bhai\s+dekh|kahiin\s+to\s+hoga|kavyanjali|kahin\s+kisi\s+roz|dulhann?\b|na\s+aana\s+is\s+des|hitler\s+didi|sapne\s+suhane|doli\s+armaano|ek\s+tha\s+raja|tashan-e-ishq|kaala\s+teeka|zindagi\s+ki\s+mehek|woh\s+apna\s+sa|piyaa\s+albela|ishq\s+subhan\s+allah|qurbaan\s+hua|apna\s+time\s+bhi|rishton\s+ka\s+manjha|mithai\b|main\s+hoon\s+aprajita|neerja\b|jubilee\s+talkies|pukaar\s+dil\s+se|man\s+vs\.?\s*wild|bear\s+grylls|running\s+wild|you\s+vs\.?\s*wild|born\s+survivor|dual\s+survival|naked\s+and\s+afraid|ancient\s+aliens|gold\s+rush|deadliest\s+catch|mythbusters|how\s+it'?s\s+made|salvage\s+hunters|pawn\s+stars|storage\s+wars|river\s+monsters|expedition\s+unknown|dirty\s+jobs|fast\s+n'?\s*loud|wheeler\s+dealers|bizarre\s+foods|ed\s+stafford|wild\s+frank|\bcuriosity\b)/i;

const BLOCKED_FACTUAL_NETWORK_RE =
  /\b(discovery|animal\s+planet|tlc|science\s+channel|history|national\s+geographic|nat\s*geo|travel\s+channel|hgtv|food\s+network|investigation\s+discovery|star\s*plus|starplus|colors(?:\s*tv|\s*rishtey|\s*marathi|\s*bangla|\s*kannada)?|zee\s*(?:tv|marathi|bangla|telugu|tamil|anmol)|zeetv|sony\s*(?:entertainment\s+television|sab|pal|tv)|sab\s*tv|set\s*india|dangal(?:\s*tv)?|star\s*(?:bharat|utsav|vijay|maa|jalsha|pravah)|life\s*ok|&tv|andtv|sun\s*tv|asianet|dd\s*national|doordarshan|sahara\s*one|shemaroo\s*umang|ishara\s*tv|big\s*magic)\b/i;

const TV_SERIAL_OVERVIEW_RE =
  /\b(daily\s+soap|soap\s+opera|indian\s+television\s+(?:series|drama|show)|hindi\s+television|aired\s+on\s+(?:star|zee|sony|colors|sab)|broadcast\s+on\s+(?:star|zee|sony|colors|sab)|star\s*plus|starplus|zee\s*tv|zeetv|colors\s*tv|sony\s*entertainment\s*television|sony\s*sab|sab\s*tv|star\s*bharat|&tv|dangal\s*tv|dd\s*national|doordarshan|reality\s+(?:tv\s+)?show|quiz\s+show|game\s+show|singing\s+reality|dance\s+reality|cookery\s+show|saas[\s-]+bahu|tv\s+serial)\b/i;

function extractGenreIds(item) {
  const out = [];
  if (Array.isArray(item?.genre_ids)) {
    for (const id of item.genre_ids) {
      const n = Number(id);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  if (Array.isArray(item?.genres)) {
    for (const g of item.genres) {
      const n = Number(typeof g === "object" && g !== null ? g.id : g);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

const BLOCKED_FACTUAL_SPECIAL_RE =
  /(?:man\s+vs\.?\s*wild|bear\s+grylls|running\s+wild|you\s+vs\.?\s*wild|ranveer\s+vs\.?\s*wild|born\s+survivor|dual\s+survival|naked\s+and\s+afraid|ancient\s+aliens)/i;

function isBroadcastTvSerial(item) {
  if (!item || typeof item !== "object") return false;

  const titleText = [item.title, item.name, item.original_name, item.original_title]
    .filter(Boolean)
    .join(" ");
  if (titleText && /\bindia'?s\s+got\s+latent\b/i.test(titleText)) {
    return false;
  }
  if (titleText && BLOCKED_FACTUAL_SPECIAL_RE.test(titleText)) {
    return true;
  }

  const rawType = String(item.media_type || item.type || "").toLowerCase();
  const isTv =
    rawType === "tv" ||
    rawType === "series" ||
    Boolean(item.first_air_date && !item.release_date);
  if (!isTv) return false;

  const genreIds = extractGenreIds(item);
  if (genreIds.some(id => TV_SERIAL_GENRE_IDS.has(id))) {
    return true;
  }

  if (titleText && TV_SERIAL_TITLE_RE.test(titleText)) {
    return true;
  }

  const overviewText = String(item.overview || "");
  if (overviewText && TV_SERIAL_OVERVIEW_RE.test(overviewText)) {
    return true;
  }

  if (Array.isArray(item.networks)) {
    const netNames = item.networks
      .map(n => (typeof n === "object" && n !== null ? n.name : n))
      .filter(Boolean)
      .join(" ");
    if (netNames && BLOCKED_FACTUAL_NETWORK_RE.test(netNames)) {
      return true;
    }
  }

  const origLang = String(item.original_language || "").toLowerCase();
  if (BLOCKED_REGIONAL_LANG_SET.has(origLang)) {
    return true;
  }
  const countries = Array.isArray(item.origin_country)
    ? item.origin_country
    : Array.isArray(item.original_country)
      ? item.original_country
      : [];
  const isIndian = countries.includes("IN") || ALLOWED_INDIAN_LANG_SET.has(origLang);
  const isAnime = origLang === "ja" && genreIds.includes(16);

  const totalEps = Number(item.number_of_episodes || 0);
  const totalSeasons = Number(item.number_of_seasons || 0);
  const voteCount = Number(item.vote_count || 0);
  const voteAvg = Number(item.vote_average || 0);
  const hasWebSeriesGenre = genreIds.some(id => id === 80 || id === 9648 || id === 10759 || id === 10765);
  if (!isAnime) {
    // Daily TV serials & factual shows run dozens to thousands of episodes per season; OTT web series stay concise.
    if (isIndian && (totalEps >= 40 || (totalSeasons >= 1 && totalEps > 0 && totalEps / totalSeasons >= 18))) {
      return true;
    }
    // Indian Family-drama TV shows without Crime/Mystery/Action/Sci-Fi genres and low votes are almost always broadcast daily soaps
    if (isIndian && genreIds.includes(10751) && !hasWebSeriesGenre && voteCount < 45) {
      return true;
    }
    // Indian Drama-only shows with < 35 votes (without Crime/Action/Mystery/Sci-Fi/Comedy) are overwhelmingly StarPlus/ZeeTV/Colors/Sony daily serials
    if (isIndian && !hasWebSeriesGenre && !genreIds.includes(35) && voteCount < 35) {
      return true;
    }
    // Filter out obscure/low-rated Indian TV clutter that has no streams
    if (isIndian && (voteCount < 12 || (voteAvg > 0 && voteAvg < 5.6))) {
      return true;
    }
    if (totalEps >= 85) return true;
    if (totalSeasons >= 1 && totalEps > 0 && totalEps / totalSeasons >= 32) {
      return true;
    }
  }

  return false;
}

function passesCatalogYearAndFameFilter(item) {
  if (!item || typeof item !== "object") return false;

  const titleText = [item.title, item.name, item.original_name, item.original_title]
    .filter(Boolean)
    .join(" ");
  if (titleText && /\bindia'?s\s+got\s+latent\b/i.test(titleText)) {
    return true;
  }

  // Must have poster art so the app always looks like a clean, curated cinema app
  if (!item.poster_path && !item.backdrop_path) {
    return false;
  }

  const origLang = String(item.original_language || "").toLowerCase();
  // Strictly remove Gujarati, Bengali, Marathi, Marwadi, Punjabi, Bhojpuri, Odia, Assamese, Urdu, etc.
  if (BLOCKED_REGIONAL_LANG_SET.has(origLang)) {
    return false;
  }

  const rawType = String(item.media_type || item.type || "").toLowerCase();
  const isTv =
    rawType === "tv" ||
    rawType === "series" ||
    Boolean(item.first_air_date && !item.release_date);

  const dateStr = String(
    isTv
      ? (item.first_air_date || item.air_date || item.year || "")
      : (item.release_date || item.year || "")
  ).trim();

  const yearMatch = dateStr.match(/^(\d{4})/);
  const year = yearMatch ? Number(yearMatch[1]) : Number(item.year || 0);
  if (!Number.isFinite(year) || year <= 0) {
    return false;
  }

  // Strictly hide all pre-2000 titles everywhere
  if (year < 2000) {
    return false;
  }

  const voteAvg = Number(item.vote_average || 0);
  const voteCount = Number(item.vote_count || 0);
  const popularity = Number(item.popularity || 0);
  const countries = Array.isArray(item.origin_country)
    ? item.origin_country
    : Array.isArray(item.original_country)
      ? item.original_country
      : [];
  const isIndian = countries.includes("IN") || ALLOWED_INDIAN_LANG_SET.has(origLang);

  // If origin is India, ONLY allow Hindi, Telugu, Tamil, Malayalam, Kannada, or English
  if (countries.includes("IN") && origLang && !ALLOWED_INDIAN_LANG_SET.has(origLang) && origLang !== "en") {
    return false;
  }

  // 2000 - 2012: Keep ONLY well-rated / popular classics in India (widely playable & iconic!)
  if (year <= 2012) {
    if (isTv) {
      if (isIndian) {
        return voteAvg >= 7.0 && voteCount >= 20;
      }
      return voteAvg >= 7.4 && voteCount >= 200;
    }
    if (isIndian) {
      return voteAvg >= 6.5 && voteCount >= 45;
    }
    return voteAvg >= 7.0 && voteCount >= 450;
  }

  // 2013 - Present: Require real votes & rating so unplayable 0-vote / low-budget obscure junk never clogs the UI
  const releaseTs = /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? Date.parse(dateStr) : NaN;
  const isVeryRecent = Number.isFinite(releaseTs) && Date.now() - releaseTs <= 120 * 86400000;

  if (isIndian) {
    if (isTv) {
      return voteCount >= 12 && voteAvg >= 5.8;
    }
    if (isVeryRecent) {
      return voteCount >= 8 && voteAvg >= 5.2 && popularity >= 6;
    }
    return voteCount >= 15 && voteAvg >= 5.2;
  }

  // Non-Indian / Global titles: keep English blockbusters + iconic global hits (Squid Game, Money Heist, Dark, Anime)
  const isEnglish = origLang === "en";
  if (!isEnglish) {
    // Non-English foreign titles only if genuinely famous & high-rated (so random foreign filler never appears)
    return voteCount >= 180 && voteAvg >= 7.0;
  }
  if (isTv) {
    return voteCount >= 60 && voteAvg >= 6.2;
  }
  if (isVeryRecent) {
    return voteCount >= 35 && voteAvg >= 5.5 && popularity >= 15;
  }
  return voteCount >= 120 && voteAvg >= 5.8;
}

async function applyCatalogMagnetVisibility(data, urlObj) {
    if (!Array.isArray(data)) return data;

    const path = urlObj.pathname;
    const brand = String(urlObj.searchParams.get("brand") || "").toLowerCase();
    const isSearchRoute = path === "/api/catalog/search" || path === "/api/search" || path.includes("/search");

    const shouldFilter =
        path === "/api/catalog/new-releases" ||
        path === "/api/catalog/future-releases" ||
        path === "/api/catalog/category" ||
        path === "/api/catalog/related" ||
        path === "/api/catalog/search" ||
        path === "/api/catalog" ||
        path === "/api/search" ||
        path.includes("/trending") ||
        (path.includes("/search") && path !== "/api/catalog/desiflix-catalog");

    if (!shouldFilter) return data;

    const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).format(new Date());

    const filtered = data.filter(item => {
        if (isPornographicCatalogueItem(item)) return false;

        // Enforce TV serial ban & 2005+ / 2005-2012 high-rated rules everywhere (categories, OTTs, related, AND search)
        if (path !== "/api/catalog/future-releases") {
            if (isBroadcastTvSerial(item, brand)) return false;
            if (!passesCatalogYearAndFameFilter(item)) return false;
        }

        const rawType = String(
            item?.media_type || item?.type || ""
        ).toLowerCase();

        const type = rawType === "series" ? "tv" : rawType;

        const date = type === "tv"
            ? String(item?.first_air_date || item?.air_date || "")
            : type === "movie"
                ? String(item?.release_date || "")
                : "";

        if (path === "/api/catalog/future-releases") {
            return /^\d{4}-\d{2}-\d{2}$/.test(date) && date > today;
        }

        return !/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= today;
    });

    return capCatalogResponse(filtered, urlObj);
}
function capCatalogResponse(data, urlObj) {
    // No global catalogue truncation; callers use page/limit pagination.
    return data;
}

function sendJson(res, status, value) {
    const isEmptyPayload =
        Array.isArray(value)
            ? value.length === 0
            : value && typeof value === 'object' && Array.isArray(value.data) && value.data.length === 0;
    const cacheControl =
        status >= 200 && status < 300 && !isEmptyPayload
            ? 'public, max-age=1800, stale-while-revalidate=3600'
            : 'no-store';
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cacheControl });
    res.end(JSON.stringify(value));
}
function yearOf(item) {
    return String(item?.release_date || item?.first_air_date || '').slice(0, 4);
}
function normalizeTmdb(item, forcedType) {
    if (!item)
        return null;
    const isTv = forcedType === 'tv' || item.media_type === 'tv' || !!item.first_air_date;
    return {
        id: Number(item.id),
        tmdb_id: Number(item.id),
        moviedb_id: Number(item.id),
        type: isTv ? 'series' : 'movie',
        media_type: isTv ? 'tv' : 'movie',
        title: item.title || item.name || 'Untitled',
        name: item.name || item.title || 'Untitled',
        overview: item.overview || '',
        poster_path: item.poster_path || '',
        backdrop_path: item.backdrop_path || '',
        release_date: item.release_date || '',
        first_air_date: item.first_air_date || '',
        year: yearOf(item),
        vote_average: item.vote_average ?? 0,
        adult: item.adult === true,
        vote_count: item.vote_count ?? 0,
        popularity: item.popularity ?? 0,
        genres: item.genres || (Array.isArray(item.genre_ids) ? item.genre_ids.map((id) => ({ id, name: String(id) })) : []),
        original_language: item.original_language || '',
        original_country: item.origin_country || [],
        ott: item.ott || '',
        ott_india_available: item.ott_india_available,
        ott_india_checked_at: item.ott_india_checked_at,
    };
}
const MAX_CONCURRENT_TMDB = 12;
let activeTmdbRequests = 0;
const tmdbWaitQueue = [];
const tmdbInflightRequests = new Map();
const inflightCatalogRequests = new Map();

function acquireTmdbSlot() {
    if (activeTmdbRequests < MAX_CONCURRENT_TMDB) {
        activeTmdbRequests++;
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        tmdbWaitQueue.push(() => {
            activeTmdbRequests++;
            resolve();
        });
    });
}

function releaseTmdbSlot() {
    activeTmdbRequests = Math.max(0, activeTmdbRequests - 1);
    const next = tmdbWaitQueue.shift();
    if (next) next();
}

function isLikelyTmdbV4Token(rawKey) {
    const k = String(rawKey || '').trim();
    return k.length > 48 && (k.startsWith('eyJ') || k.includes('.'));
}

function buildTmdbCandidateUrls(path, params = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== '')
            query.set(key, String(value));
    }
    const relayUrl = String(process.env.TMDB_RELAY_URL || TMDB_RELAY || '').replace(/\/+$/, '');
    const apiKey = String(process.env.TMDB_API_KEY || TMDB_KEY || '').trim();
    const cleanPath = path.replace(/^\/3/, '');
    const candidates = [];
    if (relayUrl) {
        const sep = relayUrl.includes('?') ? '&' : '?';
        const qs = query.toString();
        candidates.push({
            kind: 'relay',
            url: qs ? `${relayUrl}${cleanPath}${sep}${qs}` : `${relayUrl}${cleanPath}`,
            headers: { Accept: 'application/json' },
        });
    }
    if (apiKey) {
        const qs = query.toString();
        if (isLikelyTmdbV4Token(apiKey)) {
            candidates.push({
                kind: 'direct_bearer',
                url: qs ? `${TMDB_BASE}${cleanPath}?${qs}` : `${TMDB_BASE}${cleanPath}`,
                headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
            });
        } else {
            const directQuery = new URLSearchParams(query);
            directQuery.set('api_key', apiKey);
            candidates.push({
                kind: 'direct',
                url: `${TMDB_BASE}${cleanPath}?${directQuery.toString()}`,
                headers: { Accept: 'application/json' },
            });
        }
    }
    return { candidates, queryKey: `${cleanPath}?${query.toString()}` };
}

function isInvalidTmdbPayload(payload) {
    if (!payload || typeof payload !== 'object') return true;
    if (payload.success === false) return true;
    if (typeof payload.error === 'string' && payload.error.trim() && !Array.isArray(payload.results)) return true;
    return false;
}

async function checkCatalogTmdbHealth() {
    const relayUrl = String(process.env.TMDB_RELAY_URL || TMDB_RELAY || '').replace(/\/+$/, '');
    const apiKey = String(process.env.TMDB_API_KEY || TMDB_KEY || '').trim();

    const probeEndpoint = async (label, url, extraHeaders = {}) => {
        const t0 = Date.now();
        try {
            const resp = await fetch(url, {
                headers: { Accept: 'application/json', ...extraHeaders },
                signal: AbortSignal.timeout(6500),
            });
            const body = await resp.json().catch(() => null);
            const invalid = isInvalidTmdbPayload(body);
            const resultsCount = Array.isArray(body?.results) ? body.results.length : 0;
            return {
                mode: label,
                configured: true,
                ok: resp.ok && !invalid && resultsCount > 0,
                status: resp.status,
                resultsCount,
                ms: Date.now() - t0,
                error: !resp.ok
                    ? `HTTP ${resp.status}${body?.status_message ? `: ${body.status_message}` : ''}`
                    : invalid
                        ? String(body?.status_message || body?.error || 'invalid_tmdb_payload')
                        : resultsCount === 0
                            ? 'empty_results'
                            : null,
            };
        } catch (err) {
            return {
                mode: label,
                configured: true,
                ok: false,
                status: 0,
                resultsCount: 0,
                ms: Date.now() - t0,
                error: String(err?.message || 'fetch_failed').slice(0, 140),
            };
        }
    };

    const probeQs = 'with_watch_providers=8&watch_region=US&page=1';
    const [relayResult, keyV3Result, keyBearerResult, cinemetaResult] = await Promise.all([
        relayUrl
            ? probeEndpoint('relay', `${relayUrl}/discover/movie${relayUrl.includes('?') ? '&' : '?'}${probeQs}`)
            : Promise.resolve({ mode: 'relay', configured: false, ok: false, status: 0, resultsCount: 0, ms: 0, error: 'not_configured' }),
        apiKey
            ? probeEndpoint('direct_key_v3', `${TMDB_BASE}/discover/movie?${probeQs}&api_key=${encodeURIComponent(apiKey)}`)
            : Promise.resolve({ mode: 'direct_key_v3', configured: false, ok: false, status: 0, resultsCount: 0, ms: 0, error: 'not_configured' }),
        apiKey && isLikelyTmdbV4Token(apiKey)
            ? probeEndpoint('direct_key_v4_bearer', `${TMDB_BASE}/discover/movie?${probeQs}`, { Authorization: `Bearer ${apiKey}` })
            : Promise.resolve(null),
        (async () => {
            const t0 = Date.now();
            try {
                const r = await fetch('https://v3-cinemeta.strem.io/catalog/movie/top.json', {
                    signal: AbortSignal.timeout(6500),
                    headers: { Accept: 'application/json' },
                });
                const j = await r.json().catch(() => null);
                const cnt = Array.isArray(j?.metas) ? j.metas.length : 0;
                return { ok: r.ok && cnt > 0, status: r.status, resultsCount: cnt, ms: Date.now() - t0 };
            } catch (err) {
                return { ok: false, status: 0, resultsCount: 0, ms: Date.now() - t0, error: String(err?.message || 'cinemeta_failed').slice(0, 120) };
            }
        })(),
    ]);

    const keyResult = (keyBearerResult && keyBearerResult.ok) ? keyBearerResult : keyV3Result;

    return {
        ok: Boolean(relayResult.ok || keyResult.ok || cinemetaResult.ok),
        tmdbRelay: relayResult,
        tmdbKey: keyResult,
        tmdbKeyFormat: apiKey ? (isLikelyTmdbV4Token(apiKey) ? 'v4_bearer' : 'v3_query_key') : 'none',
        cinemetaFallback: cinemetaResult,
    };
}

// Track candidates returning 401/403 so we don't waste 500ms retrying broken auth on every single request
const tmdbAuthFailUntil = new Map();

async function tmdb(path, params = {}) {
    const { candidates, queryKey } = buildTmdbCandidateUrls(path, params);
    if (!candidates.length) {
        throw new Error('TMDB credentials not configured');
    }

    const existing = tmdbInflightRequests.get(queryKey);
    if (existing) return existing;

    const promise = (async () => {
        let lastError;
        const now = Date.now();
        const activeCandidates = candidates.filter((c) => (tmdbAuthFailUntil.get(c.kind) || 0) <= now);
        const listToTry = activeCandidates.length > 0 ? activeCandidates : candidates;
        const hasFallback = listToTry.length > 1;
        const maxPasses = 2;
        const deadThisCall = new Set();
        for (let pass = 0; pass < maxPasses; pass++) {
            for (const candidate of listToTry) {
                if (deadThisCall.has(candidate.kind)) continue;
                await acquireTmdbSlot();
                try {
                    const timeoutMs = hasFallback && pass === 0 ? 4000 : 6500;
                    const response = await fetch(candidate.url, {
                        headers: candidate.headers || { Accept: 'application/json' },
                        signal: AbortSignal.timeout(timeoutMs),
                    });
                    if (response.status === 401 || response.status === 403) {
                        deadThisCall.add(candidate.kind);
                        tmdbAuthFailUntil.set(candidate.kind, Date.now() + 5 * 60 * 1000);
                        lastError = new Error(`TMDB ${candidate.kind} HTTP ${response.status}`);
                        continue;
                    }
                    if (!response.ok) {
                        lastError = new Error(`TMDB ${candidate.kind} HTTP ${response.status}`);
                        continue;
                    }
                    const json = await response.json();
                    if (isInvalidTmdbPayload(json)) {
                        lastError = new Error(`TMDB ${candidate.kind} invalid payload: ${json?.status_message || json?.error || 'unknown'}`);
                        continue;
                    }
                    return json;
                }
                catch (error) {
                    lastError = error;
                }
                finally {
                    releaseTmdbSlot();
                }
            }
            if (pass < maxPasses - 1) {
                await new Promise((r) => setTimeout(r, 200));
            }
        }
        throw lastError || new Error('TMDB request failed');
    })().finally(() => {
        tmdbInflightRequests.delete(queryKey);
    });

    tmdbInflightRequests.set(queryKey, promise);
    return promise;
}


async function getTmdbGenres(mediaType, common = {}) {
    const type = mediaType === "tv" || mediaType === "series" ? "tv" : "movie";
    const key = `tmdb-genres-v1:${type}:${common.region || "IN"}`;

    if (memoryCache[key] && memoryCache[key].expiry > Date.now()) {
        return memoryCache[key].data;
    }

    const response = await tmdb(`/genre/${type}/list`, {
        language: common.language || "en-IN"
    });

    const genres = (Array.isArray(response?.genres) ? response.genres : [])
        .filter(g => Number.isFinite(Number(g.id)) && String(g.name || "").trim())
        .map(g => ({
            id: `${type}-${Number(g.id)}`,
            genre_id: Number(g.id),
            type: type === "tv" ? "series" : "movie",
            media_type: type,
            name: String(g.name).trim(),
            label: String(g.name).trim()
        }));

    memoryCache[key] = {
        data: genres,
        expiry: Date.now() + CACHE_DURATION
    };

    return genres;
}

async function getTvSeasonEpisodeMetadata(tmdbId, common = {}) {
    const id = String(tmdbId || '').trim();
    if (!/^\d+$/.test(id)) return null;

    const cached = tvEpisodesCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.data;
    if (cached) tvEpisodesCache.delete(id);

    try {
        const show = await tmdb(`/tv/${id}`, common);
        const seasonList = Array.isArray(show?.seasons) ? show.seasons : [];
        const seasons = [];
        let totalEpisodes = 0;

        for (const seasonInfo of seasonList) {
            const seasonNumber = Number(seasonInfo?.season_number);
            if (!Number.isInteger(seasonNumber) || seasonNumber < 0) continue;

            try {
                const seasonData = await tmdb(`/tv/${id}/season/${seasonNumber}`, common);
                const episodes = (Array.isArray(seasonData?.episodes) ? seasonData.episodes : []).map(ep => ({
                    id: ep.id ?? null,
                    episode_number: ep.episode_number ?? null,
                    title: ep.name || '',
                    name: ep.name || '',
                    overview: ep.overview || '',
                    air_date: ep.air_date || '',
                    still_path: ep.still_path || '',
                    vote_average: Number(ep.vote_average) || 0,
                    runtime: ep.runtime ?? null
                }));

                totalEpisodes += episodes.length;
                seasons.push({
                    id: seasonData.id ?? seasonInfo.id ?? null,
                    season_number: seasonNumber,
                    name: seasonData.name || seasonInfo.name || '',
                    overview: seasonData.overview || seasonInfo.overview || '',
                    air_date: seasonData.air_date || seasonInfo.air_date || '',
                    poster_path: seasonData.poster_path || seasonInfo.poster_path || '',
                    episode_count: episodes.length,
                    episodes
                });
            } catch (error) {
                console.warn('[CATALOG EPISODES] Season fetch skipped:', id, seasonNumber, error?.message || '');
                seasons.push({
                    id: seasonInfo.id ?? null,
                    season_number: seasonNumber,
                    name: seasonInfo.name || '',
                    overview: seasonInfo.overview || '',
                    air_date: seasonInfo.air_date || '',
                    poster_path: seasonInfo.poster_path || '',
                    episode_count: Number(seasonInfo.episode_count) || 0,
                    episodes: []
                });
            }
        }

        const data = {
            number_of_seasons: Number(show?.number_of_seasons) || seasons.length,
            number_of_episodes: Number(show?.number_of_episodes) || totalEpisodes,
            seasons
        };
        tvEpisodesCache.set(id, { data, expiresAt: Date.now() + TV_EPISODES_CACHE_TTL });
        return data;
    } catch (error) {
        console.warn('[CATALOG EPISODES] TV metadata fetch skipped:', id, error?.message || '');
        return null;
    }
}

async function sportScoreMatches(sport, limit = 20) {
    const endpoint = `${SPORT_SCORE_BASE}?sport=${encodeURIComponent(sport)}&limit=${limit}`;
    const response = await fetch(endpoint, {
        signal: AbortSignal.timeout(15_000),
        headers: { Accept: 'application/json', 'User-Agent': 'Cinemovix/1.0' },
    });
    if (!response.ok)
        throw new Error(`SportScore ${sport} returned ${response.status}`);
    const data = await response.json();
    return Array.isArray(data?.matches) ? data.matches.map((match) => ({
        sport,
        home: match.home || '',
        away: match.away || '',
        home_logo: match.home_logo || '',
        away_logo: match.away_logo || '',
        home_score: match.home_score ?? null,
        away_score: match.away_score ?? null,
        status: match.status || '',
        status_text: match.status_text || '',
        time: match.time || '',
        competition: match.competition || '',
        competition_logo: match.competition_logo || '',
        url: match.url || '',
    })) : [];
}
async function getSportsCatalogue() {
    const sports = ['cricket', 'football', 'tennis', 'basketball'];
    const results = await Promise.all(sports.map(async (sport) => {
        try {
            return await sportScoreMatches(sport, 20);
        }
        catch (e) {
            return [];
        }
    }));
    const matches = results.flat();
    const isLive = (m) => {
        const s = String(m.status || '').toLowerCase();
        const t = String(m.status_text || '').toLowerCase();
        return s.includes('live') || m.status_text === 'Playing' || s.includes('playing') || t.includes('live');
    };
    const isFinished = (m) => {
        const s = String(m.status || '').toLowerCase();
        const t = String(m.status_text || '').toLowerCase();
        return s.includes('finished') || s.includes('ended') || s.includes('completed') || t.includes('finished') || t.includes('completed');
    };
    return {
        source: 'SportScore',
        updated: new Date().toISOString(),
        sports,
        live: matches.filter(isLive),
        upcoming: matches.filter((m) => !isLive(m) && !isFinished(m)),
        results: matches.filter(isFinished),
        matches,
    };
}
// TMDB watch-provider IDs for India. These filter catalogue metadata;
// actual playback availability must still be verified separately.
const providerIds = {
    netflix: "8",
    prime: "9|119|2100",
    primevideo: "9|119|2100",
    amazonprimevideo: "9|119|2100",
    amazonprime: "9|119|2100",
    zee5: "232",
    sonyliv: "237",
    jiohotstar: "2336|122",
    hotstar: "122|2336",
    appletv: "350",
    appletvplus: "350",
    apple: "350",
    aha: "532",
};
function normalizedBrand(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}
function providerAliases(value) {
    const brand = normalizedBrand(value);
    const aliases = {
        netflix: ["netflix"],
        prime: ["primevideo", "amazonprimevideo", "prime", "amazonprime"],
        primevideo: ["primevideo", "amazonprimevideo", "prime", "amazonprime"],
        amazonprime: ["primevideo", "amazonprimevideo", "prime", "amazonprime"],
        zee5: ["zee5", "zee"],
        sonyliv: ["sonyliv", "sony"],
        jiohotstar: ["jiohotstar", "hotstar", "disneyhotstar", "jiocinema", "jio"],
        hotstar: ["jiohotstar", "hotstar", "disneyhotstar", "jiocinema", "jio"],
        appletv: ["appletv", "appletvplus", "apple"],
        appletvplus: ["appletv", "appletvplus", "apple"],
        apple: ["appletv", "appletvplus", "apple"],
        aha: ["aha"]
    };
    return aliases[brand] || [brand];
}

async function readPersistentCatalogCache(cacheKey) {
    try {
        const r = await getCatalogRedis();
        if (!r) return null;
        const raw = await r.get(`flixbox:cat:${cacheKey}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) || (parsed && typeof parsed === "object") ? parsed : null;
    } catch {
        return null;
    }
}

async function writePersistentCatalogCache(cacheKey, payload) {
    try {
        const r = await getCatalogRedis();
        if (!r || payload == null) return;
        const raw = JSON.stringify(payload);
        if (raw.length > 750_000) return;
        await r.set(`flixbox:cat:${cacheKey}`, raw, { EX: REDIS_CATALOG_TTL_SEC });
    } catch {}
}

async function readSyncedCatalogRows({
  mediaType = null,
  query = "",
  brand = null,
  limit = 20,
  offset = 0,
  sortBy = "popularity",
  releaseSince = null,
  releaseUntil = null,
  languages = null,
  sortByRelease = false,
  magnetOnly = false
} = {}) {
  try {
    const normalized = normalizedBrand(brand || "all");
    const providerMap = {
      netflix: [8],
      prime: [9, 119, 2100],
      primevideo: [9, 119, 2100],
      amazonprime: [9, 119, 2100],
      amazonprimevideo: [9, 119, 2100],
      zee5: [232],
      sonyliv: [237],
      jiohotstar: [122, 2336],
      hotstar: [122, 2336],
      appletv: [350],
      appletvplus: [350],
      apple: [350],
      aha: [532]
    };

    const allIndiaProviders = [
      8, 9, 119, 2100, 232, 237, 122, 2336, 350, 532
    ];

    const requestedLimit = Math.max(1, Math.min(50, Number(limit) || 20));
    const requestedOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const pageSize = 20;
    const firstPage = Math.floor(requestedOffset / pageSize) + 1;
    const initialSkip = requestedOffset % pageSize;
    const wanted = requestedLimit + initialSkip;

    const types = mediaType === "movie" || mediaType === "tv"
      ? [mediaType]
      : ["movie", "tv"];

    let collected = [];

    const sort = sortBy === "rating"
      ? "vote_average.desc"
      : sortBy === "upcoming"
        ? "primary_release_date.asc"
        : sortBy === "release" || sortByRelease
          ? "primary_release_date.desc"
          : "popularity.desc";

    const cleanQuery = query ? String(query).trim() : "";

    const fetchForType = async (type) => {
      let page = firstPage;
      let typeResults = [];

      // Fast search: fetch page 1 first (max 2 pages only if page 1 had < 8 matching hits)
      const maxPage = cleanQuery ? firstPage + 1 : firstPage + 12;

      while (typeResults.length < wanted && page <= Math.min(500, maxPage)) {
        const params = {
          page,
          include_adult: false,
          language: "en-US"
        };

        let path;

        if (cleanQuery) {
          path = "/search/" + type;
          params.query = cleanQuery;
        } else {
          path = "/discover/" + type;
          params.sort_by = type === "tv" && sort.includes("release")
            ? sort.replace("primary_release_date", "first_air_date")
            : sort;
          params.watch_region = "IN";
          params.with_watch_monetization_types = "flatrate|rent|buy|free|ads";

          if (normalized === "none") {
            params.without_watch_providers = allIndiaProviders.join("|");
          } else if (normalized !== "all") {
            const ids = providerMap[normalized];
            if (!ids) throw new Error("Unsupported OTT brand: " + brand);
            params.with_watch_providers = ids.join("|");
          }

          if (Array.isArray(languages) && languages.length) {
            params.with_original_language = languages.join("|");
          }

          if (releaseSince) {
            params[type === "tv" ? "first_air_date.gte" : "primary_release_date.gte"] = releaseSince;
          } else if (type === "movie" && sortBy === "rating") {
            params["primary_release_date.gte"] = "2000-01-01";
            params["vote_average.gte"] = 7.0;
            params["vote_count.gte"] = 180;
          } else {
            params[type === "tv" ? "first_air_date.gte" : "primary_release_date.gte"] = "2000-01-01";
          }

          if (type === "tv") {
            params.without_genres = "10766,10767,10763,10764,99,10762";
          }

          if (releaseUntil) {
            params[type === "tv" ? "first_air_date.lte" : "primary_release_date.lte"] = releaseUntil;
          }
        }

        const response = await tmdb(path, params);
        const results = Array.isArray(response?.results) ? response.results : [];

        if (!results.length) break;

        let filtered = results.filter(item => {
          if (!item || item.adult === true) return false;
          if (isPornographicCatalogueItem(item)) return false;
          const typed = item.media_type ? item : { ...item, media_type: type };
          if (isBroadcastTvSerial(typed, normalized)) return false;
          if (!passesCatalogYearAndFameFilter(typed)) return false;
          return true;
        });

        if (cleanQuery && normalized !== "all") {
          const providerIds = normalized === "none"
            ? allIndiaProviders
            : providerMap[normalized];

          if (!providerIds) throw new Error("Unsupported OTT brand: " + brand);

          const checks = await Promise.all(filtered.map(async item => {
            try {
              const watch = await tmdb(
                "/" + type + "/" + item.id + "/watch/providers",
                {}
              );
              const india = watch?.results?.IN || {};
              const providers = [
                ...(india.flatrate || []),
                ...(india.rent || []),
                ...(india.buy || []),
                ...(india.free || []),
                ...(india.ads || [])
              ];
              const hasProvider = providers.some(provider =>
                providerIds.includes(Number(provider.provider_id))
              );

              return normalized === "none" ? !hasProvider : hasProvider;
            } catch {
              return false;
            }
          }));

          filtered = filtered.filter((item, index) => checks[index]);
        }

        if (Array.isArray(languages) && languages.length) {
          const allowed = new Set(languages.map(value => String(value).toLowerCase()));
          filtered = filtered.filter(item =>
            allowed.has(String(item.original_language || "").toLowerCase())
          );
        }

        typeResults.push(...filtered.map(item => (item.media_type ? item : { ...item, media_type: type })));
        page++;

        // For search, stop immediately after page 1 once we already have solid hits (cuts latency in half!)
        if (cleanQuery && typeResults.length >= 8) break;
        if (results.length < pageSize) break;
      }

      return typeResults;
    };

    // Run movie + tv queries in PARALLEL instead of sequentially!
    const perTypeLists = await Promise.all(types.map(fetchForType));
    for (const list of perTypeLists) {
      collected.push(...list);
    }

    if (cleanQuery) {
      const qLow = cleanQuery.toLowerCase();
      const titleRelevance = (item) => {
        const t = String(item.title || item.name || "").trim().toLowerCase();
        if (t === qLow) return 10000;
        if (t.startsWith(qLow)) return 4000;
        if (t.includes(qLow)) return 1500;
        return 0;
      };
      collected.sort((a, b) => {
        const rDiff = titleRelevance(b) - titleRelevance(a);
        if (rDiff !== 0) return rDiff;
        const popDiff = (Number(b.popularity) || 0) - (Number(a.popularity) || 0);
        if (Math.abs(popDiff) > 5) return popDiff;
        return (Number(b.vote_count) || 0) - (Number(a.vote_count) || 0);
      });
    } else if (types.length > 1) {
      collected.sort((a, b) => {
        const av = Number(a.popularity || 0);
        const bv = Number(b.popularity || 0);
        return bv - av;
      });
    }

    return collected
      .slice(initialSkip, initialSkip + requestedLimit)
      .map(item => normalizeTmdb(item, item.media_type || (types.length === 1 ? types[0] : null)));
  } catch (error) {
    console.warn(
      "[CATALOG TMDB] Direct lookup failed:",
      error?.message || "unknown error"
    );
    throw error;
  }
}

// CATALOG_API_METADATA_MERGE_V1
// Enrich the API response only. This helper never writes metadata to PostgreSQL.
async function enrichCatalogMetadataFromApis(items, common) {
    if (!Array.isArray(items) || !items.length) return items || [];

    const enrichOne = async (item) => {
        const id = String(item?.id || "");
        const type = String(item?.media_type || item?.type || "").toLowerCase();
        if (!/^\d+$/.test(id) || !["movie", "tv"].includes(type)) return item;

        const missing = (v) =>
            v == null ||
            v === "" ||
            (typeof v === "number" && v === 0) ||
            (Array.isArray(v) && v.length === 0);

        const dateKey = type === "tv" ? "first_air_date" : "release_date";
        const needsMetadata = [
            "overview", "poster_path", dateKey
        ].some((key) => missing(item[key]));

        if (!needsMetadata) return item;

        let details = null;
        let normalized = null;

        try {
            details = await tmdb(
                type === "tv" ? `/tv/${id}` : `/movie/${id}`,
                common
            );
            if (details && typeof details === "object") {
                normalized = normalizeTmdb(details, type);
            }
        } catch (e) {
            console.warn("[CATALOG META] TMDB enrichment skipped:", id, e?.message || "");
        }

        const result = { ...item };

        // Existing DB values win. TMDB fills only missing fields.
        if (normalized) {
            const fields = [
                "overview", "poster_path", "backdrop_path",
                "release_date", "first_air_date", "year",
                "vote_average", "vote_count", "popularity",
                "genres", "original_language", "original_country",
                "poster", "backdrop", "imdb_id"
            ];

            for (const key of fields) {
                if (missing(result[key]) && !missing(normalized[key])) {
                    result[key] = normalized[key];
                }
            }
        }

        let imdbId = String(
            details?.imdb_id || result?.imdb_id || ""
        ).trim();

        if (!imdbId && type === "tv") {
            try {
                const external = await tmdb(`/tv/${id}/external_ids`, common);
                imdbId = String(external?.imdb_id || "").trim();
            } catch (_) {}
        }

        // Cinemeta is a secondary source for missing response metadata.
        if (imdbId && [
            "overview", "poster_path", "backdrop_path",
            "release_date", "first_air_date", "genres"
        ].some((key) => missing(result[key]))) {
            try {
                const metaType = type === "tv" ? "series" : "movie";
                const response = await fetch(
                    `${catalogCinemetaBase}/meta/${metaType}/${encodeURIComponent(imdbId)}.json`,
                    { signal: AbortSignal.timeout(2000) }
                );

                if (response.ok) {
                    const payload = await response.json();
                    const meta = payload?.meta || {};

                    const fill = (key, value) => {
                        if (missing(result[key]) && !missing(value)) {
                            result[key] = value;
                        }
                    };

                    fill("overview", meta.description);
                    fill("poster_path", meta.poster);
                    fill("backdrop_path", meta.background);
                    fill("genres", meta.genres);

                    const release = String(meta.releaseInfo || "").slice(0, 10);
                    if (/^\d{4}(-\d{2}-\d{2})?$/.test(release)) {
                        if (type === "tv") fill("first_air_date", release);
                        else fill("release_date", release);
                        fill("year", Number(release.slice(0, 4)));
                    }

                    fill("imdb_id", meta.imdb_id || imdbId);
                    if (missing(result.vote_average)) {
                        const rating = Number(meta.imdbRating);
                        if (Number.isFinite(rating) && rating > 0 && rating <= 10) {
                            result.vote_average = rating;
                        }
                    }
                }
            } catch (e) {
                if (e?.name !== "TimeoutError" && e?.name !== "AbortError") console.warn("[CATALOG META] Cinemeta enrichment skipped:", id, e?.message || "");
            }
        }

        // Embed seasons and episodes in the same series catalogue response.
        // Movies are deliberately left unchanged.
        if (type === 'tv') {
            const episodeMetadata = await getTvSeasonEpisodeMetadata(id, common);
            if (episodeMetadata) Object.assign(result, episodeMetadata);
        }

        return result;
    };

    // Bound concurrency to avoid a burst of metadata API requests.
    const output = [];
    for (let i = 0; i < items.length; i += 6) {
        const batch = await Promise.all(
            items.slice(i, i + 6).map(async (item) => {
                try {
                    return await enrichOne(item);
                } catch (_) {
                    return item;
                }
            })
        );
        output.push(...batch);
    }
    return output;
}


// CATALOG_DB_ONLY_ALL_ROUTES_V1
async function enforceDbCatalogEligibility(data) {
  if (!Array.isArray(data)) return [];
  return data.filter(item => item && item.adult !== true);
}

// CATALOG_RATING_RULES_V2
const catalogRatingMemory = new Map();
const catalogRatingCutoffYears = 2;
const catalogCinemetaBase = String(
  process.env.CINEMETA_BASE_URL || "https://v3-cinemeta.strem.io"
).replace(/\/+$/, "");

function catalogValidRating(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 && n <= 10 ? n : null;
}

function catalogDate(item) {
  const d = String(item?.release_date || item?.first_air_date || "");
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : "";
}

function catalogCutoff() {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - catalogRatingCutoffYears);
  return d.toISOString().slice(0, 10);
}

async function catalogCinemetaRating(type, imdbId) {
  if (!/^tt\d+$/i.test(String(imdbId || ""))) return null;
  const key = `imdb:${type}:${imdbId}`;
  if (catalogRatingMemory.has(key)) return catalogRatingMemory.get(key);

  let rating = null;
  try {
    const kind = type === "tv" ? "series" : "movie";
    const response = await fetch(
      `${catalogCinemetaBase}/meta/${kind}/${encodeURIComponent(imdbId)}.json`,
      {
        signal: AbortSignal.timeout(2000),
        headers: { Accept: "application/json", "User-Agent": "Cinemovix/1.0" }
      }
    );
    if (response.ok) {
      const payload = await response.json();
      rating = catalogValidRating(
        payload?.meta?.imdbRating ?? payload?.imdbRating
      );
    }
  } catch (e) {
    if (e?.name !== "TimeoutError" && e?.name !== "AbortError") console.warn("[CATALOG RATING] Cinemeta lookup failed:", e?.message || e);
  }

  catalogRatingMemory.set(key, rating);
  return rating;
}

async function catalogExternalImdbId(type, id) {
  const key = `external:${type}:${id}`;
  if (catalogRatingMemory.has(key)) return catalogRatingMemory.get(key);

  let imdbId = null;
  try {
    const path = type === "tv" ? `/tv/${id}/external_ids` : `/movie/${id}/external_ids`;
    const payload = await tmdb(path);
    if (/^tt\d+$/i.test(String(payload?.imdb_id || ""))) {
      imdbId = String(payload.imdb_id);
    }
  } catch (e) {
    console.warn("[CATALOG RATING] TMDB external ID lookup failed:", e?.message || e);
  }

  catalogRatingMemory.set(key, imdbId);
  return imdbId;
}

async function applyCatalogRatingRules(input) {
  if (!Array.isArray(input) || !input.length) return input;

  const cutoff = catalogCutoff();
  const candidates = input.filter(item =>
    item &&
    /^\d+$/.test(String(item.tmdb_id ?? item.id ?? "")) &&
    ["movie", "tv", "series"].includes(
      String(item.media_type || item.type || "").toLowerCase()
    )
  );

  if (!candidates.length) return input;

  const ratings = new Map();
  let cursor = 0;

  async function worker() {
    while (cursor < candidates.length) {
      const item = candidates[cursor++];
      const id = String(item.tmdb_id ?? item.id);
      const rawType = String(item.media_type || item.type || "").toLowerCase();
      const type = ["tv", "series"].includes(rawType) ? "tv" : "movie";
      const key = type + ":" + id;

      const release = catalogDate(item);
      if (release && release >= cutoff) continue;

      const tmdbRating = catalogValidRating(item.vote_average);
      let imdbRating = null;

      try {
        const imdbId = await catalogExternalImdbId(type, id);
        if (imdbId) {
          imdbRating = await catalogCinemetaRating(type, imdbId);
        }
      } catch (error) {
        console.warn("[CATALOG RATING] External rating lookup failed:", {
          tmdbId: id,
          type,
          error: String(error?.message || error).slice(0, 140)
        });
      }

      let finalRating = null;

      if (tmdbRating !== null && imdbRating !== null) {
        finalRating = (tmdbRating + imdbRating) / 2;
      } else if (tmdbRating !== null) {
        finalRating = tmdbRating;
      } else if (imdbRating !== null) {
        finalRating = imdbRating;
      }

      ratings.set(key, finalRating);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(4, candidates.length) }, () => worker())
  );

  const result = [];
  const seen = new Set();

  for (const item of input) {
    const id = String(item?.tmdb_id ?? item?.id ?? "");
    const rawType = String(item?.media_type || item?.type || "").toLowerCase();
    const type = ["tv", "series"].includes(rawType) ? "tv" : rawType;

    if (!/^\d+$/.test(id) || !["movie", "tv"].includes(type)) {
      result.push(item);
      continue;
    }

    if (item.adult === true) continue;

    const key = type + ":" + id;
    if (seen.has(key)) continue;

    const release = catalogDate(item);

    if (release && release >= cutoff) {
      seen.add(key);
      result.push(item);
      continue;
    }

    const finalRating = ratings.get(key);

    if (finalRating !== null && finalRating !== undefined && finalRating > 4.0) {
      seen.add(key);
      result.push({
        ...item,
        combined_rating: Number(finalRating.toFixed(2))
      });
    }
  }

  return result;
}

async function handleCatalogRoutes(req, res) {
    const urlObj = new URL(req.url || "", "http://" + req.headers.host);
    if (await handleAioStreamsCatalogRoute(req, res, urlObj)) return;
    const rawRegionParam = String(urlObj.searchParams.get("region") || "").trim().toUpperCase();
    const isWorldMode =
        rawRegionParam === "WORLD" ||
        rawRegionParam === "GLOBAL" ||
        rawRegionParam === "ALL" ||
        urlObj.searchParams.get("world") === "true" ||
        urlObj.searchParams.get("world") === "1" ||
        (!urlObj.searchParams.has("region") && urlObj.pathname === "/api/catalog/category");
    const requestedRegion = isWorldMode
        ? "WORLD"
        : String(
            rawRegionParam ||
            req.headers["cf-ipcountry"] ||
            req.headers["x-vercel-ip-country"] ||
            req.headers["cloudfront-viewer-country"] ||
            req.headers["x-country-code"] ||
            "IN"
        ).trim().toUpperCase();
    const region = isWorldMode
        ? "US"
        : (/^[A-Z]{2}$/.test(requestedRegion) && requestedRegion !== "XX" && requestedRegion !== "T1"
            ? requestedRegion
            : "IN");
    const cacheKey = "catalog-v28-cinema-2000|" + urlObj.pathname + urlObj.search + "|region=" + (isWorldMode ? "WORLD" : region);
    const serveCachedPayload = async (cachedPayload) => {
        let safeCachedData = cachedPayload;
        if (
            !urlObj.pathname.startsWith("/api/sports") &&
            urlObj.pathname !== "/api/catalog/categories"
        ) {
            safeCachedData = await enforceDbCatalogEligibility(safeCachedData);
        }
        safeCachedData = await applyCatalogMagnetVisibility(safeCachedData, urlObj);
        return sendJson(res, 200, safeCachedData);
    };

    if (memoryCache[cacheKey] && memoryCache[cacheKey].expiry > Date.now()) {
        return serveCachedPayload(memoryCache[cacheKey].data);
    }

    // Fast slice hit: if a small `limit` is requested and the full un-limited category list is already in RAM, serve immediately!
    if (urlObj.pathname === "/api/catalog/category" && urlObj.searchParams.has("limit")) {
        const fullUrl = new URL(urlObj.toString());
        const reqLim = Math.max(1, Math.min(50, Math.floor(Number(urlObj.searchParams.get("limit")) || 50)));
        fullUrl.searchParams.delete("limit");
        const fullCacheKey = "catalog-v28-cinema-2000|" + fullUrl.pathname + fullUrl.search + "|region=" + (isWorldMode ? "WORLD" : region);
        if (memoryCache[fullCacheKey] && memoryCache[fullCacheKey].expiry > Date.now() && Array.isArray(memoryCache[fullCacheKey].data) && memoryCache[fullCacheKey].data.length > 0) {
            return serveCachedPayload(memoryCache[fullCacheKey].data.slice(0, reqLim));
        }
    }

    const isSearchCacheSkip =
        urlObj.pathname === "/api/catalog/search" ||
        urlObj.pathname === "/api/search";
    if (!isSearchCacheSkip) {
        const redisHit = await readPersistentCatalogCache(cacheKey);
        if (redisHit !== null) {
            memoryCache[cacheKey] = {
                data: redisHit,
                expiry: Date.now() + CACHE_DURATION,
            };
            return serveCachedPayload(redisHit);
        }
    }

    const existingFlight = inflightCatalogRequests.get(cacheKey);
    if (existingFlight) {
        try {
            const sharedPayload = await existingFlight;
            if (sharedPayload != null) {
                return sendJson(res, 200, sharedPayload);
            }
            if (!res.headersSent) return false;
            return false;
        } catch {
            if (!res.headersSent) return false;
            return false;
        }
    }

    let resolveFlight;
    let rejectFlight;
    const flightPromise = new Promise((resolve, reject) => {
        resolveFlight = resolve;
        rejectFlight = reject;
    });
    inflightCatalogRequests.set(cacheKey, flightPromise);

    try {
        if (urlObj.pathname.startsWith("/api/sports")) {
            const sportsData = await getSportsCatalogue();
            memoryCache[cacheKey] = {
                data: sportsData,
                expiry: Date.now() + CACHE_DURATION,
            };
            resolveFlight(sportsData);
            return sendJson(res, 200, sportsData);
        }
        const common = isWorldMode
            ? { language: "en-US", page: 1 }
            : { language: region === "IN" ? "en-IN" : "en-US", region, page: 1 };
        const pathname = urlObj.pathname;
        let data;
        // Dashboard categories: CatalogProvider reads each item's type.
        if (pathname === "/api/catalog/categories") {
            const [movieGenres, tvGenres] = await Promise.all([
                getTmdbGenres("movie", common),
                getTmdbGenres("tv", common)
            ]);

            data = [
                { id: "movies", type: "movie", media_type: "movie", name: "Movies", label: "Movies" },
                ...movieGenres,
                { id: "series", type: "series", media_type: "tv", name: "TV Series", label: "TV Series" },
                ...tvGenres
            ];
        }
        else if (pathname === "/api/catalog/category") {
    const requestedType = (urlObj.searchParams.get("type") || "movie").toLowerCase();
    const isTv = ["series", "tv"].includes(requestedType);
    const mediaType = isTv ? "tv" : "movie";

    const requestedBrand = urlObj.searchParams.get("brand");
    const typeIsProvider = Object.prototype.hasOwnProperty.call(
      providerIds,
      normalizedBrand(requestedType)
    );

    const brand = normalizedBrand(
      requestedBrand || (typeIsProvider ? requestedType : "all")
    );

    const tab = (urlObj.searchParams.get("tab") || "all").toLowerCase();
    const originalLanguage = (urlObj.searchParams.get("language") || "").trim().toLowerCase();
    // In India mode (region=IN), show Indian-origin catalogue unless it's Apple TV+ (global originals)
    const indianOnly =
      !isWorldMode &&
      region === "IN" &&
      brand !== "apple" &&
      brand !== "appletv" &&
      brand !== "appletvplus" &&
      (urlObj.searchParams.get("indian") !== "false");

    const requestedPage = Math.max(
      1,
      Math.floor(Number(urlObj.searchParams.get("page")) || 1)
    );

    const requestedLimit = Math.max(
      1,
      Math.min(50, Math.floor(Number(urlObj.searchParams.get("limit")) || 30))
    );

    const requestedEnd = requestedPage * requestedLimit;
    const offset = (requestedPage - 1) * requestedLimit;

    const dateField = isTv ? "first_air_date" : "primary_release_date";
    const endpoint = isTv ? "/discover/tv" : "/discover/movie";

    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date());

    const params = {
      ...common,
      include_adult: false,
      sort_by: "popularity.desc"
    };

    if (tab === "top rated" || tab === "top-rated" || tab === "rating") {
      params.sort_by = "vote_average.desc";
      params[isTv ? "first_air_date.gte" : "primary_release_date.gte"] = "2000-01-01";
      params["vote_average.gte"] = 7.0;
      params["vote_count.gte"] = isTv ? 50 : 120;
    } else if (tab === "upcoming") {
      params.sort_by = dateField + ".asc";
      params[isTv ? "first_air_date.gte" : "primary_release_date.gte"] = today;
    } else {
      // Standard catalogue shelves: 2000+ only (2000-2012 iconic/high-rated, 2013+ playable quality)
      params[isTv ? "first_air_date.gte" : "primary_release_date.gte"] = "2000-01-01";
      params[isTv ? "first_air_date.lte" : "primary_release_date.lte"] = today;
    }

    if (isTv) {
      params.without_genres = "10766,10767,10763,10764,99,10762";
    }

    // Resolve a human-readable genre tab to its TMDB ID for this media type.
    // Provider and region filters above remain active alongside this genre filter.
    const reservedTabs = new Set([
      "all", "movies", "tv series", "tv shows", "series", "web series",
      "top rated", "top-rated", "rating", "trending", "popular", "upcoming"
    ]);

    if (!reservedTabs.has(tab)) {
      const availableGenres = await getTmdbGenres(mediaType, common);
      const selectedGenre = availableGenres.find(
        genre => String(genre.name).trim().toLowerCase() === tab
      );

      if (selectedGenre) {
        params.with_genres = String(selectedGenre.genre_id);
      }
    }

    if (/^[a-z]{2}$/.test(originalLanguage) && !BLOCKED_REGIONAL_LANG_SET.has(originalLanguage)) {
      params.with_original_language = originalLanguage;
    } else if (indianOnly) {
      // Directly restrict Indian TMDB discovery to Hindi, Telugu, Tamil, Malayalam, Kannada & English
      // so Gujarati, Bengali, Marathi, Marwadi, Punjabi & Bhojpuri filler never wastes page slots!
      params.with_original_language = "hi|te|ta|ml|kn|en";
    }

    if (indianOnly) {
      params.with_origin_country = "IN";
    }

    if (brand !== "all") {
      const providerId = providerIds[brand];
      const watchRegion = isWorldMode
        ? (["zee5", "sonyliv", "jiohotstar", "hotstar", "aha"].includes(brand) ? "IN" : "US")
        : region;

      if (brand === "none") {
        params.watch_region = watchRegion;
        params.without_watch_providers = "8|9|119|2100|232|237|122|2336|350|532";
      } else if (providerId) {
        params.watch_region = watchRegion;
        params.with_watch_providers = Array.isArray(providerId)
          ? providerId.join("|")
          : String(providerId);
        params.with_watch_monetization_types = "flatrate|rent|buy|free|ads";
      } else if (brand === "discovery" || brand === "discoveryplus") {
        // Serve documentary/science/nature discovery picks instead of returning empty
        params.with_genres = isTv ? "99|10768" : "99|12";
        if (isTv) delete params.without_genres;
      } else {
        // Unknown or non-OTT brand (e.g. live_tv): fall back gracefully to general catalog instead of 500
        params.watch_region = watchRegion;
      }
    } else if (indianOnly && isTv) {
      // For "All Indian Series", focus on OTT web series platforms so daily TV soaps don't crowd out the page
      params.watch_region = "IN";
      params.with_watch_providers = "8|119|2336|122|232|237|532";
      params.with_watch_monetization_types = "flatrate|free|ads";
    }

    if (tab !== "upcoming") {
      // Enforce real vote floor at TMDB level so zero-vote/obscure unplayable movies & daily soaps never dominate page 1
      const minVotes = indianOnly ? (isTv ? 12 : 15) : (isTv ? 60 : 120);
      params["vote_count.gte"] = Math.max(Number(params["vote_count.gte"] || 0), minVotes);
      params["vote_average.gte"] = Math.max(Number(params["vote_average.gte"] || 0), indianOnly ? 5.4 : 5.8);
    }

    // Fetch a compact buffer for TV (avoid multi-page stampede when limit <= 20)
    const fetchTarget = isTv
      ? Math.min(requestedEnd + (requestedLimit <= 20 ? 5 : 10), 60)
      : requestedEnd;

    const matchingRows = [];
    const seenRowIds = new Set();
    const collectResults = (results) => {
      for (const item of results) {
        if (!item || item.adult === true) continue;
        const rowId = String(item.id || "");
        if (rowId && seenRowIds.has(rowId)) continue;

        if (
          /^[a-z]{2}$/.test(originalLanguage) &&
          String(item.original_language || "").toLowerCase() !== originalLanguage
        ) continue;

        const itemCountries = item.origin_country || item.original_country;
        if (
          indianOnly &&
          Array.isArray(itemCountries) &&
          itemCountries.length > 0 &&
          !itemCountries.includes("IN")
        ) continue;

        if (tab === "upcoming") {
          const releaseDate = String(item[dateField] || "");
          if (!releaseDate || releaseDate < today) continue;
        } else {
          if (isBroadcastTvSerial(item, brand)) continue;
          if (!passesCatalogYearAndFameFilter(item)) continue;
        }

        if (rowId) seenRowIds.add(rowId);
        matchingRows.push(item);
        if (matchingRows.length >= fetchTarget) break;
      }
    };

    // Fetch 1-3 TMDB discovery pages in parallel (1 call for fast limit <= 20, max 3 for full 50!)
    const estimatedPages = requestedLimit <= 20 ? 1 : Math.max(1, Math.min(3, Math.ceil(fetchTarget / 18)));
    const firstBatchPages = Array.from({ length: estimatedPages }, (_, i) => i + 1);
    let tmdbSuccessCount = 0;
    const safeTmdbDiscover = async (pParams) => {
      try {
        const resp = await tmdb(endpoint, pParams);
        if (resp && Array.isArray(resp.results)) {
          tmdbSuccessCount++;
        }
        return resp;
      } catch {
        return null;
      }
    };

    const [genreList, ...firstBatchResponses] = await Promise.all([
      getTmdbGenres(mediaType, common).catch(() => []),
      ...firstBatchPages.map((p) => safeTmdbDiscover({ ...params, page: p })),
    ]);

    let exhausted = false;
    for (const resp of firstBatchResponses) {
      const results = Array.isArray(resp?.results) ? resp.results : [];
      if (!results.length) {
        exhausted = true;
        break;
      }
      collectResults(results);
      if (results.length < 20) exhausted = true;
      if (matchingRows.length >= fetchTarget) break;
    }

    // Only fetch extra pages if we don't even have enough for a solid rail (min(18, requestedLimit))
    const minSatisfactoryRows = Math.min(fetchTarget, requestedLimit <= 20 ? requestedLimit : 24);
    if (!exhausted && matchingRows.length < minSatisfactoryRows && tmdbSuccessCount > 0) {
      const nextPages = [estimatedPages + 1, estimatedPages + 2];
      const moreResponses = await Promise.all(
        nextPages.map((p) => safeTmdbDiscover({ ...params, page: p }))
      );
      for (const resp of moreResponses) {
        const results = Array.isArray(resp?.results) ? resp.results : [];
        if (!results.length) break;
        collectResults(results);
        if (results.length < 20 || matchingRows.length >= fetchTarget) break;
      }
    }

    // Graceful fallback: if strict Indian-origin + provider + language filter returned 0 titles
    // (e.g., Apple TV+ or aha with Hindi filter, or regional OTT series), relax origin/language filter once.
    if (matchingRows.length === 0 && (brand !== "all" || originalLanguage)) {
      const relaxedParams = { ...params };
      delete relaxedParams.with_origin_country;
      delete relaxedParams["vote_count.gte"];
      if (brand === "apple" || brand === "appletv" || brand === "appletvplus" || brand === "aha") {
        delete relaxedParams.with_original_language;
      }
      const fallbackResp = await safeTmdbDiscover({ ...relaxedParams, page: 1 });
      const fbResults = Array.isArray(fallbackResp?.results) ? fallbackResp.results : [];
      for (const item of fbResults) {
        if (!item || item.adult === true) continue;
        const rowId = String(item.id || "");
        if (rowId && seenRowIds.has(rowId)) continue;
        if (isBroadcastTvSerial(item, brand)) continue;
        if (tab !== "upcoming" && !passesCatalogYearAndFameFilter(item)) continue;
        if (rowId) seenRowIds.add(rowId);
        matchingRows.push(item);
        if (matchingRows.length >= fetchTarget) break;
      }
    }

    if (matchingRows.length === 0 && tmdbSuccessCount === 0) {
      throw new Error(`TMDB category upstream unavailable for ${brand}/${mediaType}`);
    }

    const genreNameById = new Map();
    for (const g of Array.isArray(genreList) ? genreList : []) {
      const gid = Number(g?.genre_id ?? g?.id);
      if (Number.isFinite(gid) && g?.name) genreNameById.set(gid, String(g.name));
    }

    data = matchingRows
      .slice(offset, offset + requestedLimit)
      .map((item) => {
        const norm = normalizeTmdb(item, mediaType);
        if ((!Array.isArray(norm.genres) || norm.genres.length === 0) && Array.isArray(item.genre_ids)) {
          norm.genres = item.genre_ids
            .map((gid) => genreNameById.get(Number(gid)))
            .filter(Boolean);
        }
        return norm;
      });

    if (tab !== "upcoming") {
      data = data.filter(
        item => !isBroadcastTvSerial(item, brand) && passesCatalogYearAndFameFilter(item)
      );
    }

    data = data.slice(0, requestedLimit);

    if (data.length === 0 && tab === "all" && tmdbSuccessCount === 0) {
      throw new Error(`TMDB returned 0 playable items for ${brand}/${mediaType}`);
    }

    if (urlObj.searchParams.has("diag")) {
      console.warn("[CATALOG TMDB DIRECT] Category results", {
        mediaType,
        brand,
        tab,
        requestedPage,
        requestedLimit,
        returned: data.length
      });
    }
  }

else if (pathname === "/api/catalog/future-releases") {
          const requestedPage = Math.max(
            1,
            Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1
          );
          const requestedLimit = Math.max(
            1,
            Math.min(50, Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20)
          );
          const rawType = String(urlObj.searchParams.get("type") || "all").toLowerCase();
          const types = ["movie", "tv", "series"].includes(rawType)
            ? [rawType === "series" ? "tv" : rawType]
            : ["movie", "tv"];

          const today = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
          }).format(new Date());

          const wantedEnd = requestedPage * requestedLimit;
          const collected = [];

          for (const type of types) {
            const resultsForType = [];
            let page = 1;

            while (resultsForType.length < wantedEnd && page <= 500) {
              const dateField = type === "tv"
                ? "first_air_date.gte"
                : "primary_release_date.gte";

              const response = await tmdb("/discover/" + type, {
                page,
                include_adult: false,
                sort_by: "popularity.desc",
                [dateField]: today,
                watch_region: "IN"
              });

              const batch = Array.isArray(response?.results)
                ? response.results
                : [];

              if (!batch.length) break;

              resultsForType.push(
                ...batch.filter(item => {
                  const date = type === "tv"
                    ? item.first_air_date
                    : item.release_date;

                  return item.adult !== true &&
                    /^\d{4}-\d{2}-\d{2}$/.test(String(date || "")) &&
                    date > today;
                })
              );

              if (batch.length < 20) break;
              page++;
            }

            collected.push(...resultsForType.slice(0, wantedEnd));
          }

          collected.sort((a, b) => {
            const aIndia = Array.isArray(a.origin_country)
              ? a.origin_country.includes("IN")
              : false;
            const bIndia = Array.isArray(b.origin_country)
              ? b.origin_country.includes("IN")
              : false;

            if (aIndia !== bIndia) return aIndia ? -1 : 1;

            return Number(b.popularity || 0) - Number(a.popularity || 0);
          });

          data = collected
            .slice((requestedPage - 1) * requestedLimit, wantedEnd)
            .map(item => normalizeTmdb(item, item.media_type || (
              item.first_air_date ? "tv" : "movie"
            )));
        }

        else if (pathname === "/api/catalog/new-releases") {
            const today = new Date().toISOString().slice(0, 10);
            const since = new Date(Date.now() - 180 * 86400000)
              .toISOString().slice(0, 10);
            const market = normalizedBrand(
              urlObj.searchParams.get("market") || "all"
            );
            const requestedPage = Math.max(
              1, Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1
            );
            const requestedLimit = Math.max(
              1, Math.min(50,
                Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20
              )
            );
            const offset = (requestedPage - 1) * requestedLimit;
            const languages = market === "bollywood" ? ["hi"]
              : market === "south" ? ["te", "ta", "ml", "kn"]
              : market === "hollywood" ? ["en"] : null;

            const queryOptions = {
              mediaType: "movie",
              releaseSince: since,
              releaseUntil: today,
              languages,
              sortByRelease: true
            };

            if (market === "hollywood") {
              // Filter India-origin titles before page slicing. Scan in bounded
              // batches so excluded rows do not create short pages or skipped titles.
              const wantedEnd = requestedPage * requestedLimit;
              const matched = [];
              const scanBatchSize = 50;
              let scanOffset = 0;

              while (matched.length < wantedEnd) {
                const batch = await readSyncedCatalogRows({
                  ...queryOptions,
                  limit: scanBatchSize,
                  offset: scanOffset
                });

                if (!Array.isArray(batch) || batch.length === 0) break;

                const hollywoodBatch = batch.filter(item => {
                  const countries = item.origin_country;
                  return Array.isArray(countries)
                    ? !countries.includes("IN")
                    : !String(countries || "").includes("IN");
                });

                matched.push(...hollywoodBatch);
                scanOffset += batch.length;

                if (batch.length < scanBatchSize) break;
              }

              data = matched.slice(offset, wantedEnd);
            } else {
              data = await readSyncedCatalogRows({
                ...queryOptions,
                limit: requestedLimit,
                offset
              });
            }
          }

        else if (pathname === "/api/catalog/related") {
          const rawId = String(urlObj.searchParams.get("id") || urlObj.searchParams.get("tmdbId") || "").trim();
          const rawType = String(urlObj.searchParams.get("type") || "movie").toLowerCase();
          const mediaType = ["series", "tv"].includes(rawType) ? "tv" : "movie";
          const requestedBrand = normalizedBrand(urlObj.searchParams.get("brand") || "all");
          const requestedLimit = Math.max(1, Math.min(30, Number.parseInt(urlObj.searchParams.get("limit") || "18", 10) || 18));
          const today = new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
          }).format(new Date());
          const dateField = mediaType === "tv" ? "first_air_date" : "primary_release_date";

          const genreListPromise = getTmdbGenres(mediaType, common).catch(() => []);
          const hasValidId = /^\d{1,12}$/.test(rawId);

          const [genreList, details, recRes, simRes] = await Promise.all([
            genreListPromise,
            hasValidId ? tmdb(`/${mediaType}/${rawId}`, common).catch(() => null) : Promise.resolve(null),
            hasValidId ? tmdb(`/${mediaType}/${rawId}/recommendations`, { ...common, page: 1 }).catch(() => null) : Promise.resolve(null),
            hasValidId ? tmdb(`/${mediaType}/${rawId}/similar`, { ...common, page: 1 }).catch(() => null) : Promise.resolve(null),
          ]);

          const genreNameById = new Map();
          for (const g of Array.isArray(genreList) ? genreList : []) {
            const gid = Number(g?.genre_id ?? g?.id);
            if (Number.isFinite(gid) && g?.name) genreNameById.set(gid, String(g.name));
          }

          const sourceLang = String(details?.original_language || "").toLowerCase();
          const sourceCountries = Array.isArray(details?.origin_country)
            ? details.origin_country
            : Array.isArray(details?.original_country)
              ? details.original_country
              : [];
          const sourceIsIndian = sourceCountries.includes("IN") || ALLOWED_INDIAN_LANG_SET.has(sourceLang);
          const sourceGenreIds = extractGenreIds(details).filter(id => !TV_SERIAL_GENRE_IDS.has(id));
          const sourceGenreSet = new Set(sourceGenreIds);
          const collectionId = mediaType === "movie" && details?.belongs_to_collection?.id
            ? Number(details.belongs_to_collection.id)
            : null;

          const hasMappedProvider = Object.prototype.hasOwnProperty.call(providerIds, requestedBrand);
          const targetProviderNums = hasMappedProvider
            ? String(providerIds[requestedBrand]).split("|").map(Number).filter(Number.isFinite)
            : [];
          const targetProviderSet = new Set(targetProviderNums);
          const isIndianOtt = ["zee5", "sonyliv", "jiohotstar", "hotstar", "aha"].includes(requestedBrand);
          const watchRegion = isIndianOtt
            ? "IN"
            : (isWorldMode ? "US" : region);

          const isValidRelatedCandidate = (item) => {
            if (!item || item.adult === true) return false;
            const sid = String(item.id || "");
            if (!sid || sid === rawId) return false;
            if (!item.poster_path && !item.backdrop_path) return false;
            if (isPornographicCatalogueItem(item)) return false;
            const typed = item.media_type ? item : { ...item, media_type: mediaType };
            if (isBroadcastTvSerial(typed, requestedBrand)) return false;
            if (!passesCatalogYearAndFameFilter(typed)) return false;
            const relDate = String(mediaType === "tv" ? (item.first_air_date || "") : (item.release_date || ""));
            if (/^\d{4}-\d{2}-\d{2}$/.test(relDate) && relDate > today) return false;
            const candLang = String(item.original_language || "").toLowerCase();
            if (requestedBrand === "aha" && candLang && !["te", "ta", "hi"].includes(candLang)) {
              return false;
            }
            if (sourceIsIndian && candLang && !ALLOWED_INDIAN_LANG_SET.has(candLang) && candLang !== "en") {
              return false;
            }
            return true;
          };

          const preRecs = (Array.isArray(recRes?.results) ? recRes.results : []).filter(isValidRelatedCandidate);
          const preSims = (Array.isArray(simRes?.results) ? simRes.results : []).filter(isValidRelatedCandidate);

          const discoverParams = {
            ...common,
            include_adult: false,
            sort_by: "popularity.desc",
            page: 1,
            watch_region: watchRegion,
            with_watch_monetization_types: "flatrate|rent|buy|free|ads",
            [`${dateField}.gte`]: "2000-01-01",
            [`${dateField}.lte`]: today,
            "vote_count.gte": sourceIsIndian ? (mediaType === "tv" ? 10 : 12) : (mediaType === "tv" ? 45 : 90),
            "vote_average.gte": 5.4,
          };
          if (mediaType === "tv") {
            discoverParams.without_genres = "10766,10767,10763,10764,99,10762";
          }
          if (hasMappedProvider) {
            discoverParams.with_watch_providers = String(providerIds[requestedBrand]);
          } else if (requestedBrand === "none") {
            discoverParams.without_watch_providers = "8|9|119|2100|232|237|122|2336|350|532";
          } else if (requestedBrand === "discovery" || requestedBrand === "discoveryplus") {
            discoverParams.with_genres = mediaType === "tv" ? "99|10768" : "99|12";
            if (mediaType === "tv") delete discoverParams.without_genres;
          }

          if (sourceGenreIds.length > 0 && requestedBrand !== "discovery" && requestedBrand !== "discoveryplus") {
            discoverParams.with_genres = sourceGenreIds.slice(0, 2).join("|");
          }
          if (requestedBrand === "aha") {
            discoverParams.with_original_language = "te|ta";
          } else if (sourceIsIndian) {
            discoverParams.with_original_language =
              sourceLang && ALLOWED_INDIAN_LANG_SET.has(sourceLang)
                ? (sourceLang === "hi" ? "hi|te|ta" : `${sourceLang}|hi`)
                : "hi|te|ta|ml|kn";
          } else if (sourceLang && !BLOCKED_REGIONAL_LANG_SET.has(sourceLang)) {
            discoverParams.with_original_language = sourceLang;
          }

          // Top unique TMDB rec/sim IDs to verify OTT availability when scoped to a specific OTT
          const probeTargets = [];
          if (targetProviderSet.size > 0) {
            const seenProbe = new Set();
            for (const cand of [...preRecs, ...preSims]) {
              const sid = String(cand.id || "");
              if (!sid || seenProbe.has(sid)) continue;
              seenProbe.add(sid);
              probeTargets.push(sid);
              if (probeTargets.length >= 14) break;
            }
          }

          const checkProviderHit = async (candId) => {
            try {
              const watch = await tmdb(`/${mediaType}/${candId}/watch/providers`, {});
              const reg = watch?.results?.[watchRegion] || watch?.results?.IN || {};
              const allProv = [
                ...(reg.flatrate || []),
                ...(reg.rent || []),
                ...(reg.buy || []),
                ...(reg.free || []),
                ...(reg.ads || []),
              ];
              return allProv.some(p => targetProviderSet.has(Number(p.provider_id)));
            } catch {
              return false;
            }
          };

          const [collectionRes, discoverRes, ...providerChecks] = await Promise.all([
            collectionId ? tmdb(`/collection/${collectionId}`, common).catch(() => null) : Promise.resolve(null),
            tmdb(`/discover/${mediaType}`, discoverParams).catch(() => null),
            ...probeTargets.map(id =>
              Promise.race([
                checkProviderHit(id),
                new Promise(resolve => setTimeout(() => resolve(null), 1100)),
              ])
            ),
          ]);

          const ottVerifiedMap = new Map();
          probeTargets.forEach((id, idx) => {
            ottVerifiedMap.set(id, providerChecks[idx]);
          });

          let discoverItems = (Array.isArray(discoverRes?.results) ? discoverRes.results : []).filter(isValidRelatedCandidate);
          // If strict genre+language OTT discover returned very few rows, run one broadened same-OTT fallback
          if (discoverItems.length < 6) {
            const broadParams = { ...discoverParams };
            if (requestedBrand !== "aha" && sourceIsIndian) {
              broadParams.with_original_language = "hi|te|ta|ml|kn|en";
            } else if (!sourceIsIndian && sourceLang !== "en") {
              delete broadParams.with_original_language;
            }
            if (sourceGenreIds.length > 0 && discoverItems.length < 3) {
              broadParams.with_genres = String(sourceGenreIds[0]);
            }
            broadParams["vote_count.gte"] = sourceIsIndian ? 8 : 25;
            const broadRes = await tmdb(`/discover/${mediaType}`, broadParams).catch(() => null);
            const broadList = (Array.isArray(broadRes?.results) ? broadRes.results : []).filter(isValidRelatedCandidate);
            discoverItems = [...discoverItems, ...broadList];
          }

          // Final safety net if still < 8 on a niche OTT (drop genre restriction, keep OTT + valid 2000+ filter)
          if (discoverItems.length + preRecs.length < 8 && (hasMappedProvider || requestedBrand === "none")) {
            const ottOnlyParams = {
              ...discoverParams,
              "vote_count.gte": sourceIsIndian ? 5 : 15,
            };
            delete ottOnlyParams.with_genres;
            if (requestedBrand !== "aha") {
              ottOnlyParams.with_original_language = "hi|te|ta|ml|kn|en";
            }
            const ottOnlyRes = await tmdb(`/discover/${mediaType}`, ottOnlyParams).catch(() => null);
            const ottOnlyList = (Array.isArray(ottOnlyRes?.results) ? ottOnlyRes.results : []).filter(isValidRelatedCandidate);
            discoverItems = [...discoverItems, ...ottOnlyList];
          }

          const candidateMap = new Map();
          const upsert = (item, sourceTag, rankIdx, fromDiscoverOtt = false) => {
            const sid = String(item?.id || "");
            if (!sid) return;
            const prev = candidateMap.get(sid);
            if (!prev) {
              candidateMap.set(sid, {
                item,
                inCollection: sourceTag === "collection",
                recRank: sourceTag === "rec" ? rankIdx : 999,
                simRank: sourceTag === "sim" ? rankIdx : 999,
                discRank: sourceTag === "disc" ? rankIdx : 999,
                onTargetOtt: fromDiscoverOtt || ottVerifiedMap.get(sid) === true,
                offTargetOtt: ottVerifiedMap.get(sid) === false,
              });
            } else {
              if (sourceTag === "collection") prev.inCollection = true;
              if (sourceTag === "rec") prev.recRank = Math.min(prev.recRank, rankIdx);
              if (sourceTag === "sim") prev.simRank = Math.min(prev.simRank, rankIdx);
              if (sourceTag === "disc") prev.discRank = Math.min(prev.discRank, rankIdx);
              if (fromDiscoverOtt || ottVerifiedMap.get(sid) === true) {
                prev.onTargetOtt = true;
                prev.offTargetOtt = false;
              }
            }
          };

          const colParts = Array.isArray(collectionRes?.parts) ? collectionRes.parts.filter(isValidRelatedCandidate) : [];
          colParts.forEach((it, idx) => upsert(it, "collection", idx, false));
          preRecs.forEach((it, idx) => upsert(it, "rec", idx, false));
          preSims.forEach((it, idx) => upsert(it, "sim", idx, false));
          discoverItems.forEach((it, idx) => upsert(it, "disc", idx, hasMappedProvider || requestedBrand === "none"));

          const scoreEntry = (entry) => {
            const it = entry.item;
            let score = 0;
            if (targetProviderSet.size > 0) {
              if (entry.onTargetOtt) score += 5000;
              else if (entry.offTargetOtt) score -= 2200;
            }
            if (entry.inCollection) score += 3600;
            if (entry.recRank < 999) score += Math.max(400, 1450 - entry.recRank * 40);
            if (entry.simRank < 999) score += Math.max(250, 900 - entry.simRank * 28);
            if (entry.discRank < 999) score += Math.max(200, 700 - entry.discRank * 18);

            const candGenres = extractGenreIds(it);
            let sharedGenres = 0;
            for (const gid of candGenres) {
              if (sourceGenreSet.has(gid)) sharedGenres++;
            }
            score += sharedGenres * 420;
            if (sourceGenreSet.size > 0 && sharedGenres === 0) {
              score -= 350;
            }

            const candLang = String(it.original_language || "").toLowerCase();
            if (sourceLang && candLang === sourceLang) {
              score += 1100;
            } else if (sourceIsIndian && ALLOWED_INDIAN_LANG_SET.has(candLang)) {
              score += 800;
            } else if (sourceIsIndian && candLang && !ALLOWED_INDIAN_LANG_SET.has(candLang)) {
              // Keep Indian cinema ahead of unrelated English/foreign licensed titles on Indian OTTs
              score -= entry.onTargetOtt ? 1100 : 1800;
            }

            const voteCnt = Number(it.vote_count || 0);
            const voteAvg = Number(it.vote_average || 0);
            score += Math.min(260, Math.log10(Math.max(1, voteCnt)) * 45 + voteAvg * 12);
            return score;
          };

          const ranked = Array.from(candidateMap.values())
            .filter(entry => {
              // When scoped to a specific OTT and we already have enough verified/discover OTT items, exclude confirmed off-OTT items
              if (targetProviderSet.size > 0 && entry.offTargetOtt && !entry.inCollection) {
                return false;
              }
              return true;
            })
            .map(entry => ({ entry, score: scoreEntry(entry) }))
            .sort((a, b) => b.score - a.score);

          // If filtering off-OTT left fewer than 6 items, allow top collection/rec fallbacks to pad up to 8
          let finalEntries = ranked.map(r => r.entry);
          if (finalEntries.length < 6 && targetProviderSet.size > 0) {
            const seenFinal = new Set(finalEntries.map(e => String(e.item.id)));
            const extras = Array.from(candidateMap.values())
              .filter(e => !seenFinal.has(String(e.item.id)))
              .sort((a, b) => scoreEntry(b) - scoreEntry(a));
            finalEntries = [...finalEntries, ...extras].slice(0, requestedLimit);
          }

          data = finalEntries.slice(0, requestedLimit).map(({ item }) => {
            const norm = normalizeTmdb(item, mediaType);
            if ((!Array.isArray(norm.genres) || norm.genres.length === 0) && Array.isArray(item.genre_ids)) {
              norm.genres = item.genre_ids.map((gid) => genreNameById.get(Number(gid))).filter(Boolean);
            }
            return norm;
          });
        }
        else if (pathname === "/api/catalog/search") {
      const query = (urlObj.searchParams.get("query") || urlObj.searchParams.get("q") || "").trim();
      const rawType = (urlObj.searchParams.get("type") || "all").toLowerCase();
      const mediaType = ["tv", "series"].includes(rawType) ? "tv"
          : rawType === "movie" ? "movie" : null;
      const requestedBrand = (urlObj.searchParams.get("brand") || "").trim();
      const typeIsProvider = Object.prototype.hasOwnProperty.call(
        providerIds, normalizedBrand(rawType)
      );
      const brand = requestedBrand || (typeIsProvider ? rawType : "");
      if (!query) {
        data = [];
      } else {
        const requestedPage = Math.max(1, Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1);
        const requestedLimit = Math.max(1, Math.min(50, Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20));
        const rawSkip = urlObj.searchParams.get("skip");
        const offset = rawSkip !== null && /^\d+$/.test(rawSkip)
          ? Number.parseInt(rawSkip, 10)
          : (requestedPage - 1) * requestedLimit;
        data = await readSyncedCatalogRows({
          query, mediaType, brand: brand || null,
          limit: requestedLimit, offset
        });
      }
    }
  else if (pathname === "/api/catalog/desiflix-catalog") {
            resolveFlight(null);
            return sendJson(res, 410, {
                error: "DesiFlix catalogue has been removed",
                code: "DESIFLIX_DISABLED"
            });
        }
        else if (pathname === "/api/catalog/desiflix-series") {
            resolveFlight(null);
            return sendJson(res, 410, {
                error: "DesiFlix series endpoint has been removed",
                code: "DESIFLIX_DISABLED"
            });
        }
        else if (pathname.includes("/trending")) {
            const requestedPage = Math.max(1, Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1);
            const requestedLimit = Math.max(1, Math.min(50, Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20));
            data = await readSyncedCatalogRows({ limit: requestedLimit, offset: (requestedPage - 1) * requestedLimit });
        }
        else if (pathname.includes("/search")) {
            // Keep movie default; optionally constrain results to one OTT provider.
            const query = (urlObj.searchParams.get("query") || urlObj.searchParams.get("q") || "").trim();
            const rawType = (urlObj.searchParams.get("type") || "movie").toLowerCase();
            const typeIsProvider = Object.prototype.hasOwnProperty.call(
                providerIds, normalizedBrand(rawType)
            );
            const mediaType = ["tv", "series"].includes(rawType) ? "tv"
                : rawType === "movie" || typeIsProvider ? "movie" : "movie";
            const requestedBrand = (urlObj.searchParams.get("brand") || "").trim();
            const brand = requestedBrand || (typeIsProvider ? rawType : "");
            const requestedPage = Math.max(1, Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1);
            const requestedLimit = Math.max(1, Math.min(50, Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20));
            data = query ? await readSyncedCatalogRows({
                mediaType, query, brand: brand || null,
                limit: requestedLimit, offset: (requestedPage - 1) * requestedLimit
            }) : [];
        }
        else {
            const requestedPage = Math.max(1, Number.parseInt(urlObj.searchParams.get("page") || "1", 10) || 1);
            const requestedLimit = Math.max(1, Math.min(50, Number.parseInt(urlObj.searchParams.get("limit") || "20", 10) || 20));
            data = await readSyncedCatalogRows({
              mediaType: "movie", limit: requestedLimit,
              offset: (requestedPage - 1) * requestedLimit
            });
        }
        if (Array.isArray(data)) data = data.filter(item => !isPornographicCatalogueItem(item));

        const isFastListRoute =
          urlObj.pathname === "/api/catalog/category" ||
          urlObj.pathname === "/api/catalog/related" ||
          urlObj.pathname === "/api/catalog/search" ||
          urlObj.pathname === "/api/search" ||
          (urlObj.pathname.includes("/search") && urlObj.pathname !== "/api/catalog/desiflix-catalog");

        // Fast Category, Related & Search: skip slow per-item Cinemeta/TMDB detail lookups so first-time catalogue loads in ~300ms!
        if (!isFastListRoute) {
          if (Array.isArray(data)) {
            data = await applyCatalogRatingRules(data);
          }
          if (!urlObj.pathname.startsWith("/api/sports") && urlObj.pathname !== "/api/catalog/categories") {
            data = await enforceDbCatalogEligibility(data);
          }
          if (Array.isArray(data)) {
            data = await enrichCatalogMetadataFromApis(data, common);
          }
        } else if (Array.isArray(data)) {
          data = await enforceDbCatalogEligibility(data);
        }

        const isFastSearchRoute =
          urlObj.pathname === "/api/catalog/search" ||
          urlObj.pathname === "/api/search";

        const isEmptyArray = Array.isArray(data) && data.length === 0;
        if (isEmptyArray && urlObj.pathname === "/api/catalog/category" && String(urlObj.searchParams.get("tab") || "all").toLowerCase() === "all") {
          throw new Error(`Empty category payload for ${urlObj.search}`);
        }
        const finalPayload = await applyCatalogMagnetVisibility(data, urlObj);
        const isFinalEmpty = Array.isArray(finalPayload) && finalPayload.length === 0;
        if (!isEmptyArray && !isFinalEmpty) {
          setMemoryCache(cacheKey, data);
          if (!isFastSearchRoute) {
            scheduleDiskCatalogSave();
            await writePersistentCatalogCache(cacheKey, data);
          }
        }
        if (isFinalEmpty && urlObj.pathname === "/api/catalog/category" && String(urlObj.searchParams.get("tab") || "all").toLowerCase() === "all") {
          throw new Error(`Filtered category payload empty for ${urlObj.search}`);
        }
        resolveFlight(finalPayload);
        return sendJson(res, 200, finalPayload);
    }
    catch (err) {
        const persisted = await readPersistentCatalogCache(cacheKey);
        if (persisted !== null) {
            console.warn("[CATALOG CACHE] Serving persisted response after upstream failure");
            let safePersisted = persisted;

            // Re-check cached catalogue titles against current DB eligibility.
            // Preserve sports payloads and static category descriptors unchanged.
            if (
                !urlObj.pathname.startsWith("/api/sports") &&
                urlObj.pathname !== "/api/catalog/categories"
            ) {
                safePersisted = await enforceDbCatalogEligibility(persisted);
            }

            const finalPersisted = await applyCatalogMagnetVisibility(safePersisted, urlObj);
            resolveFlight(finalPersisted);
            return sendJson(res, 200, finalPersisted);
        }
        console.warn("[CATALOG] Standalone catalog error, falling back:", err?.message || "Unknown error");
        rejectFlight(err);
        if (!res.headersSent) return false;
        return false;
    } finally {
        inflightCatalogRequests.delete(cacheKey);
    }
}
