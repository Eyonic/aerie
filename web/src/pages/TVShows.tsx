import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { api } from '../lib/api';
import { useScrollRestore } from '../lib/scroll-restore';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { Spinner, PageLoader, EmptyState, PageHeader, Modal, Badge, Menu } from '../components/ui';
import { MediaPageSkeleton, MediaToolbar, SectionHead } from '../components/MediaLayout';
import { PriorityImages } from '../lib/image-priority';
import { PosterCard, ResumeTile, VideoPlayer } from '../components/media';
import type { MediaItem } from '../lib/model';
import { patchPlaybackProgress, patchResumeRail, type PlaybackCloseProgress } from '../lib/playback-progress';
import { imageSrcSet } from '../lib/images';
import { useGenreChoices } from '../lib/browse-filters';
import { episodeCode, episodeNeighbors, episodeRange, episodeWatched, orderEpisodes, seasonForFocus, upNextEpisode } from '../lib/episodes';
import { onBackLayerEntry } from '../lib/back-close';
import { CastRail, CollectionRail, FavoriteButton, MediaFacts, SimilarRail, useMediaDetail, useSimilar } from '../components/MediaDetailExtras';

// Where a deep link (/tv?item=<episode|season id>) lands inside the series detail.
// `itemId` is the id in the URL, so the reader knows the link is already resolved.
type DetailFocus = { itemId: string; seasonId?: string; seasonNumber?: number; episodeId?: string };

