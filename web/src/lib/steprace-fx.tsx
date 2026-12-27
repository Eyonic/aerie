// StepRace "game feel", hand-rolled: canvas confetti, coins flying to the coin
// counter, count-ups, the level-up modal, toasts and haptics. Everything here
// collapses to an instant, static result under prefers-reduced-motion.
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useBackToClose } from './back-close';
import { Icon } from './icons';
import { nativeBridge } from './steps-api';
import type { LevelUp, ShopItem } from './steprace-api';

const QUERY = '(prefers-reduced-motion: reduce)';
export const prefersReducedMotion = () => typeof matchMedia === 'function' && matchMedia(QUERY).matches;
export function useReducedMotion() {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof matchMedia !== 'function') return;
    const media = matchMedia(QUERY);
    const on = () => setReduced(media.matches);
    media.addEventListener?.('change', on);
    return () => media.removeEventListener?.('change', on);
  }, []);
  return reduced;
}

/** Phone vibration through the app bridge, else the web Vibration API; silently nothing on desktop. */
export function haptic(ms = 20) {
  try {
    const bridge = nativeBridge();
    if (bridge?.vibrate) { bridge.vibrate(Math.max(1, Math.min(400, Math.round(ms)))); return; }
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') navigator.vibrate(ms);
  } catch { /* haptics are decoration */ }
}

// Keyframes live here (not in tailwind.config) so the game layer stays self-contained.
const CSS = `
@keyframes sr-spin{to{transform:rotate(360deg)}}
@keyframes sr-pop{0%{transform:scale(.6);opacity:0}60%{transform:scale(1.08);opacity:1}100%{transform:scale(1)}}
@keyframes sr-rise{0%{transform:translateY(14px);opacity:0}100%{transform:none;opacity:1}}
@keyframes sr-sheet{0%{transform:translateY(100%)}100%{transform:none}}
@keyframes sr-shake{0%,100%{transform:rotate(0)}15%{transform:rotate(-7deg)}30%{transform:rotate(6deg)}45%{transform:rotate(-5deg)}60%{transform:rotate(4deg)}75%{transform:rotate(-2deg)}}
@keyframes sr-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
@keyframes sr-flame{0%,100%{transform:scale(1) rotate(-3deg)}50%{transform:scale(1.12) rotate(3deg)}}
@keyframes sr-trail{0%{opacity:0;transform:scale(.3)}30%{opacity:1}100%{opacity:0;transform:scale(1.25) translateY(-5px)}}
@keyframes sr-pulse{0%,100%{opacity:.55}50%{opacity:1}}
@keyframes sr-glow{0%,100%{box-shadow:0 0 0 0 rgba(250,204,21,.0)}50%{box-shadow:0 0 0 6px rgba(250,204,21,.28)}}
@keyframes sr-burst{0%{transform:scale(.2);opacity:.9}100%{transform:scale(2.4);opacity:0}}
@keyframes sr-lid{0%{transform:none}100%{transform:translateY(-16px) rotate(-18deg)}}
@keyframes sr-squat{0%,100%{transform:translateY(0)}50%{transform:translateY(7px)}}
@keyframes sr-press{0%,100%{transform:rotate(0)}50%{transform:rotate(7deg)}}
@keyframes sr-reach{0%,100%{transform:rotate(-8deg)}50%{transform:rotate(8deg)}}
@keyframes sr-hop{0%,100%{transform:translateY(0)}50%{transform:translateY(-7px)}}
/* Entrance animations fill BACKWARDS only: a transform animation that keeps filling forwards makes its element the containing block of every position:fixed descendant (sheets and full-screen layers opened from inside a tab would be trapped in it). */
.sr-spin{animation:sr-spin 3.2s linear infinite}.sr-pop{animation:sr-pop .45s cubic-bezier(.2,1.2,.4,1) backwards}.sr-rise{animation:sr-rise .32s ease-out backwards}
.sr-sheet{animation:sr-sheet .28s cubic-bezier(.2,.9,.3,1) backwards}.sr-shake{animation:sr-shake .7s ease-in-out infinite}.sr-bob{animation:sr-bob 2.4s ease-in-out infinite}
.sr-flame{animation:sr-flame 1.1s ease-in-out infinite;display:inline-block}.sr-trail{animation:sr-trail 1.4s ease-out infinite}.sr-pulse{animation:sr-pulse 1.6s ease-in-out infinite}
.sr-glow{animation:sr-glow 1.8s ease-in-out infinite}.sr-burst{animation:sr-burst .7s ease-out both}.sr-lid{animation:sr-lid .5s cubic-bezier(.2,1.2,.4,1) both;transform-origin:10% 100%}
.sr-squat{animation:sr-squat 1.6s ease-in-out infinite}.sr-press{animation:sr-press 1.6s ease-in-out infinite;transform-origin:85% 85%}
.sr-reach{animation:sr-reach 2.4s ease-in-out infinite;transform-origin:50% 90%}.sr-hop{animation:sr-hop .8s ease-in-out infinite}
.sr-noscroll::-webkit-scrollbar{display:none}.sr-noscroll{scrollbar-width:none}
.sr-press-fx{transition:transform .12s ease}.sr-press-fx:active{transform:scale(.96)}
@media (prefers-reduced-motion: reduce){.sr-spin,.sr-pop,.sr-rise,.sr-sheet,.sr-shake,.sr-bob,.sr-flame,.sr-trail,.sr-pulse,.sr-glow,.sr-burst,.sr-lid,.sr-squat,.sr-press,.sr-reach,.sr-hop{animation:none!important}.sr-trail{opacity:.8}.sr-lid{transform:translateY(-16px) rotate(-18deg)}.sr-press-fx:active{transform:none}}
`;
export const FxStyles = () => <style>{CSS}</style>;

