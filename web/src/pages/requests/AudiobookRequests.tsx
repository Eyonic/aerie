import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../lib/api';
import { Icon } from '../../lib/icons';
import { cx, formatRelative } from '../../lib/utils';
import { toast } from '../../lib/store';
import { EmptyState, Spinner, Badge, Modal, ProgressBar } from '../../components/ui';
import { VaseArt, hasVaseArt } from '../../components/VaseArt';
import type { BookBrowse, BookResult, BookRequest, BookSeriesView } from '../../lib/model';

import { currentLocale } from '../../lib/i18n';
// Audiobook requests: Aerie's own catalogue of AudioBook Bay listings (the feed
// is saved as it comes in, so browsing by category keeps working when the site
// is down) + search. "Request" sends the book to the download client; it lands
// in Audiobooks when done.

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function Cover({ url, title, className }: { url?: string; title: string; className?: string }) {
  const [err, setErr] = useState(false);
  const src = url ? api.requests.imageUrl(url) : '';
  if (!src || err) {
    return (
      <div className={cx('w-full h-full grid place-items-center relative bg-ink-700 text-slate-600 p-2 text-center', className)}>
        {hasVaseArt('bookCover') ? <VaseArt name="bookCover" className="absolute inset-0 w-full h-full object-cover" /> : (
          <div className="flex flex-col items-center gap-1.5">
            <Icon.Book size={26} />
            <span className="font-title text-sm font-bold text-slate-300 line-clamp-3">{title}</span>
          </div>
        )}
      </div>
    );
  }
  return <img src={src} alt={title} loading="lazy" onError={() => setErr(true)} className={cx('w-full h-full object-cover', className)} />;
}

function BookCard({ book, note, state, busy, canRequest, onOpen, onRequest, onListen }: {
  book: BookResult;
  /** Why this was picked for the member (the "Picked for you" rail). */
  note?: string;
  state: 'request' | 'requested' | 'available';
  busy: boolean;
  canRequest: boolean;
  onOpen: () => void;
  onRequest: () => void;
  onListen: () => void;
}) {
  const meta = [book.format, book.size].filter(Boolean).join(' · ');
  return (
    <div className="group overflow-hidden rounded-xl bg-ink-850 transition-colors hover:bg-ink-700 flex flex-col">
      <button onClick={onOpen} className="relative block w-full aspect-square overflow-hidden text-left ring-inside" aria-label={`Details for ${book.title}`}>
        <Cover url={book.coverUrl} title={book.title} className="transition-transform duration-500 group-hover:scale-105" />
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
        {book.language && book.language !== 'English' && (
          <span className="absolute top-0 left-0 h-6 px-2 flex items-center gap-1 rounded-br-xl bg-ink-950 text-[11px] font-semibold text-white">{book.language}</span>
        )}
        {state !== 'request' && (
          <div className={cx('absolute bottom-0 left-0 h-6 px-2 flex items-center rounded-tr-xl bg-ink-950 text-[11px] font-semibold', state === 'available' ? 'text-accent-green' : 'text-accent-amber')}>
            {state === 'available' ? '✓ In library' : 'Requested'}
          </div>
        )}
      </button>
      <div className="p-2.5 flex flex-col gap-2 flex-1">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white leading-tight line-clamp-2">{book.title}</p>
          {book.author && <p className="text-[11px] muted mt-0.5 line-clamp-1">{book.author}</p>}
          {meta && <p className="text-[10px] text-slate-500 mt-0.5 line-clamp-1">{meta}</p>}
          {note && <p className="text-[11px] text-brand-300 mt-1 line-clamp-3" title={note}>{note}</p>}
        </div>
        {state === 'available' ? (
          <button onClick={onListen} className="btn-secondary !py-2 !px-3 w-full mt-auto text-xs gap-1.5 min-h-[40px] text-accent-green">
            <Icon.Play size={13} /> Listen
          </button>
        ) : state === 'requested' ? (
          <div className="mt-auto flex items-center justify-center gap-1.5 min-h-[40px] text-xs font-medium text-accent-amber">
            <Icon.Clock size={14} /> Requested
          </div>
        ) : (
          <button
            onClick={onRequest}
            disabled={busy || !canRequest}
            title={canRequest ? undefined : 'Audiobook downloads are not set up on this server'}
            className="btn-primary !py-2 !px-3 w-full mt-auto text-xs gap-1.5 min-h-[40px] disabled:opacity-60"
          >
            {busy ? <Spinner size={14} /> : <><Icon.Plus size={14} /> Request</>}
          </button>
        )}
      </div>
    </div>
  );
}

