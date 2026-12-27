// Hand-rolled SVG bar chart (no chart library): bars + goal line in a stretched
// SVG, labels and tap targets as real HTML so text never distorts and every bar
// is a focusable button.
import React, { useEffect, useState } from 'react';
import { cx } from '../../lib/utils';
import { TONE } from '../../lib/tones';
import { compactSteps, formatSteps } from '../../lib/steprace';
import { niceMax } from '../../lib/steprace-game';

export interface ChartBar { key: string; label: string; value: number; title: string; detail?: string; met?: boolean; current?: boolean }

export function BarChart({ bars, goal, height = 132, labelEvery = 1, ariaLabel, empty = 'No steps recorded here yet.' }: { bars: ChartBar[]; goal?: number; height?: number; labelEvery?: number; ariaLabel: string; empty?: string }) {
  const [selected, setSelected] = useState<string | null>(null);
  const [grown, setGrown] = useState(false);
  useEffect(() => { const frame = requestAnimationFrame(() => setGrown(true)); return () => cancelAnimationFrame(frame); }, []);
  useEffect(() => setSelected(null), [bars.length, bars[0]?.key]);
  const peak = Math.max(0, ...bars.map(bar => bar.value));
  if (!bars.length || peak <= 0) return <p className="text-sm text-slate-500 text-center py-8">{empty}</p>;
  const max = niceMax(Math.max(peak, goal || 0) * 1.05);
  const slot = 10, gap = bars.length > 20 ? 2.5 : 3;
  const active = bars.find(bar => bar.key === selected) || null;
  const goalY = goal ? 100 - (goal / max) * 100 : null;
  return (
    <figure className="m-0" aria-label={ariaLabel}>
      <div className="min-h-[2.5rem] mb-1 flex items-end justify-between gap-3" aria-live="polite">
        {active
          ? <><div className="min-w-0"><div className="text-xs text-slate-400 truncate">{active.title}</div><div className="text-lg font-bold text-white tabular-nums leading-tight">{formatSteps(active.value)} <span className="text-xs font-medium text-slate-400">steps</span></div></div>
            {active.detail && <div className="text-[11px] text-slate-400 text-right shrink-0">{active.detail}</div>}</>
          : <div className="text-xs text-slate-500">Tap a bar for details</div>}
      </div>
      <div className="relative" style={{ height }}>
        <svg viewBox={`0 0 ${bars.length * slot} 100`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full overflow-visible" aria-hidden="true">
          {[0.25, 0.5, 0.75].map(line => <line key={line} x1="0" x2={bars.length * slot} y1={100 * line} y2={100 * line} className="stroke-ink-600" strokeWidth="1" vectorEffect="non-scaling-stroke" />)}
          {bars.map((bar, index) => {
            const size = grown ? Math.max(bar.value > 0 ? 1.5 : 0, (bar.value / max) * 100) : 0;
            return <rect key={bar.key} x={index * slot + gap / 2} width={slot - gap} y={100 - size} height={size} rx="1.6"
              fill={bar.met ? TONE.done : TONE.clay} opacity={selected && selected !== bar.key ? 0.4 : bar.current || !bars.some(item => item.current) ? 1 : 0.8}
              style={{ transition: 'y 600ms cubic-bezier(.2,.9,.3,1), height 600ms cubic-bezier(.2,.9,.3,1), opacity 150ms' }} className="motion-reduce:!transition-none" />;
          })}
          {goalY !== null && <line x1="0" x2={bars.length * slot} y1={goalY} y2={goalY} stroke={TONE.warning} strokeWidth="1.25" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" opacity="0.85" />}
        </svg>
        {goalY !== null && <span className="absolute right-0 -translate-y-full text-[10px] font-semibold text-accent-amber bg-ink-900/90 px-1 rounded" style={{ top: `${goalY}%` }}>goal {compactSteps(goal || 0)}</span>}
        <div className="absolute inset-0 flex">
          {bars.map(bar => (
            <button key={bar.key} type="button" aria-pressed={selected === bar.key} aria-label={`${bar.title}: ${formatSteps(bar.value)} steps${bar.met ? ', goal reached' : ''}`}
              onClick={() => setSelected(current => (current === bar.key ? null : bar.key))}
              className="flex-1 min-w-0 h-full rounded-md outline-none focus-visible:ring-2 focus-visible:ring-brand-400 hover:bg-white/[0.03]" />
          ))}
        </div>
      </div>
      <div className="flex mt-1" aria-hidden="true">
        {bars.map((bar, index) => <span key={bar.key} className={cx('flex-1 min-w-0 text-center text-[10px] tabular-nums overflow-visible whitespace-nowrap', bar.current ? 'text-white font-bold' : 'text-slate-500')}>{index % labelEvery === 0 ? bar.label : ''}</span>)}
      </div>
    </figure>
  );
}