/** Animates a number towards `value`; renders the final value immediately under reduced motion. */
export function CountUp({ value, duration = 700, format = (n: number) => Math.round(n).toLocaleString('en-US'), className }: { value: number; duration?: number; format?: (value: number) => string; className?: string }) {
  const reduced = useReducedMotion();
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (reduced || typeof requestAnimationFrame !== 'function' || from.current === value) { from.current = value; setShown(value); return; }
    const start = from.current, begun = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = Math.min(1, (now - begun) / duration), eased = 1 - (1 - t) ** 3;
      const current = start + (value - start) * eased;
      from.current = current; setShown(current);
      if (t < 1) frame = requestAnimationFrame(tick); else from.current = value;
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [value, duration, reduced]);
  return <span className={className}>{format(shown)}</span>;
}

// ---- confetti ----
const CONFETTI = ['#de7a4a', '#22d3ee', '#f59e0b', '#ec4899', '#10b981', '#fde047', '#f3eada'];
function runConfetti(canvas: HTMLCanvasElement, origin?: { x: number; y: number }) {
  const context = canvas.getContext?.('2d');
  if (!context) return () => undefined;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  const width = window.innerWidth, height = window.innerHeight;
  canvas.width = width * ratio; canvas.height = height * ratio;
  context.scale(ratio, ratio);
  const from = origin || { x: width / 2, y: height * 0.35 };
  const parts = Array.from({ length: 110 }, (_, index) => {
    const angle = Math.random() * Math.PI * 2, speed = 4 + Math.random() * 9;
    return { x: from.x, y: from.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 5, size: 5 + Math.random() * 6, spin: Math.random() * 6, vs: (Math.random() - 0.5) * 0.5, color: CONFETTI[index % CONFETTI.length], life: 0 };
  });
  let frame = 0, stopped = false;
  const tick = () => {
    if (stopped) return;
    context.clearRect(0, 0, width, height);
    let alive = 0;
    for (const part of parts) {
      part.life += 1; part.vy += 0.28; part.vx *= 0.985; part.x += part.vx; part.y += part.vy; part.spin += part.vs;
      const alpha = Math.max(0, 1 - part.life / 130);
      if (alpha <= 0 || part.y > height + 20) continue;
      alive += 1;
      context.save(); context.globalAlpha = alpha; context.translate(part.x, part.y); context.rotate(part.spin);
      context.fillStyle = part.color; context.fillRect(-part.size / 2, -part.size / 4, part.size, part.size / 2); context.restore();
    }
    if (alive > 0) frame = requestAnimationFrame(tick); else context.clearRect(0, 0, width, height);
  };
  frame = requestAnimationFrame(tick);
  return () => { stopped = true; cancelAnimationFrame(frame); context.clearRect(0, 0, width, height); };
}

