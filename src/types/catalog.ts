export interface CastMember {
  name: string;
  character?: string;
  profile_path?: string;
}

export interface DirectorCredit {
  name: string;
}

export interface CatalogItem {
  id: string;
  tmdbId: string;
  imdbId?: string;
  type: 'movie' | 'series' | string;
  title: string;
  overview: string;
  year: string;
  voteAverage: number | null;
  posterPath: string;
  backdropPath: string;
  genres: string[];
  platforms: string[];
  originalLanguage: string;
  universe?: string;
  isSports?: boolean;
  isKids?: boolean;
  isOriginal?: boolean;
  isNew?: boolean;
  runtimeMinutes?: number;
  raw: Record<string, unknown>;
}

export interface ContinueWatchingEntry {
  id: string;
  platformId: string;
  positionMs: number;
  durationMs: number;
  season?: number;
  episode?: number;
  updatedAt: number;
  item: CatalogItem | Record<string, unknown> | string;
}

export interface SeriesEpisode {
  season: number;
  episode: number;
  title: string;
  overview: string;
  thumbnail: string;
  url?: string;
  durationMin?: number;
}

export interface LiveChannel {
  id: string;
  name: string;
  category: string;
  logo: string;
  streamUrl: string;
  url: string;
  headers?: Record<string, string>;
  fallbackUrls?: Array<{ url: string; headers?: Record<string, string> }>;
}

const TMDB_GENRE_MAP: Record<number, string> = {
  28: 'Action',
  12: 'Adventure',
  16: 'Animation',
  35: 'Comedy',
  80: 'Crime',
  99: 'Documentary',
  18: 'Drama',
  10751: 'Family',
  14: 'Fantasy',
  36: 'History',
  27: 'Horror',
  10402: 'Music',
  9648: 'Mystery',
  10749: 'Romance',
  878: 'Sci-Fi',
  10770: 'TV Movie',
  53: 'Thriller',
  10752: 'War',
  37: 'Western',
  10759: 'Action & Adventure',
  10762: 'Kids',
  10763: 'News',
  10764: 'Reality',
  10765: 'Sci-Fi & Fantasy',
  10766: 'Soap',
  10767: 'Talk',
  10768: 'War & Politics',
};

export function getTmdbId(item: CatalogItem): string {
  const candidates = [
    item.raw?.moviedb_id,
    item.raw?.tmdb_id,
    item.tmdbId,
    item.id,
  ];
  for (const c of candidates) {
    const raw = String(c ?? '').trim();
    if (!raw || /^tt\d{5,12}$/i.test(raw)) continue;
    const cleaned = raw.replace(/^tmdb[:_-]?/i, '').trim();
    if (/^\d{1,12}$/.test(cleaned)) return cleaned;
  }
  return '';
}

export function getImdbId(item: CatalogItem): string {
  const candidates = [
    item.imdbId,
    item.raw?.imdb_id,
    item.raw?.imdbId,
    item.id.startsWith('tt') ? item.id : null,
  ];
  for (const c of candidates) {
    const val = String(c ?? '').trim();
    if (/^tt\d{5,12}$/.test(val)) return val;
  }
  return '';
}

export function getCanonicalItemKeys(item: CatalogItem): string[] {
  const kind = isSeriesItem(item) ? 'series' : 'movie';
  const keys: string[] = [];
  const tmdbId = getTmdbId(item).trim();
  const imdbId = getImdbId(item).trim().toLowerCase();
  const rawId = String(item.id ?? '').trim();
  const normTitle = item.title
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .trim();

  if (tmdbId) keys.push(`${kind}:tmdb:${tmdbId}`);
  if (imdbId) keys.push(`${kind}:imdb:${imdbId}`);
  if (rawId) keys.push(`${kind}:id:${rawId}`);
  if (normTitle && normTitle !== 'untitled') {
    keys.push(`${kind}:title:${normTitle}:${item.year || ''}`);
  }
  return keys;
}

export function takeUniqueItems(
  source: CatalogItem[],
  usedKeys: Set<string>,
  limit = Infinity,
): CatalogItem[] {
  const result: CatalogItem[] = [];
  for (const item of source) {
    const keys = getCanonicalItemKeys(item);
    if (keys.length > 0 && keys.some((k) => usedKeys.has(k))) {
      continue;
    }
    for (const k of keys) usedKeys.add(k);
    result.push(item);
    if (result.length >= limit) break;
  }
  return result;
}

