"use strict";

// Dynamic TMDB catalogue adapter.
// No hardcoded genre IDs, provider IDs, provider names or catalogue lists.
// Playback and resolver modules are not used or modified here.

const TMDB_KEY = process.env.TMDB_API_KEY || "";
const TMDB_RELAY = String(process.env.TMDB_RELAY_URL || "").replace(/\/+$/, "");
const TMDB_BASE = String(
  process.env.TMDB_API_BASE_URL || "https://api.themoviedb.org/3"
).replace(/\/+$/, "");

const IMAGE_BASE = "https://image.tmdb.org/t/p/";
const PAGE_SIZE = 20;
const CACHE_TTL = 5 * 60 * 1000;
const cache = new Map();

function json(res, status, body, seconds = 0) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader(
    "Cache-Control",
    seconds ? `public, max-age=${seconds}, stale-while-revalidate=30` : "no-store"
  );
  res.end(JSON.stringify(body));
}

function isLikelyTmdbV4Token(rawKey) {
  const k = String(rawKey || "").trim();
  return k.length > 48 && (k.startsWith("eyJ") || k.includes("."));
}

async function tmdb(path, params = {}) {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }

  const candidates = [];

  if (TMDB_RELAY) {
    const sep = TMDB_RELAY.includes("?") ? "&" : "?";
    const qs = query.toString();
    candidates.push({
      url: qs ? `${TMDB_RELAY}${path}${sep}${qs}` : `${TMDB_RELAY}${path}`,
      headers: { Accept: "application/json" },
    });
  }

  if (TMDB_KEY) {
    const key = TMDB_KEY.trim();
    const qs = query.toString();
    if (isLikelyTmdbV4Token(key)) {
      candidates.push({
        url: qs ? `${TMDB_BASE}${path}?${qs}` : `${TMDB_BASE}${path}`,
        headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
      });
    } else {
      const directQuery = new URLSearchParams(query);
      directQuery.set("api_key", key);
      candidates.push({
        url: `${TMDB_BASE}${path}?${directQuery}`,
        headers: { Accept: "application/json" },
      });
    }
  }

  if (!candidates.length) {
    throw new Error("TMDB_API_KEY or TMDB_RELAY_URL is required");
  }

  let lastError;

  for (const candidate of candidates) {
    try {
      const response = await fetch(candidate.url, {
        headers: candidate.headers,
        signal: AbortSignal.timeout(candidates.length > 1 ? 5500 : 12000),
      });

      if (!response.ok) {
        lastError = new Error(`TMDB HTTP ${response.status}`);
        continue;
      }

      const json = await response.json();
      if (!json || typeof json !== "object" || json.success === false) {
        lastError = new Error(json?.status_message || "Invalid TMDB payload");
        continue;
      }
      return json;
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError || new Error("TMDB request failed");
}

async function cached(key, loader) {
  const current = cache.get(key);
  if (current && current.expiresAt > Date.now()) return current.value;

  const value = await loader();
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL });

  if (cache.size > 500) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }

  return value;
}

async function getGenres(type) {
  const media = type === "series" ? "tv" : "movie";

  return cached(`genres:${media}`, async () => {
    const payload = await tmdb(`/genre/${media}/list`, {
      language: "en"
    });
    return Array.isArray(payload.genres) ? payload.genres : [];
  });
}

async function getProviders(type) {
  const media = type === "series" ? "tv" : "movie";

  return cached(`providers:${media}:IN`, async () => {
    const payload = await tmdb(`/watch/providers/${media}`, {
      watch_region: "IN",
      language: "en"
    });
    return Array.isArray(payload.results) ? payload.results : [];
  });
}

function catalogueShape(id, type, name, extra) {
  return {
    id,
    type,
    name,
    addonName: "TMDB",
    extra,
    extraSupported: extra.map(item => item.name),
    group: type,
    filterable: true
  };
}

function genreCatalogues(type, genres) {
  return genres
    .filter(item => item && item.id != null && item.name)
    .map(item => catalogueShape(
      `tmdb.genre.${type}.${item.id}`,
      type,
      item.name,
      [
        { name: "language", isRequired: false },
        { name: "skip", isRequired: false }
      ]
    ));
}

function providerCatalogues(type, providers) {
  return providers
    .filter(item => item && item.provider_id != null && item.provider_name)
    .map(item => catalogueShape(
      `tmdb.provider.${type}.${item.provider_id}`,
      type,
      item.provider_name,
      [{ name: "skip", isRequired: false }]
    ));
}

async function getAllCatalogues() {
  const [movieGenres, tvGenres] = await Promise.all([
    getGenres("movie"),
    getGenres("series")
  ]);

  return [
    ...genreCatalogues("movie", movieGenres),
    ...genreCatalogues("series", tvGenres)
  ];
}

