import { randomBytes, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { redis } from "./redis.js";
import { extractStreamtapeDirect, isStreamtapeUrl } from "./streamtape.js";

const DEFAULT_CLOUDSTREAM_URL = "http://cloudstream-desktop:6969";
const CLOUDSTREAM_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const hasExplicitCloudstreamConfig = () =>
  Boolean(
    String(
      process.env.CLOUDSTREAM_BASE_URL ||
        process.env.CLOUDSTREAM_URL ||
        ""
    ).trim()
  );

export const getCloudstreamBaseUrl = () =>
  String(
    process.env.CLOUDSTREAM_BASE_URL ||
      process.env.CLOUDSTREAM_URL ||
      DEFAULT_CLOUDSTREAM_URL
  ).replace(/\/+$/, "");

function isPublicIPv4(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = p;

  return !(
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 2) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  );
}

function isPublicIPv6(ip) {
  const value = ip.toLowerCase();

  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    return isIP(mapped) === 4 && isPublicIPv4(mapped);
  }

  return !(
    value === "::" ||
    value === "::1" ||
    value.startsWith("fc") ||
    value.startsWith("fd") ||
    /^fe[89ab]/.test(value) ||
    value.startsWith("2001:db8:") ||
    value.startsWith("ff") ||
    value.startsWith("fec")
  );
}

export async function validateCloudstreamStreamUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("cloudstream_invalid_url");
  }

  if (url.username || url.password) {
    throw new Error("cloudstream_url_credentials_blocked");
  }

  const baseValue = getCloudstreamBaseUrl();
  if (!baseValue) throw new Error("CloudStream base URL is not configured");

  const base = new URL(baseValue);
  const localProxy =
    url.origin === base.origin &&
    url.protocol === base.protocol &&
    url.pathname.startsWith("/proxy/");

  // The configured CloudStream origin is trusted only for its own proxy path.
  if (localProxy) return url;

  // All external stream URLs must use HTTPS.
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("cloudstream_external_https_required");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("cloudstream_host_blocked");
  }

  const ipType = isIP(hostname);

  if (ipType === 4 && !isPublicIPv4(hostname)) {
    throw new Error("cloudstream_private_ip_blocked");
  }

  if (ipType === 6 && !isPublicIPv6(hostname)) {
    throw new Error("cloudstream_private_ip_blocked");
  }

  if (!ipType) {
    const records = await lookup(hostname, { all: true, verbatim: true });

    if (
      !records.length ||
      records.some(record =>
        record.family === 4
          ? !isPublicIPv4(record.address)
          : !isPublicIPv6(record.address)
      )
    ) {
      throw new Error("cloudstream_dns_address_blocked");
    }
  }

  return url;
}


const USER_SESSION_TTL_SEC = 24 * 60 * 60; // 24h sliding per-user session TTL
const USER_SESSION_TTL_MS = USER_SESSION_TTL_SEC * 1000;
const MAX_USER_SESSIONS = 5000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

let cloudstreamUnreachableUntil = 0;
const userSessionMemory = new Map(); // userSessionId -> { value, expiresAt }
const userSessionInflight = new Map(); // userSessionId -> Promise<string>

function normalizeUserSessionId(userSessionId) {
  const cleaned = String(userSessionId || "").trim();
  return SAFE_SESSION_ID_RE.test(cleaned) ? cleaned : "";
}

function isValidCsSessionValue(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 2048 &&
    !/[\r\n;\s]/.test(value)
  );
}

function extractCsSessionFromHeaders(headers) {
  if (!headers) return "";
  let rawCookies = [];
  if (typeof headers.getSetCookie === "function") {
    rawCookies = headers.getSetCookie();
  } else {
    const single = headers.get("set-cookie");
    if (single) rawCookies = [single];
  }

  for (const headerLine of rawCookies) {
    const match = String(headerLine || "").match(/(?:^|,\s*|\s)cs_session=([^;\r\n,]+)/i);
    if (match?.[1]) {
      const candidate = match[1].trim();
      if (isValidCsSessionValue(candidate)) {
        return candidate;
      }
    }
  }
  return "";
}

