// Shared StepRace building blocks: game context, framed avatar, bottom sheet,
// full-screen layer, empty states, photo capture button.
import React, { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import { GameIcon, IconText } from './GameIcon';
import { createPortal } from 'react-dom';
import { ownsDialogKey, pushDialogSurface } from '../../lib/dialog-stack';
import { useBackToClose } from '../../lib/back-close';
import { cx, initials } from '../../lib/utils';
import { TONE, textOn } from '../../lib/tones';
import { frameStyle } from '../../lib/steprace-cosmetics';
import { stepsImageSrc, type GameUser, type Me, type Person } from '../../lib/steprace-api';
import type { StepSummary } from '../../lib/steps-api';

export type GameTab = 'home' | 'race' | 'quests' | 'moments' | 'chat';
export type ProfileSection = 'profile' | 'shop' | 'gifts';
export interface Game {
  /** null = the server has no v2 game layer (or it has not answered yet, see `v2`). */
  me: Me | null;
  /** null while /me is loading, false when the server is v1-only. */
  v2: boolean | null;
  setMe: (me: Me) => void;
  refreshMe: () => Promise<void>;
  summary: StepSummary | null;
  tokenMode: boolean;
  standalone: boolean;
  goTab: (tab: GameTab) => void;
  openProfile: (section?: ProfileSection) => void;
  openPerson: (user: GameUser) => void;
  sendGiftTo: (user: Person | null) => void;
}
export const GameContext = createContext<Game | null>(null);
export function useGame(): Game {
  const game = useContext(GameContext);
  if (!game) throw new Error('useGame outside the StepRace shell');
  return game;
}

export function GameAvatar({ user, frame, className, alt = '' }: { user: { displayName: string; avatarColor: string; avatarUrl: string | null }; frame?: string | null; className?: string; alt?: string }) {
  const src = stepsImageSrc(user.avatarUrl);
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [src]);
  const style = frameStyle(frame);
  const color = /^#[0-9a-f]{3,8}$/i.test(user.avatarColor || '') ? user.avatarColor : TONE.clay;
  return (
    <span className={cx('relative inline-block shrink-0 select-none rounded-full', className)} style={{ containerType: 'inline-size', boxShadow: style?.glow ? `0 0 12px ${style.glow}` : undefined }} data-frame={style ? (style.known ? frame : 'fallback') : undefined}>
      {style && <span className="absolute inset-0 rounded-full overflow-hidden" aria-hidden="true"><span className={cx('absolute -inset-1', style.spin && 'sr-spin')} style={{ background: style.ring }} /></span>}
      <span className="absolute rounded-full overflow-hidden" style={{ inset: style ? '8%' : 0, background: color }}>
        {src && !broken
          ? <img src={src} alt={alt} draggable={false} onError={() => setBroken(true)} className="absolute inset-0 w-full h-full object-cover" />
          : <span className={cx('absolute inset-0 grid place-items-center font-bold', textOn(color))} style={{ fontSize: '38cqw' }} aria-hidden={alt ? undefined : true}>{initials(user.displayName || '?')}</span>}
      </span>
    </span>
  );
}

export const firstName = (name: string) => (name || '').trim().split(/\s+/)[0] || 'Someone';

/** Modal layers must keep keyboard navigation inside the visible dialog. */
function trapTab(event: KeyboardEvent, root: HTMLElement | null) {
  if (event.key !== 'Tab' || !root) return;
  const controls = [...root.querySelectorAll<HTMLElement>('button,a[href],input,textarea,select,[tabindex]')]
    .filter(node => node.tabIndex >= 0 && !node.matches(':disabled,input[type="hidden"]') && !node.closest('[hidden],[aria-hidden="true"]'));
  const first = controls[0], last = controls.at(-1);
  if (!first) { event.preventDefault(); root.focus({ preventScroll: true }); return; }
  if (!controls.includes(document.activeElement as HTMLElement)) {
    event.preventDefault(); (event.shiftKey ? last : first)?.focus({ preventScroll: true });
  } else if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) {
    event.preventDefault(); last?.focus({ preventScroll: true });
  } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === root)) {
    event.preventDefault(); first.focus({ preventScroll: true });
  }
}

