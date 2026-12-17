import React, { useState } from 'react';
import { Check, Play, Star } from 'lucide-react';
import { getOttTokens, OTT_PLATFORMS } from '../constants/platforms';
import { CatalogItem, imageUrl, isSeriesItem } from '../types/catalog';

export type MovieCardVariant = 'poster' | 'tall' | 'landscape' | 'appleRanked';

interface MovieCardProps {
  item: CatalogItem;
  platformId: string;
  rank?: number;
  variant?: MovieCardVariant;
  continueProgress?: {
    positionMs: number;
    durationMs: number;
    subtitle?: string;
  };
  showNewBadge?: boolean;
  fullWidth?: boolean;
  tvAutoFocus?: boolean;
  onTap: (item: CatalogItem) => void;
}

export const MovieCard: React.FC<MovieCardProps> = ({
  item,
  platformId,
  rank,
  variant = 'poster',
  continueProgress,
  showNewBadge = false,
  fullWidth = false,
  tvAutoFocus = false,
  onTap,
}) => {
  const [imgError, setImgError] = useState(false);
  const platform =
    OTT_PLATFORMS.find((p) => p.id === platformId) ?? OTT_PLATFORMS[0];
  const tokens = getOttTokens(platform);

  const isLandscape = variant === 'landscape' || variant === 'appleRanked';
  const isTall = variant === 'tall';

  const imgSrc = isLandscape
    ? imageUrl(item.backdropPath || item.posterPath, 780)
    : imageUrl(item.posterPath || item.backdropPath, 500);

  const progressPct =
    continueProgress && continueProgress.durationMs > 0
      ? Math.min(
          96,
          Math.max(
            6,
            Math.round(
              (continueProgress.positionMs / continueProgress.durationMs) * 100,
            ),
          ),
        )
      : 0;

  const widthClass = fullWidth
    ? 'w-full'
    : isLandscape
      ? 'w-[228px] sm:w-[268px] xl:w-[304px] 2xl:w-[336px]'
      : rank
        ? 'w-[178px] sm:w-[194px] xl:w-[218px] 2xl:w-[238px]'
        : isTall
          ? 'w-[146px] sm:w-[162px] xl:w-[184px] 2xl:w-[202px]'
          : 'w-[138px] sm:w-[152px] xl:w-[174px] 2xl:w-[194px]';

  const aspectClass = isLandscape
    ? 'aspect-video'
    : isTall
      ? 'aspect-[2/3.25]'
      : 'aspect-[2/3]';

  return (
    <button
      type="button"
      data-tv-card="true"
      data-tv-autofocus={tvAutoFocus ? 'true' : undefined}
      onClick={() => onTap(item)}
      className={`group text-left shrink-0 focus:outline-none cursor-pointer ${widthClass}`}
    >
      <div className="relative flex items-end">
        {rank !== undefined && !isLandscape && (
          <span
            aria-hidden="true"
            className="netflix-rank-num font-display font-black text-[88px] sm:text-[102px] xl:text-[116px] leading-[0.76] tracking-tighter select-none -mr-4 z-10 pointer-events-none"
          >
            {rank}
          </span>
        )}

        <div
          style={{
            borderRadius: `${isLandscape && platformId === 'apple' ? 14 : tokens.cardRadius}px`,
            backgroundColor: platform.surface,
          }}
          className={`tv-card-frame relative flex-1 ${aspectClass} overflow-hidden border border-white/10 group-hover:border-white/35 group-focus-visible:border-white group-focus-visible:ring-[2.5px] group-focus-visible:ring-white group-focus-visible:shadow-[0_14px_34px_rgba(0,0,0,0.85)] transition-transform duration-200 will-change-transform group-hover:scale-[1.03] group-focus-visible:scale-[1.045]`}
        >
          {imgSrc && !imgError ? (
            <img
              src={imgSrc}
              alt={item.title}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgError(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <div className="w-full h-full p-3 flex flex-col justify-end bg-gradient-to-br from-white/10 to-black">
              <span className="text-xs font-bold text-white line-clamp-2">
                {item.title}
              </span>
            </div>
          )}

          {/* Subtle bottom gradient for legibility */}
          <div className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/85 via-black/30 to-transparent pointer-events-none" />

          {/* Platform-authentic corner marks */}
          {platformId === 'netflix' && !rank && (
            <span className="absolute top-2 left-2 w-4 h-5 rounded-[2px] bg-[#E50914] text-white font-display font-black text-[11px] flex items-center justify-center shadow">
              N
            </span>
          )}

          {platformId === 'prime' && (
            <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-[#00A8E1] text-[#04121C] font-extrabold text-[9px] inline-flex items-center gap-0.5 shadow">
              <Check size={9} strokeWidth={3} />
              prime
            </span>
          )}

          {platformId === 'apple' && isLandscape && (
            <span className="absolute top-2.5 left-2.5 px-1.5 py-0.5 rounded bg-black/55 backdrop-blur-sm text-white/90 text-[9px] font-bold tracking-wider uppercase">
              tv+
            </span>
          )}

          {platformId === 'discovery' && (
            <span className="absolute top-2 left-2 px-1.5 py-0.5 rounded bg-[#0878C9]/90 text-white text-[9px] font-extrabold tracking-tight shadow">
              d+
            </span>
          )}

          {showNewBadge && platformId === 'desiflix' && (
            <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-[#8B5CF6] text-white text-[9px] font-extrabold tracking-wider uppercase shadow">
              NEW
            </span>
          )}

          {/* Landscape card overlaid bottom-left title on Prime / Discovery */}
          {isLandscape && platformId === 'prime' && (
            <div className="absolute inset-x-3 bottom-2.5 flex items-end justify-between gap-2 pointer-events-none">
              <p className="text-white text-xs font-extrabold truncate drop-shadow">
                {item.title}
              </p>
              {item.year && (
                <span className="text-[10px] font-bold text-[#00A8E1] shrink-0">
                  {item.year}
                </span>
              )}
            </div>
          )}

          {/* Hover / TV Focus play affordance */}
          <div className="tv-card-play absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity duration-150 bg-black/25">
            <span
              style={{ backgroundColor: platform.color }}
              className={`w-10 h-10 rounded-full flex items-center justify-center shadow-xl ${
                platformId === 'apple' || platformId === 'prime'
                  ? 'text-[#05070B]'
                  : 'text-white'
              }`}
            >
              <Play size={17} className="fill-current ml-0.5" />
            </span>
          </div>

          {/* Continue Watching progress track */}
          {continueProgress && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
              <div
                style={{
                  width: `${progressPct}%`,
                  backgroundColor: platform.color,
                }}
                className="h-full"
              />
            </div>
          )}
        </div>
      </div>

      {/* Card Footer */}
      {variant === 'appleRanked' && rank !== undefined ? (
        <div className="mt-2.5 flex items-start gap-2.5 px-0.5">
          <span className="font-display font-black text-2xl leading-none text-white/90 tabular-nums shrink-0">
            {rank}
          </span>
          <div className="min-w-0">
            <p className="text-white text-xs sm:text-[13px] font-bold truncate leading-snug">
              {item.title}
            </p>
            <p className="text-[11px] text-[#8E8E93] truncate mt-0.5">
              {isSeriesItem(item) ? 'Apple TV+ Series' : 'Apple Original Film'}
              {item.year ? ` · ${item.year}` : ''}
            </p>
          </div>
        </div>
      ) : (
        <div className={`mt-2 ${rank && !isLandscape ? 'pl-8' : ''}`}>
          <p className="text-white text-xs sm:text-[13px] xl:text-sm font-bold truncate leading-snug group-focus-visible:text-white">
            {item.title}
          </p>
          {continueProgress?.subtitle ? (
            <p
              style={{ color: platform.color }}
              className="text-[11px] font-semibold truncate mt-0.5"
            >
              {continueProgress.subtitle}
            </p>
          ) : (
            <div className="flex items-center gap-1.5 text-[11px] text-white/55 mt-0.5 truncate">
              {item.year && <span className="tabular-nums">{item.year}</span>}
              <span aria-hidden="true">·</span>
              <span>{isSeriesItem(item) ? 'Series' : 'Movie'}</span>
              {item.voteAverage !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="inline-flex items-center gap-0.5 text-[#FBBF24] tabular-nums">
                    <Star size={10} className="fill-[#FBBF24]" />
                    {item.voteAverage.toFixed(1)}
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      )}
    </button>
  );
};
