// The moving part of the photo viewer: swipe between photos, pinch / double-tap /
// wheel to zoom, drag a zoomed photo. Moves are written
// straight to the DOM so a drag does not re-render the page underneath.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../lib/icons';
import type { NativePhoto } from '../lib/model';

const MAX_ZOOM = 6;
const TAP_ZOOM = 2.5;
type Point = { x: number; y: number };
export type View = { scale: number; x: number; y: number };
const REST: View = { scale: 1, x: 0, y: 0 };

/** Keeps a zoomed photo from being dragged off the screen; `box` is the stage, `photo` the picture at scale 1. */
export function clampView(view: View, box: { width: number; height: number }, photo: { width: number; height: number }): View {
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale));
  const mx = Math.max(0, (photo.width * scale - box.width) / 2);
  const my = Math.max(0, (photo.height * scale - box.height) / 2);
  return { scale, x: Math.min(mx, Math.max(-mx, view.x)), y: Math.min(my, Math.max(-my, view.y)) };
}

/** Zooms so that the spot under `at` (measured from the middle of the stage) stays under the finger. */
export function zoomAt(view: View, scale: number, at: Point): View {
  const next = Math.min(MAX_ZOOM, Math.max(1, scale));
  const k = next / view.scale;
  return { scale: next, x: at.x - (at.x - view.x) * k, y: at.y - (at.y - view.y) * k };
}

/** What letting go means for a drag that started on an unzoomed photo. */
export function swipeResult(dx: number, dy: number, ms: number, width: number): 'prev' | 'next' | 'stay' {
  const quick = ms < 300;
  if (Math.abs(dx) <= Math.abs(dy) || Math.abs(dx) < (quick ? 40 : width * 0.3)) return 'stay';
  return dx > 0 ? 'prev' : 'next';
}

function Picture({ item, src, thumb, active }: { item: NativePhoto; src: string; thumb: string; active: boolean }) {
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  // A neighbour starts with its small picture; the full file loads once it is on screen.
  const [wanted, setWanted] = useState(active);
  useEffect(() => { if (active) setWanted(true); }, [active]);
  const name = item.path.split('/').pop() || item.path;
  return (
    <>
      {state !== 'ready' && <img src={thumb} alt="" draggable={false} onError={e => { e.currentTarget.style.visibility = 'hidden'; }} className="absolute inset-0 h-full w-full object-contain" />}
      {wanted && state !== 'failed' && <img src={src} alt={name} draggable={false} data-photo-full
        onLoad={() => setState('ready')} onError={() => setState('failed')}
        className="absolute inset-0 h-full w-full object-contain" />}
      {active && state === 'failed' && <p role="alert" className="absolute inset-x-0 bottom-6 mx-auto w-fit max-w-[90%] rounded-lg bg-ink-950 px-3 py-2 text-center text-sm text-white">The full photo could not be loaded. Check your connection and open it again.</p>}
    </>
  );
}

