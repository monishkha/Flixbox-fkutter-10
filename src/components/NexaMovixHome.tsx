import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Info,
  Menu,
  Play,
  RefreshCw,
  Search,
  Star,
  Tv,
  User,
  X,
} from 'lucide-react';
import { OTT_PLATFORMS, OttPlatform } from '../constants/platforms';
import {
  isUnifiedCatalogFresh,
  loadAllIndianLanguages,
  loadAllOttAndNonOttCatalogs,
  loadIndustryCatalog,
  peekUnifiedCatalogCaches,
} from '../services/api';
import {
  CatalogItem,
  ContinueWatchingEntry,
  getCanonicalItemKeys,
  getTmdbId,
  imageUrl,
  isIndianTitle,
  isSeriesItem,
  matchesProviderCategory,
  parseCatalogItem,
  releaseDateMs,
  takeUniqueItems,
} from '../types/catalog';
import { MovieCard } from './MovieCard';
import { OttBrandMark } from './OttRail';
import { NexaMovixShimmer } from './OttShimmers';

interface NexaMovixHomeProps {
  platform: OttPlatform;
  worldRegion: boolean;
  continueWatching: ContinueWatchingEntry[];
  savedIds: Set<string>;
  onSelectPlatform: (p: OttPlatform) => void;
  onOpenSearch: (catalog: CatalogItem[]) => void;
  onOpenDetail: (item: CatalogItem, resume?: ContinueWatchingEntry) => void;
  onResumeEntry: (entry: ContinueWatchingEntry, item: CatalogItem) => void;
  onExploreAll: (title: string, items: CatalogItem[]) => void;
  forceShimmer?: boolean;
  suppressShimmer?: boolean;
  reloadTrigger?: number;
}

const TOP_TABS = ['New Releases', 'Bollywood', 'Hollywood', 'TV Shows'] as const;
const INDUSTRY_FILTERS = ['All', 'Hollywood', 'Bollywood', 'Tollywood'] as const;
const TYPE_SUBFILTERS = [
  { id: 'all', label: 'All' },
  { id: 'movie', label: 'Movies' },
  { id: 'series', label: 'Series' },
] as const;
const QUICK_GENRES = [
  'Action',
  'Comedy',
  'Drama',
  'Horror',
  'Romance',
  'Sci-Fi',
] as const;

interface ShelfProps {
  title: string;
  items: CatalogItem[];
  onTap: (item: CatalogItem) => void;
  onSeeAll?: () => void;
  isNewItem?: (item: CatalogItem) => boolean;
  continueEntries?: ContinueWatchingEntry[];
}

const Shelf: React.FC<ShelfProps> = ({
  title,
  items,
  onTap,
  onSeeAll,
  isNewItem,
  continueEntries,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  if (items.length === 0) return null;

  const scrollBy = (delta: number) => {
    scrollRef.current?.scrollBy({ left: delta, behavior: 'smooth' });
  };

  return (
    <section className="mt-6 xl:mt-8">
      <div className="px-4 sm:px-6 xl:px-8 flex items-center justify-between mb-2">
        <h2 className="text-white text-base sm:text-lg xl:text-xl font-extrabold tracking-tight">
          {title}
        </h2>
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
          {onSeeAll && (
            <button
              type="button"
              data-tv-card-accessory="true"
              onClick={onSeeAll}
              className="text-xs xl:text-sm font-bold text-[#B24CFF] hover:text-[#CE88FF] cursor-pointer whitespace-nowrap px-1.5 py-0.5 rounded"
            >
              See all
            </button>
          )}
        </div>
      </div>

      <div
        ref={scrollRef}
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
              platformId="desiflix"
              onTap={onTap}
              continueProgress={cwProps}
              showNewBadge={isNewItem ? isNewItem(item) : false}
            />
          );
        })}
      </div>
    </section>
  );
};

