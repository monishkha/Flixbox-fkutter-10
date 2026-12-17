import Redis from "ioredis";

// Dual-mode Redis client: connects to real Redis when REDIS_URL is set (e.g. Docker Compose),
// and seamlessly falls back to in-memory TTL storage when REDIS_URL is omitted (e.g. AI Studio runtime).

const store = new Map();

function readEntry(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (entry.expiresAt !== null && Date.now() >= entry.expiresAt) {
    store.delete(key);
    return null;
  }
  return entry;
}

const memoryStore = {
  async ping() {
    return "PONG";
  },
  async get(key) {
    const entry = readEntry(String(key));
    return entry ? entry.value : null;
  },
  async set(key, value, options = {}) {
    const k = String(key);
    if (options && options.NX) {
      if (readEntry(k) !== null) return null;
    }
    let expiresAt = null;
    if (options && typeof options.PX === "number" && options.PX > 0) {
      expiresAt = Date.now() + options.PX;
    } else if (options && typeof options.EX === "number" && options.EX > 0) {
      expiresAt = Date.now() + options.EX * 1000;
    }
    store.set(k, { value: String(value), expiresAt });
    return "OK";
  },
  async del(...keys) {
    let removed = 0;
    for (const raw of keys.flat()) {
      if (store.delete(String(raw))) removed += 1;
    }
    return removed;
  },
  async eval(_script, opts = {}) {
    const key = Array.isArray(opts.keys) ? String(opts.keys[0] ?? "") : "";
    const expected = Array.isArray(opts.arguments) ? String(opts.arguments[0] ?? "") : "";
    if (!key) return 0;
    const entry = readEntry(key);
    if (entry && entry.value === expected) {
      store.delete(key);
      return 1;
    }
    return 0;
  },
};

const REDIS_URL = String(process.env.REDIS_URL || "").trim();
let ioClient = null;
let ioReady = false;

if (REDIS_URL) {
  try {
    ioClient = new Redis(REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
      connectTimeout: 4000,
      retryStrategy(times) {
        if (times > 5) return null;
        return Math.min(times * 400, 2000);
      },
    });
    ioClient.on("ready", () => {
      ioReady = true;
    });
    ioClient.on("close", () => {
      ioReady = false;
    });
    ioClient.on("end", () => {
      ioReady = false;
    });
    ioClient.on("error", () => {
      ioReady = false;
    });
    void ioClient.connect().catch(() => {
      ioReady = false;
    });
  } catch {
    ioClient = null;
  }
}

export const redis = {
  get isOpen() {
    return ioClient ? ioReady : true;
  },
  on() {
    return this;
  },
  async connect() {
    if (ioClient) {
      try {
        await ioClient.connect();
        ioReady = true;
      } catch {
        ioReady = false;
      }
    }
  },
  async quit() {
    if (ioClient) {
      try {
        await ioClient.quit();
      } catch {
        // ignore
      }
      ioReady = false;
    }
  },
  async ping() {
    if (ioClient && ioReady) {
      try {
        return await ioClient.ping();
      } catch {
        // fall through to memory fallback
      }
    }
    return memoryStore.ping();
  },
  async get(key) {
    if (ioClient && ioReady) {
      try {
        return await ioClient.get(String(key));
      } catch {
        // fall through
      }
    }
    return memoryStore.get(key);
  },
  async set(key, value, options = {}) {
    if (ioClient && ioReady) {
      try {
        const args = [String(key), String(value)];
        if (options && typeof options.PX === "number" && options.PX > 0) {
          args.push("PX", String(Math.floor(options.PX)));
        } else if (options && typeof options.EX === "number" && options.EX > 0) {
          args.push("EX", String(Math.floor(options.EX)));
        }
        if (options && options.NX) {
          args.push("NX");
        }
        return await ioClient.set(...args);
      } catch {
        // fall through
      }
    }
    return memoryStore.set(key, value, options);
  },
  async del(...keys) {
    const flat = keys.flat().map(String);
    if (flat.length === 0) return 0;
    if (ioClient && ioReady) {
      try {
        return await ioClient.del(...flat);
      } catch {
        // fall through
      }
    }
    return memoryStore.del(...flat);
  },
  async eval(script, opts = {}) {
    if (ioClient && ioReady) {
      try {
        const keyList = Array.isArray(opts.keys) ? opts.keys.map(String) : [];
        const argList = Array.isArray(opts.arguments) ? opts.arguments.map(String) : [];
        if (keyList.length > 0) {
          return await ioClient.eval(
            `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`,
            keyList.length,
            ...keyList,
            ...argList
          );
        }
      } catch {
        // fall through
      }
    }
    return memoryStore.eval(script, opts);
  },
};

export async function connectRedis() {
  await redis.connect();
}

export const READY_TTL = 3 * 60 * 60;
export const DOWNLOADING_TTL = 2 * 60;

export const cacheKeys = {
  ready: (id) => `jit:v1:ready:${id}`,
  downloading: (id) => `jit:v1:downloading:${id}`,
  lock: (id) => `jit:v1:lock:${id}`,
};

export async function releaseLease(key, token) {
  await redis.eval("unlock", { keys: [key], arguments: [token] });
}

export const PLAY_URL_TTL = 3 * 60 * 60;

export const playbackUrlKey = (
  tmdbId,
  mediaType,
  season = 0,
  episode = 0,
  clientHash = "shared"
) => `jit:v2:playurl:${mediaType}:${tmdbId}:${season}:${episode}:${clientHash}`;

export async function getCachedPlaybackUrl(key) {
  return redis.get(key);
}

export async function deleteCachedPlaybackUrl(key) {
  await redis.del(key, `${key}:provider`);
}

export async function saveCachedPlaybackUrl(key, url) {
  await redis.set(key, url, { EX: PLAY_URL_TTL });
}
