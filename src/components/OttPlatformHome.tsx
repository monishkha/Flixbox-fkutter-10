import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Flame,
  Globe,
  Info,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  Tv,
} from 'lucide-react';
import {
  BROWSE_TABS,
  getOttTokens,
  OttPlatform,
  ZEE5_LANGUAGES,
  ZEE5_UNIVERSES,
} from '../constants/platforms';
import {
  isOttCatalogFresh,
  loadBrandLanguageMerged,
  loadBrowseData,
  loadDashboardCategories,
  loadOttIndiaCatalog,
  peekCachedBrowse,
  peekCachedOttIndia,
} from '../services/api';
import {
  CatalogItem,
  ContinueWatchingEntry,
  genreNamesFromItem,
  getCanonicalItemKeys,
  getTmdbId,
  imageUrl,
  isIndianTitle,
  isSeriesItem,
  matchesProviderCategory,
  matchesZee5Universe,
  parseCatalogItem,
  releaseDateMs,
  takeUniqueItems,
} from '../types/catalog';
import { MovieCard, MovieCardVariant } from './MovieCard';
import { OttBrandMark } from './OttRail';
import { OttPlatformShimmer, PlatformFilterBarShimmer } from './OttShimmers';

interface OttPlatformHomeProps {
  platform: OttPlatform;
  worldRegion: boolean;
  onToggleWorldRegion: () => void;
  continueWatching: ContinueWatchingEntry[];
  savedIds: Set<string>;
  onToggleSaved: (item: CatalogItem) => void;
  onOpenSearch: (catalog: CatalogItem[]) => void;
  onOpenDetail: (item: CatalogItem, resume?: ContinueWatchingEntry) => void;
  onResumeEntry: (entry: ContinueWatchingEntry, item: CatalogItem) => void;
  onExploreAll: (title: string, items: CatalogItem[]) => void;
  forceShimmer?: boolean;
  suppressShimmer?: boolean;
  reloadTrigger?: number;
}

interface ShelfRowProps {
  title: string;
  items: CatalogItem[];
  platformId: string;
  accentColor: string;
  ranked?: boolean;
  variant?: MovieCardVariant;
  eyebrow?: string;
  onTap: (item: CatalogItem) => void;
  onExplore?: () => void;
  continueEntries?: ContinueWatchingEntry[];
}

const HOTSTAR_HUBS = [
  { id: 'Disney', label: 'Disney', sub: 'Animation & Classics', grad: 'from-[#0E2B5C] to-[#081533]' },
  { id: 'Action', label: 'Marvel & Action', sub: 'Heroes & Blockbusters', grad: 'from-[#5A0E1B] to-[#1D070C]' },
  { id: 'Sci-Fi', label: 'Star Wars & Sci-Fi', sub: 'Galaxies & Futures', grad: 'from-[#161B38] to-[#080B18]' },
  { id: 'Kids', label: 'Pixar & Kids', sub: 'Family Favorites', grad: 'from-[#0F3D3E] to-[#071A1D]' },
  { id: 'Sports', label: 'Sports', sub: 'Cricket & Live Action', grad: 'from-[#1B3A70] to-[#0A1328]' },
] as const;

const DISCOVERY_NETWORKS = [
  { id: 'Home', label: 'Discovery', sub: 'Real Stories' },
  { id: 'Nature', label: 'Animal Planet', sub: 'Wild & Planet' },
  { id: 'Science', label: 'Discovery Science', sub: 'Space & Tech' },
  { id: 'True Crime', label: 'ID Investigation', sub: 'True Crime' },
  { id: 'Lifestyle', label: 'TLC', sub: 'Food & Living' },
] as const;

const SONYLIV_HUBS = [
  { id: 'Originals', label: 'LIV Originals', sub: 'Binge Web Series', accent: '#FF7A00' },
  { id: 'Movies', label: 'Blockbusters', sub: 'Hit Cinema', accent: '#9B51E0' },
  { id: 'Web Series', label: 'Web Series', sub: 'Trending Shows', accent: '#E11D48' },
  { id: 'Top Rated', label: 'Top Rated', sub: 'Critically Acclaimed', accent: '#FBBF24' },
] as const;

const ZEE5_LANG_CARDS = [
  { code: 'hi', native: 'हिन्दी', label: 'Hindi', grad: 'from-[#7C3AED] to-[#4C1D95]' },
  { code: 'te', native: 'తెలుగు', label: 'Telugu', grad: 'from-[#0284C7] to-[#0C4A6E]' },
  { code: 'ta', native: 'தமிழ்', label: 'Tamil', grad: 'from-[#EA580C] to-[#7C2D12]' },
  { code: 'ml', native: 'മലയാളം', label: 'Malayalam', grad: 'from-[#059669] to-[#064E3B]' },
  { code: 'kn', native: 'ಕನ್ನಡ', label: 'Kannada', grad: 'from-[#D97706] to-[#78350F]' },
] as const;

const ShelfRow: React.FC<ShelfRowProps> = ({
  title,
  items,
  platformId,
  accentColor,
  ranked = false,
  variant = 'poster',
  eyebrow,
  onTap,
  onExplore,
  continueEntries,
}) => {
  const rowRef = useRef<HTMLDivElement | null>(null);
  if (items.length === 0) return null;

  const scrollBy = (dx: number) => {
    rowRef.current?.scrollBy({ left: dx, behavior: 'smooth' });
  };

  return (
    <section className="mt-6 xl:mt-8">
      <div className="px-4 sm:px-6 xl:px-8 flex items-end justify-between mb-2">
        <div>
          {eyebrow && (
            <p
              style={{ color: accentColor }}
              className="text-[10px] font-extrabold tracking-[0.2em] uppercase mb-0.5"
            >
              {eyebrow}
            </p>
          )}
          <div className="flex items-center gap-2.5">
            {ranked && platformId === 'netflix' && (
              <span className="px-1.5 py-0.5 rounded-[2px] bg-[#E50914] text-white text-[10px] font-black tracking-wider">
                TOP 10
              </span>
            )}
            <h2 className="text-white text-base sm:text-lg xl:text-xl font-extrabold tracking-tight">
              {title}
            </h2>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="hidden sm:flex items-center gap-1">
            <button
              type="button"
              tabIndex={-1}
              onClick={() => scrollBy(-460)}
              className="w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-white/80 cursor-pointer"
              title="Scroll left"
            >
              <ChevronLeft size={16} />
            </button>
            <button
              type="button"
              tabIndex={-1}
              onClick={() => scrollBy(460)}
              className="w-7 h-7 rounded-full bg-white/5 hover:bg-white/15 flex items-center justify-center text-white/80 cursor-pointer"
              title="Scroll right"
            >
              <ChevronRight size={16} />
            </button>
          </div>
          {onExplore && (
            <button
              type="button"
              data-tv-card-accessory="true"
              onClick={onExplore}
              style={{ color: accentColor }}
              className="text-xs xl:text-sm font-bold hover:brightness-125 cursor-pointer whitespace-nowrap px-1.5 py-0.5 rounded"
            >
              See all
            </button>
          )}
        </div>
      </div>

      <div
        ref={rowRef}
        data-tv-rail="true"
        className="flex items-start gap-3.5 xl:gap-4 overflow-x-auto no-scrollbar px-4 sm:px-6 xl:px-8 py-3 -my-1.5"
      >
        {items.map((item, idx) => {
          let cwProps:
            | { positionMs: number; durationMs: number; subtitle?: string }
            | undefined;
          if (continueEntries) {
            const match = continueEntries.find(
              (c) =>
                c.id === getTmdbId(item) &&
                isSeriesItem(parseCatalogItem(c.item)) === isSeriesItem(item),
            );
            if (match) {
              const mins = Math.floor((match.positionMs || 0) / 60000);
              const subtitle =
                match.season !== undefined && match.episode !== undefined
                  ? `S${match.season} · E${match.episode} · Resume`
                  : mins > 0
                    ? `Continue from ${mins}m`
                    : 'Resume watching';
              cwProps = {
                positionMs: match.positionMs,
                durationMs: match.durationMs,
                subtitle,
              };
            }
          }

          return (
            <MovieCard
              key={`${title}-${item.type}-${item.id}-${idx}`}
              item={item}
              platformId={platformId}
              rank={ranked ? idx + 1 : undefined}
              variant={variant}
              continueProgress={cwProps}
              onTap={onTap}
            />
          );
        })}
      </div>
    </section>
  );
};

