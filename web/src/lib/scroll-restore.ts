// Back/Forward (and reload) restore for the paged library grids. The scroller is
// the layout's <main>, not the document, so the browser's own scroll restoration
// never applies — and a position deep in the grid only exists again once the same
// number of pages has been loaded. Per history entry we remember {top, count};
// on a POP navigation the page's own loadMore runs until `count` items are back,
// then scrollTop is restored once the content is tall enough. It never fights the
// user: any scroll input, or the deadline, ends the restore.
import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

export type ScrollSnapshot = { top: number; count: number; at: number };

const STORE_KEY = 'aerie-scroll-v1';
const MAX_ENTRIES = 40;
const RESTORE_DEADLINE_MS = 5000;

function sessionStore(): Storage | null {
  try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}

function readAll(storage: Storage | null): Record<string, ScrollSnapshot> {
  if (!storage) return {};
  try {
    const value = JSON.parse(storage.getItem(STORE_KEY) || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function readScrollSnapshot(key: string, storage: Storage | null = sessionStore()): ScrollSnapshot | null {
  const entry = readAll(storage)[key];
  if (!entry || !Number.isFinite(entry.top) || !Number.isFinite(entry.count)) return null;
  return { top: Math.max(0, entry.top), count: Math.max(0, Math.floor(entry.count)), at: Number(entry.at) || 0 };
}

export function saveScrollSnapshot(key: string, snapshot: { top: number; count: number }, storage: Storage | null = sessionStore(), now = Date.now()): void {
  if (!storage) return;
  const all = readAll(storage);
  all[key] = { top: Math.max(0, Math.round(snapshot.top)), count: Math.max(0, Math.floor(snapshot.count)), at: now };
  const newest = Object.entries(all).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, MAX_ENTRIES);
  try { storage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(newest))); } catch { /* storage unavailable/quota */ }
}

/** The first history entry of a tab has no router key ("default"): fall back to the URL. */
export function scrollSnapshotKey(location: { key: string; pathname: string; search: string }): string {
  return location.key && location.key !== 'default' ? `k:${location.key}` : `u:${location.pathname}${location.search}`;
}

// The router reports the very first render as POP too. That one only counts when the
// document itself was reached by reload/back-forward — never for a typed or clicked URL.
let sawPopState = false;
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('popstate', () => { sawPopState = true; });
}
function documentLoadType(): string {
  try { return (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type || ''; } catch { return ''; }
}
export function shouldRestoreScroll(navigationType: string, inAppPop = sawPopState, loadType = documentLoadType()): boolean {
  return navigationType === 'POP' && (inAppPop || loadType === 'reload' || loadType === 'back_forward');
}

const USER_INPUTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

export function useScrollRestore({ ready, count, canLoadMore, busy, loadMore, scroller }: {
  /** The first page has rendered. */
  ready: boolean;
  /** Items loaded so far, and whether the page's loadMore can fetch more / is fetching. */
  count: number; canLoadMore: boolean; busy: boolean;
  loadMore: () => unknown;
  scroller?: () => HTMLElement | null;
}): void {
  const location = useLocation();
  const navigationType = useNavigationType();
  const getScroller = () => (scroller ? scroller() : document.getElementById('main-content'));
  const key = scrollSnapshotKey(location);
  const live = useRef({ key, count, top: 0 });
  const target = useRef<ScrollSnapshot | null | undefined>(undefined);
  const deadline = useRef(0);
  const loadFailed = useRef(false);
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;
  if (target.current === undefined) {
    const saved = shouldRestoreScroll(navigationType) ? readScrollSnapshot(key) : null;
    target.current = saved && saved.top > 0 ? saved : null;
  }

  // Committed values only: a render for a location this page never reaches must not move the key.
  useEffect(() => { live.current.key = key; live.current.count = count; }, [key, count]);

  // Remember where the user is; save when the page goes away (route change or tab close).
  useLayoutEffect(() => {
    const node = getScroller();
    if (node && !target.current) live.current.top = node.scrollTop;
    const onScroll = () => { live.current.top = node ? node.scrollTop : 0; };
    const save = () => saveScrollSnapshot(live.current.key, { top: live.current.top, count: live.current.count });
    const abandon = () => { target.current = null; };
    node?.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', save);
    USER_INPUTS.forEach(type => window.addEventListener(type, abandon, { capture: true, passive: true }));
    return () => {
      node?.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', save);
      USER_INPUTS.forEach(type => window.removeEventListener(type, abandon, { capture: true }));
      // Mid-restore the live position is still 0: keep what we were restoring to.
      if (target.current) saveScrollSnapshot(live.current.key, target.current);
      else save();
    };
  }, []);

  useEffect(() => {
    const wanted = target.current;
    if (!wanted || !ready) return;
    if (!deadline.current) deadline.current = Date.now() + RESTORE_DEADLINE_MS;
    if (count < wanted.count && canLoadMore && !loadFailed.current && Date.now() < deadline.current) {
      // A failed page ends the catching-up (no retry storm); we still scroll as far as we got.
      if (!busy) Promise.resolve().then(() => loadMoreRef.current()).catch(() => { loadFailed.current = true; });
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = () => {
      if (target.current !== wanted) return; // the user took over
      const node = getScroller();
      if (!node) { target.current = null; return; }
      const tallEnough = node.scrollHeight - node.clientHeight >= wanted.top - 1;
      if (tallEnough || Date.now() >= deadline.current) {
        node.scrollTop = wanted.top;
        live.current.top = node.scrollTop;
        target.current = null;
        return;
      }
      timer = setTimeout(attempt, 100);
    };
    attempt();
    return () => { if (timer) clearTimeout(timer); };
  }, [ready, count, canLoadMore, busy]);
}
