// HTTP contract helpers for byte-range playback proxying.
export function buildPlaybackUpstreamHeaders(clientHeaders = {}, providerHeaders = {}) {
  const headers = {};
  const allowedProviderHeaders = new Set(['referer', 'origin', 'user-agent', 'cookie', 'authorization']);
  if (providerHeaders && typeof providerHeaders === 'object' && !Array.isArray(providerHeaders)) {
    for (const [name, value] of Object.entries(providerHeaders)) {
      if (allowedProviderHeaders.has(name.toLowerCase()) && typeof value === 'string' && !/[\r\n]/.test(value)) {
        headers[name] = value;
      }
    }
  }
  if (typeof clientHeaders.range === 'string' && clientHeaders.range.length <= 200) headers.Range = clientHeaders.range;
  if (typeof clientHeaders['if-range'] === 'string' && clientHeaders['if-range'].length <= 500) headers['If-Range'] = clientHeaders['if-range'];
  if (!headers.Accept) headers.Accept = '*/*';
  return headers;
}

export const PLAYBACK_PROXY_SUCCESS_STATUSES = Object.freeze([200, 206, 416]);
export const PLAYBACK_PROXY_RESPONSE_HEADERS = Object.freeze([
  'content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'
]);
