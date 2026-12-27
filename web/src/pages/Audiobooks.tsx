import { useSearchParams, Link } from 'react-router-dom';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useScrollRestore } from '../lib/scroll-restore';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatDuration } from '../lib/utils';
import { usePlayer, toast } from '../lib/store';
import { PageLoader, EmptyState, PageHeader, Modal, ProgressBar, Badge, Spinner } from '../components/ui';
import { VaseArt, hasVaseArt } from '../components/VaseArt';
import { MediaPageSkeleton, MediaToolbar, SectionHead } from '../components/MediaLayout';
import type { Book, BookSeries, Chapter } from '../lib/model';
import { imageSrcSet } from '../lib/images';
import { bookIdOf, playBook, skipSeconds } from '../lib/book-playback';
import { PriorityImages, useImagePriority } from '../lib/image-priority';

import { useSleepTimer as useSleep } from '../lib/sleep-timer';
const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];
const SLEEP_OPTIONS = [15, 30, 45, 60];

// Human "3h 12m left" phrasing for a remaining duration in seconds.
function timeLeft(sec?: number): string {
  if (!sec || sec < 0) return '';
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  if (h && m) return `${h}h ${m}m left`;
  if (h) return `${h}h left`;
  if (m) return `${m}m left`;
  return 'almost done';
}

function remainingSec(book: Book): number | undefined {
  return book.durationSec && book.currentTimeSec != null
    ? Math.max(0, book.durationSec - book.currentTimeSec) : undefined;
}

function coverSrc(book: Book): string | null {
  return book.coverUrl ? api.books.coverUrl(book.coverUrl) : null;
}

// Audiobookshelf/Jellyfin seed placeholder authors like "_auto-import" for books
// that were imported without metadata. Treat empty names and any leading-underscore
// system name as "unknown" so the raw placeholder never surfaces in the UI.
function authorName(book: Book): string {
  const a = (book.author || '').trim();
  return !a || a.startsWith('_') ? 'Unknown author' : a;
}

/** The same rule as the search on the server, so this row never shows a book that the results say does not exist. */
export function bookMatches(book: Book, query: string): boolean {
  const q = query.trim().toLowerCase();
  return [book.title, book.author, book.series].some(text => (text || '').toLowerCase().includes(q));
}

// Long-form speed is owned by the account-scoped global player, which applies it
// to the audio element and keeps it across files.
const applySpeed = (next: number) => usePlayer.getState().setPlaybackRate(next);

/** Play a book and say so, but only once it really started. */
async function startBook(book: Book, message: string) {
  if (await playBook(book)) toast(message, 'success', book.title);
}

// Session sleep timer is shared with the global player (lib/sleep-timer).

// Covers that 404'd once are remembered so the many places the same book renders
// (grid card, continue tile, detail modal) don't each re-request and spam the console.
const failedCovers = new Set<string>();

function Cover({ book, className, iconSize = 26 }: { book: Book; className?: string; iconSize?: number }) {
  const src = coverSrc(book);
  const [failed, setFailed] = useState(() => (src ? failedCovers.has(src) : false));
  // Reset (from the shared failure cache) if the cover source changes (e.g. tile reused).
  useEffect(() => { setFailed(src ? failedCovers.has(src) : false); }, [src]);
  const priority = useImagePriority();
  return (
    <div className={cx('relative overflow-hidden bg-ink-700', className)}>
      {src && !failed ? (
        <img
          src={src}
          srcSet={imageSrcSet(src, [240, 480])}
          sizes="(max-width: 640px) 46vw, (max-width: 1280px) 24vw, 180px"
          {...priority}
          decoding="async"
          onError={() => { failedCovers.add(src); setFailed(true); }}
          className="w-full h-full object-cover"
        />
      ) : hasVaseArt('bookCover') ? <VaseArt name="bookCover" className="w-full h-full object-cover" /> : (
        <div className="w-full h-full grid place-items-center text-slate-600">
          <Icon.Book size={iconSize} />
        </div>
      )}
    </div>
  );
}

// The cards hold their own Play button, so they cannot be <button>s: button semantics
// on the wrapper instead. Keys only count on the card itself, not on the button inside.
function cardButtonProps(onOpen: () => void, label: string) {
  return {
    role: 'button' as const,
    tabIndex: 0,
    'aria-label': label,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
      event.preventDefault();
      onOpen();
    },
  };
}