async function getAllProviders() {
  const [movieProviders, tvProviders] = await Promise.all([
    getProviders("movie"),
    getProviders("series")
  ]);

  return [
    ...providerCatalogues("movie", movieProviders),
    ...providerCatalogues("series", tvProviders)
  ];
}

function normalizeItem(item, type) {
  if (!item || !item.id || item.adult === true) return null;

  const tv = type === "series";

  // Hide Indian-origin TV serials/shows from catalogue results only.
  // This does not affect movie results or playback.
  if (tv && Array.isArray(item.origin_country) &&
      item.origin_country.includes("IN")) {
    return null;
  }

  const poster = item.poster_path
    ? IMAGE_BASE + "w500" + item.poster_path
    : "";
  const background = item.backdrop_path
    ? IMAGE_BASE + "w1280" + item.backdrop_path
    : "";
  const date = tv ? item.first_air_date : item.release_date;

  return {
    id: String(item.id),
    type,
    catalog_type: type,
    name: item.name || item.title || "Untitled",
    title: item.title || item.name || "Untitled",
    overview: item.overview || "",
    description: item.overview || "",
    poster,
    poster_path: item.poster_path || "",
    background,
    backdrop_path: item.backdrop_path || "",
    releaseInfo: date ? String(date).slice(0, 4) : "",
    year: date ? Number(String(date).slice(0, 4)) || null : null,
    release_date: item.release_date || "",
    first_air_date: item.first_air_date || "",
    vote_average: Number(item.vote_average) || 0,
    vote_count: Number(item.vote_count) || 0,
    popularity: Number(item.popularity) || 0,
    original_language: item.original_language || "",
    origin_country: item.origin_country || [],
    adult: false,
    tmdb_id: Number(item.id),
    media_type: tv ? "tv" : "movie"
  };
}

function getSkip(url) {
  const raw = url.searchParams.get("skip") || "0";

  if (!/^\d+$/.test(raw) || Number(raw) > 100000) {
    throw new Error("skip must be an integer between 0 and 100000");
  }

  return Number(raw);
}

function parseCatalogueId(id) {
  const match = /^tmdb\.(genre|provider)\.(movie|series)\.(\d+)$/.exec(id);
  if (!match) return null;

  return {
    kind: match[1],
    type: match[2],
    value: Number(match[3])
  };
}

async function resolveCatalogue(id, type) {
  const parsed = parseCatalogueId(id);
  if (!parsed || parsed.type !== type) return null;

  if (parsed.kind === "genre") {
    const genres = await getGenres(type);
    const item = genres.find(row => Number(row.id) === parsed.value);
    if (!item) return null;

    return {
      id,
      type,
      name: item.name,
      kind: "genre",
      value: parsed.value,
      extra: [
        { name: "language", isRequired: false },
        { name: "skip", isRequired: false }
      ]
    };
  }

  const providers = await getProviders(type);
  const item = providers.find(row => Number(row.provider_id) === parsed.value);
  if (!item) return null;

  return {
    id,
    type,
    name: item.provider_name,
    kind: "provider",
    value: parsed.value,
    extra: [{ name: "skip", isRequired: false }]
  };
}

async function fetchCatalogue(catalog, url) {
  const skip = getSkip(url);
  const page = Math.floor(skip / PAGE_SIZE) + 1;
  const withinPage = skip % PAGE_SIZE;
  const cacheKey = `${catalog.id}|${url.search}`;

  return cached(`catalogue:${cacheKey}`, async () => {
    const tv = catalog.type === "series";
    const media = tv ? "tv" : "movie";

    const params = {
      include_adult: false,
      language: "en-US",
      page,
      sort_by: "popularity.desc"
    };

    let path;

    if (catalog.kind === "genre") {
      path = `/discover/${media}`;
      params.with_genres = catalog.value;
    } else {
      path = `/discover/${media}`;
      params.with_watch_providers = catalog.value;
      params.watch_region = "IN";
    }

    const language = String(url.searchParams.get("language") || "").trim();
    if (language) {
      if (!/^[a-z]{2}$/i.test(language)) {
        throw new Error("Invalid language filter");
      }
      params.with_original_language = language.toLowerCase();
    }

    const payload = await tmdb(path, params);
    const raw = Array.isArray(payload.results) ? payload.results : [];

    const metas = raw
      .map(item => normalizeItem(item, catalog.type))
      .filter(Boolean)
      .slice(withinPage);

    return {
      catalog: {
        id: catalog.id,
        type: catalog.type,
        name: catalog.name,
        extra: catalog.extra
      },
      metas,
      returned: metas.length,
      fetchedAt: new Date().toISOString()
    };
  });
}