export const NexaMovixHome: React.FC<NexaMovixHomeProps> = ({
  platform,
  worldRegion,
  continueWatching,
  savedIds,
  onSelectPlatform,
  onOpenSearch,
  onOpenDetail,
  onResumeEntry,
  onExploreAll,
  forceShimmer = false,
  suppressShimmer = false,
  reloadTrigger = 0,
}) => {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [indianItems, setIndianItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [topTab, setTopTab] = useState<string>('New Releases');
  const [industry, setIndustry] = useState<string>('All');
  const [typeFilter, setTypeFilter] = useState<'all' | 'movie' | 'series'>('all');
  const [genreFilter, setGenreFilter] = useState<string>('All');
  const [heroIdx, setHeroIdx] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  const mergeUnique = useCallback((lists: CatalogItem[][]): CatalogItem[] => {
    const used = new Set<string>();
    const combined: CatalogItem[] = [];
    for (const list of lists) {
      combined.push(...takeUniqueItems(list, used));
    }
    return combined.sort((a, b) => releaseDateMs(b) - releaseDateMs(a));
  }, []);

  const loadedIndustryRef = useRef<Set<string>>(new Set());

  const loadCatalog = useCallback(async (forceRefresh = false) => {
    setError(null);

    const cachedLists = forceRefresh ? [] : peekUnifiedCatalogCaches(worldRegion);
    const cachedMerged = mergeUnique(cachedLists);
    const hasWarmCache = !forceRefresh && cachedMerged.length > 0 && reloadTrigger === 0;

    if (hasWarmCache) {
      setItems(cachedMerged);
      setLoading(false);
      // Already cached & fresh in localStorage: render instantaneously with ZERO redundant network calls!
      if (isUnifiedCatalogFresh()) {
        return;
      }
    } else {
      setLoading(true);
    }

    let renderedPrimary = hasWarmCache;
    let totalFound = cachedMerged.length;

    const appendBatch = (batch: CatalogItem[]) => {
      if (batch.length === 0) return;
      totalFound += batch.length;
      setItems((prev) => mergeUnique([prev, batch]));
      if (!renderedPrimary) {
        renderedPrimary = true;
        setLoading(false);
      }
    };

    try {
      await loadAllOttAndNonOttCatalogs(worldRegion, appendBatch, forceRefresh);

      if (totalFound === 0) {
        throw new Error('Catalogue could not load. Check connection and try again.');
      }

      setLoading(false);

      loadAllIndianLanguages('none')
        .then((ind) => {
          setIndianItems(ind);
          setItems((prev) => mergeUnique([prev, ind]));
        })
        .catch(() => {});
    } catch (err) {
      if (!hasWarmCache && totalFound === 0) {
        setError(err instanceof Error ? err.message : 'Failed to load catalog');
      }
      setLoading(false);
    }
  }, [mergeUnique, reloadTrigger, worldRegion]);

  useEffect(() => {
    void loadCatalog(false);
  }, [loadCatalog, reloadTrigger]);

  const isNewTitle = useCallback((item: CatalogItem) => {
    const ms = releaseDateMs(item);
    if (!ms) return false;
    const twoYearsAgo = Date.now() - 730 * 24 * 60 * 60 * 1000;
    return ms >= twoYearsAgo;
  }, []);

  const matchesIndustry = useCallback(
    (item: CatalogItem) => {
      if (industry === 'All') return true;
      const lang = String(
        item.raw.original_language ??
          item.raw.originalLanguage ??
          item.originalLanguage ??
          '',
      )
        .trim()
        .toLowerCase();
      if (industry === 'Bollywood') return lang === 'hi';
      if (industry === 'Tollywood') return lang === 'te';
      if (industry === 'Hollywood') {
        const countries = JSON.stringify(
          item.raw.origin_country ??
            item.raw.original_country ??
            item.raw.production_countries ??
            '',
        ).toUpperCase();
        return countries.includes('US') || countries.includes('GB') || lang === 'en';
      }
      return true;
    },
    [industry],
  );

  // Guarantee Bollywood, Hollywood, and Tollywood are NEVER empty when selected
  useEffect(() => {
    if (
      industry !== 'Bollywood' &&
      industry !== 'Hollywood' &&
      industry !== 'Tollywood'
    ) {
      return;
    }
    const localCount = items.filter(matchesIndustry).length;
    if (localCount >= 15 || loadedIndustryRef.current.has(industry)) return;
    loadedIndustryRef.current.add(industry);
    void loadIndustryCatalog(industry)
      .then((extra) => {
        if (extra.length > 0) {
          setItems((prev) => mergeUnique([prev, extra]));
        }
      })
      .catch(() => {
        loadedIndustryRef.current.delete(industry);
      });
  }, [industry, items, matchesIndustry, mergeUnique]);

  const filtered = useMemo(() => {
    let list = items.filter(matchesIndustry);
    if (typeFilter === 'movie') {
      list = list.filter((i) => !isSeriesItem(i));
    } else if (typeFilter === 'series') {
      list = list.filter((i) => isSeriesItem(i));
    } else if (topTab === 'TV Shows') {
      list = list.filter((i) => isSeriesItem(i));
    } else if (topTab === 'New Releases' && industry === 'All') {
      const recent = list.filter(isNewTitle);
      if (recent.length >= 4) list = recent;
    }
    if (genreFilter !== 'All') {
      list = list.filter((i) =>
        matchesProviderCategory(i, genreFilter, 'desiflix', savedIds),
      );
    }
    return list;
  }, [
    items,
    matchesIndustry,
    typeFilter,
    topTab,
    industry,
    isNewTitle,
    genreFilter,
    savedIds,
  ]);

  const heroSlides = useMemo(() => {
    const candidates = filtered.filter((i) => i.backdropPath || i.posterPath);
    return candidates.slice(0, 8);
  }, [filtered]);

  useEffect(() => {
    setHeroIdx(0);
  }, [heroSlides.length, topTab, industry, typeFilter]);

  useEffect(() => {
    if (heroSlides.length < 2) return;
    const timer = window.setInterval(() => {
      setHeroIdx((i) => (i + 1) % heroSlides.length);
    }, 5200);
    return () => window.clearInterval(timer);
  }, [heroSlides.length]);

  const {
    newReleases,
    trending,
    filteredMoviesOnly,
    filteredSeriesOnly,
    recentlyAdded,
    indianPicks,
  } = useMemo(() => {
    const used = new Set<string>();
    const newPool = filtered.filter(isNewTitle);
    const nr = takeUniqueItems(newPool, used, 16);

    const trendPool = [...filtered].sort(
      (a, b) => (b.voteAverage ?? 0) - (a.voteAverage ?? 0),
    );
    const tr = takeUniqueItems(trendPool, used, 16);

    const moviesPool = filtered.filter((i) => !isSeriesItem(i));
    const fm = takeUniqueItems(moviesPool, used, 18);

    const seriesPool = filtered.filter((i) => isSeriesItem(i));
    const fs = takeUniqueItems(seriesPool, used, 18);

    const ra = takeUniqueItems(filtered, used, 18);

    const indianPool = [...indianItems, ...items.filter(isIndianTitle)].filter((it) => {
      const keys = getCanonicalItemKeys(it);
      return !keys.some((k) => used.has(k));
    });
    const ip = takeUniqueItems(indianPool, used, 18);

    return {
      newReleases: nr,
      trending: tr,
      filteredMoviesOnly: fm,
      filteredSeriesOnly: fs,
      recentlyAdded: ra,
      indianPicks: ip,
    };
  }, [filtered, isNewTitle, indianItems, items]);

  const continueItems = useMemo(
    () =>
      continueWatching
        .filter((e) => e.platformId === 'desiflix' && e.item)
        .map((e) => parseCatalogItem(e.item)),
    [continueWatching],
  );

  const desiflixCw = useMemo(
    () => continueWatching.filter((e) => e.platformId === 'desiflix'),
    [continueWatching],
  );

  const handleResumeTap = (item: CatalogItem) => {
    const match = desiflixCw.find(
      (c) =>
        c.id === getTmdbId(item) &&
        isSeriesItem(parseCatalogItem(c.item)) === isSeriesItem(item),
    );
    if (match) {
      onResumeEntry(match, item);
    } else {
      onOpenDetail(item);
    }
  };

  const activeHero = heroSlides[heroIdx] ?? heroSlides[0];
  const heroBg = activeHero
    ? imageUrl(activeHero.backdropPath || activeHero.posterPath, 1280)
    : '';

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#07060F]">
      {/* Top Bar */}
      <header className="h-12 sm:h-13 px-4 sm:px-6 bg-[#0B0D17]/95 border-b border-white/10 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setMenuOpen(true)}
            className="p-2 -ml-2 rounded-full hover:bg-white/10 text-white cursor-pointer"
            title="Menu"
          >
            <Menu size={19} />
          </button>
          <OttBrandMark platform={platform} size={30} />
          <div data-tv-rail="true" className="hidden sm:flex items-center gap-1.5 ml-3 overflow-x-auto no-scrollbar">
            {TOP_TABS.map((tab) => {
              const active =
                (tab === 'Bollywood' && industry === 'Bollywood') ||
                (tab === 'Hollywood' && industry === 'Hollywood') ||
                (industry === 'All' && topTab === tab);
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    if (tab === 'Bollywood' || tab === 'Hollywood') {
                      setIndustry(tab);
                      setTypeFilter('all');
                      setTopTab('New Releases');
                    } else if (tab === 'TV Shows') {
                      setIndustry('All');
                      setTypeFilter('series');
                      setTopTab(tab);
                    } else {
                      setIndustry('All');
                      setTypeFilter('all');
                      setTopTab(tab);
                    }
                  }}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition-colors cursor-pointer whitespace-nowrap ${
                    active
                      ? 'bg-[#8B5CF6]/25 text-white border border-[#8B5CF6]/60'
                      : 'text-[#9CA3AF] hover:text-white'
                  }`}
                >
                  {tab}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            data-tv-search="true"
            onClick={() => onOpenSearch(items)}
            className="px-3 py-1.5 rounded-xl bg-[#12141F] hover:bg-[#1A1D2B] border border-white/10 text-white/85 flex items-center gap-2 text-xs font-semibold cursor-pointer whitespace-nowrap"
          >
            <Search size={15} className="text-[#B24CFF]" />
            <span className="hidden sm:inline">Search movies, series…</span>
          </button>

          <button
            type="button"
            onClick={() => setProfileOpen(true)}
            className="w-8 h-8 rounded-full bg-[#1A1D2B] border border-white/15 flex items-center justify-center text-white hover:border-[#8B5CF6] cursor-pointer shrink-0"
            title="Profile & Library"
          >
            <User size={16} />
          </button>
        </div>
      </header>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto pb-12">
        {forceShimmer ? (
          <NexaMovixShimmer platform={platform} />
        ) : loading ? (
          suppressShimmer ? (
            <div className="min-h-full bg-[#07060F]" />
          ) : (
            <NexaMovixShimmer platform={platform} />
          )
        ) : error ? (
          <div className="h-80 flex flex-col items-center justify-center text-center px-6 gap-4">
            <p className="text-white/80 text-sm">{error}</p>
            <button
              type="button"
              onClick={() => void loadCatalog(true)}
              className="px-5 py-2.5 rounded-xl bg-[#8B5CF6] text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} />
              Retry
            </button>
          </div>
        ) : (
          <>
            {/* Hero Slider — viewport-proportioned so Filter Chips & Catalogue stay immediately visible on TV & mobile */}
            {activeHero && (
              <div className="px-4 sm:px-6 xl:px-8 pt-3">
                <div className="relative h-[215px] sm:h-[250px] md:h-[285px] lg:h-[325px] xl:h-[365px] max-h-[44vh] rounded-2xl overflow-hidden bg-[#12141F] border border-white/10">
                  {heroBg && (
                    <img
                      src={heroBg}
                      alt={activeHero.title}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover object-center transition-opacity duration-500"
                    />
                  )}
                  <div className="absolute inset-0 bg-gradient-to-r from-[#07060F] via-[#07060F]/72 to-transparent" />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#07060F] via-transparent to-[#07060F]/25" />

                  <div className="absolute inset-y-0 left-0 flex flex-col justify-end p-4 sm:p-6 xl:p-8 max-w-xl">
                    <span className="text-[10px] sm:text-[11px] font-extrabold tracking-[0.22em] text-[#C46BFF] uppercase mb-1">
                      {industry === 'All'
                        ? 'FEATURED ON FLIXBOX'
                        : `${industry.toUpperCase()} SPOTLIGHT`}
                    </span>
                    <h1 className="text-xl sm:text-3xl xl:text-4xl font-black text-white leading-tight line-clamp-1 sm:line-clamp-2">
                      {activeHero.title}
                    </h1>
                    <div className="flex flex-wrap items-center gap-2 mt-1.5 text-xs font-bold text-white/85">
                      {activeHero.year && (
                        <span className="tabular-nums">{activeHero.year}</span>
                      )}
                      <span>·</span>
                      <span>{isSeriesItem(activeHero) ? 'TV Show' : 'Movie'}</span>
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
                      <p className="mt-1.5 text-white/75 text-xs sm:text-sm line-clamp-2">
                        {activeHero.overview}
                      </p>
                    )}

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        data-tv-autofocus="true"
                        onClick={() => onOpenDetail(activeHero)}
                        className="px-4 py-2 xl:px-5 xl:py-2.5 rounded-xl bg-gradient-to-r from-[#8B5CF6] to-[#6D28D9] hover:brightness-110 text-white font-extrabold text-xs sm:text-sm flex items-center gap-2 shadow-lg cursor-pointer whitespace-nowrap"
                      >
                        <Play size={15} className="fill-white" />
                        Watch Now
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenDetail(activeHero)}
                        className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs sm:text-sm flex items-center gap-1.5 backdrop-blur-sm cursor-pointer whitespace-nowrap"
                      >
                        <Info size={15} />
                        Details
                      </button>
                    </div>
                  </div>

                  {heroSlides.length > 1 && (
                    <>
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={() =>
                          setHeroIdx(
                            (i) => (i - 1 + heroSlides.length) % heroSlides.length,
                          )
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
                      <div className="absolute bottom-3 right-4 flex items-center gap-1.5">
                        {heroSlides.map((_, idx) => (
                          <button
                            key={idx}
                            type="button"
                            tabIndex={-1}
                            onClick={() => setHeroIdx(idx)}
                            className={`h-1.5 rounded-full transition-all cursor-pointer ${
                              idx === heroIdx ? 'w-6 bg-[#B24CFF]' : 'w-1.5 bg-white/40'
                            }`}
                          />
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Row 1: Industry & Genre Filter Chips */}
            <div
              data-tv-rail="true"
              className="px-4 sm:px-6 xl:px-8 py-2 pt-4 flex items-center gap-2 overflow-x-auto no-scrollbar"
            >
              {INDUSTRY_FILTERS.map((ind) => {
                const active = industry === ind;
                return (
                  <button
                    key={ind}
                    type="button"
                    onClick={() => {
                      setIndustry(ind);
                      setGenreFilter('All');
                    }}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#8B5CF6] text-white border-[#8B5CF6] shadow-md shadow-[#8B5CF6]/30'
                        : 'bg-[#12141F] text-[#9CA3AF] border-white/10 hover:text-white'
                    }`}
                  >
                    {ind}
                  </button>
                );
              })}
              <span className="h-4 w-px bg-white/15 shrink-0 mx-1" />
              {QUICK_GENRES.map((g) => {
                const active = genreFilter === g;
                return (
                  <button
                    key={g}
                    type="button"
                    onClick={() => setGenreFilter(active ? 'All' : g)}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#8B5CF6]/25 text-white border-[#8B5CF6]'
                        : 'bg-[#12141F] text-[#9CA3AF] border-white/10 hover:text-white'
                    }`}
                  >
                    {g}
                  </button>
                );
              })}
            </div>

            {/* Row 2: Format Sub-Filter directly underneath selected Industry (All | Movies | Series) */}
            <div
              data-tv-rail="true"
              className="px-4 sm:px-6 xl:px-8 py-1.5 flex items-center gap-2 overflow-x-auto no-scrollbar"
            >
              <span className="text-[11px] font-bold uppercase tracking-wider text-white/45 shrink-0 mr-1">
                {industry}:
              </span>
              {TYPE_SUBFILTERS.map((sub) => {
                const active = typeFilter === sub.id;
                return (
                  <button
                    key={sub.id}
                    type="button"
                    onClick={() => setTypeFilter(sub.id)}
                    className={`px-3 py-1 rounded-lg text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-white text-black border-white'
                        : 'bg-[#12141F] text-white/75 border-white/10 hover:border-white/30 hover:text-white'
                    }`}
                  >
                    {sub.label}
                  </button>
                );
              })}
              <span className="ml-auto text-[11px] text-white/45 font-semibold shrink-0 tabular-nums">
                {filtered.length} titles
              </span>
            </div>

            {/* Shelves */}
            <Shelf
              title="Continue Watching"
              items={continueItems}
              continueEntries={desiflixCw}
              onTap={handleResumeTap}
              onSeeAll={() => onExploreAll('Continue Watching', continueItems)}
            />

            <Shelf
              title={
                industry === 'All'
                  ? 'New Releases'
                  : `${industry} · New Releases`
              }
              items={newReleases}
              isNewItem={isNewTitle}
              onTap={(it) => onOpenDetail(it)}
              onSeeAll={() =>
                onExploreAll(
                  `${industry} · New Releases`,
                  filtered.filter(isNewTitle),
                )
              }
            />

            <Shelf
              title={
                industry === 'All'
                  ? 'Trending Now'
                  : `${industry} · Top Rated`
              }
              items={trending}
              isNewItem={isNewTitle}
              onTap={(it) => onOpenDetail(it)}
              onSeeAll={() => onExploreAll(`${industry} · Trending`, filtered)}
            />

            {typeFilter !== 'series' && filteredMoviesOnly.length > 0 && (
              <Shelf
                title={
                  industry === 'All' ? 'Movies' : `${industry} Movies`
                }
                items={filteredMoviesOnly}
                isNewItem={isNewTitle}
                onTap={(it) => onOpenDetail(it)}
                onSeeAll={() =>
                  onExploreAll(
                    `${industry} · Movies`,
                    filtered.filter((i) => !isSeriesItem(i)),
                  )
                }
              />
            )}

            {typeFilter !== 'movie' && filteredSeriesOnly.length > 0 && (
              <Shelf
                title={
                  industry === 'All' ? 'TV Series' : `${industry} Series`
                }
                items={filteredSeriesOnly}
                isNewItem={isNewTitle}
                onTap={(it) => onOpenDetail(it)}
                onSeeAll={() =>
                  onExploreAll(
                    `${industry} · Series`,
                    filtered.filter((i) => isSeriesItem(i)),
                  )
                }
              />
            )}

            <Shelf
              title="Recently Added"
              items={recentlyAdded}
              isNewItem={isNewTitle}
              onTap={(it) => onOpenDetail(it)}
              onSeeAll={() => onExploreAll('Recently Added', filtered)}
            />

            {industry === 'All' && !worldRegion && indianPicks.length > 0 && (
              <Shelf
                title="Indian Languages & Regional Picks"
                items={indianPicks}
                isNewItem={isNewTitle}
                onTap={(it) => onOpenDetail(it)}
                onSeeAll={() =>
                  onExploreAll('Indian Regional Picks', indianPicks)
                }
              />
            )}
          </>
        )}
      </div>

      {/* Navigation Drawer */}
      {menuOpen && (
        <div
          data-tv-scope="menu"
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex"
          onClick={() => setMenuOpen(false)}
        >
          <div
            className="w-72 bg-[#0E1019] border-r border-white/10 h-full p-5 flex flex-col gap-4 overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <OttBrandMark platform={platform} size={30} />
              <button
                type="button"
                onClick={() => setMenuOpen(false)}
                className="p-1.5 rounded-full hover:bg-white/10 text-white cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="text-[11px] font-extrabold tracking-widest text-[#9CA3AF] uppercase mt-2">
              Streaming Universes
            </div>

            <div className="space-y-1.5">
              {OTT_PLATFORMS.map((p, idx) => {
                const active = p.id === platform.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    data-tv-autofocus={idx === 0 ? 'true' : undefined}
                    onClick={() => {
                      setMenuOpen(false);
                      onSelectPlatform(p);
                    }}
                    className={`w-full px-3 py-2.5 rounded-xl flex items-center gap-3 text-left cursor-pointer transition-colors ${
                      active
                        ? 'bg-white/10 text-white border border-white/20'
                        : 'hover:bg-white/5 text-white/80'
                    }`}
                  >
                    <OttBrandMark platform={p} size={28} compact />
                    <div className="min-w-0">
                      <p className="text-sm font-bold truncate">{p.name}</p>
                      <p className="text-[11px] text-white/50 truncate">
                        {p.descriptor}
                      </p>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Profile Modal */}
      {profileOpen && (
        <div
          data-tv-scope="profile"
          className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
          onClick={() => setProfileOpen(false)}
        >
          <div
            className="w-full max-w-md bg-[#12141F] border border-white/10 rounded-2xl p-6 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-white font-extrabold text-lg">
                Your FlixBox Space
              </h3>
              <button
                type="button"
                onClick={() => setProfileOpen(false)}
                className="p-1.5 rounded-full hover:bg-white/10 text-white cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="p-3.5 rounded-xl bg-[#1A1D2B] border border-white/5">
                <p className="text-xs text-[#9CA3AF]">My List</p>
                <p className="text-2xl font-black text-white mt-0.5 tabular-nums">
                  {savedIds.size}
                </p>
              </div>
              <div className="p-3.5 rounded-xl bg-[#1A1D2B] border border-white/5">
                <p className="text-xs text-[#9CA3AF]">Continue Watching</p>
                <p className="text-2xl font-black text-white mt-0.5 tabular-nums">
                  {continueWatching.length}
                </p>
              </div>
            </div>
            <button
              type="button"
              data-tv-autofocus="true"
              onClick={() => {
                setProfileOpen(false);
                const live = OTT_PLATFORMS.find((p) => p.id === 'live_tv');
                if (live) onSelectPlatform(live);
              }}
              className="w-full py-2.5 px-4 rounded-xl bg-[#37E0C0]/15 hover:bg-[#37E0C0]/25 border border-[#37E0C0]/40 text-[#37E0C0] text-sm font-bold flex items-center justify-center gap-2 cursor-pointer"
            >
              <Tv size={16} />
              Open Live TV Channels
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
