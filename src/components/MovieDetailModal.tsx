import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  Film,
  Info,
  Play,
  Plus,
  RefreshCw,
  Share2,
  Star,
  ThumbsUp,
  User,
} from 'lucide-react';
import { getOttTokens, OttPlatform } from '../constants/platforms';
import {
  loadRelatedCatalog,
  loadSeriesDetail,
  prefetchPlaybackCandidates,
} from '../services/api';
import {
  castFromItem,
  CatalogItem,
  ContinueWatchingEntry,
  directorFromItem,
  genreNamesFromItem,
  getTmdbId,
  imageUrl,
  isSeriesItem,
  SeriesEpisode,
} from '../types/catalog';
import { MovieCard } from './MovieCard';
import { OttBrandMark } from './OttRail';
import {
  DetailsTabShimmer,
  EpisodesGridShimmer,
  MovieDetailFullShimmer,
  RelatedGridShimmer,
} from './OttShimmers';

interface MovieDetailModalProps {
  item: CatalogItem;
  platform: OttPlatform;
  isSaved: boolean;
  resumeEntry?: ContinueWatchingEntry;
  forceShimmer?: boolean;
  onToggleSaved: (item: CatalogItem) => void;
  onClose: () => void;
  onSelectRelated: (item: CatalogItem) => void;
  onPlay: (payload: {
    item: CatalogItem;
    season?: number;
    episode?: number;
    seriesEpisodes: SeriesEpisode[];
    initialPositionMs: number;
  }) => void;
}

