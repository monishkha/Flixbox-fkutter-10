import "dotenv/config";

function buildDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL.trim();

  const user = process.env.POSTGRES_USER || "cinemovix";
  const pass = process.env.POSTGRES_PASSWORD || "";
  const host = process.env.POSTGRES_HOST || "localhost";
  const port = process.env.POSTGRES_PORT || "5432";
  const db = process.env.POSTGRES_DB || "cinemovix";

  return `postgres://${user}:${encodeURIComponent(pass)}@${host}:${port}/${db}`;
}

function buildRedisUrl() {
  if (process.env.REDIS_URL) return process.env.REDIS_URL.trim();

  const pass = process.env.REDIS_PASSWORD || "";
  const host = process.env.REDIS_HOST || "localhost";
  const port = process.env.REDIS_PORT || "6379";

  return pass
    ? `redis://:${encodeURIComponent(pass)}@${host}:${port}/0`
    : `redis://${host}:${port}/0`;
}

export const config = {
  port: Number(process.env.PORT || process.env.APP_PORT || 3100),
  databaseUrl: buildDatabaseUrl(),
  redisUrl: buildRedisUrl(),
  tmdbApiKey: process.env.TMDB_API_KEY?.trim() || "",
  tmdbRelayUrl: process.env.TMDB_RELAY_URL?.trim().replace(/\/+$/, "") || "",
  legacyTmdbEnabled: process.env.LEGACY_TMDB_ENABLED !== "false",
  trustedProxyIps: (process.env.TRUSTED_PROXY_IPS || "127.0.0.1,::1")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
};
