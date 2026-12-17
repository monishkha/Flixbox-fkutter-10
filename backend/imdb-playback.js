import { randomUUID } from "node:crypto";
import { computePlaybackCacheTtl, getExplicitUrlExpiryMs } from "./playback-cache-policy.js";
import { redis } from "./redis.js";
import { resolveAioStreamsDirect } from "./aiostreams.js";
import { resolveCloudstreamSource, validateCloudstreamStreamUrl } from "./cloudstream.js";
import { createCloudstreamHlsEntry } from "./cloudstream-hls-proxy.js";
import { resolveStreamtapeDirect } from "./streamtape.js";

const LOCK_TTL_MS = 90_000;
const WAIT_MS = 25_000;
const MISS_TTL_SECONDS = 20;
const CLOUDSTREAM_REF_TTL_SECONDS = 30 * 60;

function normalizeType(value) {
  const type = String(value || "movie").toLowerCase();
  if (["series", "tv", "episode"].includes(type)) return "tv";
  if (type === "movie") return "movie";
  throw new Error("invalid_media_type");
}

export function imdbPlaybackKey({ imdbId, mediaType, season = 0, episode = 0 }) {
  return `flixbox:v2:imdb-playback:${mediaType}:${imdbId}:${season}:${episode}`;
}

function userCloudstreamCacheKey(identity, userSessionId) {
  return `flixbox:v2:cs-playback:${userSessionId}:${identity.mediaType}:${identity.imdbId}:${identity.season}:${identity.episode}`;
}

function cloudstreamRefKey(identity) {
  return `flixbox:v2:cs-ref:${identity.mediaType}:${identity.imdbId}`;
}

function isAllowedPlayableUrl(url) {
  return (
    typeof url === "string" &&
    (/^https?:\/\//i.test(url) || url.startsWith("/api/cloudstream/hls/"))
  );
}

// Some providers expose URL expiry in a query parameter. Unknown expiry is
// treated conservatively with the configured cache TTL; URLs are never cached
// beyond an explicit expiry minus a 60-second safety margin.
function safeCachedResult(raw) {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (value?.status === "ready" && isAllowedPlayableUrl(value.url)) {
      if (/^https?:\/\//i.test(value.url)) {
        const expiry = getExplicitUrlExpiryMs(value.url);
        if (expiry !== null && expiry <= Date.now() + 60_000) return null;
      }
      return { ...value, cached: true };
    }
  } catch {}
  return null;
}

export async function resolveCloudstreamReady({
  imdbId,
  mediaType,
  season = 0,
  episode = 0,
  title,
  year,
  userSessionId = "",
}) {
  if (!title) return null;

  let cachedReference = null;
  try {
    const rawRef = await redis.get(cloudstreamRefKey({ imdbId, mediaType }));
    if (rawRef) cachedReference = JSON.parse(rawRef);
  } catch {
    cachedReference = null;
  }

  const cloud = await resolveCloudstreamSource({
    title,
    year,
    mediaType,
    season,
    episode,
    cachedReference,
    userSessionId,
  });
  const upstreamUrl = cloud?.upstreamUrl;
  if (
    (cloud?.provider !== "cloudstream" && cloud?.provider !== "streamtape") ||
    typeof upstreamUrl !== "string" ||
    !/^https?:\/\//i.test(upstreamUrl)
  ) {
    return null;
  }
  await validateCloudstreamStreamUrl(upstreamUrl);

  if (cloud.reference) {
    await redis
      .set(cloudstreamRefKey({ imdbId, mediaType }), JSON.stringify(cloud.reference), {
        EX: CLOUDSTREAM_REF_TTL_SECONDS,
      })
      .catch(() => {});
  }

  // Proxied CloudStream streams (`/proxy/...`) are wrapped in our shared same-origin HLS proxy
  const finalUrl = cloud.proxied
    ? await createCloudstreamHlsEntry(redis, upstreamUrl, { userSessionId })
    : upstreamUrl;

  return {
    status: "ready",
    provider: cloud.provider,
    url: finalUrl,
    headers: {},
    quality: cloud.quality || null,
    proxied: Boolean(cloud.proxied),
    userScoped: Boolean(cloud.proxied),
    verified: true,
    _alive: true,
    imdbId,
    mediaType,
    season,
    episode,
  };
}

