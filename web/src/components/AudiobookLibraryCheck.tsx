import React, { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { cx } from '../lib/utils';
import { currentLocale } from '../lib/i18n';
import { Badge, ProgressBar } from './ui';
import type { LibraryCheck as LibraryCheckData, LibraryCheckBook } from '../lib/model';

const fmt = (n: number) => n.toLocaleString(currentLocale());
const bookLine = (g: NonNullable<LibraryCheckBook['guess']>) =>
  `${g.title}${g.series ? ` (${g.series}${g.n != null ? ` #${g.n}` : ''})` : ''}${g.author ? ` · ${g.author}` : ''}`;

/** Admins: how far the background identifier got, and the books it is not sure about yet. */
export default function AudiobookLibraryCheck() {
  const [data, setData] = useState<LibraryCheckData | null>(null);
  const [open, setOpen] = useState<'unsure' | 'named' | null>(null);
  useEffect(() => {
    const load = () => api.requests.booksLibraryCheck().then(setData).catch(() => {});
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, []);
  if (!data || !data.total) return null;
  const checked = data.total - data.pending;
  const unsureCount = data.unsureTotal ?? data.unsure.length;
  const named = data.named || [];
  const toggle = (which: 'unsure' | 'named') => setOpen(v => v === which ? null : which);
  const rows = open === 'named' ? named : open === 'unsure' ? data.unsure : [];
  return (
    <div className="card p-5">
      <div className="flex items-center gap-2 flex-wrap">
        <h2 className="section-title">Audiobook identification</h2>
        <span className="text-xs muted">
          {fmt(data.identified)} of {fmt(data.total)} books identified (≥ 90%)
          {data.byName ? ` · ${fmt(data.byName)} of them by name` : ''}
          {data.pending ? ` · ${fmt(data.pending)} still to check` : ''}
          {data.transcribed ? ` · ${data.transcribed} listened to` : ''}
        </span>
        {data.paused && <Badge color="amber">Audible paused</Badge>}
        <div className="ml-auto flex gap-1">
          {named.length > 0 && (
            <button onClick={() => toggle('named')} className={cx('btn-ghost !py-1 !px-2 text-xs', open === 'named' && 'text-slate-100')}>
              {open === 'named' ? 'Hide' : `By name (${fmt(data.byName ?? named.length)})`}
            </button>
          )}
          {unsureCount > 0 && (
            <button onClick={() => toggle('unsure')} className={cx('btn-ghost !py-1 !px-2 text-xs', open === 'unsure' && 'text-slate-100')}>
              {open === 'unsure' ? 'Hide' : `Unsure (${fmt(unsureCount)})`}
            </button>
          )}
        </div>
      </div>
      <ProgressBar value={data.total ? Math.round(100 * checked / data.total) : 0} className="mt-3" color="bg-accent-green" />
      <p className="text-[11px] muted mt-2">
        Each book on the share is looked up on Audible (title, author, series number, length). Books Audible does not sell are identified by name once
        Audible's series, Open Library, Apple Books or a web search lists them. When that is not convincing, the first 5 minutes are transcribed, and for
        books still unknown DeepSeek reads the names and minutes 5–15 to search the web. Identified books show as In library on the Requests page.
      </p>
      {open && (
        <div className="mt-3 max-h-80 overflow-y-auto divide-y divide-white/[0.05]">
          {rows.map(u => (
            <div key={u.key} className="py-2 flex items-start gap-3 text-xs">
              <span className={cx('shrink-0 w-10 text-right font-semibold tabular-nums',
                open === 'named' ? 'text-accent-green' : u.score >= 70 ? 'text-accent-amber' : 'text-slate-500')}>{open === 'named' ? '✓' : `${u.score}%`}</span>
              <div className="min-w-0 flex-1">
                <p className="text-slate-200 truncate" title={u.key}>{u.name}</p>
                <p className="muted truncate">{u.guess ? <>{open === 'named' ? '' : 'Best guess: '}{bookLine(u.guess)}</> : 'Not found on Audible'}</p>
                {open === 'named' && u.evidence && <p className="muted truncate text-[11px]" title={u.evidence}>{u.evidence}</p>}
              </div>
              {u.method === 'ai' && <span className="chip !py-0 !px-1.5 text-[10px] shrink-0">AI</span>}
              {u.heard && <span className="chip !py-0 !px-1.5 text-[10px] shrink-0">listened</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
