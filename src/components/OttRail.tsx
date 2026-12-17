import React from 'react';
import { OTT_PLATFORMS, OttPlatform } from '../constants/platforms';

export const APP_ICON_URL = '/flixbox-icon.webp';

interface OttBrandMarkProps {
  platform: OttPlatform;
  size?: number;
  compact?: boolean;
  iconOnly?: boolean;
}

export const OttBrandMark: React.FC<OttBrandMarkProps> = ({
  platform,
  size = 34,
  compact = false,
  iconOnly = false,
}) => {
  const boxStyle = { width: size, height: size };

  const renderIcon = () => {
    switch (platform.id) {
      case 'desiflix':
        return (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden border border-[#E50914]/40 bg-[#000000] p-0.5 flex items-center justify-center shadow-md shadow-[#E50914]/25 shrink-0"
          >
            <img
              src={APP_ICON_URL}
              alt="FlixBox"
              className="w-full h-full object-contain rounded-[9px]"
            />
          </div>
        );

      case 'netflix':
        return (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden bg-[#000000] border border-white/15 flex items-center justify-center p-1 shrink-0"
          >
            <img
              src="/ott/logos/netflix.svg"
              alt="Netflix"
              className="w-full h-full object-contain"
            />
          </div>
        );

      case 'prime':
        return compact || iconOnly ? (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden bg-gradient-to-br from-[#00A8E1] via-[#0582E3] to-[#0050B3] border border-[#38BDF8]/40 flex items-center justify-center p-1.5 shadow-md shadow-[#00A8E1]/30 shrink-0"
          >
            <img
              src="/ott/logos/prime.svg"
              alt="Prime Video"
              className="w-full h-full object-contain brightness-0 invert"
            />
          </div>
        ) : (
          <div
            style={{ height: size }}
            className="rounded-xl bg-[#071626] border border-[#00A8E1]/40 px-2.5 flex items-center justify-center shrink-0"
          >
            <img
              src="/ott/logos/prime.svg"
              alt="Prime Video"
              className="h-[78%] w-auto object-contain brightness-0 invert"
            />
          </div>
        );

      case 'hotstar':
        return compact || iconOnly ? (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden border border-[#38BDF8]/40 shadow-md shadow-[#1F80E0]/35 shrink-0 bg-[#0A1E5E]"
          >
            <img
              src="/ott/logos/hotstar_icon.svg"
              alt="JioHotstar"
              className="w-full h-full object-cover"
            />
          </div>
        ) : (
          <div
            style={{ height: size }}
            className="rounded-xl overflow-hidden bg-gradient-to-r from-[#0099FF] via-[#2255FF] to-[#B01CFF] border border-[#38BDF8]/40 px-2 flex items-center justify-center shrink-0"
          >
            <img
              src="/ott/logos/hotstar.png"
              alt="JioHotstar"
              className="h-[88%] w-auto object-contain rounded"
            />
          </div>
        );

      case 'zee5':
        return (
          <div
            style={boxStyle}
            className="rounded-xl bg-[#0B0414] border border-[#A26BFF]/40 flex items-center justify-center p-1.5 shrink-0"
          >
            <img
              src="/ott/logos/zee5.svg"
              alt="ZEE5"
              className="w-full h-full object-contain"
            />
          </div>
        );

      case 'apple':
        return (
          <div
            style={boxStyle}
            className="rounded-xl bg-gradient-to-b from-[#1D1D1F] to-[#000000] border border-white/25 flex items-center justify-center p-1.5 shrink-0"
          >
            <img
              src="/ott/logos/apple.svg"
              alt="Apple TV+"
              className="w-full h-full object-contain invert brightness-200"
            />
          </div>
        );

      case 'sonyliv':
        return (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden bg-[#000000] border border-[#9B51E0]/40 flex items-center justify-center shrink-0"
          >
            <img
              src="/ott/logos/sonyliv.png"
              alt="SonyLIV"
              className="w-full h-full object-cover"
            />
          </div>
        );

      case 'discovery':
        return compact || iconOnly ? (
          <div
            style={boxStyle}
            className="rounded-xl overflow-hidden bg-gradient-to-br from-[#072654] via-[#041533] to-[#020A1B] border border-[#228BE6]/45 flex items-center justify-center p-1 shadow-md shadow-[#0779FF]/25 shrink-0"
          >
            <img
              src="/ott/logos/discovery_icon.svg"
              alt="discovery+"
              className="w-full h-full object-contain"
            />
          </div>
        ) : (
          <div
            style={{ height: size }}
            className="rounded-xl bg-[#04142E] border border-[#0779FF]/45 px-2.5 flex items-center justify-center shrink-0"
          >
            <img
              src="/ott/logos/discovery.svg"
              alt="discovery+"
              className="h-[72%] w-auto object-contain"
            />
          </div>
        );

      case 'aha':
        return (
          <div
            style={boxStyle}
            className="rounded-xl bg-gradient-to-br from-[#FF6A1A] to-[#EA3800] border border-[#FF8A35]/45 flex items-center justify-center p-1.5 shadow-md shadow-[#FF5A1F]/30 shrink-0"
          >
            <img
              src="/ott/logos/aha.svg"
              alt="aha"
              className="w-full h-full object-contain brightness-0 invert"
            />
          </div>
        );

      default:
        return (
          <div
            style={boxStyle}
            className="rounded-xl bg-[#0C1520] border border-[#37E0C0]/40 flex items-center justify-center shrink-0"
          >
            <svg viewBox="0 0 40 40" className="w-[74%] h-[74%]" aria-hidden="true">
              <path
                d="M11 12.5C7 16.5 7 23.5 11 27.5M29 12.5C33 16.5 33 23.5 29 27.5"
                fill="none"
                stroke="#37E0C0"
                strokeWidth="2.2"
                strokeLinecap="round"
              />
              <path
                d="M14.5 15.8C12 18.2 12 21.8 14.5 24.2M25.5 15.8C28 18.2 28 21.8 25.5 24.2"
                fill="none"
                stroke="#37E0C0"
                strokeWidth="2.2"
                strokeLinecap="round"
                opacity="0.7"
              />
              <circle cx="20" cy="20" r="3.5" fill="#EF4444" />
            </svg>
          </div>
        );
    }
  };

  if (iconOnly || compact) {
    return renderIcon();
  }

  return (
    <div className="flex items-center gap-2.5 shrink-0">
      {renderIcon()}
      {platform.id !== 'desiflix' &&
        platform.id !== 'discovery' &&
        platform.id !== 'hotstar' &&
        platform.id !== 'prime' && (
          <span className="font-display font-extrabold text-white text-base tracking-tight whitespace-nowrap">
            {platform.id === 'netflix' ? (
              <span className="text-[#E50914] tracking-[0.12em] uppercase">
                NETFLIX
              </span>
            ) : platform.id === 'zee5' ? (
              <>
                ZEE<span className="text-[#A26BFF]">5</span>
              </>
            ) : platform.id === 'sonyliv' ? (
              <>
                Sony<span className="text-[#FF7A00]">LIV</span>
              </>
            ) : platform.id === 'aha' ? (
              <span className="text-[#FF5A1F] lowercase text-lg">aha</span>
            ) : (
              platform.name
            )}
          </span>
        )}
    </div>
  );
};

interface OttRailProps {
  selected: OttPlatform;
  onSelected: (p: OttPlatform) => void;
  vertical?: boolean;
}

export const OttRail: React.FC<OttRailProps> = ({
  selected,
  onSelected,
  vertical = false,
}) => {
  if (vertical) {
    return (
      <aside
        data-tv-sidebar="true"
        className="w-[78px] xl:w-[88px] bg-[#08080D] border-r border-white/10 flex flex-col items-center py-3.5 gap-2.5 overflow-y-auto no-scrollbar shrink-0"
      >
        {OTT_PLATFORMS.map((p) => {
          const active = p.id === selected.id;
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => onSelected(p)}
              title={p.name}
              style={{
                borderColor: active ? p.color : 'rgba(255,255,255,0.1)',
                backgroundColor: active ? `${p.color}22` : '#11131B',
                boxShadow: active ? `0 0 14px ${p.color}38` : undefined,
              }}
              className="w-15 xl:w-16 py-2 rounded-xl border flex flex-col items-center gap-1 transition-transform duration-150 hover:bg-white/5 focus-visible:scale-[1.05] cursor-pointer shrink-0"
            >
              <OttBrandMark platform={p} size={34} compact />
              <span
                style={{ color: active ? '#FFFFFF' : '#9CA3AF' }}
                className="text-[10px] xl:text-[11px] font-bold truncate max-w-[58px]"
              >
                {p.shortName}
              </span>
            </button>
          );
        })}
      </aside>
    );
  }

  return (
    <nav
      data-tv-rail="true"
      className="bg-[#08080D] border-b border-white/10 px-3 py-2 flex items-center gap-2 overflow-x-auto no-scrollbar shrink-0"
    >
      {OTT_PLATFORMS.map((p) => {
        const active = p.id === selected.id;
        return (
          <button
            key={p.id}
            type="button"
            onClick={() => onSelected(p)}
            style={{
              borderColor: active ? p.color : 'rgba(255,255,255,0.1)',
              backgroundColor: active ? `${p.color}24` : '#11131B',
              boxShadow: active ? `0 0 14px ${p.color}30` : undefined,
            }}
            className="px-2.5 py-1.5 rounded-xl border flex items-center gap-2 shrink-0 cursor-pointer transition-all"
          >
            <OttBrandMark platform={p} size={26} compact />
            <span className="text-xs font-bold text-white whitespace-nowrap">
              {p.shortName}
            </span>
          </button>
        );
      })}
    </nav>
  );
};
