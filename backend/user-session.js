import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "flixbox_uid";
const COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Signing secret from environment, falling back to a process-scoped random key.
const SIGNING_SECRET =
  String(process.env.SESSION_SECRET || "").trim() ||
  randomBytes(32).toString("base64url");

function signSessionId(uid) {
  return createHmac("sha256", SIGNING_SECRET)
    .update(uid)
    .digest("base64url");
}

function verifySignedToken(raw) {
  if (typeof raw !== "string") return null;
  const dot = raw.indexOf(".");
  if (dot <= 0) return null;

  const uid = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!UUID_RE.test(uid) || !/^[A-Za-z0-9_-]{32,64}$/.test(sig)) {
    return null;
  }

  const expected = Buffer.from(signSessionId(uid));
  const actual = Buffer.from(sig);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }

  return uid.toLowerCase();
}

export function parseCookieHeader(cookieHeader) {
  const map = new Map();
  if (typeof cookieHeader !== "string" || !cookieHeader) return map;

  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name && !map.has(name)) {
      map.set(name, val);
    }
  }
  return map;
}

export function readUserSessionId(req) {
  if (req?.flixboxUserSessionId && UUID_RE.test(req.flixboxUserSessionId)) {
    return req.flixboxUserSessionId;
  }
  const cookies = parseCookieHeader(req?.headers?.cookie);
  const raw = cookies.get(COOKIE_NAME);
  if (raw) {
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
      const verified = verifySignedToken(decoded);
      if (verified) return verified;
    } catch {
      // fall through to client session header if cookie is invalid/absent
    }
  }

  // Fallback for initial requests or environments where cross-origin cookies are blocked:
  // accept a valid UUIDv4 client session ID header so each browser/TV keeps its own session.
  const hdrSid = String(req?.headers?.["x-flixbox-session"] || "").trim().toLowerCase();
  if (UUID_RE.test(hdrSid)) {
    return hdrSid;
  }
  return null;
}

function isHttpsRequest(req) {
  if (req?.secure) return true;
  const fwdProto = String(req?.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  if (fwdProto === "https") return true;
  const origin = String(req?.headers?.origin || "").toLowerCase();
  return origin.startsWith("https://");
}

export function setUserSessionCookie(req, res, uid) {
  const token = `${uid}.${signSessionId(uid)}`;
  const attrs = [
    `${COOKIE_NAME}=${token}`,
    "Path=/",
    `Max-Age=${COOKIE_MAX_AGE_SEC}`,
    "HttpOnly",
  ];
  if (isHttpsRequest(req)) {
    attrs.push("Secure", "SameSite=None", "Partitioned");
  } else {
    attrs.push("SameSite=Lax");
  }
  res.append("Set-Cookie", attrs.join("; "));
}

/**
 * Returns the verified per-user session UUID from the browser's `flixbox_uid`
 * cookie (or `X-Flixbox-Session` UUID fallback), or mints a fresh independent UUID
 * and sets its HttpOnly cookie on the response so every user gets an isolated session.
 */
export function getOrCreateUserSession(req, res) {
  const existing = readUserSessionId(req);
  if (existing) {
    req.flixboxUserSessionId = existing;
    const cookies = parseCookieHeader(req?.headers?.cookie);
    if (!cookies.has(COOKIE_NAME) && res && !res.headersSent) {
      setUserSessionCookie(req, res, existing);
    }
    return existing;
  }

  const uid = randomUUID();
  req.flixboxUserSessionId = uid;
  if (res && !res.headersSent) {
    setUserSessionCookie(req, res, uid);
  }
  return uid;
}

/**
 * CSRF guard for cookie-authenticated POST/PUT/PATCH/DELETE endpoints:
 * verifies same-origin Origin matching Host/X-Forwarded-Host or an explicit
 * custom X-Requested-With header.
 */
export function verifySameOriginOrCustomHeader(req) {
  const xrw = String(req?.headers?.["x-requested-with"] || "").trim();
  if (xrw) return true;

  const origin = String(req?.headers?.origin || "").trim();
  if (!origin) return true;

  try {
    const parsedOrigin = new URL(origin);
    const originHost = parsedOrigin.host.toLowerCase();
    const expectedHosts = [
      String(req?.headers?.["x-forwarded-host"] || "").split(",")[0].trim().toLowerCase(),
      String(req?.headers?.host || "").trim().toLowerCase(),
    ].filter(Boolean);
    if (expectedHosts.includes(originHost)) return true;

    if (
      parsedOrigin.protocol === "https:" &&
      parsedOrigin.hostname.toLowerCase().endsWith(".run.app")
    ) {
      return true;
    }

    const extraOrigins = [
      process.env.CORS_ORIGIN || "",
      process.env.FRONTEND_URL || "",
      process.env.APP_URL || "",
    ]
      .join(",")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, "").toLowerCase())
      .filter(Boolean);
    if (extraOrigins.includes(parsedOrigin.origin.toLowerCase())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
