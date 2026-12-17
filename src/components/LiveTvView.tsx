import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Play, Radio, RefreshCw, Search, Tv } from 'lucide-react';
import { OTT_PLATFORMS } from '../constants/platforms';
import { loadLiveTvChannels } from '../services/api';
import { CatalogItem, LiveChannel } from '../types/catalog';
import { OttBrandMark } from './OttRail';
import { LiveTvShimmer } from './OttShimmers';

interface LiveTvViewProps {
  onPlayChannel: (ch: LiveChannel, asItem: CatalogItem) => void;
  forceShimmer?: boolean;
  reloadTrigger?: number;
}

const PAGE_STEP = 120;

export const LiveTvView: React.FC<LiveTvViewProps> = ({
  onPlayChannel,
  forceShimmer = false,
  reloadTrigger = 0,
}) => {
  const livePlatform =
    OTT_PLATFORMS.find((p) => p.id === 'live_tv') ?? OTT_PLATFORMS[9];

  const [channels, setChannels] = useState<LiveChannel[]>([]);
  const [category, setCategory] = useState<string>('All');
  const [query, setQuery] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(PAGE_STEP);
  const [brokenLogos, setBrokenLogos] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const fetchChannels = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const list = await loadLiveTvChannels(forceRefresh);
      if (list.length === 0) {
        setError('No Live TV channels available right now.');
      }
      setChannels(list);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Unable to load Live TV channels.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchChannels(false);
  }, [fetchChannels, reloadTrigger]);

  useEffect(() => {
    setVisibleLimit(PAGE_STEP);
  }, [category, query]);

  const categories = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of channels) {
      const cat = c.category.trim() || 'General';
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    const topCats = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name)
      .slice(0, 12);
    return ['All', ...topCats];
  }, [channels]);

  const allFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return channels.filter((c) => {
      if (category !== 'All' && c.category !== category) return false;
      if (
        q &&
        !c.name.toLowerCase().includes(q) &&
        !c.category.toLowerCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [channels, category, query]);

  const filtered = useMemo(
    () => allFiltered.slice(0, visibleLimit),
    [allFiltered, visibleLimit],
  );

  const toCatalogItem = (ch: LiveChannel): CatalogItem => ({
    id: `live-${ch.id}`,
    tmdbId: ch.id,
    type: 'live',
    title: ch.name,
    overview: ch.category,
    year: '',
    voteAverage: null,
    posterPath: ch.logo,
    backdropPath: ch.logo,
    genres: [ch.category],
    platforms: ['live_tv'],
    originalLanguage: '',
    raw: { stream_url: ch.url, is_live: true },
  });

  const markLogoBroken = (id: string) => {
    setBrokenLogos((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#07060F]">
      <header className="h-14 px-4 sm:px-6 bg-[#0B0D17]/95 border-b border-white/10 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <OttBrandMark platform={livePlatform} size={32} />
          <span className="hidden md:inline text-[11px] font-bold tracking-wider uppercase text-[#94A3B8] truncate">
            Live News, Sports & Channels
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="flex items-center gap-2 px-2.5 sm:px-3 py-1.5 rounded-xl bg-[#111522] border border-white/10">
            <Search size={14} className="text-[#37E0C0] shrink-0" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search channels…"
              className="bg-transparent text-xs text-white placeholder:text-white/40 focus:outline-none w-28 sm:w-36 md:w-48"
            />
          </div>
          <button
            type="button"
            onClick={() => void fetchChannels(true)}
            title="Refresh Live TV channels"
            className="flex items-center gap-1.5 text-xs font-bold text-[#37E0C0] px-2 py-1.5 rounded-lg hover:bg-white/5 cursor-pointer"
          >
            <Radio size={14} />
            <span className="tabular-nums">{channels.length}</span>
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto pb-12">
        {forceShimmer || loading ? (
          <LiveTvShimmer platform={livePlatform} />
        ) : error ? (
          <div className="h-80 flex flex-col items-center justify-center text-center px-6 gap-4">
            <p className="text-white/80 text-sm">{error}</p>
            <button
              type="button"
              onClick={() => void fetchChannels(true)}
              className="px-5 py-2.5 rounded-xl bg-[#37E0C0] text-[#05070B] font-bold text-sm flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} />
              Retry
            </button>
          </div>
        ) : (
          <div className="p-4 sm:p-6 xl:p-8 space-y-6">
            <div
              data-tv-rail="true"
              className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar"
            >
              {categories.map((cat, idx) => {
                const active = category === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    data-tv-autofocus={idx === 0 ? 'true' : undefined}
                    onClick={() => setCategory(cat)}
                    className={`px-3.5 py-1.5 rounded-full text-xs font-bold shrink-0 border cursor-pointer transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[#37E0C0]/20 text-[#37E0C0] border-[#37E0C0]'
                        : 'bg-[#111522] text-[#94A3B8] border-white/10 hover:text-white'
                    }`}
                  >
                    {cat}
                  </button>
                );
              })}
            </div>

            {filtered.length === 0 ? (
              <div className="h-48 flex flex-col items-center justify-center text-center text-white/60 text-sm">
                No matching channels found.
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                {filtered.map((ch) => {
                  const showLogo = Boolean(ch.logo) && !brokenLogos.has(ch.id);
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      data-tv-card="true"
                      onClick={() => onPlayChannel(ch, toCatalogItem(ch))}
                      className="group text-left cursor-pointer focus:outline-none"
                    >
                      <div className="tv-card-frame rounded-xl border border-white/10 hover:border-[#37E0C0]/60 focus-visible:border-white overflow-hidden bg-[#111522] transition-all">
                        <div className="relative aspect-video p-3 flex flex-col justify-between bg-gradient-to-br from-[#162033] via-[#0B0F1A] to-[#07060F]">
                          <div className="flex items-center justify-between">
                            <span className="px-2 py-0.5 rounded bg-red-600 text-white text-[10px] font-black tracking-wider">
                              LIVE
                            </span>
                            <span className="px-2 py-0.5 rounded bg-black/50 border border-white/15 text-white/85 text-[10px] font-bold">
                              {ch.category}
                            </span>
                          </div>

                          <div className="flex items-center justify-center flex-1 py-2">
                            {showLogo ? (
                              <img
                                src={ch.logo}
                                alt={ch.name}
                                loading="lazy"
                                referrerPolicy="no-referrer"
                                onError={() => markLogoBroken(ch.id)}
                                className="max-h-14 max-w-[140px] object-contain"
                              />
                            ) : (
                              <Tv size={32} className="text-[#37E0C0]/70" />
                            )}
                          </div>

                          <div className="tv-card-play absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity bg-black/35">
                            <span className="w-11 h-11 rounded-full bg-[#37E0C0] text-[#05070B] flex items-center justify-center shadow-lg">
                              <Play size={18} className="fill-current ml-0.5" />
                            </span>
                          </div>
                        </div>

                        <div className="p-3.5">
                          <h3 className="text-white font-bold text-sm truncate">
                            {ch.name}
                          </h3>
                          <p className="text-[#94A3B8] text-xs truncate mt-0.5">
                            {ch.category} · Live Stream
                          </p>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            {visibleLimit < allFiltered.length && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={() => setVisibleLimit((v) => v + PAGE_STEP)}
                  className="px-5 py-2.5 rounded-xl bg-[#111522] hover:bg-[#192033] border border-white/15 text-white font-bold text-xs cursor-pointer transition-colors"
                >
                  Show More Channels ({allFiltered.length - visibleLimit} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