function flyCoins(origin: { x: number; y: number }, count: number) {
  const target = document.querySelector('[data-sr-coins]')?.getBoundingClientRect();
  if (!target || typeof document.body.animate !== 'function') return;
  const to = { x: target.left + target.width / 2, y: target.top + target.height / 2 };
  for (let index = 0; index < Math.min(12, Math.max(4, count)); index += 1) {
    const coin = document.createElement('span');
    coin.setAttribute('aria-hidden', 'true');
    coin.style.cssText = `position:fixed;left:${origin.x}px;top:${origin.y}px;z-index:9999;width:20px;height:20px;background-image:url(/art/steprace/icons.webp);background-size:800% 800%;background-position:0 0;pointer-events:none;will-change:transform`;
    document.body.appendChild(coin);
    const spread = { x: (Math.random() - 0.5) * 120, y: (Math.random() - 0.5) * 90 - 30 };
    coin.animate([
      { transform: 'translate(-50%,-50%) scale(.4)', opacity: 0 },
      { transform: `translate(calc(-50% + ${spread.x}px),calc(-50% + ${spread.y}px)) scale(1.15)`, opacity: 1, offset: 0.3 },
      { transform: `translate(calc(-50% + ${to.x - origin.x}px),calc(-50% + ${to.y - origin.y}px)) scale(.5)`, opacity: 0.9 },
    ], { duration: 850 + index * 45, easing: 'cubic-bezier(.4,0,.2,1)', delay: index * 35, fill: 'both' }).onfinish = () => coin.remove();
    window.setTimeout(() => coin.remove(), 2500); // belt and braces when the tab is hidden and onfinish never fires
  }
}

// ---- provider ----
type ToastKind = 'ok' | 'error' | 'info';
export interface RewardInput { xp?: number; coins?: number; item?: ShopItem | null; levelUp?: LevelUp | null }
export interface Fx {
  toast: (text: string, kind?: ToastKind) => void;
  confetti: (origin?: { x: number; y: number }) => void;
  /** Reward moment: haptic + coin flight + confetti, then the level-up modal when there is one. */
  reward: (reward: RewardInput, from?: Element | null) => void;
  levelUp: (levelUp: LevelUp) => void;
}
const noop: Fx = { toast: () => undefined, confetti: () => undefined, reward: () => undefined, levelUp: () => undefined };
const FxContext = createContext<Fx>(noop);
export const useFx = () => useContext(FxContext);

