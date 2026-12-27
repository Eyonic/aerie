import React, { useEffect, useState } from 'react';
import { getToken } from '../../lib/api';
import { Icon } from '../../lib/icons';
import { cx } from '../../lib/utils';
import { Spinner } from '../../components/ui';

// Per-season TV requests. The server answers GET /api/requests/tv/:tmdbId/seasons
// with Jellyseerr's per-season state; seasons already in the library or already
// requested cannot be picked again.
export type SeasonState = 'available' | 'partial' | 'processing' | 'requested' | 'none';
export type SeasonOption = { seasonNumber: number; name: string; episodeCount?: number; airDate?: string; state: SeasonState };

const STATE_LABEL: Record<Exclude<SeasonState, 'none'>, string> = {
  available: 'In library', partial: 'Partly in library', processing: 'On its way', requested: 'Requested',
};

export const isRequestable = (season: SeasonOption) => season.state === 'none';

/** The `seasons` value for POST /api/requests: "1,3" in season order, or null when nothing valid is picked. */
export function seasonRequestPayload(picked: ReadonlySet<number>, options: readonly SeasonOption[]): string | null {
  const allowed = options.filter(season => isRequestable(season) && picked.has(season.seasonNumber)).map(season => season.seasonNumber);
  return allowed.length ? [...new Set(allowed)].sort((a, b) => a - b).join(',') : null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function loadSeasons(tmdbId: number, signal: AbortSignal): Promise<SeasonOption[]> {
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`/api/requests/tv/${encodeURIComponent(String(tmdbId))}/seasons`, { headers, signal });
  if (!response.ok) throw new Error(response.statusText || 'request_failed');
  const data = await response.json();
  return Array.isArray(data) ? data : [];
}

export default function SeasonPicker({ tmdbId, busy, onRequest }: {
  tmdbId: number;
  busy: boolean;
  onRequest: (seasons: string) => void;
}) {
  const [seasons, setSeasons] = useState<SeasonOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [picked, setPicked] = useState<Set<number>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    setSeasons(null); setFailed(false);
    loadSeasons(tmdbId, controller.signal)
      .then(list => {
        setSeasons(list);
        setPicked(new Set(list.filter(isRequestable).map(season => season.seasonNumber)));
      })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [tmdbId]);

  if (failed || (seasons && !seasons.length)) return (
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" onClick={() => onRequest('all')} disabled={busy} className="btn-primary !px-6 !py-3 gap-2 disabled:opacity-60">
        {busy ? <Spinner size={16} /> : <Icon.Plus size={18} />} Request all seasons
      </button>
      {failed && <p className="text-xs muted">Season details are unavailable right now.</p>}
    </div>
  );
  if (!seasons) return <div className="flex items-center gap-2 text-xs muted"><Spinner size={13} /> Loading seasons…</div>;

  const requestable = seasons.filter(isRequestable);
  const payload = seasonRequestPayload(picked, seasons);
  const count = payload ? payload.split(',').length : 0;
  const toggle = (n: number) => setPicked(prev => { const next = new Set(prev); if (next.has(n)) next.delete(n); else next.add(n); return next; });
  const allPicked = requestable.length > 0 && requestable.every(season => picked.has(season.seasonNumber));

  return (
    <div className="w-full rounded-xl border border-ink-600 bg-ink-900 p-3">
      <div className="flex items-center justify-between gap-2 mb-2">
        <p className="font-title text-base font-bold text-white">Seasons</p>
        {requestable.length > 1 && (
          <button type="button" className="btn-ghost !py-1 !px-2 text-xs"
            onClick={() => setPicked(allPicked ? new Set() : new Set(requestable.map(season => season.seasonNumber)))}>
            {allPicked ? 'Select none' : 'Select all'}
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-56 overflow-y-auto">
        {seasons.map(season => {
          const enabled = isRequestable(season);
          return (
            <label key={season.seasonNumber}
              className={cx('flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-sm min-h-[40px]',
                enabled ? 'hover:bg-ink-700 cursor-pointer text-slate-200' : 'text-slate-500 cursor-not-allowed')}>
              <input type="checkbox" className="accent-brand-500 w-4 h-4" disabled={!enabled}
                checked={enabled ? picked.has(season.seasonNumber) : true} onChange={() => toggle(season.seasonNumber)} />
              <span className="flex-1 min-w-0 truncate">{season.name}</span>
              <span className="text-[11px] muted shrink-0">
                {season.state !== 'none' ? STATE_LABEL[season.state] : season.episodeCount ? plural(season.episodeCount, 'episode', 'episodes') : ''}
              </span>
            </label>
          );
        })}
      </div>
      {requestable.length === 0 ? (
        <p className="text-xs muted mt-2">Every season is already in the library or requested.</p>
      ) : (
        <button type="button" onClick={() => payload && onRequest(payload)} disabled={busy || !payload}
          className="btn-primary !px-5 !py-2.5 gap-2 mt-3 disabled:opacity-60">
          {busy ? <Spinner size={15} /> : <Icon.Plus size={16} />}
          {count === 0 ? 'Pick a season' : count === requestable.length && count === seasons.length ? 'Request all seasons' : `Request ${plural(count, 'season', 'seasons')}`}
        </button>
      )}
    </div>
  );
}
