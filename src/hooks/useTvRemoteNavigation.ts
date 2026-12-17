import { useEffect, useRef } from 'react';

type Direction = 'up' | 'down' | 'left' | 'right';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  '[tabindex="0"]',
].join(',');

const SCOPE_PRIORITY = [
  'splash',
  'player-drawer',
  'player',
  'detail',
  'explore',
  'search',
  'menu',
  'profile',
] as const;

const TV_UA_RE =
  /(android tv|aftb|aftt|aftm|afts|aftn|aftmm|aftka|smart-tv|smarttv|tizen|web0s|webos|googletv|bravia|shield|mibox|crkey|hisense|viera|netcast)/i;

function isTvUserAgent(): boolean {
  if (typeof navigator === 'undefined') return false;
  return TV_UA_RE.test(navigator.userAgent || '');
}

function isElementVisible(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (el.getAttribute('aria-hidden') === 'true') return false;
  const style = window.getComputedStyle(el);
  if (
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    Number(style.opacity) === 0 ||
    style.pointerEvents === 'none'
  ) {
    return false;
  }
  const rect = el.getBoundingClientRect();
  return rect.width > 2 && rect.height > 2;
}

function getActiveScope(): HTMLElement {
  for (const name of SCOPE_PRIORITY) {
    const matches = Array.from(
      document.querySelectorAll<HTMLElement>(`[data-tv-scope="${name}"]`),
    );
    for (let i = matches.length - 1; i >= 0; i--) {
      if (isElementVisible(matches[i])) {
        return matches[i];
      }
    }
  }
  return document.body;
}

function getFocusables(scope: HTMLElement): HTMLElement[] {
  const nodes = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (!isElementVisible(el)) return false;
    const fadedAncestor = el.closest<HTMLElement>('.opacity-0, .pointer-events-none');
    if (fadedAncestor && scope.contains(fadedAncestor) && fadedAncestor !== scope) {
      return false;
    }
    return true;
  });
}

function getCenter(rect: DOMRect) {
  return {
    x: rect.left + rect.width / 2,
    y: rect.top + rect.height / 2,
  };
}

function isHorizontallyInViewport(rect: DOMRect): boolean {
  return rect.right > 4 && rect.left < window.innerWidth - 4;
}

