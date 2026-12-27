import React, { useRef } from 'react';
import { Icon } from '../lib/icons';
import { PageHeader } from './ui';

// Shared layout for the media library pages (Movies, TV Shows, Music,
// Audiobooks), so all four read the same way: PageHeader (title, count,
// primary action) → MediaToolbar (search + page filters, sticky) → rails
// (Continue …, picks / recently added) → the full library under SectionHead.

/** Sticky search row with page-specific controls; `below` holds chip rows or tabs. */
export function MediaToolbar({ query, onQuery, placeholder, controls, below }: {
  query: string;
  onQuery: (q: string) => void;
  placeholder: string;
  controls?: React.ReactNode;
  below?: React.ReactNode;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="sticky top-0 z-20 -mx-4 lg:-mx-8 px-4 lg:px-8 pt-1 pb-3 mb-6 bg-ink-950 border-b border-ink-600">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative basis-full sm:basis-auto sm:flex-1 min-w-[180px]">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none"><Icon.Search size={16} /></span>
            <input ref={input} className="input !pl-9 !pr-11 w-full" placeholder={placeholder} value={query} onChange={e => onQuery(e.target.value)} aria-label={placeholder}
              enterKeyHint="search" autoComplete="off"
              // Results come while typing; on a phone Search only has to put the keyboard away.
              onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && window.matchMedia?.('(pointer: coarse)').matches) e.currentTarget.blur(); }} />
            {query && (
              <button type="button" className="absolute right-0.5 top-1/2 -translate-y-1/2 icon-btn !w-9 !h-9" onClick={() => { onQuery(''); input.current?.focus(); }} aria-label="Clear search">
                <Icon.Close size={14} />
              </button>
            )}
          </div>
          {controls}
        </div>
        {below}
      </div>
    </div>
  );
}

/** Section title used for every rail and the library grid. */
export function SectionHead({ title, subtitle, count, className }: { title: string; subtitle?: string; count?: React.ReactNode; className?: string }) {
  return (
    <div className={className ?? 'mb-3'}>
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="rail-title">{title}</h2>
        {count != null && <span className="muted text-sm shrink-0">{count}</span>}
      </div>
      {subtitle && <p className="muted text-xs mt-0.5">{subtitle}</p>}
    </div>
  );
}

/** Loading state in the same shape as the loaded page: header, toolbar, rails. */
export function MediaPageSkeleton({ title, icon }: { title: string; icon: React.ReactNode }) {
  const rail = (wide: boolean) => (
    <div className="mb-8">
      <div className="h-4 w-40 rounded bg-white/[0.06] mb-4 animate-pulse" />
      <div className="flex gap-4 overflow-hidden">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className={wide ? 'shrink-0 w-64' : 'shrink-0 w-36'}>
            <div className={`rounded-xl bg-white/[0.05] animate-pulse ${wide ? 'aspect-video' : 'aspect-[2/3]'}`} />
            <div className="h-3 w-3/4 rounded bg-white/[0.05] mt-2 animate-pulse" />
          </div>
        ))}
      </div>
    </div>
  );
  return (
    <div className="animate-fade-in" aria-busy="true">
      <PageHeader title={title} icon={icon} />
      <div className="h-11 rounded-xl bg-white/[0.04] animate-pulse mb-8" />
      {rail(true)}
      {rail(false)}
    </div>
  );
}
