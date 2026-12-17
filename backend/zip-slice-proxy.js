import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchValidated } from "./aio-hls-proxy.js";
import { redis } from "./redis.js";

const ZIP_SLICE_PREFIX = "jit:v1:zip-slice:";
const ZIP_SLICE_TTL_SEC = 10800; // 3 hours
const VIDEO_EXT_RE = /\.(mkv|mp4|webm|m4v|mov|ts)$/i;

function safeHeaders(input = {}) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (
      ["referer", "origin", "user-agent", "cookie", "authorization"].includes(k.toLowerCase()) &&
      typeof v === "string" &&
      !/[\r\n]/.test(v)
    ) {
      out[k] = v;
    }
  }
  return out;
}

async function fetchRangeBuffer(url, headers, start, end, signal) {
  const { response, finalUrl } = await fetchValidated(
    url,
    headers,
    `bytes=${start}-${end}`,
    null,
    signal
  );
  if (response.status !== 206 && response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`zip_range_http_${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) return { buf: Buffer.alloc(0), finalUrl: String(finalUrl || url) };
  const chunks = [];
  let total = 0;
  const maxAllowed = Math.max(4096, end - start + 1 + 4096);
  try {
    while (total < maxAllowed) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done || !value) break;
      const b = Buffer.from(value);
      chunks.push(b);
      total += b.length;
    }
  } finally {
    try { await reader.cancel(); } catch {}
  }
  return {
    buf: chunks.length ? Buffer.concat(chunks, total) : Buffer.alloc(0),
    finalUrl: String(finalUrl || url),
  };
}

function findEocd(tailBuf) {
  // Scan backwards for End of Central Directory signature 0x06054b50
  for (let i = tailBuf.length - 22; i >= 0; i--) {
    if (
      tailBuf[i] === 0x50 &&
      tailBuf[i + 1] === 0x4b &&
      tailBuf[i + 2] === 0x05 &&
      tailBuf[i + 3] === 0x06
    ) {
      const commentLen = tailBuf.readUInt16LE(i + 20);
      if (i + 22 + commentLen <= tailBuf.length) {
        return {
          eocdIndex: i,
          cdSize: tailBuf.readUInt32LE(i + 12),
          cdOffset: tailBuf.readUInt32LE(i + 16),
        };
      }
    }
  }
  return null;
}

function readUInt64LEAsSafeNumber(buf, offset) {
  const big = buf.readBigUInt64LE(offset);
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) return -1;
  return Number(big);
}

function parseCentralDirectory(cdBuf) {
  const entries = [];
  let pos = 0;
  while (pos + 46 <= cdBuf.length) {
    if (
      cdBuf[pos] !== 0x50 ||
      cdBuf[pos + 1] !== 0x4b ||
      cdBuf[pos + 2] !== 0x01 ||
      cdBuf[pos + 3] !== 0x02
    ) {
      break;
    }
    const method = cdBuf.readUInt16LE(pos + 10);
    let compSize = cdBuf.readUInt32LE(pos + 20);
    let uncompSize = cdBuf.readUInt32LE(pos + 24);
    const nameLen = cdBuf.readUInt16LE(pos + 28);
    const extraLen = cdBuf.readUInt16LE(pos + 30);
    const commentLen = cdBuf.readUInt16LE(pos + 32);
    let localOffset = cdBuf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const extraStart = nameStart + nameLen;
    const nextPos = extraStart + extraLen + commentLen;
    if (nextPos > cdBuf.length) break;

    const name = cdBuf.subarray(nameStart, extraStart).toString("utf8");

    // Parse ZIP64 Extended Information Extra Field (header ID 0x0001) for >4 GB season packs
    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      let ex = extraStart;
      const exEnd = extraStart + extraLen;
      while (ex + 4 <= exEnd) {
        const headerId = cdBuf.readUInt16LE(ex);
        const dataSize = cdBuf.readUInt16LE(ex + 2);
        const fieldStart = ex + 4;
        const fieldEnd = Math.min(exEnd, fieldStart + dataSize);
        if (headerId === 0x0001) {
          let cursor = fieldStart;
          if (uncompSize === 0xffffffff && cursor + 8 <= fieldEnd) {
            uncompSize = readUInt64LEAsSafeNumber(cdBuf, cursor);
            cursor += 8;
          }
          if (compSize === 0xffffffff && cursor + 8 <= fieldEnd) {
            compSize = readUInt64LEAsSafeNumber(cdBuf, cursor);
            cursor += 8;
          }
          if (localOffset === 0xffffffff && cursor + 8 <= fieldEnd) {
            localOffset = readUInt64LEAsSafeNumber(cdBuf, cursor);
            cursor += 8;
          }
          break;
        }
        ex = fieldEnd;
      }
    }

    entries.push({
      name,
      method,
      compSize,
      uncompSize,
      localOffset,
    });
    pos = nextPos;
  }
  return entries;
}

function matchEpisodeEntry(entries, season, episode) {
  const s = Number(season);
  const e = Number(episode);
  if (!Number.isInteger(s) || s < 1 || !Number.isInteger(e) || e < 1) return null;

  const videoStoreEntries = entries.filter(
    (entry) =>
      entry &&
      entry.method === 0 && // STORE (uncompressed) only — streamable via native HTTP Range!
      entry.uncompSize >= 5 * 1024 * 1024 &&
      entry.localOffset >= 0 &&
      VIDEO_EXT_RE.test(entry.name) &&
      !/sample|trailer|extras|bonus/i.test(entry.name)
  );
  if (!videoStoreEntries.length) return null;

  const exactSeRe = new RegExp(
    `(?:^|[^a-z0-9])(?:s0?${s}[\\s._-]*(?:ep?\\.?[\\s._-]*)0?${e}|${s}x0?${e})(?!\\d)`,
    "i"
  );
  const exact = videoStoreEntries.find((entry) => exactSeRe.test(entry.name));
  if (exact) return exact;

  // Fallback for single-season packs named "Episode 06.mkv" or "E06 - Title.mkv" or "06.mkv"
  const epOnlyRe = new RegExp(
    `(?:^|[^a-z0-9])(?:episode|ep\\.?|e)[\\s._-]*0?${e}(?!\\d)`,
    "i"
  );
  const epMatch = videoStoreEntries.find((entry) => {
    const seOther = entry.name.match(/\bs0?(\d{1,2})[\s._-]*(?:ep?\.?[\s._-]*)0?(\d{1,3})(?!\d)/i);
    if (seOther && Number(seOther[1]) !== s) return false;
    return epOnlyRe.test(entry.name);
  });
  if (epMatch) return epMatch;

  return null;
}

/**
 * Inspects an uncompressed (STORE / method 0) remote ZIP season-pack over HTTP Range
 * and registers a virtual byte-range slice for the exact requested episode.
 */
export async function resolveUncompressedZipEpisode({
  url,
  headers = {},
  totalSize,
  season,
  episode,
  signal,
}) {
  if (
    !url ||
    typeof totalSize !== "number" ||
    !Number.isFinite(totalSize) ||
    totalSize < 20 * 1024 * 1024 ||
    !season ||
    !episode
  ) {
    return null;
  }

  const cleanHeaders = safeHeaders(headers);
  const tailLen = Math.min(65557, totalSize);
  const tailStart = totalSize - tailLen;

  const { buf: tailBuf, finalUrl } = await fetchRangeBuffer(
    url,
    cleanHeaders,
    tailStart,
    totalSize - 1,
    signal
  );
  if (tailBuf.length < 22) return null;

  const eocd = findEocd(tailBuf);
  if (!eocd) return null;

  let cdSize = eocd.cdSize;
  let cdOffset = eocd.cdOffset;

  // Handle ZIP64 End of Central Directory Locator (20 bytes immediately preceding EOCD)
  if (cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locIdx = eocd.eocdIndex - 20;
    if (
      locIdx >= 0 &&
      tailBuf[locIdx] === 0x50 &&
      tailBuf[locIdx + 1] === 0x4b &&
      tailBuf[locIdx + 2] === 0x06 &&
      tailBuf[locIdx + 3] === 0x07
    ) {
      const zip64EocdOffset = readUInt64LEAsSafeNumber(tailBuf, locIdx + 8);
      if (zip64EocdOffset < 0 || zip64EocdOffset + 56 > totalSize) return null;
      let z64Buf;
      if (zip64EocdOffset >= tailStart && zip64EocdOffset - tailStart + 56 <= tailBuf.length) {
        z64Buf = tailBuf.subarray(zip64EocdOffset - tailStart, zip64EocdOffset - tailStart + 56);
      } else {
        const fetched = await fetchRangeBuffer(
          finalUrl,
          cleanHeaders,
          zip64EocdOffset,
          zip64EocdOffset + 55,
          signal
        );
        z64Buf = fetched.buf;
      }
      if (
        z64Buf.length < 56 ||
        z64Buf[0] !== 0x50 ||
        z64Buf[1] !== 0x4b ||
        z64Buf[2] !== 0x06 ||
        z64Buf[3] !== 0x06
      ) {
        return null;
      }
      cdSize = readUInt64LEAsSafeNumber(z64Buf, 40);
      cdOffset = readUInt64LEAsSafeNumber(z64Buf, 48);
    } else {
      return null;
    }
  }

  if (cdSize <= 0 || cdSize > 512 * 1024 || cdOffset < 0 || cdOffset + cdSize > totalSize) {
    return null;
  }

  let cdBuf;
  if (cdOffset >= tailStart && cdOffset - tailStart + cdSize <= tailBuf.length) {
    cdBuf = tailBuf.subarray(cdOffset - tailStart, cdOffset - tailStart + cdSize);
  } else {
    const fetched = await fetchRangeBuffer(
      finalUrl,
      cleanHeaders,
      cdOffset,
      cdOffset + cdSize - 1,
      signal
    );
    cdBuf = fetched.buf;
  }

  const entries = parseCentralDirectory(cdBuf);
  const match = matchEpisodeEntry(entries, season, episode);
  if (!match) return null;

  // Read Local File Header (30 bytes) + initial video magic bytes in ONE Range request!
  const lfhProbeEnd = Math.min(totalSize - 1, match.localOffset + 512);
  const { buf: lfhBuf } = await fetchRangeBuffer(
    finalUrl,
    cleanHeaders,
    match.localOffset,
    lfhProbeEnd,
    signal
  );
  if (
    lfhBuf.length < 30 ||
    lfhBuf[0] !== 0x50 ||
    lfhBuf[1] !== 0x4b ||
    lfhBuf[2] !== 0x03 ||
    lfhBuf[3] !== 0x04
  ) {
    return null;
  }

  const lfhNameLen = lfhBuf.readUInt16LE(26);
  const lfhExtraLen = lfhBuf.readUInt16LE(28);
  const dataStart = match.localOffset + 30 + lfhNameLen + lfhExtraLen;
  const dataLength = match.uncompSize;
  const dataEnd = dataStart + dataLength - 1;
  if (dataStart < 0 || dataLength <= 0 || dataEnd >= totalSize) return null;

  let headBytes;
  const relHead = 30 + lfhNameLen + lfhExtraLen;
  if (relHead + 32 <= lfhBuf.length) {
    headBytes = lfhBuf.subarray(relHead, relHead + 32);
  } else {
    const fetched = await fetchRangeBuffer(
      finalUrl,
      cleanHeaders,
      dataStart,
      Math.min(dataEnd, dataStart + 63),
      signal
    );
    headBytes = fetched.buf;
  }

  if (!headBytes || headBytes.length < 8) return null;

  let format = "";
  let contentType = "";
  if (headBytes[0] === 0x1a && headBytes[1] === 0x45 && headBytes[2] === 0xdf && headBytes[3] === 0xa3) {
    const isWebm = /\.webm$/i.test(match.name);
    format = isWebm ? "webm" : "mkv";
    contentType = isWebm ? "video/webm" : "video/x-matroska";
  } else if (["ftyp", "moov", "mdat", "free", "wide"].includes(headBytes.subarray(4, 8).toString("ascii"))) {
    format = "mp4";
    contentType = "video/mp4";
  } else if (headBytes[0] === 0x47) {
    format = "ts";
    contentType = "video/mp2t";
  } else {
    return null;
  }

  const token = randomBytes(24).toString("hex");
  await redis.set(
    `${ZIP_SLICE_PREFIX}${token}`,
    JSON.stringify({
      url: finalUrl,
      headers: cleanHeaders,
      dataStart,
      dataEnd,
      dataLength,
      contentType,
      filename: match.name.slice(0, 200),
    }),
    { EX: ZIP_SLICE_TTL_SEC }
  );

  return {
    sliceUrl: `/api/zip-slice/${token}`,
    contentType,
    format,
    totalSize: dataLength,
    filename: match.name,
  };
}

export function createZipSliceHandler() {
  return async function zipSliceHandler(req, res) {
    const controller = new AbortController();
    const abortRequest = () => {
      if (!controller.signal.aborted) controller.abort();
    };
    req.once("aborted", abortRequest);
    res.once("close", () => {
      if (!res.writableFinished) abortRequest();
    });

    try {
      const token = String(req.params.token || "");
      if (!/^[a-f0-9]{48}$/.test(token)) {
        return res.status(404).end();
      }
      const raw = await redis.get(`${ZIP_SLICE_PREFIX}${token}`);
      if (!raw) {
        return res.status(410).json({ error: "zip_slice_expired" });
      }
      const slice = JSON.parse(raw);
      const { url, headers, dataStart, dataLength, contentType } = slice;
      if (!url || !Number.isFinite(dataStart) || !Number.isFinite(dataLength) || dataLength <= 0) {
        return res.status(404).end();
      }

      const rangeHeader = typeof req.headers.range === "string" ? req.headers.range.trim() : "";
      let reqStart = 0;
      let reqEnd = dataLength - 1;
      let isPartial = false;

      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader);
        if (!m) {
          res.setHeader("Content-Range", `bytes */${dataLength}`);
          return res.status(416).end();
        }
        isPartial = true;
        if (m[1] === "" && m[2] !== "") {
          const suffix = Number(m[2]);
          if (!Number.isFinite(suffix) || suffix <= 0) {
            res.setHeader("Content-Range", `bytes */${dataLength}`);
            return res.status(416).end();
          }
          reqStart = Math.max(0, dataLength - suffix);
          reqEnd = dataLength - 1;
        } else {
          reqStart = Number(m[1] || 0);
          reqEnd = m[2] !== "" ? Math.min(dataLength - 1, Number(m[2])) : dataLength - 1;
        }
        if (
          !Number.isFinite(reqStart) ||
          !Number.isFinite(reqEnd) ||
          reqStart < 0 ||
          reqStart > reqEnd ||
          reqStart >= dataLength
        ) {
          res.setHeader("Content-Range", `bytes */${dataLength}`);
          return res.status(416).end();
        }
      }

      const spanLength = reqEnd - reqStart + 1;
      res.setHeader("Content-Type", contentType || "video/x-matroska");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", String(spanLength));
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Expose-Headers", "Content-Type, Content-Length, Content-Range, Accept-Ranges");

      if (isPartial) {
        res.setHeader("Content-Range", `bytes ${reqStart}-${reqEnd}/${dataLength}`);
      }

      if (req.method === "HEAD") {
        return res.status(isPartial ? 206 : 200).end();
      }

      const upstreamStart = dataStart + reqStart;
      const upstreamEnd = dataStart + reqEnd;
      const { response } = await fetchValidated(
        url,
        safeHeaders(headers),
        `bytes=${upstreamStart}-${upstreamEnd}`,
        null,
        controller.signal
      );

      if (response.status !== 206 && response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        return res.status(502).json({ error: "zip_slice_upstream_failed" });
      }

      res.status(isPartial ? 206 : 200);
      if (!response.body) return res.end();
      await pipeline(Readable.fromWeb(response.body), res);
    } catch {
      if (res.headersSent) {
        if (!res.writableEnded) res.destroy();
      } else {
        res.status(502).json({ error: "zip_slice_proxy_failed" });
      }
    } finally {
      req.off("aborted", abortRequest);
    }
  };
}
