import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { playBook } from '../lib/book-playback';
import { Icon } from '../lib/icons';
import { toast, useAuth, usePlayerControls, type Track } from '../lib/store';
import { formatRelative } from '../lib/utils';
import { canOpen } from '../lib/access';
import { PageLoader } from '../components/ui';
import { PosterCard, ResumeTile, VideoPlayer } from '../components/media';
import type { DashboardData, MediaItem, Book, PhotoMemories } from '../lib/model';
import { patchResumeRail } from '../lib/playback-progress';
import { onBackLayerEntry } from '../lib/back-close';
import { imageSrcSet } from '../lib/images';
import { useScrollRestore } from '../lib/scroll-restore';
import { localDateKey, OnThisDay, useMemories } from '../components/OnThisDay';
import { VaseArt } from '../components/VaseArt';

const inWords = (list: string[]) => list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0] || '';

// The quiet way out of a rail: soft text with an arrow, never clay.
function SeeAll({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button className="tap flex items-center gap-1 text-sm font-semibold text-slate-300 hover:text-white hover:underline underline-offset-4 shrink-0 min-h-8 px-1.5 -mr-1.5 rounded" onClick={onClick}>
      {children}<Icon.ChevronRight size={15} className="text-slate-400" />
    </button>
  );
}

// A horizontal, swipeable content rail (Netflix-style).
function Rail({ title, onSeeAll, seeAllLabel = 'See all', children, count }: { title: string; onSeeAll?: () => void; seeAllLabel?: string; children: React.ReactNode; count?: number }) {
  if (count === 0) return null;
  return (
    <section className="mb-7">
      <div className="flex items-center justify-between mb-3">
        <h2 className="rail-title">{title}</h2>
        {onSeeAll && <SeeAll onClick={onSeeAll}>{seeAllLabel}</SeeAll>}
      </div>
      {/* scroll-px: snapping aligns tiles to the scroller's padding edge, not x=0 —
          without it the first tile jumped flush against the screen edge on phones. */}
      <div className="flex gap-3 sm:gap-4 overflow-x-auto py-2 -mt-2 -mx-4 px-4 scroll-px-4 sm:-mx-2 sm:px-2 sm:scroll-px-2 snap-x scroll-smooth [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
        {children}
      </div>
    </section>
  );
}

// Holds the place of a rail while the first ones load.
function RailSkeleton({ wide = false }: { wide?: boolean }) {
  return (
    <div className="mb-7" aria-hidden="true">
      <div className="skeleton h-6 w-44 mb-3" />
      <div className="flex gap-3 sm:gap-4 overflow-hidden">
        {Array.from({ length: wide ? 5 : 9 }, (_, i) => <div key={i} className={wide ? 'skeleton shrink-0 w-56 sm:w-64 aspect-video' : 'skeleton shrink-0 w-32 sm:w-36 aspect-[2/3]'} />)}
      </div>
    </div>
  );
}

type Recs = { nextUp: MediaItem[]; suggestions: MediaItem[]; recentlyAdded: MediaItem[] };

// What Home showed last, in memory only: coming back shows it at once (and at the same
// place) while everything is asked again. Tied to the member and what they may open.
type Kept = {
  owner: string; data: DashboardData | null; memories: PhotoMemories | null; recs: Recs;
  resume: MediaItem[]; movies: MediaItem[]; series: MediaItem[]; albums: MediaItem[]; myList: MediaItem[]; books: Book[]; resumeBooks: Book[];
};
let kept: Kept | null = null;
// A phone keeps the app open for days: back in view after this long, Home asks again.
const STALE_MS = 5 * 60_000;
const SUMMARY = 'Files and photos';

