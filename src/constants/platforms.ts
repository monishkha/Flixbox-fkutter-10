import type { CSSProperties } from 'react';

export interface OttPlatform {
  id: string;
  name: string;
  shortName: string;
  apiBrand: string;
  color: string;
  secondaryColor: string;
  background: string;
  surface: string;
  mutedText: string;
  descriptor: string;
  isLive?: boolean;
}

export interface OttTokens {
  eyebrow: string;
  subtitle: string;
  primaryAction: string;
  heroRadius: number;
  cardRadius: number;
  buttonRadius: number;
  detailSurface: string;
  heroSlidesCount: number;
  cardAspect: '2/3' | '16/9';
  tabStyle: 'underline' | 'pill' | 'double-row' | 'chips';
}

export const OTT_PLATFORMS: OttPlatform[] = [
  {
    id: 'desiflix',
    name: 'FlixBox',
    shortName: 'FlixBox',
    apiBrand: 'all',
    color: '#8B5CF6',
    secondaryColor: '#C46BFF',
    background: '#07060F',
    surface: '#12141F',
    mutedText: '#9CA3AF',
    descriptor: 'All OTT & Non-OTT Universes',
  },
  {
    id: 'netflix',
    name: 'Netflix',
    shortName: 'Netflix',
    apiBrand: 'netflix',
    color: '#E50914',
    secondaryColor: '#B20710',
    background: '#0A0A0A',
    surface: '#181818',
    mutedText: '#B3B3B3',
    descriptor: 'Top 10 · Series & Films',
  },
  {
    id: 'prime',
    name: 'Prime Video',
    shortName: 'Prime',
    apiBrand: 'prime',
    color: '#00A8E1',
    secondaryColor: '#0073A8',
    background: '#0F171E',
    surface: '#1A242F',
    mutedText: '#8197A4',
    descriptor: 'Included with Prime',
  },
  {
    id: 'hotstar',
    name: 'JioHotstar',
    shortName: 'Hotstar',
    apiBrand: 'jiohotstar',
    color: '#1F80E0',
    secondaryColor: '#0E56A8',
    background: '#0B0D14',
    surface: '#151926',
    mutedText: '#8F98B2',
    descriptor: 'Specials · Sports · Disney',
  },
  {
    id: 'zee5',
    name: 'ZEE5',
    shortName: 'ZEE5',
    apiBrand: 'zee5',
    color: '#A26BFF',
    secondaryColor: '#7C3AED',
    background: '#0F0617',
    surface: '#1A1228',
    mutedText: '#B8A9D4',
    descriptor: 'Blockbusters · Web Series · South',
  },
  {
    id: 'apple',
    name: 'Apple TV+',
    shortName: 'Apple TV+',
    apiBrand: 'apple',
    color: '#FFFFFF',
    secondaryColor: '#D4D4D8',
    background: '#000000',
    surface: '#1C1C1E',
    mutedText: '#8E8E93',
    descriptor: 'Apple Originals in 4K HDR',
  },
  {
    id: 'sonyliv',
    name: 'SonyLIV',
    shortName: 'SonyLIV',
    apiBrand: 'sonyliv',
    color: '#FF7A00',
    secondaryColor: '#E11D48',
    background: '#0A0A0E',
    surface: '#171720',
    mutedText: '#9CA3AF',
    descriptor: 'Originals · Live Sports',
  },
  {
    id: 'aha',
    name: 'aha',
    shortName: 'aha',
    apiBrand: 'aha',
    color: '#FF5A1F',
    secondaryColor: '#EA3800',
    background: '#110805',
    surface: '#1E100B',
    mutedText: '#C29B8C',
    descriptor: '100% Telugu & Tamil',
  },
  {
    id: 'live_tv',
    name: 'Live TV',
    shortName: 'Live TV',
    apiBrand: 'live_tv',
    color: '#37E0C0',
    secondaryColor: '#0EA5E9',
    background: '#07060F',
    surface: '#111522',
    mutedText: '#94A3B8',
    descriptor: 'Live News, Sports & Channels',
    isLive: true,
  },
];

export const ZEE5_LANGUAGES = [
  { code: 'all', label: 'All Languages' },
  { code: 'hi', label: 'Hindi' },
  { code: 'te', label: 'Telugu' },
  { code: 'ta', label: 'Tamil' },
  { code: 'ml', label: 'Malayalam' },
  { code: 'kn', label: 'Kannada' },
] as const;

