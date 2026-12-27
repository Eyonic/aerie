// Shared UI primitives used across every page. Keeps the look consistent.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { ownsDialogKey, pushDialogSurface } from '../lib/dialog-stack';
import { useBackToClose } from '../lib/back-close';
import { useToasts } from '../lib/store';
import { VaseArt, hasVaseArt, type VaseArtName } from './VaseArt';

export function Spinner({ size = 20, className = '' }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className={cx('animate-spin', className)} fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.2" strokeWidth="2.5" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

/** How full a player slider is, in percent (see .cb-range and .cb-rail). */
export function railStyle(value: number, buffer = value) {
  return { '--value': `${value}%`, '--buffer': `${buffer}%` } as React.CSSProperties;
}

export function PageLoader() {
  return <div className="grid place-items-center h-full min-h-[50vh] text-brand-400"><Spinner size={34} /></div>;
}

export function EmptyState({ icon, title, subtitle, action, art }: { icon?: React.ReactNode; title: string; subtitle?: string; action?: React.ReactNode;
  /** A vase painting instead of the icon, once that picture exists. */ art?: VaseArtName }) {
  return (
    <div className="grid place-items-center text-center py-20 px-6 animate-fade-in">
      {art && hasVaseArt(art) ? <VaseArt name={art} className="w-full max-w-lg mb-7" /> : (
        <div className="w-16 h-16 rounded-2xl bg-ink-850 border border-ink-600 grid place-items-center text-brand-500 mb-4">
          {icon || <Icon.Cloud size={30} />}
        </div>
      )}
      <h3 className="text-white font-bold text-2xl">{title}</h3>
      {subtitle && <p className="muted text-[0.9375rem] max-w-sm mt-1.5 [text-wrap:balance]">{subtitle}</p>}
      {action && <div className="mt-5">{action}</div>}
    </div>
  );
}

export function PageHeader({ title, subtitle, icon, actions }: { title: string; subtitle?: string; icon?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 mb-6 flex-wrap">
      <div className="flex items-center gap-3 min-w-0">
        {icon && <div className="w-8 h-11 shrink-0 grid items-center text-slate-100">{icon}</div>}
        <div className="min-w-0">
          <h1 className="text-[1.75rem] leading-tight font-bold text-white">{title}</h1>
          {subtitle && <p className="muted text-sm mt-0.5">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'audio[controls]',
  'video[controls]',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

function visibleFocusableElements(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(element => !element.hidden && element.getAttribute('aria-hidden') !== 'true' && element.getClientRects().length > 0);
}

export type ModalMotion = 'scale' | 'fade';

export function modalAnimationClasses(motion: ModalMotion) {
  return {
    overlay: motion === 'scale' ? 'animate-fade-in' : 'animate-opacity-in',
    surface: motion === 'scale' ? 'animate-scale-in' : '',
  } as const;
}

export function Modal({ open, onClose, title, children, footer, size = 'md', dismissible = true, ariaLabel = 'Dialog', motion = 'scale', backCloses = true, bleed = false }:
  { open: boolean; onClose: () => void; title?: string; children: React.ReactNode; footer?: React.ReactNode; size?: 'sm' | 'md' | 'lg' | 'xl'; dismissible?: boolean; ariaLabel?: string; motion?: ModalMotion;
    /** Browser/phone Back closes the dialog. Pass false when the page keeps the dialog in the URL itself. */
    backCloses?: boolean;
    /** The dialog opens with a picture from edge to edge: its scrollbar lies over the content. */
    bleed?: boolean }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const dismissibleRef = useRef(dismissible);
  const titleId = React.useId();
  onCloseRef.current = onClose;
  dismissibleRef.current = dismissible;
  // A non-dismissible dialog swallows Back the same way it swallows Escape.
  useBackToClose(open && backCloses, () => { if (!dismissibleRef.current) return false; return onCloseRef.current(); });
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overlay = dialog.parentElement;
    const surface = overlay || dialog;
    const releaseSurface = pushDialogSurface(surface);

    const requestedInitialFocus = dialog.querySelector<HTMLElement>('[data-modal-initial-focus], [autofocus]');
    if (!dialog.contains(document.activeElement)) (requestedInitialFocus || dialog).focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      // A player (or another Modal) stacked above owns the keyboard: one Escape
      // closes only the topmost dialog and Tab is trapped by that dialog alone.
      if (!ownsDialogKey(surface, event)) return;
      // An open menu inside this dialog closes first; the next Escape closes the dialog.
      if (event.key === 'Escape' && document.activeElement?.closest('[role="menu"]') && surface.contains(document.activeElement)) return;
      if (event.key === 'Escape' && dismissibleRef.current) {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = visibleFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !dialog.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      releaseSurface();
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [open]);
  if (!open) return null;
  const w = { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' }[size];
  const animation = modalAnimationClasses(motion);
  // Portal to <body> so the modal is positioned relative to the viewport, not a
  // page ancestor with a CSS transform (animate-fade-in) — that was shifting/clipping
  // modals off-center. max-h + inner scroll keeps tall modals inside the screen.
  return createPortal(
    // minmax(0,1fr): an implicit grid track is `auto`, which grows to the dialog's
    // min-content — one long unbreakable title pushed the dialog past the viewport.
    <div className={cx('fixed inset-0 z-[200] grid grid-cols-[minmax(0,1fr)] place-items-center p-4 bg-ink-950/80', animation.overlay)} onClick={dismissible ? onClose : undefined}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={title ? titleId : undefined}
        aria-label={title ? undefined : ariaLabel} tabIndex={-1}
        className={cx('glass-strong rounded-2xl shadow-float w-full min-w-0 max-h-[92vh] supports-[height:1dvh]:max-h-[92dvh] flex flex-col', w, animation.surface)} onClick={e => e.stopPropagation()}>
        {title && (
          <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-ink-600 shrink-0">
            <h2 id={titleId} title={title} className="min-w-0 truncate text-lg font-bold text-white">{title}</h2>
            {dismissible && <button type="button" className="icon-btn shrink-0" onClick={onClose} aria-label="Close dialog"><Icon.Close size={18} /></button>}
          </div>
        )}
        {/* Neither way moves the content when a loaded page suddenly needs to scroll. */}
        <div ref={scrollRef} className={bleed ? 'min-h-0 p-5 overflow-y-auto overflow-x-hidden rounded-2xl [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
          : 'min-h-0 p-5 overflow-y-auto [scrollbar-gutter:stable]'}>{children}</div>
        {bleed && <OverlayScrollbar target={scrollRef} />}
        {footer && <div className="flex justify-end gap-2 px-5 py-4 border-t border-ink-600 shrink-0">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** A thin scrollbar on top of the content, for a scroller that hides its own. */
function OverlayScrollbar({ target }: { target: React.RefObject<HTMLDivElement> }) {
  const [thumb, setThumb] = useState<{ top: number; height: number } | null>(null);
  const grab = useRef<{ y: number; scrollTop: number } | null>(null);
  useLayoutEffect(() => {
    const el = target.current;
    if (!el) return;
    const measure = () => {
      const { scrollTop, scrollHeight, clientHeight } = el;
      if (scrollHeight <= clientHeight + 1) { setThumb(null); return; }
      const height = Math.max(40, clientHeight * clientHeight / scrollHeight);
      setThumb({ height, top: el.offsetTop + (clientHeight - height) * scrollTop / (scrollHeight - clientHeight) });
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    watch?.observe(el);
    if (el.firstElementChild) watch?.observe(el.firstElementChild);
    return () => { el.removeEventListener('scroll', measure); watch?.disconnect(); };
  }, [target]);
  if (!thumb) return null;
  return (
    <div aria-hidden="true" className="absolute right-0 z-10 w-3 px-[3px] py-1 touch-none" style={thumb}
      onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); grab.current = { y: e.clientY, scrollTop: target.current?.scrollTop || 0 }; }}
      onPointerMove={e => {
        const el = target.current;
        if (!el || !grab.current) return;
        el.scrollTop = grab.current.scrollTop + (e.clientY - grab.current.y) * (el.scrollHeight - el.clientHeight) / (el.clientHeight - thumb.height);
      }}
      onPointerUp={() => { grab.current = null; }} onPointerCancel={() => { grab.current = null; }}>
      <div className="h-full rounded-full bg-slate-400 ring-1 ring-ink-950" />
    </div>
  );
}

// Lightweight right-click / kebab menu
export function Menu({ trigger, items, openUp = false, floatInDialog = false }: { trigger: React.ReactNode; items: { label: React.ReactNode; icon?: React.ReactNode; onClick: () => void; danger?: boolean; divider?: boolean }[];
  /** Inside a dialog the popup is inline: open it upwards near a dialog's bottom edge. */
  openUp?: boolean;
  /** For a menu in a scrolling list inside a Modal: that list would cut an inline popup off. */
  floatInDialog?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  // Cards clip their content (overflow-hidden), which used to cut the popup off
  // and leave most actions unreachable. Outside a dialog the popup is therefore
  // portalled to <body> and placed against the viewport. Inside a dialog it
  // stays inline (the rest of the page is inert there) or floats in its overlay.
  const [host, setHost] = useState<Element | null>(null);
  const floating = !!host;
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useBackToClose(open, () => setOpen(false), true);
  const inside = (node: Node | null) => !!node && (!!ref.current?.contains(node) || !!popupRef.current?.contains(node));
  useEffect(() => {
    const h = (e: MouseEvent) => { if (!inside(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const dialog = ref.current?.closest('[role="dialog"]');
    const nextHost = !dialog ? document.body : floatInDialog ? dialog.parentElement : null;
    setHost(nextHost);
    if (!nextHost || host !== nextHost) return; // measure it only where it will really stand
    const position = () => {
      const anchor = ref.current?.getBoundingClientRect();
      const popup = popupRef.current?.getBoundingClientRect();
      if (!anchor || !popup) return;
      const gap = 8;
      const left = Math.max(gap, Math.min(anchor.right - popup.width, window.innerWidth - popup.width - gap));
      const below = anchor.bottom + 4;
      const top = below + popup.height <= window.innerHeight - gap ? below : Math.max(gap, anchor.top - 4 - popup.height);
      setPlace({ left, top });
    };
    position();
    // The anchor moves with the page; following it is not worth the jitter.
    const close = (e: Event) => { if (!inside(e.target as Node)) setOpen(false); };
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', close, true); window.removeEventListener('resize', close); };
  }, [open, host]);
  const menuItems = () => Array.from((popupRef.current || ref.current)?.querySelectorAll<HTMLElement>('[role="menuitem"]') || []);
  const focusTrigger = () => ref.current?.querySelector<HTMLElement>('[aria-haspopup="menu"]')?.focus();
  // Keyboard users: land on the first item, like a native menu.
  useEffect(() => { if (open && (!floating || place)) menuItems()[0]?.focus({ preventScroll: true }); }, [open, floating, place]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); focusTrigger(); return; }
    const delta = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!delta && e.key !== 'Home' && e.key !== 'End') return;
    const list = menuItems();
    if (!list.length) return;
    e.preventDefault();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (at + delta + list.length) % list.length;
    list[next].focus();
  };
  // The trigger is caller-supplied; the ARIA state has to live on the real button.
  const triggerNode = React.isValidElement(trigger)
    ? React.cloneElement(trigger as React.ReactElement<any>, { 'aria-haspopup': 'menu', 'aria-expanded': open })
    : trigger;
  return (
    <div className="relative" ref={ref} onKeyDown={onKeyDown}
      onBlur={(e) => { if (open && !inside(e.relatedTarget as Node | null)) setOpen(false); }}>
      <div onMouseDown={(e) => { if (open) e.preventDefault(); }} onClick={(e) => { e.stopPropagation(); setOpen(o => !o); }}>{triggerNode}</div>
      {open && ((popup: React.ReactNode) => host ? createPortal(popup, host) : popup)(
        // preventDefault keeps focus where it is on press: Safari does not focus a clicked
        // button, so the blur (relatedTarget null) would close the menu before the click lands.
        <div role="menu" ref={popupRef} onMouseDown={e => e.preventDefault()} onClick={e => e.stopPropagation()}
          style={floating ? { position: 'fixed', left: place?.left ?? 0, top: place?.top ?? 0, visibility: place ? 'visible' : 'hidden' } : undefined}
          className={cx('min-w-[190px] max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto glass-strong rounded-xl shadow-float py-1.5',
            floating ? 'z-[250]' : openUp ? 'absolute right-0 bottom-full mb-1 z-50 animate-scale-in origin-bottom-right' : 'absolute right-0 top-full mt-1 z-50 animate-scale-in origin-top-right')}>
          {items.map((it, i) => (it.divider && !it.label) ? <div key={i} role="separator" className="my-1 border-t border-ink-600" /> : (
            <button key={i} type="button" role="menuitem" onClick={(e) => { e.stopPropagation(); setOpen(false); it.onClick(); }}
              className={cx('relative ring-inside w-full flex items-center gap-2.5 px-3.5 py-2 [@media(pointer:coarse)]:min-h-11 text-sm text-left transition-colors hover:bg-ink-700',
                it.divider && 'border-t border-ink-600 mt-1 pt-2.5',
                it.danger ? 'text-accent-red hover:bg-accent-red/10' : 'text-slate-300 hover:text-white')}>
              {it.icon && <span className="inline-flex shrink-0 text-current opacity-80">{it.icon}</span>}{it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ProgressBar({ value, className = '', color = 'bg-brand-500' }: { value: number; className?: string; color?: string }) {
  return (
    <div className={cx('h-1.5 rounded-full bg-ink-600 overflow-hidden', className)}>
      <div className={cx('h-full rounded-full transition-all', color)} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export function Badge({ children, color = 'brand' }: { children: React.ReactNode; color?: 'brand' | 'green' | 'red' | 'amber' | 'cyan' | 'slate' }) {
  const map: Record<string, string> = {
    brand: 'bg-brand-500/15 text-brand-300 border-brand-500/50',
    green: 'bg-accent-green/15 text-accent-green border-accent-green/50',
    red: 'bg-accent-red/15 text-accent-red border-accent-red/50',
    amber: 'bg-accent-amber/15 text-accent-amber border-accent-amber/50',
    cyan: 'bg-accent-cyan/15 text-accent-cyan border-accent-cyan/50',
    slate: 'text-slate-300 border-edge',
  };
  return <span className={cx('inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold border', map[color])}>{children}</span>;
}

export function Toaster() {
  const { toasts, dismiss } = useToasts();
  const iconFor = (l: string) => l === 'success' ? <Icon.Check size={18} /> : l === 'error' ? <Icon.Warning size={18} /> : l === 'warning' ? <Icon.Warning size={18} /> : <Icon.Info size={18} />;
  const colorFor = (l: string) => l === 'success' ? 'text-accent-green' : l === 'error' ? 'text-accent-red' : l === 'warning' ? 'text-accent-amber' : 'text-white';
  // On <body> and above a dialog, so the result of what you did there is readable;
  // it stays clear of the tab bar and the small player, and in the full player, whose
  // buttons are at the bottom, it goes under the header.
  return createPortal(
    <div data-toasts="" className={cx('fixed bottom-[calc(5rem+var(--aerie-safe-bottom))] lg:bottom-4 right-4 z-[210] flex flex-col gap-2 w-80 max-w-[calc(100vw-2rem)]',
      '[body:has([aria-label="Speakers_remote"])_&]:bottom-[calc(9rem+var(--aerie-safe-bottom))] lg:[body:has([aria-label="Speakers_remote"])_&]:bottom-20',
      '[body:has([aria-label="Audio_player"])_&]:bottom-[calc(11rem+var(--aerie-safe-bottom))] lg:[body:has([aria-label="Audio_player"])_&]:bottom-24',
      '[body:has([data-full-player])_&]:!bottom-auto [body:has([data-full-player])_&]:!top-[calc(4rem+var(--aerie-safe-top))]')} aria-label="Notifications">
      {toasts.map(t => (
        <div key={t.id} role={t.level === 'error' || t.level === 'warning' ? 'alert' : 'status'}
          aria-live={t.level === 'error' || t.level === 'warning' ? 'assertive' : 'polite'} aria-atomic="true"
          className="glass-strong rounded-xl shadow-float p-3.5 flex gap-3 animate-scale-in cursor-pointer" onClick={() => dismiss(t.id)}>
          <div aria-hidden="true" className={cx('mt-0.5', colorFor(t.level))}>{iconFor(t.level)}</div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-white">{t.title}</p>
            {t.body && <p className="text-xs muted mt-0.5">{t.body}</p>}
          </div>
          {t.action && <button type="button" className="btn-secondary !py-1 !px-3 text-xs shrink-0 self-center"
            onClick={e => { e.stopPropagation(); dismiss(t.id); t.action!.onClick(); }}>{t.action.label}</button>}
          <button type="button" className="icon-btn !w-7 !h-7 shrink-0" aria-label={`Dismiss ${t.title}`} onClick={() => dismiss(t.id)}>
            <Icon.Close size={14} />
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

// Simple confirm dialog hook usage: <ConfirmModal .../>
export function ConfirmModal({ open, onClose, onConfirm, title, message, confirmLabel = 'Confirm', danger }:
  { open: boolean; onClose: () => void; onConfirm: () => void; title: string; message?: string; confirmLabel?: string; danger?: boolean }) {
  return (
    <Modal open={open} onClose={onClose} title={title} size="sm"
      footer={<>
        <button className="btn-secondary" onClick={onClose}>Cancel</button>
        <button className={danger ? 'btn-danger' : 'btn-primary'} onClick={() => { onConfirm(); onClose(); }}>{confirmLabel}</button>
      </>}>
      <p className="text-sm muted">{message}</p>
    </Modal>
  );
}
