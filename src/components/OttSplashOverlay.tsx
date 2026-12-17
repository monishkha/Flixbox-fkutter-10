import React, { useEffect, useRef } from 'react';
import lottie, { AnimationItem } from 'lottie-web';
import { Volume2 } from 'lucide-react';
import { OttPlatform } from '../constants/platforms';
import { APP_ICON_URL } from './OttRail';

interface OttSplashOverlayProps {
  platform: OttPlatform;
  isAppLaunch: boolean;
  durationMs?: number;
  onDone: () => void;
}

const SPLASH_AUDIO_MAP: Record<string, string> = {
  netflix: '/audio/netflix_intro.mp3',
  prime: '/audio/prime_intro.mp3',
  hotstar: '/audio/hotstar_intro.mp3',
  zee5: '/audio/zee5_intro.mp3',
  apple: '/audio/apple_intro.mp3',
  sonyliv: '/audio/sonyliv_intro.mp3',
  discovery: '/audio/discovery_intro.mp3',
  aha: '/audio/cinemovix_intro.wav',
  live_tv: '/audio/cinemovix_intro.wav',
};

let activeAudioEl: HTMLAudioElement | null = null;

function playSplashSound(platformId: string, isAppLaunch: boolean) {
  // First tab (FlixBox / Nexa) and initial app launch must stay completely silent
  if (isAppLaunch || platformId === 'desiflix') {
    if (activeAudioEl) {
      activeAudioEl.pause();
      activeAudioEl.currentTime = 0;
      activeAudioEl = null;
    }
    return;
  }

  const src = SPLASH_AUDIO_MAP[platformId];
  if (!src) return;

  try {
    if (activeAudioEl) {
      activeAudioEl.pause();
      activeAudioEl.currentTime = 0;
    }
    const audio = new Audio(src);
    audio.volume = 0.92;
    activeAudioEl = audio;
    audio.play().catch(() => {
      // Browser autoplay restriction on initial paint before first interaction.
    });
  } catch {
    // Ignore unsupported environments cleanly.
  }
}

const LottieSplashPlayer: React.FC<{ path: string; className?: string }> = ({
  path,
  className = 'w-60 h-60 sm:w-72 sm:h-72',
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let anim: AnimationItem | null = null;
    try {
      anim = lottie.loadAnimation({
        container: el,
        renderer: 'svg',
        loop: false,
        autoplay: true,
        path,
      });
    } catch {
      // Fallback handled if JSON fails.
    }
    return () => {
      anim?.destroy();
    };
  }, [path]);

  return <div ref={containerRef} className={className} />;
};

const NetflixRibbonSplash: React.FC = () => (
  <div className="relative flex flex-col items-center justify-center splash-netflix-zoom">
    <div className="absolute w-72 h-72 rounded-full bg-[#E50914]/25 blur-3xl pointer-events-none" />
    <div className="relative w-56 h-56 sm:w-72 sm:h-72">
      <img
        src="/ott/netflix/band3_flutter.svg"
        alt=""
        className="absolute inset-0 w-full h-full object-contain splash-nf-band3"
      />
      <img
        src="/ott/netflix/band1_flutter.svg"
        alt=""
        className="absolute inset-0 w-full h-full object-contain splash-nf-band1"
      />
      <img
        src="/ott/netflix/band2_flutter.svg"
        alt=""
        className="absolute inset-0 w-full h-full object-contain splash-nf-band2"
      />
      <img
        src="/ott/netflix/band4_flutter.svg"
        alt=""
        className="absolute inset-0 w-full h-full object-contain splash-nf-band4"
      />
      <img
        src="/ott/netflix/band1-gradient_flutter.svg"
        alt=""
        className="absolute inset-0 w-full h-full object-contain splash-nf-gradient"
      />
    </div>
  </div>
);