export const MovieDetailModal: React.FC<MovieDetailModalProps> = ({
  item,
  platform,
  isSaved,
  resumeEntry,
  forceShimmer = false,
  onToggleSaved,
  onClose,
  onSelectRelated,
  onPlay,
}) => {
  const tokens = getOttTokens(platform);
  const series = isSeriesItem(item);
  const pid = platform.id;

  const [selectedTab, setSelectedTab] = useState<'episodes' | 'related' | 'details'>(
    series ? 'episodes' : 'related',
  );
  const [seriesEpisodes, setSeriesEpisodes] = useState<SeriesEpisode[]>([]);
  const [seriesSeasons, setSeriesSeasons] = useState<number[]>([]);
  const [selectedSeason, setSelectedSeason] = useState<number>(
    resumeEntry?.season ?? 1,
  );
  const [seriesLoading, setSeriesLoading] = useState(false);
  const [seriesError, setSeriesError] = useState<string | null>(null);

  const [relatedItems, setRelatedItems] = useState<CatalogItem[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [liked, setLiked] = useState(false);
  const [feedbackToast, setFeedbackToast] = useState<string | null>(null);

  const flashNotice = (msg: string) => {
    setFeedbackToast(msg);
    window.setTimeout(() => setFeedbackToast(null), 1600);
  };

  useEffect(() => {
    setSelectedTab(series ? 'episodes' : 'related');
    setSeriesEpisodes([]);
    setSeriesSeasons([]);
    setSelectedSeason(resumeEntry?.season ?? 1);
    setLiked(false);
    // Only reset modal episode/season lists when navigating to a genuinely different item.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, series]);

  useEffect(() => {
    if (
      resumeEntry?.season !== undefined &&
      (seriesSeasons.length === 0 || seriesSeasons.includes(resumeEntry.season))
    ) {
      setSelectedSeason(resumeEntry.season);
    }
  }, [resumeEntry?.season, seriesSeasons]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const fetchSeriesEpisodes = useCallback(async () => {
    if (!series) return;
    setSeriesLoading(true);
    setSeriesError(null);
    try {
      const meta = await loadSeriesDetail(item);
      setSeriesEpisodes(meta.episodes);
      const visibleSeasons = meta.seasons.filter((s) => s > 0);
      const seasons = visibleSeasons.length > 0 ? visibleSeasons : meta.seasons;
      setSeriesSeasons(seasons);
      if (seasons.length > 0) {
        setSelectedSeason((prev) => (seasons.includes(prev) ? prev : seasons[0]));
      }
    } catch {
      setSeriesError('Episodes could not be loaded.');
    } finally {
      setSeriesLoading(false);
    }
  }, [item, series]);

  useEffect(() => {
    if (series) {
      fetchSeriesEpisodes();
    }
  }, [series, fetchSeriesEpisodes]);

  // Prefetch playback candidates immediately when detail modal opens so tapping Play starts instant
  useEffect(() => {
    if (forceShimmer) return;
    if (!series) {
      prefetchPlaybackCandidates(item);
      return;
    }
    const targetSeason = resumeEntry?.season ?? seriesSeasons[0] ?? 1;
    const targetEpisode = resumeEntry?.episode ?? 1;
    prefetchPlaybackCandidates(item, targetSeason, targetEpisode);
  }, [
    forceShimmer,
    item,
    series,
    resumeEntry?.season,
    resumeEntry?.episode,
    seriesSeasons,
  ]);

  const [relatedReloadTick, setRelatedReloadTick] = useState(0);

  useEffect(() => {
    let active = true;
    setRelatedLoading(true);
    loadRelatedCatalog(item, platform.apiBrand, 16)
      .then((list) => {
        if (!active) return;
        const currentId = getTmdbId(item);
        setRelatedItems(
          list
            .filter((x) => getTmdbId(x) !== currentId && x.id !== item.id)
            .slice(0, 14),
        );
      })
      .catch(() => {
        if (active) setRelatedItems([]);
      })
      .finally(() => {
        if (active) setRelatedLoading(false);
      });
    return () => {
      active = false;
    };
  }, [item, platform.apiBrand, series, relatedReloadTick]);

  const seasonEpisodes = useMemo(
    () =>
      seriesEpisodes
        .filter((e) => e.season === selectedSeason)
        .sort((a, b) => a.episode - b.episode),
    [seriesEpisodes, selectedSeason],
  );

  const hasResume =
    (resumeEntry?.positionMs ?? 0) > 0 ||
    (series &&
      resumeEntry?.season !== undefined &&
      resumeEntry?.episode !== undefined);

  const resumeTimeLabel = useMemo(() => {
    const ms = resumeEntry?.positionMs ?? 0;
    if (!Number.isFinite(ms) || ms <= 3000) return '';
    const totalSec = Math.floor(ms / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) {
      return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }, [resumeEntry?.positionMs]);

  const resumeButtonLabel = useMemo(() => {
    if (!hasResume) return '';
    const base =
      series && resumeEntry?.season
        ? `Resume S${resumeEntry.season} E${resumeEntry.episode ?? 1}`
        : 'Resume';
    return resumeTimeLabel ? `${base} · ${resumeTimeLabel}` : base;
  }, [hasResume, resumeEntry?.episode, resumeEntry?.season, resumeTimeLabel, series]);

  const seasonEpisodeCounts = useMemo(() => {
    const map = new Map<number, number>();
    for (const ep of seriesEpisodes) {
      map.set(ep.season, (map.get(ep.season) ?? 0) + 1);
    }
    return map;
  }, [seriesEpisodes]);

  const backdrop = imageUrl(item.backdropPath || item.posterPath, 1280);
  const poster = imageUrl(item.posterPath, 500);
  const release = String(
    item.raw.release_date ?? item.raw.first_air_date ?? item.year ?? '',
  );
  const runtimeRaw =
    item.raw.runtime ??
    (Array.isArray(item.raw.episode_run_time)
      ? item.raw.episode_run_time[0]
      : null);
  const runtimeLabel = runtimeRaw
    ? typeof runtimeRaw === 'number'
      ? `${runtimeRaw}m`
      : String(runtimeRaw)
    : series
      ? seriesSeasons.length > 1
        ? `${seriesSeasons.length} Seasons`
        : '1 Season'
      : 'Feature';

  const genres = genreNamesFromItem(item);
  const cast = castFromItem(item.raw);
  const director = directorFromItem(item.raw);
  const matchPercent = item.voteAverage
    ? Math.min(99, Math.max(76, Math.round(item.voteAverage * 10 + 18)))
    : 94;

  const startPrimaryPlayback = () => {
    const startSeason = series
      ? resumeEntry?.season ?? seriesSeasons[0] ?? 1
      : undefined;
    const startEpisode = series ? resumeEntry?.episode ?? 1 : undefined;
    onPlay({
      item,
      season: startSeason,
      episode: startEpisode,
      seriesEpisodes,
      initialPositionMs: resumeEntry?.positionMs ?? 0,
    });
  };

  const playEpisode = (ep: SeriesEpisode) => {
    const epResume =
      resumeEntry?.season === ep.season && resumeEntry?.episode === ep.episode
        ? resumeEntry.positionMs
        : 0;
    onPlay({
      item,
      season: ep.season,
      episode: ep.episode,
      seriesEpisodes,
      initialPositionMs: epResume,
    });
  };

  const handleShare = () => {
    if (navigator.share) {
      navigator
        .share({ title: item.title, text: item.overview || item.title })
        .catch(() => {});
    } else if (navigator.clipboard) {
      navigator.clipboard.writeText(item.title).catch(() => {});
      flashNotice(`Copied "${item.title}"`);
    }
  };

  /* ------------------------------------------------------------------------ */
  /* Shared Season Dropdown & Episode Renderers                               */
  /* ------------------------------------------------------------------------ */
  const renderSeasonSelect = (roundedClass = 'rounded-lg') =>
    seriesSeasons.length > 0 ? (
      <select
        value={selectedSeason}
        onChange={(e) => setSelectedSeason(Number(e.target.value))}
        className={`px-3.5 py-2 ${roundedClass} bg-[#20232C] text-white text-xs sm:text-sm font-bold border border-white/15 focus:outline-none cursor-pointer`}
      >
        {seriesSeasons.map((s) => {
          const epCount = seasonEpisodeCounts.get(s);
          return (
            <option key={s} value={s}>
              {epCount ? `Season ${s} (${epCount} Eps)` : `Season ${s}`}
            </option>
          );
        })}
      </select>
    ) : null;

  const renderEpisodeListRows = (accent: string, primeBadge = false) => {
    if (seriesLoading) return <EpisodesGridShimmer platform={platform} />;
    if (seriesError) {
      return (
        <div className="py-6 flex items-center justify-between bg-white/5 rounded-xl px-4">
          <p className="text-[#9298A7] text-sm">{seriesError}</p>
          <button
            type="button"
            onClick={fetchSeriesEpisodes}
            className="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer"
          >
            <RefreshCw size={18} />
          </button>
        </div>
      );
    }
    if (seasonEpisodes.length === 0) {
      return (
        <button
          type="button"
          onClick={() =>
            playEpisode({
              season: selectedSeason || 1,
              episode: 1,
              title: `Episode 1`,
              overview: item.overview || `Watch Season ${selectedSeason || 1}, Episode 1`,
              thumbnail: item.backdropPath || item.posterPath,
              url: '',
            })
          }
          className="w-full py-4 px-4 rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 flex items-center justify-between gap-4 text-left cursor-pointer transition-colors"
        >
          <div className="flex items-center gap-3">
            <div
              style={{ backgroundColor: accent }}
              className="w-10 h-10 rounded-full flex items-center justify-center text-white shrink-0"
            >
              <Play size={16} className="fill-white ml-0.5" />
            </div>
            <div>
              <p className="text-white text-sm font-bold">
                Season {selectedSeason || 1} · Episode 1
              </p>
              <p className="text-white/60 text-xs mt-0.5">
                Tap to resolve and stream Episode 1 directly
              </p>
            </div>
          </div>
          <span className="text-xs font-extrabold text-white/80 shrink-0">Watch S{selectedSeason || 1} E1</span>
        </button>
      );
    }
    return (
      <div className="divide-y divide-white/10">
        {seasonEpisodes.map((ep) => {
          const thumb = imageUrl(ep.thumbnail, 780) || backdrop;
          const isResumeEp =
            hasResume &&
            resumeEntry?.season === ep.season &&
            resumeEntry?.episode === ep.episode;
          const resumePct =
            isResumeEp && resumeEntry?.durationMs && resumeEntry.durationMs > 0
              ? Math.min(98, Math.max(4, Math.round((resumeEntry.positionMs / resumeEntry.durationMs) * 100)))
              : 0;
          return (
            <button
              key={`${ep.season}-${ep.episode}`}
              type="button"
              onClick={() => playEpisode(ep)}
              className={`w-full py-3.5 px-2 sm:px-3 hover:bg-white/[0.06] rounded-lg flex flex-col sm:flex-row sm:items-center gap-3.5 text-left group cursor-pointer transition-colors ${
                isResumeEp ? 'bg-white/[0.06] ring-1 ring-white/20' : ''
              }`}
            >
              <div className="flex items-center gap-3 shrink-0">
                <span className="w-6 text-center text-base font-extrabold text-white/60 tabular-nums">
                  {ep.episode}
                </span>
                <div className="relative w-36 sm:w-44 aspect-video rounded-md overflow-hidden bg-[#181A22] border border-white/10 shrink-0">
                  {thumb ? (
                    <img
                      src={thumb}
                      alt={ep.title}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-white/30">
                      <Film size={22} />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-black/25 group-hover:bg-black/10 flex items-center justify-center">
                    <div className="w-9 h-9 rounded-full bg-black/70 border border-white/60 flex items-center justify-center text-white">
                      <Play size={15} className="fill-white ml-0.5" />
                    </div>
                  </div>
                  {resumePct > 0 && (
                    <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                      <div
                        style={{ width: `${resumePct}%`, backgroundColor: accent }}
                        className="h-full"
                      />
                    </div>
                  )}
                </div>
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-white text-sm font-bold truncate">
                    {ep.title}
                  </p>
                  {ep.durationMin && (
                    <span className="text-xs text-white/55 font-mono shrink-0 tabular-nums">
                      {ep.durationMin}m
                    </span>
                  )}
                </div>
                {isResumeEp && (
                  <p
                    style={{ color: accent === '#FFFFFF' ? '#46D369' : accent }}
                    className="mt-0.5 text-[11px] font-extrabold tracking-wide uppercase"
                  >
                    {resumeTimeLabel ? `Resume at ${resumeTimeLabel}` : 'Continue Episode'}
                  </p>
                )}
                {primeBadge && (
                  <p className="mt-0.5 text-[11px] font-bold text-[#00A8E1] flex items-center gap-1">
                    <Check size={11} strokeWidth={3} />
                    Included with Prime
                  </p>
                )}
                <p className="mt-1 text-xs text-white/60 line-clamp-2 leading-relaxed">
                  {ep.overview || `Season ${ep.season}, Episode ${ep.episode}`}
                </p>
              </div>
              <span
                style={{ color: accent }}
                className={`hidden md:inline text-xs font-extrabold shrink-0 transition-opacity ${
                  isResumeEp ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
                }`}
              >
                {isResumeEp ? 'Resume' : 'Watch'}
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderEpisodeGridCards = (aspectCls = 'aspect-video') => {
    if (seriesLoading) return <EpisodesGridShimmer platform={platform} />;
    if (seriesError) {
      return (
        <div className="py-6 flex items-center justify-between bg-white/5 rounded-xl px-4">
          <p className="text-[#9298A7] text-sm">{seriesError}</p>
          <button
            type="button"
            onClick={fetchSeriesEpisodes}
            className="p-2 rounded-lg hover:bg-white/10 text-white cursor-pointer"
          >
            <RefreshCw size={18} />
          </button>
        </div>
      );
    }
    if (seasonEpisodes.length === 0) {
      return (
        <button
          type="button"
          onClick={() =>
            playEpisode({
              season: selectedSeason || 1,
              episode: 1,
              title: `Episode 1`,
              overview: item.overview || `Watch Season ${selectedSeason || 1}, Episode 1`,
              thumbnail: item.backdropPath || item.posterPath,
              url: '',
            })
          }
          className="w-full sm:w-80 py-4 px-4 rounded-xl bg-white/[0.05] hover:bg-white/[0.09] border border-white/10 flex items-center gap-3.5 text-left cursor-pointer transition-colors"
        >
          <div className="w-10 h-10 rounded-full bg-white text-black flex items-center justify-center shrink-0">
            <Play size={16} className="fill-black ml-0.5" />
          </div>
          <div>
            <p className="text-white text-sm font-bold">
              Play Season {selectedSeason || 1} · Episode 1
            </p>
            <p className="text-white/60 text-xs mt-0.5">
              Tap to stream episode directly
            </p>
          </div>
        </button>
      );
    }
    return (
      <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
        {seasonEpisodes.map((ep) => {
          const thumb = imageUrl(ep.thumbnail, 780) || backdrop;
          const isResumeEp =
            hasResume &&
            resumeEntry?.season === ep.season &&
            resumeEntry?.episode === ep.episode;
          const resumePct =
            isResumeEp && resumeEntry?.durationMs && resumeEntry.durationMs > 0
              ? Math.min(98, Math.max(4, Math.round((resumeEntry.positionMs / resumeEntry.durationMs) * 100)))
              : 0;
          return (
            <button
              key={`${ep.season}-${ep.episode}`}
              type="button"
              data-tv-card="true"
              onClick={() => playEpisode(ep)}
              className="text-left group cursor-pointer focus:outline-none"
            >
              <div
                style={{
                  borderRadius: `${tokens.cardRadius}px`,
                  borderColor: isResumeEp ? platform.color : undefined,
                }}
                className={`tv-card-frame relative ${aspectCls} overflow-hidden bg-[#151822] border border-white/10 group-focus-visible:border-white group-focus-visible:ring-2 group-focus-visible:ring-white group-focus-visible:scale-[1.03] transition-transform duration-150`}
              >
                {thumb ? (
                  <img
                    src={thumb}
                    alt={ep.title}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-200"
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-white/30">
                    <Film size={24} />
                  </div>
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent flex items-center justify-center">
                  <div className="w-10 h-10 rounded-full bg-black/65 border border-white/35 flex items-center justify-center text-white group-hover:scale-110 transition-transform">
                    <Play size={17} className="fill-white ml-0.5" />
                  </div>
                </div>
                {isResumeEp && (
                  <span
                    style={{ backgroundColor: platform.color === '#FFFFFF' ? '#E50914' : platform.color }}
                    className="absolute top-2 left-2 px-1.5 py-0.5 rounded text-white text-[10px] font-extrabold uppercase tracking-wider"
                  >
                    {resumeTimeLabel ? `Resume · ${resumeTimeLabel}` : 'Resume'}
                  </span>
                )}
                {ep.durationMin && (
                  <span className="absolute bottom-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-white text-[10px] font-mono tabular-nums">
                    {ep.durationMin}m
                  </span>
                )}
                {resumePct > 0 && (
                  <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                    <div
                      style={{
                        width: `${resumePct}%`,
                        backgroundColor: platform.color === '#FFFFFF' ? '#E50914' : platform.color,
                      }}
                      className="h-full"
                    />
                  </div>
                )}
              </div>
              <p
                style={{ color: platform.color === '#FFFFFF' ? '#A1A1AA' : platform.color }}
                className="mt-2 text-[10px] font-extrabold tracking-widest uppercase tabular-nums"
              >
                EPISODE {ep.episode}
              </p>
              <p className="mt-0.5 text-white text-sm font-bold truncate">
                {ep.title}
              </p>
              {ep.overview && (
                <p className="text-white/55 text-xs line-clamp-2 mt-0.5">
                  {ep.overview}
                </p>
              )}
            </button>
          );
        })}
      </div>
    );
  };

  const renderCastStrip = (label = 'Cast & Crew') =>
    cast.length > 0 ? (
      <div className="mt-7">
        <h3 className="text-white font-bold text-base mb-3">{label}</h3>
        <div className="flex gap-3.5 overflow-x-auto no-scrollbar pb-1">
          {cast.map((person, idx) => {
            const img = imageUrl(String(person.profile_path ?? ''), 185);
            return (
              <div
                key={idx}
                className="w-24 shrink-0 text-center space-y-1.5"
              >
                <div className="w-16 h-16 mx-auto rounded-full overflow-hidden bg-white/10 flex items-center justify-center border border-white/15">
                  {img ? (
                    <img
                      src={img}
                      alt={String(person.name ?? '')}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <User size={22} className="text-white/40" />
                  )}
                </div>
                <p className="text-white text-xs font-semibold truncate">
                  {String(person.name ?? '')}
                </p>
                {typeof person.character === 'string' && person.character && (
                  <p className="text-white/50 text-[10px] truncate">
                    {person.character}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </div>
    ) : null;

  const renderRelatedGrid = (emptyMsg?: string) => (
    <div>
      {relatedLoading ? (
        <RelatedGridShimmer platform={platform} />
      ) : relatedItems.length === 0 ? (
        <div className="flex items-center justify-between gap-3 py-4 px-4 rounded-xl bg-white/[0.04] border border-white/10">
          <p className="text-white/65 text-sm">
            {emptyMsg ?? `Explore more titles from ${platform.name}.`}
          </p>
          <button
            type="button"
            onClick={() => setRelatedReloadTick((t) => t + 1)}
            className="px-3 py-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer shrink-0"
          >
            <RefreshCw size={13} />
            Retry
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3.5">
          {relatedItems.map((rel, idx) => (
            <MovieCard
              key={`${rel.id}-${idx}`}
              item={rel}
              platformId={platform.id}
              fullWidth
              variant={pid === 'prime' || pid === 'discovery' ? 'landscape' : 'poster'}
              onTap={onSelectRelated}
            />
          ))}
        </div>
      )}
    </div>
  );

  /* ======================================================================== */
  /* 1. NETFLIX DETAIL PAGE — Trailer Stage + 2-Col Starring + List Episodes  */
  /* ======================================================================== */
  const renderNetflixDetail = () => (
    <div className="pb-16 bg-[#141414]">
      <div className="-mt-14 relative h-[290px] sm:h-[430px] lg:h-[500px] w-full overflow-hidden bg-black">
        {backdrop ? (
          <img
            src={backdrop}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center"
          />
        ) : poster ? (
          <img
            src={poster}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center opacity-55"
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-[#141414] via-[#141414]/45 to-black/30" />

        <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-6">
          <div className="flex items-center gap-2 mb-2">
            <span className="w-4 h-5 bg-[#E50914] rounded-[1px] font-display font-black text-xs text-white flex items-center justify-center">
              N
            </span>
            <span className="text-[11px] font-black tracking-[0.28em] text-white/90 uppercase">
              {series ? 'SERIES' : 'FILM'}
            </span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-black text-white tracking-tight max-w-3xl leading-tight">
            {item.title}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-2.5 text-xs sm:text-sm font-bold text-white/85">
            <span className="text-[#46D369] tabular-nums">{matchPercent}% Match</span>
            <span className="text-white/40">·</span>
            {item.year && <span className="tabular-nums">{item.year}</span>}
            <span className="px-1.5 py-0.5 border border-white/35 text-[10px] leading-none text-white/80">
              U/A 16+
            </span>
            <span className="tabular-nums">{runtimeLabel}</span>
            <span className="px-1.5 py-0.5 border border-white/35 text-[10px] leading-none text-white/80">
              HD
            </span>
            <span className="px-1.5 py-0.5 border border-white/35 text-[10px] leading-none text-white/80">
              5.1
            </span>
          </div>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-4">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-4">
            <div className="flex flex-col sm:flex-row gap-2.5">
              <button
                type="button"
                data-tv-autofocus="true"
                onClick={startPrimaryPlayback}
                className="flex-1 py-3 px-6 rounded-[4px] bg-white hover:bg-white/90 text-black font-black text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                <Play size={18} className="fill-black" />
                {hasResume ? resumeButtonLabel : 'Play'}
              </button>
              <button
                type="button"
                onClick={() => onToggleSaved(item)}
                className="flex-1 py-3 px-6 rounded-[4px] bg-[#2B2B2B] hover:bg-[#3A3A3A] text-white font-bold text-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                {isSaved ? <Check size={17} /> : <Plus size={17} />}
                {isSaved ? 'In My List' : 'My List'}
              </button>
            </div>

            <p className="text-white/90 text-sm sm:text-base leading-relaxed">
              {item.overview || 'Stream this title directly from your Netflix catalogue.'}
            </p>

            {/* Quick Netflix Action Icons Row */}
            <div className="flex items-center gap-8 pt-1">
              <button
                type="button"
                onClick={() => onToggleSaved(item)}
                className="flex flex-col items-center gap-1 text-white/80 hover:text-white cursor-pointer"
              >
                {isSaved ? <Check size={20} className="text-[#E50914]" /> : <Plus size={20} />}
                <span className="text-[11px] font-semibold">My List</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setLiked((l) => !l);
                  flashNotice(liked ? 'Removed rating' : 'Rated title');
                }}
                className="flex flex-col items-center gap-1 text-white/80 hover:text-white cursor-pointer"
              >
                <ThumbsUp size={19} className={liked ? 'text-[#E50914] fill-[#E50914]' : ''} />
                <span className="text-[11px] font-semibold">{liked ? 'Liked' : 'Rate'}</span>
              </button>
              <button
                type="button"
                onClick={handleShare}
                className="flex flex-col items-center gap-1 text-white/80 hover:text-white cursor-pointer"
              >
                <Share2 size={19} />
                <span className="text-[11px] font-semibold">Share</span>
              </button>
            </div>
          </div>

          <div className="lg:col-span-4 space-y-2.5 text-xs sm:text-sm">
            {cast.length > 0 && (
              <p className="text-white/60">
                <span className="text-white/40">Starring: </span>
                <span className="text-white/90">
                  {cast
                    .slice(0, 4)
                    .map((c) => String(c.name ?? ''))
                    .filter(Boolean)
                    .join(', ')}
                </span>
              </p>
            )}
            {genres.length > 0 && (
              <p className="text-white/60">
                <span className="text-white/40">Genres: </span>
                <span className="text-white/90">{genres.join(', ')}</span>
              </p>
            )}
            {director.length > 0 && (
              <p className="text-white/60">
                <span className="text-white/40">Director: </span>
                <span className="text-white/90">
                  {director.map((d) => String(d.name ?? '')).join(', ')}
                </span>
              </p>
            )}
          </div>
        </div>

        {/* Netflix Top Border Tabs */}
        <div data-tv-rail="true" className="mt-8 flex items-center gap-7 border-t border-white/15 pt-4">
          {series && (
            <button
              type="button"
              onClick={() => setSelectedTab('episodes')}
              className={`pt-1 text-sm font-black uppercase tracking-wider border-t-2 -mt-[17px] cursor-pointer ${
                selectedTab === 'episodes'
                  ? 'border-[#E50914] text-white'
                  : 'border-transparent text-white/55 hover:text-white'
              }`}
            >
              Episodes
            </button>
          )}
          <button
            type="button"
            onClick={() => setSelectedTab('related')}
            className={`pt-1 text-sm font-black uppercase tracking-wider border-t-2 -mt-[17px] cursor-pointer ${
              selectedTab === 'related'
                ? 'border-[#E50914] text-white'
                : 'border-transparent text-white/55 hover:text-white'
            }`}
          >
            More Like This
          </button>
          <button
            type="button"
            onClick={() => setSelectedTab('details')}
            className={`pt-1 text-sm font-black uppercase tracking-wider border-t-2 -mt-[17px] cursor-pointer ${
              selectedTab === 'details'
                ? 'border-[#E50914] text-white'
                : 'border-transparent text-white/55 hover:text-white'
            }`}
          >
            Trailers & More
          </button>
        </div>

        <div className="mt-5">
          {selectedTab === 'episodes' && series && (
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-white font-black text-base">Episodes</h3>
                {renderSeasonSelect('rounded-[4px]')}
              </div>
              {renderEpisodeListRows('#E50914')}
            </div>
          )}
          {selectedTab === 'related' && renderRelatedGrid()}
          {selectedTab === 'details' && (
            <div className="space-y-4">
              {renderCastStrip('Cast')}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  /* ======================================================================== */
  /* 2. PRIME VIDEO DETAIL PAGE — Included Check · Watchlist · X-Ray Cast     */
  /* ======================================================================== */
  const renderPrimeDetail = () => (
    <div className="pb-16 bg-[#0F171E]">
      <div className="-mt-14 relative h-[290px] sm:h-[420px] lg:h-[480px] w-full overflow-hidden bg-[#0A1016]">
        {backdrop ? (
          <img
            src={backdrop}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center"
          />
        ) : poster ? (
          <img
            src={poster}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center opacity-50"
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-r from-[#0F171E] via-[#0F171E]/65 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#0F171E] via-transparent to-black/25" />

        <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-6">
          <div className="inline-flex items-center gap-1.5 text-xs font-extrabold text-[#00A8E1] mb-2">
            <span className="w-4 h-4 rounded-full bg-[#00A8E1] text-[#04121C] flex items-center justify-center">
              <Check size={10} strokeWidth={3.5} />
            </span>
            Included with Prime
          </div>
          <h1 className="text-2xl sm:text-4xl lg:text-5xl font-black text-white leading-tight max-w-3xl">
            {item.title}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-2.5 text-xs sm:text-sm font-semibold text-[#8197A4]">
            {item.voteAverage !== null && item.voteAverage > 0 && (
              <span className="text-white tabular-nums">
                IMDb {item.voteAverage.toFixed(1)}
              </span>
            )}
            <span>·</span>
            <span className="tabular-nums">{runtimeLabel}</span>
            {item.year && (
              <>
                <span>·</span>
                <span className="tabular-nums">{item.year}</span>
              </>
            )}
            <span>·</span>
            <span className="text-white/85">X-Ray</span>
            <span>·</span>
            <span className="text-white/85">HDR · UHD</span>
          </div>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            data-tv-autofocus="true"
            onClick={startPrimaryPlayback}
            className="px-7 py-3 rounded-lg bg-[#00A8E1] hover:bg-[#1EC0F7] text-[#04121C] font-black text-sm flex items-center gap-2 cursor-pointer"
          >
            <Play size={18} className="fill-[#04121C]" />
            {hasResume ? resumeButtonLabel : 'Watch now'}
          </button>

          <button
            type="button"
            onClick={() => onToggleSaved(item)}
            className="px-5 py-3 rounded-lg bg-[#1A242F] hover:bg-[#233140] border border-white/15 text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
          >
            {isSaved ? <Check size={17} className="text-[#00A8E1]" /> : <Plus size={17} />}
            {isSaved ? 'Watchlisted' : 'Watchlist'}
          </button>

          <button
            type="button"
            onClick={() => {
              setLiked((l) => !l);
              flashNotice(liked ? 'Removed' : 'Added to Favorites');
            }}
            className="w-11 h-11 rounded-full bg-[#1A242F] hover:bg-[#233140] border border-white/15 flex items-center justify-center text-white cursor-pointer"
            title="Like"
          >
            <ThumbsUp size={17} className={liked ? 'text-[#00A8E1] fill-[#00A8E1]' : ''} />
          </button>

          <button
            type="button"
            onClick={handleShare}
            className="w-11 h-11 rounded-full bg-[#1A242F] hover:bg-[#233140] border border-white/15 flex items-center justify-center text-white cursor-pointer"
            title="Share"
          >
            <Share2 size={17} />
          </button>
        </div>

        <p className="mt-5 text-[#D6E0E8] text-sm sm:text-base leading-relaxed max-w-4xl">
          {item.overview || 'Stream now with Prime Video.'}
        </p>

        {/* X-Ray Cast Strip directly visible (authentic Prime UX) */}
        {cast.length > 0 && (
          <div className="mt-6 p-4 rounded-xl bg-[#16202A] border border-white/10">
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs font-black tracking-wider uppercase text-[#00A8E1]">
                X-Ray · Top Cast & Crew
              </span>
              {genres.length > 0 && (
                <span className="text-xs text-[#8197A4]">{genres.join(' · ')}</span>
              )}
            </div>
            <div className="flex gap-3 overflow-x-auto no-scrollbar">
              {cast.slice(0, 8).map((person, idx) => {
                const img = imageUrl(String(person.profile_path ?? ''), 185);
                return (
                  <div key={idx} className="w-24 shrink-0 text-center space-y-1">
                    <div className="w-14 h-14 mx-auto rounded-full overflow-hidden bg-[#0F171E] border border-[#00A8E1]/30 flex items-center justify-center">
                      {img ? (
                        <img
                          src={img}
                          alt={String(person.name ?? '')}
                          referrerPolicy="no-referrer"
                          className="w-full h-full object-cover"
                        />
                      ) : (
                        <User size={20} className="text-white/40" />
                      )}
                    </div>
                    <p className="text-white text-xs font-bold truncate">
                      {String(person.name ?? '')}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div data-tv-rail="true" className="mt-7 flex items-center gap-6 border-b border-white/10">
          {series && (
            <button
              type="button"
              onClick={() => setSelectedTab('episodes')}
              className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer ${
                selectedTab === 'episodes'
                  ? 'border-[#00A8E1] text-white'
                  : 'border-transparent text-[#8197A4] hover:text-white'
              }`}
            >
              Episodes
            </button>
          )}
          <button
            type="button"
            onClick={() => setSelectedTab('related')}
            className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer ${
              selectedTab === 'related'
                ? 'border-[#00A8E1] text-white'
                : 'border-transparent text-[#8197A4] hover:text-white'
            }`}
          >
            Customers also watched
          </button>
          <button
            type="button"
            onClick={() => setSelectedTab('details')}
            className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer ${
              selectedTab === 'details'
                ? 'border-[#00A8E1] text-white'
                : 'border-transparent text-[#8197A4] hover:text-white'
            }`}
          >
            Details
          </button>
        </div>

        <div className="mt-5">
          {selectedTab === 'episodes' && series && (
            <div>
              <div className="flex items-center justify-between mb-3">
                <h3 className="text-white font-bold text-base">Episodes</h3>
                {renderSeasonSelect()}
              </div>
              {renderEpisodeListRows('#00A8E1', true)}
            </div>
          )}
          {selectedTab === 'related' && renderRelatedGrid()}
          {selectedTab === 'details' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
              <div className="p-4 rounded-xl bg-[#16202A] border border-white/10">
                <p className="text-[#8197A4] text-xs font-bold uppercase">Release Year</p>
                <p className="text-white font-bold mt-1 tabular-nums">{release || '—'}</p>
              </div>
              <div className="p-4 rounded-xl bg-[#16202A] border border-white/10">
                <p className="text-[#8197A4] text-xs font-bold uppercase">Director</p>
                <p className="text-white font-bold mt-1">
                  {director.map((d) => String(d.name ?? '')).join(', ') || 'Prime Studios'}
                </p>
              </div>
              <div className="p-4 rounded-xl bg-[#16202A] border border-white/10">
                <p className="text-[#8197A4] text-xs font-bold uppercase">Audio Languages</p>
                <p className="text-white font-bold mt-1">English, Hindi</p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );

  /* ======================================================================== */
  /* 3. APPLE TV+ DETAIL PAGE — Pure Black Editorial + 2-Col Info + 16:9 Grid */
  /* ======================================================================== */
  const renderAppleDetail = () => (
    <div className="pb-16 bg-black">
      <div className="-mt-14 relative h-[350px] sm:h-[470px] lg:h-[540px] w-full overflow-hidden bg-black">
        {backdrop ? (
          <img
            src={backdrop}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center"
          />
        ) : poster ? (
          <img
            src={poster}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center opacity-60"
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-black via-black/40 to-black/20" />

        <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-7">
          <div className="flex items-center gap-2 mb-2">
            <OttBrandMark platform={platform} size={20} compact />
            <span className="text-xs font-bold tracking-[0.2em] uppercase text-white/80">
              Apple Original
            </span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-black text-white tracking-tight max-w-3xl leading-tight">
            {item.title}
          </h1>
          <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs sm:text-sm font-semibold text-white/75">
            <span>{genres[0] || (series ? 'Drama Series' : 'Original Film')}</span>
            <span>·</span>
            {item.year && <span className="tabular-nums">{item.year}</span>}
            <span>·</span>
            <span className="tabular-nums">{runtimeLabel}</span>
            <span>·</span>
            <span className="text-white font-bold">4K · Dolby Vision · Dolby Atmos</span>
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              data-tv-autofocus="true"
              onClick={startPrimaryPlayback}
              className="px-7 py-3 rounded-xl bg-white hover:bg-white/90 text-black font-black text-sm flex items-center gap-2 cursor-pointer"
            >
              <Play size={17} className="fill-black" />
              {hasResume ? resumeButtonLabel : 'Play'}
            </button>
            <button
              type="button"
              onClick={() => onToggleSaved(item)}
              className="px-5 py-3 rounded-xl bg-white/15 hover:bg-white/25 text-white font-bold text-sm flex items-center gap-2 backdrop-blur-md cursor-pointer"
            >
              {isSaved ? <Check size={17} /> : <Plus size={17} />}
              {isSaved ? 'In Up Next' : 'Add to Up Next'}
            </button>
          </div>
        </div>
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-6">
        {/* Authentic Apple TV+ 2-Column Editorial Overview + Credits */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 pb-8 border-b border-white/10">
          <div className="lg:col-span-7">
            <p className="text-white/85 text-sm sm:text-base leading-relaxed">
              {item.overview || 'An Apple Original presentation.'}
            </p>
          </div>
          <div className="lg:col-span-5 grid grid-cols-2 gap-4 text-xs">
            <div>
              <p className="text-white/45 font-bold uppercase tracking-wider">Starring</p>
              <p className="text-white/90 mt-1 leading-relaxed">
                {cast.slice(0, 4).map((c) => String(c.name ?? '')).join(', ') || 'Featured Cast'}
              </p>
            </div>
            <div>
              <p className="text-white/45 font-bold uppercase tracking-wider">
                {series ? 'Format' : 'Director'}
              </p>
              <p className="text-white/90 mt-1">
                {director.map((d) => String(d.name ?? '')).join(', ') ||
                  (series ? 'Apple TV+ Original Series' : 'Apple Original Film')}
              </p>
            </div>
          </div>
        </div>

        {/* Episodes directly rendered in Apple wide 16:9 style */}
        {series && (
          <div className="mt-8">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-white font-extrabold text-xl">Episodes</h3>
              {renderSeasonSelect('rounded-xl')}
            </div>
            {renderEpisodeGridCards()}
          </div>
        )}

        {renderCastStrip('Cast & Crew')}

        <div className="mt-9">
          <h3 className="text-white font-extrabold text-xl mb-4">Related</h3>
          {renderRelatedGrid()}
        </div>
      </div>
    </div>
  );

  /* ======================================================================== */
  /* 4. ZEE5 DETAIL PAGE — Asymmetric Story Card + Audio Languages + Tabs     */
  /* ======================================================================== */
  const renderZee5Detail = () => (
    <div className="pb-16 bg-[#0F0617]">
      <div className="-mt-14 relative h-[280px] sm:h-[400px] lg:h-[450px] w-full overflow-hidden bg-[#1A1228]">
        {backdrop ? (
          <img
            src={backdrop}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center"
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-[#0F0617] via-[#0F0617]/50 to-black/30" />
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 -mt-24 relative z-10">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-8">
            <div className="flex items-center gap-2 mb-2">
              <OttBrandMark platform={platform} size={24} compact />
              <span className="text-[11px] font-extrabold tracking-[0.2em] uppercase text-[#C084FC]">
                ZEE5 ORIGINAL
              </span>
            </div>
            <h1 className="text-2xl sm:text-4xl font-black text-white leading-tight">
              {item.title}
            </h1>
            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs font-bold text-[#B8A9D4]">
              {item.year && <span className="tabular-nums">{item.year}</span>}
              <span>·</span>
              <span>{series ? 'Web Series' : 'Movie'}</span>
              <span>·</span>
              <span className="tabular-nums">{runtimeLabel}</span>
              {item.voteAverage !== null && item.voteAverage > 0 && (
                <>
                  <span>·</span>
                  <span className="text-[#FBBF24] tabular-nums">★ {item.voteAverage.toFixed(1)}</span>
                </>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-tv-autofocus="true"
                onClick={startPrimaryPlayback}
                className="px-7 py-3 rounded-full bg-gradient-to-r from-[#A26BFF] to-[#7C3AED] hover:brightness-110 text-white font-extrabold text-sm flex items-center gap-2 shadow-lg cursor-pointer"
              >
                <Play size={17} className="fill-white" />
                {hasResume ? resumeButtonLabel : 'Watch Now'}
              </button>
              <button
                type="button"
                onClick={() => onToggleSaved(item)}
                className="px-5 py-3 rounded-full bg-[#1A1228] hover:bg-[#261A3B] border border-[#A26BFF]/40 text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
              >
                {isSaved ? <Check size={16} className="text-[#C084FC]" /> : <Bookmark size={16} />}
                {isSaved ? 'Watchlisted' : 'Watchlist'}
              </button>
              <button
                type="button"
                onClick={handleShare}
                className="p-3 rounded-full bg-white/10 hover:bg-white/20 text-white cursor-pointer"
                title="Share"
              >
                <Share2 size={16} />
              </button>
            </div>

            <div className="mt-6">
              <p className="text-[11px] font-extrabold tracking-[0.18em] text-[#C084FC] uppercase mb-1.5">
                The Story
              </p>
              <p className="text-[#DDD6FE] text-sm sm:text-base leading-relaxed">
                {item.overview || 'Watch exclusive ZEE5 series and films across India.'}
              </p>
            </div>
          </div>

          <div className="lg:col-span-4 rounded-2xl bg-[#1A1228] border border-[#A26BFF]/30 p-5 space-y-3 text-xs">
            <div>
              <p className="text-[#B8A9D4] font-bold uppercase tracking-wider">Available Languages</p>
              <p className="text-white font-bold mt-1">Hindi · Tamil · Telugu · Marathi</p>
            </div>
            <div>
              <p className="text-[#B8A9D4] font-bold uppercase tracking-wider">Genres</p>
              <p className="text-white font-bold mt-1">{genres.join(' · ') || 'Drama'}</p>
            </div>
            <div>
              <p className="text-[#B8A9D4] font-bold uppercase tracking-wider">Release</p>
              <p className="text-white font-bold mt-1 tabular-nums">{release || '—'}</p>
            </div>
          </div>
        </div>

        {renderCastStrip('Star Cast')}

        <div data-tv-rail="true" className="mt-7 flex items-center gap-6 border-b border-white/10">
          {series && (
            <button
              type="button"
              onClick={() => setSelectedTab('episodes')}
              className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer ${
                selectedTab === 'episodes'
                  ? 'border-[#A26BFF] text-white'
                  : 'border-transparent text-[#B8A9D4] hover:text-white'
              }`}
            >
              All Episodes
            </button>
          )}
          <button
            type="button"
            onClick={() => setSelectedTab('related')}
            className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer ${
              selectedTab === 'related'
                ? 'border-[#A26BFF] text-white'
                : 'border-transparent text-[#B8A9D4] hover:text-white'
            }`}
          >
            Recommended For You
          </button>
        </div>

        <div className="mt-5">
          {selectedTab === 'episodes' && series && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-white font-bold text-lg">Episodes</h3>
                {renderSeasonSelect('rounded-full')}
              </div>
              {renderEpisodeGridCards()}
            </div>
          )}
          {selectedTab === 'related' && renderRelatedGrid()}
        </div>
      </div>
    </div>
  );

  /* ======================================================================== */
  /* 5. HOTSTAR / SONYLIV / DISCOVERY+ / AHA / NEXAMOVIX TAILORED HEROES      */
  /* ======================================================================== */
  const renderTailoredPlatformDetail = () => (
    <div style={{ backgroundColor: tokens.detailSurface }} className="pb-16">
      <div className="-mt-14 relative h-[300px] sm:h-[410px] lg:h-[470px] w-full overflow-hidden bg-[#10121C]">
        {backdrop ? (
          <img
            src={backdrop}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center"
          />
        ) : poster ? (
          <img
            src={poster}
            alt={item.title}
            referrerPolicy="no-referrer"
            className="w-full h-full object-cover object-center opacity-50 blur-sm"
          />
        ) : null}
        <div
          style={{
            background: `linear-gradient(180deg, rgba(0,0,0,0.22) 0%, ${tokens.detailSurface} 100%)`,
          }}
          className="absolute inset-0"
        />
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 -mt-20 relative z-10">
        <div className="flex flex-col sm:flex-row gap-6 items-start">
          {poster && pid !== 'discovery' && (
            <img
              src={poster}
              alt={item.title}
              referrerPolicy="no-referrer"
              style={{ borderRadius: `${tokens.cardRadius}px` }}
              className="hidden sm:block w-36 md:w-44 aspect-[2/3] object-cover shadow-2xl border border-white/15 shrink-0"
            />
          )}

          <div className="flex-1 min-w-0">
            <div className="mb-2 flex items-center gap-2.5">
              <OttBrandMark platform={platform} size={24} compact />
              <span
                style={{ color: platform.color }}
                className="text-[11px] font-extrabold tracking-[0.2em] uppercase"
              >
                {pid === 'hotstar'
                  ? 'Hotstar Specials'
                  : pid === 'sonyliv'
                    ? 'LIV Original'
                    : pid === 'discovery'
                      ? 'Discovery+ Exclusive'
                      : pid === 'aha'
                        ? 'aha Original · Telugu & Tamil'
                        : platform.name}
              </span>
            </div>

            <h1 className="text-2xl sm:text-4xl font-black text-white leading-tight">
              {item.title}
            </h1>

            <div className="mt-2.5 flex flex-wrap items-center gap-2 text-xs sm:text-sm font-bold text-white/80">
              {item.year && <span className="tabular-nums">{item.year}</span>}
              <span>·</span>
              <span>{runtimeLabel}</span>
              {genres.slice(0, 2).map((g) => (
                <React.Fragment key={g}>
                  <span>·</span>
                  <span>{g}</span>
                </React.Fragment>
              ))}
              {item.voteAverage !== null && item.voteAverage > 0 && (
                <>
                  <span>·</span>
                  <span className="text-[#FBBF24] inline-flex items-center gap-1 tabular-nums">
                    <Star size={12} className="fill-[#FBBF24]" />
                    {item.voteAverage.toFixed(1)}
                  </span>
                </>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-center gap-3">
              <button
                type="button"
                data-tv-autofocus="true"
                onClick={startPrimaryPlayback}
                style={{
                  background:
                    pid === 'sonyliv'
                      ? 'linear-gradient(90deg, #FF7A00, #E11D48)'
                      : pid === 'aha'
                        ? 'linear-gradient(90deg, #FF5A1F, #EA3800)'
                        : pid === 'desiflix'
                          ? 'linear-gradient(90deg, #8B5CF6, #6D28D9)'
                          : platform.color,
                  borderRadius: `${tokens.buttonRadius}px`,
                }}
                className="px-7 py-3 text-white font-extrabold text-sm flex items-center gap-2 shadow-lg hover:brightness-110 cursor-pointer whitespace-nowrap"
              >
                <Play size={18} className="fill-white" />
                {hasResume
                  ? resumeButtonLabel
                  : pid === 'discovery'
                    ? 'Start Watching'
                    : 'Watch Now'}
              </button>

              <button
                type="button"
                onClick={() => onToggleSaved(item)}
                style={{
                  borderColor: isSaved ? platform.color : 'rgba(255,255,255,0.2)',
                  color: isSaved ? platform.color : '#FFFFFF',
                  borderRadius: `${tokens.buttonRadius}px`,
                }}
                className="px-5 py-3 border font-bold text-sm flex items-center gap-2 bg-white/5 hover:bg-white/10 cursor-pointer whitespace-nowrap"
              >
                {isSaved ? <Check size={17} /> : <Plus size={17} />}
                {isSaved ? 'In Watchlist' : 'Watchlist'}
              </button>

              <button
                type="button"
                onClick={handleShare}
                style={{ borderRadius: `${tokens.buttonRadius}px` }}
                className="p-3 bg-white/5 hover:bg-white/15 border border-white/15 text-white cursor-pointer"
                title="Share"
              >
                <Share2 size={17} />
              </button>
            </div>
          </div>
        </div>

        <p className="mt-6 text-[#D1D4DD] text-sm sm:text-base leading-relaxed max-w-4xl">
          {item.overview || 'Stream now on ' + platform.name}
        </p>

        {/* Quick SonyLIV Episode Jumper Strip */}
        {pid === 'sonyliv' && series && seasonEpisodes.length > 0 && (
          <div className="mt-5 flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            <span className="text-[11px] font-black tracking-wider text-[#FF7A00] uppercase shrink-0 mr-1">
              Quick Play:
            </span>
            {seasonEpisodes.slice(0, 12).map((ep) => (
              <button
                key={ep.episode}
                type="button"
                onClick={() => playEpisode(ep)}
                className="px-3 py-1.5 rounded-lg bg-[#1C1C26] hover:bg-[#FF7A00] hover:text-white border border-white/10 text-xs font-extrabold text-white/85 shrink-0 cursor-pointer transition-colors tabular-nums"
              >
                S{ep.season} E{ep.episode}
              </button>
            ))}
          </div>
        )}

        {/* Discovery+ Field Notes Spec Grid */}
        {pid === 'discovery' && (
          <div className="mt-6 p-4 rounded-xl bg-[#0D1A28] border border-[#38BDF8]/25 grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#38BDF8] uppercase">
                Network
              </p>
              <p className="mt-1 text-white text-sm font-bold">Discovery+ Original</p>
            </div>
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#38BDF8] uppercase">
                Release
              </p>
              <p className="mt-1 text-white text-sm font-bold tabular-nums">{release || '—'}</p>
            </div>
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#38BDF8] uppercase">
                Duration
              </p>
              <p className="mt-1 text-white text-sm font-bold tabular-nums">{runtimeLabel}</p>
            </div>
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#38BDF8] uppercase">
                Category
              </p>
              <p className="mt-1 text-white text-sm font-bold">{genres[0] || 'Documentary'}</p>
            </div>
          </div>
        )}

        {/* Tabs */}
        <div className="mt-7 flex items-center gap-6 border-b border-white/10">
          {series && (
            <button
              type="button"
              onClick={() => setSelectedTab('episodes')}
              style={{
                borderColor: selectedTab === 'episodes' ? platform.color : 'transparent',
              }}
              className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer transition-colors whitespace-nowrap ${
                selectedTab === 'episodes'
                  ? 'text-white'
                  : 'text-[#9298A7] hover:text-white'
              }`}
            >
              Episodes
            </button>
          )}
          <button
            type="button"
            onClick={() => setSelectedTab('related')}
            style={{
              borderColor: selectedTab === 'related' ? platform.color : 'transparent',
            }}
            className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer transition-colors whitespace-nowrap ${
              selectedTab === 'related'
                ? 'text-white'
                : 'text-[#9298A7] hover:text-white'
            }`}
          >
            {pid === 'hotstar' ? 'More Like This' : 'Related Titles'}
          </button>
          <button
            type="button"
            onClick={() => setSelectedTab('details')}
            style={{
              borderColor: selectedTab === 'details' ? platform.color : 'transparent',
            }}
            className={`pb-3 text-sm font-extrabold border-b-2 cursor-pointer transition-colors whitespace-nowrap ${
              selectedTab === 'details'
                ? 'text-white'
                : 'text-[#9298A7] hover:text-white'
            }`}
          >
            Cast & Details
          </button>
        </div>

        <div className="mt-6">
          {selectedTab === 'episodes' && series && (
            <div>
              <div className="flex items-center justify-between mb-4">
                <h3 className="text-white font-bold text-lg">
                  {pid === 'hotstar' ? 'Seasons & Episodes' : 'Episodes'}
                </h3>
                {renderSeasonSelect()}
              </div>
              {renderEpisodeGridCards()}
            </div>
          )}

          {selectedTab === 'related' && renderRelatedGrid()}

          {selectedTab === 'details' && (
            <div className="space-y-6">
              {relatedLoading ? (
                <DetailsTabShimmer platform={platform} />
              ) : (
                <>
                  {renderCastStrip('Starring')}
                  {director.length > 0 && (
                    <div>
                      <h4 className="text-white font-bold text-sm mb-2">Director</h4>
                      <div className="flex flex-wrap gap-2">
                        {director.map((d, idx) => (
                          <span
                            key={idx}
                            className="px-3 py-1.5 rounded-lg bg-white/10 text-white text-xs font-semibold"
                          >
                            {String(d.name ?? '')}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="pt-4 border-t border-white/10 text-white/55 text-xs flex items-center gap-2">
                    <Info size={14} />
                    <span>Streaming via your {platform.name} catalogue</span>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  const renderPlatformDetailBody = () => {
    if (forceShimmer) {
      return (
        <div className="-mt-14">
          <MovieDetailFullShimmer platform={platform} />
        </div>
      );
    }
    if (pid === 'netflix') return renderNetflixDetail();
    if (pid === 'prime') return renderPrimeDetail();
    if (pid === 'apple') return renderAppleDetail();
    if (pid === 'zee5') return renderZee5Detail();
    return renderTailoredPlatformDetail();
  };

  return (
    <div
      data-tv-scope="detail"
      style={{ backgroundColor: tokens.detailSurface }}
      className="fixed inset-0 z-40 overflow-y-auto animate-fade-in"
    >
      {/* Top sticky back bar */}
      <div className="sticky top-0 z-20 flex items-center justify-between px-4 sm:px-6 h-14 bg-gradient-to-b from-black/85 to-transparent pointer-events-none">
        <button
          type="button"
          onClick={onClose}
          className="pointer-events-auto p-2 rounded-full bg-black/65 hover:bg-black/95 text-white border border-white/15 cursor-pointer"
          title="Back"
        >
          <ArrowLeft size={20} />
        </button>
        {feedbackToast && (
          <div className="pointer-events-none px-3.5 py-1.5 rounded-full bg-black/85 border border-white/20 text-white text-xs font-bold shadow-xl">
            {feedbackToast}
          </div>
        )}
      </div>

      {renderPlatformDetailBody()}
    </div>
  );
};