export const OttPlatformHome: React.FC<OttPlatformHomeProps> = ({
  platform,
  worldRegion,
  onToggleWorldRegion,
  continueWatching,
  savedIds,
  onToggleSaved,
  onOpenSearch,
  onOpenDetail,
  onResumeEntry,
  onExploreAll,
  forceShimmer = false,
  suppressShimmer = false,
  reloadTrigger = 0,
}) => {
  const tokens = getOttTokens(platform);
  const supportsWorldRegion = [
    'netflix',
    'prime',
    'hotstar',
    'zee5',
    'sonyliv',
  ].includes(platform.id);

  const [movies, setMovies] = useState<CatalogItem[]>([]);
  const [series, setSeries] = useState<CatalogItem[]>([]);
  const [genreShelves, setGenreShelves] = useState<Record<string, CatalogItem[]>>(
    {},
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedTab, setSelectedTab] = useState<string>(
    BROWSE_TABS[platform.id]?.[0] ?? 'All',
  );
  const [appleGenre, setAppleGenre] = useState<string>('All');
  const [zee5Universe, setZee5Universe] = useState<string>('All');
  const [zee5Language, setZee5Language] = useState<string | null>(null);
  const [zee5LangItems, setZee5LangItems] = useState<CatalogItem[]>([]);
  const [zee5LangLoading, setZee5LangLoading] = useState(false);

  const [heroIdx, setHeroIdx] = useState(0);
  const fetchSeqRef = useRef(0);

  const fetchBrandCatalog = useCallback(async (forceRefresh = false) => {
    const seq = ++fetchSeqRef.current;
    setError(null);
    setSelectedTab(BROWSE_TABS[platform.id]?.[0] ?? 'All');
    setAppleGenre('All');
    setZee5Universe('All');
    setZee5Language(null);
    setZee5LangItems([]);
    setGenreShelves({});
    setHeroIdx(0);

    const useIndiaCatalog = supportsWorldRegion && !worldRegion;
    const cachedMov = forceRefresh
      ? null
      : useIndiaCatalog
        ? peekCachedOttIndia('movie', platform.apiBrand)
        : peekCachedBrowse('movie', platform.apiBrand, 'All', 0, worldRegion);
    const cachedSer = forceRefresh
      ? null
      : useIndiaCatalog
        ? peekCachedOttIndia('series', platform.apiBrand)
        : peekCachedBrowse('series', platform.apiBrand, 'All', 0, worldRegion);
    const hasWarmCache =
      !forceRefresh &&
      reloadTrigger === 0 &&
      ((cachedMov && cachedMov.length > 0) || (cachedSer && cachedSer.length > 0));

    if (hasWarmCache) {
      setMovies(cachedMov ?? []);
      setSeries(cachedSer ?? []);
      setLoading(false);
      // Already cached & fresh in localStorage: render instantaneously with ZERO redundant reloads!
      if (isOttCatalogFresh(platform.apiBrand, worldRegion, useIndiaCatalog)) {
        return;
      }
    } else {
      setMovies([]);
      setSeries([]);
      setLoading(true);
    }

    let renderedAny = hasWarmCache;
    let totalLoaded = (cachedMov?.length ?? 0) + (cachedSer?.length ?? 0);

    try {
      const applyQuickMovies = (quick: CatalogItem[]) => {
        if (fetchSeqRef.current !== seq || quick.length === 0) return;
        totalLoaded += quick.length;
        setError(null);
        setMovies((prev) => (prev.length >= quick.length ? prev : quick));
        if (!renderedAny) {
          renderedAny = true;
          setLoading(false);
        }
      };
      const applyQuickSeries = (quick: CatalogItem[]) => {
        if (fetchSeqRef.current !== seq || quick.length === 0) return;
        totalLoaded += quick.length;
        setError(null);
        setSeries((prev) => (prev.length >= quick.length ? prev : quick));
        if (!renderedAny) {
          renderedAny = true;
          setLoading(false);
        }
      };

      const movFetch = useIndiaCatalog
        ? loadOttIndiaCatalog('movie', platform.apiBrand, applyQuickMovies, forceRefresh)
        : loadBrowseData('movie', platform.apiBrand, 'All', 0, worldRegion, forceRefresh);

      const movPromise = movFetch
        .then((mov) => {
          if (fetchSeqRef.current !== seq) return;
          if (mov.length > 0) {
            totalLoaded += mov.length;
            setError(null);
            setMovies(mov);
            if (!renderedAny) {
              renderedAny = true;
              setLoading(false);
            }
          }
          return mov;
        })
        .catch(() => [] as CatalogItem[]);

      const serFetch = useIndiaCatalog
        ? loadOttIndiaCatalog('series', platform.apiBrand, applyQuickSeries, forceRefresh)
        : loadBrowseData('series', platform.apiBrand, 'All', 0, worldRegion, forceRefresh);

      const serPromise = serFetch
        .then((ser) => {
          if (fetchSeqRef.current !== seq) return;
          if (ser.length > 0) {
            totalLoaded += ser.length;
            setError(null);
            setSeries(ser);
            if (!renderedAny) {
              renderedAny = true;
              setLoading(false);
            }
          }
          return ser;
        })
        .catch(() => [] as CatalogItem[]);

      await Promise.allSettled([movPromise, serPromise]);
      if (fetchSeqRef.current !== seq) return;

      if (totalLoaded === 0) {
        const [retryMov, retrySer] = await Promise.all([
          loadBrowseData('movie', platform.apiBrand, 'All', 0, worldRegion, true).catch(() => []),
          loadBrowseData('series', platform.apiBrand, 'All', 0, worldRegion, true).catch(() => []),
        ]);
        if (fetchSeqRef.current !== seq) return;
        if (retryMov.length > 0) {
          totalLoaded += retryMov.length;
          setMovies(retryMov);
        }
        if (retrySer.length > 0) {
          totalLoaded += retrySer.length;
          setSeries(retrySer);
        }
      }

      if (totalLoaded === 0) {
        throw new Error(`No titles loaded for ${platform.name}.`);
      }

      setError(null);
      setLoading(false);

      // In India mode, genre rows are built directly from the loaded Indian OTT catalog; in World/global mode, load platform category shelves
      if (!useIndiaCatalog) {
        window.setTimeout(async () => {
          if (fetchSeqRef.current !== seq) return;
          const cats = await loadDashboardCategories(platform.apiBrand).catch(() => ['All']);
          if (fetchSeqRef.current !== seq) return;

          const nonTrivialCats = cats
            .filter(
              (c) =>
                !['all', 'movies', 'tv series', 'tv shows', 'home', 'for you'].includes(
                  c.toLowerCase(),
                ),
            )
            .slice(0, 3);

          if (nonTrivialCats.length === 0) return;

          const shelfEntries = await Promise.all(
            nonTrivialCats.map(async (cat): Promise<[string, CatalogItem[]]> => {
              try {
                const [cm, cs] = await Promise.all([
                  loadBrowseData('movie', platform.apiBrand, cat, 12, worldRegion).catch(
                    () => [],
                  ),
                  loadBrowseData('series', platform.apiBrand, cat, 12, worldRegion).catch(
                    () => [],
                  ),
                ]);
                return [cat, [...cm, ...cs]];
              } catch {
                return [cat, []];
              }
            }),
          );
          if (fetchSeqRef.current !== seq) return;

          const map: Record<string, CatalogItem[]> = {};
          for (const [k, v] of shelfEntries) {
            if (v.length > 0) map[k] = v;
          }
          setGenreShelves(map);
        }, 220);
      }
    } catch (err) {
      if (fetchSeqRef.current !== seq) return;
      if (!hasWarmCache && totalLoaded === 0) {
        setError(err instanceof Error ? err.message : 'Failed to load catalogue');
      }
      setLoading(false);
    }
  }, [platform.id, platform.apiBrand, platform.name, reloadTrigger, supportsWorldRegion, worldRegion]);

  useEffect(() => {
    fetchBrandCatalog();
  }, [fetchBrandCatalog]);

  const selectZee5Lang = async (code: string) => {
    if (zee5Language === code) {
      setZee5Language(null);
      setZee5LangItems([]);
      return;
    }
    setZee5Language(code);
    setZee5LangLoading(true);
    try {
      const merged = await loadBrandLanguageMerged('zee5', code);
      setZee5LangItems(merged);
    } catch {
      setZee5LangItems([]);
    } finally {
      setZee5LangLoading(false);
    }
  };

  const allItems = useMemo(() => {
    const source = platform.id === 'zee5' && zee5Language ? zee5LangItems : [...movies, ...series];
    const used = new Set<string>();
    const deduped = takeUniqueItems(source, used);
    if (platform.id === 'zee5' && zee5Language) {
      return deduped;
    }
    const cinemaScore = (item: CatalogItem): number => {
      const votes = Number(item.raw?.vote_count ?? 0);
      const pop = Number(item.raw?.popularity ?? 0);
      const rating = Number(item.voteAverage ?? 0);
      const yr = Number(item.year || 0);
      const recencyBoost = yr >= 2022 ? 22 : yr >= 2018 ? 14 : yr >= 2013 ? 8 : 2;
      const voteBoost = Math.min(45, Math.log10(Math.max(1, votes)) * 16);
      const popBoost = Math.min(25, Math.log10(Math.max(1, pop)) * 10);
      return rating * 5 + voteBoost + popBoost + recencyBoost;
    };

    const preferIndia = supportsWorldRegion && !worldRegion;
    return deduped.sort((a, b) => {
      if (preferIndia) {
        const indDiff = Number(isIndianTitle(b)) - Number(isIndianTitle(a));
        if (indDiff !== 0) return indDiff;
      }
      return cinemaScore(b) - cinemaScore(a);
    });
  }, [platform.id, zee5Language, zee5LangItems, movies, series, supportsWorldRegion, worldRegion]);

  const mappedTabToCategory = (tab: string): string => {
    if (tab === 'Home' || tab === 'For You') return 'All';
    if (tab === 'TV shows' || tab === 'TV Shows' || tab === 'Web Series') return 'Web Series';
    if (tab === 'Originals') {
      return platform.id === 'aha' ? 'Telugu Originals' : 'All';
    }
    return tab;
  };

  const filteredItems = useMemo(() => {
    let list = allItems;
    if (platform.id === 'zee5') {
      list = list.filter((i) => matchesZee5Universe(i, zee5Universe));
    }
    if (platform.id === 'apple' && appleGenre !== 'All') {
      list = list.filter((i) =>
        matchesProviderCategory(i, appleGenre, platform.id, savedIds),
      );
    } else {
      const cat = mappedTabToCategory(selectedTab);
      list = list.filter((i) =>
        matchesProviderCategory(i, cat, platform.id, savedIds),
      );
    }
    return list;
  }, [allItems, platform.id, zee5Universe, appleGenre, selectedTab, savedIds]);

  const appleGenres = useMemo(() => {
    if (platform.id !== 'apple') return [];
    const set = new Set<string>();
    for (const item of allItems) {
      for (const g of genreNamesFromItem(item)) set.add(g);
    }
    return ['All', ...Array.from(set).sort().slice(0, 10)];
  }, [platform.id, allItems]);

  const heroSlides = useMemo(() => {
    const count = platform.id === 'prime' || platform.id === 'apple' ? 6 : 5;
    return filteredItems
      .filter((i) => i.backdropPath || i.posterPath)
      .slice(0, count);
  }, [filteredItems, platform.id]);

  useEffect(() => {
    setHeroIdx(0);
  }, [platform.id, heroSlides.length, selectedTab]);

  useEffect(() => {
    if (heroSlides.length < 2) return;
    if (platform.id !== 'prime' && platform.id !== 'apple') return;
    const timer = window.setInterval(() => {
      setHeroIdx((i) => (i + 1) % heroSlides.length);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [heroSlides.length, platform.id]);

  const activeHero = heroSlides[heroIdx] ?? heroSlides[0];
  const heroBg = activeHero
    ? imageUrl(
        platform.id === 'netflix'
          ? activeHero.posterPath || activeHero.backdropPath
          : activeHero.backdropPath || activeHero.posterPath,
        1280,
      )
    : '';
  const heroSaved = activeHero
    ? savedIds.has(getTmdbId(activeHero)) || savedIds.has(activeHero.id)
    : false;

  const {
    trendingItems,
    filteredMovies,
    filteredSeries,
    localGenreRows,
    allMoviesPool,
    allSeriesPool,
  } = useMemo(() => {
    const used = new Set<string>();
    const trendingPool = [...filteredItems].sort(
      (a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0),
    );
    const moviesPool = filteredItems.filter((i) => !isSeriesItem(i));
    const seriesPool = filteredItems.filter((i) => isSeriesItem(i));

    let tItems: CatalogItem[] = [];
    let mItems: CatalogItem[] = [];
    let sItems: CatalogItem[] = [];

    if (platform.id === 'prime') {
      tItems = takeUniqueItems(trendingPool, used, 10);
      mItems = takeUniqueItems(moviesPool, used, 20);
      sItems = takeUniqueItems(seriesPool, used, 20);
    } else if (platform.id === 'apple') {
      sItems = takeUniqueItems(seriesPool, used, 10);
      mItems = takeUniqueItems(moviesPool, used, 10);
      tItems = takeUniqueItems(trendingPool, used, 18);
    } else if (platform.id === 'discovery') {
      tItems = takeUniqueItems(trendingPool, used, 18);
      sItems = takeUniqueItems(seriesPool, used, 18);
      mItems = takeUniqueItems(moviesPool, used, 18);
    } else if (platform.id === 'netflix') {
      tItems = takeUniqueItems(trendingPool, used, 10);
      sItems = takeUniqueItems(seriesPool, used, 18);
      mItems = takeUniqueItems(moviesPool, used, 18);
    } else {
      tItems = takeUniqueItems(trendingPool, used, 16);
      mItems = takeUniqueItems(moviesPool, used, 18);
      sItems = takeUniqueItems(seriesPool, used, 18);
    }

    const gRows: Array<[string, CatalogItem[]]> = [];
    if (Object.keys(genreShelves).length > 0) {
      for (const [gName, gList] of Object.entries(genreShelves)) {
        const uniqueSlice = takeUniqueItems(gList, used, 18);
        if (uniqueSlice.length >= 2) {
          gRows.push([gName, uniqueSlice]);
        }
      }
    } else {
      const buckets = new Map<string, CatalogItem[]>();
      for (const item of filteredItems) {
        const keys = getCanonicalItemKeys(item);
        if (keys.some((k) => used.has(k))) continue;
        for (const g of genreNamesFromItem(item)) {
          const arr = buckets.get(g) ?? [];
          arr.push(item);
          buckets.set(g, arr);
        }
      }
      const sortedBuckets = Array.from(buckets.entries()).sort(
        (a, b) => b[1].length - a[1].length,
      );
      for (const [gName, gList] of sortedBuckets) {
        if (gRows.length >= 6) break;
        const uniqueSlice = takeUniqueItems(gList, used, 18);
        if (uniqueSlice.length >= 2) {
          gRows.push([gName, uniqueSlice]);
        }
      }
    }

    return {
      trendingItems: tItems,
      filteredMovies: mItems,
      filteredSeries: sItems,
      localGenreRows: gRows,
      allMoviesPool: moviesPool,
      allSeriesPool: seriesPool,
    };
  }, [filteredItems, genreShelves, platform.id]);

  const platformCwEntries = useMemo(
    () => continueWatching.filter((e) => e.platformId === platform.id),
    [continueWatching, platform.id],
  );

  const platformCwItems = useMemo(
    () => platformCwEntries.map((e) => parseCatalogItem(e.item)),
    [platformCwEntries],
  );

  const handleResumeTap = (item: CatalogItem) => {
    const match = platformCwEntries.find(
      (c) =>
        c.id === getTmdbId(item) &&
        isSeriesItem(parseCatalogItem(c.item)) === isSeriesItem(item),
    );
    if (match) onResumeEntry(match, item);
    else onOpenDetail(item);
  };

  const tabs = BROWSE_TABS[platform.id] ?? ['All', 'Movies', 'TV Series'];
  const isInitialLoading = forceShimmer || loading;
  const heroGenres = activeHero ? genreNamesFromItem(activeHero).slice(0, 3) : [];

  const renderPlatformHero = () => {
    if (!activeHero) return null;

    // 1. NETFLIX — Centered Poster Showcase Hero proportioned for both Mobile & TV
    if (platform.id === 'netflix') {
      return (
        <div className="px-4 sm:px-6 pt-2.5">
          <div className="relative h-[245px] sm:h-[300px] lg:h-[345px] max-h-[45vh] rounded-xl overflow-hidden bg-[#101010] border border-white/10">
            {heroBg && (
              <img
                src={heroBg}
                alt={activeHero.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover object-top"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-black via-black/45 to-black/30" />

            <div className="absolute inset-x-0 bottom-0 p-5 sm:p-8 flex flex-col items-center text-center">
              <div className="flex items-center gap-1.5 mb-1.5">
                <span className="w-3.5 h-4 bg-[#E50914] rounded-[1px] font-display font-black text-[10px] text-white flex items-center justify-center">
                  N
                </span>
                <span className="text-[11px] font-black tracking-[0.26em] text-white/85 uppercase">
                  {isSeriesItem(activeHero) ? 'SERIES' : 'FILM'}
                </span>
              </div>

              <h1 className="text-2xl sm:text-4xl font-black text-white tracking-tight max-w-2xl line-clamp-2">
                {activeHero.title}
              </h1>

              {heroGenres.length > 0 && (
                <div className="flex items-center gap-2 mt-2 text-xs font-semibold text-white/80">
                  {heroGenres.map((g, i) => (
                    <React.Fragment key={g}>
                      {i > 0 && <span className="text-[#E50914]">•</span>}
                      <span>{g}</span>
                    </React.Fragment>
                  ))}
                </div>
              )}

              <div className="mt-4 flex items-center justify-center gap-3 w-full max-w-md">
                <button
                  type="button"
                  onClick={() => onToggleSaved(activeHero)}
                  className="flex-1 py-2.5 px-3 rounded-[4px] bg-white/10 hover:bg-white/20 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  {heroSaved ? <Check size={15} /> : <Plus size={15} />}
                  My List
                </button>
                <button
                  type="button"
                  data-tv-autofocus="true"
                  onClick={() => onOpenDetail(activeHero)}
                  className="flex-1 py-2.5 px-4 rounded-[4px] bg-white hover:bg-white/90 text-black text-sm font-black flex items-center justify-center gap-1.5 shadow-xl cursor-pointer"
                >
                  <Play size={16} className="fill-black" />
                  Play
                </button>
                <button
                  type="button"
                  onClick={() => onOpenDetail(activeHero)}
                  className="flex-1 py-2.5 px-3 rounded-[4px] bg-white/10 hover:bg-white/20 text-white text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Info size={15} />
                  Info
                </button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    // 2. ZEE5 — Asymmetric Split Hero on Desktop (Featured Poster + Right Top-5 Quick Queue)
    if (platform.id === 'zee5') {
      const quickList = filteredItems.slice(1, 5);
      return (
        <div className="px-4 sm:px-6 pt-2.5 grid grid-cols-1 xl:grid-cols-12 gap-4">
          <div className="xl:col-span-8 relative h-[220px] sm:h-[275px] max-h-[44vh] rounded-2xl overflow-hidden bg-[#1A1228] border border-[#A26BFF]/35">
            {heroBg && (
              <img
                src={heroBg}
                alt={activeHero.title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover object-center"
              />
            )}
            <div className="absolute inset-0 bg-gradient-to-r from-[#0D0818] via-[#0D0818]/65 to-transparent" />
            <div className="absolute inset-0 bg-gradient-to-t from-[#0D0818] via-transparent to-transparent" />

            <div className="absolute inset-y-0 left-0 flex flex-col justify-end p-5 sm:p-8 max-w-xl">
              <span className="inline-flex items-center gap-1.5 text-[11px] font-extrabold tracking-[0.2em] text-[#C084FC] uppercase mb-1.5">
                <Sparkles size={13} />
                ZEE5 {zee5Universe === 'All' ? 'FEATURED' : zee5Universe.toUpperCase()}
              </span>
              <h1 className="text-2xl sm:text-3xl font-black text-white leading-tight line-clamp-2">
                {activeHero.title}
              </h1>
              <div className="flex items-center gap-2 mt-2 text-xs font-bold text-white/80">
                {activeHero.year && <span>{activeHero.year}</span>}
                <span>·</span>
                <span>{isSeriesItem(activeHero) ? 'Web Series' : 'Movie'}</span>
                {activeHero.voteAverage && (
                  <>
                    <span>·</span>
                    <span className="text-[#FBBF24]">★ {activeHero.voteAverage.toFixed(1)}</span>
                  </>
                )}
              </div>
              <div className="mt-4 flex items-center gap-2.5">
                <button
                  type="button"
                  data-tv-autofocus="true"
                  onClick={() => onOpenDetail(activeHero)}
                  className="px-5 py-2.5 rounded-full bg-gradient-to-r from-[#A26BFF] to-[#7C3AED] hover:brightness-110 text-white font-extrabold text-sm flex items-center gap-2 shadow-lg cursor-pointer"
                >
                  <Play size={15} className="fill-white" />
                  Watch Now
                </button>
                <button
                  type="button"
                  onClick={() => onToggleSaved(activeHero)}
                  className="p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                >
                  {heroSaved ? <Check size={16} /> : <Plus size={16} />}
                </button>
              </div>
            </div>
          </div>

          <div className="hidden xl:flex xl:col-span-4 rounded-2xl bg-[#160F24] border border-[#A26BFF]/25 p-4 flex-col justify-between">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-extrabold uppercase tracking-wider text-[#C084FC]">
                Trending on ZEE5
              </span>
              <Flame size={14} className="text-[#EC4899]" />
            </div>
            <div className="space-y-2.5 flex-1">
              {quickList.map((q, i) => (
                <button
                  key={q.id}
                  type="button"
                  onClick={() => onOpenDetail(q)}
                  className="w-full p-2 rounded-xl bg-white/[0.04] hover:bg-white/10 flex items-center gap-3 text-left cursor-pointer transition-colors"
                >
                  <span className="font-display font-black text-lg text-[#A26BFF] w-4 text-center">
                    {i + 1}
                  </span>
                  <img
                    src={imageUrl(q.posterPath || q.backdropPath, 200)}
                    alt={q.title}
                    referrerPolicy="no-referrer"
                    className="w-10 h-14 rounded-lg object-cover shrink-0 bg-black"
                  />
                  <div className="min-w-0">
                    <p className="text-white text-xs font-bold truncate">{q.title}</p>
                    <p className="text-white/50 text-[11px] truncate">
                      {q.year || 'Trending'} · {isSeriesItem(q) ? 'Series' : 'Movie'}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      );
    }

    // 3. STANDARD / APPLE / PRIME / HOTSTAR / SONY / DISCOVERY / AHA HEROES (distinct tokens & chrome)
    return (
      <div className="px-4 sm:px-6 pt-2.5">
        <div
          style={{
            borderRadius: `${tokens.heroRadius}px`,
            backgroundColor: platform.surface,
          }}
          className={`relative overflow-hidden border max-h-[44vh] ${
            platform.id === 'apple'
              ? 'h-[235px] sm:h-[290px] lg:h-[340px] border-white/15'
              : platform.id === 'prime'
                ? 'h-[215px] sm:h-[265px] lg:h-[310px] border-[#00A8E1]/25'
                : 'h-[220px] sm:h-[275px] lg:h-[320px] border-white/10'
          }`}
        >
          {heroBg && (
            <img
              src={heroBg}
              alt={activeHero.title}
              referrerPolicy="no-referrer"
              className="w-full h-full object-cover object-center"
            />
          )}
          <div
            style={{
              background: `linear-gradient(90deg, ${platform.background} 0%, ${platform.background}B2 44%, transparent 100%)`,
            }}
            className="absolute inset-0"
          />
          <div
            style={{
              background: `linear-gradient(0deg, ${platform.background} 0%, transparent 56%)`,
            }}
            className="absolute inset-0"
          />

          <div className="absolute inset-y-0 left-0 flex flex-col justify-end p-5 sm:p-8 max-w-2xl">
            {platform.id === 'prime' ? (
              <span className="inline-flex items-center gap-1.5 text-xs font-extrabold text-[#00A8E1] mb-1.5">
                <span className="w-4 h-4 rounded-full bg-[#00A8E1] text-[#04121C] flex items-center justify-center">
                  <Check size={10} strokeWidth={3.5} />
                </span>
                Included with Prime
              </span>
            ) : (
              <span
                style={{ color: platform.color }}
                className="text-[11px] font-extrabold tracking-[0.22em] uppercase mb-1.5"
              >
                {tokens.eyebrow}
              </span>
            )}

            <h1 className="text-2xl sm:text-4xl font-black text-white leading-tight line-clamp-2">
              {activeHero.title}
            </h1>
            <div className="flex flex-wrap items-center gap-2 mt-2 text-xs font-bold text-white/85">
              {activeHero.year && <span className="tabular-nums">{activeHero.year}</span>}
              <span>·</span>
              <span>{isSeriesItem(activeHero) ? 'TV Series' : 'Movie'}</span>
              {activeHero.voteAverage !== null && activeHero.voteAverage > 0 && (
                <>
                  <span>·</span>
                  <span className="inline-flex items-center gap-1 text-[#FBBF24] tabular-nums">
                    <Star size={12} className="fill-[#FBBF24]" />
                    {activeHero.voteAverage.toFixed(1)}
                  </span>
                </>
              )}
            </div>
            {activeHero.overview && (
              <p className="mt-2.5 text-white/75 text-xs sm:text-sm line-clamp-2">
                {activeHero.overview}
              </p>
            )}

            <div className="mt-4 flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-tv-autofocus="true"
                onClick={() => onOpenDetail(activeHero)}
                style={{
                  backgroundColor:
                    platform.id === 'apple' ? '#FFFFFF' : platform.color,
                  color:
                    platform.id === 'apple' || platform.id === 'prime'
                      ? '#05070B'
                      : '#FFFFFF',
                  borderRadius: `${tokens.buttonRadius}px`,
                }}
                className="px-5 py-2.5 font-extrabold text-sm flex items-center gap-2 shadow-lg hover:brightness-110 cursor-pointer whitespace-nowrap"
              >
                <Play
                  size={16}
                  className={
                    platform.id === 'apple' || platform.id === 'prime'
                      ? 'fill-[#05070B]'
                      : 'fill-white'
                  }
                />
                {tokens.primaryAction}
              </button>

              <button
                type="button"
                onClick={() => onToggleSaved(activeHero)}
                style={{ borderRadius: `${tokens.buttonRadius}px` }}
                className="px-4 py-2.5 bg-white/10 hover:bg-white/20 text-white font-bold text-sm flex items-center gap-1.5 backdrop-blur-sm cursor-pointer whitespace-nowrap"
              >
                {heroSaved ? <Check size={16} /> : <Plus size={16} />}
                {heroSaved ? 'My List' : 'Watchlist'}
              </button>
            </div>
          </div>

          {heroSlides.length > 1 && (
            <>
              <button
                type="button"
                tabIndex={-1}
                onClick={() =>
                  setHeroIdx((i) => (i - 1 + heroSlides.length) % heroSlides.length)
                }
                className="hidden sm:flex absolute left-3 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/50 hover:bg-black/80 items-center justify-center text-white cursor-pointer"
                title="Previous"
              >
                <ChevronLeft size={18} />
              </button>
              <button
                type="button"
                tabIndex={-1}
                onClick={() => setHeroIdx((i) => (i + 1) % heroSlides.length)}
                className="hidden sm:flex absolute right-3 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full bg-black/50 hover:bg-black/80 items-center justify-center text-white cursor-pointer"
                title="Next"
              >
                <ChevronRight size={18} />
              </button>
              <div className="absolute bottom-3 right-4 flex items-center gap-2">
                {platform.id === 'apple' && (
                  <span className="px-2 py-0.5 rounded bg-black/60 text-white/85 text-[11px] font-bold tabular-nums">
                    {heroIdx + 1} / {heroSlides.length}
                  </span>
                )}
                <div className="flex items-center gap-1.5">
                  {heroSlides.map((_, idx) => (
                    <button
                      key={idx}
                      type="button"
                      tabIndex={-1}
                      onClick={() => setHeroIdx(idx)}
                      style={{
                        backgroundColor:
                          idx === heroIdx
                            ? platform.color
                            : 'rgba(255,255,255,0.35)',
                      }}
                      className={`h-1.5 rounded-full transition-all cursor-pointer ${
                        idx === heroIdx ? 'w-6' : 'w-1.5'
                      }`}
                    />
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    );
  };

  // Signature middle-of-page brand hubs (distinct UI per OTT!)
  const renderPlatformSignatureHub = () => {
    if (platform.id === 'hotstar') {
      return (
        <section className="px-4 sm:px-6 xl:px-8 mt-5">
          <div data-tv-rail="true" className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
            {HOTSTAR_HUBS.map((hub) => {
              const active = selectedTab === hub.id;
              return (
                <button
                  key={hub.id}
                  type="button"
                  onClick={() => setSelectedTab(active ? 'For You' : hub.id)}
                  className={`p-3.5 rounded-xl bg-gradient-to-br ${hub.grad} border text-left cursor-pointer transition-all hover:scale-[1.02] ${
                    active ? 'border-[#4DA3FF] ring-1 ring-[#4DA3FF]/60' : 'border-white/10'
                  }`}
                >
                  <p className="text-white font-display font-black text-sm tracking-tight">
                    {hub.label}
                  </p>
                  <p className="text-white/60 text-[10px] font-semibold mt-0.5">
                    {hub.sub}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      );
    }

    if (platform.id === 'zee5') {
      return (
        <section className="px-4 sm:px-6 xl:px-8 mt-5">
          <p className="text-[11px] font-extrabold uppercase tracking-[0.2em] text-[#A26BFF] mb-2.5">
            Watch in Your Language
          </p>
          <div data-tv-rail="true" className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            {ZEE5_LANG_CARDS.map((lang) => {
              const active = zee5Language === lang.code;
              return (
                <button
                  key={lang.code}
                  type="button"
                  onClick={() => selectZee5Lang(lang.code)}
                  className={`p-3 rounded-xl bg-gradient-to-br ${lang.grad} border text-left cursor-pointer transition-all hover:brightness-110 ${
                    active ? 'border-white ring-2 ring-white/50' : 'border-white/15'
                  }`}
                >
                  <p className="text-white font-black text-base leading-none">
                    {lang.native}
                  </p>
                  <p className="text-white/80 text-[11px] font-bold mt-1">
                    {lang.label}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      );
    }

    if (platform.id === 'discovery') {
      return (
        <section className="px-4 sm:px-6 xl:px-8 mt-5">
          <p className="text-[11px] font-extrabold uppercase tracking-[0.2em] text-[#38BDF8] mb-2.5">
            Channels & Universes
          </p>
          <div data-tv-rail="true" className="flex items-center gap-2.5 overflow-x-auto no-scrollbar">
            {DISCOVERY_NETWORKS.map((net) => {
              const active = selectedTab === net.id;
              return (
                <button
                  key={net.id}
                  type="button"
                  onClick={() => setSelectedTab(net.id)}
                  className={`px-4 py-2.5 rounded-xl border shrink-0 text-left cursor-pointer transition-all ${
                    active
                      ? 'bg-[#2175D9]/25 border-[#38BDF8] text-white'
                      : 'bg-[#0C1926] border-white/10 text-white/80 hover:border-white/25'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <Tv size={14} className="text-[#38BDF8]" />
                    <span className="text-xs font-extrabold">{net.label}</span>
                  </div>
                  <p className="text-[10px] text-white/50 mt-0.5">{net.sub}</p>
                </button>
              );
            })}
          </div>
        </section>
      );
    }

    if (platform.id === 'sonyliv') {
      return (
        <section className="px-4 sm:px-6 xl:px-8 mt-5">
          <div data-tv-rail="true" className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            {SONYLIV_HUBS.map((hub) => {
              const active = selectedTab === hub.id;
              return (
                <button
                  key={hub.id}
                  type="button"
                  onClick={() => setSelectedTab(hub.id)}
                  style={{
                    borderColor: active ? hub.accent : 'rgba(255,255,255,0.1)',
                    background: `linear-gradient(135deg, ${hub.accent}22, rgba(20,12,35,0.9))`,
                  }}
                  className="p-3.5 rounded-xl border text-left cursor-pointer hover:brightness-110 transition-all"
                >
                  <p className="text-white text-sm font-black">{hub.label}</p>
                  <p className="text-white/60 text-[11px] font-semibold mt-0.5">
                    {hub.sub}
                  </p>
                </button>
              );
            })}
          </div>
        </section>
      );
    }

    if (platform.id === 'aha') {
      return (
        <section className="px-4 sm:px-6 mt-5">
          <div className="p-4 rounded-2xl bg-gradient-to-r from-[#FF5A1F]/25 via-[#2A1008] to-[#120A06] border border-[#FF5A1F]/40 flex flex-wrap items-center justify-between gap-3">
            <div>
              <span className="text-[10px] font-black tracking-[0.22em] text-[#FF8A35] uppercase">
                AHA GOLD · FRIDAY PREMIERES
              </span>
              <p className="text-white font-extrabold text-sm sm:text-base mt-0.5">
                100% Telugu & Tamil Blockbusters and Originals
              </p>
            </div>
            <div data-tv-rail="true" className="flex items-center gap-2">
              {(['Originals', 'Tamil', 'Kids'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setSelectedTab(t)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-extrabold cursor-pointer ${
                    selectedTab === t
                      ? 'bg-[#FF5A1F] text-white'
                      : 'bg-black/40 text-white/80 hover:bg-black/60 border border-white/10'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
        </section>
      );
    }

    return null;
  };

  const renderPlatformShelves = () => {
    // Prime & Discovery use native 16:9 widescreen landscape cards; Apple uses 16:9 + Top Charts numerals; Netflix uses Tall 'Only on Netflix' + Top 10!
    if (platform.id === 'prime') {
      return (
        <>
          <ShelfRow
            title="Continue Watching"
            items={platformCwItems}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            continueEntries={platformCwEntries}
            onTap={handleResumeTap}
            onExplore={() =>
              onExploreAll(`${platform.name} · Continue Watching`, platformCwItems)
            }
          />
          <ShelfRow
            title={worldRegion ? 'Top 10 Worldwide' : 'Top 10 in India'}
            eyebrow="INCLUDED WITH PRIME"
            items={trendingItems.slice(0, 10)}
            platformId={platform.id}
            accentColor={platform.color}
            ranked
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Top 10`, trendingItems)
            }
          />
          <ShelfRow
            title="Recommended Movies"
            eyebrow="AMAZON ORIGINALS & HITS"
            items={filteredMovies}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Movies`, allMoviesPool)
            }
          />
          <ShelfRow
            title="Amazon Original Series"
            eyebrow="INCLUDED WITH PRIME"
            items={filteredSeries}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · TV Series`, allSeriesPool)
            }
          />
        </>
      );
    }

    if (platform.id === 'apple') {
      return (
        <>
          <ShelfRow
            title="Continue Watching"
            items={platformCwItems}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            continueEntries={platformCwEntries}
            onTap={handleResumeTap}
            onExplore={() =>
              onExploreAll(`${platform.name} · Continue Watching`, platformCwItems)
            }
          />
          <ShelfRow
            title="Top Charts: TV Shows"
            eyebrow="APPLE TV+ ORIGINALS"
            items={filteredSeries}
            platformId={platform.id}
            accentColor={platform.color}
            ranked
            variant="appleRanked"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Top TV Shows`, allSeriesPool)
            }
          />
          <ShelfRow
            title="Top Charts: Movies"
            eyebrow="APPLE ORIGINAL FILMS"
            items={filteredMovies}
            platformId={platform.id}
            accentColor={platform.color}
            ranked
            variant="appleRanked"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Top Movies`, allMoviesPool)
            }
          />
          <ShelfRow
            title="Critically Acclaimed Originals"
            items={trendingItems}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Originals`, filteredItems)
            }
          />
        </>
      );
    }

    if (platform.id === 'discovery') {
      return (
        <>
          <ShelfRow
            title="Continue Watching"
            items={platformCwItems}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            continueEntries={platformCwEntries}
            onTap={handleResumeTap}
            onExplore={() =>
              onExploreAll(`${platform.name} · Continue Watching`, platformCwItems)
            }
          />
          <ShelfRow
            title="Must-Watch Documentaries"
            eyebrow="REAL LIFE. REAL STORIES."
            items={trendingItems}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Documentaries`, filteredItems)
            }
          />
          <ShelfRow
            title="Discovery+ Series & Specials"
            items={filteredSeries}
            platformId={platform.id}
            accentColor={platform.color}
            variant="landscape"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Series`, allSeriesPool)
            }
          />
          <ShelfRow
            title="Feature Documentaries"
            items={filteredMovies}
            platformId={platform.id}
            accentColor={platform.color}
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Movies`, allMoviesPool)
            }
          />
        </>
      );
    }

    return (
      <>
        <ShelfRow
          title="Continue Watching"
          items={platformCwItems}
          platformId={platform.id}
          accentColor={platform.color}
          continueEntries={platformCwEntries}
          onTap={handleResumeTap}
          onExplore={() =>
            onExploreAll(`${platform.name} · Continue Watching`, platformCwItems)
          }
        />

        <ShelfRow
          title={
            platform.id === 'netflix'
              ? worldRegion
                ? 'Top 10 Global Today'
                : 'Top 10 in India Today'
              : platform.id === 'hotstar'
                ? 'Latest Releases'
                : platform.id === 'sonyliv'
                  ? 'The Most Watched'
                  : platform.id === 'aha'
                    ? 'Popular in Telugu & Tamil'
                    : `Trending on ${platform.name}`
          }
          items={trendingItems}
          platformId={platform.id}
          accentColor={platform.color}
          ranked={platform.id === 'netflix'}
          onTap={(it) => onOpenDetail(it)}
          onExplore={() =>
            onExploreAll(`${platform.name} · Trending`, filteredItems)
          }
        />

        {platform.id === 'netflix' && (
          <ShelfRow
            title="Only on Netflix"
            eyebrow="NETFLIX ORIGINALS"
            items={filteredSeries}
            platformId={platform.id}
            accentColor={platform.color}
            variant="tall"
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · Originals`, allSeriesPool)
            }
          />
        )}

        <ShelfRow
          title={
            platform.id === 'hotstar'
              ? 'Blockbuster Movies'
              : platform.id === 'aha'
                ? 'Blockbuster Films'
                : 'Movies'
          }
          items={filteredMovies}
          platformId={platform.id}
          accentColor={platform.color}
          onTap={(it) => onOpenDetail(it)}
          onExplore={() =>
            onExploreAll(`${platform.name} · Movies`, allMoviesPool)
          }
        />

        {platform.id !== 'netflix' && (
          <ShelfRow
            title={
              platform.id === 'hotstar'
                ? 'Hotstar Specials & Series'
                : platform.id === 'sonyliv'
                  ? 'Fresh Episodes & Originals'
                  : 'TV Shows & Series'
            }
            items={filteredSeries}
            platformId={platform.id}
            accentColor={platform.color}
            onTap={(it) => onOpenDetail(it)}
            onExplore={() =>
              onExploreAll(`${platform.name} · TV Series`, allSeriesPool)
            }
          />
        )}
      </>
    );
  };

  return (
    <div
      style={{ backgroundColor: platform.background }}
      className="flex-1 flex flex-col min-h-0 transition-colors duration-300"
    >
      {/* Top Bar */}
      <header
        style={{ backgroundColor: `${platform.background}E6` }}
        className="h-12 sm:h-13 px-4 sm:px-6 border-b border-white/10 flex items-center justify-between gap-3 shrink-0 backdrop-blur-md"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <OttBrandMark platform={platform} size={30} />
          <span
            style={{ color: platform.mutedText }}
            className="hidden md:inline text-[11px] font-bold tracking-wider uppercase truncate"
          >
            {tokens.subtitle}
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {supportsWorldRegion && (
            <button
              type="button"
              onClick={onToggleWorldRegion}
              style={{
                borderColor: !worldRegion ? platform.color : 'rgba(255,255,255,0.22)',
                backgroundColor: !worldRegion ? `${platform.color}26` : platform.surface,
              }}
              className="px-2.5 py-1.5 rounded-lg text-xs font-bold text-white flex items-center gap-1.5 border cursor-pointer whitespace-nowrap transition-colors"
              title={worldRegion ? 'World catalogue (tap for India)' : 'India catalogue (tap for World)'}
            >
              <Globe size={14} style={{ color: !worldRegion ? platform.color : undefined }} />
              <span>{worldRegion ? 'World' : 'India'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenSearch(allItems)}
            style={{ backgroundColor: platform.surface }}
            className="px-3 py-1.5 rounded-xl border border-white/10 text-white/90 flex items-center gap-2 text-xs font-semibold hover:border-white/30 cursor-pointer whitespace-nowrap"
          >
            <Search size={15} style={{ color: platform.color }} />
            <span className="hidden sm:inline">Search {platform.name}</span>
          </button>
        </div>
      </header>

      {/* Platform Browse Tabs / Universes / Languages */}
      {forceShimmer ? (
        <PlatformFilterBarShimmer platform={platform} />
      ) : loading ? (
        suppressShimmer ? (
          <div className="h-[46px] shrink-0" />
        ) : (
          <PlatformFilterBarShimmer platform={platform} />
        )
      ) : (
        <div className="px-4 sm:px-6 xl:px-8 pt-3 pb-1 shrink-0 space-y-2">
          {platform.id === 'zee5' ? (
            <>
              <div data-tv-rail="true" className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar">
                {ZEE5_UNIVERSES.map((u) => {
                  const active = zee5Universe === u;
                  return (
                    <button
                      key={u}
                      type="button"
                      onClick={() => setZee5Universe(u)}
                      className={`px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-[#A26BFF] text-white border-[#A26BFF]'
                          : 'bg-[#1A1228] text-[#B8A9D4] border-white/10 hover:text-white'
                      }`}
                    >
                      {u}
                    </button>
                  );
                })}
              </div>
              <div data-tv-rail="true" className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar">
                {ZEE5_LANGUAGES.map((lang) => {
                  const active = zee5Language === lang.code;
                  return (
                    <button
                      key={lang.code}
                      type="button"
                      onClick={() => selectZee5Lang(lang.code)}
                      className={`px-3 py-1 rounded-lg text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                        active
                          ? 'bg-white text-black border-white'
                          : 'bg-[#1A1228]/70 text-white/75 border-white/10 hover:text-white'
                      }`}
                    >
                      {lang.label}
                    </button>
                  );
                })}
              </div>
            </>
          ) : platform.id === 'apple' ? (
            <div data-tv-rail="true" className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar">
              {appleGenres.map((g) => {
                const active = appleGenre === g;
                return (
                  <button
                    key={g}
                    type="button"
                    onClick={() => setAppleGenre(g)}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-white text-black border-white'
                        : 'bg-[#1C1C1E] text-white/75 border-white/10 hover:text-white'
                    }`}
                  >
                    {g}
                  </button>
                );
              })}
            </div>
          ) : (
            <div data-tv-rail="true" className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar">
              {tabs.map((tab) => {
                const active = selectedTab === tab;
                if (platform.id === 'netflix' || platform.id === 'discovery') {
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setSelectedTab(tab)}
                      style={{
                        borderColor: active ? platform.color : 'transparent',
                      }}
                      className={`px-3 py-1.5 text-xs sm:text-sm font-bold shrink-0 border-b-2 cursor-pointer transition-colors whitespace-nowrap ${
                        active
                          ? 'text-white'
                          : 'text-[#B3B3B3] hover:text-white'
                      }`}
                    >
                      {tab}
                    </button>
                  );
                }
                return (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setSelectedTab(tab)}
                    style={{
                      backgroundColor: active ? platform.color : platform.surface,
                      color: active && platform.id === 'prime' ? '#04121C' : '#FFFFFF',
                      borderColor: active ? platform.color : 'rgba(255,255,255,0.1)',
                    }}
                    className="px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap"
                  >
                    {tab}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto pb-12">
        {forceShimmer ? (
          <OttPlatformShimmer platform={platform} includeFilterBar={false} />
        ) : isInitialLoading || zee5LangLoading ? (
          suppressShimmer && !zee5LangLoading ? (
            <div className="min-h-full" style={{ backgroundColor: platform.background }} />
          ) : (
            <OttPlatformShimmer platform={platform} includeFilterBar={false} />
          )
        ) : error ? (
          <div className="h-80 flex flex-col items-center justify-center text-center px-6 gap-4">
            <p className="text-white/80 text-sm">{error}</p>
            <button
              type="button"
              onClick={() => fetchBrandCatalog(true)}
              style={{ backgroundColor: platform.color }}
              className="px-5 py-2.5 rounded-xl text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} />
              Retry
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="h-72 flex flex-col items-center justify-center text-center px-6 gap-3">
            <Bookmark size={36} style={{ color: platform.color }} />
            <p className="text-white font-bold text-base">
              No titles match this filter yet
            </p>
            <button
              type="button"
              onClick={() => {
                setSelectedTab(tabs[0] ?? 'All');
                setAppleGenre('All');
                setZee5Universe('Premium');
                setZee5Language(null);
              }}
              className="px-4 py-2 rounded-lg bg-white/10 text-white text-xs font-bold cursor-pointer"
            >
              Reset Filter
            </button>
          </div>
        ) : (
          <>
            {renderPlatformHero()}

            {renderPlatformSignatureHub()}

            {renderPlatformShelves()}

            {/* Dynamic Genre Rows */}
            {localGenreRows.map(([genreTitle, list]) => (
              <ShelfRow
                key={genreTitle}
                title={genreTitle}
                items={list.slice(0, 20)}
                platformId={platform.id}
                accentColor={platform.color}
                variant={
                  platform.id === 'prime' || platform.id === 'discovery'
                    ? 'landscape'
                    : 'poster'
                }
                onTap={(it) => onOpenDetail(it)}
                onExplore={() =>
                  onExploreAll(`${platform.name} · ${genreTitle}`, list)
                }
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
};