export const BROWSE_TABS: Record<string, string[]> = {
  netflix: ['All', 'Movies', 'Web Series', 'New & Popular', 'My List'],
  prime: ['Home', 'Movies', 'Web Series', 'Top Rated'],
  hotstar: ['For You', 'Movies', 'Web Series', 'Top Rated', 'Disney'],
  sonyliv: ['All', 'Movies', 'Web Series', 'Originals', 'Top Rated'],
  aha: ['Home', 'Movies', 'Web Series', 'Originals', 'Tamil'],
};

export const ZEE5_UNIVERSES = ['All', 'Movies', 'Web Series', 'Top Rated', 'Action'] as const;

export function getOttTokens(platform: OttPlatform): OttTokens {
  switch (platform.id) {
    case 'netflix':
      return {
        eyebrow: 'N SERIES · TOP PICK',
        subtitle: 'Unlimited films, TV programmes & Top 10',
        primaryAction: 'Play',
        heroRadius: 4,
        cardRadius: 4,
        buttonRadius: 3,
        detailSurface: '#0E0E0E',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'underline',
      };
    case 'prime':
      return {
        eyebrow: 'INCLUDED WITH PRIME',
        subtitle: 'Amazon Originals & Blockbusters',
        primaryAction: 'Watch now',
        heroRadius: 12,
        cardRadius: 10,
        buttonRadius: 10,
        detailSurface: '#0F171E',
        heroSlidesCount: 6,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'hotstar':
      return {
        eyebrow: 'HOTSTAR SPECIALS',
        subtitle: 'Movies, Specials, Disney & Live Sports',
        primaryAction: 'Watch Now',
        heroRadius: 16,
        cardRadius: 12,
        buttonRadius: 10,
        detailSurface: '#0B0D14',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'zee5':
      return {
        eyebrow: 'ZEE5 CINEMA',
        subtitle: 'Blockbuster Movies & Web Series',
        primaryAction: 'Watch Now',
        heroRadius: 16,
        cardRadius: 12,
        buttonRadius: 24,
        detailSurface: '#0F0617',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'double-row',
      };
    case 'apple':
      return {
        eyebrow: 'APPLE ORIGINAL',
        subtitle: 'Critically Acclaimed Originals',
        primaryAction: 'Play',
        heroRadius: 20,
        cardRadius: 14,
        buttonRadius: 12,
        detailSurface: '#080809',
        heroSlidesCount: 6,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'sonyliv':
      return {
        eyebrow: 'LIV ORIGINAL',
        subtitle: 'Originals, Shows & Championship Sports',
        primaryAction: 'Watch Now',
        heroRadius: 14,
        cardRadius: 12,
        buttonRadius: 10,
        detailSurface: '#0A0A0E',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'discovery':
      return {
        eyebrow: 'DISCOVERY+ EXCLUSIVE',
        subtitle: 'Science, Adventure & True Stories',
        primaryAction: 'Watch Now',
        heroRadius: 12,
        cardRadius: 10,
        buttonRadius: 10,
        detailSurface: '#07111A',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'aha':
      return {
        eyebrow: 'AHA ORIGINAL',
        subtitle: '100% Telugu & Tamil Entertainment',
        primaryAction: 'Watch Now',
        heroRadius: 16,
        cardRadius: 12,
        buttonRadius: 12,
        detailSurface: '#110805',
        heroSlidesCount: 5,
        cardAspect: '2/3',
        tabStyle: 'pill',
      };
    case 'live_tv':
      return {
        eyebrow: 'LIVE BROADCAST',
        subtitle: '24/7 Channels & Live Streams',
        primaryAction: 'Watch Live',
        heroRadius: 14,
        cardRadius: 12,
        buttonRadius: 10,
        detailSurface: '#07060F',
        heroSlidesCount: 4,
        cardAspect: '16/9',
        tabStyle: 'pill',
      };
    default:
      return {
        eyebrow: 'FEATURED ON FLIXBOX',
        subtitle: 'All OTT & Non-OTT Cinema Picks',
        primaryAction: 'Watch Now',
        heroRadius: 16,
        cardRadius: 12,
        buttonRadius: 12,
        detailSurface: '#0B0D17',
        heroSlidesCount: 8,
        cardAspect: '2/3',
        tabStyle: 'chips',
      };
  }
}

export function getOttShimmerVars(platformId: string): CSSProperties {
  switch (platformId) {
    case 'netflix':
      return {
        '--shimmer-base': '#161616',
        '--shimmer-elevated': 'rgba(255, 255, 255, 0.085)',
        '--shimmer-highlight': 'rgba(255, 255, 255, 0.08)',
        '--shimmer-highlight-strong': 'rgba(255, 255, 255, 0.14)',
        '--shimmer-accent-sheen': 'rgba(229, 9, 20, 0.10)',
      } as CSSProperties;
    case 'prime':
      return {
        '--shimmer-base': '#18222D',
        '--shimmer-elevated': 'rgba(129, 151, 164, 0.16)',
        '--shimmer-highlight': 'rgba(195, 226, 244, 0.09)',
        '--shimmer-highlight-strong': 'rgba(0, 168, 225, 0.16)',
        '--shimmer-accent-sheen': 'rgba(0, 168, 225, 0.12)',
      } as CSSProperties;
    case 'hotstar':
      return {
        '--shimmer-base': '#151A28',
        '--shimmer-elevated': 'rgba(143, 152, 178, 0.15)',
        '--shimmer-highlight': 'rgba(165, 195, 255, 0.09)',
        '--shimmer-highlight-strong': 'rgba(31, 128, 224, 0.18)',
        '--shimmer-accent-sheen': 'rgba(31, 128, 224, 0.12)',
      } as CSSProperties;
    case 'zee5':
      return {
        '--shimmer-base': '#1B112B',
        '--shimmer-elevated': 'rgba(184, 169, 212, 0.15)',
        '--shimmer-highlight': 'rgba(218, 190, 255, 0.09)',
        '--shimmer-highlight-strong': 'rgba(162, 107, 255, 0.19)',
        '--shimmer-accent-sheen': 'rgba(162, 107, 255, 0.14)',
      } as CSSProperties;
    case 'apple':
      return {
        '--shimmer-base': '#19191B',
        '--shimmer-elevated': 'rgba(255, 255, 255, 0.09)',
        '--shimmer-highlight': 'rgba(255, 255, 255, 0.08)',
        '--shimmer-highlight-strong': 'rgba(255, 255, 255, 0.16)',
        '--shimmer-accent-sheen': 'rgba(255, 255, 255, 0.06)',
      } as CSSProperties;
    case 'sonyliv':
      return {
        '--shimmer-base': '#171722',
        '--shimmer-elevated': 'rgba(255, 255, 255, 0.09)',
        '--shimmer-highlight': 'rgba(255, 220, 185, 0.085)',
        '--shimmer-highlight-strong': 'rgba(255, 122, 0, 0.18)',
        '--shimmer-accent-sheen': 'rgba(255, 122, 0, 0.12)',
      } as CSSProperties;
    case 'discovery':
      return {
        '--shimmer-base': '#101F2E',
        '--shimmer-elevated': 'rgba(138, 163, 186, 0.16)',
        '--shimmer-highlight': 'rgba(175, 215, 255, 0.09)',
        '--shimmer-highlight-strong': 'rgba(33, 117, 217, 0.18)',
        '--shimmer-accent-sheen': 'rgba(33, 117, 217, 0.12)',
      } as CSSProperties;
    case 'aha':
      return {
        '--shimmer-base': '#21120C',
        '--shimmer-elevated': 'rgba(255, 195, 165, 0.13)',
        '--shimmer-highlight': 'rgba(255, 200, 175, 0.09)',
        '--shimmer-highlight-strong': 'rgba(255, 90, 31, 0.18)',
        '--shimmer-accent-sheen': 'rgba(255, 90, 31, 0.13)',
      } as CSSProperties;
    case 'live_tv':
      return {
        '--shimmer-base': '#111625',
        '--shimmer-elevated': 'rgba(148, 163, 184, 0.15)',
        '--shimmer-highlight': 'rgba(180, 248, 236, 0.085)',
        '--shimmer-highlight-strong': 'rgba(55, 224, 192, 0.18)',
        '--shimmer-accent-sheen': 'rgba(55, 224, 192, 0.11)',
      } as CSSProperties;
    default:
      return {
        '--shimmer-base': '#131624',
        '--shimmer-elevated': 'rgba(255, 255, 255, 0.09)',
        '--shimmer-highlight': 'rgba(216, 180, 254, 0.09)',
        '--shimmer-highlight-strong': 'rgba(178, 76, 255, 0.19)',
        '--shimmer-accent-sheen': 'rgba(139, 92, 246, 0.13)',
      } as CSSProperties;
  }
}
