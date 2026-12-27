import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams, useNavigate, useLocation } from 'react-router-dom';
import { api } from '../lib/api';
import { useScrollRestore } from '../lib/scroll-restore';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { toast } from '../lib/store';
import { EmptyState, Modal, Menu, PageHeader, Spinner } from '../components/ui';
import { MediaPageSkeleton, MediaToolbar, SectionHead } from '../components/MediaLayout';
import { PriorityImages } from '../lib/image-priority';
import { PosterCard, VideoPlayer } from '../components/media';
import type { MediaItem } from '../lib/model';
import { patchPlaybackProgress, patchResumeRail, withPlaybackProgress, type PlaybackCloseProgress } from '../lib/playback-progress';
import { imageSrcSet } from '../lib/images';
import { browseOpts, DEFAULT_FILTERS, isFiltering, useBrowseFilters, useGenreChoices, type BrowseSort } from '../lib/browse-filters';
import { CastRail, ClickableChips, CollectionRail, FavoriteButton, MediaFacts, SimilarRail, useMediaDetail, useSimilar } from '../components/MediaDetailExtras';

function runtimeLabel(min?: number) {
  if (!min) return '';
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

// Poster with a "watched" badge overlaid on top of the shared PosterCard.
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

// A horizontal rail that shows watched badges (mirrors the shared Rail).
function PosterRail({ title, subtitle, items, aspect, isWatched, onOpen, eager = 0 }: { title: string; subtitle?: string; items: MediaItem[]; aspect?: 'portrait' | 'landscape'; isWatched: (i: MediaItem) => boolean; onOpen: (i: MediaItem) => void;
  /** How many leading posters load at once (the rails on screen first). */ eager?: number }) {
  if (!items.length) return null;
  return (
    <div className="mb-8">
      <SectionHead title={title} subtitle={subtitle} />
      <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
        {items.map((it, i) => (
          <div key={it.id} className={cx('snap-start shrink-0', aspect === 'landscape' ? 'w-64' : 'w-36')}>
            <PriorityImages when={i < eager}><CheckPoster item={it} aspect={aspect} watched={isWatched(it)} onClick={() => onOpen(it)} /></PriorityImages>
          </div>
        ))}
      </div>
    </div>
  );
}

type SortKey = BrowseSort;
const SORT_LABELS: Record<SortKey, string> = {
  recent: 'Recently added',
  title: 'Title (A–Z)',
  rating: 'Top rated',
  year: 'Newest first',
  release: 'Release date',
  runtime: 'Longest first',
};
const JUMP_LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];