function BookCard({ book, number, onOpen }: { book: Book; number?: number; onOpen: () => void }) {
  const pct = book.progressPct || 0;
  return (
    <div className="tile group cursor-pointer" onClick={onOpen} {...cardButtonProps(onOpen, `${book.title}, details`)}>
      <div className="tile-art relative rounded-xl overflow-hidden bg-ink-700 aspect-[2/3]">
        <Cover book={book} className="w-full h-full" iconSize={34} />
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 sm:group-hover:opacity-100 transition-opacity" />
        <button
          onClick={(e) => { e.stopPropagation(); void startBook(book, pct > 0 && pct < 100 ? 'Resuming' : 'Now playing'); }}
          className="play-btn absolute bottom-3 right-3 w-11 h-11 opacity-100 translate-y-0 sm:opacity-0 sm:translate-y-2 sm:group-hover:translate-y-0 sm:group-hover:opacity-100 sm:group-focus-within:translate-y-0 sm:group-focus-within:opacity-100 transition-all"
          aria-label={pct > 0 && pct < 100 ? 'Resume' : 'Play'}
        >
          <Icon.Play size={18} />
        </button>
        {(pct >= 100 || number != null) && (
          <div className="absolute top-2 left-2 flex items-center gap-1 pointer-events-none">
            {number != null && <span className="rounded bg-ink-950 px-2 py-0.5 text-xs font-bold text-white">#{number}</span>}
            {pct >= 100 && <span className="flex rounded bg-ink-950"><Badge color="green">Finished</Badge></span>}
          </div>
        )}
        {pct > 0 && pct < 100 && (
          <div className="absolute bottom-0 inset-x-0 h-[5px] bg-ink-950/85">
            <div className="h-full bg-brand-500" style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <div className="mt-2.5 px-0.5">
        <p className="text-sm font-semibold text-white truncate">{book.title}</p>
        <p className="text-xs muted truncate">{authorName(book)}</p>
      </div>
    </div>
  );
}

function ContinueTile({ book, onOpen }: { book: Book; onOpen: () => void }) {
  const pct = book.progressPct || 0;
  const remaining = remainingSec(book);
  return (
    <div className="group w-[270px] sm:w-[300px] shrink-0 card card-hover p-3 flex gap-3.5 cursor-pointer" onClick={onOpen} {...cardButtonProps(onOpen, `${book.title}, details`)}>
      <div className="relative w-16 h-24 shrink-0">
        <Cover book={book} className="w-full h-full rounded-xl" iconSize={20} />
        <div className="absolute bottom-0 inset-x-0 h-[5px] bg-ink-950/85 rounded-b-xl overflow-hidden">
          <div className="h-full bg-brand-500" style={{ width: `${pct}%` }} />
        </div>
      </div>
      <div className="min-w-0 flex-1 flex flex-col">
        <p className="text-sm font-semibold text-white truncate">{book.title}</p>
        <p className="text-xs muted truncate">{authorName(book)}</p>
        {book.narrator && <p className="text-[11px] text-slate-500 truncate mt-0.5">Read by {book.narrator}</p>}
        <div className="mt-auto pt-2">
          <div className="flex items-center justify-between text-[11px] mb-1">
            <span className="font-semibold text-brand-400 tabular-nums">{Math.round(pct)}%</span>
            {remaining != null && <span className="text-slate-500">{timeLeft(remaining)}</span>}
          </div>
          <ProgressBar value={pct} />
        </div>
      </div>
      <button
        onClick={(e) => { e.stopPropagation(); void startBook(book, 'Resuming'); }}
        className="play-btn self-center w-10 h-10 shrink-0"
        aria-label="Resume"
      >
        <Icon.Play size={16} />
      </button>
    </div>
  );
}

// "Discworld #12" → "Discworld": the sequence suffix would match only this one book.
function seriesQuery(series: string): string {
  return series.replace(/\s*#\s*[\d.,\s-]+$/, '').trim() || series.trim();
}

function BookDetail({ book, onClose, onSearch }: { book: Book; onClose: () => void; onSearch?: (value: string) => void }) {
  const [detail, setDetail] = useState<(Book & { chapters: Chapter[]; overview?: string }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const speed = usePlayer((s) => s.playbackRate);
  const sleep = useSleep();

  // Reactive slices of the global player so we can reflect the current chapter.
  const curId = usePlayer((s) => s.current?.id);
  const curTime = usePlayer((s) => s.currentTime);
  const curTimelineOffset = usePlayer((s) => s.current?.timelineOffsetSec || 0);
  const playing = usePlayer((s) => s.playing);
  const isActive = bookIdOf(curId) === book.id;

  useEffect(() => {
    let alive = true;
    setLoading(true); setFailed(false);
    api.books.item(book.id)
      .then((d) => { if (alive) setDetail(d); })
      .catch(() => { if (alive) { setDetail(null); setFailed(true); toast('Could not load details', 'error'); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [book.id, attempt]);

  const chapters = detail?.chapters || [];
  const overview = detail?.overview;
  // The list on the page can be hours old; the details carry the place saved last.
  const saved: Book = detail?.id === book.id ? detail : book;
  const pct = saved.progressPct || 0;

  const placeSec = isActive ? curTime + curTimelineOffset : pct > 0 && pct < 100 ? saved.currentTimeSec : undefined;
  const activeIdx = placeSec == null ? -1 : chapters.findIndex((c) => placeSec >= c.start && placeSec < (c.end || Infinity));

  // A long chapter list opens at the chapter the listener is in.
  const chapterList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = chapterList.current, row = list?.children[activeIdx] as HTMLElement | undefined;
    if (list && row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - row.offsetHeight;
  }, [detail, loading]); // eslint-disable-line react-hooks/exhaustive-deps

  const setSpeedFn = (s: number) => { applySpeed(s); if (isActive) toast(`Speed ${s}×`, 'info'); };

  const mainAction = () => {
    if (isActive) { usePlayer.getState().toggle(); return; }
    const resuming = pct > 0 && pct < 100;
    void startBook(book, resuming ? 'Resuming' : 'Now playing');
  };
  const mainLabel = isActive ? (playing ? 'Pause' : 'Resume') : (pct > 0 && pct < 100 ? 'Resume' : 'Play');

  return (
    <Modal open onClose={onClose} title="" size="lg" ariaLabel={book.title || 'Audiobook details'}>
      <div className="animate-scale-in relative flex flex-col max-h-[88vh] sm:max-h-[80vh] -m-1 w-[calc(100vw-5rem)] max-w-full sm:w-auto">
        {/* Close pinned to the non-scrolling shell so it is always reachable, even on mobile. */}
        <button
          onClick={onClose}
          className="absolute top-1 right-1 z-20 icon-btn bg-ink-950 text-white"
          aria-label="Close"
        >
          <Icon.Close size={18} />
        </button>

        <div className="overflow-y-auto overflow-x-hidden p-1">
        <div className="flex flex-col sm:flex-row gap-6">
          <div className="shrink-0 mx-auto sm:mx-0">
            <Cover book={book} className="w-36 h-56 sm:w-40 sm:h-60 rounded-xl" iconSize={40} />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-2xl sm:text-3xl leading-tight font-bold text-white pr-8">{book.title}</h2>
            {/* Author / series click through to the library search for that value. */}
            {onSearch && authorName(book) !== 'Unknown author'
              ? <button type="button" className="text-slate-300 hover:text-white hover:underline underline-offset-2 mt-1 text-left" onClick={() => onSearch(authorName(book))} title={`Show books by ${authorName(book)}`}>{authorName(book)}</button>
              : <p className="text-slate-300 mt-1">{authorName(book)}</p>}
            <div className="flex flex-wrap gap-2 mt-3">
              {book.series && (onSearch
                ? <button type="button" className="chip transition-colors" onClick={() => onSearch(seriesQuery(book.series!))} title={`Show the ${seriesQuery(book.series)} series`}><Icon.Book size={13} className="mr-1" />{book.series}</button>
                : <span className="chip"><Icon.Book size={13} className="mr-1" />{book.series}</span>)}
              {book.narrator && <span className="chip"><Icon.Volume size={13} className="mr-1" />{book.narrator}</span>}
              {book.durationSec ? <span className="chip"><Icon.Clock size={13} className="mr-1" />{formatDuration(book.durationSec)}</span> : null}
              {(book.numChapters || chapters.length) ? <span className="chip">{book.numChapters || chapters.length} chapters</span> : null}
            </div>

            {pct > 0 && pct < 100 && !isActive && (
              <div className="mt-4">
                <div className="flex justify-between text-xs muted mb-1">
                  <span>{Math.round(pct)}% complete</span>
                  {remainingSec(saved) != null && <span>{timeLeft(remainingSec(saved))}</span>}
                </div>
                <ProgressBar value={pct} />
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2 mt-5">
              <button className="btn-primary min-h-[44px]" onClick={mainAction}>
                {isActive && playing ? <Icon.Pause size={16} className="mr-1.5" /> : <Icon.Play size={16} className="mr-1.5" />}
                {mainLabel}
              </button>

              {isActive && (
                <div className="flex items-center gap-1.5">
                  <button onClick={() => skipSeconds(-15)} className="w-11 h-11 rounded-xl border border-edge grid place-items-center text-white transition-colors hover:bg-ink-700" aria-label="Back 15 seconds">
                    <span className="text-xs font-bold tabular-nums">−15</span>
                  </button>
                  <button onClick={() => skipSeconds(30)} className="w-11 h-11 rounded-xl border border-edge grid place-items-center text-white transition-colors hover:bg-ink-700" aria-label="Forward 30 seconds">
                    <span className="text-xs font-bold tabular-nums">+30</span>
                  </button>
                </div>
              )}
            </div>

            {/* Playback speed */}
            <div className="mt-4">
              <div className="flex items-center gap-1.5 mb-1.5">
                <Icon.Bolt size={13} className="text-slate-400" />
                <span className="text-xs muted">Speed</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SPEEDS.map((s) => (
                  <button
                    key={s}
                    onClick={() => setSpeedFn(s)}
                    aria-pressed={speed === s}
                    className={cx('min-w-[44px] min-h-[40px] px-2.5 py-2 rounded border text-xs font-semibold transition-colors',
                      speed === s ? 'bg-white text-ink-950 border-white' : 'border-edge text-white hover:bg-ink-700')}
                  >{s}×</button>
                ))}
              </div>
            </div>

            {/* Sleep timer */}
            <div className="mt-4">
              <div className="flex items-center gap-1.5 mb-1.5">
                <Icon.Clock size={13} className="text-slate-400" />
                <span className="text-xs muted">Sleep timer</span>
                {sleep.active && (
                  <span className="text-xs text-brand-400 font-semibold tabular-nums ml-auto">
                    {formatDuration(Math.ceil(sleep.remaining / 1000))} left
                  </span>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SLEEP_OPTIONS.map((m) => (
                  <button
                    key={m}
                    onClick={() => { sleep.set(m); toast(`Sleeping in ${m} min`, 'info'); }}
                    className="min-w-[44px] min-h-[40px] px-2.5 py-2 rounded border border-edge text-xs font-semibold transition-colors text-white hover:bg-ink-700"
                  >{m}m</button>
                ))}
                {sleep.active && (
                  <button
                    onClick={() => { sleep.stop(); toast('Sleep timer off', 'info'); }}
                    className="min-w-[44px] px-3 py-2 rounded border border-brand-500 text-xs font-semibold transition-colors text-brand-400 hover:bg-ink-700"
                  >Off</button>
                )}
              </div>
            </div>
          </div>
        </div>

        {overview && (
          <div className="mt-6">
            <h3 className="section-title mb-2">About</h3>
            <p className="text-sm text-slate-300 leading-relaxed whitespace-pre-line">{overview}</p>
          </div>
        )}

        {/* Not there for a book without chapters: the library list already says so, so nothing shows first. */}
        {(chapters.length > 0 || failed || (loading && !!book.numChapters)) && <div className="mt-6">
          <div className="flex items-center justify-between mb-2">
            <h3 className="section-title">Chapters</h3>
            {chapters.length > 0 && <span className="text-xs muted">{activeIdx >= 0 ? `${activeIdx + 1} of ${chapters.length}` : `${chapters.length} total`}</span>}
          </div>
          {loading ? (
            <div className="py-8 grid place-items-center"><Spinner /></div>
          ) : failed ? (
            <p className="text-sm muted py-4" role="alert">Could not load the chapters.{' '}
              <button type="button" className="text-slate-200 hover:text-white underline underline-offset-2" onClick={() => setAttempt(n => n + 1)}>Try again</button>
            </p>
          ) : (
            <div ref={chapterList} className="max-h-72 overflow-y-auto rounded-xl border border-ink-600 divide-y divide-ink-600">
              {chapters.map((ch, i) => {
                const active = i === activeIdx;
                return (
                  <button
                    key={ch.id ?? i}
                    aria-current={active || undefined}
                    onClick={() => { void playBook(book, ch.start); if (!isActive) onClose(); }}
                    className={cx('w-full flex items-center gap-3 px-4 py-3 transition-colors text-left group',
                      active ? 'bg-ink-700' : 'hover:bg-ink-700')}
                  >
                    {active && isActive ? (
                      <span className="w-6 shrink-0 grid place-items-center" aria-hidden>
                        <span className={cx('flex items-end gap-0.5 h-3.5', playing && 'animate-pulse')}>
                          <i className="w-0.5 h-2 bg-brand-400 rounded-full" />
                          <i className="w-0.5 h-3.5 bg-brand-400 rounded-full" />
                          <i className="w-0.5 h-2.5 bg-brand-400 rounded-full" />
                        </span>
                      </span>
                    ) : (
                      <span className="w-6 text-xs text-slate-500 tabular-nums shrink-0">{i + 1}</span>
                    )}
                    <span className={cx('text-sm truncate flex-1', active ? 'text-brand-400 font-semibold' : 'text-slate-200 group-hover:text-white')}>
                      {ch.title || `Chapter ${i + 1}`}
                    </span>
                    <span className="text-xs muted tabular-nums shrink-0">{formatDuration(ch.start)}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>}
        </div>
      </div>
    </Modal>
  );
}

// ---- series view (the library grouped by series) ----

/** Calls `onVisible` as the marker scrolls near (infinite scroll, like the other library grids). */
function useLoadOnScroll(ref: React.RefObject<HTMLElement>, enabled: boolean, onVisible: () => void, deps: unknown[]) {
  useEffect(() => {
    const node = ref.current;
    if (!node || !enabled || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) onVisible(); }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
}

function SeriesCard({ series, onOpen }: { series: BookSeries; onOpen: () => void }) {
  const first = series.books[0];
  return (
    <div className="tile group cursor-pointer" onClick={onOpen} {...cardButtonProps(onOpen, `${series.name}, ${series.bookCount} ${series.bookCount === 1 ? 'book' : 'books'}`)}>
      <div className="tile-art relative rounded-xl aspect-[2/3]">
        {/* A small stack behind the cover says "several books". */}
        {series.bookCount > 1 && <div className="absolute inset-0 translate-x-1.5 -translate-y-1.5 rounded-xl bg-ink-600 ring-1 ring-ink-950" />}
        {series.bookCount > 2 && <div className="absolute inset-0 translate-x-3 -translate-y-3 rounded-xl bg-ink-700" />}
        <div className="absolute inset-0 rounded-xl overflow-hidden bg-ink-700">
          {first ? <Cover book={first} className="w-full h-full" iconSize={34} /> : <div className="w-full h-full bg-ink-850" />}
          <span className="absolute top-0 right-0 h-6 px-2 flex items-center gap-1 rounded-bl-xl bg-ink-950 text-xs font-semibold text-white">{series.bookCount} {series.bookCount === 1 ? 'book' : 'books'}</span>
        </div>
      </div>
      <div className="mt-2.5 px-0.5">
        <p className="text-sm font-semibold text-white truncate">{series.name}</p>
        <p className="text-xs muted truncate">{series.standalone ? 'Books without a series' : series.author || 'Unknown author'}</p>
      </div>
    </div>
  );
}

function SeriesModal({ series, onClose, onOpenBook }: { series: BookSeries; onClose: () => void; onOpenBook: (b: Book) => void }) {
  const [shown, setShown] = useState(60);
  const moreRef = useRef<HTMLButtonElement>(null);
  useLoadOnScroll(moreRef, series.books.length > shown, () => setShown(n => n + 60), [shown]);
  return (
    <Modal open onClose={onClose} size="xl" title={series.name}>
      <p className="text-sm muted -mt-2 mb-4">
        {series.standalone ? 'Books without a series' : series.author || 'Unknown author'} · {series.bookCount} {series.bookCount === 1 ? 'book' : 'books'}
      </p>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
        {series.books.slice(0, shown).map(b => (
          <BookCard key={b.id} book={b} number={series.standalone ? undefined : b.seriesNumber} onOpen={() => onOpenBook(b)} />
        ))}
      </div>
      {series.books.length > shown && (
        <button ref={moreRef} type="button" className="btn-secondary mx-auto mt-5" onClick={() => setShown(n => n + 60)}>
          Show more <span className="muted text-xs">({series.books.length - shown} left)</span>
        </button>
      )}
    </Modal>
  );
}

type SeriesList = ReturnType<typeof useSeriesList>;
/** The series list's data, owned by the page so Back can restore its scroll position. */
function useSeriesList() {
  const [items, setItems] = useState<BookSeries[] | null>(null);
  const [total, setTotal] = useState(0);
  const [seriesCount, setSeriesCount] = useState(0);
  const [sort, setSort] = useState<'recent' | 'name' | 'books'>('recent');
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    setItems(null); setFailed(false); setMoreFailed(false);
    api.books.series(0, 48, sort)
      .then(r => { if (!alive) return; setItems(r.items); setTotal(r.total); setSeriesCount(r.seriesCount); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [sort, attempt]);
  const more = async () => {
    if (!items || loadingMore || items.length >= total) return;
    setLoadingMore(true); setMoreFailed(false);
    try {
      const r = await api.books.series(items.length, 48, sort);
      setItems(prev => [...(prev || []), ...r.items.filter(x => !(prev || []).some(p => p.id === x.id))]);
      setTotal(r.total);
    } catch { setMoreFailed(true); toast('Could not load more series', 'error'); }
    finally { setLoadingMore(false); }
  };
  return { items, total, seriesCount, sort, setSort, loadingMore, more, moreFailed, failed, retry: () => setAttempt(n => n + 1) };
}

function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return <EmptyState icon={<Icon.Warning size={26} />} title="Could not load these books" subtitle="Please try again in a moment."
    action={<button type="button" className="btn-primary" onClick={onRetry}>Try again</button>} />;
}

/** The cards of the series grid: no series without books, and the standalone books have their own view. */
export const visibleSeries = (items: BookSeries[]) => items.filter(g => !g.standalone && g.books.length > 0);

export const newestFirst = <T extends { addedAt?: number }>(books: T[]): T[] => [...books].sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

function SeriesSection({ list, onOpenBook }: { list: SeriesList; onOpenBook: (b: Book) => void }) {
  const { items, total, seriesCount, sort, setSort, loadingMore, more, moreFailed, failed, retry } = list;
  const groups = visibleSeries(items || []);
  const [open, setOpen] = useState<BookSeries | null>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  useLoadOnScroll(moreRef, !!items && items.length < total && !loadingMore && !moreFailed, () => { void more(); }, [items?.length, total, loadingMore]);
  return (
    <section>
      <div className="flex items-baseline justify-between gap-3 mb-4">
        <h2 className="rail-title">Book series</h2>
        <div className="flex items-center gap-3">
          {seriesCount > 0 && <span className="muted text-sm hidden sm:inline">{seriesCount} series</span>}
          <label className="sr-only" htmlFor="series-sort">Sort series</label>
          <select id="series-sort" value={sort} onChange={e => setSort(e.target.value as 'recent' | 'name' | 'books')} className="input !py-1.5 !px-2.5 text-xs !w-auto">
            <option value="recent">Recently updated</option>
            <option value="name">A–Z</option>
            <option value="books">Most books</option>
          </select>
        </div>
      </div>
      {failed ? <LoadFailed onRetry={retry} /> : items === null ? (
        <div className="grid place-items-center py-12 text-brand-400"><Spinner /></div>
      ) : groups.length === 0 ? (
        <EmptyState icon={<Icon.Book size={26} />} title="No series" subtitle="Series from your Audiobookshelf library will show here." />
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-5">
            {groups.map(g => <SeriesCard key={g.id} series={g} onOpen={() => setOpen(g)} />)}
          </div>
          {items.length < total && groups.length < seriesCount && (
            <button ref={moreRef} type="button" onClick={more} disabled={loadingMore} className="btn-secondary mx-auto mt-6">
              {loadingMore ? 'Loading…' : moreFailed ? 'Try again' : 'Show more'} <span className="muted text-xs">({Math.max(0, seriesCount - groups.length)} left)</span>
            </button>
          )}
        </>
      )}
      {open && <SeriesModal series={open} onClose={() => setOpen(null)} onOpenBook={onOpenBook} />}
    </section>
  );
}

export type LibraryView = 'series' | 'standalone' | 'all';
export const readLibraryView = (value: string | null): LibraryView => value === 'standalone' || value === 'all' ? value : 'series';

/** Books that belong to no series: the last group of the series list, fetched directly. */
function StandaloneSection({ list, onOpenBook }: { list: SeriesList; onOpenBook: (b: Book) => void }) {
  const { seriesCount } = list;
  const ready = list.items !== null;
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [group, setGroup] = useState<BookSeries | null | undefined>(undefined);
  const [shown, setShown] = useState(60);
  const moreRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!ready) return;
    let alive = true;
    setGroup(undefined); setFailed(false);
    // sortSeries always puts the standalone group after every series.
    api.books.series(seriesCount, 1, 'name')
      .then(r => { if (alive) setGroup(r.items.find(g => g.standalone) || null); })
      .catch(() => { if (alive) { setFailed(true); toast('Could not load standalone books', 'error'); } });
    return () => { alive = false; };
  }, [seriesCount, ready, attempt]);
  const books = useMemo(() => newestFirst(group?.books || []), [group]);
  useLoadOnScroll(moreRef, books.length > shown, () => setShown(n => n + 60), [shown, books.length]);
  return (
    <section>
      <SectionHead title="Standalone books" count={group ? `${books.length} ${books.length === 1 ? 'book' : 'books'}` : undefined} className="mb-4" />
      {failed || list.failed ? <LoadFailed onRetry={() => { if (list.failed) list.retry(); else setAttempt(n => n + 1); }} /> : group === undefined ? (
        <div className="grid place-items-center py-12 text-brand-400"><Spinner /></div>
      ) : !books.length ? (
        <EmptyState icon={<Icon.Book size={26} />} title="No standalone books" subtitle="Every book in your library belongs to a series." />
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-5">
            {books.slice(0, shown).map(b => <BookCard key={b.id} book={b} onOpen={() => onOpenBook(b)} />)}
          </div>
          {books.length > shown && (
            <button ref={moreRef} type="button" onClick={() => setShown(n => n + 60)} className="btn-secondary mx-auto mt-6">
              Show more <span className="muted text-xs">({books.length - shown} left)</span>
            </button>
          )}
        </>
      )}
    </section>
  );
}

export default function Audiobooks() {
  const [books, setBooks] = useState<Book[] | null>(null);
  const [total, setTotal] = useState(0);
  const [libraryTotal, setLibraryTotal] = useState(0);
  // The search that `books` answers; until it equals the typed one, the list is old.
  const [answered, setAnswered] = useState('');
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [err, setErr] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<Book | null>(null);
  const [itemParams, setItemParams] = useSearchParams();
  const view = readLibraryView(itemParams.get('view'));
  useEffect(() => {
    const id = itemParams.get('item'); if (!id) return;
    let active = true;
    api.books.item(id).then(book => { if (active) setSelected(book); })
      .catch(() => { if (active) toast('Could not open that book', 'error'); });
    return () => { active = false; };
  }, [itemParams]);
  // ?q= holds the search (Requests → "Listen" deep-links here by title) and
  // ?view= the Series | Standalone | All books toggle, so reload/Back keep them.
  const [query, setQueryState] = useState(() => (itemParams.get('q') || '').slice(0, 120));
  const setUrl = (patch: Record<string, string>) => setItemParams(previous => {
    const next = new URLSearchParams(previous);
    next.delete('item');
    for (const [name, value] of Object.entries(patch)) { if (value) next.set(name, value); else next.delete(name); }
    return next;
  }, { replace: true });
  const setQuery = (value: string) => { setQueryState(value); setUrl({ q: value.slice(0, 120) }); };
  const setView = (value: LibraryView) => setUrl({ view: value === 'series' ? '' : value });
  // A ?q= link followed while already on the page.
  const urlQuery = itemParams.get('q') || '';
  useEffect(() => { setQueryState(current => current === urlQuery ? current : urlQuery.slice(0, 120)); }, [urlQuery]);
  const [visibleCount, setVisibleCount] = useState(50);
  const loadMoreRef = useRef<HTMLButtonElement>(null);
  const wanted = query.trim();
  const wantedRef = useRef(wanted);
  wantedRef.current = wanted;
  const showPage = (page: { items: Book[]; total: number }, search: string) => {
    setBooks(page.items || []); setTotal(page.total || 0); setVisibleCount(page.items?.length || 50);
    if (!search) setLibraryTotal(page.total || 0);
    setAnswered(search); setSearchFailed(false); setMoreFailed(false);
  };

  useEffect(() => {
    let alive = true;
    setDisabled(false); setErr(false);
    // Honour a ?q= the page was opened with (deep links, reloads).
    api.books.audiobooksPage(0, 50, wanted)
      .then((p) => { if (alive && wantedRef.current === wanted) showPage(p, wanted); })
      .catch((e: any) => {
        if (!alive || wantedRef.current !== wanted) return;
        setAnswered(wanted); setSearchFailed(!!wanted);
        setBooks([]); setErr(true);
        if (e?.message === 'feature_disabled') setDisabled(true);
        else toast('Failed to load audiobooks', 'error');
      });
    return () => { alive = false; };
  }, [attempt]);

  // In-progress books come from the server's own progress rows (most recent
  // first): the paged, alphabetical `books` list only ever holds a slice of the
  // library, so filtering it hid every in-progress book beyond the first page.
  const [resumeBooks, setResumeBooks] = useState<Book[]>([]);
  const [recentBooks, setRecentBooks] = useState<Book[]>([]);
  // Asked again once a book was stopped here, and when the app comes back to the front.
  const listeningTo = usePlayer(s => s.playing && s.current?.kind === 'audiobook' ? bookIdOf(s.current.id) : '');
  const firstResume = useRef(true);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      api.books.resume().then(list => { if (alive) setResumeBooks(Array.isArray(list) ? list : []); }).catch(() => {});
    };
    // The player saves the last place when it stops; give that a moment to arrive.
    const timer = setTimeout(load, firstResume.current ? 0 : 1500);
    firstResume.current = false;
    document.addEventListener('visibilitychange', load);
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', load); };
  }, [listeningTo]);
  useEffect(() => {
    let alive = true;
    api.books.recent(24).then(list => { if (alive) setRecentBooks(Array.isArray(list) ? list : []); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  const continueListening = useMemo(() => resumeBooks.filter(b => bookMatches(b, wanted)), [resumeBooks, wanted]);

  const filtered = books || [];

  // Keep the full library searchable, but only mount cards in batches. Rendering
  // thousands of image cards at once was expensive even with native lazy-loading.
  const firstQuery = useRef(true);
  useEffect(() => {
    if (firstQuery.current) { firstQuery.current = false; return; }
    let alive = true;
    setSearchFailed(false);
    const timer = setTimeout(() => {
      api.books.audiobooksPage(0, 50, wanted).then(page => { if (alive) showPage(page, wanted); })
        .catch(() => { if (alive) { setBooks(prev => prev || []); setSearchFailed(true); } });
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [wanted, searchAttempt]);

  const loadMore = async () => {
    const current = books || [];
    if (loadingMore || answered !== wanted || current.length >= total) return;
    setLoadingMore(true); setMoreFailed(false);
    try {
      const page = await api.books.audiobooksPage(current.length, 50, wanted);
      if (wantedRef.current !== wanted) return; // another search was typed meanwhile
      setBooks(prev => [...(prev || []), ...page.items.filter(x => !(prev || []).some(p => p.id === x.id))]);
      setTotal(page.total); setVisibleCount(n => n + page.items.length);
    } catch { if (wantedRef.current === wanted) { setMoreFailed(true); toast('Could not load more books', 'error'); } }
    finally { setLoadingMore(false); }
  };
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || moreFailed || filtered.length >= total || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, [filtered.length, total, loadingMore, moreFailed, answered, wanted]);

  // Back from another page: reload as many pages as were showing, then the scroll
  // position — of the series list normally, of the book results while searching.
  const seriesList = useSeriesList();
  const searchingBooks = !!query.trim() || view === 'all';
  useScrollRestore(searchingBooks
    ? { ready: books !== null, count: books?.length || 0, canLoadMore: (books?.length || 0) < total && !moreFailed, busy: loadingMore, loadMore }
    : { ready: seriesList.items !== null, count: seriesList.items?.length || 0, canLoadMore: (seriesList.items?.length || 0) < seriesList.total && !seriesList.moreFailed, busy: seriesList.loadingMore, loadMore: seriesList.more });

  const outdated = answered !== wanted;
  const matchCount = outdated || searchFailed ? '' : total ? `${total} ${total === 1 ? 'audiobook matches' : 'audiobooks match'}` : 'No audiobooks match';

  if (books === null) return <MediaPageSkeleton title="Audiobooks" icon={<Icon.Book size={22} />} />;

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Audiobooks"
        subtitle={(wanted && matchCount) || (libraryTotal ? `${libraryTotal} audiobook${libraryTotal === 1 ? '' : 's'} in your library` : 'Cozy up with a good listen')}
        icon={<NavIcon.Book size={26} />}
        actions={
          <Link to="/requests?mode=books" className="btn-primary gap-2 whitespace-nowrap">
            <Icon.Plus size={16} /> <span className="hidden sm:inline">Request more</span><span className="sm:hidden">Request</span>
          </Link>
        }
      />
      {(books.length > 0 || query || outdated) && (
        <MediaToolbar query={query} onQuery={setQuery} placeholder="Search titles, authors…" />
      )}

      {books.length === 0 && (disabled || (!query && !outdated)) ? (
        <EmptyState
          icon={<Icon.Book size={30} />}
          title={disabled ? 'Not available on this account' : err ? 'Library unavailable' : 'No audiobooks yet'}
          subtitle={disabled ? 'Audiobooks and podcasts are disabled for this account.' : err ? 'Could not reach your audiobook library. Check the connection and try again.' : 'Add books to your Audiobookshelf library and they will appear here, ready to play.'}
          action={err && !disabled ? <button type="button" className="btn-primary" onClick={() => { setBooks(null); setAttempt(n => n + 1); if (seriesList.failed) seriesList.retry(); }}>Try again</button> : undefined}
        />
      ) : (
        <div className="space-y-8">
          {continueListening.length > 0 && (
            <section>
              <SectionHead title="Continue listening" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2">
                {continueListening.map((b, i) => (
                  <PriorityImages key={b.id} when={i < 4}><ContinueTile book={b} onOpen={() => setSelected(b)} /></PriorityImages>
                ))}
              </div>
            </section>
          )}

          {!query && recentBooks.length > 0 && (
            <section>
              <SectionHead title="Recently added" />
              <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                {recentBooks.map((b, i) => (
                  <div key={b.id} className="w-32 sm:w-36 shrink-0 snap-start">
                    <PriorityImages when={i < 8}><BookCard book={b} onOpen={() => setSelected(b)} /></PriorityImages>
                  </div>
                ))}
              </div>
            </section>
          )}

          {!query.trim() && (
            <div role="tablist" aria-label="Library view" className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-ink-850 border border-ink-600">
              {([['series', 'Series'], ['standalone', 'Standalone'], ['all', 'All books']] as const).map(([value, label]) => (
                <button key={value} type="button" role="tab" aria-selected={view === value} onClick={() => setView(value)}
                  className={cx('px-4 py-2 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors min-h-[40px]',
                    view === value ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700')}>
                  {label}
                </button>
              ))}
            </div>
          )}
          {/* Searching (or "All books") lists books; otherwise series or standalone books. */}
          {query.trim() || view === 'all' ? (
          <section>
            <SectionHead title={query.trim() ? 'Results' : 'All books'} count={total && !outdated ? `${total} ${total === 1 ? 'book' : 'books'}` : undefined} className="mb-4" />
            {searchFailed ? <LoadFailed onRetry={() => setSearchAttempt(n => n + 1)} /> : outdated && (!answered || !filtered.length) ? (
              <div className="grid place-items-center py-12 text-brand-400"><Spinner /></div>
            ) : filtered.length === 0 ? (
              <EmptyState icon={<Icon.Search size={26} />} title="No matches" subtitle="Check the spelling, or request the book if it is not here yet." />
            ) : (
              <div className={cx('transition-opacity', outdated && 'opacity-50')} aria-busy={outdated}>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4 sm:gap-5">
                  {filtered.slice(0, visibleCount).map((b) => (
                    <BookCard key={b.id} book={b} onOpen={() => setSelected(b)} />
                  ))}
                </div>
                {!outdated && filtered.length < total && (
                  <button ref={loadMoreRef} type="button" onClick={loadMore} disabled={loadingMore}
                    className="btn-secondary mx-auto mt-6">
                    {loadingMore ? 'Loading…' : moreFailed ? 'Try again' : 'Show more'} <span className="muted text-xs">({total - filtered.length} left)</span>
                  </button>
                )}
              </div>
            )}
          </section>
          ) : view === 'standalone' ? (
            <StandaloneSection list={seriesList} onOpenBook={setSelected} />
          ) : (
            <SeriesSection list={seriesList} onOpenBook={setSelected} />
          )}
        </div>
      )}

      {selected && <BookDetail book={selected} onClose={() => setSelected(null)}
        onSearch={value => { setSelected(null); setQuery(value); document.getElementById('main-content')?.scrollTo?.({ top: 0 }); }} />}
    </div>
  );
}
