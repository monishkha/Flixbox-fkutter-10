export interface NativePlayerSubtitle {
  url: string;
  lang: string;
}

export interface NativePlayerCandidate {
  url: string;
  label: string;
  quality: string;
  languages?: string[];
  headers?: Record<string, string>;
  isHls?: boolean;
  subtitles?: NativePlayerSubtitle[];
}

export interface NativePlayerOpenOptions {
  title: string;
  subtitle?: string;
  season?: number;
  episode?: number;
  isLive?: boolean;
  hasNextEpisode?: boolean;
  nextEpisodeLabel?: string;
  initialPositionMs?: number;
  activeIndex?: number;
  candidates: NativePlayerCandidate[];
}

export interface NativePlayerResult {
  positionMs: number;
  durationMs: number;
  playNext?: boolean;
  completed?: boolean;
  activeIndex?: number;
}

export interface FlixBoxPlayerPlugin {
  play(options: NativePlayerOpenOptions): Promise<NativePlayerResult>;
  updateCandidates(options: { candidates: NativePlayerCandidate[] }): Promise<void>;
}

export const FlixBoxPlayer: FlixBoxPlayerPlugin = {
  async play(): Promise<NativePlayerResult> {
    throw new Error('Native player is only available in the Android app.');
  },
  async updateCandidates(): Promise<void> {
    // No-op in web runtime
  },
};

interface CapacitorBridgeLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
}

function getCapacitorBridge(): CapacitorBridgeLike | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as { Capacitor?: CapacitorBridgeLike }).Capacitor;
  return cap ?? null;
}

export function isAndroidNative(): boolean {
  const cap = getCapacitorBridge();
  if (!cap?.isNativePlatform?.()) return false;
  return cap.getPlatform?.() === 'android' && Boolean(cap.isPluginAvailable?.('FlixBoxPlayer'));
}

export function isCapacitorNative(): boolean {
  const cap = getCapacitorBridge();
  return Boolean(cap?.isNativePlatform?.());
}
