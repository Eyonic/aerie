// Shared background-inert bookkeeping for every body-portal dialog (Modal, the
// media players). Each dialog used to snapshot/restore `inert` on its own, so a
// player opened above a Modal recorded #root as "already inert" and re-applied
// that after the Modal had restored it — the whole app stayed unclickable.
// Here the original state is saved once, everything except the TOPMOST surface
// is inert while any dialog is open, and it is restored exactly when the last
// one closes, regardless of the order dialogs close in.

type SavedState = { inert: boolean; inertAttribute: string | null; ariaHidden: string | null };

const stack: HTMLElement[] = [];
const saved = new Map<HTMLElement, SavedState>();
const keyOwners = new WeakMap<Event, HTMLElement | null>();

function restore(element: HTMLElement): void {
  const state = saved.get(element);
  if (!state) return;
  saved.delete(element);
  element.inert = state.inert;
  if (state.inertAttribute === null) element.removeAttribute('inert');
  else element.setAttribute('inert', state.inertAttribute);
  if (state.ariaHidden === null) element.removeAttribute('aria-hidden');
  else element.setAttribute('aria-hidden', state.ariaHidden);
}

function sync(): void {
  const top = stack[stack.length - 1];
  if (!top) {
    for (const element of Array.from(saved.keys())) restore(element);
    return;
  }
  for (const element of Array.from(document.body.children)) {
    if (!(element instanceof HTMLElement) || element.hasAttribute('data-toasts')) continue; // messages stay readable above a dialog
    if (element === top || element.contains(top)) { restore(element); continue; }
    if (!saved.has(element)) {
      saved.set(element, { inert: element.inert, inertAttribute: element.getAttribute('inert'), ariaHidden: element.getAttribute('aria-hidden') });
    }
    element.inert = true;
    element.setAttribute('inert', '');
    element.setAttribute('aria-hidden', 'true');
  }
}

/** Registers an open dialog surface (a <body> child or a node inside one); returns its release function. */
export function pushDialogSurface(surface: HTMLElement): () => void {
  stack.push(surface);
  sync();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const index = stack.lastIndexOf(surface);
    if (index >= 0) stack.splice(index, 1);
    sync();
  };
}

/**
 * True when `surface` was the topmost dialog at the moment this key event began
 * dispatching. The owner is pinned per event: closing the top dialog can unmount
 * it (microtask flush) before the next listener runs, and without the pin the
 * dialog underneath would see itself as topmost and close on the same Escape.
 */
export function ownsDialogKey(surface: HTMLElement | null | undefined, event: Event): boolean {
  if (!keyOwners.has(event)) keyOwners.set(event, stack[stack.length - 1] || null);
  const owner = keyOwners.get(event);
  return !owner || owner === surface;
}