function runtimeLabel(m?: number) {
  if (!m) return '';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

const inSeason = (e: MediaItem, season: MediaItem, seriesId: string) => (!e.seriesId || e.seriesId === seriesId)
  && (e.seasonId ? e.seasonId === season.id : e.seasonNumber != null && e.seasonNumber === (season.episodeNumber ?? season.seasonNumber));

/** The seasons that have something to play. `episodes` is the whole series, null while
 * that list is unknown: then every season stays, as does one named in `keep`. */
export function seasonsWithEpisodes(seasons: MediaItem[], episodes: MediaItem[] | null, seriesId: string, keep?: string | null): MediaItem[] {
  if (!episodes) return seasons;
  return seasons.filter(s => s.type !== 'Season' || s.id === keep || episodes.some(e => inSeason(e, s, seriesId)));
}

// Next episodes this member took off the Continue watching rail, on this device.
const hiddenNextKey = (userId?: number) => `aerie_tv_hidden_next:u${userId ?? 0}`;
const readHiddenNext = (key: string): string[] => {
  try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
};

type SortKey = 'recent' | 'title' | 'rating' | 'year';
const SORT_LABELS: Record<SortKey, string> = {
  recent: 'Recently added',
  title: 'Title (A–Z)',
  rating: 'Top rated',
  year: 'Newest first',
};

// Poster with a "watched" badge overlaid on the shared PosterCard.
function CheckPoster({ item, aspect = 'portrait', watched, onClick }: { item: MediaItem; aspect?: 'portrait' | 'landscape'; watched?: boolean; onClick?: () => void }) {
  return (
    <div className="relative">
      <PosterCard item={item} aspect={aspect} onClick={onClick} />
      {watched && (
        <div className="absolute top-2 left-2 w-6 h-6 rounded-full bg-brand-500 text-ink-950 grid place-items-center ring-2 ring-ink-950 pointer-events-none">
          <Icon.Check size={14} />
        </div>
      )}
    </div>
  );
}

// ---- Episode row ----
function EpisodeRow({ ep, index, onPlay, onPlayFromStart, onSetWatched, focused }: {
  ep: MediaItem; index: number; onPlay: () => void; onPlayFromStart: () => void;
  onSetWatched: (watched: boolean) => Promise<void>; focused?: boolean;
}) {
  const thumb = ep.thumbUrl || ep.backdropUrl || ep.posterUrl;
  const epNo = episodeRange(ep) || String(index + 1);
  const watched = episodeWatched(ep);
  const started = !watched && typeof ep.progressPct === 'number' && ep.progressPct > 0;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const panelId = React.useId();
  // Deep-linked episode: bring it into view once the modal has laid out, and again after
  // the detail extras (facts, cast rail) have shifted the layout — a smooth one-shot got
  // cancelled by those shifts. Never fights the user: any scroll input stops the re-runs.
  useEffect(() => {
    if (!focused) return;
    let userScrolled = false;
    const stop = () => { userScrolled = true; };
    const inputs = ['wheel', 'touchmove', 'keydown'] as const;
    inputs.forEach(type => window.addEventListener(type, stop, { capture: true, passive: true }));
    const timers = [80, 700, 1600].map(ms => setTimeout(() => {
      if (!userScrolled) rowRef.current?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
    }, ms));
    return () => {
      timers.forEach(clearTimeout);
      inputs.forEach(type => window.removeEventListener(type, stop, { capture: true }));
    };
  }, [focused]);
  const setWatched = async () => {
    if (busy) return;
    setBusy(true);
    try { await onSetWatched(!watched); } finally { setBusy(false); }
  };
  return (
    <div ref={rowRef} data-episode-id={ep.id} aria-current={focused ? 'true' : undefined}
      className={cx('rounded-xl transition-colors', focused && 'ring-2 ring-brand-500 bg-ink-700', open && !focused && 'bg-ink-800')}>
    <div className="flex items-center">
    <button
      onClick={onPlay}
      aria-label={`Play ${epNo ? `episode ${epNo}, ` : ''}${ep.name}`}
      className="group min-w-0 flex-1 flex gap-3 sm:gap-4 p-2.5 sm:p-3 rounded-xl text-left hover:bg-ink-700 transition-colors"
    >
      <div className="relative w-32 sm:w-48 shrink-0 aspect-video rounded-lg overflow-hidden bg-ink-700">
        {thumb ? (
          <img src={thumb} srcSet={imageSrcSet(thumb, [320, 640])} sizes="(max-width: 640px) 128px, 192px"
            alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
        ) : (
          <div className="w-full h-full grid place-items-center text-slate-600"><Icon.TV size={22} /></div>
        )}
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
        <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity">
          <div className="play-btn w-10 h-10">
            <Icon.Play size={18} />
          </div>
        </div>
        {typeof ep.progressPct === 'number' && ep.progressPct > 0 && ep.progressPct < 99 && (
          <div className="absolute bottom-0 inset-x-0 h-[5px] bg-ink-950/85"><div className="h-full bg-brand-500" style={{ width: `${ep.progressPct}%` }} /></div>
        )}
      </div>
      <div className="min-w-0 flex-1 py-0.5">
        <div className="flex items-baseline sm:items-center gap-2">
          <span className="text-xs font-semibold text-slate-500 tabular-nums">{epNo}</span>
          <p className="min-w-0 text-sm font-semibold text-white line-clamp-2 sm:line-clamp-1 break-words group-hover:underline underline-offset-4">{ep.name}</p>
          {watched && <Icon.Check size={14} className="text-accent-green shrink-0" />}
        </div>
        <div className="flex items-center gap-2 mt-1 text-xs muted">
          {ep.runtimeMinutes ? <span>{runtimeLabel(ep.runtimeMinutes)}</span> : null}
          {ep.communityRating ? <span className="inline-flex items-center gap-1 font-semibold text-slate-200"><Icon.Star size={11} filled /> {ep.communityRating.toFixed(1)}</span> : null}
        </div>
        {ep.overview && !open && <p className="text-xs text-slate-400 mt-1.5 line-clamp-2 hidden sm:block">{ep.overview}</p>}
      </div>
    </button>
      <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-controls={panelId}
        aria-label={`${open ? 'Hide' : 'Show'} details and actions for ${ep.name}`}
        className="icon-btn !w-11 !h-11 shrink-0 mr-1">
        <Icon.ChevronDown size={18} className={cx('transition-transform', open && 'rotate-180')} />
      </button>
    </div>
      {open && (
        <div id={panelId} className="px-3 pb-3 sm:pl-[13.5rem] animate-fade-in">
          {/* The row clamps the title; the panel is where it is always readable in full. */}
          <p className="text-sm font-semibold text-white break-words mb-1.5">{epNo ? `${epNo}. ` : ''}{ep.name}</p>
          {ep.overview
            ? <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">{ep.overview}</p>
            : <p className="text-xs muted">No description available.</p>}
          <div className="flex flex-wrap gap-2 mt-3">
            <button type="button" className="btn-secondary !py-2 !px-3 text-xs gap-1.5 disabled:opacity-60" onClick={setWatched} disabled={busy}
              aria-label={`${watched ? 'Mark unwatched' : 'Mark watched'}: ${ep.name}`}>
              {busy ? <Spinner size={14} /> : <Icon.Check size={14} />} {watched ? 'Mark unwatched' : 'Mark watched'}
            </button>
            {(started || watched) && (
              <button type="button" className="btn-secondary !py-2 !px-3 text-xs gap-1.5" onClick={onPlayFromStart}>
                <Icon.Refresh size={14} /> Play from beginning
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Series detail modal ----
function SeriesDetail({ series, focus, onClose, onPlay, watched: markedWatched, onToggleWatched, isWatched, onOpenSeries, lastProgress, onEpisodeWatched, onFavoriteChange }: { series: MediaItem; focus?: DetailFocus | null;
  onFavoriteChange?: (favorite: boolean) => void;
  /** An episode's (or, without an id, a whole season's) watched state changed — the page's rails are stale. */
  onEpisodeWatched?: (episodeId: string | undefined, watched: boolean) => void; onClose: () => void; onPlay: (ep: MediaItem, queue?: MediaItem[]) => void; watched: boolean; onToggleWatched: (next: boolean) => Promise<void> | void; isWatched: (i: MediaItem) => boolean; onOpenSeries: (s: MediaItem) => void; lastProgress?: PlaybackCloseProgress | null }) {
  // Cast, studio, rating, trailer, collection and My-list state for this show.
  const detail = useMediaDetail(series.id);
  const [seasons, setSeasons] = useState<MediaItem[] | null>(null);
  const [seasonsFailed, setSeasonsFailed] = useState(false);
  // Whole-series episode list: feeds the per-season unwatched counts and hides empty seasons.
  const [allEpisodes, setAllEpisodes] = useState<MediaItem[] | null>(null);
  const [busySeason, setBusySeason] = useState(false);
  const appliedFocus = useRef<DetailFocus | null>(null);
  const pendingProgress = useRef(lastProgress);
  pendingProgress.current = lastProgress;
  const [activeSeason, setActiveSeason] = useState<string | null>(null);
  const [episodes, setEpisodes] = useState<MediaItem[] | null>(null);
  const [epLoading, setEpLoading] = useState(false);
  const [epFailed, setEpFailed] = useState(false);
  const { items: similar, failed: similarFailed, slow: similarSlow, retry: retrySimilar } = useSimilar(series.id);
  const [busyWatched, setBusyWatched] = useState(false);
  // The episodes decide: a show once marked watched may have new or unmarked episodes since.
  const watched = allEpisodes?.length ? allEpisodes.every(episodeWatched) : markedWatched;
  // Bumped after mark-watched to re-pull season/episode played state from the server.
  const [refresh, setRefresh] = useState(0);

  // Another show opened in this same dialog: the previous one's lists say nothing about it.
  useEffect(() => { setSeasons(null); setAllEpisodes(null); setEpisodes(null); }, [series.id]);

  useEffect(() => {
    let alive = true;
    setSeasonsFailed(false);
    const whole = api.media.episodes(series.id)
      .then(list => patchPlaybackProgress(list, refresh === 0 ? pendingProgress.current : null))
      .catch(() => null); // counts and "up next" are optional
    whole.then(list => { if (alive && list) setAllEpisodes(list); });
    api.media.children(series.id)
      .then(async ch => {
        if (!alive) return;
        const s = ch.filter(c => c.type === 'Season');
        const list = s.length ? s : ch; // some libraries expose episodes directly
        // First look at this show: open the season the viewer is in, unless finding it takes too long.
        const current = focus || list.some(x => x.id === activeSeason) ? null : upNextEpisode(await Promise.race([whole, new Promise<null>(done => setTimeout(() => done(null), 3000))]) || []);
        if (!alive) return;
        const start = current && seasonForFocus(list, current);
        setSeasons(list);
        // A deep link picks its season once per link (no detour through season 1).
        const linked = focus && appliedFocus.current !== focus ? seasonForFocus(list, focus) : undefined;
        if (focus) appliedFocus.current = focus;
        // Keep the active season across refreshes if it still exists.
        setActiveSeason(prev => linked?.id ?? ((prev && list.some(x => x.id === prev)) ? prev : (start?.id ?? list[0]?.id ?? null)));
      })
      .catch(() => { if (alive) { setSeasonsFailed(true); toast('Could not load seasons', 'error'); } });
    return () => { alive = false; };
  }, [series.id, refresh]);

  // The link changed while this series stayed open (e.g. the player closed on a
  // later episode): follow it once; afterwards the user's own season choice wins.
  useEffect(() => {
    if (!focus || !seasons || appliedFocus.current === focus) return;
    appliedFocus.current = focus;
    const linked = seasonForFocus(seasons, focus);
    if (linked) setActiveSeason(linked.id);
  }, [focus, seasons]);

  useEffect(() => {
    if (!activeSeason || !seasons) return;
    const chosen = seasons.find(s => s.id === activeSeason);
    // If the "seasons" list is actually episodes (flat library), just show them.
    if (chosen && chosen.type === 'Episode') { setEpisodes(seasons.filter(s => s.type === 'Episode')); return; }
    let alive = true;
    setEpLoading(true); setEpFailed(false);
    api.media.children(activeSeason)
      // The player's close position can beat its own progress report to the server.
      .then(ch => { if (alive) setEpisodes(patchPlaybackProgress(ch.filter(c => c.type === 'Episode'), refresh === 0 ? pendingProgress.current : null)); })
      .catch(() => { if (alive) { setEpisodes([]); setEpFailed(true); toast('Could not load episodes', 'error'); } })
      .finally(() => { if (alive) setEpLoading(false); });
    return () => { alive = false; };
  }, [activeSeason, seasons, refresh]);

  // The player's final position on close: the cached episode rows predate playback.
  useEffect(() => {
    if (!lastProgress) return;
    setEpisodes(prev => prev ? patchPlaybackProgress(prev, lastProgress) : prev);
    setAllEpisodes(prev => prev ? patchPlaybackProgress(prev, lastProgress) : prev);
  }, [lastProgress]);

  // Per-episode watched toggle: patch the rows in place (a refetch would collapse
  // the open row and jump the list); a failure leaves them untouched.
  const setEpisodeWatched = async (ep: MediaItem, next: boolean) => {
    try {
      await api.media.setPlayed(ep.id, next, ep.runtimeTicks, ep.seriesId || series.id);
      const patch = (list: MediaItem[]) => list.map(e => e.id === ep.id
        ? { ...e, played: next, progressPct: next ? 100 : 0, playedPct: next ? 100 : 0, positionTicks: next ? (e.runtimeTicks || 0) : 0 } : e);
      setEpisodes(prev => prev ? patch(prev) : prev);
      setAllEpisodes(prev => prev ? patch(prev) : prev);
      onEpisodeWatched?.(ep.id, next);
    } catch (e: any) {
      toast('Could not update', 'error', e?.message);
    }
  };

  const seasonItem = seasons?.find(s => s.id === activeSeason && s.type === 'Season') || null;
  const unwatchedIn = (season: MediaItem) => (allEpisodes || []).filter(e => inSeason(e, season, series.id) && !episodeWatched(e)).length;
  // The open season's own answer counts too: it stays while it has episodes, or could not be loaded.
  const shownSeasons = seasons && seasonsWithEpisodes(seasons, allEpisodes, series.id, episodes?.length || epFailed || epLoading ? activeSeason : null);
  useEffect(() => {
    if (shownSeasons?.length && !shownSeasons.some(s => s.id === activeSeason)) setActiveSeason(shownSeasons[0].id);
  }, [shownSeasons, activeSeason]);
  const seasonUnwatched = (episodes || []).filter(e => !episodeWatched(e)).length;
  // Server expands a Season id into its episodes.
  const toggleSeasonWatched = async () => {
    if (!seasonItem || busySeason) return;
    const next = seasonUnwatched > 0;
    setBusySeason(true);
    try {
      await api.media.setPlayed(seasonItem.id, next, undefined, series.id);
      toast(next ? 'Season marked as watched' : 'Season marked as unwatched', 'success', `${series.name} · ${seasonItem.name}`);
      onEpisodeWatched?.(undefined, next);
      setRefresh(r => r + 1);
    } catch (e: any) {
      toast('Could not update', 'error', e?.message);
    } finally {
      setBusySeason(false);
    }
  };

  // Mark-watched: persist via the parent (api.media.setPlayed on the series, which
  // cascades to every episode in Jellyfin), then re-pull so episode rows + the Play
  // button reflect the new played state.
  const handleToggleWatched = async () => {
    if (busyWatched) return;
    setBusyWatched(true);
    try {
      await onToggleWatched(!watched);
      setRefresh(r => r + 1);
    } finally {
      setBusyWatched(false);
    }
  };

  const backdrop = series.backdropUrl || series.posterUrl || series.thumbUrl;
  const seasonCount = shownSeasons ? shownSeasons.filter(s => s.type === 'Season').length : 0;

  // What Play starts: the linked episode, else where the viewer is in the whole show.
  const nextEp = useMemo(() => {
    const linked = focus?.episodeId ? episodes?.find(e => e.id === focus.episodeId) : null;
    if (linked && !episodeWatched(linked)) return linked;
    const all = allEpisodes?.length ? allEpisodes : episodes || [];
    return upNextEpisode(all) || orderEpisodes(all).find(e => e.seasonNumber !== 0) || all[0] || null;
  }, [episodes, allEpisodes, focus?.episodeId]);

  const seasonRail = useRef<HTMLDivElement>(null);
  const hasRail = !!shownSeasons?.length;
  useEffect(() => {
    const rail = seasonRail.current;
    const chip = rail?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (rail && chip) rail.scrollLeft += chip.getBoundingClientRect().left - rail.getBoundingClientRect().left - (rail.clientWidth - chip.offsetWidth) / 2;
  }, [activeSeason, hasRail]);

  const playLabel = nextEp && episodeWatched(nextEp)
    ? 'Play again'
    : (nextEp && typeof nextEp.progressPct === 'number' && nextEp.progressPct > 0 && nextEp.progressPct < 99 ? 'Resume' : 'Play');

  return (
    // backCloses off: the page keeps this modal in the URL (?item=), so Back already closes it.
    <Modal open onClose={onClose} size="xl" motion="fade" bleed ariaLabel={series.name || 'Series details'} backCloses={false}>
      <div className="-m-5 w-[calc(100vw-2rem)] sm:w-auto overflow-x-hidden">
        {/* Cinematic header */}
        <div className="relative h-56 sm:h-72 overflow-hidden">
          {backdrop ? (
            <img src={backdrop} srcSet={imageSrcSet(backdrop, [640, 960, 1280])} sizes="(max-width: 640px) 100vw, 896px" alt="" decoding="async" className="w-full h-full object-cover" />
          ) : (
            <div className="w-full h-full grid place-items-center bg-ink-700 text-slate-600"><Icon.TV size={48} /></div>
          )}
          <button
            className="absolute top-3 right-3 icon-btn !w-11 !h-11 bg-ink-950 text-white"
            onClick={onClose}
            aria-label="Close"
          ><Icon.Close size={18} /></button>
          <div className="art-fade absolute inset-x-0 bottom-0 p-5 sm:p-6 !pt-16">
            <h2 className="text-3xl sm:text-[2.625rem] leading-[1.08] font-bold text-white">{series.name}</h2>
            <div className="flex flex-wrap items-center gap-2 mt-2 text-sm text-slate-300">
              {series.year && <span>{series.year}</span>}
              {series.communityRating ? <span className="inline-flex items-center gap-1.5 font-bold text-white"><Icon.Star size={13} filled /> {series.communityRating.toFixed(1)}</span> : null}
              {seasonCount > 0 && <Badge color="slate">{seasonCount} season{seasonCount !== 1 ? 's' : ''}</Badge>}
              {series.genres?.slice(0, 3).map(g => <span key={g} className="chip !py-0.5 !px-2 text-[11px]">{g}</span>)}
            </div>
          </div>
        </div>

        <div className="p-5 sm:p-6">
          {/* Prominent play + request */}
          <div className="flex flex-wrap gap-2.5 mb-5">
            <button
              className="btn-primary !px-6 !py-3 text-base gap-2 disabled:opacity-50"
              disabled={!nextEp}
              onClick={() => nextEp && onPlay(nextEp, allEpisodes || episodes || undefined)}
            >
              <Icon.Play size={20} />
              {nextEp && episodeCode(nextEp) ? `${playLabel} ${episodeCode(nextEp)}` : playLabel}
            </button>
            <button
              className={cx('!px-5 !py-3 gap-2 disabled:opacity-60', watched ? 'btn-secondary !text-brand-400 !border-brand-500' : 'btn-secondary')}
              onClick={handleToggleWatched}
              disabled={busyWatched}
            >
              {busyWatched ? <Spinner size={18} /> : <Icon.Check size={18} />} {watched ? 'Watched' : 'Mark watched'}
            </button>
            <FavoriteButton itemId={series.id} favorite={detail?.favorite} className="!px-5 !py-3" onChange={onFavoriteChange} />
            <Link to="/requests" className="btn-secondary !px-5 !py-3 gap-2">
              <Icon.Plus size={18} /> Request seasons
            </Link>
          </div>
          <MediaFacts detail={detail} />

          {series.overview && <p className="text-sm text-slate-300 leading-relaxed mt-3 mb-5 max-w-3xl">{series.overview}</p>}

          {/* Season selector. Loading states reserve realistic space so the
              modal opens near its settled size instead of jumping when the
              seasons/episodes arrive. */}
          {seasonsFailed && !seasons ? (
            <EmptyState icon={<Icon.Warning size={28} />} title="Could not load the episodes" subtitle="Please try again in a moment."
              action={<button type="button" className="btn-primary" onClick={() => setRefresh(r => r + 1)}>Try again</button>} />
          ) : shownSeasons === null ? (
            <div className="min-h-[38vh] grid place-items-center"><Spinner size={28} /></div>
          ) : shownSeasons.length === 0 ? (
            <EmptyState
              icon={<Icon.TV size={28} />}
              title="No episodes found"
              subtitle="This series has no playable episodes yet. You can request them to be added."
              action={<Link to="/requests" className="btn-primary gap-2"><Icon.Plus size={18} /> Request episodes</Link>}
            />
          ) : (
            <>
              {seasonCount > 0 && (
                <div ref={seasonRail} className="flex gap-2 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 mb-4 snap-x">
                  {shownSeasons.map(s => (
                    <button
                      key={s.id}
                      onClick={() => setActiveSeason(s.id)}
                      className={cx(
                        'chip shrink-0 whitespace-nowrap transition-colors',
                        activeSeason === s.id && 'chip-on'
                      )}
                      aria-pressed={activeSeason === s.id}
                    >
                      {s.name}
                      {unwatchedIn(s) > 0 && (
                        <span className={cx('ml-1.5 rounded px-1.5 text-[11px] font-bold tabular-nums', activeSeason === s.id ? 'bg-ink-950 text-white' : 'bg-ink-600 text-slate-300')}
                          aria-label={`${unwatchedIn(s)} unwatched`}>{unwatchedIn(s)}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {/* Season actions */}
              {seasonItem && episodes && episodes.length > 0 && !epLoading && (
                <div className="flex flex-wrap items-center gap-2 mb-3">
                  <p className="text-xs muted mr-auto">
                    {episodes.length} episode{episodes.length !== 1 ? 's' : ''}
                    {seasonUnwatched > 0 ? ` · ${seasonUnwatched} unwatched` : ' · all watched'}
                  </p>
                  <button type="button" className="btn-secondary !py-2 !px-3 text-xs gap-1.5"
                    onClick={() => onPlay(episodes.find(e => !episodeWatched(e)) || episodes[0], episodes)}>
                    <Icon.Play size={14} /> Play season
                  </button>
                  <button type="button" className="btn-secondary !py-2 !px-3 text-xs gap-1.5 disabled:opacity-60" onClick={toggleSeasonWatched}
                    disabled={busySeason}>
                    {busySeason ? <Spinner size={14} /> : <Icon.Check size={14} />} {seasonUnwatched > 0 ? 'Mark season watched' : 'Mark season unwatched'}
                  </button>
                </div>
              )}

              {/* Episodes */}
              {epLoading || (episodes === null && !epFailed) ? (
                <div className="min-h-[30vh] grid place-items-center"><Spinner size={28} /></div>
              ) : epFailed || !episodes ? (
                <EmptyState icon={<Icon.Warning size={26} />} title="Could not load this season" subtitle="Please try again in a moment."
                  action={<button type="button" className="btn-primary" onClick={() => setRefresh(r => r + 1)}>Try again</button>} />
              ) : episodes.length === 0 ? (
                <EmptyState icon={<Icon.TV size={26} />} title="No episodes" subtitle="Nothing to play in this season." />
              ) : (
                <div className="space-y-1">
                  {episodes.map((ep, i) => (
                    <EpisodeRow key={ep.id} ep={ep} index={i} onPlay={() => onPlay(ep, episodes)}
                      focused={focus?.episodeId === ep.id}
                      onPlayFromStart={() => onPlay({ ...ep, positionTicks: 0, progressPct: 0, _fromStart: true } as MediaItem, episodes)}
                      onSetWatched={next => setEpisodeWatched(ep, next)} />
                  ))}
                </div>
              )}
            </>
          )}

          <CastRail people={detail?.people || []} />
          <CollectionRail collection={detail?.collection} currentId={series.id} onOpen={onOpenSeries} isWatched={isWatched} />

          <SimilarRail items={similar} failed={similarFailed} slow={similarSlow} onRetry={retrySimilar} className="mt-8"
            renderItem={s => <CheckPoster item={s} aspect="portrait" watched={isWatched(s)} onClick={() => onOpenSeries(s)} />} />
        </div>
      </div>
    </Modal>
  );
}

export default function TVShows() {
  const [series, setSeries] = useState<MediaItem[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [total, setTotal] = useState(0);
  const [genres, setGenres] = useState<string[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const listToken = useRef(0); // a page asked for under an older filter is not added to the new list
  const [resume, setResume] = useState<MediaItem[]>([]);
  // The next episode of shows without a half-watched one; they share the Continue watching rail.
  const [nextUp, setNextUp] = useState<MediaItem[]>([]);
  const hiddenKey = hiddenNextKey(useAuth(s => s.user?.id));
  const [hiddenNext, setHiddenNext] = useState(() => readHiddenNext(hiddenKey));
  const hideNext = (id: string) => {
    const next = [id, ...hiddenNext.filter(x => x !== id)].slice(0, 100);
    setHiddenNext(next);
    try { localStorage.setItem(hiddenKey, JSON.stringify(next)); } catch { /* hidden until the page is reloaded */ }
  };
  const continueToken = useRef(0); // only the newest answer counts
  const reloadContinue = (closed?: MediaItem, progress?: PlaybackCloseProgress) => {
    const token = ++continueToken.current;
    // The player's last position may still be on its way to the server.
    api.media.resumeVideo().then(list => { if (token === continueToken.current) setResume(patchResumeRail(list.filter(r => r.type === 'Episode'), closed, progress)); }).catch(() => {});
    api.media.recommendations().then(r => { if (token === continueToken.current) setNextUp(r.nextUp || []); }).catch(() => {});
  };
  const [recs, setRecs] = useState<MediaItem[]>([]);
  // "Recently added" rail: newest series by date added.
  const [recentSeries, setRecentSeries] = useState<MediaItem[]>([]);
  useEffect(() => {
    let alive = true;
    api.media.recent('series').then(r => { if (alive) setRecentSeries(r); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const [configured, setConfigured] = useState(true);
  const [selected, setSelected] = useState<MediaItem | null>(null);
  const [watchedIds, setWatchedIds] = useState<Set<string>>(new Set());
  const [unwatchedIds, setUnwatchedIds] = useState<Set<string>>(new Set());
  const [playing, setPlaying] = useState<MediaItem | null>(null);
  const [lastProgress, setLastProgress] = useState<PlaybackCloseProgress | null>(null);
  const [episodeQueue, setEpisodeQueue] = useState<MediaItem[]>([]);
  const [episodeQueueLoading, setEpisodeQueueLoading] = useState(false);
  const [episodeQueueComplete, setEpisodeQueueComplete] = useState(false);
  const episodeQueueToken = useRef(0);
  const [query, setQuery] = useState('');
  const [genre, setGenre] = useState('all');
  const [sort, setSort] = useState<SortKey>('recent');
  const { choices: genreChips, noteResult } = useGenreChoices(genres, genre);
  const [visibleCount, setVisibleCount] = useState(50);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  // "My list only" lives in the URL (/tv?mylist=1, same key as /movies) so the
  // Dashboard can link to it; opening/closing a detail carries it along.
  const mine = searchParams.get('mylist') === '1';
  const setMine = (next: boolean) => setSearchParams(previous => {
    const params = new URLSearchParams(previous);
    if (next) params.set('mylist', '1'); else params.delete('mylist');
    return params;
  }, { replace: true });
  const [myList, setMyList] = useState<MediaItem[]>([]);
  const listPath = `${location.pathname}${mine ? '?mylist=1' : ''}`;

  // ---- The open detail lives in the URL: /tv?item=<series|season|episode id> ----
  // Opening pushes an entry (Back closes it, refresh and shared links restore it);
  // an Episode/Season id opens its SERIES with that season/episode in focus.
  const itemParam = searchParams.get('item');
  const [focus, setFocus] = useState<DetailFocus | null>(null);
  const known = useRef(new Map<string, MediaItem>());
  const shown = useRef<{ seriesId?: string; itemId?: string }>({});
  shown.current = { seriesId: selected?.id, itemId: focus?.itemId };
  const openDetail = (it: MediaItem, mode: 'push' | 'swap' | 'replace' = 'push') => {
    known.current.set(it.id, it);
    const to = `${location.pathname}?${mine ? 'mylist=1&' : ''}item=${encodeURIComponent(it.id)}`;
    // swap: another title inside the open detail keeps "close = one step back".
    if (mode === 'swap') navigate(to, { replace: true, state: location.state });
    else navigate(to, { replace: mode === 'replace', state: { aerieDetail: true } });
  };
  const closeDetail = () => {
    // We pushed the entry → pop it; a pasted/refreshed link has nothing of ours behind it.
    if ((location.state as { aerieDetail?: boolean } | null)?.aerieDetail) navigate(-1);
    else navigate(listPath, { replace: true });
  };
  useEffect(() => {
    if (!itemParam) { setSelected(null); setFocus(null); return; }
    if (shown.current.itemId === itemParam) return;
    if (shown.current.seriesId === itemParam) { setFocus(null); return; }
    let alive = true;
    (async () => {
      const it = known.current.get(itemParam) || await api.media.item(itemParam);
      if (!alive) return;
      if (it.type === 'Movie') { navigate(`/movies?item=${encodeURIComponent(it.id)}`, { replace: true }); return; }
      if ((it.type === 'Episode' || it.type === 'Season') && it.seriesId && it.seriesId !== it.id) {
        const parent = known.current.get(it.seriesId) || await api.media.item(it.seriesId);
        if (!alive) return;
        known.current.set(parent.id, parent);
        setFocus(it.type === 'Episode'
          ? { itemId: it.id, episodeId: it.id, seasonId: it.seasonId, seasonNumber: it.seasonNumber }
          // Jellyfin keeps a Season's own index in IndexNumber (mapped to episodeNumber).
          : { itemId: it.id, seasonId: it.id, seasonNumber: it.episodeNumber ?? it.seasonNumber });
        setSelected(parent);
      } else {
        setFocus(null);
        setSelected(it);
      }
    })().catch(() => {
      if (!alive) return;
      toast('Could not open that title', 'error');
      navigate(listPath, { replace: true });
    });
    return () => { alive = false; };
  }, [itemParam]);

  useEffect(() => {
    let alive = true;
    setLoadError(false);
    (async () => {
      try {
        const st = await api.media.status();
        if (!alive) return;
        if (!st.configured) { setConfigured(false); setSeries([]); return; }
        const [list, res, rec] = await Promise.all([
          api.media.seriesPage(0, 50, { sort: 'recent', favorites: mine }),
          api.media.resumeVideo().catch(() => [] as MediaItem[]),
          api.media.recommendations().catch(() => ({ nextUp: [], suggestions: [], recentlyAdded: [] })),
        ]);
        if (!alive) return;
        setSeries(list.items);
        setTotal(list.total);
        noteResult({ favorites: mine }, list);
        api.media.genres('series').then(g => { if (alive) setGenres(g.genres || []); }).catch(() => {});
        api.media.favorites(40).then(list => { if (alive) setMyList(list.filter(m => m.type === 'Series')); }).catch(() => {});
        setResume(res.filter(r => r.type === 'Episode'));
        setNextUp(rec?.nextUp || []);
        setRecs((rec?.suggestions || []).filter(s => s.type === 'Series').slice(0, 18));
      } catch {
        if (alive) { setLoadError(true); toast('Could not reach media library', 'error'); }
      }
    })();
    return () => { alive = false; };
  }, [loadAttempt]);

  const isWatched = (item: MediaItem) => {
    if (unwatchedIds.has(item.id)) return false;
    if (watchedIds.has(item.id)) return true;
    return item.playedPct === 100;
  };

  const toggleWatched = async (item: MediaItem, next: boolean) => {
    setWatchedIds(prev => { const s = new Set(prev); next ? s.add(item.id) : s.delete(item.id); return s; });
    setUnwatchedIds(prev => { const s = new Set(prev); next ? s.delete(item.id) : s.add(item.id); return s; });
    try {
      await api.media.setPlayed(item.id, next, item.runtimeTicks);
      toast(next ? 'Marked as watched' : 'Marked as unwatched', 'success', item.name);
      reloadContinue();
    } catch (e: any) {
      setWatchedIds(prev => { const s = new Set(prev); next ? s.delete(item.id) : s.add(item.id); return s; });
      setUnwatchedIds(prev => { const s = new Set(prev); next ? s.add(item.id) : s.delete(item.id); return s; });
      toast('Could not update', 'error', e?.message);
    }
  };

  // Continue-watching ⋯ menu. played=true finishes the episode, played=false clears
  // its saved position; either way it no longer belongs in the rail.
  const dropFromResume = async (ep: MediaItem, played: boolean) => {
    // Without this a show with earlier watched episodes would come straight back as "next".
    if (!played) hideNext(ep.id);
    if (!played && !resume.includes(ep)) return; // a next episode has no position to clear
    const before = resume, beforeNext = nextUp;
    setResume(prev => prev.filter(x => x.id !== ep.id));
    setNextUp(prev => prev.filter(x => x.id !== ep.id));
    try {
      await api.media.setPlayed(ep.id, played, ep.runtimeTicks, ep.seriesId);
      reloadContinue();
      toast(played ? 'Marked as watched' : 'Removed from Continue watching', 'success', ep.seriesName ? `${ep.seriesName} · ${ep.name}` : ep.name);
    } catch (e: any) {
      setResume(before); setNextUp(beforeNext);
      toast('Could not update', 'error', e?.message);
    }
  };

  const showCount = total;

  const filtering = query.trim() !== '' || genre !== 'all' || sort !== 'recent' || mine;
  const onFavoriteChange = (item: MediaItem, favorite: boolean) => {
    setMyList(prev => favorite ? [item, ...prev.filter(s => s.id !== item.id)] : prev.filter(s => s.id !== item.id));
    // While the grid IS "My list", a removal must leave it too.
    if (mine && !favorite && series?.some(s => s.id === item.id)) {
      setSeries(prev => (prev || []).filter(s => s.id !== item.id)); setTotal(n => Math.max(0, n - 1));
      noteResult({ q: query.trim(), genre, favorites: mine }, { items: series.filter(s => s.id !== item.id), total: total - 1 });
    }
  };

  const filtered = series || [];
  const continuing = [...resume, ...nextUp.filter(ep => !hiddenNext.includes(ep.id) && !resume.some(r => r.id === ep.id || (r.seriesId && r.seriesId === ep.seriesId)))];

  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) { firstFilter.current = false; return; }
    let alive = true;
    listToken.current++;
    setMoreFailed(false);
    const timer = setTimeout(() => {
      listToken.current++;
      setLoadingMore(true);
      api.media.seriesPage(0, 50, { q: query.trim(), genre, sort, favorites: mine }).then(page => {
        if (!alive) return;
        setSeries(page.items); setTotal(page.total); setVisibleCount(page.items.length);
        noteResult({ q: query.trim(), genre, favorites: mine }, page);
      }).catch(() => { if (alive) toast('Could not update shows', 'error'); })
        .finally(() => { if (alive) setLoadingMore(false); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [query, genre, sort, mine]);

  const loadMore = async () => {
    const current = series || [];
    if (loadingMore || current.length >= total) return;
    const token = listToken.current;
    setLoadingMore(true); setMoreFailed(false);
    try {
      const page = await api.media.seriesPage(current.length, 50, { q: query.trim(), genre, sort, favorites: mine });
      if (token !== listToken.current) return;
      setSeries(prev => [...(prev || []), ...page.items.filter(x => !(prev || []).some(p => p.id === x.id))]);
      setTotal(page.total); setVisibleCount(n => n + page.items.length);
    } catch {
      if (token === listToken.current) setMoreFailed(true);
    } finally { if (token === listToken.current) setLoadingMore(false); }
  };
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || moreFailed || (series || []).length >= total || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [series?.length, total, loadingMore, moreFailed, query, genre, sort, mine]);

  // A player opened from a rail closes INTO its series (Netflix-style), not back onto the bare rail.
  const openedFromRail = useRef(false);
  const startEpisode = (episode: MediaItem, knownEpisodes: MediaItem[] = [], fromRail = false) => {
    openedFromRail.current = fromRail;
    const token = ++episodeQueueToken.current;
    const seed = orderEpisodes([...knownEpisodes, episode]);
    setPlaying(episode);
    setEpisodeQueue(seed);
    setEpisodeQueueLoading(!!episode.seriesId);
    setEpisodeQueueComplete(!episode.seriesId);
    if (!episode.seriesId) return;

    // One server request returns the series in canonical season/episode order,
    // including the next season. The current-season seed keeps navigation useful
    // immediately while that request is in flight.
    api.media.episodes(episode.seriesId).then(items => {
      if (episodeQueueToken.current !== token) return;
      const ordered = orderEpisodes(items);
      if (ordered.some(item => item.id === episode.id)) {
        setEpisodeQueue(ordered);
        setEpisodeQueueComplete(true);
      }
    }).catch(() => {
      // Keep the known current-season queue; never invent a cross-season jump.
      if (episodeQueueToken.current === token) setEpisodeQueueComplete(false);
    }).finally(() => {
      if (episodeQueueToken.current === token) setEpisodeQueueLoading(false);
    });
  };

  const closePlayer = (progress?: PlaybackCloseProgress) => {
    const closed = playing;
    episodeQueueToken.current++;
    setPlaying(null);
    setEpisodeQueueLoading(false);
    if (progress) {
      // Cached episode objects predate playback; patch them so playing the same
      // episode again resumes (and reads "Resume") instead of restarting at 0.
      setLastProgress(progress);
      setEpisodeQueue(prev => patchPlaybackProgress(prev, progress));
      setResume(prev => patchResumeRail(prev, closed?.type === 'Episode' ? closed : null, progress));
    }
    if (closed?.type === 'Episode') setTimeout(() => reloadContinue(closed, progress), 1500); // after the player's final progress report lands
    closeLanded.current = false;
    if (closed?.type !== 'Episode' || !closed.seriesId) return;
    // Autoplay may have moved on: the open detail follows to the episode that was last on screen.
    if (selected && selected.id === closed.seriesId) {
      closeLanded.current = true;
      if (focus?.episodeId !== closed.id) setFocus({ itemId: focus?.itemId ?? selected.id, episodeId: closed.id, seasonId: closed.seasonId, seasonNumber: closed.seasonNumber });
      return;
    }
    if (selected || !openedFromRail.current) return;
    closeLanded.current = true;
    // The player's own history entry is still current when its button closed it; take its slot.
    openDetail(closed, onBackLayerEntry() ? 'replace' : 'push');
  };
  // "Go to series" in the player: it closes first (closePlayer above, which usually
  // lands in the series already); this covers whatever that did not.
  const closeLanded = useRef(false);
  const goToSeries = (episode: MediaItem) => {
    if (closeLanded.current) return;
    openDetail(episode, onBackLayerEntry() ? 'replace' : selected ? 'swap' : 'push');
  };

  // Back from another page: reload as many pages as were showing, then the scroll position.
  useScrollRestore({ ready: series !== null, count: series?.length || 0, canLoadMore: !moreFailed && (series?.length || 0) < total, busy: loadingMore, loadMore });

  if (loadError) return <div className="card p-6" role="alert"><h1 className="section-title">Could not load TV shows</h1><p className="muted my-3">Please try again in a moment.</p><button className="btn-primary" onClick={() => setLoadAttempt(n => n + 1)}>Retry</button></div>;
  if (series === null) return <MediaPageSkeleton title="TV Shows" icon={<Icon.TV size={22} />} />;

  const hasLibrary = configured && (series.length > 0 || filtering);

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="TV Shows"
        subtitle={configured && showCount ? `${showCount} series in your library` : 'Your series library'}
        icon={<NavIcon.TV size={26} />}
        actions={
          <Link to="/requests" className="btn-primary gap-2 whitespace-nowrap">
            <Icon.Plus size={16} /> <span className="hidden sm:inline">Request more</span><span className="sm:hidden">Request</span>
          </Link>
        }
      />

      {!hasLibrary ? (
        <EmptyState
          icon={<Icon.TV size={32} />}
          title={configured ? 'No shows yet' : 'Media library not configured'}
          subtitle={configured ? 'Add TV shows to your media server, or request new titles to be added.' : 'An administrator can connect the media server under Integrations.'}
          action={configured ? <Link to="/requests" className="btn-primary gap-2"><Icon.Plus size={18} /> Request a show</Link> : undefined}
        />
      ) : (
        <>
          <MediaToolbar query={query} onQuery={setQuery} placeholder="Search shows…"
            controls={<>
              <Menu
                trigger={
                  <button type="button" aria-label={`Sort: ${SORT_LABELS[sort]}`} className="btn-secondary gap-2 whitespace-nowrap">
                    <Icon.Filter size={16} /> <span className="hidden sm:inline">{SORT_LABELS[sort]}</span><span className="sm:hidden">Sort</span>
                    <Icon.ChevronDown size={14} />
                  </button>
                }
                items={(Object.keys(SORT_LABELS) as SortKey[]).map(k => ({
                  label: SORT_LABELS[k],
                  icon: sort === k ? <Icon.Check size={16} /> : <span className="w-4" />,
                  onClick: () => setSort(k),
                }))}
              />
              <button type="button" aria-label="My list only" aria-pressed={mine} onClick={() => setMine(!mine)}
                className={cx('gap-2 whitespace-nowrap', mine ? 'btn-primary' : 'btn-secondary')} title="Only shows on My list">
                <Icon.Heart size={16} /> <span className="hidden sm:inline">My list</span>
              </button>
            </>}
            below={genreChips.length > 0 ? (
              <div className="flex gap-2 overflow-x-auto py-2 -mt-2 -mb-1 -mx-2 px-2 scroll-px-2 snap-x">
                <button
                  onClick={() => setGenre('all')}
                  className={cx('chip shrink-0 whitespace-nowrap transition-colors', genre === 'all' && 'chip-on')}
                >All</button>
                {genreChips.map(g => (
                  <button
                    key={g}
                    onClick={() => setGenre(g)}
                    className={cx('chip shrink-0 whitespace-nowrap transition-colors', genre === g && 'chip-on')}
                  >{g}</button>
                ))}
              </div>
            ) : undefined}
          />

          {/* Continue watching (hidden while filtering) */}
          {continuing.length > 0 && !filtering && (
            <div className="mb-8">
              <SectionHead title="Continue watching" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                {continuing.map((ep, i) => (
                  <div key={ep.id} className="snap-start shrink-0 w-56 sm:w-64">
                    <PriorityImages when={i < 5}><ResumeTile item={ep} onPlay={() => startEpisode(ep, [], true)} onOpen={() => openDetail(ep)}
                      actions={[
                        { label: 'Go to series', icon: <Icon.TV size={16} />, onClick: () => openDetail(ep) },
                        { label: 'Mark watched', icon: <Icon.Check size={16} />, onClick: () => dropFromResume(ep, true) },
                        { label: 'Remove from Continue watching', icon: <Icon.Close size={16} />, onClick: () => dropFromResume(ep, false) },
                      ]} /></PriorityImages>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* My list — this user's saved series (movies live on /movies) */}
          {myList.length > 0 && !filtering && (
            <div className="mb-8">
              <SectionHead title="My list" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                {myList.map(s => (
                  <div key={s.id} className="snap-start shrink-0 w-32 sm:w-36">
                    <CheckPoster item={s} aspect="portrait" watched={isWatched(s)} onClick={() => openDetail(s)} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Recommended for you */}
          {recs.length > 0 && !filtering && (
            <div className="mb-8">
              <SectionHead title="Recommended for you" subtitle="Picked from what you love" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                {recs.map(s => (
                  <div key={s.id} className="snap-start shrink-0 w-32 sm:w-36">
                    <CheckPoster item={s} aspect="portrait" watched={isWatched(s)} onClick={() => openDetail(s)} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {recentSeries.length > 0 && !filtering && (
            <div className="mb-8">
              <SectionHead title="Recently added" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                {recentSeries.map(s => (
                  <div key={s.id} className="snap-start shrink-0 w-32 sm:w-36">
                    <CheckPoster item={s} aspect="portrait" watched={isWatched(s)} onClick={() => openDetail(s)} />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* All series */}
          <SectionHead title={filtering ? 'Results' : 'All shows'} count={total ? `${total} series` : undefined} className="mb-4" />

          {filtered.length === 0 ? (
            <EmptyState
              icon={<Icon.Search size={28} />}
              title={mine ? 'Nothing on My list here' : 'No matches'}
              subtitle={mine ? 'Add a show with the heart button in its details, or turn off "My list" to see everything.' : 'No shows match your filters. Try a different search, or request the title to be added.'}
              action={<Link to="/requests" className="btn-primary gap-2"><Icon.Plus size={18} /> Request it</Link>}
            />
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                {filtered.slice(0, visibleCount).map(s => (
                  <CheckPoster key={s.id} item={s} aspect="portrait" watched={isWatched(s)} onClick={() => openDetail(s)} />
                ))}
              </div>
              {series.length < total && (
                <button ref={loadMoreRef} type="button" onClick={loadMore} disabled={loadingMore}
                  className="btn-secondary mx-auto mt-6">
                  {loadingMore ? 'Loading…' : moreFailed ? 'Could not load more. Try again' : 'Show more'} <span className="muted text-xs">({total - series.length} remaining)</span>
                </button>
              )}
            </>
          )}
        </>
      )}

      {/* A pasted/refreshed link resolves over the network before there is a series to show. */}
      {itemParam && !selected && createPortal(
        <div className="fixed inset-0 z-[190] grid place-items-center bg-ink-950/80 animate-fade-in" role="status" aria-label="Opening title">
          <Spinner size={30} />
        </div>,
        document.body,
      )}

      {selected && itemParam && (
        <SeriesDetail
          series={selected}
          focus={focus}
          onClose={closeDetail}
          onPlay={(ep, queue) => startEpisode(ep, queue)}
          watched={isWatched(selected)}
          onToggleWatched={next => toggleWatched(selected, next)}
          isWatched={isWatched}
          onOpenSeries={s => openDetail(s, 'swap')}
          onFavoriteChange={favorite => onFavoriteChange(selected, favorite)}
          lastProgress={lastProgress}
          onEpisodeWatched={(episodeId, next) => {
            if (!next) {
              setWatchedIds(prev => { const s = new Set(prev); s.delete(selected.id); return s; });
              setUnwatchedIds(prev => new Set(prev).add(selected.id));
            }
            setLastProgress(prev => (!episodeId || prev?.itemId === episodeId) ? null : prev);
            if (episodeId) setResume(prev => prev.filter(ep => ep.id !== episodeId));
            reloadContinue();
          }}
        />
      )}

      {playing && (() => {
        const neighbors = episodeNeighbors(episodeQueue, playing.id);
        return <VideoPlayer item={playing} onClose={closePlayer} onOpenSeries={goToSeries}
          episodeNavigation={playing.type === 'Episode' ? {
            previous: neighbors.previous,
            next: neighbors.next,
            loading: episodeQueueLoading,
            complete: episodeQueueComplete,
            queue: episodeQueue,
            onSelect: setPlaying,
          } : undefined} />;
      })()}
    </div>
  );
}