export function PhotoStage({ items, index, onNav, onClose, srcFor, thumbFor, videoSrcFor }: {
  items: NativePhoto[]; index: number; onNav: (d: number) => void; onClose: () => void;
  srcFor: (item: NativePhoto) => string; thumbFor: (item: NativePhoto) => string; videoSrcFor: (item: NativePhoto) => string;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const view = useRef<View>(REST);
  const pointers = useRef(new Map<number, Point>());
  const drag = useRef<{ start: Point; from: View; at: number; pinch?: { distance: number; mid: Point } } | null>(null);
  const moved = useRef(false);
  const lastTap = useRef<(Point & { at: number }) | null>(null);
  const settling = useRef<ReturnType<typeof setTimeout> | null>(null);
  const item = items[index];

  const frame = () => track.current?.querySelector<HTMLElement>('[data-active="true"] [data-zoom]') || null;
  const show = useCallback((next: View, animate = false) => {
    view.current = next;
    const el = frame();
    if (!el) return;
    el.style.transition = animate ? 'transform 180ms ease-out' : 'none';
    el.style.transform = next.scale === 1 && !next.x && !next.y ? '' : `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
  }, []);
  const shift = (x: number, y: number, animate = false) => {
    if (!track.current) return;
    track.current.style.transition = animate ? 'transform 180ms ease-out' : 'none';
    track.current.style.transform = x || y ? `translate(${x}px, ${y}px)` : '';
  };
  /** Size of the photo on screen at scale 1; the loaded file knows its rotation, the index may not. */
  const photoBox = (box: DOMRect) => {
    const img = frame()?.querySelector<HTMLImageElement>('[data-photo-full]');
    const w = img?.naturalWidth || item?.width || box.width, h = img?.naturalHeight || item?.height || box.height;
    const fit = Math.min(box.width / w, box.height / h);
    return { width: w * fit, height: h * fit };
  };
  const limit = (next: View) => {
    const box = stage.current!.getBoundingClientRect();
    return clampView(next, box, photoBox(box));
  };
  const fromMiddle = (p: Point): Point => {
    const box = stage.current!.getBoundingClientRect();
    return { x: p.x - box.left - box.width / 2, y: p.y - box.top - box.height / 2 };
  };

  // Another photo starts unzoomed and in the middle, before the browser paints it.
  useLayoutEffect(() => {
    if (settling.current) { clearTimeout(settling.current); settling.current = null; }
    view.current = REST;
    drag.current = null;
    lastTap.current = null;
    track.current?.querySelectorAll<HTMLElement>('[data-zoom]').forEach(el => { el.style.transition = 'none'; el.style.transform = ''; });
    shift(0, 0);
  }, [item?.path]);
  useEffect(() => () => { if (settling.current) clearTimeout(settling.current); }, []);

  // React attaches wheel listeners as passive; zooming must be able to stop the page scroll.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!frame()) return;
      e.preventDefault();
      show(limit(zoomAt(view.current, view.current.scale * Math.exp(-e.deltaY * 0.002), fromMiddle({ x: e.clientX, y: e.clientY }))));
    };
    // A drag we handle must not also become a browser scroll.
    const onTouchMove = (e: TouchEvent) => { if (pointers.current.size && e.cancelable) e.preventDefault(); };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => { el.removeEventListener('wheel', onWheel); el.removeEventListener('touchmove', onTouchMove); };
  });

  const begin = () => {
    const [a, b] = [...pointers.current.values()];
    if (!a) { drag.current = null; return; }
    drag.current = b
      ? { start: a, from: view.current, at: Date.now(), pinch: { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } } }
      : { start: a, from: view.current, at: Date.now() };
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (settling.current || (e.pointerType === 'mouse' && e.button !== 0)) return;
    // The bottom of a video holds its own play and time controls.
    if (e.target instanceof HTMLVideoElement && e.clientY > e.target.getBoundingClientRect().bottom - 90) return;
    // The first finger down means no other one is left, even if its lift was missed.
    if (e.isPrimary) pointers.current.clear();
    if (!pointers.current.size) moved.current = false;
    if (pointers.current.size >= 2) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) { moved.current = true; shift(0, 0); }
    begin();
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId) || !drag.current) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const { start, from, pinch } = drag.current;
    if (pinch) {
      const [a, b] = [...pointers.current.values()];
      if (!b || !frame()) return;
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const next = zoomAt(from, from.scale * Math.hypot(a.x - b.x, a.y - b.y) / pinch.distance, fromMiddle(pinch.mid));
      show(limit({ ...next, x: next.x + mid.x - pinch.mid.x, y: next.y + mid.y - pinch.mid.y }));
      return;
    }
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (!moved.current && Math.hypot(dx, dy) < 8) return;
    if (!moved.current) { moved.current = true; stage.current?.setPointerCapture?.(e.pointerId); }
    if (from.scale > 1) { show(limit({ ...from, x: from.x + dx, y: from.y + dy })); return; }
    if (e.pointerType === 'mouse') return;
    if (Math.abs(dx) > Math.abs(dy)) {
      const end = dx > 0 ? index === 0 : index === items.length - 1;
      shift(end ? dx / 4 : dx, 0);
    } else shift(0, 0);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!pointers.current.delete(e.pointerId) || !drag.current) return;
    const { start, from, at, pinch } = drag.current;
    // A hair above full size looks unzoomed but would block swiping.
    if (pinch && view.current.scale < 1.1) show(REST, true);
    if (pinch || from.scale > 1) { begin(); if (moved.current) return; }
    drag.current = null;
    if (moved.current) {
      if (e.pointerType === 'mouse') return;
      const width = stage.current?.clientWidth || window.innerWidth;
      const result = e.type === 'pointercancel' ? 'stay' : swipeResult(e.clientX - start.x, e.clientY - start.y, Date.now() - at, width);
      const d = result === 'prev' ? -1 : result === 'next' ? 1 : 0;
      if (!d || !items[index + d]) { shift(0, 0, true); return; }
      shift(-d * width, 0, true);
      settling.current = setTimeout(() => { settling.current = null; onNav(d); }, 180);
      return;
    }
    const tap = { x: e.clientX, y: e.clientY, at: Date.now() }, last = lastTap.current;
    lastTap.current = tap;
    if (!frame() || !last || tap.at - last.at > 320 || Math.hypot(tap.x - last.x, tap.y - last.y) > 40) return;
    lastTap.current = null;
    show(view.current.scale > 1 ? REST : limit(zoomAt(REST, TAP_ZOOM, fromMiddle(tap))), true);
  };

  // A click beside the photo closes the viewer, as before; one on the photo does not.
  const onClick = (e: React.MouseEvent) => {
    if (moved.current || view.current.scale > 1 || !item || e.target instanceof HTMLVideoElement) return;
    const photo = photoBox(stage.current!.getBoundingClientRect());
    const at = fromMiddle({ x: e.clientX, y: e.clientY });
    if (Math.abs(at.x) > photo.width / 2 + 12 || Math.abs(at.y) > photo.height / 2 + 12) onClose();
  };

  return (
    <div ref={stage} data-testid="photo-stage" className="relative flex-1 touch-none select-none overflow-hidden"
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClick={onClick}>
      <div ref={track} className="absolute inset-0">
        {[index - 1, index, index + 1].filter(i => items[i]).map(i => {
          const it = items[i], active = i === index;
          return (
            <div key={it.path} data-active={active} aria-hidden={!active} className="absolute inset-0" style={{ left: `${(i - index) * 100}%`, right: `${(index - i) * 100}%` }}>
              {it.kind === 'video' ? (
                <div className="absolute inset-0 grid place-items-center p-3">
                  {active ? <video src={videoSrcFor(it)} poster={thumbFor(it)} controls autoPlay playsInline className="max-h-full max-w-full rounded-lg bg-black" style={{ maxHeight: '100%' }} />
                    : <><img src={thumbFor(it)} alt="" draggable={false} className="max-h-full max-w-full" /><Icon.Play size={40} className="absolute text-white" /></>}
                </div>
              ) : (
                <div data-zoom className="absolute inset-0"><Picture item={it} src={srcFor(it)} thumb={thumbFor(it)} active={active} /></div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
