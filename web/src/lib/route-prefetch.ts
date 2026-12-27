// Fetch a page's code before it is opened: on hover/focus/touch of its menu
// link, and the main media pages once the app is idle. The imports are the same
// ones App.tsx's lazy() routes use, so the browser reuses the downloaded chunk.
const ROUTES: Record<string, () => Promise<unknown>> = {
  '/': () => import('../pages/Dashboard'),
  '/movies': () => import('../pages/Movies'),
  '/tv': () => import('../pages/TVShows'),
  '/music': () => import('../pages/Music'),
  '/audiobooks': () => import('../pages/Audiobooks'),
  '/requests': () => import('../pages/Requests'),
  '/files': () => import('../pages/Files'),
  '/photos': () => import('../pages/Photos'),
  '/steps': () => import('../pages/StepRace'),
};
const done = new Set<string>();

export function prefetchRoute(path: string) {
  const load = ROUTES[path];
  if (!load || done.has(path)) return;
  done.add(path);
  load().catch(() => done.delete(path));
}

/** Warm the media pages in the background after the first screen has settled. */
export function prefetchMediaPagesWhenIdle() {
  const idle = (cb: () => void) => ('requestIdleCallback' in window
    ? (window as any).requestIdleCallback(cb, { timeout: 4000 })
    : setTimeout(cb, 2500));
  // Not on metered/slow connections.
  const conn = (navigator as any).connection;
  if (conn?.saveData || /2g/.test(conn?.effectiveType || '')) return;
  idle(() => ['/movies', '/tv', '/music', '/audiobooks'].forEach(prefetchRoute));
}
