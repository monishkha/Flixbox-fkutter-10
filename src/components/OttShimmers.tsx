import React from 'react';
import {
  BROWSE_TABS,
  getOttShimmerVars,
  getOttTokens,
  OttPlatform,
  ZEE5_LANGUAGES,
  ZEE5_UNIVERSES,
} from '../constants/platforms';
import type { MovieCardVariant } from './MovieCard';

interface PlatformProps {
  platform: OttPlatform;
}

/* -------------------------------------------------------------------------- */
/* 1. Platform-Specific Browse Tabs / Filter Bar Shimmer                      */
/* -------------------------------------------------------------------------- */
export const PlatformFilterBarShimmer: React.FC<PlatformProps> = ({
  platform,
}) => {
  const vars = getOttShimmerVars(platform.id);

  if (platform.id === 'zee5') {
    return (
      <div style={vars} className="px-4 sm:px-6 pt-3 pb-1 shrink-0 space-y-2">
        <div className="flex items-center gap-2 overflow-hidden">
          {ZEE5_UNIVERSES.map((u, idx) => (
            <div
              key={u}
              style={{
                width: `${56 + u.length * 5}px`,
                backgroundColor: idx === 0 ? 'rgba(162,107,255,0.28)' : undefined,
                borderColor:
                  idx === 0 ? 'rgba(162,107,255,0.5)' : 'rgba(255,255,255,0.08)',
              }}
              className="h-[30px] rounded-full border shrink-0 ott-shimmer"
            />
          ))}
        </div>
        <div className="flex items-center gap-2 overflow-hidden">
          {ZEE5_LANGUAGES.map((lang, idx) => (
            <div
              key={lang.code}
              style={{
                width: `${46 + lang.label.length * 4.5}px`,
                backgroundColor: idx === 0 ? 'rgba(255,255,255,0.16)' : undefined,
                borderColor: 'rgba(255,255,255,0.08)',
              }}
              className="h-[26px] rounded-lg border shrink-0 ott-shimmer"
            />
          ))}
        </div>
      </div>
    );
  }

  if (platform.id === 'netflix' || platform.id === 'discovery') {
    const tabs = BROWSE_TABS[platform.id] ?? ['All', 'Movies', 'TV Series'];
    return (
      <div style={vars} className="px-4 sm:px-6 pt-3 pb-1 shrink-0">
        <div className="flex items-center gap-4 overflow-hidden">
          {tabs.map((t, idx) => (
            <div
              key={t}
              style={{
                borderColor: idx === 0 ? platform.color : 'transparent',
              }}
              className="py-2 shrink-0 border-b-2"
            >
              <div
                style={{ width: `${Math.max(32, t.length * 7)}px` }}
                className="h-3.5 rounded-sm ott-shimmer"
              />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (platform.id === 'apple') {
    const widths = [44, 68, 72, 64, 76, 62, 74];
    return (
      <div style={vars} className="px-4 sm:px-6 pt-3 pb-1 shrink-0">
        <div className="flex items-center gap-2 overflow-hidden">
          {widths.map((w, idx) => (
            <div
              key={idx}
              style={{
                width: `${w}px`,
                backgroundColor: idx === 0 ? 'rgba(255,255,255,0.25)' : undefined,
                borderColor:
                  idx === 0 ? 'rgba(255,255,255,0.4)' : 'rgba(255,255,255,0.08)',
              }}
              className="h-[30px] rounded-full border shrink-0 ott-shimmer"
            />
          ))}
        </div>
      </div>
    );
  }

  const tabs = BROWSE_TABS[platform.id] ?? ['All', 'Movies', 'TV Series'];
  return (
    <div style={vars} className="px-4 sm:px-6 pt-3 pb-1 shrink-0">
      <div className="flex items-center gap-2 overflow-hidden">
        {tabs.map((tab, idx) => (
          <div
            key={tab}
            style={{
              width: `${Math.max(58, tab.length * 7.5 + 24)}px`,
              backgroundColor: idx === 0 ? `${platform.color}30` : undefined,
              borderColor:
                idx === 0 ? `${platform.color}60` : 'rgba(255,255,255,0.08)',
            }}
            className="h-[30px] rounded-full border shrink-0 ott-shimmer"
          />
        ))}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 2. Hero Banner Shimmer (1:1 Geometry per OTT: Netflix Centered, ZEE5 Split)*/
/* -------------------------------------------------------------------------- */
interface HeroBannerShimmerProps {
  platform: OttPlatform;
  isNexaMovix?: boolean;
}

export const HeroBannerShimmer: React.FC<HeroBannerShimmerProps> = ({
  platform,
  isNexaMovix = false,
}) => {
  const tokens = getOttTokens(platform);
  const vars = getOttShimmerVars(platform.id);
  const dotCount = tokens.heroSlidesCount;

  // Netflix 1:1 Centered Poster Hero Shimmer
  if (platform.id === 'netflix') {
    return (
      <div style={vars} className="px-4 sm:px-6 pt-3">
        <div className="relative h-[380px] sm:h-[460px] lg:h-[500px] rounded-xl overflow-hidden border border-white/10 ott-shimmer">
          <div className="absolute inset-0 bg-gradient-to-t from-black via-black/45 to-black/30 pointer-events-none" />
          <div className="absolute inset-x-0 bottom-0 p-5 sm:p-8 flex flex-col items-center">
            <div className="flex items-center gap-1.5 mb-2">
              <div className="w-3.5 h-4 rounded-[1px] bg-[#E50914]/55 ott-shimmer-inner" />
              <div className="w-16 h-3 rounded-sm ott-shimmer-inner" />
            </div>
            <div className="w-56 sm:w-80 h-8 sm:h-10 rounded ott-shimmer-inner" />
            <div className="flex items-center gap-2 mt-2.5">
              <div className="w-14 h-3 rounded ott-shimmer-inner" />
              <span className="text-[#E50914]/50">•</span>
              <div className="w-14 h-3 rounded ott-shimmer-inner" />
              <span className="text-[#E50914]/50">•</span>
              <div className="w-12 h-3 rounded ott-shimmer-inner" />
            </div>
            <div className="mt-4 flex items-center justify-center gap-3 w-full max-w-md">
              <div className="flex-1 h-10 rounded-[4px] ott-shimmer-inner" />
              <div className="flex-1 h-10 rounded-[4px] bg-white/30 ott-shimmer-inner" />
              <div className="flex-1 h-10 rounded-[4px] ott-shimmer-inner" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ZEE5 1:1 12-Col Asymmetric Split Hero Shimmer
  if (platform.id === 'zee5') {
    return (
      <div style={vars} className="px-4 sm:px-6 pt-3 grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-8 relative h-[300px] sm:h-[400px] rounded-2xl overflow-hidden border border-[#A26BFF]/30 ott-shimmer">
          <div className="absolute inset-0 bg-gradient-to-r from-[#0D0818] via-[#0D0818]/65 to-transparent" />
          <div className="absolute inset-y-0 left-0 flex flex-col justify-end p-5 sm:p-8 max-w-xl w-full">
            <div className="w-32 h-3 rounded bg-[#A26BFF]/35 mb-2 ott-shimmer-inner" />
            <div className="w-64 sm:w-80 h-8 rounded-md ott-shimmer-inner" />
            <div className="w-40 h-3.5 rounded mt-2.5 ott-shimmer-inner" />
            <div className="mt-4 flex items-center gap-2.5">
              <div className="w-36 h-10 rounded-full bg-[#A26BFF]/40 ott-shimmer-inner" />
              <div className="w-10 h-10 rounded-full ott-shimmer-inner" />
            </div>
          </div>
        </div>

        <div className="hidden lg:flex lg:col-span-4 rounded-2xl bg-[#160F24] border border-[#A26BFF]/25 p-4 flex-col justify-between">
          <div className="w-32 h-3 rounded bg-[#A26BFF]/35 mb-3 ott-shimmer" />
          <div className="space-y-2.5 flex-1">
            {[1, 2, 3, 4].map((i) => (
              <div
                key={i}
                className="p-2 rounded-xl bg-white/[0.04] flex items-center gap-3"
              >
                <div className="w-4 h-5 rounded ott-shimmer-inner" />
                <div className="w-10 h-14 rounded-lg ott-shimmer-inner shrink-0" />
                <div className="flex-1 space-y-1.5">
                  <div className="w-3/4 h-3 rounded ott-shimmer-inner" />
                  <div className="w-1/2 h-2.5 rounded ott-shimmer-inner" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const heightCls = isNexaMovix
    ? 'h-[300px] sm:h-[420px] lg:h-[470px]'
    : platform.id === 'apple'
      ? 'h-[360px] sm:h-[460px] lg:h-[500px]'
      : platform.id === 'prime'
        ? 'h-[270px] sm:h-[370px] lg:h-[410px]'
        : 'h-[300px] sm:h-[410px] lg:h-[450px]';

  return (
    <div style={vars} className={isNexaMovix ? 'px-4 sm:px-6 pt-4' : 'px-4 sm:px-6 pt-3'}>
      <div
        style={{ borderRadius: `${tokens.heroRadius}px` }}
        className={`relative overflow-hidden border border-white/10 ott-shimmer ${heightCls}`}
      >
        <div
          style={{
            background: `linear-gradient(90deg, ${platform.background}CC 0%, ${platform.background}55 48%, transparent 100%)`,
          }}
          className="absolute inset-0 pointer-events-none"
        />
        <div
          style={{
            background: `linear-gradient(0deg, ${platform.background}E6 0%, transparent 58%)`,
          }}
          className="absolute inset-0 pointer-events-none"
        />

        <div className="absolute inset-y-0 left-0 flex flex-col justify-end p-5 sm:p-8 max-w-2xl w-full z-10">
          <div
            style={{ backgroundColor: `${platform.color}38` }}
            className="w-36 sm:w-44 h-3 rounded-sm mb-2.5 ott-shimmer-inner"
          />
          <div className="space-y-2">
            <div className="w-64 sm:w-[420px] h-7 sm:h-10 rounded-md ott-shimmer-inner" />
            <div className="w-40 sm:w-64 h-6 sm:h-9 rounded-md ott-shimmer-inner" />
          </div>
          <div className="flex items-center gap-2 mt-3">
            <div className="w-10 h-3.5 rounded ott-shimmer-inner" />
            <span className="text-white/25 text-xs">·</span>
            <div className="w-16 h-3.5 rounded ott-shimmer-inner" />
            <span className="text-white/25 text-xs">·</span>
            <div className="w-11 h-3.5 rounded bg-[#FBBF24]/25 ott-shimmer-inner" />
          </div>
          <div className="mt-3 space-y-1.5 max-w-lg">
            <div className="w-full h-3.5 rounded ott-shimmer-inner" />
            <div className="w-4/5 h-3.5 rounded ott-shimmer-inner" />
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            {isNexaMovix ? (
              <>
                <div className="w-36 h-10 rounded-xl bg-[#8B5CF6]/35 ott-shimmer-inner" />
                <div className="w-28 h-10 rounded-xl ott-shimmer-inner" />
              </>
            ) : (
              <>
                <div
                  style={{
                    borderRadius: `${tokens.buttonRadius}px`,
                    backgroundColor:
                      platform.id === 'apple'
                        ? 'rgba(255,255,255,0.28)'
                        : `${platform.color}42`,
                  }}
                  className="w-36 h-10 ott-shimmer-inner"
                />
                <div
                  style={{ borderRadius: `${tokens.buttonRadius}px` }}
                  className="w-28 h-10 ott-shimmer-inner"
                />
              </>
            )}
          </div>
        </div>

        <div className="hidden sm:flex absolute left-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-black/35 border border-white/10 ott-shimmer-inner" />
        <div className="hidden sm:flex absolute right-3 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-black/35 border border-white/10 ott-shimmer-inner" />

        <div className="absolute bottom-4 right-5 flex items-center gap-2 z-10">
          {platform.id === 'apple' && (
            <div className="w-10 h-5 rounded bg-black/45 border border-white/10 ott-shimmer-inner" />
          )}
          <div className="flex items-center gap-1.5">
            {Array.from({ length: dotCount }).map((_, i) => (
              <div
                key={i}
                style={{
                  backgroundColor:
                    i === 0 ? `${platform.color}70` : 'rgba(255,255,255,0.22)',
                }}
                className={`h-1.5 rounded-full ${i === 0 ? 'w-6' : 'w-1.5'}`}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 3. Movie Card Shimmer (Poster, Tall, 16:9 Landscape, Apple Ranked)         */
/* -------------------------------------------------------------------------- */
interface MovieCardShimmerProps {
  platform: OttPlatform;
  rank?: number;
  variant?: MovieCardVariant;
  continueWatching?: boolean;
  showNewBadge?: boolean;
  fullWidth?: boolean;
  titleWidth?: string;
}

export const MovieCardShimmer: React.FC<MovieCardShimmerProps> = ({
  platform,
  rank,
  variant = 'poster',
  continueWatching = false,
  showNewBadge = false,
  fullWidth = false,
  titleWidth = 'w-4/5',
}) => {
  const tokens = getOttTokens(platform);
  const vars = getOttShimmerVars(platform.id);

  const isLandscape = variant === 'landscape' || variant === 'appleRanked';
  const isTall = variant === 'tall';

  const widthClass = fullWidth
    ? 'w-full'
    : isLandscape
      ? 'w-[228px] sm:w-[268px]'
      : rank
        ? 'w-[178px] sm:w-[194px]'
        : isTall
          ? 'w-[146px] sm:w-[162px]'
          : 'w-[138px] sm:w-[152px]';

  const aspectClass = isLandscape
    ? 'aspect-video'
    : isTall
      ? 'aspect-[2/3.25]'
      : 'aspect-[2/3]';

  return (
    <div style={vars} className={`shrink-0 ${widthClass}`}>
      <div className="relative flex items-end">
        {rank !== undefined && !isLandscape && (
          <span
            aria-hidden="true"
            className="netflix-rank-num-shimmer font-display font-black text-[88px] sm:text-[102px] leading-[0.76] tracking-tighter select-none -mr-4 z-10 pointer-events-none"
          >
            {rank}
          </span>
        )}

        <div
          style={{
            borderRadius: `${isLandscape && platform.id === 'apple' ? 14 : tokens.cardRadius}px`,
          }}
          className={`relative flex-1 ${aspectClass} overflow-hidden border border-white/10 ott-shimmer`}
        >
          {platform.id === 'netflix' && !rank && (
            <div className="absolute top-2 left-2 w-4 h-5 rounded-[2px] bg-[#E50914]/35 ott-shimmer-inner" />
          )}

          {platform.id === 'prime' && (
            <div className="absolute top-2 left-2 w-12 h-4 rounded bg-[#00A8E1]/30 ott-shimmer-inner" />
          )}

          {platform.id === 'apple' && isLandscape && (
            <div className="absolute top-2.5 left-2.5 w-8 h-4 rounded bg-white/15 ott-shimmer-inner" />
          )}

          {platform.id === 'discovery' && (
            <div className="absolute top-2 left-2 w-6 h-4 rounded bg-[#0878C9]/35 ott-shimmer-inner" />
          )}

          {showNewBadge && platform.id === 'desiflix' && (
            <div className="absolute top-2 right-2 w-9 h-4 rounded bg-[#8B5CF6]/40 ott-shimmer-inner" />
          )}

          <div className="absolute inset-x-3 bottom-3 space-y-1.5 opacity-60">
            <div className="w-3/4 h-2.5 rounded-sm ott-shimmer-inner" />
            {!isLandscape && <div className="w-1/2 h-2 rounded-sm ott-shimmer-inner" />}
          </div>

          {continueWatching && (
            <div className="absolute inset-x-0 bottom-0 h-1 bg-white/15">
              <div
                style={{
                  width: '48%',
                  backgroundColor: `${platform.color}88`,
                }}
                className="h-full"
              />
            </div>
          )}
        </div>
      </div>

      {variant === 'appleRanked' && rank !== undefined ? (
        <div className="mt-2.5 flex items-start gap-2.5 px-0.5">
          <span className="font-display font-black text-2xl leading-none text-white/25 tabular-nums shrink-0">
            {rank}
          </span>
          <div className="flex-1 space-y-1.5">
            <div className={`${titleWidth} h-3.5 rounded ott-shimmer`} />
            <div className="w-3/5 h-2.5 rounded ott-shimmer" />
          </div>
        </div>
      ) : (
        <div className={`mt-2 ${rank && !isLandscape ? 'pl-8' : ''}`}>
          <div className={`${titleWidth} h-3.5 rounded ott-shimmer`} />
          {continueWatching ? (
            <div
              style={{ backgroundColor: `${platform.color}38` }}
              className="w-3/4 h-2.5 rounded mt-1.5 ott-shimmer"
            />
          ) : (
            <div className="w-3/5 h-2.5 rounded mt-1.5 ott-shimmer" />
          )}
        </div>
      )}
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 4. Shelf Row Shimmer                                                       */
/* -------------------------------------------------------------------------- */
interface ShelfRowShimmerProps {
  platform: OttPlatform;
  headingWidth?: string;
  eyebrowWidth?: string;
  ranked?: boolean;
  variant?: MovieCardVariant;
  continueWatching?: boolean;
  showNewBadge?: boolean;
  cardCount?: number;
}

export const ShelfRowShimmer: React.FC<ShelfRowShimmerProps> = ({
  platform,
  headingWidth = 'w-44',
  eyebrowWidth,
  ranked = false,
  variant = 'poster',
  continueWatching = false,
  showNewBadge = false,
  cardCount = 8,
}) => {
  const vars = getOttShimmerVars(platform.id);
  const titleWidths = ['w-4/5', 'w-3/4', 'w-5/6', 'w-2/3', 'w-4/5', 'w-3/5', 'w-4/5', 'w-3/4'];

  return (
    <section style={vars} className="mt-6">
      <div className="px-4 sm:px-6 flex items-end justify-between mb-3">
        <div>
          {eyebrowWidth && (
            <div
              style={{ backgroundColor: `${platform.color}38` }}
              className={`${eyebrowWidth} h-2.5 rounded-sm mb-1.5 ott-shimmer`}
            />
          )}
          <div className="flex items-center gap-2.5">
            {ranked && platform.id === 'netflix' && (
              <div className="w-12 h-5 rounded-[2px] bg-[#E50914]/45 ott-shimmer" />
            )}
            <div className={`${headingWidth} h-5 rounded-md ott-shimmer`} />
          </div>
        </div>

        <div className="flex items-center gap-2">
          <div className="hidden sm:flex items-center gap-1">
            <div className="w-7 h-7 rounded-full ott-shimmer" />
            <div className="w-7 h-7 rounded-full ott-shimmer" />
          </div>
          <div
            style={{ backgroundColor: `${platform.color}35` }}
            className="w-11 h-3.5 rounded ott-shimmer"
          />
        </div>
      </div>

      <div className="flex items-start gap-3 overflow-x-hidden px-4 sm:px-6 pb-1">
        {Array.from({ length: cardCount }).map((_, idx) => (
          <MovieCardShimmer
            key={idx}
            platform={platform}
            rank={ranked ? idx + 1 : undefined}
            variant={variant}
            continueWatching={continueWatching}
            showNewBadge={showNewBadge}
            titleWidth={titleWidths[idx % titleWidths.length]}
          />
        ))}
      </div>
    </section>
  );
};

/* -------------------------------------------------------------------------- */
/* 5. Signature Brand Hub Strip Shimmers (Hotstar, ZEE5, Discovery+, etc.)    */
/* -------------------------------------------------------------------------- */
const PlatformSignatureHubShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);

  if (platform.id === 'hotstar') {
    return (
      <section style={vars} className="px-4 sm:px-6 mt-5">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
          {[1, 2, 3, 4, 5].map((i) => (
            <div
              key={i}
              className="h-[62px] rounded-xl border border-white/10 p-3.5 ott-shimmer flex flex-col justify-between"
            >
              <div className="w-24 h-3.5 rounded ott-shimmer-inner" />
              <div className="w-16 h-2.5 rounded ott-shimmer-inner" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (platform.id === 'zee5') {
    return (
      <section style={vars} className="px-4 sm:px-6 mt-5">
        <div className="w-36 h-3 rounded bg-[#A26BFF]/35 mb-2.5 ott-shimmer" />
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2.5">
          {[1, 2, 3, 4, 5, 6].map((i) => (
            <div
              key={i}
              className="h-[62px] rounded-xl border border-white/15 p-3 ott-shimmer flex flex-col justify-between"
            >
              <div className="w-12 h-4 rounded ott-shimmer-inner" />
              <div className="w-10 h-2.5 rounded ott-shimmer-inner" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (platform.id === 'discovery') {
    return (
      <section style={vars} className="px-4 sm:px-6 mt-5">
        <div className="w-36 h-3 rounded bg-[#38BDF8]/35 mb-2.5 ott-shimmer" />
        <div className="flex items-center gap-2.5 overflow-hidden">
          {[124, 132, 146, 140, 108].map((w, i) => (
            <div
              key={i}
              style={{ width: `${w}px` }}
              className="h-[58px] rounded-xl border border-white/10 p-3 shrink-0 ott-shimmer flex flex-col justify-between"
            >
              <div className="w-20 h-3 rounded ott-shimmer-inner" />
              <div className="w-14 h-2 rounded ott-shimmer-inner" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (platform.id === 'sonyliv') {
    return (
      <section style={vars} className="px-4 sm:px-6 mt-5">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-[64px] rounded-xl border border-white/10 p-3.5 ott-shimmer flex flex-col justify-between"
            >
              <div className="w-24 h-3.5 rounded ott-shimmer-inner" />
              <div className="w-16 h-2.5 rounded ott-shimmer-inner" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (platform.id === 'aha') {
    return (
      <section style={vars} className="px-4 sm:px-6 mt-5">
        <div className="p-4 rounded-2xl border border-[#FF5A1F]/35 ott-shimmer flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-1.5">
            <div className="w-40 h-2.5 rounded bg-[#FF8A35]/40 ott-shimmer-inner" />
            <div className="w-64 h-4 rounded ott-shimmer-inner" />
          </div>
          <div className="flex items-center gap-2">
            {[74, 54, 48].map((w, i) => (
              <div
                key={i}
                style={{ width: `${w}px` }}
                className="h-7 rounded-lg ott-shimmer-inner"
              />
            ))}
          </div>
        </div>
      </section>
    );
  }

  return null;
};

/* -------------------------------------------------------------------------- */
/* 6. NexaMovix Home Shimmer (Hero + Industry + Sub-Filter + Shelves)         */
/* -------------------------------------------------------------------------- */
export const NexaMovixShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  const industryWidths = [44, 86, 84, 82];
  const genreWidths = [64, 72, 62, 64, 76, 62];

  return (
    <div style={vars} className="pb-12">
      <HeroBannerShimmer platform={platform} isNexaMovix />

      {/* Row 1: Industry & Genre Quick Filter Chips */}
      <div className="px-4 sm:px-6 pt-4 flex items-center gap-2 overflow-hidden">
        {industryWidths.map((w, idx) => (
          <div
            key={`ind-${idx}`}
            style={{
              width: `${w}px`,
              backgroundColor: idx === 0 ? 'rgba(139,92,246,0.35)' : undefined,
              borderColor:
                idx === 0 ? 'rgba(139,92,246,0.65)' : 'rgba(255,255,255,0.08)',
            }}
            className="h-[30px] rounded-full border shrink-0 ott-shimmer"
          />
        ))}
        <span className="h-4 w-px bg-white/15 shrink-0 mx-1" />
        {genreWidths.map((w, idx) => (
          <div
            key={`gen-${idx}`}
            style={{ width: `${w}px` }}
            className="h-[30px] rounded-full border border-white/10 shrink-0 ott-shimmer"
          />
        ))}
      </div>

      {/* Row 2: Format Sub-Filter (All | Movies | Series) */}
      <div className="px-4 sm:px-6 pt-2.5 flex items-center gap-2 overflow-hidden">
        <div className="w-10 h-3 rounded ott-shimmer shrink-0 mr-1" />
        {[38, 62, 58].map((w, idx) => (
          <div
            key={`sub-${idx}`}
            style={{
              width: `${w}px`,
              backgroundColor: idx === 0 ? 'rgba(255,255,255,0.28)' : undefined,
            }}
            className="h-[26px] rounded-lg border border-white/10 shrink-0 ott-shimmer"
          />
        ))}
      </div>

      <ShelfRowShimmer platform={platform} headingWidth="w-40" continueWatching />
      <ShelfRowShimmer platform={platform} headingWidth="w-36" showNewBadge />
      <ShelfRowShimmer platform={platform} headingWidth="w-36" />
      <ShelfRowShimmer platform={platform} headingWidth="w-28" />
      <ShelfRowShimmer platform={platform} headingWidth="w-32" />
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 7. Per-OTT Platform Shimmer (Synced 1:1 with Each OTT's Distinct UI)       */
/* -------------------------------------------------------------------------- */
interface OttPlatformShimmerProps {
  platform: OttPlatform;
  includeFilterBar?: boolean;
}

export const OttPlatformShimmer: React.FC<OttPlatformShimmerProps> = ({
  platform,
  includeFilterBar = false,
}) => {
  const vars = getOttShimmerVars(platform.id);

  return (
    <div style={vars} className="pb-12">
      {includeFilterBar && <PlatformFilterBarShimmer platform={platform} />}

      <HeroBannerShimmer platform={platform} />

      <PlatformSignatureHubShimmer platform={platform} />

      {platform.id === 'prime' ? (
        <>
          <ShelfRowShimmer platform={platform} headingWidth="w-40" variant="landscape" continueWatching />
          <ShelfRowShimmer platform={platform} headingWidth="w-36" eyebrowWidth="w-32" ranked />
          <ShelfRowShimmer platform={platform} headingWidth="w-44" eyebrowWidth="w-36" variant="landscape" />
          <ShelfRowShimmer platform={platform} headingWidth="w-48" eyebrowWidth="w-32" variant="landscape" />
        </>
      ) : platform.id === 'apple' ? (
        <>
          <ShelfRowShimmer platform={platform} headingWidth="w-40" variant="landscape" continueWatching />
          <ShelfRowShimmer platform={platform} headingWidth="w-44" eyebrowWidth="w-32" ranked variant="appleRanked" />
          <ShelfRowShimmer platform={platform} headingWidth="w-40" eyebrowWidth="w-32" ranked variant="appleRanked" />
          <ShelfRowShimmer platform={platform} headingWidth="w-52" variant="landscape" />
        </>
      ) : platform.id === 'discovery' ? (
        <>
          <ShelfRowShimmer platform={platform} headingWidth="w-40" variant="landscape" continueWatching />
          <ShelfRowShimmer platform={platform} headingWidth="w-48" eyebrowWidth="w-36" variant="landscape" />
          <ShelfRowShimmer platform={platform} headingWidth="w-48" variant="landscape" />
          <ShelfRowShimmer platform={platform} headingWidth="w-40" variant="landscape" />
        </>
      ) : platform.id === 'netflix' ? (
        <>
          <ShelfRowShimmer platform={platform} headingWidth="w-40" continueWatching />
          <ShelfRowShimmer platform={platform} headingWidth="w-44" ranked />
          <ShelfRowShimmer platform={platform} headingWidth="w-36" eyebrowWidth="w-28" variant="tall" />
          <ShelfRowShimmer platform={platform} headingWidth="w-24" />
        </>
      ) : (
        <>
          <ShelfRowShimmer platform={platform} headingWidth="w-40" continueWatching />
          <ShelfRowShimmer platform={platform} headingWidth="w-44" />
          <ShelfRowShimmer platform={platform} headingWidth="w-32" />
          <ShelfRowShimmer platform={platform} headingWidth="w-40" />
        </>
      )}
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 8. Live TV View Shimmer (Category Chips + 16:9 Live Channel Grid)          */
/* -------------------------------------------------------------------------- */
export const LiveTvShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  const chipWidths = [96, 58, 68, 108, 68, 62, 54];

  return (
    <div style={vars} className="p-4 sm:p-6 space-y-6">
      <div className="flex items-center gap-2 overflow-hidden">
        {chipWidths.map((w, idx) => (
          <div
            key={idx}
            style={{
              width: `${w}px`,
              backgroundColor: idx === 0 ? 'rgba(55,224,192,0.28)' : undefined,
              borderColor:
                idx === 0 ? 'rgba(55,224,192,0.55)' : 'rgba(255,255,255,0.08)',
            }}
            className="h-[32px] rounded-full border shrink-0 ott-shimmer"
          />
        ))}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {Array.from({ length: 8 }).map((_, idx) => (
          <div
            key={idx}
            className="rounded-xl border border-white/10 overflow-hidden bg-[#111522]/70"
          >
            <div className="relative aspect-video ott-shimmer p-3 flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <div className="w-12 h-5 rounded bg-red-600/45 ott-shimmer-inner" />
                <div className="w-9 h-5 rounded bg-white/10 ott-shimmer-inner" />
              </div>
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-full ott-shimmer-inner shrink-0" />
                <div className="flex-1 space-y-1.5">
                  <div className="w-2/3 h-3 rounded ott-shimmer-inner" />
                  <div className="w-1/2 h-2.5 rounded ott-shimmer-inner" />
                </div>
              </div>
            </div>
            <div className="p-3.5 space-y-2">
              <div className="w-3/4 h-4 rounded ott-shimmer" />
              <div className="w-full h-3 rounded ott-shimmer" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 9. Modal & Tab Shimmers (Detail Page, Episodes, Related, Explore, Search)  */
/* -------------------------------------------------------------------------- */
export const EpisodesGridShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  return (
    <div
      style={vars}
      className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5"
    >
      {Array.from({ length: 5 }).map((_, idx) => (
        <div key={idx}>
          <div className="relative aspect-video rounded-xl overflow-hidden border border-white/10 ott-shimmer flex items-center justify-center">
            <div className="w-10 h-10 rounded-full border border-white/15 ott-shimmer-inner" />
          </div>
          <div
            style={{ backgroundColor: `${platform.color}40` }}
            className="mt-2 w-16 h-2.5 rounded ott-shimmer"
          />
          <div className="mt-1.5 w-4/5 h-3.5 rounded ott-shimmer" />
          <div className="mt-1 w-full h-2.5 rounded ott-shimmer" />
        </div>
      ))}
    </div>
  );
};

export const RelatedGridShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  return (
    <div
      style={vars}
      className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-3.5"
    >
      {Array.from({ length: 6 }).map((_, idx) => (
        <MovieCardShimmer key={idx} platform={platform} fullWidth />
      ))}
    </div>
  );
};

export const DetailsTabShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  return (
    <div style={vars} className="space-y-6">
      <div>
        <div className="w-24 h-2.5 rounded ott-shimmer mb-2" />
        <div className="w-20 h-9 rounded ott-shimmer" />
      </div>
      <div>
        <div className="w-14 h-4 rounded ott-shimmer mb-3" />
        <div className="flex gap-3 overflow-hidden">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div key={idx} className="w-24 shrink-0 flex flex-col items-center gap-1.5">
              <div className="w-16 h-16 rounded-full ott-shimmer border border-white/10" />
              <div className="w-16 h-3 rounded ott-shimmer" />
              <div className="w-12 h-2.5 rounded ott-shimmer" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export const MovieDetailFullShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const tokens = getOttTokens(platform);
  const vars = getOttShimmerVars(platform.id);
  const pid = platform.id;

  // Netflix 1:1 Detail Shimmer
  if (pid === 'netflix') {
    return (
      <div style={vars} className="pb-16 bg-[#141414]">
        <div className="relative h-[290px] sm:h-[430px] lg:h-[500px] w-full ott-shimmer">
          <div className="absolute inset-0 bg-gradient-to-t from-[#141414] via-[#141414]/45 to-black/30" />
          <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-6 space-y-2.5">
            <div className="flex items-center gap-2">
              <div className="w-4 h-5 rounded-[1px] bg-[#E50914]/50 ott-shimmer-inner" />
              <div className="w-16 h-3 rounded ott-shimmer-inner" />
            </div>
            <div className="w-72 sm:w-96 h-10 rounded ott-shimmer-inner" />
            <div className="w-64 h-4 rounded ott-shimmer-inner" />
          </div>
        </div>
        <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-4">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-8 space-y-4">
              <div className="flex flex-col sm:flex-row gap-2.5">
                <div className="flex-1 h-11 rounded-[4px] bg-white/30 ott-shimmer" />
                <div className="flex-1 h-11 rounded-[4px] ott-shimmer" />
              </div>
              <div className="space-y-1.5">
                <div className="w-full h-4 rounded ott-shimmer" />
                <div className="w-4/5 h-4 rounded ott-shimmer" />
              </div>
            </div>
            <div className="lg:col-span-4 space-y-2.5">
              <div className="w-full h-4 rounded ott-shimmer" />
              <div className="w-3/4 h-4 rounded ott-shimmer" />
              <div className="w-1/2 h-4 rounded ott-shimmer" />
            </div>
          </div>
          <div className="mt-8 space-y-3 border-t border-white/15 pt-5">
            {[1, 2, 3].map((r) => (
              <div key={r} className="flex items-center gap-4 py-2">
                <div className="w-6 h-5 rounded ott-shimmer" />
                <div className="w-36 sm:w-44 aspect-video rounded-md ott-shimmer shrink-0" />
                <div className="flex-1 space-y-2">
                  <div className="w-48 h-4 rounded ott-shimmer" />
                  <div className="w-full h-3 rounded ott-shimmer" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  // Prime Video 1:1 Detail Shimmer with X-Ray Cast Box
  if (pid === 'prime') {
    return (
      <div style={vars} className="pb-16 bg-[#0F171E]">
        <div className="relative h-[290px] sm:h-[420px] lg:h-[480px] w-full ott-shimmer">
          <div className="absolute inset-0 bg-gradient-to-t from-[#0F171E] via-transparent to-black/25" />
          <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-6 space-y-2.5">
            <div className="w-36 h-3.5 rounded bg-[#00A8E1]/40 ott-shimmer-inner" />
            <div className="w-72 sm:w-96 h-10 rounded ott-shimmer-inner" />
            <div className="w-56 h-3.5 rounded ott-shimmer-inner" />
          </div>
        </div>
        <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-4 space-y-5">
          <div className="flex items-center gap-3">
            <div className="w-36 h-11 rounded-lg bg-[#00A8E1]/45 ott-shimmer" />
            <div className="w-32 h-11 rounded-lg ott-shimmer" />
            <div className="w-11 h-11 rounded-full ott-shimmer" />
            <div className="w-11 h-11 rounded-full ott-shimmer" />
          </div>
          <div className="p-4 rounded-xl bg-[#16202A] border border-white/10">
            <div className="w-36 h-3 rounded bg-[#00A8E1]/35 mb-3 ott-shimmer" />
            <div className="flex gap-4 overflow-hidden">
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="w-20 shrink-0 flex flex-col items-center gap-1.5">
                  <div className="w-14 h-14 rounded-full ott-shimmer" />
                  <div className="w-16 h-3 rounded ott-shimmer" />
                </div>
              ))}
            </div>
          </div>
          <EpisodesGridShimmer platform={platform} />
        </div>
      </div>
    );
  }

  // Apple TV+ 1:1 Editorial Detail Shimmer
  if (pid === 'apple') {
    return (
      <div style={vars} className="pb-16 bg-black">
        <div className="relative h-[350px] sm:h-[470px] lg:h-[540px] w-full ott-shimmer">
          <div className="absolute inset-0 bg-gradient-to-t from-black via-black/40 to-black/20" />
          <div className="absolute inset-x-0 bottom-0 max-w-6xl mx-auto px-4 sm:px-8 pb-7 space-y-3">
            <div className="w-28 h-3.5 rounded ott-shimmer-inner" />
            <div className="w-72 sm:w-96 h-10 rounded ott-shimmer-inner" />
            <div className="w-64 h-3.5 rounded ott-shimmer-inner" />
            <div className="flex gap-3 pt-2">
              <div className="w-28 h-11 rounded-xl bg-white/30 ott-shimmer-inner" />
              <div className="w-36 h-11 rounded-xl ott-shimmer-inner" />
            </div>
          </div>
        </div>
        <div className="max-w-6xl mx-auto px-4 sm:px-8 mt-6 space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 pb-8 border-b border-white/10">
            <div className="lg:col-span-7 space-y-2">
              <div className="w-full h-4 rounded ott-shimmer" />
              <div className="w-5/6 h-4 rounded ott-shimmer" />
            </div>
            <div className="lg:col-span-5 grid grid-cols-2 gap-4">
              <div className="h-12 rounded ott-shimmer" />
              <div className="h-12 rounded ott-shimmer" />
            </div>
          </div>
          <EpisodesGridShimmer platform={platform} />
        </div>
      </div>
    );
  }

  // ZEE5 / Hotstar / SonyLIV / Discovery+ / aha / NexaMovix Detail Shimmer
  return (
    <div style={vars} className="pb-14">
      <div className="relative h-[280px] sm:h-[400px] lg:h-[470px] w-full ott-shimmer">
        <div
          style={{
            background: `linear-gradient(180deg, rgba(0,0,0,0.25) 0%, ${tokens.detailSurface} 100%)`,
          }}
          className="absolute inset-0"
        />
      </div>

      <div className="max-w-6xl mx-auto px-4 sm:px-8 -mt-20 relative z-10">
        <div className="flex flex-col sm:flex-row gap-6 items-start">
          {pid !== 'discovery' && pid !== 'zee5' && (
            <div
              style={{ borderRadius: `${tokens.cardRadius}px` }}
              className="hidden sm:block w-36 md:w-44 aspect-[2/3] border border-white/15 shrink-0 ott-shimmer shadow-2xl"
            />
          )}
          <div className="flex-1 min-w-0 w-full">
            <div className="flex items-center gap-2.5 mb-3">
              <div className="w-6 h-6 rounded-md ott-shimmer" />
              <div
                style={{ backgroundColor: `${platform.color}40` }}
                className="w-24 h-3 rounded ott-shimmer"
              />
            </div>
            <div className="w-72 sm:w-96 h-9 rounded-md ott-shimmer" />
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <div className="w-20 h-4 rounded ott-shimmer" />
              <div className="w-14 h-4 rounded ott-shimmer" />
              <div className="w-20 h-4 rounded ott-shimmer" />
            </div>
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <div
                style={{
                  borderRadius: `${tokens.buttonRadius}px`,
                  backgroundColor: `${platform.color}42`,
                }}
                className="w-36 h-11 ott-shimmer"
              />
              <div
                style={{
                  borderRadius: `${tokens.buttonRadius}px`,
                }}
                className="w-32 h-11 border border-white/15 ott-shimmer"
              />
            </div>
          </div>
        </div>

        <div className="mt-7 space-y-2">
          <div className="w-full h-4 rounded ott-shimmer" />
          <div className="w-5/6 h-4 rounded ott-shimmer" />
        </div>

        <div className="mt-6 flex items-center gap-6 border-b border-white/10 pb-3">
          <div className="w-20 h-4 rounded ott-shimmer" />
          <div className="w-28 h-4 rounded ott-shimmer" />
          <div className="w-24 h-4 rounded ott-shimmer" />
        </div>

        <div className="mt-6">
          <EpisodesGridShimmer platform={platform} />
        </div>
      </div>
    </div>
  );
};

export const ExploreAllShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  return (
    <div style={vars} className="max-w-7xl mx-auto">
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3.5">
        {Array.from({ length: 12 }).map((_, idx) => (
          <MovieCardShimmer key={idx} platform={platform} fullWidth />
        ))}
      </div>
    </div>
  );
};

export const SearchModalShimmer: React.FC<PlatformProps> = ({ platform }) => {
  const vars = getOttShimmerVars(platform.id);
  return (
    <div style={vars} className="space-y-4">
      <div className="flex items-center gap-2">
        {[72, 64, 80, 68, 74].map((w, i) => (
          <div
            key={i}
            style={{ width: `${w}px` }}
            className="h-7 rounded-full ott-shimmer"
          />
        ))}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
        {Array.from({ length: 10 }).map((_, idx) => (
          <MovieCardShimmer key={idx} platform={platform} fullWidth />
        ))}
      </div>
    </div>
  );
};
