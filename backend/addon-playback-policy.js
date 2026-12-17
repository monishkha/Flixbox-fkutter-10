export function normalizeAddonPlaybackIdentity(input = {}) {
  const itemId = String(input.itemId || '').trim();
  const rawType = String(input.type || 'movie').toLowerCase();
  if (!itemId || itemId.length > 300 || /[\\\r\n]/.test(itemId)) {
    throw new Error('invalid_addon_item_id');
  }
  // AIOStreams stream endpoints use movie/series identities. Live TV and
  // sports catalogues need their own playback adapters and are not guessed.
  let mediaType;
  if (rawType === 'movie') mediaType = 'movie';
  else if (['series', 'tv', 'episode', 'anime'].includes(rawType)) mediaType = 'tv';
  else throw new Error('unsupported_addon_playback_type');

  const season = mediaType === 'tv' ? Number(input.season) : 0;
  const episode = mediaType === 'tv' ? Number(input.episode) : 0;
  if (mediaType === 'tv' && (!Number.isInteger(season) || season < 1 || !Number.isInteger(episode) || episode < 1)) {
    throw new Error('invalid_episode');
  }
  return { itemId, mediaType, season, episode };
}

export function normalizeAddonLiveIdentity(input = {}) {
  const itemId = String(input.itemId || '').trim();
  const type = String(input.type || '').toLowerCase();
  if (!itemId || itemId.length > 300 || /[\\\r\n]/.test(itemId)) throw new Error('invalid_live_item_id');
  if (!['tv', 'sport'].includes(type)) throw new Error('unsupported_live_media_type');
  return { itemId, mediaType: type };
}
