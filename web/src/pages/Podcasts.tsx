import React, { useState, useEffect, useMemo, useRef } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { usePlayer, toast, type Track } from '../lib/store';
import { cx, formatDate, formatDuration } from '../lib/utils';
import { PageLoader, EmptyState, PageHeader, Modal, ProgressBar, Badge, Spinner } from '../components/ui';
import type { Book, PodcastEpisode, PodcastShow } from '../lib/model';
import { imageSrcSet } from '../lib/images';

type ShowDetail = Awaited<ReturnType<typeof api.books.item>>;

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

// ---- helpers ------------------------------------------------------------
// The track carries the episode's own id: that is where its place is saved.
function episodeTrack(show: Book, episode: PodcastEpisode, startAt: number): Track {
  return {
    id: episode.id,
    title: episode.title,
    subtitle: show.title,
    artUrl: show.coverUrl ? api.books.coverUrl(show.coverUrl) : undefined,
    streamUrl: api.books.fileUrl(show.id, episode.ino),
    kind: 'podcast',
    durationSec: episode.durationSec,
    startAt: startAt || undefined,
    cast: { source: 'audiobookshelf', itemId: show.id, fileId: episode.ino },
  };
}

const plainText = (html: string) => (new DOMParser()
  .parseFromString(html.replace(/<br\s*\/?>|<\/(?:p|li|div)>/gi, '\n'), 'text/html').body.textContent || '')
  .replace(/\n\s*\n\s*/g, '\n\n').trim();

function Cover({ url, className = '', size = 22 }: { url?: string; className?: string; size?: number }) {
  return (
    <div className={cx('bg-ink-700 overflow-hidden grid place-items-center text-slate-600', className)}>
      {url ? (
        <img src={api.books.coverUrl(url)} srcSet={imageSrcSet(api.books.coverUrl(url), [240, 480])}
          sizes="(max-width: 640px) 46vw, 220px" alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
      ) : (
        <Icon.Podcast size={size} />
      )}
    </div>
  );
}

// ---- show tile ----------------------------------------------------------
function ShowTile({ show, line, onOpen, onPlay }: { show: PodcastShow; line?: string; onOpen: () => void; onPlay: () => void }) {
  return (
    <div className="group text-left">
      <div className="relative">
        <button onClick={onOpen} aria-label={`Open ${show.title}`} className="relative w-full aspect-square rounded-xl overflow-hidden bg-ink-700 block">
          <Cover url={show.coverUrl} className="w-full h-full rounded-none" size={40} />
          <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
          {typeof show.progressPct === 'number' && show.progressPct > 0 && (
            <div className="absolute inset-x-0 bottom-0"><ProgressBar value={show.progressPct} /></div>
          )}
        </button>
        {show.episode && (
          <button
            onClick={onPlay}
            aria-label={`Play ${show.episode.title}`}
            className="play-btn absolute bottom-3 right-3 w-11 h-11 opacity-100 translate-y-0 sm:opacity-0 sm:translate-y-2 sm:group-hover:translate-y-0 sm:group-hover:opacity-100 sm:group-focus-within:translate-y-0 sm:group-focus-within:opacity-100 transition-all"
          >
            <Icon.Play size={18} className="ml-0.5" />
          </button>
        )}
      </div>
      <button onClick={onOpen} className="block w-full mt-2.5 text-left">
        <p className="text-sm font-semibold text-white truncate group-hover:underline underline-offset-4">{show.title}</p>
        <p className="text-xs muted truncate">{line || show.author || 'Podcast'}</p>
      </button>
    </div>
  );
}