function rememberUserSessionInMemory(uid, cookieValue) {
  if (!uid || !isValidCsSessionValue(cookieValue)) return;
  if (userSessionMemory.has(uid)) {
    userSessionMemory.delete(uid);
  }
  while (userSessionMemory.size >= MAX_USER_SESSIONS) {
    const oldestKey = userSessionMemory.keys().next().value;
    if (!oldestKey) break;
    userSessionMemory.delete(oldestKey);
  }
  userSessionMemory.set(uid, {
    value: cookieValue,
    expiresAt: Date.now() + USER_SESSION_TTL_MS,
  });
}

async function readUserSessionCookie(uid) {
  if (!uid) return "";
  const now = Date.now();
  const mem = userSessionMemory.get(uid);
  if (mem) {
    if (mem.expiresAt > now && isValidCsSessionValue(mem.value)) {
      return mem.value;
    }
    userSessionMemory.delete(uid);
  }

  try {
    const stored = await redis.get(`flixbox:v1:cs-session:${uid}`);
    if (stored && isValidCsSessionValue(stored)) {
      rememberUserSessionInMemory(uid, stored);
      return stored;
    }
  } catch {
    // Ignore transient store errors cleanly.
  }
  return "";
}

export async function saveUserCloudstreamCookie(userSessionId, cookieValue) {
  const uid = normalizeUserSessionId(userSessionId);
  if (!uid || !isValidCsSessionValue(cookieValue)) return;
  rememberUserSessionInMemory(uid, cookieValue);
  try {
    await redis.set(`flixbox:v1:cs-session:${uid}`, cookieValue, {
      EX: USER_SESSION_TTL_SEC,
    });
  } catch {
    // Keep in-memory session active even if redis store fails.
  }
}

export async function clearUserCloudstreamCookie(userSessionId) {
  const uid = normalizeUserSessionId(userSessionId);
  if (!uid) return;
  userSessionMemory.delete(uid);
  try {
    await redis.del(`flixbox:v1:cs-session:${uid}`);
  } catch {
    // ignore
  }
}

export async function hasUserCloudstreamCookie(userSessionId) {
  const uid = normalizeUserSessionId(userSessionId);
  if (!uid) return false;
  const val = await readUserSessionCookie(uid);
  return Boolean(val);
}

function isFastFailNetworkError(error) {
  const code = String(error?.cause?.code || error?.code || "").toUpperCase();
  return (
    code === "ENOTFOUND" ||
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "EAI_AGAIN"
  );
}

/**
 * Authenticates or registers a strictly user-scoped CloudStream session for `uid`.
 * Never uses a single global/shared server username, password, or cookie.
 */
