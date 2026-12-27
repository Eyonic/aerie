// The shell has one scroller (#main-content) for every page. A new page starts at the
// top; Back and Forward return to where you were on that page.
import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

const RESTORE_DEADLINE_MS = 5000;
const MAX_ENTRIES = 100;
const USER_INPUTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;
const tops = new Map<string, number>();

function remember(key: string, top: number) {
  tops.delete(key);
  tops.set(key, top);
  if (tops.size > MAX_ENTRIES) tops.delete(tops.keys().next().value!);
}

export function usePageScroll(): void {
  const { key, pathname } = useLocation();
  const type = useNavigationType();
  const lastPath = useRef<string | null>(null);
  useLayoutEffect(() => {
    const node = document.getElementById('main-content');
    if (!node) return;
    const samePage = lastPath.current === pathname;
    lastPath.current = pathname;
    const saved = type === 'POP' ? tops.get(key) : undefined;
    if (!samePage && node.scrollTop) node.scrollTop = 0;

    let wanted = saved || 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = Date.now() + RESTORE_DEADLINE_MS;
    const stop = () => { wanted = 0; clearTimeout(timer); };
    // The page fetches its content first, so its old height comes back a little later.
    const attempt = () => {
      if (!wanted) return;
      if (node.scrollHeight - node.clientHeight >= wanted - 1) { node.scrollTop = wanted; stop(); }
      else if (Date.now() >= deadline) stop(); // too late: a jump would now interrupt reading
      else timer = setTimeout(attempt, 60);
    };
    attempt();

    const onScroll = () => { if (!wanted) remember(key, node.scrollTop); };
    if (!wanted) remember(key, node.scrollTop);
    node.addEventListener('scroll', onScroll, { passive: true });
    USER_INPUTS.forEach(input => window.addEventListener(input, stop, { capture: true, passive: true }));
    return () => {
      stop();
      node.removeEventListener('scroll', onScroll);
      USER_INPUTS.forEach(input => window.removeEventListener(input, stop, { capture: true }));
    };
  }, [key, pathname]);
}
