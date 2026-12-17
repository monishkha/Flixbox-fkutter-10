import { ContinueWatchingEntry } from '../types/catalog';

const SAVED_KEY = 'flixbox_saved_ids_v1';
const REGION_KEY = 'flixbox_world_region_v1';
const CW_KEY = 'flixbox_continue_watching_v1';

export function loadSavedIds(): Set<string> {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as string[]);
  } catch {
    return new Set();
  }
}

export function persistSavedIds(ids: Set<string>): void {
  try {
    localStorage.setItem(SAVED_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // Ignore storage quota errors
  }
}

export function loadWorldRegionPref(): boolean {
  try {
    return localStorage.getItem(REGION_KEY) === 'true';
  } catch {
    return false;
  }
}

export function saveWorldRegionPref(world: boolean): void {
  try {
    localStorage.setItem(REGION_KEY, world ? 'true' : 'false');
  } catch {
    // Ignore storage quota errors
  }
}

export function loadContinueWatching(): ContinueWatchingEntry[] {
  try {
    const raw = localStorage.getItem(CW_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as ContinueWatchingEntry[];
  } catch {
    return [];
  }
}

export function saveContinueWatching(entries: ContinueWatchingEntry[]): void {
  try {
    localStorage.setItem(CW_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota errors
  }
}
