// Browser / phone Back closes the topmost open layer (Modal, video player)
// instead of leaving the page. Each layer pushes ONE same-URL history entry whose
// state lists the layers that were open at that moment; on popstate every
// registered layer missing from the landed entry's list closes, topmost first —
// so one Back press closes exactly one layer, and a multi-entry jump closes all
// the layers it skipped. The router's own state (key/idx/usr) is copied into our
// entries: react-router derives its index from history.state, so an entry without
// it would corrupt the index of the next router navigation.
import { useEffect, useRef } from 'react';

type Layer = { id: string; close: () => boolean | void; light: boolean; idx: unknown; path: string };

const KEY = 'aerieBack';
const layers: Layer[] = [];
let seq = 0;
// Our entry is current but its layer already closed; a history.back() is queued.
// A layer opening in that window reuses the entry instead of stacking a dead one.
let deadTop: string | null = null;
// Light layers (menus, the drawer) are a choice about the page itself. When that
// choice replaced the address (a sort order, the page you are already on), it landed
// on the menu's entry: step back and put it on the page's own entry instead.
const lightIds = new Set<string>();
// history.back() needs a few ms, and a dialog or page opened in between would be undone.
// What a menu choice or the click beside a menu opens comes right after it: wait for that.
const LIGHT_POP_DELAY_MS = 200;
let fold: { state: Record<string, unknown>; url: string } | null = null;

function routerState(): Record<string, unknown> {
  return (window.history.state || {}) as Record<string, unknown>;
}

function foldReplacedEntry(layer: Layer): void {
  const { idx, key } = routerState();
  const url = window.location.href;
  // Another page in the menu's place (the leave guard does that) is no choice about this page: it stays.
  if (typeof idx !== 'number' || idx !== layer.idx || window.location.pathname !== layer.path || entryIds().length) return;
  setTimeout(() => {
    const state = routerState();
    if (state.idx !== idx || state.key !== key || window.location.href !== url || entryIds().length) return;
    fold = { state, url };
    window.history.back();
  }, 0);
}

function entryIds(): string[] {
  const value = (window.history.state as Record<string, unknown> | null)?.[KEY];
  return Array.isArray(value) ? value as string[] : [];
}

function writeEntry(replace: boolean): void {
  const state = { ...(window.history.state || {}), [KEY]: layers.map(layer => layer.id) };
  if (replace) window.history.replaceState(state, '');
  else window.history.pushState(state, '');
}

function onPopState(): void {
  deadTop = null;
  if (fold) {
    // Runs before the router's own listener, which then reads the kept address.
    const { state, url } = fold;
    fold = null;
    if (routerState().idx === state.idx) window.history.replaceState({ ...state, ...(entryIds().length ? { [KEY]: entryIds() } : {}) }, '', url);
  }
  const ids = entryIds();
  const keep = new Set(ids);
  let refused = false;
  for (const layer of layers.filter(candidate => !keep.has(candidate.id)).reverse()) {
    // A layer may refuse (non-dismissible dialog): Back is then swallowed, like Escape.
    if (layer.close() === false) { refused = true; continue; }
    const index = layers.indexOf(layer);
    if (index >= 0) layers.splice(index, 1);
  }
  if (refused) { writeEntry(false); return; }
  // Landed on the leftover entry of a layer that closed out of order (or before a
  // reload): it shows nothing of its own, so keep going instead of a dead press.
  const top = ids[ids.length - 1];
  if (top && !layers.some(layer => layer.id === top)) window.history.back();
}

// Registered at module load, not on the first layer: after a full reload a leftover
// layer entry can be reached with Forward/Back before any layer has opened.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('popstate', onPopState);

/**
 * True while the current history entry is one a layer pushed. A "close this layer
 * and go to X" handler should then navigate with `replace`, so X takes the
 * layer's slot instead of leaving a same-URL leftover underneath it. Light layers
 * do not count: there `replace` means the page itself.
 */
export function onBackLayerEntry(): boolean {
  return entryIds().some(id => !lightIds.has(id));
}

/** Registers an open layer; returns its release function (call when the layer closes for any reason). */
export function pushBackLayer(close: () => boolean | void, light = false): () => void {
  const layer: Layer = { id: `${Date.now().toString(36)}-${++seq}`, close, light, idx: routerState().idx, path: window.location.pathname };
  if (light) lightIds.add(layer.id);
  const reuse = !!deadTop && entryIds().at(-1) === deadTop;
  deadTop = null;
  layers.push(layer);
  writeEntry(reuse);
  return () => {
    const index = layers.indexOf(layer);
    if (index < 0) return; // closed by Back: its entry is already gone
    layers.splice(index, 1);
    // Closed by its own button: pop our entry so history stays balanced. Deferred,
    // and skipped when something navigated meanwhile ("close and go to X" handlers
    // push/replace synchronously) — back() would undo that navigation instead.
    if (entryIds().at(-1) !== layer.id) { if (layer.light) foldReplacedEntry(layer); return; }
    deadTop = layer.id;
    setTimeout(() => {
      if (deadTop !== layer.id) return;
      deadTop = null;
      if (entryIds().at(-1) === layer.id) window.history.back();
      else if (layer.light) foldReplacedEntry(layer);
    }, layer.light ? LIGHT_POP_DELAY_MS : 0);
  };
}

/** Back-to-close for a layer that is open while `open` is true. `onClose` may return false to refuse. */
export function useBackToClose(open: boolean, onClose: () => boolean | void, light = false): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    return pushBackLayer(() => onCloseRef.current(), light);
  }, [open]);
}