function findNextFocusable(
  current: HTMLElement,
  candidates: HTMLElement[],
  dir: Direction,
): HTMLElement | null {
  const curRect = current.getBoundingClientRect();
  const curCenter = getCenter(curRect);
  const curRail = current.closest<HTMLElement>('[data-tv-rail="true"]');
  const curSidebar = current.closest<HTMLElement>('[data-tv-sidebar="true"]');

  // 1. Fast-path: smooth sequential left/right inside a horizontal rail (OTT strip, filters, poster shelves)
  if (curRail && (dir === 'left' || dir === 'right')) {
    const railItems = candidates
      .filter((el) => el.closest('[data-tv-rail="true"]') === curRail)
      .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    const idx = railItems.indexOf(current);
    if (idx !== -1) {
      if (dir === 'right' && idx + 1 < railItems.length) {
        return railItems[idx + 1];
      }
      if (dir === 'left' && idx - 1 >= 0) {
        return railItems[idx - 1];
      }
      // At the left edge of a rail with a vertical sidebar present, step into the sidebar cleanly
      if (dir === 'left' && idx === 0 && !curSidebar) {
        const sidebarTargets = candidates.filter((el) =>
          Boolean(el.closest('[data-tv-sidebar="true"]')),
        );
        if (sidebarTargets.length > 0) {
          sidebarTargets.sort(
            (a, b) =>
              Math.abs(getCenter(a.getBoundingClientRect()).y - curCenter.y) -
              Math.abs(getCenter(b.getBoundingClientRect()).y - curCenter.y),
          );
          return sidebarTargets[0];
        }
      }
      return null;
    }
  }

  // 2. Same-row horizontal stepping (e.g. Header bar: Menu -> Tabs -> Search -> Profile, or Hero: Watch Now -> Details)
  if (dir === 'left' || dir === 'right') {
    const sameRow = candidates
      .filter((el) => {
        if (el === current) return false;
        const r = el.getBoundingClientRect();
        const c = getCenter(r);
        const dx = c.x - curCenter.x;
        const dy = Math.abs(c.y - curCenter.y);
        if (dy > 58) return false;
        return dir === 'right' ? dx > 6 : dx < -6;
      })
      .sort((a, b) => {
        const ca = getCenter(a.getBoundingClientRect());
        const cb = getCenter(b.getBoundingClientRect());
        const da = Math.abs(ca.x - curCenter.x) + Math.abs(ca.y - curCenter.y) * 1.5;
        const db = Math.abs(cb.x - curCenter.x) + Math.abs(cb.y - curCenter.y) * 1.5;
        return da - db;
      });
    if (sameRow.length > 0) {
      return sameRow[0];
    }
  }

  // 3. Row-band-first vertical navigation (Up / Down)
  // Guarantees pressing Up/Down NEVER skips over Header/Search, Hero, Filter Chips, or Catalogue Poster Rows!
  if (dir === 'up' || dir === 'down') {
    const curIsCard = current.hasAttribute('data-tv-card');
    const verticalPool: Array<{
      el: HTMLElement;
      rect: DOMRect;
      dyAbs: number;
      dxAbs: number;
      inViewportX: boolean;
      rail: HTMLElement | null;
      isAccessory: boolean;
    }> = [];

    for (const el of candidates) {
      if (el === current) continue;
      const targetRail = el.closest<HTMLElement>('[data-tv-rail="true"]');
      // Never move vertically onto another element inside the exact same horizontal rail
      if (curRail && targetRail && curRail === targetRail) continue;

      const rect = el.getBoundingClientRect();
      const center = getCenter(rect);
      const dy = center.y - curCenter.y;
      if (dir === 'down' && dy <= 14) continue;
      if (dir === 'up' && dy >= -14) continue;

      const dxAbs = Math.abs(center.x - curCenter.x);
      const isAccessory = el.hasAttribute('data-tv-card-accessory');
      // Prevent far-right "See all" shelf links from hijacking vertical card-to-card D-pad navigation
      if (curIsCard && isAccessory && dxAbs > 140) continue;

      verticalPool.push({
        el,
        rect,
        dyAbs: Math.abs(dy),
        dxAbs,
        inViewportX: isHorizontallyInViewport(rect),
        rail: targetRail,
        isAccessory,
      });
    }

    if (verticalPool.length === 0) return null;

    // Restrict strictly to the immediately adjacent vertical row band
    const minDy = Math.min(...verticalPool.map((p) => p.dyAbs));
    const bandTolerance = 68;
    const band = verticalPool.filter((p) => p.dyAbs <= minDy + bandTolerance);

    // Prefer items currently visible horizontally in viewport (so off-screen cards in scrolled shelves aren't jumped to)
    const visibleBand = band.filter((p) => p.inViewportX);
    const activeBand = visibleBand.length > 0 ? visibleBand : band;

    // Pick closest horizontal alignment within the adjacent row band
    activeBand.sort((a, b) => {
      const scoreA = a.dxAbs + a.dyAbs * 0.35;
      const scoreB = b.dxAbs + b.dyAbs * 0.35;
      return scoreA - scoreB;
    });
    return activeBand[0]?.el ?? null;
  }

  // 4. Fallback general spatial matching for left/right cross-zone jumps (e.g. Sidebar -> Content)
  let best: HTMLElement | null = null;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const el of candidates) {
    if (el === current) continue;
    const rect = el.getBoundingClientRect();
    const center = getCenter(rect);
    const dx = center.x - curCenter.x;
    const dy = center.y - curCenter.y;

    const primary = dir === 'right' ? dx : -dx;
    if (primary <= 6) continue;
    const secondary = Math.abs(dy);

    const targetSidebar = el.closest<HTMLElement>('[data-tv-sidebar="true"]');
    let weight = 3.2;
    if (dir === 'left' && !curSidebar && targetSidebar) weight = 1.1;
    if (dir === 'right' && curSidebar && !targetSidebar) weight = 4.5;

    const score = primary + secondary * weight;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }

  return best;
}

function getDirectionFromEvent(e: KeyboardEvent): Direction | null {
  switch (e.key) {
    case 'ArrowUp':
    case 'Up':
    case 'DPAD_UP':
      return 'up';
    case 'ArrowDown':
    case 'Down':
    case 'DPAD_DOWN':
      return 'down';
    case 'ArrowLeft':
    case 'Left':
    case 'DPAD_LEFT':
      return 'left';
    case 'ArrowRight':
    case 'Right':
    case 'DPAD_RIGHT':
      return 'right';
    default:
      break;
  }
  if (e.keyCode === 19) return 'up';
  if (e.keyCode === 20) return 'down';
  if (e.keyCode === 21) return 'left';
  if (e.keyCode === 22) return 'right';
  return null;
}

function isBackKey(e: KeyboardEvent): boolean {
  return (
    e.key === 'Escape' ||
    e.key === 'Backspace' ||
    e.key === 'GoBack' ||
    e.key === 'BrowserBack' ||
    e.key === 'XF86Back' ||
    e.keyCode === 4 ||
    e.keyCode === 461 ||
    e.keyCode === 10009
  );
}

function isConfirmKey(e: KeyboardEvent): boolean {
  return (
    e.key === 'Enter' ||
    e.key === 'NumpadEnter' ||
    e.key === 'Select' ||
    e.key === 'DPAD_CENTER' ||
    e.keyCode === 23 ||
    e.keyCode === 66
  );
}

function focusElementCleanly(el: HTMLElement): void {
  el.focus({ preventScroll: true });
  el.scrollIntoView({
    behavior: 'auto',
    block: 'nearest',
    inline: 'center',
  });
}

interface UseTvRemoteOptions {
  onBack: () => boolean;
  scopeKey: string;
}