async function resolveProvider({
  imdbId,
  tmdbId = "",
  mediaType,
  season,
  episode,
  title,
  originalTitle = "",
  year,
  userSessionId = "",
}) {
  // Run AIOStreams, CloudStream, and Streamtape simultaneously in parallel — whichever returns
  // a verified playable link FIRST wins immediately!
  const aioLeg = resolveAioStreamsDirect(imdbId, mediaType, season, episode, {
    title,
    originalTitle,
    year,
  }).then((aio) => {
    if (aio?.url && /^https?:\/\//i.test(aio.url)) {
      return {
        status: "ready",
        provider: "aiostreams",
        url: aio.url,
        headers: aio.headers || {},
        imdbId,
        mediaType,
        season,
        episode,
        verified: true,
        _alive: true,
        userScoped: false,
      };
    }
    throw new Error("AIOSTREAMS_NO_PLAYABLE_SOURCE");
  });

  const csLeg = resolveCloudstreamReady({
    imdbId,
    mediaType,
    season,
    episode,
    title,
    year,
    userSessionId,
  }).then((cs) => {
    if (cs?.status === "ready" && cs.url) return cs;
    throw new Error("CLOUDSTREAM_NO_PLAYABLE_SOURCE");
  });

  const stLeg = resolveStreamtapeDirect({
    tmdbId,
    imdbId,
    mediaType,
    season,
    episode,
    title,
    year,
  }).then((st) => {
    if (st?.status === "ready" && st.url) return st;
    throw new Error("STREAMTAPE_NO_PLAYABLE_SOURCE");
  });

  const winner = await Promise.any([aioLeg, csLeg, stLeg]).catch(() => null);
  if (winner) return winner;
  return { status: "unavailable", reason: "NO_PLAYABLE_SOURCE" };
}

export async function resolveImdbPlayback(input) {
  const imdbId = String(input?.imdbId || "").trim();
  if (!/^tt\d{5,12}$/.test(imdbId)) throw new Error("invalid_imdb_id");
  const rawTmdbId = String(input?.tmdbId || "").trim();
  const tmdbId = /^\d{1,12}$/.test(rawTmdbId) ? rawTmdbId : "";
  const mediaType = normalizeType(input?.mediaType);
  const season = mediaType === "tv" ? Number(input?.season) : 0;
  const episode = mediaType === "tv" ? Number(input?.episode) : 0;
  const title = String(input?.title || "").trim().slice(0, 200);
  const year = input?.year == null ? null : Number(input.year);
  const userSessionId = String(input?.userSessionId || "").trim();
  if (
    mediaType === "tv" &&
    (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1)
  ) {
    throw new Error("invalid_episode");
  }
  if (year !== null && (!Number.isInteger(year) || year < 1888 || year > 2100)) {
    throw new Error("invalid_year");
  }

  const identity = { imdbId, mediaType, season, episode };
  const globalCacheKey = imdbPlaybackKey(identity);
  const userScopedKey = userSessionId ? userCloudstreamCacheKey(identity, userSessionId) : "";
  const forceRefresh = input?.forceRefresh === true;

  if (forceRefresh) {
    await redis.del(globalCacheKey);
    if (userScopedKey) await redis.del(userScopedKey).catch(() => {});
  } else {
    const cachedGlobal = safeCachedResult(await redis.get(globalCacheKey));
    if (cachedGlobal) return cachedGlobal;
    if (userScopedKey) {
      const cachedUser = safeCachedResult(await redis.get(userScopedKey));
      if (cachedUser) return cachedUser;
    }
  }

  // Coalesce concurrent requests for the exact same title so 50 users hitting Play
  // at once trigger ONE single resolution and share the verified result immediately.
  const lockKey = `${globalCacheKey}:lock`;
  const token = randomUUID();
  const acquired = (await redis.set(lockKey, token, { NX: true, PX: LOCK_TTL_MS })) === "OK";
  if (!acquired) {
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const shared = safeCachedResult(await redis.get(globalCacheKey));
      if (shared) return shared;
    }
    return { status: "processing", imdbId, mediaType, season, episode };
  }

  try {
    if (!forceRefresh) {
      const recheck = safeCachedResult(await redis.get(globalCacheKey));
      if (recheck) return recheck;
    }
    let result = await resolveProvider({
      imdbId,
      tmdbId,
      mediaType,
      season,
      episode,
      title,
      year,
      userSessionId,
    });
    if (result.status !== "ready") {
      await new Promise((r) => setTimeout(r, 450));
      result = await resolveProvider({
        imdbId,
        tmdbId,
        mediaType,
        season,
        episode,
        title,
        year,
        userSessionId,
      });
    }
    if (result.status === "ready") {
      if (result.userScoped) {
        if (userScopedKey) {
          await redis.set(userScopedKey, JSON.stringify(result), { EX: 600 }).catch(() => {});
        }
      } else {
        // Share valid unexpired CDN playback links globally across all users
        const ttl = computePlaybackCacheTtl(result.url);
        if (ttl > 0) await redis.set(globalCacheKey, JSON.stringify(result), { EX: ttl });
      }
      await redis.del(`${globalCacheKey}:miss`).catch(() => {});
    }
    return result;
  } finally {
    await redis
      .eval(
        "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
        { keys: [lockKey], arguments: [token] }
      )
      .catch(() => {});
  }
}