function providerSlug(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

async function handleAioStreamsCatalogRoute(req, res, urlObj) {
  const path = urlObj.pathname;

  const categories = path === "/api/catalog/addon-categories";
  const category = path === "/api/catalog/addon-category";
  const search = path === "/api/catalog/addon-search";
  const rails = path === "/api/catalog/addon-ott-rails";
  const liveSports = path === "/api/catalog/addon-live-sports";

  if (!categories && !category && !search && !rails && !liveSports) {
    return false;
  }

  if (req.method !== "GET") {
    json(res, 405, { ok: false, error: "Method not allowed" });
    return true;
  }

  try {
    if (categories) {
      const result = await getAllCatalogues();
      json(res, 200, result, 300);
      return true;
    }

    // Live TV and sports are intentionally hidden.
    if (liveSports) {
      json(res, 200, {
        ok: true,
        groups: [],
        fetchedAt: new Date().toISOString()
      }, 300);
      return true;
    }

    if (rails) {
      const brand = String(urlObj.searchParams.get("brand") || "all").toLowerCase();
      let providers = await getAllProviders();

      // Match the requested brand against names returned by TMDB.
      // No provider names or IDs are maintained in this code.
      if (brand !== "all") {
        const wanted = providerSlug(brand);
        providers = providers.filter(item =>
          providerSlug(item.name).includes(wanted)
        );
      }

      json(res, 200, {
        ok: true,
        brand,
        catalogues: providers.map(({ id, type, name, extra, extraSupported }) => ({
          id, type, name, extra, extraSupported
        })),
        count: providers.length
      }, 300);
      return true;
    }

    if (search) {
      const query = String(urlObj.searchParams.get("query") || "").trim();
      const type = String(urlObj.searchParams.get("type") || "all").toLowerCase();
      const limit = Math.max(1, Math.min(50, Number(urlObj.searchParams.get("limit")) || 20));
      const skip = getSkip(urlObj);

      if (query.length < 2) {
        json(res, 200, {
          ok: true,
          results: [],
          returned: 0,
          total: 0,
          hasMore: false,
          queriedCatalogues: 0
        }, 15);
        return true;
      }

      if (query.length > 100) throw new Error("Search query is too long");

      const media = type === "series" || type === "tv"
        ? ["tv"]
        : type === "movie"
          ? ["movie"]
          : ["movie", "tv"];

      // Search exclusively through TMDB.
      // Scan TMDB pages and count only results visible after normalization/filtering.
      // This keeps total and hasMore accurate when Indian-origin TV results are hidden.
      const responses = await Promise.all(media.map(async mediaType => {
        const visibleResults = [];

        const firstPage = await tmdb(`/search/${mediaType}`, {
          query,
          include_adult: false,
          language: "en-US",
          page: 1
        });

        const totalPages = Math.min(
          500,
          Math.max(1, Number(firstPage.total_pages) || 1)
        );

        const collect = payload => {
          const normalized = (payload.results || [])
            .map(item => normalizeItem(
              item,
              mediaType === "tv" ? "series" : "movie"
            ))
            .filter(Boolean);

          visibleResults.push(...normalized);
        };

        collect(firstPage);

        for (let page = 2; page <= totalPages; page++) {
          const payload = await tmdb(`/search/${mediaType}`, {
            query,
            include_adult: false,
            language: "en-US",
            page
          });

          collect(payload);
        }

        return visibleResults;
      }));

      const allResults = responses.flat();
      const total = allResults.length;
      const results = allResults.slice(skip, skip + limit);

      json(res, 200, {
        ok: true,
        results,
        returned: results.length,
        total,
        hasMore: skip + results.length < total,
        queriedCatalogues: media.length
      }, 30);
      return true;
    }

    const type = String(urlObj.searchParams.get("type") || "").toLowerCase();
    const id = String(urlObj.searchParams.get("catalogId") || "");

    if (type !== "movie" && type !== "series") {
      json(res, 400, { ok: false, error: "Invalid catalogue type" });
      return true;
    }

    const catalog = await resolveCatalogue(id, type);

    if (!catalog) {
      json(res, 404, { ok: false, error: "Catalogue not found" });
      return true;
    }

    const result = await fetchCatalogue(catalog, urlObj);
    json(res, 200, { ok: true, ...result }, 300);
    return true;

  } catch (error) {
    const message = String(error?.message || "TMDB catalogue request failed");
    const badRequest = /Invalid language|skip must|too long/.test(message);

    console.warn("[TMDB CATALOG] Request failed:", message);

    json(res, badRequest ? 400 : 502, {
      ok: false,
      error: badRequest ? message : "TMDB catalogue is temporarily unavailable"
    });

    return true;
  }
}

module.exports = { handleAioStreamsCatalogRoute };
