import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { loadWithRetry } from '../lib/retry';
import { EmptyState, PageLoader } from '../components/ui';
import type { HistoryEntry, HistoryStats } from '../lib/model';

type Filter = 'all' | 'video' | 'music' | 'audiobook' | 'podcast';

const filters: { key: Filter; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'video', label: 'Movies & TV' },
  { key: 'music', label: 'Music' },
  { key: 'audiobook', label: 'Audiobooks' },
  { key: 'podcast', label: 'Podcasts' },
];

const emptyText: Record<Filter, string> = {
  all: 'Play something and it will show up here.',
  video: 'Movies and shows you watch will show up here.',
  music: 'Music you play will show up here.',
  audiobook: 'Audiobooks you listen to will show up here.',
  podcast: 'Podcasts you listen to will show up here.',
};

function fmtHours(sec: number) {
  const min = Math.max(0, Math.round((sec || 0) / 60));
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
}

function dayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// The server's `day` is the UTC date. Labelled against the local calendar it
// turned an evening's watching (UTC-x) or an early morning's (UTC+x) into the
// wrong "Today"/"Yesterday", so group by the local date of the last activity.
function localDay(entry: Pick<HistoryEntry, 'day' | 'lastTs'>) {
  const raw = String(entry.lastTs || '');
  const at = new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(at.getTime()) ? entry.day : dayKey(at);
}

/** Rows per local day. The server keeps one row per UTC day, so a title played across UTC midnight
 * arrives as two rows of the same local day: those become one, with the newest position. */
export function groupByDay(entries: HistoryEntry[]) {
  const days = new Map<string, Map<string, HistoryEntry>>();
  for (const e of entries) {
    const day = localDay(e);
    const rows = days.get(day) || new Map<string, HistoryEntry>();
    days.set(day, rows);
    const key = `${e.kind}:${e.itemId}`;
    const newer = rows.get(key);
    rows.set(key, newer ? { ...newer, seconds: newer.seconds + e.seconds } : e);
  }
  return [...days].map(([day, rows]) => ({ day, rows: [...rows.values()] }));
}

function dayLabel(day: string) {
  const today = dayKey();
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (day === today) return 'Today';
  if (day === dayKey(y)) return 'Yesterday';
  const d = new Date(`${day}T00:00:00`);
  const wk = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  const mo = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()];
  return `${wk} ${d.getDate()} ${mo}`;
}

// Where a row leads: the title's own page (an episode opens inside its series).
// Kinds without a deep-linkable page (home videos, podcasts) stay plain rows.
export function entryLink(e: Pick<HistoryEntry, 'kind' | 'itemId'>): string | null {
  if (!e.itemId) return null;
  const id = encodeURIComponent(e.itemId);
  if (e.kind === 'movie') return `/movies?item=${id}`;
  if (e.kind === 'episode') return `/tv?item=${id}`;
  if (e.kind === 'music') return `/music?item=${id}`;
  if (e.kind === 'audiobook') return `/audiobooks?item=${id}`;
  return null;
}

function kindLabel(k: string) {
  return k === 'episode' ? 'TV' : k === 'audiobook' ? 'BOOK' : k.toUpperCase();
}

function KindIcon({ kind, size = 18 }: { kind: string; size?: number }) {
  if (kind === 'music') return <Icon.Music size={size} />;
  if (kind === 'audiobook') return <Icon.Book size={size} />;
  if (kind === 'podcast') return <Icon.Podcast size={size} />;
  if (kind === 'episode') return <Icon.TV size={size} />;
  return <Icon.Movie size={size} />;
}

function Thumb({ e }: { e: HistoryEntry }) {
  const [broken, setBroken] = useState(false);
  const square = e.kind === 'music' || e.kind === 'audiobook' || e.kind === 'podcast';
  const cls = square ? 'w-12 h-12' : 'w-12 h-16';
  return (
    <div className={cx(cls, 'rounded-lg bg-ink-700 overflow-hidden shrink-0 grid place-items-center text-slate-500')}>
      {e.imageUrl && !broken ? <img src={api.url(e.imageUrl)} alt="" loading="lazy" onError={() => setBroken(true)} className="w-full h-full object-cover" /> : <KindIcon kind={e.kind} />}
    </div>
  );
}

const LIST_SIZE = 300; // what the server sends when no limit is asked for
const matches = (e: HistoryEntry, key: Filter) => key === 'all' || e.kind === key || (key === 'video' && (e.kind === 'movie' || e.kind === 'episode'));