export default function Dashboard() {
  const { user } = useAuth();
  const owner = user?.id ? `${user.id}:${JSON.stringify(user.features || {})}` : '';
  const [openedAs] = useState(owner);
  const [before] = useState(() => owner && kept?.owner === owner ? kept : null);
  const [data, setData] = useState<DashboardData | null>(before?.data ?? null);
  const [resume, setResume] = useState<MediaItem[]>(before?.resume ?? []);
  const [movies, setMovies] = useState<MediaItem[]>(before?.movies ?? []);
  const [series, setSeries] = useState<MediaItem[]>(before?.series ?? []);
  const [albums, setAlbums] = useState<MediaItem[]>(before?.albums ?? []);
  const [books, setBooks] = useState<Book[]>(before?.books ?? []);
  const [resumeBooks, setResumeBooks] = useState<Book[]>(before?.resumeBooks ?? []);
  const [recs, setRecs] = useState<Recs>(before?.recs ?? { nextUp: [], suggestions: [], recentlyAdded: [] });
  const [myList, setMyList] = useState<MediaItem[]>(before?.myList ?? []);
  const [playing, setPlaying] = useState<MediaItem | null>(null);
  const freshMemories = useMemories(canOpen(user?.features, '/photos'));
  const memories = freshMemories ?? (before?.memories && before.memories.date === localDateKey() ? before.memories : null);
  const player = usePlayerControls();
  const nav = useNavigate();

  // Which sections to ask: all of them, or only those that failed. A quiet round (the app came
  // back in view) never reports a failure over content that is still there.
  const [round, setRound] = useState<{ only?: string[]; quiet?: boolean }>({});
  const [pending, setPending] = useState<string[]>(['Home']);
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    let active = true;
    const tasks: [string, () => Promise<any>, (value: any) => void][] = [
      [SUMMARY, () => api.dashboard(), setData],
      ['Continue watching', () => api.media.resumeVideo(), setResume],
      ['Movies', () => api.media.movies(50), setMovies],
      // Newest first, like the Movies rail; the plain series list is alphabetical.
      ['TV shows', () => api.media.recent('series'), setSeries],
      ['Music', () => api.media.recent('albums'), setAlbums],
      ['Audiobooks', () => api.books.recent(18), setBooks],
      ['Continue listening', () => api.books.resume(), setResumeBooks],
      ['Recommendations', () => api.media.recommendations(), setRecs],
      ['My list', () => api.media.favorites(18), setMyList],
    ];
    const enabled = tasks.filter(([name]) => {
      if (round.only && !round.only.includes(name)) return false;
      if (name === 'Movies') return user?.features?.movies !== false;
      if (name === 'TV shows') return user?.features?.tv !== false;
      if (name === 'Music') return user?.features?.music !== false;
      if (name === 'Audiobooks' || name === 'Continue listening') return user?.features?.audiobooks !== false;
      // The server answers 403 when every video feature is off; asking anyway
      // left a permanent "could not refresh" banner for restricted accounts.
      if (name === 'Continue watching') return (['videos', 'movies', 'tv'] as const).some(key => user?.features?.[key] !== false);
      if (name === 'Recommendations') return canOpen(user?.features, '/collections');
      if (name === 'My list') return user?.features?.movies !== false || user?.features?.tv !== false;
      return true;
    });
    setPending(enabled.map(([name]) => name)); if (!round.quiet) setErrors([]);
    let failed = false;
    for (const [name, load, save] of enabled) {
      load().then(value => { if (active) { save(value); setErrors(old => old.filter(item => item !== name)); } })
        .catch(() => { failed = true; if (active && !round.quiet) setErrors(old => [...old, name]); })
        .finally(() => { if (active) setPending(old => old.filter(item => item !== name)); });
    }
    const asked = Date.now();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !watching.current && (failed || Date.now() - asked > STALE_MS)) setRound({ quiet: true });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => { active = false; document.removeEventListener('visibilitychange', onVisible); };
  }, [round]);
  const watching = useRef(false);
  watching.current = !!playing;
  useEffect(() => {
    // Rights changed while Home was open: what it holds was loaded under the old ones.
    if (owner && owner === openedAs) kept = { owner, data, memories, recs, resume, movies, series, albums, myList, books, resumeBooks };
  }, [owner, openedAs, data, memories, recs, resume, movies, series, albums, myList, books, resumeBooks]);
  // The kept Home is full height at once, so it would open where the page before it was scrolled to.
  useLayoutEffect(() => { const main = document.getElementById('main-content'); if (main) main.scrollTop = 0; }, []);
  useScrollRestore({ ready: !!before || !pending.length, count: 0, canLoadMore: false, busy: false, loadMore: () => {} });

  const greeting = (() => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; })();
  // From the user's own progress rows: the first page of the 2000+ title library
  // rarely contains the book that is actually in progress.
  // The rounded percentage is 0 for the first minutes of a long book, and 99 for its last ones.
  const continueBooks = resumeBooks.filter(b => ((b.progressPct || 0) > 0 || (b.currentTimeSec || 0) > 0) && (b.progressPct || 0) < 100).slice(0, 12);
  const recentAlbums = albums.slice(0, 18);
  const nextUp = (recs.nextUp || []).slice(0, 18);
  const suggestions = (recs.suggestions || []).slice(0, 18);
  const recentlyAdded = (recs.recentlyAdded || []).slice(0, 18);

  // Deep-link a tile to its SPECIFIC title's detail (branch by content type).
  const isTv = (m: MediaItem) => m.type === 'Series' || m.type === 'Season' || m.type === 'Episode';
  const navFor = (m: MediaItem) => nav(`${isTv(m) ? '/tv' : '/movies'}?item=${encodeURIComponent(m.id)}`);

  // Rail tiles (ResumeTile) carry SERIES context themselves: two shows can both read "Pilot".
  // Continue-watching ⋯ menu. played=true finishes the title, played=false clears
  // its saved position; either way it no longer belongs in the rail.
  const dropFromResume = async (m: MediaItem, played: boolean) => {
    const before = resume;
    setResume(prev => prev.filter(x => x.id !== m.id));
    try {
      await api.media.setPlayed(m.id, played, m.runtimeTicks, m.seriesId);
      toast(played ? 'Marked as watched' : 'Removed from Continue watching', 'success', m.seriesName ? `${m.seriesName} · ${m.name}` : m.name);
      if (played && m.type === 'Episode') reloadNextUp();
    } catch (e: any) {
      setResume(before);
      toast('Could not update', 'error', e?.message);
    }
  };
  const reloadNextUp = () => { api.media.recommendations().then(next => setRecs(next)).catch(() => {}); };
  const markNextUpWatched = async (m: MediaItem) => {
    const at = recs.nextUp.indexOf(m);
    setRecs(old => ({ ...old, nextUp: old.nextUp.filter(x => x.id !== m.id) }));
    try {
      await api.media.setPlayed(m.id, true, m.runtimeTicks, m.seriesId);
      toast('Marked as watched', 'success', m.seriesName ? `${m.seriesName} · ${m.name}` : m.name);
      reloadNextUp(); // the show's following episode takes the slot
    } catch (e: any) {
      setRecs(old => old.nextUp.some(x => x.id === m.id) ? old : { ...old, nextUp: [...old.nextUp.slice(0, at), m, ...old.nextUp.slice(at)] });
      toast('Could not update', 'error', e?.message);
    }
  };

  // Continue-listening bar must match the actual resume point. progressPct can
  // overstate position (e.g. 17% while the book resumes at ~1.6%); when the two
  // disagree, trust the precise currentTimeSec/durationSec ratio.
  const bookPct = (b: Book): number => {
    const p = Math.max(0, Math.min(100, b.progressPct || 0));
    if (b.currentTimeSec && b.durationSec && b.durationSec > 0) {
      const real = Math.max(0, Math.min(100, (b.currentTimeSec / b.durationSec) * 100));
      if (Math.abs(real - p) > 1) return real;
    }
    return p;
  };
  // Continue-watching "See all" routes by what's actually in the rail.
  const resumeSeeAll = () => {
    const tv = resume.filter(isTv).length;
    nav(tv > resume.length / 2 ? '/tv' : '/movies');
  };
  // My list mixes movies and series; each library page lists its own half (and
  // shows a My-list rail), so land where most of the rail lives.
  const myListSeeAll = () => {
    const moviesAllowed = user?.features?.movies !== false;
    const tvAllowed = user?.features?.tv !== false;
    const tv = myList.filter(isTv).length;
    nav(tvAllowed && (!moviesAllowed || tv > myList.length / 2) ? '/tv?mylist=1' : '/movies?mylist=1');
  };

  const albumTap = useRef(0);
  const playAlbum = async (album: MediaItem) => {
    const tap = ++albumTap.current;
    try {
      const tracks = await api.media.children(album.id);
      if (tap !== albumTap.current) return; // a later tap on another album wins
      const q = tracks.filter(t => t.type === 'Audio').map(t => ({
        id: t.id, title: t.name, subtitle: album.albumArtist || album.name,
        artUrl: album.posterUrl && new URL(album.posterUrl, location.origin).href,
        streamUrl: api.media.streamUrl(t.id, true), kind: 'music' as const,
        cast: { source: 'jellyfin' as const, itemId: t.id },
      }));
      if (q.length) player.playQueue(q, 0);
      else toast('Could not play this album', 'error', 'It has no songs.');
    } catch { if (tap === albumTap.current) toast('Could not play this album', 'error', 'Try again in a moment.'); }
  };

  const hasContinue = resume.length > 0 || continueBooks.length > 0;
  const hasRails = hasContinue || [nextUp, suggestions, myList, recentlyAdded, movies, series, recentAlbums, books].some(list => list.length > 0);

  const allowed = user?.features;
  const enjoys = [(allowed?.movies !== false || allowed?.tv !== false) && 'movies', allowed?.music !== false && 'music', allowed?.audiobooks !== false && 'books'].filter(Boolean) as string[];
  const intro = enjoys.length ? `Jump back into your ${inWords(enjoys)}.` : 'Everything of yours in one place.';
  // Neither loaded nor failed yet: that is loading, not "unavailable".
  const summaryLoading = !data && !errors.includes(SUMMARY);

  return (
    <div className="animate-fade-in">
      {/* The quiet greeting: bone on black above a thin line. The eagle stands on that line at the right. */}
      <div className="flex items-end gap-4 border-b border-ink-600 mb-5">
        <div className="min-w-0 flex-1 pb-4">
          <h1 className="font-display text-[1.75rem] sm:text-[2.0625rem] leading-[1.08] font-extrabold text-white">{[greeting, user?.displayName?.split(' ')[0]].filter(Boolean).join(', ')}</h1>
          <p className="muted mt-1.5 text-sm sm:text-base">{intro}</p>
        </div>
        <VaseArt name="eagle" className="shrink-0 w-28 sm:w-[12.5rem] -mb-px" />
      </div>

      {/* Said, not shown: a line that lists what loads made the whole page jump. */}
      <p className="sr-only" role="status">{pending.length > 0 ? `Loading ${pending.join(', ')}…` : ''}</p>
      {pending.length > 0 && !resume.length && !movies.length && !series.length && !albums.length && !books.length && <><RailSkeleton wide /><RailSkeleton /></>}
      {errors.length > 0 && <div className="card p-4 mb-5" role="alert"><p>{errors.length > 3 ? `Aerie is not answering right now. Check your connection.${hasRails || data ? ' What you see here may be a little old.' : ''}` : `Could not load ${inWords(errors)}. The rest of this page works.`}</p><button className="btn-secondary mt-3" onClick={() => setRound({ only: [...errors, ...pending] })}>Try again</button></div>}
      {/* On this day — photos from earlier years (only when there are any) */}
      <OnThisDay memories={memories} className="mb-7" onOpen={(items, index) => nav(`/photos?memory=${encodeURIComponent(items[index].path)}`)} />

      {/* Continue watching — resume movies & episodes in the video player */}
      <Rail title="Continue watching" count={resume.length} onSeeAll={resumeSeeAll}>
        {resume.map(m => (
          <div key={m.id} className="snap-start shrink-0 w-56 sm:w-64">
            {/* Artwork resumes; the title leads to the movie / the episode's series. */}
            <ResumeTile item={m} onPlay={() => setPlaying(m)} onOpen={() => navFor(m)}
              actions={[
                { label: isTv(m) ? 'Go to series' : 'Open details', icon: isTv(m) ? <Icon.TV size={16} /> : <Icon.Movie size={16} />, onClick: () => navFor(m) },
                { label: 'Mark watched', icon: <Icon.Check size={16} />, onClick: () => dropFromResume(m, true) },
                { label: 'Remove from Continue watching', icon: <Icon.Close size={16} />, onClick: () => dropFromResume(m, false) },
              ]} />
          </div>
        ))}
      </Rail>

      {/* Continue listening (audiobooks) — click plays via the queue */}
      <Rail title="Continue listening" count={continueBooks.length} onSeeAll={() => nav('/audiobooks')} seeAllLabel="Library">
        {continueBooks.map(b => (
          <button key={b.id} onClick={() => void playBook(b)} className="snap-start shrink-0 w-32 sm:w-36 text-left tile group">
            <div className="aspect-[2/3] tile-art rounded-xl overflow-hidden bg-ink-700 relative">
              {b.coverUrl ? <img src={api.books.coverUrl(b.coverUrl)} srcSet={imageSrcSet(api.books.coverUrl(b.coverUrl), [240, 480])} sizes="144px" alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" /> : <div className="grid place-items-center h-full text-slate-600"><Icon.Book size={28} /></div>}
              <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity bg-ink-950/50"><div className="play-btn w-11 h-11"><Icon.Play size={20} /></div></div>
              <div className="absolute bottom-0 inset-x-0 h-[5px] bg-ink-950/85"><div className="h-full bg-brand-500" style={{ width: `${bookPct(b)}%` }} /></div>
            </div>
            <p className="text-sm font-semibold text-white truncate mt-2">{b.title}</p>
            <p className="text-xs muted truncate">{b.author}</p>
          </button>
        ))}
      </Rail>

      {/* A friendly line only on a page without a single rail; above filled rails it came last and pushed them down. */}
      {!hasRails && !pending.length && !errors.length && (
        <div className="card p-5 sm:p-6 mb-7 flex items-center gap-4">
          <div className="w-11 h-11 rounded-xl bg-brand-500 text-ink-950 grid place-items-center shrink-0"><Icon.Play size={22} /></div>
          <div className="min-w-0">
            <p className="text-white font-semibold">Nothing in progress yet</p>
            <p className="text-sm muted">Start a movie, show or audiobook and it will show up here to pick up where you left off.</p>
          </div>
        </div>
      )}

      {/* Next up — the next TV episode to keep going with a show */}
      <Rail title="Next up" count={nextUp.length} onSeeAll={() => nav('/tv')}>
        {nextUp.map(m => (
          <div key={m.id} className="snap-start shrink-0 w-56 sm:w-64">
            <ResumeTile item={m} onPlay={() => setPlaying(m)} onOpen={() => navFor(m)}
              actions={[
                { label: 'Go to series', icon: <Icon.TV size={16} />, onClick: () => navFor(m) },
                { label: 'Mark watched', icon: <Icon.Check size={16} />, onClick: () => markNextUpWatched(m) },
              ]} />
          </div>
        ))}
      </Rail>

      {/* Recommended for you — personalised picks from across the library */}
      {suggestions.length > 0 && (
        <section className="mb-7">
          <div className="flex items-baseline justify-between mb-1">
            <h2 className="rail-title">{hasContinue || nextUp.length > 0 ? 'Recommended for you' : 'Worth a look'}</h2>
          </div>
          {/* No watch/listen history yet → don't claim the picks are personalised. */}
          <p className="text-sm muted mb-3">{hasContinue || nextUp.length > 0 ? "Because you've been enjoying your library." : 'A few picks from your library to get you started.'}</p>
          <div className="flex gap-3 sm:gap-4 overflow-x-auto py-2 -mt-2 -mx-4 px-4 scroll-px-4 sm:-mx-2 sm:px-2 sm:scroll-px-2 snap-x scroll-smooth [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
            {suggestions.map(m => (<div key={m.id} className="snap-start shrink-0 w-32 sm:w-36"><PosterCard item={m} onClick={() => navFor(m)} /></div>))}
          </div>
        </section>
      )}

      {/* My list — this user's own saved movies & series */}
      <Rail title="My list" count={myList.length} onSeeAll={user?.features?.movies !== false || user?.features?.tv !== false ? myListSeeAll : undefined}>
        {myList.map(m => (<div key={m.id} className="snap-start shrink-0 w-32 sm:w-36"><PosterCard item={m} onClick={() => navFor(m)} /></div>))}
      </Rail>

      {/* Recently added — freshest content in the library */}
      <Rail title="Recently added" count={recentlyAdded.length}>
        {recentlyAdded.map(m => (<div key={m.id} className="snap-start shrink-0 w-32 sm:w-36"><PosterCard item={m} onClick={() => navFor(m)} /></div>))}
      </Rail>

      {/* Movies */}
      <Rail title="Movies" count={movies.length} onSeeAll={() => nav('/movies')}>
        {movies.slice(0, 18).map(m => (<div key={m.id} className="snap-start shrink-0 w-32 sm:w-36"><PosterCard item={m} onClick={() => navFor(m)} /></div>))}
      </Rail>

      {/* TV Shows */}
      <Rail title="TV Shows" count={series.length} onSeeAll={() => nav('/tv')}>
        {series.slice(0, 18).map(m => (<div key={m.id} className="snap-start shrink-0 w-32 sm:w-36"><PosterCard item={m} onClick={() => navFor(m)} /></div>))}
      </Rail>

      {/* Music */}
      <Rail title="Music" count={recentAlbums.length} onSeeAll={() => nav('/music')}>
        {recentAlbums.map(a => (
          <button key={a.id} onClick={() => playAlbum(a)} className="snap-start shrink-0 w-32 sm:w-36 text-left tile group">
            <div className="aspect-square tile-art rounded-xl overflow-hidden bg-ink-700 relative">
              {a.posterUrl ? <img src={a.posterUrl} srcSet={imageSrcSet(a.posterUrl, [160, 320, 480])} sizes="144px" alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" /> : <div className="grid place-items-center h-full text-slate-600"><Icon.Music size={26} /></div>}
              <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity bg-ink-950/50"><div className="play-btn w-11 h-11"><Icon.Play size={20} /></div></div>
            </div>
            <p className="text-sm font-semibold text-white truncate mt-2">{a.name}</p>
            <p className="text-xs muted truncate">{a.albumArtist || a.year || ''}</p>
          </button>
        ))}
      </Rail>

      {/* Audiobooks library — click PLAYS the book (open library via See all) */}
      <Rail title="New audiobooks" count={books.length} onSeeAll={() => nav('/audiobooks')} seeAllLabel="Library">
        {books.slice(0, 18).map(b => (
          <button key={b.id} onClick={() => void playBook(b)} className="snap-start shrink-0 w-32 sm:w-36 text-left tile group">
            <div className="aspect-[2/3] tile-art rounded-xl overflow-hidden bg-ink-700 relative">
              {b.coverUrl ? <img src={api.books.coverUrl(b.coverUrl)} srcSet={imageSrcSet(api.books.coverUrl(b.coverUrl), [240, 480])} sizes="144px" alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" /> : <div className="grid place-items-center h-full text-slate-600"><Icon.Book size={26} /></div>}
              <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity bg-ink-950/50"><div className="play-btn w-11 h-11"><Icon.Play size={20} /></div></div>
              {typeof b.progressPct === 'number' && b.progressPct > 0 && b.progressPct < 99 && (
                <div className="absolute bottom-0 inset-x-0 h-[5px] bg-ink-950/85"><div className="h-full bg-brand-500" style={{ width: `${bookPct(b)}%` }} /></div>
              )}
            </div>
            <p className="text-sm font-semibold text-white truncate mt-2">{b.title}</p>
            <p className="text-xs muted truncate">{b.author}</p>
          </button>
        ))}
      </Rail>

      {/* Photos + Files at the bottom */}
      <div className="grid lg:grid-cols-2 gap-6 mt-2">
        {/* Recent photos */}
        {canOpen(user?.features, '/photos') && <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="rail-title">Recent photos</h2>
            <SeeAll onClick={() => nav('/photos')}>Open Photos</SeeAll>
          </div>
          {data?.recentPhotos?.length ? (
            <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5">
              {data?.recentPhotos.slice(0, 12).map(p => (
                <button key={p.path} type="button" onClick={() => nav(`/photos?item=${encodeURIComponent(p.path)}`)}
                  aria-label={`Open photo ${p.path.split('/').pop() || p.path}`} className="aspect-square rounded-lg overflow-hidden bg-ink-800 card-hover">
                  <img src={api.photos.native.thumbUrl(p.path, api.photos.native.version(p))} alt="" loading="lazy" className="w-full h-full object-cover" />
                </button>
              ))}
            </div>
          ) : summaryLoading ? (
            <div className="grid grid-cols-4 sm:grid-cols-6 gap-1.5" aria-hidden="true">{Array.from({ length: 12 }, (_, i) => <div key={i} className="skeleton aspect-square" />)}</div>
          ) : <div className="card p-6 text-center text-sm muted">{!data ? 'Your photos could not be loaded.' : 'No photos yet — set up phone backup.'}</div>}
        </div>}

        {/* Recent files */}
        {canOpen(user?.features, '/files') && <div>
          <div className="flex items-center justify-between mb-3">
            <h2 className="rail-title">Recent files</h2>
            <SeeAll onClick={() => nav('/files')}>Open Files</SeeAll>
          </div>
          <div className="card !p-0 overflow-hidden">
            {data?.recentFiles?.length ? (
              <div className="divide-y divide-ink-600">
                {data?.recentFiles.slice(0, 6).map(f => (
                  <button key={f.id} onClick={() => nav(`/files?path=${encodeURIComponent(f.parent)}`)} className="w-full flex items-center gap-3 px-4 py-3 hover:bg-ink-700 text-left">
                    <div className="w-9 h-9 rounded-lg bg-ink-700 grid place-items-center text-slate-400 shrink-0">
                      {f.kind === 'image' ? <Icon.Image size={17} /> : f.kind === 'video' ? <Icon.Video size={17} /> : f.kind === 'audio' ? <Icon.Music size={17} /> : f.kind === 'spreadsheet' || f.kind === 'csv' ? <Icon.Sheet size={17} /> : f.kind === 'pdf' || f.kind === 'document' || f.kind === 'markdown' ? <Icon.Doc size={17} /> : <Icon.Files size={17} />}
                    </div>
                    <div className="min-w-0 flex-1"><p className="text-sm text-white truncate">{f.name}</p><p className="text-xs muted truncate">{f.parent}</p></div>
                    <span className="text-xs text-slate-400 shrink-0 hidden sm:block">{formatRelative(f.modifiedAt)}</span>
                  </button>
                ))}
              </div>
            ) : summaryLoading ? (
              <div className="p-4 space-y-4" aria-hidden="true">{Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton h-9" />)}</div>
            ) : <div className="p-6 text-center text-sm muted">{!data ? 'Your files could not be loaded.' : 'No files yet — upload to get started.'}</div>}
          </div>
        </div>}
      </div>

      {playing && <VideoPlayer item={playing} onEpisodeSelect={setPlaying}
        // "Series · S2E3" in the player leads to the series; the player's own history entry
        // is still current right after it closes, so the series page takes its slot.
        onOpenSeries={episode => nav(`/tv?item=${encodeURIComponent(episode.id)}`, { replace: onBackLayerEntry() })}
        // Patch the rail with the final position so replaying resumes instead of restarting at 0.
        onClose={progress => { const closed = playing; setPlaying(null); setResume(prev => patchResumeRail(prev, closed, progress)); if (closed?.type === 'Episode') setTimeout(reloadNextUp, 1500); /* after the player's final progress report lands */ }} />}
    </div>
  );
}