export async function loginUserCloudstreamSession(userSessionId, { username = "", password = "", sessionCookie = "" } = {}) {
  const uid = normalizeUserSessionId(userSessionId);
  if (!uid) return "";

  const directCookie = String(sessionCookie || "").trim();
  if (isValidCsSessionValue(directCookie)) {
    await saveUserCloudstreamCookie(uid, directCookie);
    return directCookie;
  }

  const base = getCloudstreamBaseUrl();
  if (!base) return "";
  const baseOrigin = new URL(base).origin;
  const user = String(username || "").trim();
  const pass = String(password || "").trim();
  if (!user || !pass) return "";

  for (const loginPath of ["/api/login", "/api/auth/login", "/login"]) {
    try {
      const target = new URL(loginPath, `${base}/`);
      if (target.origin !== baseOrigin) continue;
      const res = await fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, */*",
        },
        body: JSON.stringify({ username: user, password: pass }),
        signal: AbortSignal.timeout(5000),
      });
      const minted = extractCsSessionFromHeaders(res.headers);
      await res.body?.cancel().catch(() => {});
      if (minted) {
        await saveUserCloudstreamCookie(uid, minted);
        return minted;
      }
    } catch (err) {
      if (isFastFailNetworkError(err)) break;
    }
  }
  return "";
}

/**
 * Automatically mints a brand-new, dedicated `cs_session` cookie from
 * `getCloudstreamBaseUrl()` for a specific playing user (`uid`) so every
 * user keeps their own isolated CloudStream session.
 */
async function provisionUserCloudstreamSession(uid) {
  const existingFlight = userSessionInflight.get(uid);
  if (existingFlight) return existingFlight;

  const p = (async () => {
    const base = getCloudstreamBaseUrl();
    if (!base) return "";
    const baseOrigin = new URL(base).origin;

    const tryEndpoint = async (path, init = {}) => {
      const target = new URL(path, `${base}/`);
      if (target.origin !== baseOrigin) return { minted: "", status: 0 };
      const res = await fetch(target, {
        ...init,
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      const minted = extractCsSessionFromHeaders(res.headers);
      await res.body?.cancel().catch(() => {});
      return { minted, status: res.status };
    };

    try {
      // 1. Standard CloudStream Desktop per-user auto-session bootstrap
      let sawAuthRequired = false;
      for (const bootstrapPath of ["/api/session", "/api/providers", "/"]) {
        try {
          const { minted, status } = await tryEndpoint(bootstrapPath, {
            method: "GET",
            headers: { Accept: "application/json, text/html, */*" },
          });
          if (minted) {
            await saveUserCloudstreamCookie(uid, minted);
            return minted;
          }
          if (status === 401 || status === 403) {
            sawAuthRequired = true;
          }
        } catch (err) {
          if (isFastFailNetworkError(err)) throw err;
        }
      }

      // 2. If CloudStream requires per-user account auth, provision an isolated per-user
      // guest identity (stored solely in Redis under that user's uid — never shared).
      if (sawAuthRequired) {
        const credsKey = `flixbox:v1:cs-creds:${uid}`;
        let user = "";
        let pass = "";
        try {
          const savedRaw = await redis.get(credsKey);
          if (savedRaw) {
            const parsed = JSON.parse(savedRaw);
            user = String(parsed?.username || "");
            pass = String(parsed?.password || "");
          }
        } catch {}

        if (user && pass) {
          const loggedIn = await loginUserCloudstreamSession(uid, { username: user, password: pass });
          if (loggedIn) return loggedIn;
        }

        const guestUser = `fb_${uid.replace(/[^a-z0-9]/gi, "").slice(0, 12)}_${randomBytes(2).toString("hex")}`;
        const guestPass = randomBytes(16).toString("base64url");
        for (const registerPath of ["/api/auth/register", "/api/register", "/register"]) {
          try {
            const { minted } = await tryEndpoint(registerPath, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Accept: "application/json, */*",
              },
              body: JSON.stringify({ username: guestUser, password: guestPass }),
            });
            if (minted) {
              await saveUserCloudstreamCookie(uid, minted);
              await redis
                .set(credsKey, JSON.stringify({ username: guestUser, password: guestPass }), {
                  EX: USER_SESSION_TTL_SEC,
                })
                .catch(() => {});
              return minted;
            }
          } catch (err) {
            if (isFastFailNetworkError(err)) throw err;
          }
        }
      }
    } catch {
      return "";
    }

    return "";
  })().finally(() => {
    userSessionInflight.delete(uid);
  });

  userSessionInflight.set(uid, p);
  return p;
}

export async function getCloudstreamSessionCookie(userSessionId = "", { forceRefresh = false } = {}) {
  const uid = normalizeUserSessionId(userSessionId) || `ephemeral-${randomUUID()}`;

  if (forceRefresh) {
    await clearUserCloudstreamCookie(uid);
  } else {
    const existing = await readUserSessionCookie(uid);
    if (existing) return existing;
  }

  return provisionUserCloudstreamSession(uid);
}

async function captureResponseSessionCookie(userSessionId, response) {
  const uid = normalizeUserSessionId(userSessionId);
  if (!uid || !response?.headers) return;
  const minted = extractCsSessionFromHeaders(response.headers);
  if (minted) {
    await saveUserCloudstreamCookie(uid, minted);
  }
}

async function cloudstreamFetch(path, options = {}) {
  const base = getCloudstreamBaseUrl();
  if (!base) throw new Error("CloudStream base URL is not configured");

  const { userSessionId = "", _retriedAuth = false, ...fetchOptions } = options;
  const cookie = await getCloudstreamSessionCookie(userSessionId);
  const url = new URL(path, `${base}/`);

  if (url.origin !== new URL(base).origin) {
    throw new Error("CloudStream request origin rejected");
  }

  const reqHeaders = {
    Accept: "*/*",
    ...(cookie ? { Cookie: `cs_session=${cookie}` } : {}),
    ...(fetchOptions.headers || {}),
  };

  const response = await fetch(url, {
    ...fetchOptions,
    redirect: "error",
    headers: reqHeaders,
    signal: fetchOptions.signal || AbortSignal.timeout(12_000),
  });

  await captureResponseSessionCookie(userSessionId, response);

  // If this user's cs_session expired (401/403), re-mint ONLY this user's session and retry once
  if (
    (response.status === 401 || response.status === 403) &&
    !_retriedAuth &&
    normalizeUserSessionId(userSessionId)
  ) {
    await response.body?.cancel().catch(() => {});
    const freshCookie = await getCloudstreamSessionCookie(userSessionId, {
      forceRefresh: true,
    });
    if (freshCookie && freshCookie !== cookie) {
      return cloudstreamFetch(path, {
        ...fetchOptions,
        userSessionId,
        _retriedAuth: true,
      });
    }
  }

  return response;
}

async function readSse(path, { firstLinkGraceMs = 0, firstResultGraceMs = 0, userSessionId = "" } = {}) {
  const response = await cloudstreamFetch(path, {
    userSessionId,
    headers: { Accept: "text/event-stream" },
    signal: AbortSignal.timeout(9_000)
  });

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`CloudStream SSE HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  let buffer = "";
  let firstLinkAt = 0;
  const activeGraceMs = firstLinkGraceMs || firstResultGraceMs;

  try {
    while (true) {
      let readResult;

      if (firstLinkAt && activeGraceMs > 0) {
        const remaining = firstLinkAt + activeGraceMs - Date.now();

        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }

        let graceTimer;
        const outcome = await Promise.race([
          reader.read().then(result => ({ type: "read", result })),
          new Promise(resolve => {
            graceTimer = setTimeout(
              () => resolve({ type: "grace" }),
              remaining
            );
          })
        ]);

        clearTimeout(graceTimer);

        if (outcome.type === "grace") {
          await reader.cancel().catch(() => {});
          break;
        }

        readResult = outcome.result;
      } else {
        readResult = await reader.read();
      }

      const { value, done } = readResult;
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");

        let event = "message";
        const data = [];

        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          if (line.startsWith("data:")) data.push(line.slice(5).trim());
        }

        if (data.length) {
          const raw = data.join("\n");
          try {
            const parsedEvt = JSON.parse(raw);
            events.push({ event, data: parsedEvt });

            if (firstLinkGraceMs > 0 && event === "link" && !firstLinkAt) {
              firstLinkAt = Date.now();
            } else if (
              firstResultGraceMs > 0 &&
              event === "results" &&
              Array.isArray(parsedEvt?.items) &&
              parsedEvt.items.length > 0 &&
              !firstLinkAt
            ) {
              firstLinkAt = Date.now();
            }
          } catch {
            if (event !== "done") {
              throw new Error("CloudStream returned malformed SSE JSON");
            }
          }
        }

        if (event === "done") return events;
      }

      if (buffer.length > 2_000_000) {
        throw new Error("CloudStream SSE response exceeded limit");
      }
    }
  } finally {
    reader.releaseLock();
  }

  return events;
}

function normalizeTitle(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function cleanTitleForMatch(value) {
  return String(value || "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\((?:19|20)\d{2}\)/g, " ")
    .replace(
      /\b(hindi|english|dual\s*audio|multi\s*audio|dubbed|full\s*movie|download|watch\s*online|hdrip|web-?dl|bluray|brrip|480p|720p|1080p|2160p|4k|uhd|camrip|hdcam)\b/gi,
      " "
    )
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreCloudstreamTitleMatch(candidateName, expectedTitle, expectedYear) {
  const rawExpected = normalizeTitle(expectedTitle);
  const rawActual = normalizeTitle(candidateName);
  if (!rawExpected || !rawActual) return 0;

  const cleanExpected = cleanTitleForMatch(expectedTitle);
  const cleanActual = cleanTitleForMatch(candidateName);
  const compactExpected = normalizeTitle(cleanExpected) || rawExpected;
  const compactActual = normalizeTitle(cleanActual) || rawActual;

  let score = 0;
  if (rawActual === rawExpected || compactActual === compactExpected) {
    score = 100;
  } else if (
    compactActual.startsWith(compactExpected) ||
    compactExpected.startsWith(compactActual) ||
    compactActual.includes(compactExpected)
  ) {
    score = 80;
  } else {
    const expTokens = cleanExpected.split(" ").filter((t) => t.length >= 2);
    const actTokens = new Set(cleanActual.split(" ").filter((t) => t.length >= 2));
    if (expTokens.length > 0 && actTokens.size > 0) {
      const hits = expTokens.filter((t) => actTokens.has(t)).length;
      const ratio = hits / expTokens.length;
      if (ratio >= 0.75) {
        score = Math.round(65 + ratio * 20);
      } else if (expTokens.length >= 3 && ratio >= 0.6) {
        score = 55;
      }
    }
  }

  if (score > 0 && expectedYear) {
    const yearsInName = String(candidateName || "").match(/\b(19\d{2}|20\d{2})\b/g);
    if (yearsInName?.length) {
      if (yearsInName.includes(String(expectedYear))) {
        score += 15;
      } else if (
        yearsInName.every((y) => Math.abs(Number(y) - Number(expectedYear)) > 1)
      ) {
        score -= 25;
      }
    }
  }

  return Math.max(0, score);
}

function chooseSearchResult(items, title, year) {
  if (!normalizeTitle(title)) return null;

  const candidates = items
    .filter(item =>
      item &&
      typeof item.name === "string" &&
      typeof item.url === "string" &&
      /^https?:\/\//i.test(item.url)
    )
    .map(item => ({
      item,
      score: scoreCloudstreamTitleMatch(item.name, title, year),
    }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  return candidates[0]?.item || null;
}

function choosePlayableLinks(links) {
  const qualityRank = value => {
    const text = String(value || "").toLowerCase();
    const match = text.match(/(2160|1440|1080|720|576|540|480|360)p?/);
    return match ? Number(match[1]) : 0;
  };

  return links
    .filter(link =>
      link &&
      link.playable !== false &&
      link.drm !== true &&
      String(link.type || "VIDEO").toUpperCase() !== "SUBTITLE" &&
      typeof link.id === "string" &&
      link.id.trim()
    )
    .sort((a, b) => {
      const aHindi = /hindi/i.test(`${a.name || ""} ${a.source || ""}`) ? 1 : 0;
      const bHindi = /hindi/i.test(`${b.name || ""} ${b.source || ""}`) ? 1 : 0;

      return (
        bHindi - aHindi ||
        qualityRank(b.qualityLabel || b.quality) -
          qualityRank(a.qualityLabel || a.quality)
      );
    });
}

async function readCloudstreamProbeText(response, limit = 262144) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("cloudstream_probe_body_missing");

  const decoder = new TextDecoder();
  let text = "";
  let size = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("cloudstream_probe_too_large");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  return text;
}

async function fetchCloudstreamProbeUrl(value, signal, userSessionId = "", { useRange = true } = {}) {
  let current = value;
  const initialLooksHls = /\.m3u8(?:[?#]|$)/i.test(String(value || "")) || String(value || "").toLowerCase().includes("/m3u8/");

  for (let hop = 0; hop <= 8; hop++) {
    await validateCloudstreamStreamUrl(current);

    const requestHeaders = {
      "User-Agent": CLOUDSTREAM_BROWSER_UA,
      Accept: "*/*",
      "Accept-Encoding": "identity"
    };
    if (useRange && !initialLooksHls) {
      requestHeaders.Range = "bytes=0-4095";
    }

    // CloudStream session is sent ONLY to the configured CloudStream origin.
    const cloudstreamOrigin = new URL(getCloudstreamBaseUrl()).origin;
    if (new URL(current).origin === cloudstreamOrigin) {
      const cookie = await getCloudstreamSessionCookie(userSessionId);
      if (cookie) {
        requestHeaders.Cookie = `cs_session=${cookie}`;
      }
    }

    const response = await fetch(current, {
      method: "GET",
      headers: requestHeaders,
      redirect: "manual",
      signal: signal || AbortSignal.timeout(10000)
    });

    if (new URL(current).origin === cloudstreamOrigin) {
      await captureResponseSessionCookie(userSessionId, response);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location || hop === 8) {
        throw new Error("cloudstream_probe_redirect_limit");
      }
      current = new URL(location, current).toString();
      continue;
    }

    return { response, finalUrl: current };
  }

  throw new Error("cloudstream_probe_failed");
}

async function verifyCloudstreamPlayableUrl(value, signal, userSessionId = "") {
  let probe = await fetchCloudstreamProbeUrl(value, signal, userSessionId, { useRange: true });
  if ([403, 405, 416, 501, 502].includes(probe.response.status)) {
    await probe.response.body?.cancel().catch(() => {});
    probe = await fetchCloudstreamProbeUrl(value, signal, userSessionId, { useRange: false });
  }
  const { response, finalUrl } = probe;

  if (response.status !== 200 && response.status !== 206) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`cloudstream_probe_http_${response.status}`);
  }

  const type = (response.headers.get("content-type") || "").toLowerCase();
  const isHls =
    /mpegurl/.test(type) ||
    /\.m3u8(?:[?#]|$)/i.test(new URL(finalUrl).pathname);

  if (isHls) {
    const playlist = (await readCloudstreamProbeText(response))
      .replace(/^\uFEFF/, "").trimStart();

    if (!playlist.startsWith("#EXTM3U")) {
      throw new Error("cloudstream_invalid_hls_playlist");
    }

    const lines = playlist.split(/\r?\n/);
    const children = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      if (line.startsWith("#") && /URI="/i.test(line)) {
        for (const match of line.matchAll(/URI="([^"]+)"/gi)) {
          if (/\.m3u8(?:[?#]|$)/i.test(match[1])) {
            children.push(new URL(match[1], finalUrl).toString());
          }
        }
      }

      if (line.startsWith("#EXT-X-STREAM-INF")) {
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j].trim();
          if (!next || next.startsWith("#")) continue;
          children.push(new URL(next, finalUrl).toString());
          break;
        }
      }
    }

    if (children.length) {
      const checks = children.map(async childUrl => {
        const child = await fetchCloudstreamProbeUrl(childUrl, signal, userSessionId);
        if (!child.response.ok) {
          await child.response.body?.cancel().catch(() => {});
          throw new Error(`cloudstream_hls_child_http_${child.response.status}`);
        }
        const childText = (await readCloudstreamProbeText(child.response))
          .replace(/^\uFEFF/, "").trimStart();
        if (!childText.startsWith("#EXTM3U")) {
          throw new Error("cloudstream_invalid_hls_child");
        }
        return true;
      });

      await Promise.any(checks);
    }

    return { finalUrl, contentType: type, status: response.status };
  }

  await response.body?.cancel().catch(() => {});

  const isVideo =
    type.startsWith("video/") ||
    type.includes("application/octet-stream") ||
    type.includes("application/x-matroska") ||
    type.includes("application/mp4");

  if (!isVideo) {
    throw new Error(`cloudstream_invalid_video_content_type:${type}`);
  }

  return { finalUrl, contentType: type, status: response.status };
}

export async function resolveCloudstreamSource({
  title,
  year,
  mediaType = "movie",
  season = 0,
  episode = 0,
  cachedReference = null,
  userSessionId = ""
}) {
  try {
    if (!title || !["movie", "tv"].includes(mediaType)) return null;
    if (Date.now() < cloudstreamUnreachableUntil) return null;

    const query = new URLSearchParams({ q: title });
    let searchEvents = [];

    let searchError = null;

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        searchEvents = await readSse(`/api/search?${query}`, {
          firstResultGraceMs: 450,
          userSessionId
        });
        searchError = null;
        cloudstreamUnreachableUntil = 0;
        break;
      } catch (error) {
        searchError = error;

        if (isFastFailNetworkError(error)) {
          cloudstreamUnreachableUntil = Date.now() + 60_000;
          break;
        }

        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
    }

    if (searchError && !cachedReference) {
      return null;
    }

    const allItems = searchEvents
      .filter(event => event.event === "results")
      .flatMap(event => {
        const payload = event.data;
        if (!payload || !Array.isArray(payload.items)) return [];
        return payload.items.map(item => ({
          ...item,
          provider: payload.provider || item.provider
        }));
      });

    const matched = allItems
      .filter(item =>
        item &&
        typeof item.provider === "string" &&
        item.provider.trim() &&
        typeof item.name === "string" &&
        typeof item.url === "string" &&
        /^https?:\/\//i.test(item.url)
      )
      .map(item => ({
        item,
        score: scoreCloudstreamTitleMatch(item.name, title, year),
      }))
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map(entry => entry.item);

    // Cached provider is an additional candidate, not an exclusive choice.
    if (
      cachedReference &&
      typeof cachedReference.provider === "string" &&
      typeof cachedReference.url === "string" &&
      /^https?:\/\//i.test(cachedReference.url)
    ) {
      matched.unshift({
        provider: cachedReference.provider,
        name: cachedReference.name || title,
        url: cachedReference.url
      });
    }

    const seen = new Set();
    const candidates = matched.filter(item => {
      const key = `${item.provider.toLowerCase()}|${item.url}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    if (!candidates.length) return null;

    console.info("[CLOUDSTREAM] PARALLEL PROVIDER SEARCH:", {
      title,
      providers: [...new Set(candidates.map(item => item.provider))],
      candidates: candidates.length
    });

    async function resolveOneProvider(selected) {
      try {
        const detailQuery = new URLSearchParams({
          provider: selected.provider,
          url: selected.url
        });

        const detailResponse = await cloudstreamFetch(
          `/api/load?${detailQuery}`,
          { userSessionId, signal: AbortSignal.timeout(6000) }
        );

        if (!detailResponse.ok) {
          throw new Error(`load_http_${detailResponse.status}`);
        }

        const detail = await detailResponse.json();
        let targetData = null;

        if (mediaType === "tv" && season > 0 && episode > 0) {
          const allEpisodes = [];
          if (Array.isArray(detail?.episodes)) {
            allEpisodes.push(...detail.episodes);
          }
          if (Array.isArray(detail?.seasons)) {
            for (const sObj of detail.seasons) {
              if (Array.isArray(sObj?.episodes)) {
                allEpisodes.push(...sObj.episodes);
              }
            }
          }
          const matchedEp =
            allEpisodes.find(
              ep =>
                Number(ep?.season ?? ep?.seasonNumber ?? 1) === Number(season) &&
                Number(ep?.episode ?? ep?.episodeNumber ?? 0) === Number(episode)
            ) ||
            (Number(season) === 1
              ? allEpisodes.find(
                  ep => Number(ep?.episode ?? ep?.episodeNumber ?? 0) === Number(episode)
                )
              : null);
          if (matchedEp) {
            targetData = matchedEp.data ?? matchedEp.movieData ?? matchedEp.url ?? null;
          }
        }

        if (targetData == null) {
          targetData = detail?.movieData;
        }

        if (typeof targetData === "string") {
          try {
            const parsed = JSON.parse(targetData);
            targetData = parsed;
          } catch {
            // Keep string payload if CloudStream expects raw data string
          }
        }

        const serializedData =
          typeof targetData === "string"
            ? targetData.trim()
            : Array.isArray(targetData) && targetData.length
              ? JSON.stringify(targetData)
              : targetData && typeof targetData === "object"
                ? JSON.stringify(targetData)
                : "";

        if (!serializedData) {
          throw new Error("provider_movie_data_missing");
        }

        const linkQuery = new URLSearchParams({
          provider: selected.provider,
          data: serializedData,
          fresh: "1"
        });

        // Return almost immediately on first playable link from CloudStream SSE.
        const linkEvents = await readSse(
          `/api/links?${linkQuery}`,
          { firstLinkGraceMs: 100, userSessionId }
        );
        const links = linkEvents
          .filter(event => event.event === "link")
          .map(event => event.data);

        const playableLinks = choosePlayableLinks(links);
        if (!playableLinks.length) {
          throw new Error("provider_no_playable_links");
        }

        console.info("[CLOUDSTREAM] PARALLEL LINKS START:", {
          provider: selected.provider,
          playableLinks: playableLinks.length
        });

        const linkControllers = [];

        const linkAttempts = playableLinks.map(async chosen => {
          const controller = new AbortController();
          linkControllers.push({ id: chosen.id, controller });

          try {
            const streamQuery = new URLSearchParams({ link: chosen.id });
            const streamResponse = await cloudstreamFetch(
              `/api/stream?${streamQuery}`,
              {
                userSessionId,
                signal: controller.signal
              }
            );

            if (!streamResponse.ok) {
              throw new Error(`stream_http_${streamResponse.status}`);
            }

            const rawBody = (await streamResponse.text()).trim();
            let stream;

            try {
              stream = JSON.parse(rawBody);
            } catch {
              stream = rawBody;
            }

            const streamUrlValue =
              typeof stream === "string" ? stream : stream?.url;

            if (
              typeof streamUrlValue !== "string" ||
              !streamUrlValue.trim()
            ) {
              throw new Error("provider_stream_url_missing");
            }

            const baseUrl = new URL(`${getCloudstreamBaseUrl()}/`);
            const streamUrl = new URL(streamUrlValue.trim(), baseUrl);

            const isLocalProxy =
              streamUrlValue.trim().startsWith("/proxy/") &&
              streamUrl.origin === baseUrl.origin;

            const isExternalHttps =
              ["http:", "https:"].includes(streamUrl.protocol) &&
              !streamUrl.username &&
              !streamUrl.password;

            if (!isLocalProxy && !isExternalHttps) {
              throw new Error("provider_stream_url_unsafe");
            }

            // If a CloudStream provider returns a Streamtape embed/watch URL,
            // scrape it into a direct verified MP4 stream automatically.
            if (!isLocalProxy && isStreamtapeUrl(streamUrl.toString())) {
              const extracted = await extractStreamtapeDirect(streamUrl.toString(), {
                signal: controller.signal,
              });
              if (!extracted?.url) {
                throw new Error("cloudstream_streamtape_extract_failed");
              }
              return {
                chosen,
                controller,
                result: {
                  provider: "streamtape",
                  reference: {
                    provider: selected.provider,
                    name: selected.name || title,
                    url: selected.url,
                  },
                  upstreamUrl: extracted.url,
                  quality: chosen.qualityLabel || chosen.quality || extracted.quality || "720p",
                  proxied: false,
                },
              };
            }

            // verifyCloudstreamPlayableUrl already performs URL validation
            // and the actual playback probe. Avoid the duplicate network check.
            const verified = await verifyCloudstreamPlayableUrl(
              streamUrl.toString(),
              controller.signal,
              userSessionId
            );

            console.info("[CLOUDSTREAM] LINK PLAYABLE:", {
              provider: selected.provider,
              quality: chosen.qualityLabel || chosen.quality || null,
              contentType: verified.contentType
            });

            return {
              chosen,
              controller,
              result: {
                provider: "cloudstream",
                reference: {
                  provider: selected.provider,
                  name: selected.name || title,
                  url: selected.url
                },
                upstreamUrl: streamUrl.toString(),
                quality: chosen.qualityLabel || chosen.quality || null,
                proxied: isLocalProxy
              }
            };
          } catch (error) {
            if (process.env.DEBUG_STREAM_PROBES === "1") {
              console.debug("[CLOUDSTREAM] link skipped:", selected.provider, chosen.qualityLabel || chosen.quality || null, error?.message || "unknown");
            }
            throw error;
          }
        });

        const winningLink = await Promise.any(linkAttempts).catch(() => null);

        // Stop losing link requests after a verified winner is found.
        for (const entry of linkControllers) {
          if (entry.controller !== winningLink?.controller) {
            entry.controller.abort();
          }
        }

        if (!winningLink) {
          throw new Error("provider_all_playable_links_failed");
        }

        console.info("[CLOUDSTREAM] FIRST PLAYABLE LINK WON:", {
          provider: selected.provider,
          quality: winningLink.result.quality
        });

        return winningLink.result;
      } catch (error) {
        if (process.env.DEBUG_STREAM_PROBES === "1") {
          console.debug("[CLOUDSTREAM] provider skipped:", selected.provider, error?.message || "unknown");
        }
        throw error;
      }
    }

    const attempts = candidates.map(item => resolveOneProvider(item));
    const winner = await Promise.any(attempts).catch(() => null);

    if (!winner) {
      return null;
    }

    console.info("[CLOUDSTREAM] FIRST PLAYABLE PROVIDER WON:", {
      provider: winner.reference.provider,
      quality: winner.quality
    });

    return winner;
  } catch (error) {
    console.warn("[CLOUDSTREAM] Resolution skipped:", {
      error: error?.message || "unknown"
    });
    return null;
  }
}