export default function Movies() {
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [movies, setMovies] = useState<MediaItem[]>([]);
  const [total, setTotal] = useState(0);
  const [genres, setGenres] = useState<string[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);
  const [resume, setResume] = useState<MediaItem[]>([]);
  const [recs, setRecs] = useState<MediaItem[]>([]);
  const [selected, setSelectedState] = useState<MediaItem | null>(null);
  const [playing, setPlaying] = useState<MediaItem | null>(null);
  const { items: similar, setItems: setSimilar, failed: similarFailed, slow: similarSlow, retry: retrySimilar } = useSimilar(selected?.id);
  const [watchedIds, setWatchedIds] = useState<Set<string>>(new Set());
  const [unwatchedIds, setUnwatchedIds] = useState<Set<string>>(new Set());
  // Grid filters live in the URL (Back / refresh restore them); see browse-filters.
  const { filters, setFilters } = useBrowseFilters();
  const { query, genre, sort } = filters;
  const setQuery = (value: string) => setFilters({ query: value });
  const setGenre = (value: string) => setFilters({ genre: value });
  const setSort = (value: SortKey) => setFilters({ sort: value });
  const filterKey = JSON.stringify(browseOpts(filters));
  const filterKeyRef = useRef(filterKey);
  filterKeyRef.current = filterKey;
  // The filters the shown list belongs to, and the ones that could not be loaded.
  const [loadedKey, setLoadedKey] = useState(filterKey);
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [filterAttempt, setFilterAttempt] = useState(0);
  const [moreFailed, setMoreFailed] = useState(false);
  const stale = loadedKey !== filterKey;
  const updateFailed = stale && failedKey === filterKey;
  const { choices: genreChips, noteResult } = useGenreChoices(genres, genre);
  const [myList, setMyList] = useState<MediaItem[]>([]);
  const [visibleCount, setVisibleCount] = useState(50);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();

  // ---- The open detail lives in the URL: /movies?item=<id> ----
  // Opening pushes an entry, so browser/phone Back closes the detail instead of
  // leaving the page, and refresh / a shared link reopen it. Every other search
  // param (the grid filters) passes through untouched. The URL is read LIVE here:
  // a caller may have navigated in this same tick (filterFromDetail drops ?item=
  // together with its filter change, then calls setSelected(null)).
  const itemParam = searchParams.get('item');
  const known = useRef(new Map<string, MediaItem>());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const setSelected = (next: MediaItem | null | ((previous: MediaItem | null) => MediaItem | null)) => {
    if (typeof next === 'function') { setSelectedState(next); return; } // in-place patch, not a navigation
    const params = new URLSearchParams(window.location.search);
    const current = params.get('item');
    setSelectedState(next);
    if (next) {
      known.current.set(next.id, next);
      if (current === next.id) return;
      params.set('item', next.id);
      // Another title from inside the open detail swaps in place: Close stays one step back.
      navigate({ search: params.toString() }, current ? { replace: true, state: location.state } : { state: { aerieDetail: true } });
    } else if (current) {
      // We pushed the entry → pop it; a pasted/refreshed link has nothing of ours behind it.
      if ((window.history.state as { usr?: { aerieDetail?: boolean } } | null)?.usr?.aerieDetail) navigate(-1);
      else { params.delete('item'); navigate({ search: params.toString() }, { replace: true }); }
    }
  };
  useEffect(() => {
    if (!itemParam) { setSelectedState(null); return; }
    if (selectedRef.current?.id === itemParam) return;
    const cached = known.current.get(itemParam);
    if (cached) { setSelectedState(cached); return; }
    let alive = true;
    const dropParam = () => {
      const params = new URLSearchParams(window.location.search);
      params.delete('item');
      navigate({ search: params.toString() }, { replace: true });
    };
    api.media.item(itemParam)
      .then(it => {
        if (!alive || !it) return;
        // Episodes/shows belong to the TV page, which opens them in series context.
        if (it.type === 'Series' || it.type === 'Season' || it.type === 'Episode') navigate(`/tv?item=${encodeURIComponent(it.id)}`, { replace: true });
        else setSelectedState(it);
      })
      .catch(() => { if (alive) { toast('Could not open that title', 'error'); dropParam(); } });
    return () => { alive = false; };
  }, [itemParam]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true); setLoadError(null);
      try {
        const status = await api.media.status();
        if (cancelled) return;
        if (!status?.configured) {
          setConfigured(false);
          setLoading(false);
          return;
        }
        setConfigured(true);
        api.media.favorites(40).then(list => { if (!cancelled) setMyList(list.filter(m => m.type === 'Movie')); }).catch(() => {});
        const [mv, rv, rec] = await Promise.all([
          // A restored/deep-linked URL may already carry filters (e.g. ?person= from search).
          api.media.moviesPage(0, 50, browseOpts(filters)),
          api.media.resumeVideo().catch(() => [] as MediaItem[]),
          api.media.recommendations().catch(() => ({ nextUp: [], suggestions: [], recentlyAdded: [] })),
        ]);
        if (cancelled) return;
        if (filterKeyRef.current === filterKey) { // else the filter effect loads the newer choice
          setMovies(mv.items || []);
          setTotal(mv.total || 0);
          setLoadedKey(filterKey);
          noteResult(browseOpts(filters), mv);
        } else setLoadedKey('');
        api.media.genres('movies').then(g => { if (!cancelled) setGenres(g.genres || []); }).catch(() => {});
        // Episodes and home videos continue on their own pages; here they would open as if they were a film.
        const resumeMovies = (rv || []).filter(r => r.type === 'Movie');
        setResume(resumeMovies);
        // Recommendations, restricted to movies for this page.
        const resumeIds = new Set(resumeMovies.map(r => r.id));
        setRecs((rec?.suggestions || []).filter(s => s.type === 'Movie' && !resumeIds.has(s.id)).slice(0, 18));
      } catch (e: any) {
        if (!cancelled) {
          setLoadError(e instanceof TypeError ? 'No connection. Check your internet and try again.' : e?.message || 'Please try again.');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [loadAttempt]);
  useEffect(() => {
    if (!loadError && !updateFailed) return;
    const retry = () => loadError ? setLoadAttempt(n => n + 1) : setFilterAttempt(n => n + 1);
    window.addEventListener('online', retry);
    return () => window.removeEventListener('online', retry);
  }, [loadError, updateFailed]);

  // The cached items predate playback: patch them with the player's final
  // position so "Play" again resumes (and reads "Resume") without a refetch.
  const closePlayer = (progress?: PlaybackCloseProgress) => {
    const closed = playing;
    setPlaying(null);
    if (!progress) return;
    setSelected(prev => prev ? withPlaybackProgress(prev, progress) : prev);
    setMovies(prev => patchPlaybackProgress(prev, progress));
    setRecs(prev => patchPlaybackProgress(prev, progress));
    setMyList(prev => patchPlaybackProgress(prev, progress));
    setRecentServer(prev => prev && patchPlaybackProgress(prev, progress));
    setSimilar(prev => prev ? patchPlaybackProgress(prev, progress) : prev);
    setResume(prev => patchResumeRail(prev, closed, progress));
    // Watched to the end counts, whatever was marked by hand before.
    if (closed && withPlaybackProgress(closed, progress).played) {
      setWatchedIds(prev => new Set(prev).add(progress.itemId));
      setUnwatchedIds(prev => { const s = new Set(prev); s.delete(progress.itemId); return s; });
    }
  };

  const isWatched = (item: MediaItem) => {
    if (unwatchedIds.has(item.id)) return false;
    if (watchedIds.has(item.id)) return true;
    return item.playedPct === 100;
  };

  const toggleWatched = async (item: MediaItem) => {
    const next = !isWatched(item);
    setWatchedIds(prev => { const s = new Set(prev); next ? s.add(item.id) : s.delete(item.id); return s; });
    setUnwatchedIds(prev => { const s = new Set(prev); next ? s.delete(item.id) : s.add(item.id); return s; });
    try {
      await api.media.setPlayed(item.id, next, item.runtimeTicks);
      // The server drops the saved position too: no "Resume" at 40% on a film that is marked.
      const marked = (m: MediaItem) => m.id === item.id ? { ...m, positionTicks: 0, progressPct: next ? 100 : 0, playedPct: next ? 100 : 0, played: next } : m;
      setSelected(prev => prev && marked(prev));
      setMovies(prev => prev.map(marked)); setRecs(prev => prev.map(marked)); setMyList(prev => prev.map(marked));
      setRecentServer(prev => prev && prev.map(marked)); setSimilar(prev => prev && prev.map(marked));
      setResume(prev => prev.filter(m => m.id !== item.id));
      toast(next ? 'Marked as watched' : 'Marked as unwatched', 'success', item.name);
    } catch (e: any) {
      // revert on failure
      setWatchedIds(prev => { const s = new Set(prev); next ? s.delete(item.id) : s.add(item.id); return s; });
      setUnwatchedIds(prev => { const s = new Set(prev); next ? s.add(item.id) : s.delete(item.id); return s; });
      toast('Could not update', 'error', e?.message);
    }
  };

  // Newest by date added, independent of how the grid below is sorted.
  const [recentServer, setRecentServer] = useState<MediaItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    api.media.recent('movies').then(r => { if (alive) setRecentServer(r); }).catch(() => { if (alive) setRecentServer([]); });
    return () => { alive = false; };
  }, []);
  const recentlyAdded = useMemo(() => (recentServer && recentServer.length ? recentServer : movies.slice(0, 18)), [recentServer, movies]);

  const genreRails = useMemo(() => {
    const map = new Map<string, MediaItem[]>();
    for (const m of movies.slice(0, 50)) { // the first page only: the rails must not reshuffle while the grid below loads more
      for (const g of m.genres || []) {
        if (!map.has(g)) map.set(g, []);
        map.get(g)!.push(m);
      }
    }
    return Array.from(map.entries())
      .filter(([, list]) => list.length >= 3)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 4)
      .map(([genre, list]) => ({ genre, list: list.slice(0, 18) }));
  }, [movies]);

  const filtering = isFiltering(filters) && (query.trim() !== '' || isFiltering({ ...filters, query: '' }));

  const filtered = movies;

  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) { firstFilter.current = false; return; }
    let alive = true;
    // The toolbar is sticky, so a filter can be picked deep in the grid: show the new list from its start.
    const scroller = document.getElementById('main-content');
    if (scroller?.scrollTop) scroller.scrollTop = 0;
    setFailedKey(null); setMoreFailed(false);
    if (loadedKey === filterKey) return; // typed and undone: the list on screen is the right one
    const timer = setTimeout(() => {
      api.media.moviesPage(0, 50, browseOpts(filters)).then(page => {
        if (!alive) return;
        setMovies(page.items); setTotal(page.total); setVisibleCount(page.items.length); setLoadedKey(filterKey);
        noteResult(browseOpts(filters), page);
      }).catch(() => { if (alive) setFailedKey(filterKey); });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [filterKey, filterAttempt]);

  // Rejects when the page could not be loaded: every caller handles that.
  const loadMore = async () => {
    if (loadingMore || stale || movies.length >= total) return;
    setLoadingMore(true); setMoreFailed(false);
    try {
      const page = await api.media.moviesPage(movies.length, 50, browseOpts(filters));
      if (filterKeyRef.current !== filterKey) return; // belongs to the previous filters
      setMovies(prev => [...prev, ...page.items.filter(x => !prev.some(p => p.id === x.id))]);
      setTotal(page.total); setVisibleCount(n => n + page.items.length);
    } catch (e) {
      if (filterKeyRef.current === filterKey) setMoreFailed(true);
      throw e;
    } finally { setLoadingMore(false); }
  };
  const tryLoadMore = () => { loadMore().catch(() => { /* the button says so */ }); };
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || moreFailed || movies.length >= total || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) tryLoadMore();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [movies.length, total, loadingMore, moreFailed, stale, filterKey]);

  // ---- Rich detail (cast, studios, trailer, versions, box set, My list) ----
  const detail = useMediaDetail(selected?.id);
  // Another title in the open detail ("More like this" sits at the very bottom) starts at its own top.
  const detailRef = useRef<HTMLDivElement>(null);
  const shownId = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const swapped = !!shownId.current && !!selected && shownId.current !== selected.id;
    shownId.current = selected?.id;
    if (!swapped) return;
    if (detailRef.current?.parentElement) detailRef.current.parentElement.scrollTop = 0;
    detailRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
  }, [selected?.id]);
  // A chip / cast click answers "show me more of this": leave the detail and
  // filter the grid in ONE navigation (also dropping a lingering ?item=).
  const filterFromDetail = (patch: Parameters<typeof setFilters>[0]) => {
    setFilters({ query: '', letter: '', ...patch }, ['item']);
    setSelected(null);
    document.getElementById('main-content')?.scrollTo?.({ top: 0 });
  };
  const onFavoriteChange = (item: MediaItem, favorite: boolean) => {
    setMyList(prev => favorite ? [item, ...prev.filter(m => m.id !== item.id)] : prev.filter(m => m.id !== item.id));
    // While the grid IS "My list", a removal must leave it too.
    if (filters.mine && !favorite && movies.some(m => m.id === item.id)) {
      setMovies(prev => prev.filter(m => m.id !== item.id)); setTotal(n => Math.max(0, n - 1));
      noteResult(browseOpts(filters), { items: movies.filter(m => m.id !== item.id), total: total - 1 });
    }
  };

  const hero = useMemo<MediaItem | null>(() => {
    const withBackdrop = (arr: MediaItem[]) => arr.find(m => m.backdropUrl || m.posterUrl);
    return withBackdrop(resume) || withBackdrop(movies) || movies[0] || null;
  }, [resume, movies]);

  // Back from another page: reload as many pages as were showing, then the scroll position.
  useScrollRestore({ ready: !loading && !loadError, count: movies.length, canLoadMore: movies.length < total, busy: loadingMore || stale, loadMore });

  if (loading) return <MediaPageSkeleton title="Movies" icon={<Icon.Movie size={22} />} />;
  if (loadError) return <div className="card p-6" role="alert"><h1 className="section-title">Could not load movies</h1><p className="muted my-3">{loadError}</p><button className="btn-primary" onClick={() => setLoadAttempt(n => n + 1)}>Retry</button></div>;

  if (!configured || (!filtering && !stale && total === 0)) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Movies" subtitle="Your cinematic library" icon={<NavIcon.Movie size={26} />} />
        <EmptyState
          icon={<Icon.Movie size={30} />}
          title={configured ? 'No movies found' : 'Movies engine not connected'}
          subtitle={configured ? 'Add movies to your library, or request new titles to be added automatically.' : 'An administrator can connect the media server under Integrations.'}
          action={<Link to="/requests" className="btn-primary gap-2"><Icon.Plus size={18} /> Request a movie</Link>}
        />
      </div>
    );
  }

  const heroBg = hero?.backdropUrl || hero?.posterUrl;

  // ---- Search / filter toolbar (MediaToolbar: same place on every media page) ----
  const controls = (
    <>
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
        <button type="button" aria-label="Unwatched only" aria-pressed={filters.unwatched} onClick={() => setFilters({ unwatched: !filters.unwatched })}
          className={cx('gap-2 whitespace-nowrap', filters.unwatched ? 'btn-primary' : 'btn-secondary')} title="Only movies you have not watched">
          <Icon.Eye size={16} /> <span className="hidden sm:inline">Unwatched</span>
        </button>
        <button type="button" aria-label="My list only" aria-pressed={filters.mine} onClick={() => setFilters({ mine: !filters.mine })}
          className={cx('gap-2 whitespace-nowrap', filters.mine ? 'btn-primary' : 'btn-secondary')} title="Only titles on My list">
          <Icon.Heart size={16} /> <span className="hidden sm:inline">My list</span>
        </button>
    </>
  );
  const below = (
    <>
      {(filters.person || filters.studio || filters.year) && (
        <div className="flex flex-wrap gap-2">
          {([
            filters.person ? ['person', `With: ${filters.personName || 'this person'}`, { person: '', personName: '' }] : null,
            filters.studio ? ['studio', `Studio: ${filters.studioName || 'selected'}`, { studio: '', studioName: '' }] : null,
            filters.year ? ['year', `Year: ${filters.year}`, { year: '' }] : null,
          ].filter(Boolean) as [string, string, Parameters<typeof setFilters>[0]][]).map(([key, text, clear]) => (
            <span key={key} className="chip !bg-brand-500/20 !text-brand-100 !border-brand-500/30 gap-1.5 !pr-1">
              {text}
              <button type="button" className="icon-btn !w-8 !h-8 -my-1.5" aria-label={`Remove filter ${text}`} onClick={() => setFilters(clear)}><Icon.Close size={12} /></button>
            </span>
          ))}
        </div>
      )}

      {sort === 'title' && (
        <div className="flex gap-1 overflow-x-auto py-2 -mt-2 -mb-1 -mx-2 px-2 scroll-px-2" role="group" aria-label="Jump to letter">
          {JUMP_LETTERS.map(l => (
            <button key={l} type="button" aria-pressed={filters.letter === l} onClick={() => setFilters({ letter: filters.letter === l ? '' : l })}
              className={cx('shrink-0 w-9 h-9 sm:w-7 sm:h-7 rounded-lg text-xs font-semibold transition-colors', filters.letter === l ? 'bg-white text-ink-950' : 'text-slate-400 hover:bg-ink-700 hover:text-white')}
            >{l}</button>
          ))}
        </div>
      )}

      {genreChips.length > 0 && (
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
      )}
    </>
  );

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Movies"
        subtitle={total && !updateFailed ? `${total} movie${total === 1 ? '' : 's'}${filtering ? ' match' : ' in your library'}` : 'Your cinematic library'}
        icon={<NavIcon.Movie size={26} />}
        actions={
          <Link to="/requests" className="btn-primary gap-2 whitespace-nowrap">
            <Icon.Plus size={16} /> <span className="hidden sm:inline">Request more</span><span className="sm:hidden">Request</span>
          </Link>
        }
      />
      <MediaToolbar query={query} onQuery={setQuery} placeholder="Search movies…" controls={controls} below={below} />

      {/* ---- Rails (hidden while filtering) ---- */}
      {!filtering && (
        <>
          {resume.length > 0 && <PosterRail title="Continue watching" items={resume} aspect="landscape" isWatched={isWatched} onOpen={setSelected} eager={5} />}
          {myList.length > 0 && <PosterRail title="My list" items={myList} aspect="portrait" isWatched={isWatched} onOpen={setSelected} />}
          {recs.length > 0 && <PosterRail title="Recommended for you" subtitle="Picked from what you love" items={recs} aspect="portrait" isWatched={isWatched} onOpen={setSelected} eager={resume.length ? 0 : 8} />}
          <PosterRail title="Recently added" items={recentlyAdded} aspect="portrait" isWatched={isWatched} onOpen={setSelected} />
          {genreRails.map(({ genre, list }) => (
            <PosterRail key={genre} title={genre} items={list} aspect="portrait" isWatched={isWatched} onOpen={setSelected} />
          ))}
        </>
      )}

      {/* ---- Full library grid ---- */}
      <div className="mt-4">
        <SectionHead title={filtering ? 'Results' : 'All movies'} count={total && !updateFailed ? `${total} title${total === 1 ? '' : 's'}` : undefined} className="mb-4" />
        {updateFailed ? (
          <div className="card p-6" role="alert">
            <p className="text-slate-200 mb-3">Could not load these movies. Check your connection and try again.</p>
            <button type="button" className="btn-primary" onClick={() => setFilterAttempt(n => n + 1)}>Try again</button>
          </div>
        ) : filtered.length === 0 && stale ? (
          <div className="grid place-items-center py-20" role="status" aria-label="Loading movies"><Spinner size={26} /></div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Icon.Search size={28} />}
            title={filters.mine ? 'Nothing on your list here' : 'No matches'}
            subtitle={filters.mine ? 'Add a movie with the heart button in its details, or turn off "My list" to see everything.' : 'No movies match your filters. Try a different search, or request the title to be added.'}
            action={(
              <div className="flex flex-wrap justify-center gap-3">
                {!filters.mine && <Link to="/requests" className="btn-primary gap-2"><Icon.Plus size={18} /> Request it</Link>}
                <button type="button" className="btn-secondary" onClick={() => setFilters({ ...DEFAULT_FILTERS, sort })}>Show all movies</button>
              </div>
            )}
          />
        ) : (
          <>
            <div aria-busy={stale} className={cx('transition-opacity', stale && 'opacity-50', 'grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-8 gap-3 sm:gap-4')}>
              {filtered.slice(0, visibleCount).map(m => <CheckPoster key={m.id} item={m} aspect="portrait" watched={isWatched(m)} onClick={() => setSelected(m)} />)}
            </div>
            {moreFailed && <p className="muted text-sm text-center mt-6" role="alert">Could not load more movies.</p>}
            {movies.length < total && !stale && (
              <button ref={loadMoreRef} type="button" onClick={tryLoadMore} disabled={loadingMore}
                className={cx('btn-secondary flex w-fit mx-auto', moreFailed ? 'mt-3' : 'mt-6')}>
                {loadingMore ? 'Loading…' : moreFailed ? 'Try again' : 'Show more'} <span className="muted text-xs">({total - movies.length} remaining)</span>
              </button>
            )}
          </>
        )}
      </div>

      {/* ---- Detail modal ---- */}
      {/* backCloses off: this detail is already in the URL (?item=), so Back closes it through the router. */}
      <Modal open={!!selected} onClose={() => setSelected(null)} size="xl" motion="fade" bleed ariaLabel={selected?.name || 'Movie details'} backCloses={false}>
        {selected && (
          <div ref={detailRef} className="-m-5 w-[calc(100vw-2rem)] sm:w-auto overflow-x-hidden">
            <div className="relative h-52 sm:h-72 overflow-hidden rounded-t-2xl">
              {(selected.backdropUrl || selected.posterUrl)
                ? <img src={selected.backdropUrl || selected.posterUrl} srcSet={imageSrcSet(selected.backdropUrl || selected.posterUrl, [640, 960, 1280])} sizes="(max-width: 640px) 100vw, 896px" alt="" decoding="async" className="w-full h-full object-cover" />
                : <div className="w-full h-full bg-ink-700" />}
              <button
                className="absolute top-3 right-3 icon-btn !w-11 !h-11 bg-ink-950 text-white"
                onClick={() => setSelected(null)}
                aria-label="Close"
              ><Icon.Close size={18} /></button>
            </div>
            <div className="px-5 sm:px-8 pb-7 -mt-20 sm:-mt-24 relative flex flex-col sm:flex-row gap-5 sm:gap-6">
              <div className="w-28 sm:w-44 shrink-0 self-start rounded-xl overflow-hidden ring-[5px] ring-ink-850 bg-ink-700 aspect-[2/3]">
                {(selected.posterUrl || selected.thumbUrl)
                  ? <img src={selected.posterUrl || selected.thumbUrl} srcSet={imageSrcSet(selected.posterUrl || selected.thumbUrl, [240, 480])} sizes="(max-width: 640px) 112px, 176px" alt={`${selected.name} poster`} decoding="async" className="block w-full h-full object-cover" />
                  : <div className="w-full h-full grid place-items-center text-slate-600"><Icon.Movie size={32} /></div>}
              </div>
              {/* Phones: Play/Resume comes right under the title (CSS order), like the
                  series detail — it used to sit below the overview, off-screen. */}
              <div className="flex-1 min-w-0 sm:pt-28 flex flex-col">
                <h2 className="order-1 sm:order-none text-3xl sm:text-[2.625rem] leading-[1.08] font-bold text-white">{selected.name}</h2>
                <div className="order-2 sm:order-none flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-sm text-slate-300">
                  {selected.year && <span>{selected.year}</span>}
                  {selected.runtimeMinutes ? <><span className="text-slate-600">•</span><span>{runtimeLabel(selected.runtimeMinutes)}</span></> : null}
                  {selected.communityRating ? <><span className="text-slate-600">•</span><span className="inline-flex items-center gap-1.5 font-bold text-white"><Icon.Star size={13} filled /> {selected.communityRating.toFixed(1)}</span></> : null}
                </div>
                <div className="order-4 sm:order-none">
                  <ClickableChips genres={selected.genres} year={selected.year} studios={detail?.studios}
                    onGenre={g => filterFromDetail({ genre: g })} onYear={y => filterFromDetail({ year: y })}
                    onStudio={s => filterFromDetail({ studio: s.id, studioName: s.name })} />
                  <MediaFacts detail={detail} onPerson={p => filterFromDetail({ person: p.id, personName: p.name })}
                    onStudio={s => filterFromDetail({ studio: s.id, studioName: s.name })} />
                </div>
                {selected.overview && <p className="order-4 sm:order-none text-slate-300 mt-4 leading-relaxed text-sm max-w-2xl">{selected.overview}</p>}
                {typeof selected.progressPct === 'number' && selected.progressPct > 0 && selected.progressPct < 99 && (
                  <div className="order-3 sm:order-none mt-3 sm:mt-4 max-w-xs">
                    <div className="flex justify-between text-xs muted mb-1"><span>Watched</span><span>{Math.round(selected.progressPct)}%</span></div>
                    <div className="h-[5px] rounded-full bg-ink-600 overflow-hidden"><div className="h-full bg-brand-500" style={{ width: `${selected.progressPct}%` }} /></div>
                  </div>
                )}
                <div className="order-3 sm:order-none flex flex-wrap gap-3 mt-4 sm:mt-6">
                  <button className="btn-primary !px-6 !py-3 text-base gap-2" onClick={() => setPlaying(selected)}>
                    <Icon.Play size={20} /> {typeof selected.progressPct === 'number' && selected.progressPct > 0 && selected.progressPct < 99 ? 'Resume' : 'Play'}
                  </button>
                  {typeof selected.progressPct === 'number' && selected.progressPct > 0 && selected.progressPct < 99 && (
                    <button className="btn-secondary !px-5 !py-3 gap-2" onClick={() => setPlaying({ ...selected, positionTicks: 0, progressPct: 0, _fromStart: true } as typeof selected)}>
                      <Icon.Refresh size={18} /> From beginning
                    </button>
                  )}
                  <button
                    className={cx('!px-5 !py-3 gap-2', isWatched(selected) ? 'btn-secondary !text-brand-400 !border-brand-500' : 'btn-secondary')}
                    onClick={() => toggleWatched(selected)}
                  >
                    <Icon.Check size={18} /> {isWatched(selected) ? 'Watched' : 'Mark watched'}
                  </button>
                  <FavoriteButton itemId={selected.id} favorite={detail?.favorite} className="!px-5 !py-3" onChange={fav => onFavoriteChange(selected, fav)} />
                  {/* Phones close with the X on the artwork (or Back); this would just push Play down. */}
                  <button className="btn-secondary !px-5 !py-3 hidden sm:inline-flex" onClick={() => setSelected(null)}>Close</button>
                </div>
              </div>
            </div>

            <CastRail people={detail?.people || []} onPerson={p => filterFromDetail({ person: p.id, personName: p.name })} />
            <CollectionRail collection={detail?.collection} currentId={selected.id} isWatched={isWatched} onOpen={setSelected} />

            <SimilarRail items={similar} failed={similarFailed} slow={similarSlow} onRetry={retrySimilar} className="px-5 sm:px-8 pb-8"
              renderItem={s => <CheckPoster item={s} aspect="portrait" watched={isWatched(s)} onClick={() => setSelected(s)} />} />
          </div>
        )}
      </Modal>

      {/* ---- Fullscreen player ---- */}
      {playing && <VideoPlayer item={playing} onClose={closePlayer} />}
    </div>
  );
}
