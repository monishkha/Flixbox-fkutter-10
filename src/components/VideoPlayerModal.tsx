import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  ArrowLeft,
  Check,
  Layers,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scaling,
  Settings,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { getOttShimmerVars, OTT_PLATFORMS } from '../constants/platforms';
import {
  buildStreamProxyUrl,
  fetchStreamInfo,
  invalidatePlaybackCache,
  isBackendProxyUrl,
  isPlaybackFullyResolved,
  loadBackgroundPlaybackSources,
  loadSeriesDetail,
  normalizeLanguageDisplay,
  PlaybackCandidate,
  prefetchPlaybackCandidates,
  resolveBackendApiUrl,
  resolvePlaybackCandidates,
} from '../services/api';
import {
  FlixBoxPlayer,
  isAndroidNative,
  NativePlayerCandidate,
} from '../services/nativePlayer';
import { loadContinueWatching, saveContinueWatching } from '../services/storage';
import {
  CatalogItem,
  getTmdbId,
  imageUrl,
  isSeriesItem,
  parseCatalogItem,
  SeriesEpisode,
} from '../types/catalog';

const TRANSPARENT_VIDEO_POSTER =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const SPEED_OPTIONS = [
  { value: 0.5, label: '0.5x', tag: 'Slow' },
  { value: 0.75, label: '0.75x', tag: 'Slower' },
  { value: 1, label: '1x', tag: 'Normal' },
  { value: 1.25, label: '1.25x', tag: 'Fast' },
  { value: 1.5, label: '1.5x', tag: 'Faster' },
  { value: 1.75, label: '1.75x', tag: 'Faster' },
  { value: 2, label: '2x', tag: 'Max' },
] as const;

interface VideoPlayerModalProps {
  title: string;
  item: CatalogItem;
  platformId: string;
  season?: number;
  episode?: number;
  seriesEpisodes?: SeriesEpisode[];
  initialPositionMs?: number;
  directUrl?: string;
  directHeaders?: Record<string, string>;
  directFallbacks?: Array<{ url: string; headers?: Record<string, string> }>;
  isLive?: boolean;
  onProgressSaved?: () => void;
  onClose: () => void;
  onPlayNextEpisode?: (next: SeriesEpisode) => void;
}

type FitMode = 'contain' | 'cover' | 'fill';
type ActiveDrawer = 'none' | 'settings' | 'episodes';
type SettingsTab = 'source' | 'quality' | 'language';

interface QualityOption {
  index: number; // -1 = Auto
  label: string;
  height?: number;
}

interface TrackOption {
  index: number;
  label: string;
  lang?: string;
}

function cleanTrackLabel(
  rawName: string | undefined,
  rawLang: string | undefined,
  fallbackPrefix: string,
  index: number,
): string {
  const fromLang = rawLang ? normalizeLanguageDisplay(rawLang) : null;
  if (fromLang) return fromLang;
  const fromName = rawName ? normalizeLanguageDisplay(rawName) : null;
  if (fromName) return fromName;
  return `${fallbackPrefix} ${index + 1}`;
}

