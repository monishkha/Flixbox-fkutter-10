import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { OTT_PLATFORMS } from '../constants/platforms';
import { CatalogItem } from '../types/catalog';
import { MovieCard } from './MovieCard';
import { ExploreAllShimmer } from './OttShimmers';

interface ExploreAllModalProps {
  open: boolean;
  title: string;
  items: CatalogItem[];
  platformId: string;
  accentColor: string;
  forceShimmer?: boolean;
  onClose: () => void;
  onSelectItem: (item: CatalogItem) => void;
}

export const ExploreAllModal: React.FC<ExploreAllModalProps> = ({
  open,
  title,
  items,
  platformId,
  accentColor,
  forceShimmer = false,
  onClose,
  onSelectItem,
}) => {
  if (!open) return null;

  const platform =
    OTT_PLATFORMS.find((p) => p.id === platformId) ?? OTT_PLATFORMS[0];

  return (
    <div
      data-tv-scope="explore"
      style={{ backgroundColor: platform.background }}
      className="fixed inset-0 z-40 flex flex-col"
    >
      <header className="h-14 px-4 sm:px-6 xl:px-8 bg-[#10121C]/90 border-b border-white/10 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="p-2 -ml-2 rounded-full hover:bg-white/10 text-white cursor-pointer"
            title="Back"
          >
            <ArrowLeft size={20} />
          </button>
          <h2 className="text-white font-extrabold text-base sm:text-lg truncate">
            {title}
          </h2>
          <span
            style={{ color: accentColor }}
            className="text-xs font-bold shrink-0 tabular-nums"
          >
            {items.length} titles
          </span>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 xl:px-8 py-5">
        {forceShimmer ? (
          <ExploreAllShimmer platform={platform} />
        ) : (
          <div className="max-w-7xl mx-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
            {items.map((item, idx) => (
              <MovieCard
                key={`${item.type}-${item.id}-${idx}`}
                item={item}
                platformId={platformId}
                fullWidth
                tvAutoFocus={idx === 0}
                onTap={onSelectItem}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