export function FxProvider({ children, toastBottom = '5.5rem' }: { children: React.ReactNode; toastBottom?: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stopRef = useRef<() => void>(() => undefined);
  const [toasts, setToasts] = useState<{ id: number; text: string; kind: ToastKind }[]>([]);
  const [level, setLevel] = useState<LevelUp | null>(null);
  const seq = useRef(0);
  const timers = useRef<number[]>([]);
  useEffect(() => () => { stopRef.current(); timers.current.forEach(timer => window.clearTimeout(timer)); }, []);

  const toast = useCallback((text: string, kind: ToastKind = 'info') => {
    const id = ++seq.current;
    setToasts(current => [...current.slice(-2), { id, text, kind }]);
    timers.current.push(window.setTimeout(() => setToasts(current => current.filter(item => item.id !== id)), kind === 'error' ? 4500 : 2800));
  }, []);
  const confetti = useCallback((origin?: { x: number; y: number }) => {
    if (prefersReducedMotion() || !canvasRef.current || typeof requestAnimationFrame !== 'function') return;
    stopRef.current();
    stopRef.current = runConfetti(canvasRef.current, origin);
  }, []);
  // A claim and the shell's own level watcher can both report the same level-up: celebrate it once.
  const lastLevel = useRef({ to: 0, at: 0 });
  const levelUp = useCallback((next: LevelUp) => {
    if (lastLevel.current.to === next.to && Date.now() - lastLevel.current.at < 15_000) return;
    lastLevel.current = { to: next.to, at: Date.now() };
    setLevel(next); haptic(60); confetti();
  }, [confetti]);
  const reward = useCallback((input: RewardInput, from?: Element | null) => {
    haptic(35);
    const rect = from?.getBoundingClientRect?.();
    const origin = rect ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    if (!prefersReducedMotion()) { if ((input.coins || 0) > 0) flyCoins(origin, Math.ceil((input.coins || 0) / 10)); confetti(origin); }
    const bits = [input.xp ? `+${input.xp} XP` : '', input.coins ? `+${input.coins} coins` : '', input.item ? input.item.name : ''].filter(Boolean);
    if (bits.length) toast(bits.join(' · '), 'ok');
    if (input.levelUp) timers.current.push(window.setTimeout(() => levelUp(input.levelUp as LevelUp), prefersReducedMotion() ? 0 : 900));
  }, [confetti, levelUp, toast]);
  const value = useMemo(() => ({ toast, confetti, reward, levelUp }), [toast, confetti, reward, levelUp]);

  return (
    <FxContext.Provider value={value}>
      <FxStyles />
      {children}
      <canvas ref={canvasRef} aria-hidden="true" className="fixed inset-0 w-full h-full pointer-events-none z-[9998]" />
      <div className="fixed inset-x-0 z-[9997] flex flex-col items-center gap-2 px-4 pointer-events-none" style={{ bottom: `calc(var(--aerie-safe-bottom, 0px) + ${toastBottom})` }} role="status" aria-live="polite">
        {toasts.map(item => (
          <div key={item.id} className="sr-rise max-w-[22rem] w-fit flex items-start gap-2.5 px-4 py-2.5 rounded-xl text-sm font-medium shadow-float border border-ink-600 bg-ink-850 text-white">
            {item.kind === 'error' ? <Icon.Warning size={18} className="mt-px shrink-0 text-accent-red" /> : item.kind === 'ok' ? <Icon.Check size={18} className="mt-px shrink-0 text-accent-green" /> : null}
            <span className="min-w-0 break-words">{item.text}</span>
          </div>
        ))}
      </div>
      {level && <LevelUpModal levelUp={level} onClose={() => setLevel(null)} />}
    </FxContext.Provider>
  );
}

function LevelUpModal({ levelUp, onClose }: { levelUp: LevelUp; onClose: () => void }) {
  useBackToClose(true, onClose);
  const button = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { button.current?.focus(); }, []);
  return (
    <div className="fixed inset-0 z-[9990] grid place-items-center p-6 bg-ink-950/85 animate-opacity-in" role="dialog" aria-modal="true" aria-labelledby="sr-levelup-title"
      onKeyDown={event => { if (event.key === 'Escape') onClose(); }}>
      <div className="sr-pop w-full max-w-xs rounded-3xl border border-ink-500 bg-ink-850 p-6 text-center shadow-float">
        <div className="relative mx-auto w-28 h-28 grid place-items-center">
          <span className="absolute inset-0 rounded-full bg-accent-amber/30 sr-burst" aria-hidden="true" />
          <span className="absolute inset-2 rounded-full sr-spin opacity-70" aria-hidden="true" style={{ background: 'conic-gradient(#fde047,transparent 25%,#f59e0b 50%,transparent 75%,#fde047)' }} />
          <span className="relative w-20 h-20 rounded-full bg-ink-900 border-2 border-accent-amber grid place-items-center text-3xl font-black text-accent-amber tabular-nums">{levelUp.to}</span>
        </div>
        <p className="mt-4 text-xs font-bold text-accent-amber">Level up!</p>
        <h2 id="sr-levelup-title" className="mt-1 text-2xl font-black text-white break-words">{levelUp.title}</h2>
        <p className="mt-1 text-sm text-slate-400">Level {levelUp.from} → {levelUp.to}. Keep walking!</p>
        <button ref={button} type="button" className="btn-primary w-full mt-5 justify-center" onClick={onClose}>Awesome</button>
      </div>
    </div>
  );
}
