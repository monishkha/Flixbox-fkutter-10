import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Search, X } from 'lucide-react';
import { OttPlatform } from '../constants/platforms';
import { searchMovies } from '../services/api';
import { CatalogItem } from '../types/catalog';
import { MovieCard } from './MovieCard';
import { SearchModalShimmer } from './OttShimmers';

interface SearchModalProps {
  open: boolean;
  platform: OttPlatform;
  localCatalog: CatalogItem[];
  forceShimmer?: boolean;
  onClose: () => void;
  onSelectItem: (item: CatalogItem) => void;
}

const GENRE_SHORTCUTS = ['Action', 'Drama', 'Sci-Fi', 'Thriller', 'Comedy', 'Horror'];

export const SearchModal: React.FC<SearchModalProps> = ({
  open,
  platform,
  localCatalog,
  forceShimmer = false,
  onClose,
  onSelectItem,
}) => {
  const [query, setQuery] = useState('');
  const [remoteResults, setRemoteResults] = useState<CatalogItem[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchTick, setSearchTick] = useState(0);

  const localMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return localCatalog.slice(0, 30);
    return localCatalog.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.overview.toLowerCase().includes(q) ||
        item.genres.some((g) => g.toLowerCase().includes(q)),
    );
  }, [localCatalog, query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setRemoteResults(null);
      setSearching(false);
      setSearchError(false);
      return;
    }

    const q = query.trim();
    if (q.length < 2) {
      setRemoteResults(null);
      setSearching(false);
      setSearchError(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    setSearching(true);
    setSearchError(false);
    const timer = window.setTimeout(async () => {
      try {
        const res = await searchMovies(q, 0, 30, controller.signal);
        if (!cancelled) {
          setRemoteResults(res);
          setSearchError(false);
        }
      } catch {
        if (!cancelled && !controller.signal.aborted) {
          setRemoteResults(null);
          setSearchError(true);
        }
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 140);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, query, searchTick]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return localCatalog.slice(0, 30);
    if (remoteResults && remoteResults.length > 0) return remoteResults;
    return localMatches;
  }, [localCatalog, localMatches, query, remoteResults]);

  if (!open) return null;

  return (
    <div
      data-tv-scope="search"
      style={{ backgroundColor: platform.background }}
      className="fixed inset-0 z-40 flex flex-col animate-fade-in"
    >
      <header className="h-16 px-4 sm:px-6 xl:px-8 border-b border-white/10 flex items-center gap-3 shrink-0">
        <button
          type="button"
          onClick={onClose}
          className="p-2 -ml-2 rounded-full hover:bg-white/10 text-white cursor-pointer"
          title="Back"
        >
          <ArrowLeft size={20} />
        </button>

        <div
          style={{ backgroundColor: platform.surface }}
          className="flex-1 max-w-2xl h-10 px-3.5 rounded-xl border border-white/15 flex items-center gap-2.5"
        >
          <Search size={16} style={{ color: platform.color }} />
          <input
            type="text"
            data-tv-autofocus="true"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={`Search titles, genres on ${platform.name}…`}
            autoFocus
            className="flex-1 bg-transparent text-white text-sm placeholder:text-white/40 focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="p-1 rounded-full text-white/60 hover:text-white cursor-pointer"
              title="Clear search"
            >
              <X size={15} />
            </button>
          )}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-4 sm:px-6 xl:px-8 py-5">
        <div className="max-w-7xl mx-auto space-y-5">
          {forceShimmer || (searching && results.length === 0) ? (
            <SearchModalShimmer platform={platform} />
          ) : (
            <>
              <div
                data-tv-rail="true"
                className="flex items-center gap-2 py-1 overflow-x-auto no-scrollbar"
              >
                {GENRE_SHORTCUTS.map((g) => {
                  const active = query.toLowerCase() === g.toLowerCase();
                  return (
                    <button
                      key={g}
                      type="button"
                      onClick={() => setQuery(active ? '' : g)}
                      style={{
                        backgroundColor: active
                          ? platform.color
                          : platform.surface,
                        color:
                          active && (platform.id === 'apple' || platform.id === 'prime')
                            ? '#05070B'
                            : '#FFFFFF',
                        borderColor: active
                          ? platform.color
                          : 'rgba(255,255,255,0.1)',
                      }}
                      className="px-3.5 py-1.5 rounded-full text-xs font-bold border shrink-0 cursor-pointer transition-colors whitespace-nowrap"
                    >
                      {g}
                    </button>
                  );
                })}
              </div>

              {results.length === 0 ? (
                <div className="py-16 text-center text-white/60 text-sm space-y-3">
                  <p>
                    {searchError
                      ? `Could not reach search right now for “${query}”.`
                      : `No matching titles found for “${query}”.`}
                  </p>
                  {searchError && (
                    <button
                      type="button"
                      onClick={() => setSearchTick((t) => t + 1)}
                      style={{ backgroundColor: platform.color }}
                      className="px-4 py-2 rounded-lg text-white text-xs font-bold cursor-pointer"
                    >
                      Retry Search
                    </button>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                  {results.map((item, idx) => (
                    <MovieCard
                      key={`${item.id}-${idx}`}
                      item={item}
                      platformId={platform.id}
                      fullWidth
                      onTap={(selected) => {
                        onClose();
                        onSelectItem(selected);
                      }}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
