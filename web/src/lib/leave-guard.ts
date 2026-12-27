// "You have unsaved work" guard for pages whose state the app cannot persist
// (the sandboxed Creative Studio editors). The app uses <BrowserRouter>, which
// has no blocker API, so three exits are covered by hand:
//   - closing/reloading the tab: beforeunload;
//   - in-app links (sidebar, bottom bar, any <a href="/…">): a capture-phase
//     click listener that runs before React's, asks, then navigates itself;
//   - phone/browser Back: a back-close layer that refuses to close until the
//     user confirms, then steps back once more to actually leave.
// Programmatic navigate() calls from buttons are not intercepted.
import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { pushBackLayer } from './back-close';

/** Same-origin, plain left click on an in-app link that leaves `currentPath`. */
export function guardedLinkTarget(event: Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'defaultPrevented'>,
  anchor: { href: string; target?: string; hasAttribute: (name: string) => boolean } | null, origin: string, currentPath: string): string | null {
  if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return null;
  let url: URL;
  try { url = new URL(anchor.href, origin); } catch { return null; }
  if (url.origin !== origin) return null;
  if (url.pathname === currentPath && !url.search) return null;
  return url.pathname + url.search + url.hash;
}

export function useLeaveGuard(active: boolean, message: string, confirmLeave: (message: string) => boolean = text => window.confirm(text)): void {
  const navigate = useNavigate();
  const ref = useRef({ message, confirmLeave });
  ref.current = { message, confirmLeave };
  useEffect(() => {
    if (!active) return;
    let leaving = false;
    const onBeforeUnload = (event: BeforeUnloadEvent) => { if (leaving) return; event.preventDefault(); event.returnValue = ''; };
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      const to = guardedLinkTarget(event, anchor, window.location.origin, window.location.pathname);
      if (!to) return;
      event.preventDefault();
      event.stopPropagation();
      if (!ref.current.confirmLeave(ref.current.message)) return;
      leaving = true;
      // Take the guard entry's slot (replace), then drop the layer: no stray
      // same-URL entry is left behind for Back to land on.
      navigate(to, { replace: true });
      release();
    };
    const release = pushBackLayer(() => {
      if (!ref.current.confirmLeave(ref.current.message)) return false;
      leaving = true;
      // This Back only popped the guard's own entry; take the real step back.
      setTimeout(() => window.history.back(), 0);
    });
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
      if (!leaving) release();
    };
  }, [active, navigate]);
}