/** The rest of a book's series (from Aerie's own catalogue), shown under its details. */
function SeriesRow({ book, stateFor, onPick }: {
  book: BookResult;
  stateFor: (b: BookResult) => 'request' | 'requested' | 'available';
  onPick: (b: BookResult) => void;
}) {
  const cache = useRef(new Map<string, BookSeriesView | null>());
  const [view, setView] = useState<BookSeriesView | null | undefined>(() => cache.current.get(book.id));
  const current = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    const hit = cache.current.get(book.id);
    if (hit !== undefined) { setView(hit); return; }
    // Moving within the same series keeps the row in place while it reloads.
    setView(v => v && [...v.books, ...v.collections].some(b => b.id === book.id) ? v : undefined);
    api.requests.booksSeries(book.id)
      .then(v => { cache.current.set(book.id, v); if (live) setView(v); })
      .catch(() => { if (live) setView(null); });
    return () => { live = false; };
  }, [book.id]);

  useEffect(() => { current.current?.scrollIntoView({ block: 'nearest', inline: 'center' }); }, [view, book.id]);

  if (view === undefined) {
    return (
      <div className="mt-6 flex gap-3 overflow-hidden">
        {Array.from({ length: 5 }).map((_, i) => <div key={i} className="w-24 shrink-0 aspect-square rounded-lg bg-ink-700 animate-pulse" />)}
      </div>
    );
  }
  const others = view ? [...view.books, ...view.collections].filter(b => b.id !== book.id) : [];
  if (!view || !others.length) return null;

  const tile = (b: BookResult & { n?: number; uploads?: number }, label?: string) => {
    const st = stateFor(b);
    const isCurrent = b.id === book.id;
    return (
      <button key={b.id} ref={isCurrent ? current : undefined} onClick={() => !isCurrent && onPick(b)} aria-current={isCurrent || undefined}
        title={b.title} className={cx('group w-24 sm:w-28 shrink-0 snap-start text-left', isCurrent && 'cursor-default')}>
        <div className={cx('relative aspect-square rounded-lg overflow-hidden bg-ink-700', isCurrent ? 'ring-2 ring-brand-500' : 'group-hover:ring-2 group-hover:ring-edge')}>
          <Cover url={b.coverUrl} title={b.title} />
          {label && <span className="absolute top-0 left-0 h-5 px-1.5 flex items-center rounded-br-lg bg-ink-950 text-[11px] font-bold text-white">{label}</span>}
          {st !== 'request' && (
            <span className={cx('absolute bottom-1 right-1 grid place-items-center w-5 h-5 rounded-full text-ink-950 ring-2 ring-ink-950', st === 'available' ? 'bg-accent-green' : 'bg-accent-amber')}
              title={st === 'available' ? 'In library' : 'Requested'}>
              {st === 'available' ? <Icon.Check size={11} /> : <Icon.Clock size={11} />}
            </span>
          )}
        </div>
        <p className={cx('text-[11px] leading-tight mt-1.5 line-clamp-2', isCurrent ? 'text-white font-medium' : 'text-slate-400 group-hover:text-white')}>{b.title}</p>
        {!!b.uploads && b.uploads > 1 && <p className="text-[10px] text-slate-500 mt-0.5">{b.uploads} uploads</p>}
      </button>
    );
  };
  const count = view.books.filter(b => b.n !== undefined).length;
  return (
    <div className="mt-6 pt-5 border-t border-ink-600">
      <div className="flex items-baseline gap-2 mb-3">
        <h3 className="text-base font-bold text-white">{view.series ? `${view.series} series` : `More by ${view.author || 'this author'}`}</h3>
        {view.series && count > 0 && <span className="text-xs muted">{count} book{count === 1 ? '' : 's'}</span>}
      </div>
      <div className="flex gap-3 overflow-x-auto snap-x py-2 -mt-2 -mx-2 px-2 scroll-px-2">
        {view.books.map(b => tile(b, b.n !== undefined ? `#${b.n}` : undefined))}
        {view.collections.map(b => tile(b, 'Box set'))}
      </div>
    </div>
  );
}

function Grid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">{children}</div>;
}

function GridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <Grid>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="rounded-xl bg-ink-850 overflow-hidden">
          <div className="aspect-square bg-ink-700 animate-pulse" />
          <div className="p-2.5 space-y-2">
            <div className="h-3 w-3/4 rounded bg-ink-700 animate-pulse" />
            <div className="h-8 w-full rounded bg-ink-700 animate-pulse" />
          </div>
        </div>
      ))}
    </Grid>
  );
}

const ALL = '';
const PAGE = 48;
const CATEGORY_CHIPS = 18;
const SORTS = [['new', 'Newest'], ['title', 'Title'], ['author', 'Author']] as const;
const CATEGORY_LABELS: Record<string, string> = {
  litrpg: 'LitRPG', gamelit: 'GameLit', lgbt: 'LGBT', 'teen & young adult': 'Teen & Young Adult',
  '(post)apocalyptic': '(Post)Apocalyptic', 'doctor who': 'Doctor Who',
};
export const categoryLabel = (c: string) => CATEGORY_LABELS[c] || c.replace(/(^|[\s/-])([a-z])/g, (_m, p: string, l: string) => p + l.toUpperCase());

export default function AudiobookRequests({ canRequest, onOnline }: { canRequest: boolean; onOnline: (online: boolean) => void }) {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const debounced = useDebounced(query.trim(), 450);
  const [catalog, setCatalog] = useState<BookBrowse | null>(null);
  const [items, setItems] = useState<BookResult[]>([]);
  const [catLoading, setCatLoading] = useState(true);
  const [catError, setCatError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [sort, setSort] = useState<'new' | 'title' | 'author'>('new');
  const [category, setCategory] = useState(ALL);
  const [allCategories, setAllCategories] = useState(false);
  const browseReq = useRef(0);
  const [results, setResults] = useState<BookResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchTry, setSearchTry] = useState(0);
  const [mine, setMine] = useState<BookRequest[]>([]);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [requested, setRequested] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<BookResult | null>(null);
  const [language, setLanguage] = useState(ALL);
  const searchReq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const detailTop = useRef<HTMLDivElement>(null);

  const loadMine = () => api.requests.booksMine().then(m => setMine(m || [])).catch(() => {});

  useEffect(() => {
    loadMine();
    const t = setInterval(loadMine, 30_000);
    return () => clearInterval(t);
  }, []);


  // The catalogue: first page whenever sort / category / language change.
  useEffect(() => {
    const id = ++browseReq.current;
    setCatLoading(true);
    api.requests.booksBrowse({ sort, category, language, offset: 0, limit: PAGE })
      .then(res => { if (id !== browseReq.current) return; setCatalog(res); setItems(res.items); setCatError(false); onOnline(res.live); })
      .catch(() => { if (id === browseReq.current) { setCatError(true); onOnline(false); } })
      .finally(() => { if (id === browseReq.current) setCatLoading(false); });
  }, [sort, category, language]); // eslint-disable-line react-hooks/exhaustive-deps

  const loadMore = () => {
    if (loadingMore || !catalog) return;
    const id = browseReq.current;
    setLoadingMore(true);
    api.requests.booksBrowse({ sort, category, language, offset: items.length, limit: PAGE })
      .then(res => {
        if (id !== browseReq.current) return;
        setItems(prev => { const seen = new Set(prev.map(b => b.id)); return [...prev, ...res.items.filter(b => !seen.has(b.id))]; });
        setCatalog(res);
      })
      .catch(() => toast('Could not load more audiobooks', 'error'))
      .finally(() => setLoadingMore(false));
  };

  useEffect(() => {
    if (!debounced) { searchReq.current++; setResults([]); setSearching(false); setSearchError(false); return; }
    const id = ++searchReq.current;
    setSearching(true);
    api.requests.booksSearch(debounced)
      .then(res => { if (id === searchReq.current) { setResults(res || []); setSearchError(false); } })
      .catch(() => { if (id === searchReq.current) { setResults([]); setSearchError(true); } })
      .finally(() => { if (id === searchReq.current) setSearching(false); });
  }, [debounced, searchTry]);

  // Requested state comes from my requests (by post id or title) plus this session's clicks.
  const mineIds = useMemo(() => new Set(mine.map(m => m.id).filter(Boolean)), [mine]);
  const mineTitles = useMemo(() => new Set(mine.map(m => m.title.toLowerCase())), [mine]);
  // My requests already know when a request reached the library; keep cards in step.
  const mineAvailable = useMemo(() => new Set(mine.filter(m => m.status === 'available')
    .flatMap(m => [m.id, m.title.toLowerCase()]).filter(Boolean)), [mine]);
  const stateFor = (b: BookResult): 'request' | 'requested' | 'available' => {
    if (b.inLibrary || mineAvailable.has(b.id) || mineAvailable.has(b.title.toLowerCase())) return 'available';
    if (requested.has(b.id) || mineIds.has(b.id) || mineTitles.has(b.title.toLowerCase())) return 'requested';
    return 'request';
  };

  const languages = (catalog?.languages || []).filter(l => l.count > 0).map(l => l.name);
  const categories = catalog?.categories || [];
  // Keep the chosen category visible even when it is outside the top chips.
  const shownCategories = allCategories ? categories
    : [...categories.slice(0, CATEGORY_CHIPS), ...categories.slice(CATEGORY_CHIPS).filter(c => c.name === category)];

  const doRequest = async (book: BookResult) => {
    if (busy.has(book.id) || !canRequest) return;
    setBusy(prev => new Set(prev).add(book.id));
    try {
      const res = await api.requests.requestBook({ id: book.id, title: book.title, author: book.author, coverUrl: book.coverUrl });
      setRequested(prev => new Set(prev).add(book.id));
      toast(res.already ? 'Already requested' : `Requested “${book.title}”`, res.already ? 'info' : 'success',
        res.already ? 'Someone already asked for this one — it is downloading.' : 'It will appear in Audiobooks when the download finishes.');
      loadMine();
    } catch (e: any) {
      const msg = String(e?.message || '');
      toast('Request failed', 'error', /not_downloadable|404/.test(msg)
        ? 'This upload has no torrent available. Try another edition.'
        : /not_configured|503/.test(msg) ? 'Audiobook downloads are not set up on this server.' : msg || 'Could not request this audiobook.');
    } finally {
      setBusy(prev => { const n = new Set(prev); n.delete(book.id); return n; });
    }
  };

  const card = (b: BookResult, note?: string) => (
    <BookCard
      key={`${b.source}-${b.id}`}
      book={b}
      note={note}
      state={stateFor(b)}
      busy={busy.has(b.id)}
      canRequest={canRequest}
      onOpen={() => setSelected(b)}
      onRequest={() => doRequest(b)}
      onListen={() => navigate(`/audiobooks?q=${encodeURIComponent(b.title)}`)}
    />
  );

  return (
    <div className="animate-fade-in">
      {!canRequest && (
        <div className="card p-4 mb-5 text-sm text-slate-300 flex items-start gap-3">
          <Icon.Info size={18} className="text-accent-amber shrink-0 mt-0.5" />
          <p>Browsing works, but requesting is off: an admin needs to set the <span className="font-medium text-white">bookarr</span> address under Integrations → Audiobook requests.</p>
        </div>
      )}

      <div className="sticky top-0 z-20 -mx-1 px-1 py-2 mb-6 bg-ink-950">
        <div className="relative">
          <div className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none">
            {searching ? <Spinner size={18} /> : <Icon.Search size={20} />}
          </div>
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search audiobooks by title or author…"
            autoComplete="off"
            className="input w-full !pl-12 !pr-11 !py-3.5 text-base rounded-2xl"
          />
          {query && (
            <button onClick={() => { setQuery(''); inputRef.current?.focus(); }} className="absolute right-3 top-1/2 -translate-y-1/2 icon-btn" aria-label="Clear search">
              <Icon.Close size={18} />
            </button>
          )}
        </div>
      </div>

      {debounced ? (
        <div className="mb-10">
          {searching && results.length === 0 ? <GridSkeleton /> : searchError ? (
            <EmptyState icon={<Icon.Search size={28} />} title="The search did not work" subtitle="Audiobooks can't be searched right now. This is not about your words: try again in a moment."
              action={<button onClick={() => setSearchTry(n => n + 1)} className="btn-secondary gap-2 min-h-[44px]"><Icon.Refresh size={15} /> Try again</button>} />
          ) : results.length === 0 ? (
            <EmptyState icon={<Icon.Search size={28} />} title="No audiobooks found" subtitle={`Nothing found for “${debounced}”. Try the author's name or fewer words.`} />
          ) : (
            <>
              <div className="flex items-baseline justify-between mb-4">
                <h2 className="section-title">Results</h2>
                <span className="muted text-sm">{results.length} book{results.length === 1 ? '' : 's'}</span>
              </div>
              <Grid>{results.map(b => card(b))}</Grid>
            </>
          )}
        </div>
      ) : (
        <>
          <div className="mb-10">
            <div className="flex items-center gap-2 mb-3 flex-wrap">
              <Icon.Book size={18} className="text-brand-500" />
              <h2 className="section-title !mb-0">Audiobook catalogue</h2>
              {catalog && <span className="text-xs muted">{catalog.total.toLocaleString(currentLocale())} book{catalog.total === 1 ? '' : 's'}</span>}
              <div className="ml-auto flex items-center gap-2">
                <label className="sr-only" htmlFor="book-sort">Sort</label>
                <select id="book-sort" value={sort} onChange={e => setSort(e.target.value as typeof sort)} className="input !py-1.5 !px-2.5 text-xs !w-auto">
                  {SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
                {languages.length > 1 && (
                  <>
                    <label className="sr-only" htmlFor="book-lang">Language</label>
                    <select id="book-lang" value={language} onChange={e => setLanguage(e.target.value)} className="input !py-1.5 !px-2.5 text-xs !w-auto">
                      <option value={ALL}>All languages</option>
                      {languages.map(l => <option key={l} value={l}>{l}</option>)}
                    </select>
                  </>
                )}
              </div>
            </div>
            {catalog && !catalog.live && (
              <p className="text-xs text-accent-amber mb-3 flex items-center gap-1.5">
                <Icon.Warning size={13} /> AudioBook Bay didn't answer at the last check{catalog.checkedAt ? ` (${formatRelative(catalog.checkedAt)})` : ''}, so this is the saved catalogue{catalog.updatedAt ? `, last updated ${formatRelative(catalog.updatedAt)}` : ''}. The feed is checked every hour.{canRequest ? ' Requests still work.' : ''}
              </p>
            )}
            {categories.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-4" role="group" aria-label="Category">
                {[{ name: ALL, count: 0 }, ...shownCategories].map(c => (
                  <button key={c.name || 'all'} onClick={() => setCategory(c.name)} aria-pressed={category === c.name}
                    className={cx('chip !py-1 !px-2.5 text-[11px] whitespace-nowrap shrink-0', category === c.name && 'chip-on')}>
                    {c.name ? <>{categoryLabel(c.name)} <span className="opacity-75">{c.count.toLocaleString(currentLocale())}</span></> : 'All'}
                  </button>
                ))}
                {categories.length > CATEGORY_CHIPS && (
                  <button onClick={() => setAllCategories(v => !v)} className="chip !py-1 !px-2.5 text-[11px] !text-brand-400">
                    {allCategories ? 'Fewer' : `More (${categories.length - CATEGORY_CHIPS})`}
                  </button>
                )}
              </div>
            )}
            {catLoading && !items.length ? <GridSkeleton count={12} /> : catError && !items.length ? (
              <div className="card p-5 text-sm muted">The audiobook catalogue could not be loaded right now.</div>
            ) : items.length === 0 ? (
              <div className="card p-5 text-sm muted">No audiobooks here yet{catalog && !catalog.catalogSize ? ': the catalogue fills from the AudioBook Bay feed as soon as it can be reached' : ''}.</div>
            ) : (
              <div className={cx(catLoading && 'opacity-60 transition-opacity')}>
                <Grid>{items.map(b => card(b))}</Grid>
                {catalog && items.length < catalog.total && (
                  <div className="flex justify-center mt-5">
                    <button onClick={loadMore} disabled={loadingMore} className="btn-secondary gap-2">
                      {loadingMore ? <Spinner size={14} /> : <Icon.ChevronDown size={15} />} Show more
                      <span className="muted text-xs">({(catalog.total - items.length).toLocaleString(currentLocale())} left)</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="mb-4">
            <div className="flex items-center gap-2 mb-4">
              <Icon.Clock size={18} className="text-brand-500" />
              <h2 className="section-title !mb-0">My audiobook requests</h2>
            </div>
            {mine.length === 0 ? (
              <div className="card p-8 text-center"><p className="muted text-sm">You haven't requested any audiobooks yet. Search above or pick one from the catalogue.</p></div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {mine.map(m => {
                  // Server: available | downloading | stalled ('requested' from older servers).
                  const status = m.status as string;
                  const done = status === 'available';
                  const stalled = status === 'stalled';
                  const libraryItemId = (m as { libraryItemId?: string }).libraryItemId;
                  return (
                    <div key={m.infoHash} className="card p-3 flex gap-3">
                      <div className="w-14 h-14 shrink-0 rounded-lg overflow-hidden bg-ink-700"><Cover url={m.coverUrl} title={m.title} /></div>
                      <div className="flex-1 min-w-0 flex flex-col">
                        <div className="flex items-start gap-2">
                          <p className="text-sm font-semibold text-white leading-tight line-clamp-2 flex-1">{m.title}</p>
                          <Badge color={done ? 'green' : stalled ? 'amber' : 'cyan'}>{done ? <><Icon.Check size={11} /> In library</>
                            : stalled ? <><Icon.Clock size={11} /> Stalled</> : <><Icon.Download size={11} /> Downloading</>}</Badge>
                        </div>
                        {m.author && <p className="text-[11px] muted line-clamp-1 mt-0.5">{m.author}{m.size ? ` · ${m.size}` : ''}</p>}
                        <ProgressBar value={done ? 100 : stalled ? 8 : 40} className={cx('mt-2', !done && !stalled && 'animate-pulse')}
                          color={done ? 'bg-accent-green' : stalled ? 'bg-accent-amber' : 'bg-accent-cyan'} />
                        {stalled && <p className="text-[11px] text-accent-amber mt-1">Not in Audiobooks after several days — the download may have no seeders.</p>}
                        <div className="flex items-center gap-2 mt-auto pt-1.5">
                          <p className="text-[11px] muted truncate flex-1">{m.createdAt ? formatRelative(m.createdAt) : ''}</p>
                          {done && (
                            <button onClick={() => navigate(libraryItemId ? `/audiobooks?item=${encodeURIComponent(libraryItemId)}` : `/audiobooks?q=${encodeURIComponent(m.title)}`)} className="btn-ghost !py-1 !px-2 text-[11px] gap-1 text-accent-green shrink-0">
                              <Icon.Play size={11} /> Listen
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      <Modal open={!!selected} onClose={() => setSelected(null)} size="lg" ariaLabel="Audiobook details">
        {selected && (() => {
          const st = stateFor(selected);
          return (
            <div ref={detailTop}>
            <div className="flex flex-col sm:flex-row gap-5">
              <div className="w-40 sm:w-48 shrink-0 mx-auto sm:mx-0 self-start rounded-xl overflow-hidden bg-ink-700 aspect-square">
                <Cover url={selected.coverUrl} title={selected.title} />
              </div>
              <div className="flex-1 min-w-0">
                <h2 className="text-2xl sm:text-3xl font-bold text-white leading-tight">{selected.title}</h2>
                {selected.author && <p className="text-sm text-slate-300 mt-1">by {selected.author}</p>}
                {selected.narrator && <p className="text-xs muted mt-0.5">Read by {selected.narrator}</p>}
                <div className="flex flex-wrap gap-1.5 mt-3">
                  {[selected.language, selected.format, selected.bitrate, selected.size, ...selected.categories].filter(Boolean).map(c => (
                    <span key={c} className="chip !py-0.5 !px-2 text-[11px]">{c}</span>
                  ))}
                </div>
                {selected.summary && <p className="text-slate-300 text-sm leading-relaxed mt-4">{selected.summary}</p>}
                {selected.postedAt && <p className="text-[11px] muted mt-3">Uploaded {formatRelative(selected.postedAt)}</p>}
                <div className="mt-5 flex flex-wrap gap-3">
                  {st === 'request' ? (
                    <button onClick={() => doRequest(selected)} disabled={busy.has(selected.id) || !canRequest} className="btn-primary !px-6 !py-3 gap-2 disabled:opacity-60">
                      {busy.has(selected.id) ? <Spinner size={16} /> : <Icon.Plus size={18} />} Request audiobook
                    </button>
                  ) : st === 'available' ? (
                    <button onClick={() => navigate(`/audiobooks?q=${encodeURIComponent(selected.title)}`)} className="btn-primary !px-6 !py-3 gap-2">
                      <Icon.Play size={16} /> Listen now
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-300 px-4 py-3 rounded-xl bg-ink-700">
                      <Icon.Clock size={18} className="text-accent-amber" /> Requested
                    </div>
                  )}
                  {selected.link && (
                    <a href={selected.link} target="_blank" rel="noopener noreferrer" className="btn-secondary !px-5 !py-3 gap-2">
                      <Icon.Link size={15} /> Source page
                    </a>
                  )}
                </div>
              </div>
            </div>
            <SeriesRow book={selected} stateFor={stateFor}
              onPick={b => { setSelected(b); detailTop.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }} />
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}