export function isSeriesItem(item: CatalogItem): boolean {
  const value = String(item.type ?? '').toLowerCase();
  const catalogType = String(item.raw?.catalog_type ?? '').toLowerCase();
  const hasAirDate =
    typeof item.raw?.first_air_date === 'string' &&
    item.raw.first_air_date.trim().length > 0;
  return (
    value === 'series' ||
    value === 'tv' ||
    catalogType === 'series' ||
    hasAirDate
  );
}

export function imageUrl(
  path: string | undefined | null,
  width = 500,
): string {
  const clean = String(path ?? '').trim();
  if (!clean) return '';
  if (clean.startsWith('http://') || clean.startsWith('https://')) {
    return clean;
  }
  if (clean.startsWith('/')) {
    return `https://image.tmdb.org/t/p/w${width}${clean}`;
  }
  return `https://image.tmdb.org/t/p/w${width}/${clean}`;
}

export function releaseDateMs(item: CatalogItem): number {
  const rawDate = String(
    item.raw?.release_date ??
      item.raw?.first_air_date ??
      (item.year ? `${item.year}-06-15` : ''),
  );
  const parsed = Date.parse(rawDate);
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function genreNamesFromItem(item: CatalogItem): string[] {
  const out = new Set<string>();
  if (Array.isArray(item.genres)) {
    for (const g of item.genres) {
      if (g) out.add(g);
    }
  }
  const rawGenres = item.raw?.genres;
  if (Array.isArray(rawGenres)) {
    for (const entry of rawGenres) {
      if (typeof entry === 'string' && entry.trim()) {
        const num = Number(entry);
        out.add(Number.isFinite(num) && TMDB_GENRE_MAP[num] ? TMDB_GENRE_MAP[num] : entry);
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        const idNum = Number(obj.id ?? obj.name);
        const rawName = String(obj.name ?? obj.label ?? '').trim();
        if (Number.isFinite(idNum) && TMDB_GENRE_MAP[idNum]) {
          out.add(TMDB_GENRE_MAP[idNum]);
        } else if (rawName && !/^\d+$/.test(rawName)) {
          out.add(rawName);
        }
      }
    }
  }
  const rawIds = item.raw?.genre_ids;
  if (Array.isArray(rawIds)) {
    for (const id of rawIds) {
      const mapped = TMDB_GENRE_MAP[Number(id)];
      if (mapped) out.add(mapped);
    }
  }
  return Array.from(out);
}

export function isIndianTitle(item: CatalogItem): boolean {
  const lang = String(
    item.raw?.original_language ?? item.originalLanguage ?? '',
  ).toLowerCase();
  const countries = JSON.stringify(
    item.raw?.original_country ?? item.raw?.origin_country ?? '',
  ).toUpperCase();
  return (
    ['hi', 'te', 'ta', 'ml', 'kn'].includes(lang) ||
    countries.includes('IN')
  );
}

export function matchesZee5Universe(item: CatalogItem, universe: string): boolean {
  if (universe === 'All' || universe === 'Premium') return true;
  if (universe === 'Movies') return !isSeriesItem(item);
  if (universe === 'Web Series' || universe === 'TV') return isSeriesItem(item);
  if (universe === 'Top Rated') return (item.voteAverage ?? 0) >= 6.8;
  if (universe === 'Action') {
    const genres = genreNamesFromItem(item).map((g) => g.toLowerCase());
    return genres.includes('action') || genres.includes('thriller') || genres.includes('crime');
  }
  return true;
}

export function matchesProviderCategory(
  item: CatalogItem,
  category: string,
  _platformId: string,
  savedIds: Set<string>,
): boolean {
  const cat = category.toLowerCase();
  if (cat === 'all' || cat === 'home' || cat === 'for you') return true;
  if (cat === 'my list') {
    return savedIds.has(getTmdbId(item)) || savedIds.has(item.id);
  }
  if (cat === 'movies') return !isSeriesItem(item);
  if (cat === 'tv series' || cat === 'tv shows' || cat === 'web series' || cat === 'series') {
    return isSeriesItem(item);
  }
  if (cat === 'top rated') {
    return (item.voteAverage ?? 0) >= 6.8;
  }
  if (cat === 'new & popular') {
    return releaseDateMs(item) >= Date.now() - 540 * 86400000 || (item.voteAverage ?? 0) >= 7.5;
  }
  const genres = genreNamesFromItem(item).map((g) => g.toLowerCase());
  if (cat === 'kids') {
    return genres.some((g) => ['animation', 'family', 'kids'].includes(g));
  }
  if (cat === 'disney') {
    return genres.some((g) => ['animation', 'family', 'adventure', 'fantasy'].includes(g));
  }
  if (cat === 'sports') {
    return genres.some((g) => g.includes('sport') || g.includes('documentary'));
  }
  if (cat === 'originals' || cat === 'telugu originals') {
    return true;
  }
  if (cat === 'tamil') {
    return String(item.raw?.original_language ?? item.originalLanguage).toLowerCase() === 'ta';
  }
  return genres.some((g) => g.includes(cat));
}

export function parseCatalogItem(
  rawInput: CatalogItem | Record<string, unknown> | string,
): CatalogItem {
  if (typeof rawInput === 'string') {
    try {
      return parseCatalogItem(JSON.parse(rawInput) as Record<string, unknown>);
    } catch {
      return {
        id: '',
        tmdbId: '',
        type: 'movie',
        title: 'Untitled',
        overview: '',
        year: '',
        voteAverage: null,
        posterPath: '',
        backdropPath: '',
        genres: [],
        platforms: [],
        originalLanguage: '',
        raw: {},
      };
    }
  }

  // Already a normalized CatalogItem
  if ('raw' in rawInput && rawInput.raw && typeof rawInput.raw === 'object' && 'tmdbId' in rawInput) {
    return rawInput as CatalogItem;
  }

  const j = rawInput as Record<string, unknown>;
  const id = String(
    j.id ?? j.imdb_id ?? j.imdbId ?? j.tmdb_id ?? j.moviedb_id ?? '',
  );
  const tmdbId = String(j.moviedb_id ?? j.tmdb_id ?? id);
  const imdbId = String(j.imdb_id ?? j.imdbId ?? '');
  const title = String(j.title ?? j.name ?? 'Untitled');
  const overview = String(j.overview ?? j.description ?? '');
  const posterPath = String(j.poster_path ?? j.poster ?? j.image ?? '');
  const backdropPath = String(j.backdrop_path ?? j.backdrop ?? '');
  const rawType = String(j.type ?? j.media_type ?? 'movie').toLowerCase();
  const type =
    rawType === 'tv' || rawType === 'series' || (j.first_air_date && String(j.first_air_date).trim())
      ? 'series'
      : 'movie';
  const year = String(
    j.release_date ?? j.first_air_date ?? j.releaseInfo ?? j.year ?? '',
  ).split('-')[0];
  const voteRaw = Number(j.vote_average ?? j.rating);
  const voteAverage = Number.isFinite(voteRaw) && voteRaw > 0 ? voteRaw : null;

  const tempItem: CatalogItem = {
    id,
    tmdbId,
    imdbId,
    type,
    title,
    overview,
    year,
    voteAverage,
    posterPath,
    backdropPath,
    genres: [],
    platforms: [],
    originalLanguage: String(j.original_language ?? ''),
    runtimeMinutes: Number(j.runtime) || undefined,
    raw: j,
  };
  tempItem.genres = genreNamesFromItem(tempItem);
  return tempItem;
}

export function castFromItem(raw: Record<string, unknown>): CastMember[] {
  if (Array.isArray(raw.cast)) return raw.cast as CastMember[];
  const credits = raw.credits as Record<string, unknown> | undefined;
  if (credits && Array.isArray(credits.cast)) {
    return credits.cast as CastMember[];
  }
  return [];
}

export function directorFromItem(raw: Record<string, unknown>): DirectorCredit[] {
  if (Array.isArray(raw.directors)) return raw.directors as DirectorCredit[];
  const credits = raw.credits as Record<string, unknown> | undefined;
  if (credits && Array.isArray(credits.crew)) {
    return (credits.crew as Array<Record<string, unknown>>)
      .filter((c) => String(c.job ?? '').toLowerCase() === 'director')
      .map((c) => ({ name: String(c.name ?? '') }));
  }
  return [];
}