/** Document listeners still work when a removed/disabled control loses focus. */
function useDialogKeyboard(panel: React.RefObject<HTMLDivElement>, onClose: () => void) {
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const root = panel.current;
    if (!root) return;
    const previous = document.activeElement as HTMLElement | null;
    const release = pushDialogSurface(root);
    root.focus({ preventScroll: true });
    const keydown = (event: KeyboardEvent) => {
      if (!ownsDialogKey(root, event)) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); close.current();
      } else trapTab(event, root);
    };
    document.addEventListener('keydown', keydown, true);
    return () => {
      document.removeEventListener('keydown', keydown, true);
      release();
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [panel]);
}

/** Bottom sheet on phones, centred dialog on wide screens. Back / Escape / backdrop close it. */
export function Sheet({ title, onClose, children, tall }: { title: string; onClose: () => void; children: React.ReactNode; tall?: boolean }) {
  useBackToClose(true, onClose);
  const panel = useRef<HTMLDivElement | null>(null);
  const titleId = useId();
  useDialogKeyboard(panel, onClose);
  // Portalled: cards use backdrop-filter, which would otherwise become the containing block of a position:fixed sheet opened from inside one.
  return createPortal(
    <div className="fixed inset-0 z-[960] flex items-end sm:items-center justify-center">
      <button type="button" aria-label="Close" tabIndex={-1} className="absolute inset-0 bg-ink-950/80 animate-opacity-in cursor-default" onClick={onClose} />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className={cx('sr-sheet relative w-full sm:max-w-md bg-ink-850 border border-white/10 rounded-t-3xl sm:rounded-3xl shadow-float flex flex-col outline-none', tall ? 'h-[92dvh] sm:h-[80vh]' : 'max-h-[88dvh]')}
        style={{ paddingBottom: 'var(--aerie-safe-bottom, 0px)' }}>
        <div className="shrink-0 flex items-center gap-3 px-4 pt-3 pb-2">
          <span className="absolute left-1/2 -translate-x-1/2 top-1.5 w-10 h-1 rounded-full bg-slate-600 sm:hidden" aria-hidden="true" />
          <h2 id={titleId} className="flex-1 min-w-0 truncate text-base font-bold text-white mt-1.5">{title}</h2>
          <button type="button" aria-label="Close" onClick={onClose} className="w-9 h-9 grid place-items-center rounded-full bg-ink-700 text-slate-300 hover:text-white focus-visible:ring-2 focus-visible:ring-brand-400 outline-none">✕</button>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-4 pb-4">{children}</div>
      </div>
    </div>, document.body);
}

/** Black full-screen layer (story viewer, photo viewer, workout). */
export function FullScreen({ label, onClose, children, className, onKey }: { label: string; onClose: () => void; children: React.ReactNode; className?: string; onKey?: (event: React.KeyboardEvent) => void }) {
  useBackToClose(true, onClose);
  const root = useRef<HTMLDivElement | null>(null);
  useDialogKeyboard(root, onClose);
  return createPortal(
    <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label} className={cx('fixed inset-0 z-[950] bg-black text-white outline-none animate-opacity-in', className)}
      onKeyDown={event => { if (ownsDialogKey(root.current, event.nativeEvent)) onKey?.(event); }}>
      {children}
    </div>, document.body);
}