export function useTvRemoteNavigation({ onBack, scopeKey }: UseTvRemoteOptions) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const lastKeyDownAtRef = useRef<number>(0);

  // Enable TV focus styling automatically on Android TV / Smart TV devices, and avoid dropping tv-nav on synthetic click pointer events
  useEffect(() => {
    if (isTvUserAgent()) {
      document.documentElement.classList.add('tv-nav');
    }
    const onPointer = (ev: PointerEvent) => {
      if (isTvUserAgent()) return;
      if (Date.now() - lastKeyDownAtRef.current < 750) return;
      if (ev.pointerType !== 'touch' && ev.pointerType !== 'mouse') return;
      document.documentElement.classList.remove('tv-nav');
    };
    window.addEventListener('pointerdown', onPointer, { passive: true });
    return () => window.removeEventListener('pointerdown', onPointer);
  }, []);

  // Auto-focus primary CTA when switching modal/platform scopes while in TV nav mode
  useEffect(() => {
    if (!document.documentElement.classList.contains('tv-nav')) return;
    const timer = window.setTimeout(() => {
      const scope = getActiveScope();
      if (scope.getAttribute('data-tv-scope') === 'player') return;
      const autoEl = scope.querySelector<HTMLElement>('[data-tv-autofocus="true"]');
      const target =
        autoEl && isElementVisible(autoEl) ? autoEl : getFocusables(scope)[0];
      if (target) {
        focusElementCleanly(target);
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [scopeKey]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      lastKeyDownAtRef.current = Date.now();

      const activeEl = document.activeElement as HTMLElement | null;
      const isTextInput =
        activeEl &&
        ((activeEl.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes(
            (activeEl as HTMLInputElement).type,
          )) ||
          activeEl.tagName === 'TEXTAREA');

      const dir = getDirectionFromEvent(e);
      if (dir) {
        document.documentElement.classList.add('tv-nav');

        // Let text inputs use Left/Right for caret movement inside non-empty text,
        // while allowing Left at position 0 or Right at end of text to step out to adjacent controls (Back / Clear)
        if (isTextInput && (dir === 'left' || dir === 'right')) {
          const inp = activeEl as HTMLInputElement | HTMLTextAreaElement;
          const valLen = (inp.value || '').length;
          const selStart = inp.selectionStart ?? 0;
          const selEnd = inp.selectionEnd ?? 0;
          if (dir === 'left' && !(selStart === 0 && selEnd === 0)) {
            return;
          }
          if (dir === 'right' && !(selStart === valLen && selEnd === valLen)) {
            return;
          }
        }

        // Let range sliders & player timeline scrubber handle Left/Right directly when focused
        if (
          ((activeEl?.tagName === 'INPUT' &&
            (activeEl as HTMLInputElement).type === 'range') ||
            activeEl?.getAttribute('role') === 'slider') &&
          (dir === 'left' || dir === 'right')
        ) {
          return;
        }

        const scope = getActiveScope();
        const scopeName = scope.getAttribute('data-tv-scope');

        // Player handles its own D-pad seek/HUD when no drawer is open and HUD isn't visible
        if (scopeName === 'player' && scope.getAttribute('data-tv-hud-open') !== 'true') {
          return;
        }

        const focusables = getFocusables(scope);
        if (focusables.length === 0) return;

        e.preventDefault();
        e.stopPropagation();

        const currentInScope =
          activeEl && scope.contains(activeEl) && focusables.includes(activeEl)
            ? activeEl
            : null;

        if (!currentInScope) {
          const autoEl = scope.querySelector<HTMLElement>('[data-tv-autofocus="true"]');
          const first =
            autoEl && focusables.includes(autoEl) ? autoEl : focusables[0];
          focusElementCleanly(first);
          return;
        }

        const next = findNextFocusable(currentInScope, focusables, dir);
        if (next) {
          focusElementCleanly(next);
        }
        return;
      }

      if (isConfirmKey(e) && !isTextInput) {
        const scope = getActiveScope();
        const scopeName = scope.getAttribute('data-tv-scope');
        if (scopeName === 'player' && scope.getAttribute('data-tv-hud-open') !== 'true') {
          return;
        }
        if (activeEl && activeEl !== document.body && scope.contains(activeEl)) {
          // On Android TV WebView, DPAD_CENTER (23) / Select / Enter reliably activates focused buttons
          if (
            activeEl.tagName === 'BUTTON' ||
            activeEl.tagName === 'A' ||
            activeEl.getAttribute('role') === 'button'
          ) {
            e.preventDefault();
            e.stopPropagation();
            activeEl.click();
          }
        }
        return;
      }

      if (isBackKey(e)) {
        if (isTextInput && e.key === 'Backspace') {
          return;
        }
        const scope = getActiveScope();
        const scopeName = scope.getAttribute('data-tv-scope');
        // VideoPlayerModal owns Back key handling to close drawers first, then close player
        if (scopeName === 'player' || scopeName === 'player-drawer') {
          return;
        }
        const handled = onBackRef.current();
        if (handled) {
          e.preventDefault();
          e.stopPropagation();
        }
      }
    };

    // Capture phase prevents Android TV WebView default scroll from swallowing D-pad Arrow keys
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, []);
}