function formatTime(totalSec: number): string {
  if (!Number.isFinite(totalSec) || totalSec <= 0) return '00:00';
  const s = Math.floor(totalSec);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

function readMediaDurationSec(v: HTMLVideoElement | null): number {
  if (!v) return 0;
  if (Number.isFinite(v.duration) && v.duration > 0) {
    return v.duration;
  }
  try {
    if (v.seekable && v.seekable.length > 0) {
      const end = v.seekable.end(v.seekable.length - 1);
      if (Number.isFinite(end) && end > 30) {
        return end;
      }
    }
  } catch {
    // ignore seekable read error
  }
  return 0;
}

function candidateHasHindi(cand: PlaybackCandidate | undefined): boolean {
  if (!cand) return false;
  const langs = (cand.languages ?? []).map((l) => l.toLowerCase());
  if (langs.some((l) => l === 'hindi' || l.includes('hindi'))) return true;
  const meta = `${cand.label || ''} ${cand.quality || ''}`.toLowerCase();
  return (
    /\bdual[\s._-]*audio\b/.test(meta) ||
    /(?:^|[\s._/([\-|])(?:hindi|hin|hi-in)(?:$|[\s._/)\]\-|])/.test(meta)
  );
}

export const VideoPlayerModal: React.FC<VideoPlayerModalProps> = ({
  title,
  item,
  platformId,
  season,
  episode,
  seriesEpisodes = [],
  initialPositionMs = 0,
  directUrl,
  directHeaders,
  directFallbacks,
  isLive = false,
  onProgressSaved,
  onClose,
  onPlayNextEpisode,
}) => {
  const platform =
    OTT_PLATFORMS.find((p) => p.id === platformId) ?? OTT_PLATFORMS[0];
  const shimmerVars = getOttShimmerVars(platformId);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hideTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const lastTapRef = useRef<{ time: number; side: 'left' | 'right' }>({
    time: 0,
    side: 'left',
  });

  const [episodes, setEpisodes] = useState<SeriesEpisode[]>(seriesEpisodes);
  const [selectedDrawerSeason, setSelectedDrawerSeason] = useState<number>(
    season ?? 1,
  );
  const [resolving, setResolving] = useState(!directUrl);
  const [buffering, setBuffering] = useState(false);
  const [hasFirstFrame, setHasFirstFrame] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedPct, setBufferedPct] = useState(0);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [fitMode, setFitMode] = useState<FitMode>('contain');
  const [activeDrawer, setActiveDrawer] = useState<ActiveDrawer>('none');
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('source');
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [playbackRate, setPlaybackRate] = useState(1);
  const playbackRateRef = useRef(1);
  playbackRateRef.current = playbackRate;
  const volumeRef = useRef(1);
  volumeRef.current = volume;
  const autoMutedByPolicyRef = useRef(false);
  const audioProbeFailTriggeredRef = useRef(false);

  // Quality, Audio & Subtitle Track States
  const [qualityOptions, setQualityOptions] = useState<QualityOption[]>([
    { index: -1, label: 'Auto' },
  ]);
  const [selectedQuality, setSelectedQuality] = useState<number>(-1);
  const [detectedResolution, setDetectedResolution] = useState<string>('');
  const [audioTracks, setAudioTracks] = useState<TrackOption[]>([
    { index: 0, label: 'Default Audio' },
  ]);
  const [selectedAudio, setSelectedAudio] = useState<number>(0);
  const [selectedAudioLang, setSelectedAudioLang] = useState<string>('');
  const [bgSourcesLoading, setBgSourcesLoading] = useState(false);
  const [subtitleTracks, setSubtitleTracks] = useState<TrackOption[]>([]);
  const [selectedSubtitle, setSelectedSubtitle] = useState<number>(-1); // -1 = Off
  const [subtitleSize, setSubtitleSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [customVttUrl, setCustomVttUrl] = useState<string | null>(null);
  const [isPortraitViewport, setIsPortraitViewport] = useState(false);
  const [forceLandscape, setForceLandscape] = useState(true);
  const [candidates, setCandidates] = useState<PlaybackCandidate[]>([]);
  const [activeCandidateIdx, setActiveCandidateIdx] = useState(0);
  const candidatesRef = useRef<PlaybackCandidate[]>([]);
  const activeCandidateIdxRef = useRef(0);
  const stallTimerRef = useRef<number | null>(null);
  const midStallTimerRef = useRef<number | null>(null);
  const globalTimeoutRef = useRef<number | null>(null);
  const resolveAbortRef = useRef<AbortController | null>(null);
  const candidateStartedRef = useRef(false);
  const lastProgressSecRef = useRef(-1);
  const resumeTimeSecRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const nativeCleanupRef = useRef<(() => void) | null>(null);
  const bgResolvingRef = useRef(false);
  const bgLoadStartedRef = useRef(false);
  const pendingAutoAdvanceRef = useRef(false);
  const pendingAudioFixRef = useRef(false);
  const silentUrlsRef = useRef<Set<string>>(new Set());
  const triedEmbeddedAudioRef = useRef(false);
  const playedMsSinceAttachRef = useRef(0);
  const lastAudioTickMsRef = useRef(0);
  const playbackEpochRef = useRef(0);
  const attachSeqRef = useRef(0);
  const prefetchedNextRef = useRef<string | null>(null);
  const preferredAudioLangRef = useRef<string>('');
  preferredAudioLangRef.current = selectedAudioLang;
  const compatActiveRef = useRef(false);
  const compatOffsetSecRef = useRef(0);
  const compatDurationSecRef = useRef(0);
  const compatAudioIdxRef = useRef(0);
  const compatAudioOffsetMsRef = useRef(0);
  const compatVTranscodeRef = useRef(false);
  const compatTriedVTranscodeRef = useRef(false);
  const compatCopyRetriedRef = useRef(false);
  const midStallRetriesRef = useRef(0);
  const scrubTimerRef = useRef<number | null>(null);
  const isScrubbingRef = useRef(false);
  const pendingScrubSecRef = useRef<number | null>(null);
  const scrubberTrackRef = useRef<HTMLDivElement | null>(null);
  const [isScrubbingUi, setIsScrubbingUi] = useState(false);
  const [scrubPreviewSec, setScrubPreviewSec] = useState<number | null>(null);
  const bgStreamInfoAbortRef = useRef<AbortController | null>(null);
  const bgStreamInfoTimerRef = useRef<number | null>(null);
  const bgAutoFetchTimerRef = useRef<number | null>(null);
  const sourceLockedRef = useRef(false);
  const initialSeekDoneRef = useRef(false);
  const initialSeekInFlightRef = useRef(false);
  const resumeTimerRef = useRef<number | null>(null);
  const settingsBtnRef = useRef<HTMLButtonElement | null>(null);
  const episodesBtnRef = useRef<HTMLButtonElement | null>(null);
  const seekVerifyTimerRef = useRef<number | null>(null);
  const pendingSeekTargetRef = useRef<number | null>(null);
  const rapidSeekTargetRef = useRef<number | null>(null);
  const rapidSeekDeltaRef = useRef<number>(0);
  const rapidSeekResetTimerRef = useRef<number | null>(null);
  const audioAutoFixedRef = useRef(false);
  const freshReloadTriedRef = useRef(false);
  const initPlaybackFreshRef = useRef<() => void>(() => {});
  const fallbackRuntimeSecRef = useRef(0);
  const lastOutBufferSeekAtRef = useRef(0);
  const autoHindiSwitchedRef = useRef<Set<string>>(new Set());
  const userPickedAudioRef = useRef(false);
  const durationProbeRequestedRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMsg(null), 1600);
  }, []);

  const onProgressSavedRef = useRef(onProgressSaved);
  onProgressSavedRef.current = onProgressSaved;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onPlayNextEpisodeRef = useRef(onPlayNextEpisode);
  onPlayNextEpisodeRef.current = onPlayNextEpisode;
  const seriesDetailLoadedRef = useRef(false);

  // Load embedded / series episodes automatically if missing so Next EP works always
  useEffect(() => {
    if (seriesEpisodes.length > 0) {
      setEpisodes(seriesEpisodes);
      return;
    }
    if (isSeriesItem(item) && !seriesDetailLoadedRef.current) {
      seriesDetailLoadedRef.current = true;
      loadSeriesDetail(item)
        .then((res) => {
          if (res.episodes.length > 0) setEpisodes(res.episodes);
        })
        .catch(() => {});
    }
  }, [item, seriesEpisodes]);

  useEffect(() => {
    if (season !== undefined) setSelectedDrawerSeason(season);
  }, [season]);

  // Auto-enter fullscreen + landscape orientation right when playback starts
  useEffect(() => {
    const checkViewport = () => {
      setIsPortraitViewport(window.innerHeight > window.innerWidth);
    };
    checkViewport();
    window.addEventListener('resize', checkViewport);

    const enterLandscape = async () => {
      try {
        if (containerRef.current && !document.fullscreenElement) {
          await containerRef.current.requestFullscreen?.();
        }
      } catch {
        // Browser may require gesture on some environments; handled by CSS rotation fallback.
      }
      try {
        const ori = screen.orientation as unknown as {
          lock?: (mode: string) => Promise<void>;
        };
        await ori?.lock?.('landscape');
      } catch {
        // Orientation lock supported on mobile browsers / PWAs; portrait CSS stage handles the rest.
      }
    };
    void enterLandscape();

    return () => {
      window.removeEventListener('resize', checkViewport);
      try {
        const ori = screen.orientation as unknown as { unlock?: () => void };
        ori?.unlock?.();
      } catch {
        // ignore
      }
      if (document.fullscreenElement) {
        document.exitFullscreen?.().catch(() => {});
      }
    };
  }, []);

  const activeSeason = isSeriesItem(item) ? (season ?? 1) : season;
  const activeEpisode = isSeriesItem(item) ? (episode ?? 1) : episode;

  const currentEpisodeMeta = useMemo(() => {
    if (activeSeason === undefined || activeEpisode === undefined) return null;
    return (
      episodes.find(
        (e) => e.season === activeSeason && e.episode === activeEpisode,
      ) ?? null
    );
  }, [episodes, activeEpisode, activeSeason]);

  const fallbackRuntimeSec = useMemo(() => {
    // 1. Backend-resolved canonical TMDB runtimeSec on active or any candidate
    const candDur =
      candidates[activeCandidateIdx]?.runtimeSec ??
      candidates.find((c) => (c.runtimeSec ?? 0) > 30)?.runtimeSec ??
      0;
    if (Number.isFinite(candDur) && candDur > 30) return candDur;

    // 2. Episode metadata durationMin (series)
    const epMin = Number(currentEpisodeMeta?.durationMin ?? 0);
    if (Number.isFinite(epMin) && epMin > 1) return epMin * 60;

    // 3. Item raw runtime / duration fields
    const raw = item.raw as Record<string, unknown> | undefined;
    const vals = [
      raw?.runtime,
      raw?.duration,
      raw?.runtime_minutes,
      raw?.runtimeMinutes,
    ];
    for (const v of vals) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        return v <= 420 ? v * 60 : v;
      }
      if (typeof v === 'string') {
        const n = Number(v.replace(/[^0-9.]/g, ''));
        if (Number.isFinite(n) && n > 0) {
          return n <= 420 ? n * 60 : n;
        }
      }
    }

    // 4. Saved Continue Watching durationMs for this title/episode
    try {
      const tmdbId = getTmdbId(item);
      const saved = loadContinueWatching().find(
        (c) =>
          c.id === tmdbId &&
          (activeSeason === undefined || c.season === activeSeason) &&
          (activeEpisode === undefined || c.episode === activeEpisode) &&
          Number.isFinite(c.durationMs) &&
          c.durationMs > 30000,
      );
      if (saved) return Math.round(saved.durationMs / 1000);
    } catch {
      // ignore
    }

    return 0;
  }, [item, currentEpisodeMeta, candidates, activeCandidateIdx, activeSeason, activeEpisode]);
  fallbackRuntimeSecRef.current = fallbackRuntimeSec;

  useEffect(() => {
    if (fallbackRuntimeSec > 30) {
      if (compatDurationSecRef.current <= 0) {
        compatDurationSecRef.current = fallbackRuntimeSec;
      }
      setDuration((prev) => (prev > 30 ? prev : fallbackRuntimeSec));
    }
  }, [fallbackRuntimeSec]);

  const nextEpisode = useMemo(() => {
    if (!isSeriesItem(item) || activeSeason === undefined || activeEpisode === undefined) {
      return null;
    }
    const sorted = [...episodes].sort((a, b) =>
      a.season !== b.season ? a.season - b.season : a.episode - b.episode,
    );
    if (sorted.length > 0) {
      const idx = sorted.findIndex(
        (e) => e.season === activeSeason && e.episode === activeEpisode,
      );
      if (idx >= 0 && idx + 1 < sorted.length) {
        return sorted[idx + 1];
      }
      if (idx === -1) {
        const after = sorted.find(
          (e) =>
            e.season > activeSeason ||
            (e.season === activeSeason && e.episode > activeEpisode),
        );
        if (after) return after;
      }
      const totalEps = Number(item.raw?.number_of_episodes ?? 0);
      if (
        Number.isFinite(totalEps) &&
        totalEps > activeEpisode &&
        sorted.length < totalEps
      ) {
        return {
          season: activeSeason,
          episode: activeEpisode + 1,
          title: `Episode ${activeEpisode + 1}`,
          overview: '',
          thumbnail: '',
        };
      }
      if (idx >= 0 && idx + 1 >= sorted.length) {
        return null;
      }
    }
    return {
      season: activeSeason,
      episode: activeEpisode + 1,
      title: `Episode ${activeEpisode + 1}`,
      overview: '',
      thumbnail: '',
    };
  }, [item, activeSeason, activeEpisode, episodes]);

  const isCompatEligibleUrl = useCallback(
    (u: string) => u.startsWith('http') || isBackendProxyUrl(u),
    [],
  );

  const seasonNumbers = useMemo(() => {
    const set = new Set(episodes.map((e) => e.season));
    return Array.from(set).sort((a, b) => a - b);
  }, [episodes]);

  const drawerEpisodes = useMemo(
    () =>
      episodes
        .filter((e) => e.season === selectedDrawerSeason)
        .sort((a, b) => a.episode - b.episode),
    [episodes, selectedDrawerSeason],
  );

  const persistProgress = useCallback((notifyParent = false) => {
    if (isLive) return;
    const video = videoRef.current;
    if (!video) return;
    const effCurrent = compatActiveRef.current
      ? compatOffsetSecRef.current + (video.currentTime || 0)
      : video.currentTime || 0;
    const effDuration =
      compatActiveRef.current && compatDurationSecRef.current > 0
        ? compatDurationSecRef.current
        : video.duration || 0;
    const posMs = Math.floor(effCurrent * 1000);
    const durMs = Math.floor(effDuration * 1000);
    if (posMs <= 3000) return;
    const tmdbId = getTmdbId(item);
    const currentIsSeries = isSeriesItem(item);
    const existing = loadContinueWatching().filter(
      (c) =>
        !(
          c.platformId === platformId &&
          c.id === tmdbId &&
          isSeriesItem(parseCatalogItem(c.item)) === currentIsSeries
        ),
    );
    existing.unshift({
      id: tmdbId,
      platformId,
      positionMs: posMs,
      durationMs: Number.isFinite(durMs) ? durMs : 0,
      season: activeSeason,
      episode: activeEpisode,
      updatedAt: Date.now(),
      item,
    });
    saveContinueWatching(existing.slice(0, 20));
    if (notifyParent) {
      onProgressSavedRef.current?.();
    }
  }, [isLive, item, platformId, activeSeason, activeEpisode]);

  const clearGlobalTimeout = useCallback(() => {
    if (globalTimeoutRef.current) {
      window.clearTimeout(globalTimeoutRef.current);
      globalTimeoutRef.current = null;
    }
  }, []);

  const clearMidStallTimer = useCallback(() => {
    if (midStallTimerRef.current) {
      window.clearTimeout(midStallTimerRef.current);
      midStallTimerRef.current = null;
    }
  }, []);

  const startMidStallTimer = useCallback(
    (epoch: number) => {
      if (midStallTimerRef.current || isLive) return;
      const vStart = videoRef.current;
      const getBufferedEndNear = (vid: HTMLVideoElement | null, pos: number): number => {
        if (!vid || !vid.buffered || vid.buffered.length === 0) return -1;
        const localPos = compatActiveRef.current
          ? Math.max(0, pos - compatOffsetSecRef.current)
          : pos;
        let bestEnd = -1;
        for (let i = 0; i < vid.buffered.length; i++) {
          const bStart = vid.buffered.start(i);
          const bEnd = vid.buffered.end(i);
          if (localPos >= bStart - 2 && localPos <= bEnd + 2 && bEnd > bestEnd) {
            bestEnd = bEnd;
          }
        }
        return bestEnd;
      };
      const startPos = vStart
        ? compatActiveRef.current
          ? compatOffsetSecRef.current + (vStart.currentTime || 0)
          : vStart.currentTime || 0
        : 0;
      const initialBufferedEnd = getBufferedEndNear(vStart, startPos);
      const waitMs = vStart?.seeking || pendingSeekTargetRef.current !== null ? 11000 : 9000;

      midStallTimerRef.current = window.setTimeout(() => {
        midStallTimerRef.current = null;
        if (unmountedRef.current || playbackEpochRef.current !== epoch) return;
        const v = videoRef.current;
        if (!v || v.paused || v.ended) return;

        const curPos = Math.max(
          0,
          Math.floor(
            pendingSeekTargetRef.current ??
              (compatActiveRef.current
                ? compatOffsetSecRef.current + (v.currentTime || 0)
                : v.currentTime || 0),
          ),
        );

        // If data IS actively arriving into <video>.buffered (e.g. mid-movie seek on mobile network),
        // don't kill the download — give it another window to finish buffering!
        const latestBufferedEnd = getBufferedEndNear(v, curPos);
        if (latestBufferedEnd > initialBufferedEnd + 0.4) {
          startMidStallTimer(epoch);
          return;
        }

        const attempt = ++midStallRetriesRef.current;
        const activeIdx = activeCandidateIdxRef.current;
        const activeCand = candidatesRef.current[activeIdx];

        // 1. HLS mid-playback stall recovery (e.g. MX Player / CloudStream / AIOStreams m3u8 stuck on Buffering...)
        if (hlsRef.current) {
          if (attempt === 1) {
            try {
              if (Number.isFinite(v.duration) && curPos + 0.25 < v.duration) {
                v.currentTime = curPos + 0.15;
              }
              hlsRef.current.startLoad(curPos > 0 ? curPos : -1);
              v.play().catch(() => {});
            } catch {
              // ignore
            }
            startMidStallTimer(epoch);
            return;
          }
          if (attempt === 2) {
            try {
              hlsRef.current.recoverMediaError();
              hlsRef.current.startLoad(curPos > 0 ? curPos : -1);
              v.play().catch(() => {});
            } catch {
              // ignore
            }
            showToast('Reconnecting stream…');
            startMidStallTimer(epoch);
            return;
          }
          if (curPos > 2) resumeTimeSecRef.current = curPos;
          if (activeIdx + 1 < candidatesRef.current.length) {
            showToast(curPos > 2 ? `Switching source at ${formatTime(curPos)}…` : 'Switching source…');
            attachStreamRef.current(activeIdx + 1);
            return;
          }
          if (!directUrl && !freshReloadTriedRef.current) {
            freshReloadTriedRef.current = true;
            showToast(curPos > 2 ? `Refreshing stream at ${formatTime(curPos)}…` : 'Refreshing stream…');
            invalidatePlaybackCache(item, activeSeason, activeEpisode);
            initPlaybackFreshRef.current();
            return;
          }
          return;
        }

        // 2. Native / Compat MP4/MKV mid-playback stall recovery
        if (attempt === 1) {
          if (compatActiveRef.current && activeCand) {
            showToast('Reconnecting stream…');
            attachStreamRef.current(activeIdx, {
              forceCompat: true,
              startSec: curPos,
              audioIdx: compatAudioIdxRef.current,
              vtranscode: compatVTranscodeRef.current,
              skipProbe: true,
            });
            return;
          }
          // On native MP4 (e.g. Streamtape), nudge the Range request gently first instead of
          // permanently trapping the entire movie in FFmpeg compat mode!
          try {
            const nudgeTarget =
              Number.isFinite(v.duration) && curPos + 0.2 < v.duration ? curPos + 0.05 : curPos;
            v.currentTime = nudgeTarget;
            v.play().catch(() => {});
            startMidStallTimer(epoch);
            return;
          } catch {
            // fall through to compat fallback
          }
        }

        if (attempt === 2 && !compatActiveRef.current && activeCand && isCompatEligibleUrl(activeCand.directUrl || activeCand.url)) {
          showToast('Optimizing stream…');
          attachStreamRef.current(activeIdx, {
            forceCompat: true,
            startSec: curPos,
            audioIdx: compatAudioIdxRef.current,
            vtranscode: false,
            skipProbe: true,
          });
          return;
        }

        if (curPos > 2) resumeTimeSecRef.current = curPos;
        if (activeIdx + 1 < candidatesRef.current.length) {
          showToast(curPos > 2 ? `Switching source at ${formatTime(curPos)}…` : 'Switching source…');
          attachStreamRef.current(activeIdx + 1);
          return;
        }
        if (!directUrl && !freshReloadTriedRef.current) {
          freshReloadTriedRef.current = true;
          showToast(curPos > 2 ? `Refreshing stream at ${formatTime(curPos)}…` : 'Refreshing stream…');
          invalidatePlaybackCache(item, activeSeason, activeEpisode);
          initPlaybackFreshRef.current();
        }
      }, waitMs);
    },
    [activeEpisode, activeSeason, directUrl, isCompatEligibleUrl, isLive, item, showToast],
  );

  const cleanupHls = useCallback(() => {
    if (stallTimerRef.current) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (bgAutoFetchTimerRef.current) {
      window.clearTimeout(bgAutoFetchTimerRef.current);
      bgAutoFetchTimerRef.current = null;
    }
    if (seekVerifyTimerRef.current) {
      window.clearTimeout(seekVerifyTimerRef.current);
      seekVerifyTimerRef.current = null;
    }
    if (rapidSeekResetTimerRef.current) {
      window.clearTimeout(rapidSeekResetTimerRef.current);
      rapidSeekResetTimerRef.current = null;
    }
    rapidSeekTargetRef.current = null;
    rapidSeekDeltaRef.current = 0;
    pendingSeekTargetRef.current = null;
    if (bgStreamInfoTimerRef.current) {
      window.clearTimeout(bgStreamInfoTimerRef.current);
      bgStreamInfoTimerRef.current = null;
    }
    if (bgStreamInfoAbortRef.current) {
      bgStreamInfoAbortRef.current.abort();
      bgStreamInfoAbortRef.current = null;
    }
    clearMidStallTimer();
    if (nativeCleanupRef.current) {
      nativeCleanupRef.current();
      nativeCleanupRef.current = null;
    }
    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }
  }, [clearMidStallTimer]);

  const scheduleHide = useCallback(() => {
    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    setControlsVisible(true);
    hideTimerRef.current = window.setTimeout(() => {
      if (
        videoRef.current &&
        !videoRef.current.paused &&
        activeDrawer === 'none'
      ) {
        setControlsVisible(false);
        setVolumeOpen(false);
      }
    }, 3600);
  }, [activeDrawer]);

  const attachStreamRef = useRef<
    (
      idx: number,
      compatOverride?: {
        forceCompat?: boolean;
        startSec?: number;
        audioIdx?: number;
        vtranscode?: boolean;
        skipProbe?: boolean;
      },
    ) => void
  >(() => {});
  const triggerBgLoadRef = useRef<() => void>(() => {});

  const startGlobalTimeout = useCallback(
    (epoch: number) => {
      if (globalTimeoutRef.current) return;
      globalTimeoutRef.current = window.setTimeout(() => {
        globalTimeoutRef.current = null;
        if (unmountedRef.current || playbackEpochRef.current !== epoch) return;
        playbackEpochRef.current += 1;
        resolveAbortRef.current?.abort();
        resolveAbortRef.current = null;
        cleanupHls();
        const v = videoRef.current;
        if (v) {
          v.pause();
          v.removeAttribute('src');
          v.load();
        }
        bgResolvingRef.current = false;
        pendingAutoAdvanceRef.current = false;
        setBgSourcesLoading(false);
        setResolving(false);
        setBuffering(false);
        setPlaying(false);
        setError('Stream timed out while buffering. Please retry.');
      }, 75000);
    },
    [cleanupHls],
  );

  const tryNextCandidate = useCallback(
    (reason: string, skipDirectUrl?: string) => {
      if (unmountedRef.current) return;
      const list = candidatesRef.current;
      let nextIdx = activeCandidateIdxRef.current + 1;
      if (skipDirectUrl) {
        while (nextIdx < list.length && list[nextIdx]?.directUrl === skipDirectUrl) {
          nextIdx += 1;
        }
      }
      if (nextIdx < list.length) {
        attachStreamRef.current(nextIdx);
      } else if (bgResolvingRef.current && bgLoadStartedRef.current) {
        cleanupHls();
        pendingAutoAdvanceRef.current = true;
        setError(null);
        setBuffering(true);
      } else if (
        bgResolvingRef.current &&
        !bgLoadStartedRef.current &&
        !directUrl &&
        !isPlaybackFullyResolved(item, activeSeason, activeEpisode)
      ) {
        cleanupHls();
        pendingAutoAdvanceRef.current = true;
        setError(null);
        setBuffering(true);
        triggerBgLoadRef.current();
      } else {
        clearGlobalTimeout();
        cleanupHls();
        setBuffering(false);
        setError(reason || 'Unable to play this stream right now.');
      }
    },
    [activeEpisode, activeSeason, cleanupHls, clearGlobalTimeout, directUrl, item],
  );

  const attachCandidateAt = useCallback(
    (
      idx: number,
      compatOverride?: {
        forceCompat?: boolean;
        startSec?: number;
        audioIdx?: number;
        audioOffsetMs?: number;
        vtranscode?: boolean;
        skipProbe?: boolean;
      },
    ) => {
      const video = videoRef.current;
      const list = candidatesRef.current;
      const candidate = list[idx];
      if (!video || !candidate) return;

      const epochAtAttach = playbackEpochRef.current;
      const seqAtAttach = ++attachSeqRef.current;
      cleanupHls();
      startGlobalTimeout(epochAtAttach);
      const isCompatSeekOfSame = Boolean(compatOverride?.forceCompat && compatOverride?.skipProbe);
      if (!isCompatSeekOfSame) {
        sourceLockedRef.current = false;
        audioAutoFixedRef.current = false;
        compatCopyRetriedRef.current = false;
        midStallRetriesRef.current = 0;
        setHasFirstFrame(false);
      }
      candidateStartedRef.current = isCompatSeekOfSame;
      lastProgressSecRef.current = -1;
      playedMsSinceAttachRef.current = 0;
      lastAudioTickMsRef.current = 0;
      activeCandidateIdxRef.current = idx;
      setActiveCandidateIdx(idx);
      setError(null);
      setBuffering(true);
      setQualityOptions([{ index: -1, label: 'Auto' }]);
      setSelectedQuality(-1);
      if (candidate.runtimeSec && candidate.runtimeSec > 30 && compatDurationSecRef.current <= 0) {
        compatDurationSecRef.current = candidate.runtimeSec;
        setDuration((prev) => (prev > 30 ? prev : candidate.runtimeSec!));
      }
      if (!compatOverride?.skipProbe) {
        compatActiveRef.current = Boolean(candidate.isAudioFixed || compatOverride?.forceCompat);
        compatOffsetSecRef.current = Math.max(0, Math.floor(compatOverride?.startSec ?? 0));
        // Keep known valid duration (> 30s) across source switches on the same title so slider never resets to 00:00
        if (!compatOverride?.forceCompat && compatDurationSecRef.current <= 30) {
          compatDurationSecRef.current = fallbackRuntimeSecRef.current > 30 ? fallbackRuntimeSecRef.current : 0;
        }
        compatAudioIdxRef.current = compatOverride?.audioIdx ?? 0;
        compatVTranscodeRef.current = Boolean(compatOverride?.vtranscode);
        compatTriedVTranscodeRef.current = false;
        setAudioTracks([{ index: 0, label: 'Default' }]);
        setSelectedAudio(0);
      } else {
        compatActiveRef.current = Boolean(compatOverride?.forceCompat);
        compatOffsetSecRef.current = Math.max(0, Math.floor(compatOverride?.startSec ?? 0));
        if (compatOverride?.audioIdx !== undefined) {
          compatAudioIdxRef.current = compatOverride.audioIdx;
        }
        if (compatOverride?.vtranscode !== undefined) {
          compatVTranscodeRef.current = compatOverride.vtranscode;
        }
      }
      if (candidate.languages.length > 0) {
        const curLang = preferredAudioLangRef.current;
        const hasCur =
          curLang &&
          candidate.languages.some((l) => l.toLowerCase() === curLang.toLowerCase());
        if (!hasCur) {
          setSelectedAudioLang(candidate.languages[0]);
        }
      }
      setSubtitleTracks(
        (candidate.subtitles ?? []).map((s, sIdx) => ({
          index: sIdx,
          label: s.lang,
          lang: s.lang,
        })),
      );
      setSelectedSubtitle(-1);
      setDetectedResolution(candidate.label || candidate.quality || '');

      const rawUrl = candidate.url;
      const looksLikeHls =
        !compatOverride?.forceCompat &&
        (candidate.isHls ||
          rawUrl.toLowerCase().includes('.m3u8') ||
          rawUrl.toLowerCase().includes('mpegurl'));

      audioProbeFailTriggeredRef.current = false;

      const clearWatchdog = () => {
        if (stallTimerRef.current) {
          window.clearTimeout(stallTimerRef.current);
          stallTimerRef.current = null;
        }
      };

      const getPendingResumeSec = (): number => {
        if (compatActiveRef.current || isLive) return 0;
        const resumeAt = resumeTimeSecRef.current;
        if (resumeAt !== null && resumeAt > 2) return resumeAt;
        if (!initialSeekDoneRef.current && initialPositionMs > 3000) {
          return initialPositionMs / 1000;
        }
        return 0;
      };

      const seekInitialIfNeeded = (): number => {
        if (compatActiveRef.current) return 0;
        const resumeAt = resumeTimeSecRef.current;
        if (resumeAt !== null && resumeAt > 1) {
          resumeTimeSecRef.current = null;
          initialSeekDoneRef.current = true;
          if (!Number.isFinite(video.duration) || resumeAt < video.duration - 2) {
            video.currentTime = resumeAt;
            return resumeAt;
          }
          return 0;
        }
        if (!initialSeekDoneRef.current && !isLive && initialPositionMs > 3000) {
          initialSeekDoneRef.current = true;
          const targetSec = initialPositionMs / 1000;
          if (!Number.isFinite(video.duration) || targetSec < video.duration - 3) {
            video.currentTime = targetSec;
            return targetSec;
          }
        } else {
          initialSeekDoneRef.current = true;
        }
        return 0;
      };

      const startPlayback = () => {
        autoMutedByPolicyRef.current = false;
        video.muted = false;
        video.volume = volumeRef.current > 0 ? volumeRef.current : 1;
        setMuted(false);
        video.playbackRate = playbackRateRef.current;
        video.play().catch((err: unknown) => {
          const name =
            err && typeof err === 'object' && 'name' in err
              ? String((err as { name: string }).name)
              : '';
          if (name === 'NotAllowedError') {
            autoMutedByPolicyRef.current = true;
            video.muted = true;
            setMuted(true);
            video.play().catch(() => {});
          }
        });
      };

      const scheduleCompatStreamInfo = (
        targetInfoUrl: string,
        targetInfoHeaders?: Record<string, unknown>,
      ) => {
        // Zero-server-load rule: ONLY probe stream-info when already running in compat mode;
        // never run server-side ffprobe or auto-restart direct CDN playback into server FFmpeg.
        if (!compatActiveRef.current) return;
        if (!isCompatEligibleUrl(targetInfoUrl)) return;
        if (compatDurationSecRef.current > 30 && audioTracks.length > 1) return;
        if (bgStreamInfoTimerRef.current) {
          window.clearTimeout(bgStreamInfoTimerRef.current);
          bgStreamInfoTimerRef.current = null;
        }
        const runFetchInfo = () => {
          bgStreamInfoTimerRef.current = null;
          if (
            unmountedRef.current ||
            playbackEpochRef.current !== epochAtAttach ||
            !compatActiveRef.current
          ) {
            return;
          }
          if (!sourceLockedRef.current) {
            bgStreamInfoTimerRef.current = window.setTimeout(runFetchInfo, 1200);
            return;
          }
          bgStreamInfoAbortRef.current?.abort();
          const infoCtrl = new AbortController();
          bgStreamInfoAbortRef.current = infoCtrl;
          void fetchStreamInfo(targetInfoUrl, targetInfoHeaders, infoCtrl.signal)
            .then((info) => {
              if (!info || infoCtrl.signal.aborted || playbackEpochRef.current !== epochAtAttach) return;
              if (info.durationSec > 30) {
                compatDurationSecRef.current = info.durationSec;
                setDuration(info.durationSec);
              }
              if (info.audioTracks.length > 0) {
                const mappedTracks = info.audioTracks.map((tr) => ({
                  index: tr.index,
                  label: cleanTrackLabel(tr.title, tr.lang, 'Audio', tr.index),
                  lang: tr.lang,
                }));
                setAudioTracks(mappedTracks);
              }
            })
            .catch(() => {});
        };
        bgStreamInfoTimerRef.current = window.setTimeout(runFetchInfo, 2500);
      };

      const recoverPlaybackFailure = (reason: string, preservePosSec = 0) => {
        if (unmountedRef.current || playbackEpochRef.current !== epochAtAttach) return;
        const safePos = !isLive && Number.isFinite(preservePosSec) && preservePosSec > 2
          ? Math.floor(preservePosSec)
          : 0;
        if (safePos > 0) {
          resumeTimeSecRef.current = safePos;
        }
        // 1. Try next alternate candidate in list (works both before frame #1 AND on mid-movie seek/expired-link error!)
        if (activeCandidateIdxRef.current + 1 < candidatesRef.current.length) {
          if (safePos > 0) {
            showToast(`Switching source at ${formatTime(safePos)}…`);
          }
          tryNextCandidate(reason, candidate.directUrl);
          return;
        }
        // 2. If all candidates failed (e.g. CDN token expired 45 mins into movie or stale cached link),
        // bust cache and silently re-fetch fresh links once while preserving exact timestamp!
        if (!directUrl && !freshReloadTriedRef.current) {
          freshReloadTriedRef.current = true;
          if (safePos > 0) {
            showToast(`Refreshing stream at ${formatTime(safePos)}…`);
          }
          invalidatePlaybackCache(item, activeSeason, activeEpisode);
          initPlaybackFreshRef.current();
          return;
        }
        clearGlobalTimeout();
        setBuffering(false);
        setError(reason);
      };

      // Pre-first-frame watchdog: if a source hangs before actually rendering frame #1
      // (including 4K/HEVC streams that fire loadedmetadata but never decode a video frame),
      // automatically recover via compat or next candidate instead of hanging forever!
      const startWatchdog = (ms: number, onTimeoutOverride?: () => void) => {
        clearWatchdog();
        stallTimerRef.current = window.setTimeout(() => {
          stallTimerRef.current = null;
          if (
            unmountedRef.current ||
            playbackEpochRef.current !== epochAtAttach ||
            attachSeqRef.current !== seqAtAttach ||
            sourceLockedRef.current
          ) {
            return;
          }
          if (onTimeoutOverride) {
            onTimeoutOverride();
            return;
          }
          const curLivePos = Math.max(
            0,
            Math.floor(
              pendingSeekTargetRef.current ??
                resumeTimeSecRef.current ??
                (compatActiveRef.current ? compatOffsetSecRef.current : 0),
            ),
          );
          recoverPlaybackFailure('Stream timed out before starting. Please retry.', curLivePos);
        }, ms);
      };

      if (looksLikeHls && Hls.isSupported()) {
        startWatchdog(9000);
        const hlsStartPos =
          !isLive && !initialSeekDoneRef.current && initialPositionMs > 3000
            ? Math.floor(initialPositionMs / 1000)
            : resumeTimeSecRef.current && resumeTimeSecRef.current > 1
              ? Math.floor(resumeTimeSecRef.current)
              : -1;
        if (hlsStartPos > 0) {
          initialSeekDoneRef.current = true;
          resumeTimeSecRef.current = null;
        }
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          startPosition: hlsStartPos,
          startLevel: -1,
          testBandwidth: false,
          startFragPrefetch: true,
          progressive: true,
          abrEwmaDefaultEstimate: 2_500_000,
          liveSyncDurationCount: 3,
          liveMaxLatencyDurationCount: 10,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          highBufferWatchdogPeriod: 1,
          maxBufferHole: 0.5,
          nudgeOffset: 0.2,
          nudgeMaxRetry: 5,
          maxAudioFramesDrift: 1,
          stretchShortVideoTrack: true,
          forceKeyFrameOnDiscontinuity: true,
          backBufferLength: 20,
          manifestLoadingTimeOut: isLive ? 10000 : 9000,
          manifestLoadingMaxRetry: 2,
          manifestLoadingRetryDelay: 250,
          levelLoadingTimeOut: isLive ? 10000 : 9000,
          levelLoadingMaxRetry: 2,
          levelLoadingRetryDelay: 250,
          fragLoadingTimeOut: isLive ? 12000 : 10000,
          fragLoadingMaxRetry: 3,
          fragLoadingRetryDelay: 250,
          xhrSetup: (xhr, reqUrl) => {
            if (isBackendProxyUrl(reqUrl) || reqUrl.includes('/api/cloudstream/')) {
              xhr.withCredentials = true;
            }
          },
        });
        hlsRef.current = hls;
        let currentHlsUrl = resolveBackendApiUrl(rawUrl);
        let triedHlsProxy = isBackendProxyUrl(currentHlsUrl);
        hls.loadSource(currentHlsUrl);
        hls.attachMedia(video);

        let recoveredMedia = false;

        hls.on(Hls.Events.MANIFEST_PARSED, (_evt, data) => {
          if (playbackEpochRef.current !== epochAtAttach) return;
          if (data.levels && data.levels.length > 0) {
            const levels: QualityOption[] = [{ index: -1, label: 'Auto' }];
            const seenHeights = new Set<number>();
            data.levels.forEach((lvl, lvlIdx) => {
              const h = lvl.height || 0;
              if (h > 0 && !seenHeights.has(h)) {
                seenHeights.add(h);
                const qText =
                  h >= 2160
                    ? '2160p (4K)'
                    : h >= 1440
                      ? '1440p'
                      : h >= 1080
                        ? '1080p'
                        : `${h}p`;
                levels.push({
                  index: lvlIdx,
                  height: h,
                  label: qText,
                });
              }
            });
            setQualityOptions(levels);
          }
          if (hls.audioTracks && hls.audioTracks.length > 0) {
            const mapped = hls.audioTracks.map((t, aIdx) => ({
              index: aIdx,
              label: cleanTrackLabel(t.name, t.lang, 'Audio', aIdx),
              lang: t.lang,
            }));
            setAudioTracks(mapped);
            const targetLang = (preferredAudioLangRef.current || '').trim().toLowerCase();
            const preferredIdx = targetLang
              ? mapped.findIndex((t) =>
                  `${t.label} ${t.lang ?? ''}`.toLowerCase().includes(targetLang),
                )
              : mapped.findIndex((t) =>
                  /\b(hindi|hin|hi)\b/i.test(`${t.label} ${t.lang ?? ''}`),
                );
            const chosenAudioIdx =
              preferredIdx >= 0
                ? preferredIdx
                : hls.audioTrack >= 0 && hls.audioTrack < mapped.length
                  ? hls.audioTrack
                  : 0;
            hls.audioTrack = chosenAudioIdx;
            setSelectedAudio(chosenAudioIdx);
            if (mapped[chosenAudioIdx] && /\b(hindi|hin)\b/i.test(mapped[chosenAudioIdx].label)) {
              setSelectedAudioLang(mapped[chosenAudioIdx].label);
            }
          }
          if (hls.subtitleTracks && hls.subtitleTracks.length > 0) {
            setSubtitleTracks(
              hls.subtitleTracks.map((t, sIdx) => ({
                index: sIdx,
                label: cleanTrackLabel(t.name, t.lang, 'Subtitle', sIdx),
                lang: t.lang,
              })),
            );
          }
          seekInitialIfNeeded();
          startPlayback();
        });

        hls.on(Hls.Events.LEVEL_LOADED, (_evt, data) => {
          if (playbackEpochRef.current !== epochAtAttach) return;
          const totalDur = Number(data?.details?.totalduration ?? 0);
          if (Number.isFinite(totalDur) && totalDur > 30) {
            compatDurationSecRef.current = totalDur;
            setDuration((prev) => (prev > 30 ? prev : totalDur));
          } else {
            const mediaDur = readMediaDurationSec(video);
            if (mediaDur > 30) {
              compatDurationSecRef.current = mediaDur;
              setDuration((prev) => (prev > 30 ? prev : mediaDur));
            }
          }
        });

        hls.on(Hls.Events.FRAG_BUFFERED, () => {
          if (playbackEpochRef.current !== epochAtAttach) return;
          if (video.paused && !unmountedRef.current) {
            startPlayback();
          }
        });

        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => {
          if (hls.audioTracks.length > 0) {
            const mapped = hls.audioTracks.map((t, aIdx) => ({
              index: aIdx,
              label: cleanTrackLabel(t.name, t.lang, 'Audio', aIdx),
              lang: t.lang,
            }));
            setAudioTracks(mapped);
            const targetLang = (preferredAudioLangRef.current || '').trim().toLowerCase();
            const hindiOrPrefIdx = targetLang
              ? mapped.findIndex((t) =>
                  `${t.label} ${t.lang ?? ''}`.toLowerCase().includes(targetLang),
                )
              : mapped.findIndex((t) =>
                  /\b(hindi|hin|hi)\b/i.test(`${t.label} ${t.lang ?? ''}`),
                );
            if (hindiOrPrefIdx >= 0 && hls.audioTrack !== hindiOrPrefIdx) {
              hls.audioTrack = hindiOrPrefIdx;
              setSelectedAudio(hindiOrPrefIdx);
              if (/\b(hindi|hin)\b/i.test(mapped[hindiOrPrefIdx].label)) {
                setSelectedAudioLang(mapped[hindiOrPrefIdx].label);
              }
            } else if (hls.audioTrack < 0 || hls.audioTrack >= mapped.length) {
              hls.audioTrack = 0;
              setSelectedAudio(0);
            }
          }
        });

        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
          if (hls.subtitleTracks.length > 0) {
            setSubtitleTracks(
              hls.subtitleTracks.map((t, sIdx) => ({
                index: sIdx,
                label: cleanTrackLabel(t.name, t.lang, 'Subtitle', sIdx),
                lang: t.lang,
              })),
            );
          }
        });

        hls.on(Hls.Events.ERROR, (_evt, data) => {
          if (!data.fatal || playbackEpochRef.current !== epochAtAttach) return;
          const curLivePos = Math.max(0, Math.floor(video.currentTime || 0));
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recoveredMedia) {
            recoveredMedia = true;
            hls.recoverMediaError();
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            // If direct CDN HLS was blocked by browser CORS or failed, retry THIS SAME source once via proxy
            if (!triedHlsProxy && /^https?:\/\//i.test(currentHlsUrl)) {
              triedHlsProxy = true;
              if (curLivePos > 2 && !isLive) resumeTimeSecRef.current = curLivePos;
              currentHlsUrl = buildStreamProxyUrl(
                candidate.directUrl || rawUrl,
                candidate.headers,
                { forceProxy: true },
              );
              hls.loadSource(currentHlsUrl);
              return;
            }
            if (sourceLockedRef.current && midStallRetriesRef.current < 2) {
              midStallRetriesRef.current += 1;
              hls.startLoad(curLivePos > 0 ? curLivePos : -1);
              startMidStallTimer(epochAtAttach);
              return;
            }
          }
          clearWatchdog();
          recoverPlaybackFailure(
            isLive
              ? 'Channel stream is temporarily offline or blocked. Try another channel or retry.'
              : 'This source could not be played. Choose another source below.',
            curLivePos,
          );
        });
        return;
      }

      const mountNativeSrc = (playUrl: string, isCompatMode: boolean, vtranscode: boolean) => {
        if (
          unmountedRef.current ||
          playbackEpochRef.current !== epochAtAttach ||
          attachSeqRef.current !== seqAtAttach
        ) {
          return;
        }
        compatActiveRef.current = isCompatMode;
        compatVTranscodeRef.current = vtranscode;
        const directTargetForWatchdog = candidate.directUrl || rawUrl;
        startWatchdog(isCompatMode ? 15000 : 8500, () => {
          const curLivePos = Math.max(
            0,
            Math.floor(
              pendingSeekTargetRef.current ??
                resumeTimeSecRef.current ??
                (compatActiveRef.current ? compatOffsetSecRef.current : 0),
            ),
          );
          // Zero-server-load priority: if another direct CDN candidate exists, switch straight to it
          // instead of spawning heavy server-side FFmpeg transcoding!
          if (!isCompatMode && activeCandidateIdxRef.current + 1 < candidatesRef.current.length) {
            recoverPlaybackFailure('Switching to a faster source…', curLivePos);
            return;
          }
          if (!isCompatMode && isCompatEligibleUrl(directTargetForWatchdog)) {
            detachNative();
            compatOffsetSecRef.current = curLivePos;
            const compatUrl = buildStreamProxyUrl(directTargetForWatchdog, candidate.headers, {
              compat: true,
              startSec: curLivePos,
              audioIdx: compatAudioIdxRef.current,
              audioOffsetMs: compatAudioOffsetMsRef.current,
              vtranscode: false,
            });
            mountNativeSrc(compatUrl, true, false);
            scheduleCompatStreamInfo(directTargetForWatchdog, candidate.headers);
            return;
          }
          recoverPlaybackFailure('Stream timed out before starting. Please retry.', curLivePos);
        });

        const expectedResumeSec = !isCompatMode ? getPendingResumeSec() : 0;
        initialSeekInFlightRef.current = expectedResumeSec > 2;
        if (resumeTimerRef.current) {
          window.clearTimeout(resumeTimerRef.current);
          resumeTimerRef.current = null;
        }
        if (expectedResumeSec > 2) {
          pendingSeekTargetRef.current = expectedResumeSec;
          setCurrentTime(expectedResumeSec);
        }
        // Fetch metadata/moov first when resuming so browser seeks straight to target byte offset
        // instead of wasting bandwidth buffering 0:00 before seeking!
        video.preload = expectedResumeSec > 2 ? 'metadata' : 'auto';
        video.src = playUrl;
        video.load();
        let startedNative = false;
        let tornDown = false;
        const finishResumeSeekAndPlay = () => {
          if (tornDown || playbackEpochRef.current !== epochAtAttach) return;
          if (resumeTimerRef.current) {
            window.clearTimeout(resumeTimerRef.current);
            resumeTimerRef.current = null;
          }
          initialSeekInFlightRef.current = false;
          if (!startedNative) {
            startedNative = true;
            startPlayback();
          }
        };
        const onMeta = () => {
          if (tornDown || playbackEpochRef.current !== epochAtAttach) return;
          const vh = video.videoHeight;
          const probedDur = readMediaDurationSec(video);
          if (!isCompatMode && probedDur > 0) {
            if (probedDur > 30) {
              compatDurationSecRef.current = probedDur;
            }
            setDuration((prev) => (probedDur > 30 || prev <= 0 ? probedDur : prev));
          } else if (isCompatMode) {
            const lockedDur =
              compatDurationSecRef.current > 0
                ? compatDurationSecRef.current
                : fallbackRuntimeSecRef.current;
            if (lockedDur > 0) {
              setDuration(lockedDur);
            }
          }
          if (vh > 0) {
            const qText =
              vh >= 2160
                ? '2160p (4K)'
                : vh >= 1440
                  ? '1440p'
                  : vh >= 1080
                    ? '1080p'
                    : `${vh}p`;
            const langSuffix =
              candidate.languages.length > 0
                ? ` (${candidate.languages.join(', ')})`
                : '';
            if (!candidate.label || candidate.quality === 'Auto HD') {
              setDetectedResolution(`${qText}${langSuffix}`);
            }
            setQualityOptions([
              { index: -1, label: 'Auto' },
              { index: 0, label: qText, height: vh },
            ]);
          }
          if (!isCompatMode) {
            const natAudio = (
              video as HTMLVideoElement & {
                audioTracks?: ArrayLike<{
                  enabled: boolean;
                  label: string;
                  language: string;
                }>;
              }
            ).audioTracks;
            if (natAudio && natAudio.length > 0) {
              const parsedAudio: TrackOption[] = [];
              for (let i = 0; i < natAudio.length; i++) {
                const tr = natAudio[i];
                parsedAudio.push({
                  index: i,
                  label: cleanTrackLabel(tr.label, tr.language, 'Audio', i),
                  lang: tr.language,
                });
              }
              setAudioTracks(parsedAudio);
              const targetLang = (preferredAudioLangRef.current || '').trim().toLowerCase();
              const bestIdx = targetLang
                ? parsedAudio.findIndex((t) =>
                    `${t.label} ${t.lang ?? ''}`.toLowerCase().includes(targetLang),
                  )
                : parsedAudio.findIndex((t) =>
                    /\b(hindi|hin|hi)\b/i.test(`${t.label} ${t.lang ?? ''}`),
                  );
              if (bestIdx >= 0) {
                for (let i = 0; i < natAudio.length; i++) {
                  natAudio[i].enabled = i === bestIdx;
                }
                setSelectedAudio(bestIdx);
                if (/\b(hindi|hin)\b/i.test(parsedAudio[bestIdx].label)) {
                  setSelectedAudioLang(parsedAudio[bestIdx].label);
                }
              }
            }
          }
          if (video.textTracks && video.textTracks.length > 0) {
            const nativeSubs: TrackOption[] = [];
            for (let i = 0; i < video.textTracks.length; i++) {
              const tr = video.textTracks[i];
              nativeSubs.push({
                index: i,
                label: cleanTrackLabel(tr.label, tr.language, 'Subtitle', i),
                lang: tr.language,
              });
            }
            setSubtitleTracks(nativeSubs);
          }
          if (!startedNative) {
            const soughtTo = seekInitialIfNeeded();
            video.preload = 'auto';
            if (soughtTo > 2) {
              initialSeekInFlightRef.current = true;
              pendingSeekTargetRef.current = soughtTo;
              video.addEventListener('seeked', finishResumeSeekAndPlay, { once: true });
              resumeTimerRef.current = window.setTimeout(finishResumeSeekAndPlay, 1100);
            } else {
              initialSeekInFlightRef.current = false;
              startedNative = true;
              startPlayback();
            }
          }
        };
        const onCanPlay = () => {
          if (tornDown || playbackEpochRef.current !== epochAtAttach) return;
          if (initialSeekInFlightRef.current) return;
          if (video.readyState >= 2) {
            sourceLockedRef.current = true;
            clearWatchdog();
          }
          if (!startedNative) {
            startedNative = true;
            seekInitialIfNeeded();
            startPlayback();
          }
        };
        const onNativeErr = () => {
          if (tornDown || playbackEpochRef.current !== epochAtAttach) return;
          detachNative();
          clearWatchdog();
          const directTarget = candidate.directUrl || rawUrl;
          const curLivePos = Math.max(
            0,
            Math.floor(
              pendingSeekTargetRef.current ??
                (compatActiveRef.current
                  ? compatOffsetSecRef.current + (video.currentTime || 0)
                  : video.currentTime || 0) ??
                resumeTimeSecRef.current ??
                0,
            ),
          );
          // 1. If another direct CDN source is available, switch to it immediately (zero server load!)
          if (!isCompatMode && activeCandidateIdxRef.current + 1 < candidatesRef.current.length) {
            recoverPlaybackFailure('Switching to next direct source…', curLivePos);
            return;
          }
          // 2. If this was the only direct external URL and failed (e.g. CORS/headers), retry once via Range proxy
          if (!isCompatMode && !isBackendProxyUrl(playUrl) && directTarget.startsWith('http')) {
            if (!isLive && curLivePos > 2) {
              resumeTimeSecRef.current = curLivePos;
            }
            const proxiedUrl = buildStreamProxyUrl(directTarget, candidate.headers, {
              forceProxy: true,
            });
            mountNativeSrc(proxiedUrl, false, false);
            return;
          }
          // 3. Last-resort codec compat remux ONLY when no other direct CDN source can play natively
          if (!isCompatMode && isCompatEligibleUrl(directTarget)) {
            compatOffsetSecRef.current = curLivePos;
            const compatUrl = buildStreamProxyUrl(directTarget, candidate.headers, {
              compat: true,
              startSec: curLivePos,
              audioIdx: compatAudioIdxRef.current,
              audioOffsetMs: compatAudioOffsetMsRef.current,
              vtranscode: false,
            });
            mountNativeSrc(compatUrl, true, false);
            scheduleCompatStreamInfo(directTarget, candidate.headers);
            return;
          }
          // 4. Fallback cleanly to next candidate or fresh-refresh expired URLs right at curLivePos!
          recoverPlaybackFailure(
            'This source could not be played. Choose another source or retry.',
            curLivePos,
          );
        };
        const detachNative = () => {
          tornDown = true;
          initialSeekInFlightRef.current = false;
          if (resumeTimerRef.current) {
            window.clearTimeout(resumeTimerRef.current);
            resumeTimerRef.current = null;
          }
          video.removeEventListener('loadedmetadata', onMeta);
          video.removeEventListener('canplay', onCanPlay);
          video.removeEventListener('seeked', finishResumeSeekAndPlay);
          video.removeEventListener('error', onNativeErr);
        };
        nativeCleanupRef.current = detachNative;
        video.addEventListener('loadedmetadata', onMeta, { once: true });
        video.addEventListener('canplay', onCanPlay, { once: true });
        video.addEventListener('error', onNativeErr, { once: true });
      };

      // ZERO SERVER LOAD + INSTANT NATIVE RANGE SEEKING:
      // Always play direct CDN MP4/WebM/MKV streams natively in <video> first (direct browser HTTP Range!).
      // Only enter server compat mode when explicitly requested via compatOverride.forceCompat.
      const shouldStartCompatAudio = Boolean(compatOverride?.forceCompat);

      if (shouldStartCompatAudio) {
        const startSec = Math.max(
          0,
          Math.floor(
            compatOverride?.startSec ??
              (resumeTimeSecRef.current && resumeTimeSecRef.current > 1
                ? resumeTimeSecRef.current
                : !initialSeekDoneRef.current && !isLive && initialPositionMs > 3000
                  ? initialPositionMs / 1000
                  : 0),
          ),
        );
        if (resumeTimeSecRef.current !== null) resumeTimeSecRef.current = null;
        initialSeekDoneRef.current = true;
        audioAutoFixedRef.current = true;
        const audioIdx = compatOverride?.audioIdx ?? compatAudioIdxRef.current;
        const aOffsetMs = compatOverride?.audioOffsetMs ?? compatAudioOffsetMsRef.current;
        const vtranscode = Boolean(compatOverride?.vtranscode);
        compatActiveRef.current = true;
        compatOffsetSecRef.current = startSec;
        compatAudioIdxRef.current = audioIdx;
        compatAudioOffsetMsRef.current = aOffsetMs;
        compatVTranscodeRef.current = vtranscode;
        setCurrentTime(startSec);

        const compatUrl = buildStreamProxyUrl(
          candidate.directUrl || rawUrl,
          candidate.headers,
          {
            compat: true,
            startSec,
            audioIdx,
            audioOffsetMs: aOffsetMs,
            vtranscode,
          },
        );
        mountNativeSrc(compatUrl, true, vtranscode);
        scheduleCompatStreamInfo(candidate.directUrl || rawUrl, candidate.headers);
        return;
      }

      // INSTANT PLAY ON FIRST SOURCE: Play candidate URL immediately with zero probes or mid-playback reloads!
      mountNativeSrc(rawUrl || candidate.directUrl, false, false);
    },
    [
      activeEpisode,
      activeSeason,
      audioTracks.length,
      cleanupHls,
      clearGlobalTimeout,
      directUrl,
      initialPositionMs,
      isCompatEligibleUrl,
      isLive,
      item,
      showToast,
      startGlobalTimeout,
      startMidStallTimer,
      tryNextCandidate,
    ],
  );

  attachStreamRef.current = attachCandidateAt;

  const recoverAudioForActiveStream = useCallback(
    (ct: number, activeCand: PlaybackCandidate, allowWaitingForBg: boolean) => {
      const v = videoRef.current;
      if (!v || activeCand.isAudioFixed) return;
      silentUrlsRef.current.add(activeCand.directUrl);

      // 1. Try another embedded audio track inside the active HLS / native container first
      if (!triedEmbeddedAudioRef.current) {
        if (hlsRef.current && hlsRef.current.audioTracks && hlsRef.current.audioTracks.length > 1) {
          const curTrack = hlsRef.current.audioTrack;
          const nextTrack = (curTrack + 1) % hlsRef.current.audioTracks.length;
          triedEmbeddedAudioRef.current = true;
          hlsRef.current.audioTrack = nextTrack;
          setSelectedAudio(nextTrack);
          showToast('Switching audio track…');
          return;
        }
        const natAudio = (
          v as HTMLVideoElement & {
            audioTracks?: ArrayLike<{ enabled: boolean }>;
          }
        ).audioTracks;
        if (natAudio && natAudio.length > 1) {
          triedEmbeddedAudioRef.current = true;
          let curEnabled = 0;
          for (let i = 0; i < natAudio.length; i++) {
            if (natAudio[i].enabled) curEnabled = i;
          }
          const nextTrack = (curEnabled + 1) % natAudio.length;
          for (let i = 0; i < natAudio.length; i++) {
            natAudio[i].enabled = i === nextTrack;
          }
          setSelectedAudio(nextTrack);
          showToast('Switching audio track…');
          return;
        }
      }

      // 2. Guaranteed sound fallback: fix the current stream's audio in-place via AAC stereo remux
      // (or switch to a known-audible mirror ONLY when background sources aren't hijacking an active stream)
      const list = candidatesRef.current;
      const isValidAlt = (c: PlaybackCandidate, idx: number) =>
        idx !== activeCandidateIdxRef.current &&
        !c.isRelayFallback &&
        !c.isAudioFixed &&
        !silentUrlsRef.current.has(c.directUrl);

      let playableIdx = list.findIndex(
        (c, idx) => isValidAlt(c, idx) && !c.isMkv && !c.hasUnsupportedAudio,
      );
      if (playableIdx < 0) {
        playableIdx = list.findIndex(
          (c, idx) => isValidAlt(c, idx) && !c.hasUnsupportedAudio,
        );
      }

      if (playableIdx >= 0) {
        audioProbeFailTriggeredRef.current = true;
        pendingAudioFixRef.current = false;
        if (!isLive && ct > 1.5) {
          resumeTimeSecRef.current = ct;
        }
        showToast('Switching to stream with sound…');
        attachStreamRef.current(playableIdx);
        return;
      }

      // No alternate stream available; continue direct playback without proxying
      audioProbeFailTriggeredRef.current = true;
      pendingAudioFixRef.current = false;
    },
    [isLive, showToast],
  );

  const handleSourcesUpdate = useCallback(
    (epoch: number, fullList: PlaybackCandidate[], isFinal: boolean) => {
      if (unmountedRef.current || playbackEpochRef.current !== epoch) return;
      const prevList = candidatesRef.current;
      const prevUrls = new Set(prevList.map((c) => c.url));
      const prevActive = prevList[activeCandidateIdxRef.current];

      // Preserve any live audioFixed candidate appended locally
      const localAudioFixed = prevList.filter((c) => c.isAudioFixed);
      const mergedFull =
        localAudioFixed.length > 0 ? [...fullList, ...localAudioFixed] : fullList;

      candidatesRef.current = mergedFull;
      setCandidates(mergedFull);
      if (isFinal) {
        bgResolvingRef.current = false;
        setBgSourcesLoading(false);
      }

      // Only auto-advance from background sources if playback actually failed/halted and is waiting for a valid link
      if (pendingAutoAdvanceRef.current) {
        const firstUntriedIdx = mergedFull.findIndex(
          (c) => !prevUrls.has(c.url) && !c.isRelayFallback,
        );
        const fallbackUntried =
          firstUntriedIdx >= 0
            ? firstUntriedIdx
            : mergedFull.findIndex((c) => !prevUrls.has(c.url));
        if (fallbackUntried >= 0) {
          pendingAutoAdvanceRef.current = false;
          attachCandidateAt(fallbackUntried);
          return;
        }
        if (isFinal) {
          pendingAutoAdvanceRef.current = false;
          cleanupHls();
          setBuffering(false);
          setError('Unable to play this stream right now.');
          return;
        }
      }

      if (prevActive) {
        const remappedIdx = mergedFull.findIndex((c) => c.url === prevActive.url);
        if (remappedIdx >= 0 && remappedIdx !== activeCandidateIdxRef.current) {
          activeCandidateIdxRef.current = remappedIdx;
          setActiveCandidateIdx(remappedIdx);
        }

        // Upgrade automatically to a newly resolved verified Hindi / Dual-Audio stream
        // if playback started on a non-Hindi link and viewer hasn't manually chosen English.
        const currentPos = videoRef.current
          ? compatActiveRef.current
            ? compatOffsetSecRef.current + (videoRef.current.currentTime || 0)
            : videoRef.current.currentTime || 0
          : 0;
        const switchKey = `${item.id}:${activeSeason ?? ''}:${activeEpisode ?? ''}`;
        if (
          !directUrl &&
          !isLive &&
          !userPickedAudioRef.current &&
          !autoHindiSwitchedRef.current.has(switchKey) &&
          !candidateHasHindi(prevActive) &&
          currentPos < 35
        ) {
          const bestHindiIdx = mergedFull.findIndex(
            (c) =>
              candidateHasHindi(c) &&
              !c.isRelayFallback &&
              !silentUrlsRef.current.has(c.directUrl),
          );
          if (bestHindiIdx >= 0 && bestHindiIdx !== activeCandidateIdxRef.current) {
            autoHindiSwitchedRef.current.add(switchKey);
            if (currentPos > 1.5) {
              resumeTimeSecRef.current = Math.floor(currentPos);
            }
            showToast('Audio: Hindi');
            attachCandidateAt(bestHindiIdx);
            return;
          }
        }
      }
    },
    [activeEpisode, activeSeason, attachCandidateAt, cleanupHls, directUrl, isLive, item.id, showToast],
  );

  const triggerBackgroundSourcesLoad = useCallback(() => {
    if (directUrl || bgLoadStartedRef.current) return;
    if (isPlaybackFullyResolved(item, activeSeason, activeEpisode)) {
      bgResolvingRef.current = false;
      setBgSourcesLoading(false);
      return;
    }
    bgLoadStartedRef.current = true;
    bgResolvingRef.current = true;
    setBgSourcesLoading(true);
    const epoch = playbackEpochRef.current;
    void loadBackgroundPlaybackSources(
      item,
      activeSeason,
      activeEpisode,
      (fullList, isFinal) => handleSourcesUpdate(epoch, fullList, isFinal),
    );
  }, [activeEpisode, activeSeason, directUrl, handleSourcesUpdate, item]);

  triggerBgLoadRef.current = triggerBackgroundSourcesLoad;

  const toNativeCandidates = useCallback(
    (list: PlaybackCandidate[]): NativePlayerCandidate[] => {
      const seen = new Set<string>();
      const out: NativePlayerCandidate[] = [];
      for (const c of list) {
        let direct = resolveBackendApiUrl((c.directUrl || c.url || '').trim());
        if (direct.startsWith('/api/') && typeof window !== 'undefined') {
          try {
            direct = new URL(direct, window.location.origin).toString();
          } catch {
            continue;
          }
        }
        if (!direct.startsWith('http') || seen.has(direct)) continue;
        seen.add(direct);
        const cleanHeaders: Record<string, string> = {};
        if (c.headers && typeof c.headers === 'object') {
          for (const [k, val] of Object.entries(c.headers)) {
            if (typeof val === 'string' && val.trim()) {
              cleanHeaders[k] = val.trim();
            }
          }
        }
        out.push({
          url: direct,
          label: c.label,
          quality: c.quality,
          languages: c.languages,
          headers: Object.keys(cleanHeaders).length > 0 ? cleanHeaders : undefined,
          isHls: c.isHls,
          subtitles: c.subtitles,
        });
      }
      return out;
    },
    [],
  );

  const launchNativeAndroidPlayer = useCallback(
    async (list: PlaybackCandidate[]) => {
      const nativeList = toNativeCandidates(list);
      if (nativeList.length === 0) {
        setError('No playable stream available.');
        return;
      }

      // Silently enrich alternate qualities/languages 2s after native ExoPlayer opens
      if (
        !directUrl &&
        !isLive &&
        !isPlaybackFullyResolved(item, activeSeason, activeEpisode)
      ) {
        window.setTimeout(() => {
          if (unmountedRef.current) return;
          void loadBackgroundPlaybackSources(
            item,
            activeSeason,
            activeEpisode,
            (fullList) => {
              const updated = toNativeCandidates(fullList);
              if (updated.length > 0) {
                void FlixBoxPlayer.updateCandidates({ candidates: updated }).catch(() => {});
              }
            },
          );
        }, 2000);
      }

      try {
        const result = await FlixBoxPlayer.play({
          title,
          subtitle: currentEpisodeMeta?.title ?? '',
          season: activeSeason,
          episode: activeEpisode,
          isLive,
          hasNextEpisode: Boolean(!isLive && nextEpisode && onPlayNextEpisode),
          nextEpisodeLabel: nextEpisode
            ? `Next EP · S${nextEpisode.season}E${nextEpisode.episode}`
            : 'Next EP',
          initialPositionMs: isLive ? 0 : initialPositionMs,
          activeIndex: 0,
          candidates: nativeList,
        });

        if (unmountedRef.current) return;

        // Persist Continue Watching progress returned by native ExoPlayer
        if (!isLive && result && result.positionMs > 3000) {
          const tmdbId = getTmdbId(item);
          const currentIsSeries = isSeriesItem(item);
          const existing = loadContinueWatching().filter(
            (c) =>
              !(
                c.platformId === platformId &&
                c.id === tmdbId &&
                isSeriesItem(parseCatalogItem(c.item)) === currentIsSeries
              ),
          );
          existing.unshift({
            id: tmdbId,
            platformId,
            positionMs: result.positionMs,
            durationMs: Number.isFinite(result.durationMs) ? result.durationMs : 0,
            season: activeSeason,
            episode: activeEpisode,
            updatedAt: Date.now(),
            item,
          });
          saveContinueWatching(existing.slice(0, 20));
          onProgressSaved?.();
        }

        if (result?.playNext && nextEpisode && onPlayNextEpisode) {
          onPlayNextEpisode(nextEpisode);
        } else {
          onClose();
        }
      } catch (err) {
        if (unmountedRef.current) return;
        setError(
          err instanceof Error ? err.message : 'Native Android player failed to open.',
        );
      }
    },
    [
      activeEpisode,
      activeSeason,
      currentEpisodeMeta,
      directUrl,
      initialPositionMs,
      isLive,
      item,
      nextEpisode,
      onClose,
      onPlayNextEpisode,
      onProgressSaved,
      platformId,
      title,
      toNativeCandidates,
    ],
  );

  const initPlayback = useCallback(async (forceRefresh = false) => {
    const epoch = ++playbackEpochRef.current;
    resolveAbortRef.current?.abort();
    const controller = new AbortController();
    resolveAbortRef.current = controller;

    if (!forceRefresh) {
      freshReloadTriedRef.current = false;
    }

    setError(null);
    clearGlobalTimeout();
    cleanupHls();
    candidateStartedRef.current = false;
    sourceLockedRef.current = false;
    initialSeekDoneRef.current = false;
    lastProgressSecRef.current = -1;
    pendingAutoAdvanceRef.current = false;
    pendingAudioFixRef.current = false;
    silentUrlsRef.current = new Set();
    triedEmbeddedAudioRef.current = false;
    bgLoadStartedRef.current = false;
    bgResolvingRef.current = false;
    autoHindiSwitchedRef.current = new Set();
    userPickedAudioRef.current = false;
    durationProbeRequestedRef.current = false;
    if (bgAutoFetchTimerRef.current) {
      window.clearTimeout(bgAutoFetchTimerRef.current);
      bgAutoFetchTimerRef.current = null;
    }
    prefetchedNextRef.current = null;
    setPlaying(false);
    setBuffering(false);
    setHasFirstFrame(false);
    setBgSourcesLoading(false);
    const initialResumeDisplay =
      resumeTimeSecRef.current && resumeTimeSecRef.current > 2
        ? resumeTimeSecRef.current
        : !isLive && initialPositionMs > 3000
          ? initialPositionMs / 1000
          : 0;
    setCurrentTime(initialResumeDisplay);
    setDuration(
      compatDurationSecRef.current > 30
        ? compatDurationSecRef.current
        : fallbackRuntimeSecRef.current > 30
          ? fallbackRuntimeSecRef.current
          : 0,
    );
    setBufferedPct(0);
    setDetectedResolution('');
    setSelectedAudioLang('');
    compatAudioOffsetMsRef.current = 0;
    candidatesRef.current = [];
    setCandidates([]);
    activeCandidateIdxRef.current = 0;
    setActiveCandidateIdx(0);

    const v = videoRef.current;
    if (v) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }

    startGlobalTimeout(epoch);

    if (directUrl) {
      setResolving(false);
      const isHttpsPage =
        typeof window !== 'undefined' && window.location?.protocol === 'https:';
      const streamEntries: Array<{ url: string; headers?: Record<string, string> }> = [
        { url: directUrl, headers: directHeaders },
        ...(Array.isArray(directFallbacks) ? directFallbacks : []),
      ];
      const seenDirect = new Set<string>();
      const directCandidates: PlaybackCandidate[] = [];
      streamEntries.forEach((entry, sIdx) => {
        const rawEntryUrl = String(entry.url || '').trim();
        if (!rawEntryUrl || seenDirect.has(rawEntryUrl)) return;
        seenDirect.add(rawEntryUrl);
        const low = rawEntryUrl.toLowerCase();
        const isExplicitNonHls =
          /\.(mp4|mkv|webm|avi|ts|aac|mp3)(?:[?#]|$)/i.test(low) ||
          /\/stream\/channelid\//i.test(low);
        const isHls =
          low.includes('.m3u8') ||
          low.includes('mpegurl') ||
          low.includes('/api/hls/') ||
          (isLive && !isExplicitNonHls);
        const hdrs =
          entry.headers && Object.keys(entry.headers).length > 0
            ? entry.headers
            : undefined;
        const needsInitialProxy =
          (isHttpsPage && /^http:\/\//i.test(rawEntryUrl)) ||
          Boolean(hdrs) ||
          /jmp2\.uk\//i.test(low);
        const playUrl = needsInitialProxy
          ? buildStreamProxyUrl(rawEntryUrl, hdrs, { forceProxy: true })
          : rawEntryUrl;
        const baseLbl = isLive ? 'Live HD' : 'Auto HD';
        directCandidates.push({
          url: playUrl,
          directUrl: rawEntryUrl,
          headers: hdrs,
          label: sIdx === 0 ? baseLbl : `${baseLbl} #${sIdx + 1}`,
          quality: baseLbl,
          languages: [],
          isHls,
          isRelayFallback: false,
        });
      });
      candidatesRef.current = directCandidates;
      setCandidates(directCandidates);
      if (isAndroidNative()) {
        clearGlobalTimeout();
        void launchNativeAndroidPlayer(directCandidates);
        return;
      }
      attachCandidateAt(0);
      return;
    }

    setResolving(true);
    try {
      const resolvedList = await resolvePlaybackCandidates(
        item,
        activeSeason,
        activeEpisode,
        (fullList, isFinal) => handleSourcesUpdate(epoch, fullList, isFinal),
        controller.signal,
        forceRefresh,
      );
      if (unmountedRef.current || playbackEpochRef.current !== epoch) return;
      bgResolvingRef.current = !isPlaybackFullyResolved(
        item,
        activeSeason,
        activeEpisode,
      );
      candidatesRef.current = resolvedList;
      setCandidates(resolvedList);
      setResolving(false);
      if (isAndroidNative()) {
        const nativeReady = toNativeCandidates(resolvedList);
        if (nativeReady.length > 0) {
          clearGlobalTimeout();
          void launchNativeAndroidPlayer(resolvedList);
          return;
        }
      }
      attachCandidateAt(0);
      // Zero-contention streaming: do NOT fire heavy background scraper calls 1.2s into playback
      // while the browser is actively streaming/seeking; extra sources load on-demand if a source fails
      // or when the user opens the Quality/Audio picker.
    } catch (err) {
      if (unmountedRef.current || playbackEpochRef.current !== epoch) return;
      if (err instanceof DOMException && err.name === 'AbortError') return;
      // Silent automatic fresh retry once before ever surfacing an error screen on episode switches
      if (!forceRefresh && !directUrl && !freshReloadTriedRef.current) {
        freshReloadTriedRef.current = true;
        invalidatePlaybackCache(item, activeSeason, activeEpisode);
        await new Promise((r) => setTimeout(r, 450));
        if (!unmountedRef.current && playbackEpochRef.current === epoch) {
          void initPlaybackRef.current(true);
        }
        return;
      }
      clearGlobalTimeout();
      bgResolvingRef.current = false;
      setBgSourcesLoading(false);
      setResolving(false);
      setBuffering(false);
      setError(
        err instanceof Error ? err.message : 'No playable stream available',
      );
    }
  }, [
    activeEpisode,
    activeSeason,
    attachCandidateAt,
    cleanupHls,
    clearGlobalTimeout,
    directFallbacks,
    directHeaders,
    directUrl,
    handleSourcesUpdate,
    isLive,
    item,
    startGlobalTimeout,
    launchNativeAndroidPlayer,
  ]);

  const initPlaybackRef = useRef(initPlayback);
  initPlaybackRef.current = initPlayback;
  initPlaybackFreshRef.current = () => {
    void initPlayback(true);
  };
  const persistProgressRef = useRef(persistProgress);
  persistProgressRef.current = persistProgress;
  const cleanupHlsRef = useRef(cleanupHls);
  cleanupHlsRef.current = cleanupHls;
  const clearGlobalTimeoutRef = useRef(clearGlobalTimeout);
  clearGlobalTimeoutRef.current = clearGlobalTimeout;

  // Run initPlayback STRICTLY ONCE per mounted VideoPlayerModal session.
  // App.tsx already keys VideoPlayerModal by item/season/episode/directUrl, so
  // background state updates (episodes loaded, progress saved, etc.) can NEVER
  // tear down or auto-restart an active stream!
  useEffect(() => {
    unmountedRef.current = false;
    void initPlaybackRef.current(false);
    return () => {
      unmountedRef.current = true;
      resolveAbortRef.current?.abort();
      resolveAbortRef.current = null;
      persistProgressRef.current(true);
      clearGlobalTimeoutRef.current();
      cleanupHlsRef.current();
      // Immediately tear down the active <video> HTTP/FFmpeg socket on unmount so Next Episode
      // never competes with the previous episode's lingering stream connection!
      const v = videoRef.current;
      if (v) {
        try {
          v.pause();
          v.removeAttribute('src');
          v.load();
        } catch {
          // ignore
        }
      }
      if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (scrubTimerRef.current) window.clearTimeout(scrubTimerRef.current);
      if (bgAutoFetchTimerRef.current) window.clearTimeout(bgAutoFetchTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (isLive) return;
    const id = window.setInterval(() => persistProgressRef.current(false), 5000);
    return () => window.clearInterval(id);
  }, [isLive]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (autoMutedByPolicyRef.current) {
      autoMutedByPolicyRef.current = false;
      v.muted = false;
      v.volume = volumeRef.current > 0 ? volumeRef.current : 1;
      setMuted(false);
    }
    if (v.paused) {
      v.play().catch(() => {});
      scheduleHide();
    } else {
      v.pause();
      setControlsVisible(true);
    }
  }, [scheduleHide]);

  const seekToAbsolute = useCallback(
    (targetSec: number, immediateCompat = false) => {
      const v = videoRef.current;
      if (!v || isLive) return;
      if (seekVerifyTimerRef.current) {
        window.clearTimeout(seekVerifyTimerRef.current);
        seekVerifyTimerRef.current = null;
      }
      // Abort any background ffprobe so it never steals CDN bandwidth from the active seek
      bgStreamInfoAbortRef.current?.abort();
      if (bgStreamInfoTimerRef.current) {
        window.clearTimeout(bgStreamInfoTimerRef.current);
        bgStreamInfoTimerRef.current = null;
      }

      if (!compatActiveRef.current && Number.isFinite(v.duration) && v.duration > 30) {
        compatDurationSecRef.current = v.duration;
      }

      const compatMax =
        compatDurationSecRef.current > 0
          ? compatDurationSecRef.current
          : fallbackRuntimeSecRef.current;
      const maxDur =
        compatActiveRef.current && compatMax > 0
          ? compatMax
          : Number.isFinite(v.duration) && v.duration > 0
            ? v.duration
            : compatMax > 0
              ? compatMax
              : 1e9;
      const clamped = Math.max(0, Math.min(maxDur > 2 ? maxDur - 1 : maxDur, targetSec));
      const activeCand = candidatesRef.current[activeCandidateIdxRef.current];

      const engageCompatFastSeek = (sec: number) => {
        if (scrubTimerRef.current) {
          window.clearTimeout(scrubTimerRef.current);
          scrubTimerRef.current = null;
        }
        const runCompatSeek = () => {
          scrubTimerRef.current = null;
          pendingSeekTargetRef.current = sec;
          attachCandidateAt(activeCandidateIdxRef.current, {
            forceCompat: true,
            startSec: sec,
            audioIdx: compatAudioIdxRef.current,
            vtranscode: compatVTranscodeRef.current,
            audioOffsetMs: compatAudioOffsetMsRef.current,
            skipProbe: true,
          });
        };
        if (immediateCompat) {
          runCompatSeek();
        } else {
          // 300ms debounce collapses rapid +10s/+10s/+10s taps into ONE single FFmpeg seek
          scrubTimerRef.current = window.setTimeout(runCompatSeek, 300);
        }
      };

      if (compatActiveRef.current) {
        setCurrentTime(clamped);
        // INSTANT 0 ms IN-BUFFER SEEK: if the target timestamp is already downloaded inside <video>.buffered
        // (e.g. +10s, -10s, or nearby scrub), jump locally without killing FFmpeg or re-buffering!
        const localTarget = clamped - compatOffsetSecRef.current;
        if (localTarget >= 0 && v.buffered && v.buffered.length > 0) {
          for (let i = 0; i < v.buffered.length; i++) {
            const bStart = v.buffered.start(i);
            const bEnd = v.buffered.end(i);
            if (localTarget >= bStart && localTarget <= Math.max(bStart, bEnd - 0.15)) {
              try {
                if (scrubTimerRef.current) {
                  window.clearTimeout(scrubTimerRef.current);
                  scrubTimerRef.current = null;
                }
                v.currentTime = localTarget;
                pendingSeekTargetRef.current = null;
                setBuffering(false);
                return;
              } catch {
                break;
              }
            }
          }
        }
        setBuffering(true);
        engageCompatFastSeek(clamped);
        return;
      }

      // Direct CDN playback: ALWAYS prefer native HTTP Range / HLS seeking directly against the source CDN!
      const isNativeNonHls = !hlsRef.current && !activeCand?.isHls;

      // Check if target is already in native/HLS buffer to avoid flashing spinner
      let targetInBuffer = false;
      if (v.buffered && v.buffered.length > 0) {
        for (let i = 0; i < v.buffered.length; i++) {
          if (clamped >= v.buffered.start(i) && clamped <= v.buffered.end(i) - 0.15) {
            targetInBuffer = true;
            break;
          }
        }
      }

      pendingSeekTargetRef.current = clamped;
      setCurrentTime(clamped);
      if (!targetInBuffer) {
        setBuffering(true);
      }

      const commitNativeOrHlsSeek = () => {
        scrubTimerRef.current = null;
        const curV = videoRef.current;
        if (!curV) return;
        try {
          if (hlsRef.current && !targetInBuffer) {
            // Abort stale in-flight HLS fragment fetches immediately so the new seek position loads first!
            hlsRef.current.stopLoad();
            curV.currentTime = clamped;
            hlsRef.current.startLoad(clamped);
          } else {
            curV.currentTime = clamped;
          }
        } catch {
          if (isNativeNonHls && activeCand?.rangeSupported === false) {
            engageCompatFastSeek(clamped);
          }
        }
      };

      if (scrubTimerRef.current) {
        window.clearTimeout(scrubTimerRef.current);
        scrubTimerRef.current = null;
      }
      // Instant 0ms seek when target is already buffered, user released the scrubber bar,
      // OR this is a fresh single seek tap; collapse rapid +10s/+10s taps at 90ms so seeks feel instant
      // without flooding upstream CDNs!
      const nowMs = Date.now();
      const isRapidSubsequentSeek = nowMs - lastOutBufferSeekAtRef.current < 180;
      lastOutBufferSeekAtRef.current = nowMs;
      if (targetInBuffer || immediateCompat || !isRapidSubsequentSeek) {
        commitNativeOrHlsSeek();
      } else {
        scrubTimerRef.current = window.setTimeout(commitNativeOrHlsSeek, 90);
      }

      // Post-seek guard: ONLY fall back if the source CDN explicitly does NOT support byte-ranges
      // AND the browser genuinely snapped back to 0:00 after finishing the seek.
      if (isNativeNonHls && activeCand?.rangeSupported === false && clamped > 12) {
        const epochAtSeek = playbackEpochRef.current;
        seekVerifyTimerRef.current = window.setTimeout(() => {
          seekVerifyTimerRef.current = null;
          if (
            unmountedRef.current ||
            playbackEpochRef.current !== epochAtSeek ||
            compatActiveRef.current
          ) {
            return;
          }
          const curV = videoRef.current;
          if (!curV || curV.seeking) return;
          const snappedBackToStart = curV.readyState >= 2 && curV.currentTime < 3 && clamped > 12;
          if (snappedBackToStart) {
            engageCompatFastSeek(clamped);
          } else {
            pendingSeekTargetRef.current = null;
          }
        }, 4500);
      }
    },
    [attachCandidateAt, isLive],
  );

  const seekBy = useCallback(
    (deltaSec: number) => {
      const v = videoRef.current;
      if (!v || isLive) return;
      if (autoMutedByPolicyRef.current) {
        autoMutedByPolicyRef.current = false;
        v.muted = false;
        v.volume = volumeRef.current > 0 ? volumeRef.current : 1;
        setMuted(false);
      }
      const livePos = compatActiveRef.current
        ? compatOffsetSecRef.current + (v.currentTime || 0)
        : v.currentTime || 0;
      // Accumulate rapid +10s / -10s taps cleanly instead of reading stale v.currentTime
      const basePos =
        rapidSeekTargetRef.current !== null
          ? rapidSeekTargetRef.current
          : pendingSeekTargetRef.current !== null && (v.seeking || compatActiveRef.current)
            ? pendingSeekTargetRef.current
            : livePos;
      const nextTarget = Math.max(0, basePos + deltaSec);
      rapidSeekTargetRef.current = nextTarget;
      rapidSeekDeltaRef.current =
        Math.sign(rapidSeekDeltaRef.current) === Math.sign(deltaSec)
          ? rapidSeekDeltaRef.current + deltaSec
          : deltaSec;
      if (rapidSeekResetTimerRef.current) {
        window.clearTimeout(rapidSeekResetTimerRef.current);
      }
      rapidSeekResetTimerRef.current = window.setTimeout(() => {
        rapidSeekResetTimerRef.current = null;
        rapidSeekTargetRef.current = null;
        rapidSeekDeltaRef.current = 0;
      }, 1100);

      seekToAbsolute(nextTarget);
      const totalDelta = rapidSeekDeltaRef.current;
      showToast(totalDelta > 0 ? `+${totalDelta}s` : `${totalDelta}s`);
      scheduleHide();
    },
    [isLive, scheduleHide, seekToAbsolute, showToast],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
    scheduleHide();
  }, [scheduleHide]);

  const cycleFitMode = useCallback(() => {
    setFitMode((prev) => {
      const next: FitMode =
        prev === 'contain' ? 'cover' : prev === 'cover' ? 'fill' : 'contain';
      const label =
        next === 'contain'
          ? 'Screen: Fit'
          : next === 'cover'
            ? 'Screen: Zoom Fill'
            : 'Screen: Stretch';
      showToast(label);
      return next;
    });
    scheduleHide();
  }, [scheduleHide, showToast]);

  const applyQuality = (opt: QualityOption) => {
    setSelectedQuality(opt.index);
    if (hlsRef.current) {
      hlsRef.current.currentLevel = opt.index;
    }
    showToast(`Quality: ${opt.label}`);
    setActiveDrawer('none');
  };

  interface CandidateQualityTier {
    tierKey: string;
    label: string;
    rank: number;
    candidateIdx: number;
    count: number;
    langHint: string;
  }

  const candidateQualityTiers = useMemo((): CandidateQualityTier[] => {
    const extractTier = (
      cand: PlaybackCandidate,
    ): { key: string; label: string; rank: number } | null => {
      const text = `${cand.quality || ''} ${cand.label || ''}`.toLowerCase();
      if (text.includes('2160') || text.includes('4k') || text.includes('uhd')) {
        return { key: '2160p', label: '2160p (4K)', rank: 2160 };
      }
      if (text.includes('1440') || text.includes('2k')) {
        return { key: '1440p', label: '1440p', rank: 1440 };
      }
      if (text.includes('1080')) {
        return { key: '1080p', label: '1080p Full HD', rank: 1080 };
      }
      if (text.includes('720')) {
        return { key: '720p', label: '720p HD', rank: 720 };
      }
      if (text.includes('480')) {
        return { key: '480p', label: '480p SD', rank: 480 };
      }
      if (text.includes('360')) {
        return { key: '360p', label: '360p', rank: 360 };
      }
      return null;
    };

    const getLangHint = (cand: PlaybackCandidate): string => {
      const langs = (cand.languages ?? []).map((l) => l.toLowerCase());
      const lbl = `${cand.label || ''} ${cand.quality || ''}`.toLowerCase();
      const hasHi = langs.some((l) => l.includes('hindi')) || /\bhindi\b/.test(lbl);
      const hasEn = langs.some((l) => l.includes('english')) || /\benglish\b/.test(lbl);
      if ((hasHi && hasEn) || lbl.includes('dual')) return 'Dual Audio';
      if (hasHi) return 'Hindi';
      if (langs.length >= 3 || lbl.includes('multi')) return 'Multi';
      return cand.languages?.[0] ?? '';
    };

    const prefLang = (selectedAudioLang || '').toLowerCase();
    const map = new Map<string, CandidateQualityTier>();

    candidates.forEach((cand, idx) => {
      const tier = extractTier(cand);
      if (!tier) return;
      const existing = map.get(tier.key);
      if (!existing) {
        map.set(tier.key, {
          tierKey: tier.key,
          label: tier.label,
          rank: tier.rank,
          candidateIdx: idx,
          count: 1,
          langHint: getLangHint(cand),
        });
      } else {
        existing.count += 1;
        // Prefer candidate matching currently selected language if existing doesn't
        if (prefLang) {
          const curCand = candidates[existing.candidateIdx];
          const curMatches = curCand?.languages.some(
            (l) => l.toLowerCase() === prefLang,
          );
          const nextMatches = cand.languages.some(
            (l) => l.toLowerCase() === prefLang,
          );
          if (!curMatches && nextMatches) {
            existing.candidateIdx = idx;
            existing.langHint = getLangHint(cand);
          }
        }
      }
    });

    return Array.from(map.values()).sort((a, b) => b.rank - a.rank);
  }, [candidates, selectedAudioLang]);

  const activeQualityTierKey = useMemo(() => {
    const activeCand = candidates[activeCandidateIdx];
    if (!activeCand) return '';
    const text = `${activeCand.quality || ''} ${activeCand.label || ''}`.toLowerCase();
    if (text.includes('2160') || text.includes('4k') || text.includes('uhd')) return '2160p';
    if (text.includes('1440') || text.includes('2k')) return '1440p';
    if (text.includes('1080')) return '1080p';
    if (text.includes('720')) return '720p';
    if (text.includes('480')) return '480p';
    if (text.includes('360')) return '360p';
    return '';
  }, [candidates, activeCandidateIdx]);

  interface AudioLanguageChoice {
    lang: string;
    embeddedIdx: number | null;
    sourceIdx: number | null;
  }

  const audioLanguageChoices = useMemo((): AudioLanguageChoice[] => {
    const map = new Map<string, AudioLanguageChoice>();
    const activeCand = candidates[activeCandidateIdx];
    const activeQuality = activeCand?.quality ?? '';

    const upsert = (
      rawLang: string,
      embeddedIdx: number | null,
      sourceIdx: number | null,
    ) => {
      const clean = normalizeLanguageDisplay(rawLang) ?? rawLang.trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { lang: clean, embeddedIdx, sourceIdx });
      } else {
        if (embeddedIdx !== null && existing.embeddedIdx === null) {
          existing.embeddedIdx = embeddedIdx;
        }
        if (sourceIdx !== null && existing.sourceIdx === null) {
          existing.sourceIdx = sourceIdx;
        }
      }
    };

    // 1. Embedded tracks from active HLS/native stream
    for (const tr of audioTracks) {
      if (
        audioTracks.length === 1 &&
        (tr.label === 'Default Audio' || tr.label === 'Default') &&
        candidates.some((c) => c.languages.length > 0)
      ) {
        continue;
      }
      upsert(tr.lang || tr.label, tr.index, null);
    }

    // 2. All languages across all resolved candidates (prefer matching current quality first)
    const directCandidates = candidates
      .map((cand, cIdx) => ({ cand, cIdx }))
      .filter(({ cand }) => !cand.isRelayFallback);

    for (const { cand, cIdx } of directCandidates) {
      if (cand.quality === activeQuality) {
        for (const l of cand.languages) {
          upsert(l, null, cIdx);
        }
      }
    }
    for (const { cand, cIdx } of directCandidates) {
      for (const l of cand.languages) {
        upsert(l, null, cIdx);
      }
    }

    if (map.size === 0) {
      upsert('Default Audio', 0, null);
    }

    const rank = (l: string): number => {
      const low = l.toLowerCase();
      if (low === 'hindi') return 0;
      if (low === 'english') return 1;
      if (low === 'tamil') return 2;
      if (low === 'telugu') return 3;
      if (low === 'malayalam') return 4;
      return 10;
    };

    return Array.from(map.values()).sort(
      (a, b) => rank(a.lang) - rank(b.lang) || a.lang.localeCompare(b.lang),
    );
  }, [audioTracks, candidates, activeCandidateIdx]);

  const selectAudioLanguage = (choice: AudioLanguageChoice) => {
    userPickedAudioRef.current = true;
    const activeCand = candidates[activeCandidateIdx];

    // 1. If the active stream embeds this audio track, switch track in-place without changing source
    if (choice.embeddedIdx !== null) {
      setSelectedAudio(choice.embeddedIdx);
      setSelectedAudioLang(choice.lang);
      if (compatActiveRef.current) {
        const curPos =
          compatOffsetSecRef.current + (videoRef.current?.currentTime || 0);
        compatAudioIdxRef.current = choice.embeddedIdx;
        attachCandidateAt(activeCandidateIdxRef.current, {
          forceCompat: true,
          startSec: curPos,
          audioIdx: choice.embeddedIdx,
          vtranscode: compatVTranscodeRef.current,
          audioOffsetMs: compatAudioOffsetMsRef.current,
          skipProbe: true,
        });
        showToast(`Audio: ${choice.lang}`);
        setActiveDrawer('none');
        return;
      }
      if (hlsRef.current) {
        hlsRef.current.audioTrack = choice.embeddedIdx;
      }
      const video = videoRef.current as
        | (HTMLVideoElement & {
            audioTracks?: ArrayLike<{ enabled: boolean }>;
          })
        | null;
      if (video?.audioTracks && video.audioTracks.length > 0) {
        for (let i = 0; i < video.audioTracks.length; i++) {
          video.audioTracks[i].enabled = i === choice.embeddedIdx;
        }
      } else if (!hlsRef.current && audioTracks.length > 1) {
        // Chrome does not expose HTMLVideoElement.audioTracks for MKV/MP4; switch track cleanly via compat stream copy
        const curPos = video
          ? compatActiveRef.current
            ? compatOffsetSecRef.current + (video.currentTime || 0)
            : video.currentTime || 0
          : 0;
        if (compatDurationSecRef.current <= 0 && video) {
          const knownDur =
            Number.isFinite(video.duration) && video.duration > 30
              ? video.duration
              : fallbackRuntimeSecRef.current;
          if (knownDur > 0) compatDurationSecRef.current = knownDur;
        }
        compatAudioIdxRef.current = choice.embeddedIdx;
        attachCandidateAt(activeCandidateIdxRef.current, {
          forceCompat: true,
          startSec: curPos,
          audioIdx: choice.embeddedIdx,
          vtranscode: compatVTranscodeRef.current,
          skipProbe: true,
        });
      }
      showToast(`Audio: ${choice.lang}`);
      setActiveDrawer('none');
      return;
    }

    // 2. If active quality/source ALREADY contains multiple languages including this language, change audio selection WITHOUT switching sources
    const activeAlreadyHasLang =
      Boolean(activeCand) &&
      activeCand.languages.length > 1 &&
      activeCand.languages.some(
        (l) => l.toLowerCase() === choice.lang.toLowerCase(),
      );

    if (activeAlreadyHasLang) {
      setSelectedAudioLang(choice.lang);
      const matchingEmbedded = audioTracks.find((t) =>
        `${t.label} ${t.lang ?? ''}`
          .toLowerCase()
          .includes(choice.lang.toLowerCase()),
      );
      if (matchingEmbedded) {
        setSelectedAudio(matchingEmbedded.index);
        if (hlsRef.current) {
          hlsRef.current.audioTrack = matchingEmbedded.index;
        }
      }
      showToast(`Audio: ${choice.lang}`);
      setActiveDrawer('none');
      return;
    }

    // 3. Otherwise, load the best source providing this language from current position
    if (choice.sourceIdx !== null && choice.sourceIdx !== activeCandidateIdx) {
      if (!isLive && videoRef.current) {
        const effCur = compatActiveRef.current
          ? compatOffsetSecRef.current + (videoRef.current.currentTime || 0)
          : videoRef.current.currentTime || 0;
        const bestPos = effCur > 1 ? effCur : currentTime;
        if (bestPos > 1) {
          resumeTimeSecRef.current = Math.floor(bestPos);
        }
      }
      setSelectedAudioLang(choice.lang);
      attachCandidateAt(choice.sourceIdx);
      showToast(`Audio: ${choice.lang}`);
      setActiveDrawer('none');
      return;
    }

    setSelectedAudioLang(choice.lang);
    showToast(`Audio: ${choice.lang}`);
    setActiveDrawer('none');
  };

  const applySubtitle = (trackIndex: number, label: string) => {
    setSelectedSubtitle(trackIndex);
    if (hlsRef.current) {
      hlsRef.current.subtitleTrack = trackIndex;
    }
    const video = videoRef.current;
    if (video && video.textTracks) {
      for (let i = 0; i < video.textTracks.length; i++) {
        video.textTracks[i].mode = i === trackIndex ? 'showing' : 'disabled';
      }
    }
    showToast(`Subtitles: ${label}`);
    setActiveDrawer('none');
  };

  const applySpeed = (rate: number) => {
    setPlaybackRate(rate);
    if (videoRef.current) videoRef.current.playbackRate = rate;
    showToast(`Speed: ${rate}x`);
  };

  const toggleFullscreen = useCallback(async () => {
    const el = containerRef.current as (HTMLDivElement & {
      webkitRequestFullscreen?: () => Promise<void> | void;
    }) | null;
    if (!el) return;
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
      webkitFullscreenEnabled?: boolean;
    };
    const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement;
    const fsAllowed = doc.fullscreenEnabled ?? doc.webkitFullscreenEnabled ?? true;
    try {
      if (!fsEl && fsAllowed && (el.requestFullscreen || el.webkitRequestFullscreen)) {
        if (el.requestFullscreen) {
          await el.requestFullscreen();
        } else if (el.webkitRequestFullscreen) {
          await el.webkitRequestFullscreen();
        }
        const ori = screen.orientation as unknown as {
          lock?: (mode: string) => Promise<void>;
        };
        await ori?.lock?.('landscape').catch(() => {});
        setIsFullscreen(true);
        return;
      }
      if (fsEl) {
        if (doc.exitFullscreen) {
          await doc.exitFullscreen();
        } else if (doc.webkitExitFullscreen) {
          await doc.webkitExitFullscreen();
        }
        setIsFullscreen(false);
        return;
      }
    } catch {
      // Fallback cleanly to portrait landscape toggle or fit cycle
    }
    if (isPortraitViewport) {
      setForceLandscape((f) => {
        const next = !f;
        showToast(next ? 'Landscape View' : 'Portrait View');
        return next;
      });
    } else {
      cycleFitMode();
    }
  }, [cycleFitMode, isPortraitViewport, showToast]);

  useEffect(() => {
    const onFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setIsFullscreen(Boolean(doc.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFs);
    document.addEventListener('webkitfullscreenchange', onFs);
    return () => {
      document.removeEventListener('fullscreenchange', onFs);
      document.removeEventListener('webkitfullscreenchange', onFs);
    };
  }, []);

  const wasDrawerOpenRef = useRef(false);
  useEffect(() => {
    if (activeDrawer !== 'none') {
      wasDrawerOpenRef.current = true;
      const t = window.setTimeout(() => {
        const drawerEl = containerRef.current?.querySelector<HTMLElement>(
          '[data-tv-scope="player-drawer"]',
        );
        if (!drawerEl) return;
        const focusEl =
          drawerEl.querySelector<HTMLElement>('[data-tv-autofocus="true"]') ??
          drawerEl.querySelector<HTMLElement>('button:not([disabled]), [tabindex="0"]');
        focusEl?.focus({ preventScroll: true });
      }, 40);
      return () => window.clearTimeout(t);
    } else if (wasDrawerOpenRef.current) {
      wasDrawerOpenRef.current = false;
      const t = window.setTimeout(() => {
        const target =
          settingsBtnRef.current ??
          containerRef.current?.querySelector<HTMLElement>('[data-tv-autofocus="true"]');
        target?.focus({ preventScroll: true });
      }, 40);
      return () => window.clearTimeout(t);
    }
  }, [activeDrawer]);

  const handleClose = useCallback(() => {
    persistProgress(true);
    try {
      const ori = screen.orientation as unknown as { unlock?: () => void };
      ori?.unlock?.();
    } catch {
      // ignore
    }
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    }
    onCloseRef.current();
  }, [persistProgress]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key;
      const lower = key.toLowerCase();
      const activeEl = document.activeElement as HTMLElement | null;
      const inPlayerUi = Boolean(
        activeEl &&
          containerRef.current?.contains(activeEl) &&
          activeEl !== containerRef.current &&
          activeEl !== videoRef.current,
      );

      if (
        key === 'Escape' ||
        key === 'Backspace' ||
        key === 'GoBack' ||
        key === 'BrowserBack' ||
        e.keyCode === 4 ||
        e.keyCode === 461 ||
        e.keyCode === 10009
      ) {
        e.preventDefault();
        if (activeDrawer !== 'none') {
          setActiveDrawer('none');
          scheduleHide();
        } else {
          handleClose();
        }
        return;
      }

      if (key === ' ' || lower === 'k' || key === 'MediaPlayPause') {
        e.preventDefault();
        togglePlay();
        return;
      }
      if (key === 'MediaPlay') {
        e.preventDefault();
        videoRef.current?.play().catch(() => {});
        return;
      }
      if (key === 'MediaPause') {
        e.preventDefault();
        videoRef.current?.pause();
        return;
      }
      if (key === 'MediaRewind') {
        e.preventDefault();
        seekBy(-10);
        return;
      }
      if (key === 'MediaFastForward') {
        e.preventDefault();
        seekBy(10);
        return;
      }

      if (key === 'ArrowLeft' || e.keyCode === 21) {
        if (activeDrawer === 'none' && (!controlsVisible || !inPlayerUi)) {
          e.preventDefault();
          seekBy(-10);
        }
        return;
      }
      if (key === 'ArrowRight' || e.keyCode === 22) {
        if (activeDrawer === 'none' && (!controlsVisible || !inPlayerUi)) {
          e.preventDefault();
          seekBy(10);
        }
        return;
      }

      if (
        (key === 'ArrowUp' ||
          key === 'ArrowDown' ||
          e.keyCode === 19 ||
          e.keyCode === 20) &&
        !controlsVisible &&
        activeDrawer === 'none'
      ) {
        e.preventDefault();
        setControlsVisible(true);
        scheduleHide();
        window.setTimeout(() => {
          const focusTarget = containerRef.current?.querySelector<HTMLElement>(
            '[data-tv-autofocus="true"]',
          );
          focusTarget?.focus({ preventScroll: true });
        }, 40);
        return;
      }

      if (
        (key === 'Enter' || key === 'DPAD_CENTER' || e.keyCode === 23) &&
        !controlsVisible &&
        activeDrawer === 'none' &&
        !inPlayerUi
      ) {
        e.preventDefault();
        togglePlay();
        setControlsVisible(true);
        scheduleHide();
        return;
      }

      if (lower === 'm') {
        toggleMute();
      } else if (lower === 'f') {
        toggleFullscreen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    activeDrawer,
    controlsVisible,
    handleClose,
    scheduleHide,
    seekBy,
    toggleFullscreen,
    toggleMute,
    togglePlay,
  ]);

  const handleSurfaceClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const isVerticalRotated = rect.height > rect.width * 1.5;
    const axisPos = isVerticalRotated ? e.clientY - rect.top : e.clientX - rect.left;
    const axisLen = isVerticalRotated ? rect.height : rect.width;
    const side: 'left' | 'right' = axisPos < axisLen / 2 ? 'left' : 'right';
    const now = Date.now();

    if (autoMutedByPolicyRef.current && videoRef.current) {
      autoMutedByPolicyRef.current = false;
      videoRef.current.muted = false;
      videoRef.current.volume = volumeRef.current > 0 ? volumeRef.current : 1;
      setMuted(false);
      showToast('Sound On');
    }

    if (activeDrawer !== 'none') {
      setActiveDrawer('none');
      scheduleHide();
      return;
    }

    if (
      now - lastTapRef.current.time < 280 &&
      lastTapRef.current.side === side
    ) {
      seekBy(side === 'left' ? -10 : 10);
      lastTapRef.current = { time: 0, side };
      return;
    }

    lastTapRef.current = { time: now, side };

    if (!controlsVisible) {
      setControlsVisible(true);
      scheduleHide();
      return;
    }

    if (hideTimerRef.current) window.clearTimeout(hideTimerRef.current);
    setControlsVisible(false);
    setVolumeOpen(false);
  };

  const handleVttUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (customVttUrl) URL.revokeObjectURL(customVttUrl);
    const url = URL.createObjectURL(file);
    setCustomVttUrl(url);
    const customIdx = subtitleTracks.length;
    setSubtitleTracks((prev) => [
      ...prev,
      { index: customIdx, label: file.name },
    ]);
    setSelectedSubtitle(customIdx);
    showToast(`Loaded: ${file.name}`);
  };

  const effectiveDuration =
    duration > 0
      ? duration
      : compatDurationSecRef.current > 0
        ? compatDurationSecRef.current
        : fallbackRuntimeSec;

  const displayCurrentTime =
    isScrubbingUi && scrubPreviewSec !== null ? scrubPreviewSec : currentTime;

  const progressPct =
    effectiveDuration > 0
      ? Math.min(100, Math.max(0, (displayCurrentTime / effectiveDuration) * 100))
      : 0;

  const calcScrubSecFromPointer = useCallback(
    (clientX: number, clientY: number): number | null => {
      const track = scrubberTrackRef.current;
      if (!track || effectiveDuration <= 0) return null;
      const rect = track.getBoundingClientRect();
      // Support both normal horizontal layout and CSS 90deg-rotated portrait landscape stage
      const isVerticalRotated = rect.height > rect.width * 1.5;
      const ratio = isVerticalRotated
        ? (clientY - rect.top) / Math.max(1, rect.height)
        : (clientX - rect.left) / Math.max(1, rect.width);
      const clampedRatio = Math.max(0, Math.min(1, ratio));
      return Math.round(clampedRatio * effectiveDuration);
    },
    [effectiveDuration],
  );

  const calcScrubSecRef = useRef(calcScrubSecFromPointer);
  calcScrubSecRef.current = calcScrubSecFromPointer;
  const seekToAbsoluteRef = useRef(seekToAbsolute);
  seekToAbsoluteRef.current = seekToAbsolute;
  const scheduleHideRef = useRef(scheduleHide);
  scheduleHideRef.current = scheduleHide;
  const effectiveDurationRef = useRef(effectiveDuration);
  effectiveDurationRef.current = effectiveDuration;

  // Non-passive native touch listeners on scrubber + capture-phase window listeners so Android Chrome
  // (including CSS rotate(90deg) landscape inside iframes) NEVER steals finger drags as scroll/pull-to-refresh!
  useEffect(() => {
    const track = scrubberTrackRef.current;
    if (!track || isLive) return;

    let activeTouchId: number | null = null;

    const findTouch = (list: TouchList): Touch | null => {
      if (activeTouchId === null) return list[0] ?? null;
      for (let i = 0; i < list.length; i++) {
        if (list[i].identifier === activeTouchId) return list[i];
      }
      return null;
    };

    const onWinTouchMove = (ev: TouchEvent) => {
      if (!isScrubbingRef.current) return;
      const t = findTouch(ev.touches);
      if (!t) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const sec = calcScrubSecRef.current(t.clientX, t.clientY);
      if (sec !== null) {
        pendingScrubSecRef.current = sec;
        setScrubPreviewSec(sec);
        setCurrentTime(sec);
      }
    };

    const cleanupWinTouch = () => {
      window.removeEventListener('touchmove', onWinTouchMove, true);
      window.removeEventListener('touchend', onWinTouchEnd, true);
      window.removeEventListener('touchcancel', onWinTouchCancel, true);
      activeTouchId = null;
    };

    const onWinTouchEnd = (ev: TouchEvent) => {
      if (!isScrubbingRef.current) return;
      const t = findTouch(ev.changedTouches);
      if (activeTouchId !== null && !t) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      const sec =
        (t ? calcScrubSecRef.current(t.clientX, t.clientY) : null) ??
        pendingScrubSecRef.current;
      isScrubbingRef.current = false;
      pendingScrubSecRef.current = null;
      setIsScrubbingUi(false);
      setScrubPreviewSec(null);
      cleanupWinTouch();
      if (sec !== null && Number.isFinite(sec)) {
        seekToAbsoluteRef.current(sec, true);
      }
      scheduleHideRef.current();
    };

    const onWinTouchCancel = () => {
      if (!isScrubbingRef.current) return;
      isScrubbingRef.current = false;
      pendingScrubSecRef.current = null;
      setIsScrubbingUi(false);
      setScrubPreviewSec(null);
      cleanupWinTouch();
      scheduleHideRef.current();
    };

    const onTouchStart = (ev: TouchEvent) => {
      if (effectiveDurationRef.current <= 0) return;
      const t = ev.changedTouches[0];
      if (!t) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      if (hideTimerRef.current) {
        window.clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      activeTouchId = t.identifier;
      isScrubbingRef.current = true;
      setIsScrubbingUi(true);
      const sec = calcScrubSecRef.current(t.clientX, t.clientY);
      if (sec !== null) {
        pendingScrubSecRef.current = sec;
        setScrubPreviewSec(sec);
        setCurrentTime(sec);
      }
      window.addEventListener('touchmove', onWinTouchMove, { passive: false, capture: true });
      window.addEventListener('touchend', onWinTouchEnd, { passive: false, capture: true });
      window.addEventListener('touchcancel', onWinTouchCancel, { passive: false, capture: true });
    };

    track.addEventListener('touchstart', onTouchStart, { passive: false });
    return () => {
      track.removeEventListener('touchstart', onTouchStart);
      cleanupWinTouch();
    };
  }, [hasFirstFrame, isLive, resolving, error]);

  const backdropPoster = useMemo(
    () => imageUrl(item.backdropPath || item.posterPath, 780),
    [item.backdropPath, item.posterPath],
  );

  const activeQualityBadge = useMemo(() => {
    if (selectedQuality >= 0) {
      const found = qualityOptions.find((q) => q.index === selectedQuality);
      if (found) return found.label.replace(/\s*\(.+\)/, '');
    }
    const raw = detectedResolution || candidates[activeCandidateIdx]?.quality || '';
    const match = raw.match(/(2160p|4K|1440p|1080p|720p|480p|360p|HD)/i);
    return match ? match[1] : 'Quality';
  }, [activeCandidateIdx, candidates, detectedResolution, qualityOptions, selectedQuality]);

  // Enforce landscape layout cleanly even on portrait mobile screens when OS orientation lock is unavailable
  const rotatePortraitToLandscape = isPortraitViewport && forceLandscape;
  const showPreplayBackdrop = !error && (resolving || !hasFirstFrame);
  const showRebufferOverlay = !error && !resolving && hasFirstFrame && buffering;

  return (
    <div
      ref={containerRef}
      data-tv-scope="player"
      data-tv-hud-open={controlsVisible || activeDrawer !== 'none' || Boolean(error) ? 'true' : 'false'}
      style={{
        ...shimmerVars,
        ...(rotatePortraitToLandscape
          ? {
              width: '100vh',
              height: '100vw',
              top: '50%',
              left: '50%',
              transform: 'translate(-50%, -50%) rotate(90deg)',
            }
          : undefined),
      }}
      onPointerMove={(e) => {
        if (e.pointerType === 'mouse') {
          scheduleHide();
        }
      }}
      onClick={handleSurfaceClick}
      className="fixed inset-0 z-50 bg-black flex flex-col justify-between select-none overflow-hidden overscroll-none touch-none"
    >
      <video
        ref={videoRef}
        playsInline
        controls={false}
        disablePictureInPicture
        poster={TRANSPARENT_VIDEO_POSTER}
        preload="auto"
        crossOrigin={customVttUrl ? 'anonymous' : undefined}
        style={{ objectFit: fitMode }}
        className={`pointer-events-none absolute inset-0 w-full h-full bg-black transition-opacity duration-200 ${
          hasFirstFrame ? 'opacity-100' : 'opacity-0'
        } ${
          fitMode === 'cover'
            ? 'object-cover'
            : fitMode === 'fill'
              ? 'object-fill'
              : 'object-contain'
        } ${
          subtitleSize === 'lg'
            ? 'text-xl'
            : subtitleSize === 'sm'
              ? 'text-xs'
              : 'text-base'
        }`}
        onLoadedData={() => {
          if (initialSeekInFlightRef.current) return;
          setHasFirstFrame(true);
          sourceLockedRef.current = true;
          const mediaDur = readMediaDurationSec(videoRef.current);
          if (!compatActiveRef.current && mediaDur > 30) {
            compatDurationSecRef.current = mediaDur;
            setDuration((prev) => (prev > 30 ? prev : mediaDur));
          }
          if (stallTimerRef.current) {
            window.clearTimeout(stallTimerRef.current);
            stallTimerRef.current = null;
          }
        }}
        onPlay={() => {
          setPlaying(true);
          scheduleHide();
        }}
        onPause={() => {
          setPlaying(false);
          setBuffering(false);
          clearMidStallTimer();
          clearGlobalTimeout();
          persistProgress();
          setControlsVisible(true);
        }}
        onWaiting={() => {
          const v = videoRef.current;
          if (!v || v.paused || error || initialSeekInFlightRef.current) return;
          setBuffering(true);
          if (!sourceLockedRef.current) {
            startGlobalTimeout(playbackEpochRef.current);
          } else {
            // Auto-recover if mid-playback buffering hangs > 6.5s (HLS / native / compat)
            startMidStallTimer(playbackEpochRef.current);
          }
        }}
        onStalled={() => {
          const v = videoRef.current;
          if (!v || v.paused || error) return;
          if (!sourceLockedRef.current && !candidateStartedRef.current) {
            startGlobalTimeout(playbackEpochRef.current);
          } else {
            setBuffering(true);
            startMidStallTimer(playbackEpochRef.current);
          }
        }}
        onCanPlay={() => {
          if (initialSeekInFlightRef.current) return;
          if (videoRef.current && videoRef.current.readyState >= 2) {
            sourceLockedRef.current = true;
            setHasFirstFrame(true);
            const mediaDur = readMediaDurationSec(videoRef.current);
            if (!compatActiveRef.current && mediaDur > 30) {
              compatDurationSecRef.current = mediaDur;
              setDuration((prev) => (prev > 30 ? prev : mediaDur));
            }
            if (stallTimerRef.current) {
              window.clearTimeout(stallTimerRef.current);
              stallTimerRef.current = null;
            }
          }
          if (candidateStartedRef.current) {
            setBuffering(false);
            clearMidStallTimer();
          }
        }}
        onSeeked={() => {
          initialSeekInFlightRef.current = false;
          const v = videoRef.current;
          if (v) {
            const pendingTarget = pendingSeekTargetRef.current;
            // Immediate snap-back-to-0 detection on native non-HLS streams (only when seek truly settled)
            if (
              !compatActiveRef.current &&
              !hlsRef.current &&
              !v.seeking &&
              v.readyState >= 2 &&
              pendingTarget !== null &&
              pendingTarget > 12 &&
              v.currentTime < 3 &&
              candidatesRef.current[activeCandidateIdxRef.current]?.rangeSupported === false
            ) {
              if (seekVerifyTimerRef.current) {
                window.clearTimeout(seekVerifyTimerRef.current);
                seekVerifyTimerRef.current = null;
              }
              attachCandidateAt(activeCandidateIdxRef.current, {
                forceCompat: true,
                startSec: pendingTarget,
                audioIdx: compatAudioIdxRef.current,
                vtranscode: compatVTranscodeRef.current,
                skipProbe: true,
              });
              return;
            }
            if (pendingTarget !== null && Math.abs(v.currentTime - pendingTarget) <= 15) {
              pendingSeekTargetRef.current = null;
              if (seekVerifyTimerRef.current) {
                window.clearTimeout(seekVerifyTimerRef.current);
                seekVerifyTimerRef.current = null;
              }
            }
            lastProgressSecRef.current = v.currentTime;
          }
          if (v && v.readyState >= 2) {
            setBuffering(false);
            clearMidStallTimer();
          }
        }}
        onPlaying={() => {
          setHasFirstFrame(true);
          setBuffering(false);
          midStallRetriesRef.current = 0;
          compatCopyRetriedRef.current = false;
          clearMidStallTimer();
          sourceLockedRef.current = true;
          candidateStartedRef.current = true;
          const mediaDur = readMediaDurationSec(videoRef.current);
          if (!compatActiveRef.current && mediaDur > 30) {
            compatDurationSecRef.current = mediaDur;
            setDuration((prev) => (prev > 30 ? prev : mediaDur));
          } else if (
            !isLive &&
            !durationProbeRequestedRef.current &&
            mediaDur <= 30 &&
            compatDurationSecRef.current <= 30 &&
            fallbackRuntimeSecRef.current <= 30
          ) {
            durationProbeRequestedRef.current = true;
            const activeCand = candidatesRef.current[activeCandidateIdxRef.current];
            const probeUrl = activeCand?.directUrl || activeCand?.url || '';
            if (probeUrl && isCompatEligibleUrl(probeUrl)) {
              const epochAtProbe = playbackEpochRef.current;
              void fetchStreamInfo(probeUrl, activeCand?.headers)
                .then((info) => {
                  if (
                    unmountedRef.current ||
                    playbackEpochRef.current !== epochAtProbe ||
                    !info ||
                    info.durationSec <= 30
                  ) {
                    return;
                  }
                  compatDurationSecRef.current = info.durationSec;
                  setDuration((prev) => (prev > 30 ? prev : info.durationSec));
                })
                .catch(() => {});
            }
          }
          if (stallTimerRef.current) {
            window.clearTimeout(stallTimerRef.current);
            stallTimerRef.current = null;
          }
          clearGlobalTimeout();
        }}
        onTimeUpdate={() => {
          const v = videoRef.current;
          if (!v) return;
          const rawCt = v.currentTime ?? 0;
          const ct = compatActiveRef.current
            ? compatOffsetSecRef.current + rawCt
            : rawCt;
          // Keep scrubber & timestamp smoothly locked to user's seek target while seeking
          if (!isScrubbingRef.current && !(pendingSeekTargetRef.current !== null && v.seeking)) {
            setCurrentTime(ct);
          }
          if (!compatActiveRef.current && duration <= 30) {
            const mediaDur = readMediaDurationSec(v);
            if (mediaDur > 30) {
              compatDurationSecRef.current = mediaDur;
              setDuration(mediaDur);
            }
          }
          if (
            !v.paused &&
            (lastProgressSecRef.current < 0
              ? rawCt > 0.05
              : Math.abs(rawCt - lastProgressSecRef.current) > 0.05)
          ) {
            const nowMs = Date.now();
            if (lastAudioTickMsRef.current > 0) {
              const delta = nowMs - lastAudioTickMsRef.current;
              if (delta > 0 && delta < 1500) {
                playedMsSinceAttachRef.current += delta;
              }
            }
            lastAudioTickMsRef.current = nowMs;
            lastProgressSecRef.current = rawCt;
            sourceLockedRef.current = true;
            candidateStartedRef.current = true;
            midStallRetriesRef.current = 0;
            compatCopyRetriedRef.current = false;
            setBuffering(false);
            if (stallTimerRef.current) {
              window.clearTimeout(stallTimerRef.current);
              stallTimerRef.current = null;
            }
            clearMidStallTimer();
            clearGlobalTimeout();
          }
          const compatEffDur =
            compatDurationSecRef.current > 0
              ? compatDurationSecRef.current
              : fallbackRuntimeSecRef.current;
          const mediaDurNow = readMediaDurationSec(v);
          const effDur =
            compatActiveRef.current && compatEffDur > 0
              ? compatEffDur
              : mediaDurNow > 0
                ? mediaDurNow
                : compatEffDur;
          // Prefetch & warm Next Episode once current episode plays smoothly for 6s so clicking
          // "Next EP" at ANY time (early or at the end) starts playing immediately with zero misses!
          if (
            nextEpisode &&
            ct >= 6 &&
            prefetchedNextRef.current !== `${nextEpisode.season}:${nextEpisode.episode}`
          ) {
            prefetchedNextRef.current = `${nextEpisode.season}:${nextEpisode.episode}`;
            prefetchPlaybackCandidates(item, nextEpisode.season, nextEpisode.episode);
          }
          if (v.buffered.length > 0 && Number.isFinite(effDur) && effDur > 0) {
            let bestEnd = 0;
            for (let bi = 0; bi < v.buffered.length; bi++) {
              const bStart = v.buffered.start(bi);
              const bEnd = v.buffered.end(bi);
              if (rawCt >= bStart - 1 && rawCt <= bEnd + 1) {
                bestEnd = bEnd;
                break;
              }
              if (bEnd > bestEnd) bestEnd = bEnd;
            }
            const end =
              (compatActiveRef.current ? compatOffsetSecRef.current : 0) +
              bestEnd;
            setBufferedPct(Math.min(100, (end / effDur) * 100));
          }
        }}
        onDurationChange={() => {
          const vDur = readMediaDurationSec(videoRef.current);
          if (compatActiveRef.current) {
            const lockedDur =
              compatDurationSecRef.current > 0
                ? compatDurationSecRef.current
                : fallbackRuntimeSecRef.current;
            if (lockedDur > 0) {
              setDuration(lockedDur);
            }
            return;
          }
          if (vDur > 0) {
            if (vDur > 30) {
              compatDurationSecRef.current = vDur;
            }
            setDuration((prev) => (vDur > 30 || prev <= 0 ? vDur : prev));
          }
        }}
        onEnded={() => {
          const v = videoRef.current;
          const effCur = compatActiveRef.current
            ? compatOffsetSecRef.current + (v?.currentTime || 0)
            : v?.currentTime || 0;
          const effDur =
            compatActiveRef.current && compatDurationSecRef.current > 0
              ? compatDurationSecRef.current
              : v?.duration || 0;
          const genuinelyFinished =
            Number.isFinite(effDur) && effDur > 60 && effCur >= effDur - 25;
          if (!isLive && genuinelyFinished && nextEpisode && onPlayNextEpisodeRef.current) {
            persistProgress(true);
            onPlayNextEpisodeRef.current(nextEpisode);
          }
        }}
      >
        {(candidates[activeCandidateIdx]?.subtitles ?? []).map((sub, sIdx) => (
          <track
            key={`${sub.lang}-${sIdx}`}
            kind="subtitles"
            src={sub.url}
            label={sub.lang}
            srcLang={sub.lang.slice(0, 2).toLowerCase()}
          />
        ))}
        {customVttUrl && (
          <track
            kind="subtitles"
            src={customVttUrl}
            label="Custom Subtitle"
            default
          />
        )}
      </video>

      {/* Tap-for-Sound Unmute Pill if browser autoplay policy muted audio */}
      {muted && playing && !resolving && hasFirstFrame && !error && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            autoMutedByPolicyRef.current = false;
            if (videoRef.current) {
              videoRef.current.muted = false;
              videoRef.current.volume = volumeRef.current > 0 ? volumeRef.current : 1;
            }
            setMuted(false);
            showToast('Sound On');
          }}
          className="absolute top-16 left-1/2 -translate-x-1/2 z-30 px-4 py-2 rounded-full bg-white text-black text-xs font-extrabold tracking-wide shadow-2xl flex items-center gap-2 cursor-pointer"
        >
          <VolumeX size={15} />
          <span>Tap for Sound</span>
        </button>
      )}

      {/* Center Status Toast */}
      {toastMsg && !(muted && playing) && (
        <div className="pointer-events-none absolute top-16 left-1/2 -translate-x-1/2 z-30 px-4 py-1.5 rounded-full bg-black/85 border border-white/15 text-white text-xs font-bold tracking-wide shadow-xl">
          {toastMsg}
        </div>
      )}

      {/* Clean Pre-Playback Backdrop (completely replaces Android WebView's grey default video poster) */}
      {showPreplayBackdrop && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#06060B] pointer-events-none z-10 overflow-hidden px-6 text-center">
          {backdropPoster && (
            <img
              src={backdropPoster}
              alt=""
              aria-hidden="true"
              referrerPolicy="no-referrer"
              className="absolute inset-0 w-full h-full object-cover opacity-25 scale-105 blur-xl"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-b from-black/80 via-black/70 to-black/90" />
          <div className="relative z-10 flex flex-col items-center max-w-md">
            <div
              style={{ borderTopColor: platform.color === '#FFFFFF' ? '#E50914' : platform.color }}
              className="w-11 h-11 rounded-full border-[3px] border-white/15 animate-spin"
            />
            <p className="mt-4 text-white font-display font-extrabold text-base sm:text-lg tracking-tight line-clamp-1">
              {title}
            </p>
            {activeSeason !== undefined && activeEpisode !== undefined && (
              <p className="mt-0.5 text-white/60 text-xs font-semibold tabular-nums">
                Season {activeSeason} · Episode {activeEpisode}
              </p>
            )}
            <p className="mt-2 text-white/70 font-medium text-xs tracking-wide">
              {resolving ? 'Loading stream…' : 'Starting playback…'}
            </p>
          </div>
        </div>
      )}

      {/* Minimal Mid-Playback Re-Buffering Spinner */}
      {showRebufferOverlay && (
        <div className="absolute inset-0 flex flex-col items-center justify-center bg-black/35 pointer-events-none z-10">
          <div
            style={{ borderTopColor: platform.color === '#FFFFFF' ? '#E50914' : platform.color }}
            className="w-11 h-11 rounded-full border-[3px] border-white/20 animate-spin"
          />
          <p className="mt-3 text-white/90 font-semibold text-xs tracking-wide">
            Buffering…
          </p>
        </div>
      )}

      {error && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="absolute inset-0 flex flex-col items-center justify-center bg-black/90 z-30 px-6 text-center gap-4"
        >
          <p className="text-white font-bold text-base max-w-md">{error}</p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            {candidates.length > 1 && (
              <button
                type="button"
                data-tv-autofocus="true"
                onClick={() => {
                  setError(null);
                  setSettingsTab('source');
                  setActiveDrawer('settings');
                }}
                style={{ backgroundColor: platform.color }}
                className="px-5 py-2.5 rounded-xl text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
              >
                <Settings size={15} />
                Switch Source ({candidates.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                if (!isLive && currentTime > 2) {
                  resumeTimeSecRef.current = Math.floor(currentTime);
                }
                if (
                  !directUrl &&
                  (candidatesRef.current.length === 0 || freshReloadTriedRef.current)
                ) {
                  freshReloadTriedRef.current = false;
                  invalidatePlaybackCache(item, activeSeason, activeEpisode);
                  void initPlayback(true);
                } else {
                  attachCandidateAt(activeCandidateIdxRef.current);
                }
              }}
              className="px-5 py-2.5 rounded-xl bg-white/15 hover:bg-white/25 text-white font-bold text-sm flex items-center gap-2 cursor-pointer"
            >
              <RefreshCw size={15} />
              Retry
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="px-5 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-sm cursor-pointer"
            >
              Back
            </button>
          </div>
        </div>
      )}

      {/* Top Bar — Back Button + Clean Title / S·E Info + Quality Badge + Settings (on YT embed) + Close */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`relative z-20 px-4 sm:px-6 pt-4 pb-6 bg-gradient-to-b from-black/85 via-black/45 to-transparent flex items-center justify-between gap-3 transition-opacity duration-200 ${
          controlsVisible || !playing || resolving || !hasFirstFrame || buffering || Boolean(error)
            ? 'opacity-100'
            : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={handleClose}
            className="px-3.5 py-2 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white flex items-center gap-1.5 cursor-pointer transition-colors shrink-0 backdrop-blur-md"
            title="Back to details"
          >
            <ArrowLeft size={18} />
            <span className="text-xs font-bold pr-0.5">Back</span>
          </button>

          <div className="min-w-0 flex items-center gap-2">
            {activeSeason !== undefined && activeEpisode !== undefined && (
              <span className="px-2 py-0.5 rounded bg-white text-black text-[11px] font-black tracking-tight shrink-0 tabular-nums">
                S{activeSeason} · E{activeEpisode}
              </span>
            )}
            <div className="min-w-0">
              <p className="text-white text-sm sm:text-base font-extrabold truncate leading-tight">
                {title}
              </p>
              {currentEpisodeMeta?.title && (
                <p className="text-white/65 text-[11px] font-semibold truncate">
                  {currentEpisodeMeta.title}
                </p>
              )}
            </div>
          </div>

          {isLive && (
            <span className="px-2.5 py-0.5 rounded bg-red-600 text-white text-[11px] font-black tracking-wider shrink-0">
              LIVE
            </span>
          )}
          {detectedResolution && !resolving && hasFirstFrame && (
            <span className="hidden sm:inline-block px-2 py-0.5 rounded bg-white/10 border border-white/15 text-white/85 text-[11px] font-bold shrink-0">
              {activeQualityBadge}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleClose}
            className="w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 border border-white/15 text-white flex items-center justify-center cursor-pointer transition-colors shrink-0 backdrop-blur-md"
            title="Close player"
          >
            <X size={20} strokeWidth={2.2} />
          </button>
        </div>
      </div>

      {/* Center Transport Stage — ONLY Clean Rewind / Play-Pause / Forward */}
      {!resolving && hasFirstFrame && !buffering && !error && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`relative z-10 flex items-center justify-center gap-10 sm:gap-16 transition-opacity duration-200 ${
            controlsVisible || !playing
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none'
          }`}
        >
          {!isLive && (
            <button
              type="button"
              onClick={() => seekBy(-10)}
              className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-black/45 hover:bg-black/70 border border-white/15 backdrop-blur-md text-white flex items-center justify-center cursor-pointer transition-transform active:scale-90 shadow-xl"
              title="Rewind 10s"
            >
              <RotateCcw size={28} strokeWidth={2} />
              <span className="absolute text-[10px] font-black mt-0.5 tabular-nums">10</span>
            </button>
          )}

          <button
            type="button"
            data-tv-autofocus="true"
            onClick={togglePlay}
            className="w-18 h-18 sm:w-20 sm:h-20 rounded-full bg-black/55 hover:bg-black/75 border border-white/25 backdrop-blur-md text-white flex items-center justify-center cursor-pointer transition-transform active:scale-90 shadow-2xl"
            title={playing ? 'Pause' : 'Play'}
          >
            {playing ? (
              <Pause size={38} className="fill-white" />
            ) : (
              <Play size={38} className="fill-white ml-1" />
            )}
          </button>

          {!isLive && (
            <button
              type="button"
              onClick={() => seekBy(10)}
              className="relative w-14 h-14 sm:w-16 sm:h-16 rounded-full bg-black/45 hover:bg-black/70 border border-white/15 backdrop-blur-md text-white flex items-center justify-center cursor-pointer transition-transform active:scale-90 shadow-xl"
              title="Forward 10s"
            >
              <RotateCw size={28} strokeWidth={2} />
              <span className="absolute text-[10px] font-black mt-0.5 tabular-nums">10</span>
            </button>
          )}
        </div>
      )}

      {/* Bottom Web-Style Media Player Control Bar */}
      {!resolving && hasFirstFrame && !error && (
        <div
          onClick={(e) => e.stopPropagation()}
          className={`relative z-20 px-4 sm:px-6 pb-4 pt-10 bg-gradient-to-t from-black/95 via-black/75 to-transparent space-y-2.5 transition-opacity duration-200 ${
            controlsVisible || !playing || buffering || activeDrawer !== 'none' || isScrubbingUi
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none'
          }`}
        >
          {/* Next EP Pill right above scrubber on bottom-right */}
          {nextEpisode && onPlayNextEpisode && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  persistProgress();
                  onPlayNextEpisode(nextEpisode);
                }}
                className="px-4 py-1.5 rounded-lg bg-white hover:bg-white/90 text-black font-extrabold text-xs sm:text-sm flex items-center gap-1.5 shadow-xl cursor-pointer transition-colors whitespace-nowrap"
              >
                <Play size={14} className="fill-black" />
                <span>Next EP</span>
              </button>
            </div>
          )}

          {/* Smooth Full-Width Touch & Mouse Scrubber Track (Non-Passive Touch + Window Drag Tracking) */}
          {!isLive && (
            <div className="flex items-center gap-3">
              <span className="text-white/90 text-[11px] sm:text-xs font-mono font-semibold shrink-0 tabular-nums min-w-[3.5rem] w-auto whitespace-nowrap text-right">
                {formatTime(displayCurrentTime)}
              </span>
              <div
                ref={scrubberTrackRef}
                role="slider"
                tabIndex={0}
                aria-label="Seek timeline"
                aria-valuemin={0}
                aria-valuemax={Math.round(effectiveDuration)}
                aria-valuenow={Math.round(displayCurrentTime)}
                onClick={(e) => e.stopPropagation()}
                onMouseDown={(e) => {
                  if (e.button !== 0 || effectiveDuration <= 0) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (hideTimerRef.current) {
                    window.clearTimeout(hideTimerRef.current);
                    hideTimerRef.current = null;
                  }
                  isScrubbingRef.current = true;
                  setIsScrubbingUi(true);
                  const startSec = calcScrubSecRef.current(e.clientX, e.clientY);
                  if (startSec !== null) {
                    pendingScrubSecRef.current = startSec;
                    setScrubPreviewSec(startSec);
                    setCurrentTime(startSec);
                  }
                  const onWinMove = (me: MouseEvent) => {
                    if (!isScrubbingRef.current) return;
                    const s = calcScrubSecRef.current(me.clientX, me.clientY);
                    if (s !== null) {
                      pendingScrubSecRef.current = s;
                      setScrubPreviewSec(s);
                      setCurrentTime(s);
                    }
                  };
                  const onWinUp = (me: MouseEvent) => {
                    window.removeEventListener('mousemove', onWinMove);
                    window.removeEventListener('mouseup', onWinUp);
                    if (!isScrubbingRef.current) return;
                    const finalSec =
                      calcScrubSecRef.current(me.clientX, me.clientY) ??
                      pendingScrubSecRef.current;
                    isScrubbingRef.current = false;
                    pendingScrubSecRef.current = null;
                    setIsScrubbingUi(false);
                    setScrubPreviewSec(null);
                    if (finalSec !== null && Number.isFinite(finalSec)) {
                      seekToAbsoluteRef.current(finalSec, true);
                    }
                    scheduleHideRef.current();
                  };
                  window.addEventListener('mousemove', onWinMove);
                  window.addEventListener('mouseup', onWinUp);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft' || e.keyCode === 21) {
                    e.preventDefault();
                    seekBy(-10);
                  } else if (e.key === 'ArrowRight' || e.keyCode === 22) {
                    e.preventDefault();
                    seekBy(10);
                  }
                }}
                className="relative flex-1 h-12 flex items-center group cursor-pointer touch-none select-none outline-none"
              >
                {/* Live Floating Timestamp Preview Bubble while Dragging */}
                {isScrubbingUi && scrubPreviewSec !== null && (
                  <div
                    style={{ left: `clamp(30px, ${progressPct}%, calc(100% - 30px))` }}
                    className="pointer-events-none absolute -top-6 -translate-x-1/2 px-2.5 py-0.5 rounded-md bg-black/95 border border-white/25 text-white text-xs font-mono font-bold tabular-nums shadow-xl whitespace-nowrap z-20"
                  >
                    {formatTime(scrubPreviewSec)}
                  </div>
                )}
                {/* Track Bar */}
                <div
                  className={`relative w-full rounded-full bg-white/25 overflow-hidden transition-all ${
                    isScrubbingUi ? 'h-[7px]' : 'h-[4px] group-hover:h-[6px]'
                  }`}
                >
                  <div
                    style={{ width: `${Math.min(100, Math.max(0, bufferedPct))}%` }}
                    className="absolute inset-y-0 left-0 bg-white/40"
                  />
                  <div
                    style={{ width: `${progressPct}%` }}
                    className="absolute inset-y-0 left-0 bg-[#E50914]"
                  />
                </div>
                {/* Thumb */}
                <div
                  style={{ left: `calc(${progressPct}% - 9px)` }}
                  className={`pointer-events-none absolute w-[18px] h-[18px] rounded-full bg-[#E50914] ring-2 ring-white shadow-lg transition-transform ${
                    isScrubbingUi ? 'scale-125' : 'group-hover:scale-110'
                  }`}
                />
              </div>
              <span className="text-white/75 text-[11px] sm:text-xs font-mono font-semibold shrink-0 tabular-nums min-w-[3.5rem] w-auto whitespace-nowrap">
                {effectiveDuration > 0 ? formatTime(effectiveDuration) : '--:--'}
              </span>
            </div>
          )}

          {/* Cleanly Separated Bottom Controls Row */}
          <div className="flex items-center justify-between gap-2 pt-0.5">
            {/* Left Group: Play/Pause, Quick -10/+10 on Desktop/TV, Volume Slider */}
            <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
              <button
                type="button"
                onClick={togglePlay}
                className="p-2 rounded-lg text-white hover:bg-white/10 cursor-pointer transition-colors shrink-0"
                title={playing ? 'Pause' : 'Play'}
              >
                {playing ? (
                  <Pause size={19} className="fill-white" />
                ) : (
                  <Play size={19} className="fill-white" />
                )}
              </button>

              {!isLive && (
                <div className="hidden md:flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => seekBy(-10)}
                    className="px-2 py-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/10 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
                    title="Rewind 10 seconds"
                  >
                    <RotateCcw size={15} />
                    <span className="tabular-nums">-10s</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => seekBy(10)}
                    className="px-2 py-1.5 rounded-lg text-white/85 hover:text-white hover:bg-white/10 text-xs font-bold flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap"
                    title="Forward 10 seconds"
                  >
                    <RotateCw size={15} />
                    <span className="tabular-nums">+10s</span>
                  </button>
                </div>
              )}

              <div
                className="flex items-center gap-1.5 shrink-0"
                onMouseEnter={() => setVolumeOpen(true)}
                onMouseLeave={() => setVolumeOpen(false)}
              >
                <button
                  type="button"
                  onClick={toggleMute}
                  className="p-2 rounded-lg text-white hover:bg-white/10 cursor-pointer transition-colors"
                  title="Mute / Unmute"
                >
                  {muted || volume === 0 ? (
                    <VolumeX size={19} />
                  ) : (
                    <Volume2 size={19} />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={muted ? 0 : volume}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setVolume(v);
                    setMuted(v === 0);
                    if (videoRef.current) {
                      videoRef.current.volume = v;
                      videoRef.current.muted = v === 0;
                    }
                  }}
                  className={`${
                    volumeOpen ? 'w-16 sm:w-20' : 'hidden sm:block sm:w-16 lg:w-20'
                  } accent-[#E50914] cursor-pointer h-1`}
                />
              </div>

              {isLive && (
                <span className="text-[#22C55E] text-xs font-bold shrink-0 px-1.5">
                  ● LIVE STREAM
                </span>
              )}
            </div>

            {/* Right Group: Clean Minimal Controls — Episodes (Series Only) | Settings | Fit | Fullscreen */}
            <div data-tv-rail="true" className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              {episodes.length > 0 && (
                <button
                  ref={episodesBtnRef}
                  type="button"
                  onClick={() =>
                    setActiveDrawer((d) =>
                      d === 'episodes' ? 'none' : 'episodes',
                    )
                  }
                  className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-bold cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                    activeDrawer === 'episodes'
                      ? 'bg-white text-black'
                      : 'text-white/90 hover:bg-white/15'
                  }`}
                  title="Episodes & Seasons"
                >
                  <Layers size={16} />
                  <span className="hidden sm:inline">Episodes</span>
                </button>
              )}

              {/* Unified Settings Button (Source | Quality | Language) */}
              <button
                ref={settingsBtnRef}
                type="button"
                onClick={() => {
                  triggerBackgroundSourcesLoad();
                  setActiveDrawer((d) => (d === 'settings' ? 'none' : 'settings'));
                }}
                className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-bold cursor-pointer transition-colors whitespace-nowrap shrink-0 ${
                  activeDrawer === 'settings'
                    ? 'bg-white text-black'
                    : 'bg-white/10 text-white hover:bg-white/20'
                }`}
                title="Settings (Source, Quality, Language)"
              >
                <Settings size={15} />
                <span>Settings</span>
              </button>

              {/* Direct Screen Fit Toggle (Fit -> Zoom Fill -> Stretch) */}
              <button
                type="button"
                onClick={cycleFitMode}
                className="px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-xs font-bold text-white/90 hover:bg-white/15 cursor-pointer transition-colors whitespace-nowrap shrink-0"
                title="Change Screen Fit (Fit / Zoom Fill / Stretch)"
              >
                <Scaling size={15} />
                <span>
                  {fitMode === 'cover' ? 'Fill' : fitMode === 'fill' ? 'Stretch' : 'Fit'}
                </span>
              </button>

              {/* Fullscreen Toggle */}
              <button
                type="button"
                onClick={toggleFullscreen}
                className="p-2 rounded-lg text-white/90 hover:bg-white/15 cursor-pointer transition-colors shrink-0"
                title="Fullscreen"
              >
                {isFullscreen ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Clean Unified Settings Drawer (Source | Quality | Language) & Episodes Sheet */}
      {activeDrawer !== 'none' && (
        <div
          data-tv-scope="player-drawer"
          onClick={(e) => e.stopPropagation()}
          className="absolute right-4 bottom-20 sm:bottom-24 z-30 w-80 sm:w-96 max-h-[68%] rounded-2xl bg-[#10121B]/95 backdrop-blur-xl border border-white/15 shadow-2xl flex flex-col overflow-hidden"
        >
          <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
            <h3 className="text-white font-extrabold text-sm">
              {activeDrawer === 'settings' ? 'Settings' : 'Seasons & Episodes'}
            </h3>
            <button
              type="button"
              onClick={() => setActiveDrawer('none')}
              className="p-1 rounded-full hover:bg-white/10 text-white/75 cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>

          {activeDrawer === 'settings' && (
            <div data-tv-rail="true" className="px-3 pt-2.5 pb-1.5 border-b border-white/10 grid grid-cols-3 gap-1.5 shrink-0">
              {(['source', 'quality', 'language'] as const).map((tabKey) => {
                const isTab = settingsTab === tabKey;
                const label =
                  tabKey === 'source'
                    ? 'Source'
                    : tabKey === 'quality'
                      ? 'Quality'
                      : 'Language';
                return (
                  <button
                    key={tabKey}
                    type="button"
                    data-tv-autofocus={isTab ? 'true' : undefined}
                    onClick={() => {
                      if (tabKey === 'source' || tabKey === 'language') {
                        triggerBackgroundSourcesLoad();
                      }
                      setSettingsTab(tabKey);
                    }}
                    className={`py-2 rounded-lg text-xs font-extrabold tracking-wide cursor-pointer transition-colors ${
                      isTab
                        ? 'bg-[#E50914] text-white shadow'
                        : 'bg-white/5 text-white/75 hover:bg-white/10 hover:text-white'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="p-3 overflow-y-auto space-y-3 text-xs">
            {/* TAB 1: SOURCE */}
            {activeDrawer === 'settings' && settingsTab === 'source' && (
              <>
                {bgSourcesLoading && (
                  <div className="px-3 py-2 rounded-lg bg-white/5 border border-white/10 text-white/75 text-[11px] flex items-center gap-2">
                    <Loader2 size={12} className="animate-spin text-[#E50914] shrink-0" />
                    <span>Loading more sources…</span>
                  </div>
                )}

                <div>
                  <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1.5">
                    Available Sources ({candidates.length})
                  </p>
                  <div className="space-y-1 max-h-60 overflow-y-auto">
                    {candidates.map((cand, cIdx) => {
                      const isCurrent = cIdx === activeCandidateIdx;
                      return (
                        <button
                          key={`src-${cIdx}-${cand.directUrl || cand.url}`}
                          type="button"
                          onClick={() => {
                            if (cIdx !== activeCandidateIdx) {
                              if (!isLive) {
                                const effCur = videoRef.current
                                  ? compatActiveRef.current
                                    ? compatOffsetSecRef.current + (videoRef.current.currentTime || 0)
                                    : videoRef.current.currentTime || 0
                                  : 0;
                                const bestPos = effCur > 1 ? effCur : currentTime;
                                if (bestPos > 1) {
                                  resumeTimeSecRef.current = Math.floor(bestPos);
                                }
                              }
                              attachCandidateAt(cIdx);
                            }
                            showToast(`Source: ${cand.label}`);
                            setActiveDrawer('none');
                          }}
                          className={`w-full px-3 py-2 rounded-lg flex items-center justify-between gap-2 text-left font-bold cursor-pointer ${
                            isCurrent
                              ? 'bg-[#E50914] text-white'
                              : 'bg-white/5 text-white/80 hover:bg-white/10'
                          }`}
                        >
                          <span className="truncate">{cand.label}</span>
                          {isCurrent && <Check size={14} className="shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="pt-2 border-t border-white/10">
                  <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1.5">
                    Screen Fit
                  </p>
                  <div data-tv-rail="true" className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'contain', label: 'Fit' },
                        { id: 'cover', label: 'Fill' },
                        { id: 'fill', label: 'Stretch' },
                      ] as const
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        onClick={() => {
                          setFitMode(mode.id);
                          showToast(`Screen: ${mode.label}`);
                        }}
                        className={`py-1.5 rounded-lg font-bold cursor-pointer ${
                          fitMode === mode.id
                            ? 'bg-white text-black'
                            : 'bg-white/5 text-white/75 hover:bg-white/10'
                        }`}
                      >
                        {mode.label}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            )}

            {/* TAB 2: QUALITY */}
            {activeDrawer === 'settings' && settingsTab === 'quality' && (
              <>
                {hlsRef.current && qualityOptions.length > 1 ? (
                  <div>
                    <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1.5">
                      Resolution
                    </p>
                    <div className="space-y-1 max-h-48 overflow-y-auto">
                      {qualityOptions.map((opt) => (
                        <button
                          key={`hls-${opt.index}-${opt.label}`}
                          type="button"
                          onClick={() => applyQuality(opt)}
                          className={`w-full px-3 py-2 rounded-lg flex items-center justify-between font-bold cursor-pointer ${
                            selectedQuality === opt.index
                              ? 'bg-white text-black'
                              : 'bg-white/5 text-white/85 hover:bg-white/10'
                          }`}
                        >
                          <span>{opt.label}</span>
                          {selectedQuality === opt.index && <Check size={14} />}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : candidateQualityTiers.length > 0 ? (
                  <div>
                    <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1.5">
                      Video Quality ({candidateQualityTiers.length})
                    </p>
                    <div className="space-y-1 max-h-48 overflow-y-auto">
                      {candidateQualityTiers.map((tier) => {
                        const isCurrentTier = activeQualityTierKey === tier.tierKey;
                        return (
                          <button
                            key={`tier-${tier.tierKey}`}
                            type="button"
                            onClick={() => {
                              if (tier.candidateIdx !== activeCandidateIdx) {
                                if (!isLive) {
                                  const effCur = videoRef.current
                                    ? compatActiveRef.current
                                      ? compatOffsetSecRef.current + (videoRef.current.currentTime || 0)
                                      : videoRef.current.currentTime || 0
                                    : 0;
                                  const bestPos = effCur > 1 ? effCur : currentTime;
                                  if (bestPos > 1) {
                                    resumeTimeSecRef.current = Math.floor(bestPos);
                                  }
                                }
                                attachCandidateAt(tier.candidateIdx);
                              }
                              showToast(`Quality: ${tier.label}`);
                              setActiveDrawer('none');
                            }}
                            className={`w-full px-3 py-2 rounded-lg flex items-center justify-between gap-2 font-bold cursor-pointer ${
                              isCurrentTier
                                ? 'bg-white text-black'
                                : 'bg-white/5 text-white/85 hover:bg-white/10'
                            }`}
                          >
                            <span className="flex items-center gap-2 truncate">
                              <span>{tier.label}</span>
                              {tier.langHint && (
                                <span
                                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                    isCurrentTier
                                      ? 'bg-black/10 text-black/80'
                                      : 'bg-white/10 text-white/70'
                                  }`}
                                >
                                  {tier.langHint}
                                </span>
                              )}
                            </span>
                            {isCurrentTier && <Check size={14} className="shrink-0" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <p className="text-white/60 px-2 py-2">
                    Active resolution: {activeQualityBadge}
                  </p>
                )}

                {!isLive && (
                  <div className="pt-2 border-t border-white/10">
                    <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1.5">
                      Playback Speed ({playbackRate}x)
                    </p>
                    <div data-tv-rail="true" className="grid grid-cols-4 gap-1.5">
                      {SPEED_OPTIONS.map((opt) => {
                        const active = playbackRate === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => applySpeed(opt.value)}
                            className={`py-1.5 rounded-lg font-bold tabular-nums cursor-pointer transition-colors ${
                              active
                                ? 'bg-[#E50914] text-white'
                                : 'bg-white/5 text-white/80 hover:bg-white/10'
                            }`}
                          >
                            {opt.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </>
            )}

            {/* TAB 3: LANGUAGE (Original Pure Audio + Clean Subtitles) */}
            {activeDrawer === 'settings' && settingsTab === 'language' && (
              <>
                <div className="space-y-1.5">
                  <p className="text-white/50 font-bold uppercase tracking-wider text-[10px] mb-1">
                    Audio Language
                  </p>
                  {bgSourcesLoading && (
                    <div className="px-3 py-1.5 rounded-lg bg-white/5 text-white/60 text-[11px] flex items-center gap-2">
                      <span className="w-3 h-3 rounded-full border-2 border-white/25 border-t-white animate-spin shrink-0" />
                      <span>Loading available languages…</span>
                    </div>
                  )}
                  {audioLanguageChoices.map((choice) => {
                    const isActive =
                      selectedAudioLang
                        ? selectedAudioLang.toLowerCase() === choice.lang.toLowerCase()
                        : choice.embeddedIdx !== null && selectedAudio === choice.embeddedIdx;
                    return (
                      <button
                        key={`aud-${choice.lang}`}
                        type="button"
                        onClick={() => selectAudioLanguage(choice)}
                        className={`w-full px-3 py-2 rounded-lg flex items-center justify-between font-bold cursor-pointer ${
                          isActive
                            ? 'bg-white text-black'
                            : 'bg-white/5 text-white/85 hover:bg-white/10'
                        }`}
                      >
                        <span>{choice.lang}</span>
                        {isActive && <Check size={14} />}
                      </button>
                    );
                  })}
                </div>

                <div className="pt-2 border-t border-white/10 space-y-2">
                    <p className="text-white/50 font-bold uppercase tracking-wider text-[10px]">
                      Subtitles (CC)
                    </p>
                    <div className="space-y-1 max-h-32 overflow-y-auto">
                      <button
                        type="button"
                        onClick={() => applySubtitle(-1, 'Off')}
                        className={`w-full px-3 py-1.5 rounded-lg flex items-center justify-between font-bold cursor-pointer ${
                          selectedSubtitle === -1
                            ? 'bg-white text-black'
                            : 'bg-white/5 text-white/85 hover:bg-white/10'
                        }`}
                      >
                        <span>Off</span>
                        {selectedSubtitle === -1 && <Check size={14} />}
                      </button>
                      {subtitleTracks.map((tr) => (
                        <button
                          key={tr.index}
                          type="button"
                          onClick={() => applySubtitle(tr.index, tr.label)}
                          className={`w-full px-3 py-1.5 rounded-lg flex items-center justify-between font-bold cursor-pointer ${
                            selectedSubtitle === tr.index
                              ? 'bg-white text-black'
                              : 'bg-white/5 text-white/85 hover:bg-white/10'
                          }`}
                        >
                          <span className="truncate">{tr.label}</span>
                          {selectedSubtitle === tr.index && <Check size={14} />}
                        </button>
                      ))}
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1">
                      <div data-tv-rail="true" className="grid grid-cols-3 gap-1 flex-1">
                        {(['sm', 'md', 'lg'] as const).map((sz) => (
                          <button
                            key={sz}
                            type="button"
                            onClick={() => setSubtitleSize(sz)}
                            className={`py-1 rounded-md font-bold uppercase cursor-pointer text-[10px] ${
                              subtitleSize === sz
                                ? 'bg-white text-black'
                                : 'bg-white/5 text-white/75'
                            }`}
                          >
                            {sz}
                          </button>
                        ))}
                      </div>
                      <label className="py-1 px-2.5 rounded-md bg-white/10 hover:bg-white/15 text-white font-bold text-[10px] cursor-pointer whitespace-nowrap">
                        + .VTT
                        <input
                          type="file"
                          accept=".vtt"
                          onChange={handleVttUpload}
                          className="hidden"
                        />
                      </label>
                    </div>
                  </div>
              </>
            )}

            {activeDrawer === 'episodes' && (
              <>
                {seasonNumbers.length > 1 && (
                  <div data-tv-rail="true" className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1">
                    {seasonNumbers.map((s) => (
                      <button
                        key={s}
                        type="button"
                        data-tv-autofocus={selectedDrawerSeason === s ? 'true' : undefined}
                        onClick={() => setSelectedDrawerSeason(s)}
                        className={`px-2.5 py-1 rounded-md font-bold shrink-0 cursor-pointer ${
                          selectedDrawerSeason === s
                            ? 'bg-white text-black'
                            : 'bg-white/5 text-white/75'
                        }`}
                      >
                        Season {s}
                      </button>
                    ))}
                  </div>
                )}
                <div className="space-y-1.5">
                  {drawerEpisodes.map((ep) => {
                    const current =
                      ep.season === activeSeason && ep.episode === activeEpisode;
                    return (
                      <button
                        key={`${ep.season}-${ep.episode}`}
                        type="button"
                        onClick={() => {
                          if (!onPlayNextEpisode) return;
                          persistProgress();
                          setActiveDrawer('none');
                          onPlayNextEpisode(ep);
                        }}
                        className={`w-full p-2.5 rounded-xl text-left flex items-center gap-2.5 cursor-pointer transition-colors ${
                          current
                            ? 'bg-[#22C55E]/20 border border-[#22C55E]/60 text-white'
                            : 'bg-white/5 hover:bg-white/10 text-white/85'
                        }`}
                      >
                        <span className="px-2 py-0.5 rounded bg-white text-black font-black text-[11px] shrink-0">
                          E{ep.episode}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="font-bold truncate">{ep.title}</p>
                          {ep.durationMin && (
                            <p className="text-[10px] text-white/50">
                              {ep.durationMin}m
                            </p>
                          )}
                        </div>
                        {current && (
                          <span className="text-[10px] font-black text-[#22C55E] shrink-0">
                            PLAYING
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