export function ImageViewer({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  return (
    <FullScreen label="Photo" onClose={onClose}>
      <button type="button" className="absolute inset-0 w-full h-full cursor-zoom-out" aria-label="Close photo" onClick={onClose}>
        <img src={src} alt={alt} className="w-full h-full object-contain" />
      </button>
      <button type="button" aria-label="Close" onClick={onClose} className="absolute right-3 w-10 h-10 grid place-items-center rounded-full bg-black/60 text-white text-lg" style={{ top: 'calc(var(--aerie-safe-top, 0px) + 0.75rem)' }}>✕</button>
    </FullScreen>
  );
}

export function Empty({ icon, title, text, action }: { icon: string; title: string; text?: string; action?: React.ReactNode }) {
  return (
    <div className="rounded-3xl border border-dashed border-edge/60 bg-ink-850 px-5 py-8 text-center">
      <div className="text-4xl sr-bob" aria-hidden="true"><GameIcon name={icon} size={80} /></div>
      <h3 className="mt-2 font-semibold text-white">{title}</h3>
      {text && <p className="mt-1 text-sm text-slate-400">{text}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}
export const NeedsUpdate = ({ what }: { what: string }) => <Empty icon="🛠️" title={`${what} isn’t available yet`} text="This Aerie server needs an update before this part of StepRace works. Your steps and the race keep working." />;
export function LoadError({ onRetry }: { onRetry: () => void }) {
  const retry = useRef(onRetry);
  retry.current = onRetry;
  useEffect(() => {
    const online = () => retry.current();
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, []);
  return <Empty icon="📡" title="Couldn’t load this" text="Check your connection and try again." action={<button type="button" className="btn-secondary" onClick={onRetry}>Try again</button>} />;
}
export const Skeleton = ({ className }: { className?: string }) => <div className={cx('rounded-2xl skeleton', className)} aria-hidden="true" />;

export function Bar({ fraction, className, tone = 'brand', label }: { fraction: number; className?: string; tone?: 'brand' | 'green' | 'amber'; label?: string }) {
  const tones = { brand: 'bg-brand-500', green: 'bg-accent-green', amber: 'bg-accent-amber' };
  const percent = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
  return (
    <div className={cx('h-2 rounded-full bg-ink-600 overflow-hidden', className)} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={label}>
      <div className={cx('h-full rounded-full transition-[width] duration-700 motion-reduce:transition-none', tones[tone])} style={{ width: `${percent}%` }} />
    </div>
  );
}

export function Segmented<T extends string>({ value, options, onChange, label, className }: { value: T; options: { key: NoInfer<T>; label: string; badge?: number }[]; onChange: (value: NoInfer<T>) => void; label: string; className?: string }) {
  return (
    <div role="tablist" aria-label={label} className={cx('grid p-1 rounded-2xl bg-ink-900 border border-ink-600', className)} style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map(option => (
        <button key={option.key} type="button" role="tab" aria-selected={value === option.key} onClick={() => onChange(option.key)}
          className={cx('relative flex items-center justify-center gap-1 min-w-0 py-2 px-1 rounded-xl text-sm font-semibold transition-colors outline-none focus-visible:ring-2 focus-visible:ring-brand-400', value === option.key ? 'bg-white text-ink-950' : 'text-slate-400 hover:text-white hover:bg-ink-700')}>
          <span className="min-w-0 truncate"><IconText text={option.label} /></span>{!!option.badge && <span className="shrink-0 inline-grid place-items-center min-w-[18px] h-[18px] px-1 rounded-full bg-brand-500 text-ink-950 text-[10px] font-bold align-middle">{option.badge > 99 ? '99+' : option.badge}</span>}
        </button>
      ))}
    </div>
  );
}

/** A button that opens the phone camera (the app's WebView file chooser) or a file picker on desktop; `gallery` also offers photos already on the phone. */
export function PhotoButton({ onPick, children, className, label, disabled, gallery }: { onPick: (file: File) => void; children: React.ReactNode; className?: string; label: string; disabled?: boolean; gallery?: boolean }) {
  const input = useRef<HTMLInputElement | null>(null);
  return (
    <>
      <input ref={input} type="file" accept="image/*" capture={gallery ? undefined : 'environment'} className="hidden" tabIndex={-1} aria-hidden="true" data-testid="sr-photo-input"
        onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) onPick(file); }} />
      <button type="button" aria-label={label} disabled={disabled} className={className} onClick={() => input.current?.click()}>{children}</button>
    </>
  );
}