export default function History() {
  // One list per filter: the server sends the newest 300 rows, so a month of songs would hide every older book.
  const [lists, setLists] = useState<Partial<Record<Filter, HistoryEntry[]>>>({});
  const [failed, setFailed] = useState<Partial<Record<Filter, boolean>>>({});
  const [stats, setStats] = useState<HistoryStats | null>(null);
  const [statsReady, setStatsReady] = useState(false);
  const [filter, setFilter] = useState<Filter>('all');
  const mounted = useRef(true);
  const loading = useRef(new Set<Filter>());

  const loadList = useCallback((key: Filter) => {
    if (loading.current.has(key)) return;
    loading.current.add(key);
    setFailed(f => ({ ...f, [key]: false }));
    loadWithRetry(() => api.history.list(key === 'all' ? undefined : key), () => mounted.current)
      .then(r => { if (mounted.current) setLists(l => ({ ...l, [key]: r.entries || [] })); })
      .catch(() => { if (mounted.current) setFailed(f => ({ ...f, [key]: true })); })
      .finally(() => { loading.current.delete(key); });
  }, []);
  const loadStats = useCallback(() => {
    loadWithRetry(() => api.history.stats(), () => mounted.current)
      .then(st => { if (mounted.current) setStats(st); })
      .catch(() => {})
      .finally(() => { if (mounted.current) setStatsReady(true); });
  }, []);

  useEffect(() => {
    mounted.current = true;
    loadList('all'); loadStats();
    return () => { mounted.current = false; };
  }, [loadList, loadStats]);

  const pick = (key: Filter) => {
    setFilter(key);
    if (!lists[key] && !complete) loadList(key);
  };

  // Under the limit, the first list holds everything. Otherwise its matching rows show while the rest loads.
  const complete = !!lists.all && lists.all.length < LIST_SIZE;
  const entries = useMemo(() => {
    if (lists[filter]) return lists[filter];
    const known = lists.all?.filter(e => matches(e, filter));
    return known?.length || complete ? known : undefined;
  }, [lists, filter, complete]);
  const groups = useMemo(() => groupByDay(entries || []), [entries]);

  if (!lists.all && !failed.all && !statsReady) return <PageLoader />;

  return (
    <div className="animate-fade-in">
      <div className="mb-6">
        <h1 className="text-[1.75rem] leading-tight font-bold text-white">History</h1>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-6">
        {[
          ['Watched', stats?.watchSec, 'video'],
          ['Music', stats?.musicSec, 'songs'],
          ['Audiobooks', stats?.bookSec, 'books'],
          ['This week', stats?.weekSec, 'total'],
        ].map(([label, sec, caption]) => (
          <div key={label as string} className="bg-ink-850 border border-ink-600 rounded-2xl p-4">
            <p className="font-title text-xl sm:text-2xl font-bold text-white tabular-nums">{sec == null ? '–' : fmtHours(sec as number)}</p>
            <p className="text-xs text-slate-400 mt-1">{caption as string}</p>
            <p className="text-sm font-semibold text-white mt-3">{label as string}</p>
          </div>
        ))}
      </div>

      <div className="flex gap-2 overflow-x-auto py-2 -mt-2 mb-1 -mx-2 px-2 scroll-px-2">
        {filters.map(f => (
          <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={e => { pick(f.key); e.currentTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); }}
            className={cx('px-3 py-1.5 rounded-xl text-sm font-semibold whitespace-nowrap transition-colors',
              filter === f.key ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700')}>
            {f.label}
          </button>
        ))}
      </div>

      {!entries ? (failed[filter]
        ? <EmptyState icon={<Icon.Warning size={26} />} title="Could not load your history" subtitle="Please try again in a moment."
            action={<button type="button" className="btn-primary" onClick={() => { loadList(filter); if (!stats) loadStats(); }}>Try again</button>} />
        : <PageLoader />
      ) : groups.length === 0 ? (
        <div className="min-h-[260px] grid place-items-center text-center text-slate-400 text-sm">{emptyText[filter]}</div>
      ) : groups.map(g => (
        <section key={g.day}>
          <h2 className="text-base font-bold text-white mt-6 mb-2">{dayLabel(g.day)}</h2>
          <div className="bg-ink-850 border border-ink-600 rounded-2xl overflow-hidden">
            {g.rows.map(e => {
              const pct = e.durationSec > 0 ? Math.max(0, Math.min(100, (e.positionSec / e.durationSec) * 100)) : 0;
              const to = entryLink(e);
              const rowClass = 'flex items-center gap-3 p-3 border-b border-ink-600 last:border-b-0';
              const body = (
                <>
                  <Thumb e={e} />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-white truncate">{e.title}</p>
                    <p className="text-sm text-slate-400 truncate">{e.subtitle || ''}</p>
                  </div>
                  <div className="w-20 sm:w-28 shrink-0 text-right">
                    <p className="text-sm text-white tabular-nums">{e.seconds < 60 ? '<1m' : fmtHours(e.seconds)}</p>
                    {e.durationSec > 0 && (
                      <div className="h-1 bg-ink-600 rounded mt-1 overflow-hidden">
                        <div className="h-full bg-brand-500 rounded" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                    <p className="text-[11px] font-semibold text-slate-400 mt-1">{kindLabel(e.kind)}</p>
                  </div>
                  {to && <Icon.ChevronRight size={16} className="shrink-0 text-slate-600 group-hover:text-slate-300 transition-colors" />}
                </>
              );
              const key = `${e.kind}:${e.itemId}`;
              // A real link: keyboard focus, Enter, middle-click and long-press all work.
              return to
                ? <Link key={key} to={to} aria-label={`Open ${[e.title, e.subtitle].filter(Boolean).join(', ')}`}
                    className={cx(rowClass, 'group hover:bg-ink-700 focus-visible:bg-ink-700 focus-visible:-outline-offset-[3px] transition-colors')}>{body}</Link>
                : <div key={key} className={rowClass}>{body}</div>;
            })}
          </div>
        </section>
      ))}
    </div>
  );
}