export const OttSplashOverlay: React.FC<OttSplashOverlayProps> = ({
  platform,
  isAppLaunch,
  durationMs,
  onDone,
}) => {
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const isSilentHomeSplash = isAppLaunch || platform.id === 'desiflix';

  const effectiveDuration =
    durationMs ??
    (isSilentHomeSplash
      ? 1850
      : platform.id === 'netflix' || platform.id === 'apple' || platform.id === 'prime'
        ? 2750
        : 2450);

  useEffect(() => {
    playSplashSound(platform.id, isAppLaunch);
    const timer = window.setTimeout(() => onDoneRef.current(), effectiveDuration);
    return () => window.clearTimeout(timer);
  }, [effectiveDuration, isAppLaunch, platform.id]);

  const getRadialBg = () => {
    if (isSilentHomeSplash) {
      return 'radial-gradient(circle at center, rgba(229,9,20,0.22) 0%, #050507 58%, #000000 100%)';
    }
    switch (platform.id) {
      case 'netflix':
        return 'radial-gradient(circle at center, rgba(160,10,18,0.22) 0%, #000000 70%)';
      case 'apple':
        return 'radial-gradient(circle at center, rgba(255,255,255,0.08) 0%, #000000 68%)';
      case 'prime':
        return 'radial-gradient(circle at center, rgba(0,168,225,0.28) 0%, #000A14 68%, #000000 100%)';
      case 'hotstar':
        return 'radial-gradient(circle at center, rgba(0,114,255,0.48) 0%, rgba(145,25,180,0.28) 38%, #040914 74%, #000000 100%)';
      case 'zee5':
        return 'radial-gradient(circle at center, rgba(122,58,208,0.48) 0%, #100820 68%, #000000 100%)';
      case 'sonyliv':
        return 'radial-gradient(circle at center, rgba(155,81,224,0.38) 0%, rgba(255,122,0,0.16) 44%, #090512 72%, #000000 100%)';
      case 'discovery':
        return 'radial-gradient(circle at center, rgba(7,121,255,0.42) 0%, #04122B 58%, #010610 100%)';
      case 'aha':
        return 'radial-gradient(circle at center, rgba(255,90,31,0.48) 0%, #1D0903 65%, #000000 100%)';
      default:
        return 'radial-gradient(circle at center, rgba(55,224,192,0.28) 0%, #071217 70%, #000000 100%)';
    }
  };

  const renderSplashCenterpiece = () => {
    if (isSilentHomeSplash) {
      return (
        <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
          <div className="absolute w-80 h-80 rounded-full bg-gradient-to-tr from-[#E50914]/35 via-[#E50914]/15 to-transparent blur-3xl pointer-events-none" />
          <div className="w-32 h-32 sm:w-40 sm:h-40 rounded-[32px] overflow-hidden border border-[#E50914]/35 shadow-2xl shadow-[#E50914]/35 bg-[#000000]">
            <img
              src={APP_ICON_URL}
              alt="Logo"
              className="w-full h-full object-cover"
            />
          </div>
          <div className="mt-7 w-40 h-[3px] rounded-full bg-white/10 overflow-hidden">
            <div className="h-full w-full bg-gradient-to-r from-[#E50914] via-[#FF4D4D] to-[#FFFFFF] splash-bar-fill" />
          </div>
        </div>
      );
    }

    switch (platform.id) {
      case 'netflix':
        return <NetflixRibbonSplash />;

      case 'prime':
        return (
          <div className="relative flex flex-col items-center justify-center">
            <div className="absolute w-80 h-80 rounded-full bg-[#00A8E1]/25 blur-3xl pointer-events-none" />
            <LottieSplashPlayer
              path="/ott/lottie/prime_intro.json"
              className="w-72 h-72 sm:w-96 sm:h-96"
            />
          </div>
        );

      case 'apple':
        return (
          <div className="relative flex flex-col items-center justify-center">
            <LottieSplashPlayer
              path="/ott/lottie/apple_intro.json"
              className="w-64 h-64 sm:w-80 sm:h-80"
            />
          </div>
        );

      case 'hotstar':
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-96 h-96 rounded-full bg-gradient-to-tr from-[#0072FF]/45 via-[#5E17EB]/35 to-[#D9008D]/45 blur-3xl pointer-events-none" />
            <img
              src="/ott/logos/hotstar.png"
              alt="JioHotstar"
              className="relative w-64 sm:w-80 h-auto object-contain rounded-3xl shadow-[0_0_60px_rgba(31,128,224,0.55)]"
            />
            <div className="mt-7 w-44 h-[3px] rounded-full bg-white/10 overflow-hidden">
              <div className="h-full w-full bg-gradient-to-r from-[#0072FF] via-[#6D28D9] to-[#EC4899] splash-bar-fill" />
            </div>
          </div>
        );

      case 'zee5':
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-72 h-72 rounded-full bg-[#A26BFF]/30 blur-3xl pointer-events-none" />
            <div className="relative w-36 h-36 flex items-center justify-center">
              <svg viewBox="0 0 120 120" className="absolute inset-0 w-full h-full splash-spin-arc">
                <defs>
                  <linearGradient id="z5-splash-ring" x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0%" stopColor="#EC4899" />
                    <stop offset="50%" stopColor="#A26BFF" />
                    <stop offset="100%" stopColor="#38BDF8" />
                  </linearGradient>
                </defs>
                <circle
                  cx="60"
                  cy="60"
                  r="52"
                  fill="none"
                  stroke="url(#z5-splash-ring)"
                  strokeWidth="5"
                  strokeDasharray="230 65"
                  strokeLinecap="round"
                />
              </svg>
              <img
                src="/ott/logos/zee5.svg"
                alt="ZEE5"
                className="w-22 h-22 object-contain"
              />
            </div>
          </div>
        );

      case 'sonyliv':
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-80 h-80 rounded-full bg-gradient-to-tr from-[#0072FF]/25 via-[#9B51E0]/35 to-[#FF7A00]/30 blur-3xl pointer-events-none" />
            <div className="w-36 h-36 sm:w-44 sm:h-44 rounded-[32px] overflow-hidden shadow-[0_0_55px_rgba(155,81,224,0.45)]">
              <img
                src="/ott/logos/sonyliv.png"
                alt="SonyLIV"
                className="w-full h-full object-cover"
              />
            </div>
          </div>
        );

      case 'discovery':
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-96 h-96 rounded-full bg-[#0779FF]/35 blur-3xl pointer-events-none" />
            <img
              src="/ott/logos/discovery.svg"
              alt="discovery+"
              className="relative w-64 sm:w-80 h-auto object-contain drop-shadow-[0_0_28px_rgba(7,121,255,0.5)]"
            />
            <div className="mt-7 w-40 h-[3px] rounded-full bg-white/10 overflow-hidden">
              <div className="h-full w-full bg-gradient-to-r from-[#0779FF] to-[#38BDF8] splash-bar-fill" />
            </div>
          </div>
        );

      case 'aha':
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-80 h-80 rounded-full bg-[#FF5A1F]/40 blur-3xl pointer-events-none" />
            <div className="w-36 h-36 sm:w-40 sm:h-40 rounded-[32px] bg-gradient-to-br from-[#FF6A1A] to-[#EA3800] flex items-center justify-center p-6 shadow-[0_0_60px_rgba(255,90,31,0.55)]">
              <img
                src="/ott/logos/aha.svg"
                alt="aha"
                className="w-full h-auto object-contain brightness-0 invert"
              />
            </div>
            <span className="mt-5 font-display font-extrabold text-xs tracking-[0.28em] text-white/80 uppercase">
              100% Telugu & Tamil
            </span>
          </div>
        );

      default:
        return (
          <div className="relative flex flex-col items-center justify-center splash-zoom-reveal">
            <div className="absolute w-72 h-72 rounded-full bg-[#37E0C0]/25 blur-3xl pointer-events-none" />
            <span className="px-4 py-1.5 rounded-full bg-red-600 text-white text-xs font-black tracking-[0.25em] uppercase mb-3">
              LIVE TV
            </span>
            <h2 className="font-display font-black text-3xl sm:text-4xl text-white tracking-tight">
              India Live Channels
            </h2>
          </div>
        );
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Enter' ||
        e.key === ' ' ||
        e.key === 'Escape' ||
        e.key === 'Backspace' ||
        e.keyCode === 23 ||
        e.keyCode === 4
      ) {
        e.preventDefault();
        onDoneRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div
      data-tv-scope="splash"
      onClick={() => {
        playSplashSound(platform.id, isAppLaunch);
        onDone();
      }}
      style={{
        backgroundColor: '#000000',
        backgroundImage: getRadialBg(),
      }}
      className="fixed inset-0 z-[100] flex flex-col items-center justify-center cursor-pointer px-6"
    >
      {renderSplashCenterpiece()}
      {!isSilentHomeSplash && (
        <div className="mt-9 flex items-center gap-2 text-[11px] font-semibold text-white/40 tracking-wider uppercase">
          <Volume2 size={13} className="text-white/50" />
          <span>Press OK or tap to enter</span>
        </div>
      )}
    </div>
  );
};