// ---- main ---------------------------------------------------------------
export default function Podcasts() {
  const [shows, setShows] = useState<PodcastShow[] | null>(null);
  const [configured, setConfigured] = useState(true);
  const [disabled, setDisabled] = useState(false);
  const [failed, setFailed] = useState(false);
  const speed = usePlayer((s) => s.playbackRate);
  const [query, setQuery] = useState('');
  const [refreshing, setRefreshing] = useState(false);

  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ShowDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // reactive player slices to reflect the current episode
  const curId = usePlayer((s) => s.current?.id);
  const curTime = usePlayer((s) => s.currentTime);
  const playing = usePlayer((s) => s.playing);

  // The lists were loaded before anything was played here: what was heard since then counts.
  const heard = useRef(new Map<string, number>());
  if (curId && curTime > 0) heard.current.set(curId, curTime);

  async function load() {
    setRefreshing(true);
    try {
      const [st, list] = await Promise.all([
        api.books.status().catch(() => ({ configured: true } as { configured: boolean })),
        api.books.podcasts(),
      ]);
      setDisabled(false); setFailed(false);
      setConfigured(!!st?.configured);
      setShows(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setShows((had) => had || []);
      if (e?.message === 'feature_disabled') setDisabled(true);
      else { setFailed(true); toast('Could not load your podcasts', 'error', 'Check the connection and try again.'); }
    } finally { setRefreshing(false); }
  }
  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (!openId) { setDetail(null); return; }
    let alive = true;
    setDetailLoading(true);
    api.books.item(openId)
      .then((d) => { if (alive) setDetail(d); })
      .catch(() => { if (alive) { toast('Could not open this show', 'error', 'Check the connection and try again.'); setOpenId(null); } })
      .finally(() => { if (alive) setDetailLoading(false); });
    return () => { alive = false; };
  }, [openId]);

  const filtered = useMemo<PodcastShow[]>(() => {
    if (!shows) return [];
    const q = query.trim().toLowerCase();
    if (!q) return shows;
    return shows.filter((s) => s.title.toLowerCase().includes(q) || (s.author || '').toLowerCase().includes(q));
  }, [shows, query]);

  const continuing = useMemo<PodcastShow[]>(() => (shows || []).filter((s) => s.episode && (s.progressPct ?? 0) > 0 && (s.progressPct ?? 0) < 100), [shows]);
  const fresh = useMemo<PodcastShow[]>(() => (shows || []).filter((s) => s.episode && s.episodeIsNewest && (s.progressPct ?? 0) === 0)
    .sort((a, b) => (b.episode!.publishedAt || 0) - (a.episode!.publishedAt || 0)).slice(0, 12), [shows]);

  const placeOf = (e: PodcastEpisode) => heard.current.get(e.id) ?? e.currentTimeSec ?? 0;
  const pctOf = (e: PodcastEpisode) => heard.current.has(e.id) && e.durationSec
    ? Math.min((e.progressPct ?? 0) >= 100 ? 100 : 99, Math.round((placeOf(e) / e.durationSec) * 100)) : e.progressPct ?? 0;

  function playEpisode(show: Book, episode: PodcastEpisode) {
    const P = usePlayer.getState();
    if (P.current?.id === episode.id) { P.setPlaying(!P.playing); return; }
    // Something heard to the end starts again at the beginning.
    const place = placeOf(episode), left = (episode.durationSec || 0) - place;
    const ended = (episode.progressPct ?? 0) >= 100 && !heard.current.has(episode.id);
    P.playTrack(episodeTrack(show, episode, ended || (episode.durationSec && left < 10) ? 0 : place));
    toast('Now playing', 'success', episode.title);
  }
  function playShow(show: PodcastShow) {
    if (show.episode) playEpisode(show, show.episode);
  }

  if (shows === null) return <PageLoader />;

  const SpeedPicker = (
    <div className="hidden sm:flex items-center gap-1 glass rounded-xl px-1.5 py-1">
      <Icon.Bolt size={14} className="text-slate-400 ml-1" />
      {SPEEDS.map((s) => (
        <button
          key={s}
          onClick={() => usePlayer.getState().setPlaybackRate(s)}
          className={cx(
            'text-xs font-semibold rounded-md px-2 py-1 transition-colors',
            speed === s ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700'
          )}
        >
          {s}×
        </button>
      ))}
    </div>
  );

  const empty = shows.length === 0;
  const episodes = detail?.episodes || [];
  // The same choice as the show's play button outside: go on where you were, else the newest one not heard.
  const chosen = shows.find((s) => s.id === openId)?.episode;
  const nextUp = episodes.find((e) => e.id === curId) || episodes.find((e) => e.id === chosen?.id) || episodes[0];

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Podcasts"
        subtitle={empty ? 'Shows to listen to, episode by episode' : `${shows.length} show${shows.length === 1 ? '' : 's'} in your library`}
        icon={<NavIcon.Podcast size={26} />}
        actions={
          <div className="flex items-center gap-2">
            {!empty && SpeedPicker}
            <button className="icon-btn" title="Refresh" aria-label="Refresh" disabled={refreshing} onClick={() => void load()}>
              <Icon.Refresh size={18} className={refreshing ? 'animate-spin' : ''} />
            </button>
          </div>
        }
      />

      {empty ? (
        <EmptyState
          icon={<Icon.Podcast size={30} />}
          title={disabled ? 'Not available on this account' : failed ? 'Could not load your podcasts' : configured ? 'No podcasts yet' : 'Podcasts are not set up yet'}
          subtitle={disabled ? 'Audiobooks and podcasts are disabled for this account.' : failed ? 'Use the refresh button above to try again.' : configured ? 'Ask whoever looks after Aerie to add a show you like. Its episodes then appear here.' : 'Whoever looks after Aerie can connect the podcast library in the settings.'}
        />
      ) : (
        <div className="space-y-9">
          {/* Continue listening */}
          {continuing.length > 0 && (
            <section>
              <h2 className="rail-title mb-3">Continue listening</h2>
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2">
                {continuing.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => playShow(s)}
                    className="group shrink-0 w-[280px] sm:w-[300px] card card-hover !p-3 flex items-center gap-3 text-left"
                  >
                    <Cover url={s.coverUrl} className="w-16 h-16 rounded-xl shrink-0" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-semibold text-white truncate">{s.title}</p>
                      <p className="text-xs muted truncate mb-2">{s.episode!.title}</p>
                      <ProgressBar value={pctOf(s.episode!)} />
                      <p className="text-[11px] text-slate-500 mt-1">
                        {pctOf(s.episode!)}% listened
                        {s.episode!.durationSec ? ` · ${formatDuration(s.episode!.durationSec)}` : ''}
                      </p>
                    </div>
                    <span className="play-btn w-10 h-10 shrink-0">
                      {playing && curId === s.episode!.id ? <Icon.Pause size={15} /> : <Icon.Play size={15} className="ml-0.5" />}
                    </span>
                  </button>
                ))}
              </div>
            </section>
          )}

          {/* New / fresh episodes rail */}
          {fresh.length > 0 && (
            <section>
              <div className="flex items-center justify-between mb-3">
                <h2 className="rail-title">New episodes</h2>
                <Badge color="brand">{fresh.length} unplayed</Badge>
              </div>
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2">
                {fresh.map((s) => (
                  <div key={s.id} className="shrink-0 w-[140px] sm:w-[150px]">
                    <ShowTile show={s} line={s.episode!.title} onOpen={() => setOpenId(s.id)} onPlay={() => playShow(s)} />
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* All shows */}
          <section>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
              <h2 className="rail-title">All shows</h2>
              <div className="relative w-full sm:w-64">
                <Icon.Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  className="input !pl-9"
                  placeholder="Search shows…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>
            </div>
            {filtered.length === 0 ? (
              <EmptyState icon={<Icon.Search size={26} />} title="No matches" subtitle={`Nothing matches “${query}”.`} />
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-x-4 gap-y-6">
                {filtered.map((s) => (
                  <ShowTile key={s.id} show={s} onOpen={() => setOpenId(s.id)} onPlay={() => playShow(s)} />
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Show detail modal */}
      <Modal open={!!openId} onClose={() => setOpenId(null)} title="" size="lg">
        {detailLoading || !detail ? (
          <div className="py-16 grid place-items-center"><Spinner size={28} /></div>
        ) : (
          <div className="relative max-h-[86vh] sm:max-h-[80vh] overflow-y-auto -m-1 p-1">
            <button
              onClick={() => setOpenId(null)}
              className="absolute top-1 right-1 z-10 icon-btn bg-ink-950 text-white"
              aria-label="Close"
            >
              <Icon.Close size={18} />
            </button>
            <div className="flex gap-4 sm:gap-5">
              <Cover url={detail.coverUrl} className="w-24 h-24 sm:w-36 sm:h-36 rounded-xl shrink-0" size={44} />
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold muted mb-1">Podcast</p>
                <h2 className="text-xl sm:text-3xl font-bold text-white leading-tight pr-8">{detail.title}</h2>
                {detail.author && <p className="muted mt-0.5 truncate">{detail.author}</p>}
                <div className="flex flex-wrap items-center gap-2 mt-3">
                  {nextUp && (
                    <button className="btn-primary min-h-[44px]" onClick={() => playEpisode(detail, nextUp)}>
                      {playing && curId === nextUp.id ? <><Icon.Pause size={16} /> Pause</>
                        : <><Icon.Play size={16} /> {pctOf(nextUp) > 0 && pctOf(nextUp) < 100 ? 'Continue' : nextUp === episodes[0] ? 'Play latest' : 'Play next'}</>}
                    </button>
                  )}
                  {episodes.length > 0 && <Badge color="slate">{episodes.length} episode{episodes.length === 1 ? '' : 's'}</Badge>}
                </div>
              </div>
            </div>

            {/* Speed (works on all sizes here) */}
            <div className="mt-4 flex items-center gap-1.5 flex-wrap">
              <span className="text-xs muted mr-1 flex items-center gap-1"><Icon.Bolt size={13} className="text-slate-400" /> Speed</span>
              {SPEEDS.map((s) => (
                <button
                  key={s}
                  onClick={() => usePlayer.getState().setPlaybackRate(s)}
                  className={cx('min-w-[44px] min-h-[44px] px-2.5 rounded border text-xs font-semibold transition-colors',
                    speed === s ? 'bg-white text-ink-950 border-white' : 'border-edge text-white hover:bg-ink-700')}
                >{s}×</button>
              ))}
            </div>

            {detail.overview && (
              <p className="text-sm text-slate-300 leading-relaxed mt-5 whitespace-pre-line line-clamp-6">{plainText(detail.overview)}</p>
            )}

            <div className="mt-6">
              <h3 className="section-title mb-3">Episodes</h3>
              {episodes.length > 0 ? (
                <div className="max-h-[45vh] overflow-y-auto pr-1 divide-y divide-ink-600">
                  {episodes.map((e) => {
                    const active = e.id === curId;
                    const pct = pctOf(e);
                    const facts = [
                      e.publishedAt ? formatDate(new Date(e.publishedAt).toISOString()) : '',
                      e.durationSec ? formatDuration(e.durationSec) : '',
                      pct >= 100 ? 'Listened' : pct > 0 ? `${pct}% listened` : '',
                    ].filter(Boolean).join(' · ');
                    return (
                      <button
                        key={e.id}
                        onClick={() => playEpisode(detail, e)}
                        aria-label={`${active && playing ? 'Pause' : 'Play'} ${e.title}`}
                        className={cx('w-full flex items-center gap-3 py-3 text-left group rounded-lg px-2 transition-colors',
                          active ? 'bg-ink-700' : 'hover:bg-ink-700')}
                      >
                        <span className={cx('w-9 h-9 rounded-full grid place-items-center shrink-0 transition-colors',
                          active ? 'bg-brand-500 text-ink-950' : 'bg-ink-700 text-slate-300 group-hover:bg-brand-500 group-hover:text-ink-950')}>
                          {active && playing ? <Icon.Pause size={14} /> : <Icon.Play size={14} className="ml-0.5" />}
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className={cx('text-sm line-clamp-2', active ? 'text-brand-400 font-semibold' : pct >= 100 ? 'text-slate-400' : 'text-white')}>{e.title}</p>
                          {facts && <p className="text-xs muted mt-0.5">{facts}</p>}
                        </div>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-sm muted">No episodes of this show have been downloaded yet.</p>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
