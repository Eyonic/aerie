import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatRelative } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { PageHeader, EmptyState, Spinner, Badge, Modal, ProgressBar } from '../components/ui';
import { MusicResult, MusicRequest } from '../lib/model';
import AudiobookRequests from './requests/AudiobookRequests';
import SeasonPicker from './requests/SeasonPicker';
import {
  loadRequestDismissed,
  loadRequestMeta,
  requestMetaStorageKey,
  saveRequestDismissed,
  saveRequestMeta,
  switchScopedSnapshot,
  type RequestMeta,
} from '../lib/request-local-state';

// ---- Types (loose, matches jellyseerr service shapes) ----
type Result = {
  id: number;
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  overview?: string;
  year?: string;
  posterUrl?: string;
  backdropUrl?: string;
  rating?: number;
  status?: number; // jellyseerr media status: 1 unknown,2 pending,3 processing,4 partial,5 available
  jellyfinMediaId?: string;
};

type MyRequest = {
  id: number;
  status: number; // 1 pending approval, 2 approved, 3 declined, 4 failed, 5 completed
  mediaType: string;
  title: string;
  tmdbId?: number;
  posterUrl?: string;
  mediaStatus?: number;
  createdAt?: string;
  jellyfinMediaId?: string;
  downloadPercent?: number;
};

// ---- Media status → availability helpers ----
type Avail = { kind: 'request' | 'requested' | 'processing' | 'partial' | 'available'; label: string; color: 'green' | 'amber' | 'cyan' | 'slate' };

function availFor(status?: number): Avail {
  switch (status) {
    case 5: return { kind: 'available', label: 'In library', color: 'green' };
    case 4: return { kind: 'partial', label: 'Partly in library', color: 'cyan' };
    case 3: return { kind: 'processing', label: 'On its way', color: 'cyan' };
    case 2: return { kind: 'requested', label: 'Requested', color: 'amber' };
    default: return { kind: 'request', label: 'Request', color: 'slate' };
  }
}

/** One colour per state, wherever a card or dialog names it. */
const AVAIL_TEXT: Record<Avail['color'], string> = { green: 'text-accent-green', amber: 'text-accent-amber', cyan: 'text-accent-cyan', slate: 'text-slate-300' };

// Search results that map to these are already in the library and playable.
const isWatchable = (status?: number) => status === 5 || status === 4;

// ---- tmdbId → real title/poster cache (jellyseerr's /request only returns "#<tmdbId>") ----
// Populated from search results, trending, and requests created this session; persisted so it
// accumulates across visits. Lets "My requests" show real titles+posters instead of raw ids.
type Meta = RequestMeta;
const metaKey = (mediaType: string, tmdbId?: number) => `${mediaType}:${tmdbId ?? '?'}`;
const isRawId = (t?: string) => !t || /^#\d+$/.test(t.trim());
const dedupeResults = (list: Result[]) => [...new Map(list.map(r => [`${r.mediaType}:${r.tmdbId}`, r] as const)).values()];
// Accents do not count, and letters of any script do: a Japanese title must not become empty and match another.
const normTitle = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---- My-request state: combine request.status (approval) with mediaStatus (availability) ----
type Tone = 'pending' | 'processing' | 'available' | 'declined';
type ReqState = {
  tone: Tone;
  label: string;
  detail: string;
  color: 'amber' | 'cyan' | 'green' | 'red';
  icon: 'clock' | 'download' | 'check' | 'close';
  progress: number; // 0..100 for the progress bar feel
};

export function reqState(req: MyRequest): ReqState {
  // Declined trumps everything.
  if (req.status === 3) return { tone: 'declined', label: 'Declined', detail: 'This one was turned down', color: 'red', icon: 'close', progress: 0 };
  const ms = req.mediaStatus;
  if (ms === 5) return { tone: 'available', label: 'In your library', detail: 'Ready to watch', color: 'green', icon: 'check', progress: 100 };
  if (ms === 4) return { tone: 'available', label: 'Partly in library', detail: 'Some episodes ready', color: 'green', icon: 'check', progress: 66 };
  if (ms === 7 && req.status !== 1) return { tone: 'declined', label: 'No longer here', detail: 'Removed from the library', color: 'red', icon: 'close', progress: 0 };
  if (req.status === 4) return { tone: 'declined', label: 'Did not work', detail: 'The download could not start', color: 'red', icon: 'close', progress: 0 };
  if (req.downloadPercent !== undefined) {
    return { tone: 'processing', label: 'Downloading', detail: `${req.downloadPercent}% done`, color: 'cyan', icon: 'download', progress: Math.max(3, req.downloadPercent) };
  }
  // Approved, but not known to be downloading: it may not be found or even released yet.
  if (ms === 3 || req.status === 2 || req.status === 5) return { tone: 'processing', label: 'On its way', detail: 'Approved, comes by itself', color: 'cyan', icon: 'clock', progress: 20 };
  return { tone: 'pending', label: 'Waiting for a yes', detail: 'An admin still has to approve it', color: 'amber', icon: 'clock', progress: 8 };
}

/** One card per title: asking for a series season by season makes several requests for it. */
export function groupRequests(requests: MyRequest[]): (MyRequest & { ids: number[] })[] {
  const groups = new Map<string, MyRequest & { ids: number[] }>();
  for (const req of requests) {
    const key = req.tmdbId ? metaKey(req.mediaType, req.tmdbId) : `id:${req.id}`;
    const known = groups.get(key);
    if (!known) { groups.set(key, { ...req, ids: [req.id] }); continue; }
    const ids = [...known.ids, req.id];
    // The newest comes first; one that was turned down gives way to one that was not.
    const better = reqState(known).tone === 'declined' && reqState(req).tone !== 'declined';
    groups.set(key, { ...(better ? req : known), ids });
  }
  return [...groups.values()];
}

function StateIcon({ icon, size = 14, className }: { icon: ReqState['icon']; size?: number; className?: string }) {
  if (icon === 'check') return <Icon.Check size={size} className={className} />;
  if (icon === 'download') return <Icon.Download size={size} className={className} />;
  if (icon === 'close') return <Icon.Close size={size} className={className} />;
  return <Icon.Clock size={size} className={className} />;
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

// ---- Poster ----
function Poster({ url, title, className }: { url?: string; title: string; className?: string }) {
  const [err, setErr] = useState(false);
  const src = url ? api.requests.imageUrl(url) : '';
  if (!src || err) {
    return (
      <div className={cx('w-full h-full grid place-items-center bg-ink-700 text-slate-600 p-2 text-center', className)}>
        <span className="font-title text-sm font-bold text-slate-300 line-clamp-3">{title}</span>
      </div>
    );
  }
  return <img src={src} alt={title} loading="lazy" onError={() => setErr(true)} className={cx('w-full h-full object-cover', className)} />;
}

// ---- Result card ----
function ResultCard({
  item, busy, overrideStatus, onOpen, onRequest, onWatch,
}: {
  item: Result;
  busy: boolean;
  overrideStatus?: number;
  onOpen: () => void;
  onRequest: () => void;
  onWatch: () => void;
}) {
  const effStatus = overrideStatus ?? item.status;
  const avail = availFor(effStatus);
  const canRequest = avail.kind === 'request';
  const watchable = isWatchable(effStatus);
  return (
    <div className="group overflow-hidden rounded-xl bg-ink-850 transition-colors hover:bg-ink-700 flex flex-col">
      <button onClick={onOpen} className="relative block w-full aspect-[2/3] overflow-hidden text-left ring-inside">
        <Poster url={item.posterUrl} title={item.title} className="transition-transform duration-500 group-hover:scale-105" />
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
        {/* type + rating chips */}
        <div className="absolute top-0 left-0 h-6 px-2 flex items-center gap-1 rounded-br-xl bg-ink-950 text-[11px] font-semibold text-white">
          {item.mediaType === 'movie' ? <Icon.Movie size={11} /> : <Icon.TV size={11} />}
          {item.mediaType === 'movie' ? 'Movie' : 'TV'}
        </div>
        {!!item.rating && (
          <div className="absolute top-0 right-0 h-6 px-2 flex items-center gap-1 rounded-bl-xl bg-ink-950 text-xs font-bold text-white">
            <Icon.Star size={11} filled /> {item.rating.toFixed(1)}
          </div>
        )}
        {!canRequest && (
          <div className={cx('absolute bottom-0 left-0 h-6 px-2 flex items-center rounded-tr-xl bg-ink-950 text-[11px] font-semibold', AVAIL_TEXT[avail.color])}>
            {avail.kind === 'available' ? '✓ ' : ''}{avail.label}
          </div>
        )}
      </button>
      <div className="p-2.5 flex flex-col gap-2 flex-1">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white leading-tight line-clamp-2">{item.title}</p>
          {item.year && <p className="text-[11px] muted mt-0.5">{item.year}</p>}
        </div>
        {canRequest ? (
          <button
            onClick={onRequest}
            disabled={busy}
            className="btn-primary !py-2 !px-3 w-full mt-auto text-xs gap-1.5 min-h-[40px] disabled:opacity-60"
          >
            {busy ? <Spinner size={14} /> : <><Icon.Plus size={14} /> Request</>}
          </button>
        ) : watchable ? (
          <button
            onClick={onWatch}
            className="btn-secondary !py-2 !px-3 w-full mt-auto text-xs gap-1.5 min-h-[40px] text-accent-green"
          >
            <Icon.Play size={13} /> Watch
          </button>
        ) : (
          <div className={cx('mt-auto flex items-center justify-center gap-1.5 min-h-[40px] text-xs font-medium', AVAIL_TEXT[avail.color])}>
            <Icon.Clock size={14} /> {avail.label}
          </div>
        )}
      </div>
    </div>
  );
}

// ---- Skeleton ----
function GridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="rounded-xl bg-ink-850 overflow-hidden">
          <div className="aspect-[2/3] bg-ink-700 animate-pulse" />
          <div className="p-2.5 space-y-2">
            <div className="h-3 w-3/4 rounded bg-ink-700 animate-pulse" />
            <div className="h-8 w-full rounded bg-ink-700 animate-pulse" />
          </div>
        </div>
      ))}
    </div>
  );
}

// ---- Music: artist image with a plain tile + music-icon fallback ----
// posterUrl is a same-origin /api/requests/image proxy path (the server allowlists
// the fanart.tv/coverartarchive hosts) — load it via imageUrl() like movie posters
// so the auth token is attached and browsers never hotlink external hosts.
function ArtistImage({ url, name }: { url?: string; name: string }) {
  const [err, setErr] = useState(false);
  const src = url ? api.requests.imageUrl(url) : '';
  if (!src || err) {
    return (
      <div className="w-full h-full grid place-items-center bg-ink-700 text-slate-600">
        <Icon.Music size={30} />
      </div>
    );
  }
  return <img src={src} alt={name} loading="lazy" onError={() => setErr(true)} className="w-full h-full object-cover" />;
}

// ---- Music: artist result card ----
function MusicCard({ artist, busy, requested, label, onRequest }: {
  artist: MusicResult;
  busy: boolean;
  requested: boolean;
  label: string;
  onRequest: () => void;
}) {
  const subtitle = [artist.type, artist.disambiguation].filter(Boolean).join(' • ');
  return (
    <div className="group overflow-hidden rounded-xl bg-ink-850 transition-colors hover:bg-ink-700 flex flex-col">
      <div className="relative w-full aspect-square overflow-hidden">
        <ArtistImage url={artist.posterUrl} name={artist.name} />
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
        {requested && (
          <div className="absolute bottom-2 left-2 flex rounded bg-ink-950">
            <Badge color="green">✓ {label}</Badge>
          </div>
        )}
      </div>
      <div className="p-2.5 flex flex-col gap-2 flex-1">
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white leading-tight line-clamp-2">{artist.name}</p>
          {subtitle && <p className="text-[11px] muted mt-0.5 line-clamp-1">{subtitle}</p>}
        </div>
        {requested ? (
          <div className="mt-auto flex items-center justify-center gap-1.5 min-h-[40px] text-xs font-medium text-accent-green">
            <Icon.Check size={14} /> {label}
          </div>
        ) : (
          <button
            onClick={onRequest}
            disabled={busy}
            className="btn-primary !py-2 !px-3 w-full mt-auto text-xs gap-1.5 min-h-[40px] disabled:opacity-60"
          >
            {busy ? <Spinner size={14} /> : <><Icon.Music size={14} /> Request</>}
          </button>
        )}
      </div>
    </div>
  );
}

/** A block that says what does not work right now, with a way to try again. */
function Trouble({ title, text, onRetry, busy }: { title: string; text: string; onRetry: () => void; busy?: boolean }) {
  return (
    <div role="status" className="card p-6 mb-10 text-center">
      <p className="text-white font-semibold">{title}</p>
      <p className="muted text-sm mt-1 max-w-md mx-auto [text-wrap:balance]">{text}</p>
      <button onClick={onRetry} disabled={busy} className="btn-secondary mt-4 gap-2 min-h-[44px] disabled:opacity-60">
        {busy ? <Spinner size={14} /> : <Icon.Refresh size={15} />} Try again
      </button>
    </div>
  );
}

export default function Requests() {
  const navigate = useNavigate();
  const accountId = useAuth(state => state.user?.id ?? null);
  const localScopeKey = accountId ? requestMetaStorageKey(accountId) : null;
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(true);
  const [online, setOnline] = useState(true);

  const [query, setQuery] = useState('');
  const debounced = useDebounced(query.trim(), 350);
  const [results, setResults] = useState<Result[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState(false);
  const [searchedFor, setSearchedFor] = useState(''); // the words `results` belong to
  const [searchTry, setSearchTry] = useState(0);
  const [statusError, setStatusError] = useState(false);
  const [staticLoading, setStaticLoading] = useState(true);
  const [mineError, setMineError] = useState(false);
  const alive = useRef(true);

  const [trending, setTrending] = useState<Result[]>([]);
  const [myRequests, setMyRequests] = useState<MyRequest[]>([]);

  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<Result | null>(null);
  const [sent, setSent] = useState(0); // requests made here: the season list reloads after one
  const loadLocalState = () => ({
    meta: loadRequestMeta(accountId),
    dismissed: new Set(loadRequestDismissed(accountId)),
  });
  const [localSnapshot, setLocalSnapshot] = useState(() => ({
    scopeKey: localScopeKey,
    value: loadLocalState(),
  }));
  const visibleLocalSnapshot = switchScopedSnapshot(localSnapshot, localScopeKey, loadLocalState);
  if (visibleLocalSnapshot !== localSnapshot) setLocalSnapshot(visibleLocalSnapshot);
  const { meta, dismissed } = visibleLocalSnapshot.value;

  const searchReq = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  // ---- Music mode (Lidarr-backed) ----
  // The tab lives in ?mode= (movies is the default and leaves the URL clean) so
  // a reload, Back or a shared /requests?mode=music link returns to it.
  const [modeParams, setModeParams] = useSearchParams();
  const wantedMode = modeParams.get('mode');
  const [mode, setModeState] = useState<'movies' | 'music' | 'books'>(wantedMode === 'music' || wantedMode === 'books' ? wantedMode : 'movies');
  const setMode = (next: 'movies' | 'music' | 'books') => {
    setModeState(next);
    setModeParams(previous => {
      const params = new URLSearchParams(previous);
      if (next === 'movies') params.delete('mode'); else params.set('mode', next);
      return params;
    }, { replace: true });
  };
  // A ?mode= link followed while already on the page (e.g. a notification).
  useEffect(() => {
    setModeState(wantedMode === 'music' || wantedMode === 'books' ? wantedMode : 'movies');
  }, [wantedMode]);
  // ---- Audiobook mode (AudioBook Bay + bookarr); hidden for members without audiobooks ----
  const [booksConfigured, setBooksConfigured] = useState(false);
  const [booksOnline, setBooksOnline] = useState(false);
  const [booksCanRequest, setBooksCanRequest] = useState(false);
  const [musicConfigured, setMusicConfigured] = useState(false);
  const [musicOnline, setMusicOnline] = useState(false);
  const [musicQuery, setMusicQuery] = useState('');
  const musicDebounced = useDebounced(musicQuery.trim(), 350);
  const [musicResults, setMusicResults] = useState<MusicResult[]>([]);
  const [musicSearching, setMusicSearching] = useState(false);
  const [musicBusy, setMusicBusy] = useState<Set<string>>(new Set());
  const [musicRequested, setMusicRequested] = useState<Set<string>>(new Set());
  const [musicError, setMusicError] = useState(false);
  const [musicTry, setMusicTry] = useState(0);
  const [musicMineError, setMusicMineError] = useState(false);
  const [musicTrending, setMusicTrending] = useState<MusicResult[]>([]);
  const [musicMine, setMusicMine] = useState<MusicRequest[]>([]);
  const [musicStaticLoading, setMusicStaticLoading] = useState(true);

  const loadMusicMine = () => api.requests.musicMine()
    .then(m => { setMusicMine(m || []); setMusicMineError(false); setMusicOnline(true); })
    .catch(() => setMusicMineError(true));

  // Trending chart + my music requests (shown when the music search is empty).
  const loadMusicStatic = () => {
    Promise.allSettled([
      api.requests.musicTrending().then(t => setMusicTrending(t || [])),
      loadMusicMine(),
    ]).then(() => setMusicStaticLoading(false));
  };
  const musicSearchReq = useRef(0);
  const musicInputRef = useRef<HTMLInputElement>(null);

  const keyFor = (r: { mediaType: string; tmdbId: number }) => `${r.mediaType}:${r.tmdbId}`;

  // Merge title/poster metadata from search/trending/created items into the persistent cache.
  const cacheMeta = (items: { mediaType: string; tmdbId?: number; title?: string; posterUrl?: string; year?: string }[]) => {
    setLocalSnapshot(previous => {
      const current = switchScopedSnapshot(previous, localScopeKey, loadLocalState);
      const next = { ...current.value.meta }; let changed = false;
      for (const it of items) {
        if (!it.tmdbId || isRawId(it.title)) continue;
        if (it.mediaType !== 'movie' && it.mediaType !== 'tv') continue;
        const k = metaKey(it.mediaType, it.tmdbId);
        const cur = next[k];
        if (!cur || cur.title !== it.title || (!cur.posterUrl && it.posterUrl)) {
          next[k] = { title: it.title!, posterUrl: it.posterUrl || cur?.posterUrl, year: it.year || cur?.year, mediaType: it.mediaType };
          changed = true;
        }
      }
      if (!changed) return current;
      saveRequestMeta(accountId, next);
      return { scopeKey: localScopeKey, value: { ...current.value, meta: next } };
    });
  };

  // Resolve a raw "#<tmdbId>" request into a real title + poster using the cache.
  const enrichReq = (req: MyRequest) => {
    const m = meta[metaKey(req.mediaType, req.tmdbId)];
    const known = !isRawId(req.title) ? req.title : m?.title;
    return {
      ...req,
      resolvedName: known,                                            // real title, if we have one (for library matching)
      displayTitle: known || (req.mediaType === 'movie' ? 'Movie request' : 'TV request'),
      posterUrl: req.posterUrl || m?.posterUrl,
    };
  };

  const loadMine = () => api.requests.list()
    .then(m => { setMyRequests(m || []); setMineError(false); return true; })
    .catch(() => { setMineError(true); return false; });

  const loadStatic = async () => {
    setStaticLoading(true);
    await Promise.all([
      api.requests.trending().then((tr: Result[]) => {
        const list = dedupeResults(tr || []);
        setTrending(list);
        cacheMeta(list);
      }).catch(() => {}),
      loadMine(),
    ]);
    if (alive.current) setStaticLoading(false);
  };

  // Hide a submitted request from the local list (jellyseerr exposes no cancel endpoint).
  const dismiss = (ids: number[]) => {
    setLocalSnapshot(previous => {
      const current = switchScopedSnapshot(previous, localScopeKey, loadLocalState);
      const dismissed = new Set(current.value.dismissed);
      for (const id of ids) dismissed.add(id);
      saveRequestDismissed(accountId, dismissed);
      return { scopeKey: localScopeKey, value: { ...current.value, dismissed } };
    });
    toast('Removed from your list', 'info', 'Hidden here — this does not affect an in-progress download.');
  };

  // Deep-link straight to a specific library title when possible, else fall back to the library.
  const openInLibrary = async (title: string | undefined, mediaType: string, libraryId?: string, year?: string) => {
    const page = mediaType === 'movie' ? '/movies' : '/tv';
    if (libraryId) { navigate(`${page}?item=${encodeURIComponent(libraryId)}`); return; }
    const fallback = () => navigate(page);
    if (!title) return fallback();
    try {
      const results = await api.media.search(title);
      const n = normTitle(title);
      // Only the title itself: another film that looks like it is worse than the full list.
      const same = results.filter(m => m.type === (mediaType === 'movie' ? 'Movie' : 'Series') && !!n && normTitle(m.name) === n);
      const match = same.find(m => year && String(m.year) === year) || same[0];
      if (match) { navigate(`${page}?item=${match.id}`); return; }
    } catch { /* fall through */ }
    fallback();
  };

  // Initial load, and "Try again" when the services could not be reached.
  const load = async () => {
    setLoading(true);
    try {
      const st = await api.requests.status();
      if (!alive.current) return;
      setStatusError(false);
      // Music state first: Lidarr is independent of Jellyseerr, so the Music tab
      // must survive Jellyseerr being unconfigured or down.
      setMusicConfigured(!!st?.music?.configured);
      setMusicOnline(!!st?.music?.online);
      setBooksConfigured(!!st?.books?.configured);
      setBooksOnline(!!(st?.books?.live ?? st?.books?.online));
      setBooksCanRequest(!!st?.books?.requests);
      // A ?mode= link to a kind this account cannot use falls back to the default tab.
      if ((wantedMode === 'books' && !st?.books?.configured) || (wantedMode === 'music' && !st?.music?.configured)) setMode('movies');
      if (st?.music?.configured) loadMusicStatic();
      if (!st?.configured) {
        setConfigured(false);
        if (wantedMode === 'books' && st?.books?.configured) setMode('books');
        else if (st?.music?.configured) setMode('music');
        else if (st?.books?.configured) setMode('books');
        setLoading(false);
        return;
      }
      setConfigured(true);
      setOnline(!!st.online);
      void loadStatic();
    } catch {
      if (alive.current) setStatusError(true);
    } finally {
      if (alive.current) setLoading(false);
    }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Offline: ask again, and only when the service answers fetch the rest.
  const [checking, setChecking] = useState(false);
  const recheck = async () => {
    setChecking(true);
    try {
      const st = await api.requests.status();
      if (!alive.current) return;
      setOnline(!!st?.online);
      if (st?.online) { setSearchTry(n => n + 1); await loadStatic(); }
    } catch { /* still away */ }
    finally { if (alive.current) setChecking(false); }
  };

  // Live polling of my requests so statuses update without a reload.
  useEffect(() => {
    if (!configured || loading || statusError) return;
    const t = setInterval(() => {
      if (document.hidden) return;
      if (online) void loadMine(); else void recheck();
    }, 20000);
    return () => clearInterval(t);
  }, [configured, loading, statusError, online]); // eslint-disable-line react-hooks/exhaustive-deps

  // Same for music: download progress moves as Lidarr grabs albums.
  useEffect(() => {
    if (!musicConfigured) return;
    const t = setInterval(() => {
      if (!document.hidden) void loadMusicMine();
    }, 20000);
    return () => clearInterval(t);
  }, [musicConfigured]);

  // Debounced search
  useEffect(() => {
    if (!configured) return;
    if (!debounced) { searchReq.current++; setResults([]); setSearching(false); setSearchError(false); setSearchedFor(''); return; }
    const id = ++searchReq.current;
    setSearching(true);
    api.requests.search(debounced)
      .then(res => { if (id === searchReq.current) { const list = dedupeResults(res || []); setResults(list); cacheMeta(list); setSearchError(false); } })
      .catch(() => { if (id === searchReq.current) { setResults([]); setSearchError(true); } })
      .finally(() => { if (id === searchReq.current) { setSearching(false); setSearchedFor(debounced); } });
  }, [debounced, configured, searchTry]); // eslint-disable-line react-hooks/exhaustive-deps

  // Debounced artist search (music mode)
  useEffect(() => {
    if (!musicConfigured) return;
    if (!musicDebounced) { musicSearchReq.current++; setMusicResults([]); setMusicSearching(false); setMusicError(false); return; }
    const id = ++musicSearchReq.current;
    setMusicSearching(true);
    api.requests.musicSearch(musicDebounced)
      .then(res => { if (id === musicSearchReq.current) { setMusicResults(res || []); setMusicError(false); setMusicOnline(true); } })
      .catch(() => { if (id === musicSearchReq.current) { setMusicResults([]); setMusicError(true); setMusicOnline(false); } })
      .finally(() => { if (id === musicSearchReq.current) setMusicSearching(false); });
  }, [musicDebounced, musicConfigured, musicTry]);

  // `seasons` (TV only): "1,3" from the season picker; default all seasons.
  const doRequest = async (item: Result, seasons?: string) => {
    const k = keyFor(item);
    if (busy.has(k)) return;
    setBusy(prev => new Set(prev).add(k));
    cacheMeta([item]); // remember its title/poster so "My requests" can render it
    try {
      const res = item.mediaType === 'movie' ? await api.requests.create('movie', item.tmdbId)
        : await api.requests.create('tv', item.tmdbId, seasons || 'all');
      // What is already here of a series can still be watched; a double request may be here or on its way already.
      const keep = item.status === 4 || (res?.already && (item.status === 3 || item.status === 5));
      setOverrides(prev => ({ ...prev, [k]: keep ? item.status! : 2 }));
      setSent(n => n + 1);
      if (res?.already) toast('Already requested', 'info', `Somebody already asked for “${item.title}”, or it is in the library.`);
      else toast(`Requested “${item.title}”`, 'success', 'You will be notified when it is available.');
      // refresh my requests in the background
      void loadMine();
    } catch {
      toast('That did not work', 'error', `“${item.title}” was not requested. Try again in a few minutes.`);
    } finally {
      setBusy(prev => { const n = new Set(prev); n.delete(k); return n; });
    }
  };

  // Add an artist to Lidarr (monitored + auto-search its discography) = the "request".
  // Search results carry a MusicBrainz id; trending chart entries only a name.
  const doRequestMusic = async (artist: MusicResult) => {
    const id = artist.foreignArtistId || artist.name;
    if (musicBusy.has(id)) return;
    setMusicBusy(prev => new Set(prev).add(id));
    try {
      const res = await api.requests.requestMusic(
        artist.foreignArtistId ? { foreignArtistId: artist.foreignArtistId } : { name: artist.name },
      );
      if (res?.ok) {
        // Mark every identity of this artist requested: search cards key by MBID,
        // trending cards by chart name, and the server may return a canonical name.
        setMusicRequested(prev => {
          const n = new Set(prev).add(id).add(artist.name);
          if (res.name) n.add(res.name);
          return n;
        });
        toast(
          res.already ? 'Already in your library' : 'Added to your music library',
          res.already ? 'info' : 'success',
          res.name || artist.name,
        );
        void loadMusicMine();
      } else {
        toast('That did not work', 'error', `${artist.name} was not requested. Try again in a few minutes.`);
      }
    } catch {
      toast('That did not work', 'error', `${artist.name} was not requested. Try again in a few minutes.`);
    } finally {
      setMusicBusy(prev => { const n = new Set(prev); n.delete(id); return n; });
    }
  };

  // Shared card renderer for music search results and the trending rail.
  const musicCard = (a: MusicResult) => {
    const id = a.foreignArtistId || a.name;
    const alreadyReq = musicRequested.has(id) || musicRequested.has(a.name);
    const requested = alreadyReq || a.status === 'requested' || a.status === 'available';
    const label = (a.status === 'available' && !alreadyReq) ? 'In library' : 'Requested';
    return (
      <MusicCard
        key={id}
        artist={a}
        busy={musicBusy.has(id)}
        requested={requested}
        label={label}
        onRequest={() => doRequestMusic(a)}
      />
    );
  };

  const overrideFor = (r: Result) => overrides[keyFor(r)];

  const visibleRequests = useMemo(() => groupRequests(myRequests.filter(r => !dismissed.has(r.id))), [myRequests, dismissed]);

  const summary = useMemo(() => {
    let pending = 0, processing = 0, available = 0;
    for (const r of visibleRequests) {
      const t = reqState(r).tone;
      if (t === 'pending') pending++;
      else if (t === 'processing') processing++;
      else if (t === 'available') available++;
    }
    return { pending, processing, available };
  }, [visibleRequests]);

  const showTrending = !debounced;
  const modeOnline = mode === 'music' ? musicOnline : mode === 'books' ? booksOnline : online;
  const modes = ([['movies', configured], ['music', musicConfigured], ['books', booksConfigured]] as const)
    .filter(([, on]) => on).map(([m]) => m);

  if (loading) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Request Movies & TV" subtitle="Search and request titles for your library" icon={<NavIcon.PlusRequest size={26} />} />
        <div className="h-14 rounded-2xl bg-ink-850 animate-pulse mb-8" />
        <GridSkeleton />
      </div>
    );
  }

  if (statusError) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Request Movies & TV" subtitle="Search and request titles for your library" icon={<NavIcon.PlusRequest size={26} />} />
        <Trouble title="Requests could not be loaded" text="Aerie did not answer. Check your connection and try again." onRetry={() => void load()} />
      </div>
    );
  }

  if (!configured && !musicConfigured && !booksConfigured) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Request Movies & TV" subtitle="Search and request titles for your library" icon={<NavIcon.PlusRequest size={26} />} />
        <EmptyState
          icon={<Icon.Sparkles size={30} />}
          title="Requests are not set up yet"
          subtitle="An admin can turn them on by connecting Jellyseerr in Settings."
        />
      </div>
    );
  }

  return (
    <div className="animate-fade-in">
      <PageHeader
        title={mode === 'music' ? 'Request Music' : mode === 'books' ? 'Request Audiobooks' : 'Request Movies & TV'}
        subtitle={mode === 'music' ? 'Search for an artist to add their music to your library'
          : mode === 'books' ? 'Browse by category or search, and it lands in Audiobooks'
            : 'Search for a title and ask for it to be added'}
        icon={mode === 'music' ? <NavIcon.Music size={26} /> : mode === 'books' ? <NavIcon.Book size={26} /> : <NavIcon.PlusRequest size={26} />}
        actions={
          <span className={cx('chip gap-1.5 text-xs', modeOnline ? 'text-accent-green' : 'text-slate-400')}>
            <span className={cx('w-2 h-2 rounded-full', modeOnline ? 'bg-accent-green' : 'bg-slate-500')} />
            {modeOnline ? 'Online' : mode === 'books' && booksConfigured ? 'Feed offline' : 'Offline'}
          </span>
        }
      />

      {/* ---- Mode switcher (Movies & TV / Music / Audiobooks) — only when 2+ modes work ---- */}
      {modes.length > 1 && (
        <div className="flex mb-6 overflow-x-auto">
          <div role="tablist" aria-label="Request type" className="inline-flex items-center gap-1 p-1 rounded-xl bg-ink-850 border border-ink-600">
            {modes.map(m => (
              <button
                key={m}
                role="tab"
                aria-selected={mode === m}
                onClick={() => setMode(m)}
                className={cx(
                  'inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold whitespace-nowrap transition-colors min-h-[40px]',
                  mode === m ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700',
                )}
              >
                {m === 'music' ? <Icon.Music size={16} /> : m === 'books' ? <Icon.Book size={16} /> : <Icon.Movie size={16} />}
                {m === 'music' ? 'Music' : m === 'books' ? 'Audiobooks' : 'Movies & TV'}
              </button>
            ))}
          </div>
        </div>
      )}

      {mode === 'books' ? (
        <AudiobookRequests canRequest={booksCanRequest} onOnline={setBooksOnline} />
      ) : mode === 'movies' ? (
      <>
      {/* ---- Search bar ---- */}
      <div className="sticky top-0 z-20 -mx-1 px-1 py-2 mb-6 bg-ink-950">
        <div className="relative">
          <div className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none">
            {searching ? <Spinner size={18} /> : <Icon.Search size={20} />}
          </div>
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search for a movie or TV show…"
            autoComplete="off"
            className="input w-full !pl-12 !pr-11 !py-3.5 text-base rounded-2xl"
          />
          {query && (
            <button
              onClick={() => { setQuery(''); inputRef.current?.focus(); }}
              className="absolute right-3 top-1/2 -translate-y-1/2 icon-btn"
              aria-label="Clear search"
            >
              <Icon.Close size={18} />
            </button>
          )}
        </div>
      </div>

      {/* ---- Search results ---- */}
      {!showTrending && (
        <div className="mb-10">
          {results.length === 0 && (searching || searchedFor !== debounced) ? (
            <GridSkeleton />
          ) : searchError ? (
            <Trouble title="The search did not work" text="Movies and TV shows can't be searched right now. This is not about your words: try again in a moment."
              onRetry={() => setSearchTry(n => n + 1)} />
          ) : results.length === 0 ? (
            <EmptyState icon={<Icon.Search size={28} />} title="No results" subtitle={`Nothing found for “${debounced}”. Check the spelling, or try fewer words or the original title.`} />
          ) : (
            <>
              <div className="flex items-baseline justify-between mb-4">
                <h2 className="section-title">Results</h2>
                <span className="muted text-sm">{results.length} title{results.length === 1 ? '' : 's'}</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                {results.map(r => (
                  <ResultCard
                    key={`${r.mediaType}-${r.id}`}
                    item={r}
                    busy={busy.has(keyFor(r))}
                    overrideStatus={overrideFor(r)}
                    onOpen={() => setSelected(r)}
                    onRequest={() => doRequest(r)}
                    onWatch={() => openInLibrary(r.title, r.mediaType, r.jellyfinMediaId, r.year)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {/* ---- Service away / still loading (empty search) ---- */}
      {showTrending && !online && (
        <Trouble title="Requests are away for a moment" text="Movies and TV shows can't be requested right now. What you asked for before is safe, and this page comes back by itself."
          onRetry={() => void recheck()} busy={checking} />
      )}
      {showTrending && online && staticLoading && trending.length === 0 && <div className="mb-10"><GridSkeleton count={6} /></div>}

      {/* ---- Trending (empty search) ---- */}
      {showTrending && trending.length > 0 && (
        <div className="mb-10">
          <div className="flex items-center gap-2 mb-4">
            <Icon.Bolt size={18} className="text-brand-500" />
            <h2 className="section-title !mb-0">Trending now</h2>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
            {trending.map(r => (
              <ResultCard
                key={`${r.mediaType}-${r.id}`}
                item={r}
                busy={busy.has(keyFor(r))}
                overrideStatus={overrideFor(r)}
                onOpen={() => setSelected(r)}
                onRequest={() => doRequest(r)}
                onWatch={() => openInLibrary(r.title, r.mediaType, r.jellyfinMediaId, r.year)}
              />
            ))}
          </div>
        </div>
      )}

      {/* ---- My requests ---- */}
      {showTrending && (online || visibleRequests.length > 0) && (
        <div className="mb-4">
          <div className="flex items-center gap-2 mb-4 flex-wrap">
            <Icon.Clock size={18} className="text-brand-500" />
            <h2 className="section-title !mb-0">My requests</h2>
            {visibleRequests.length > 0 && (
              <div className="flex items-center gap-1.5 ml-auto flex-wrap">
                {summary.pending > 0 && (
                  <span className="chip !py-0.5 !px-2 text-[11px] gap-1 text-accent-amber">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent-amber" />{summary.pending} waiting
                  </span>
                )}
                {summary.processing > 0 && (
                  <span className="chip !py-0.5 !px-2 text-[11px] gap-1 text-accent-cyan">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent-cyan" />{summary.processing} on the way
                  </span>
                )}
                {summary.available > 0 && (
                  <span className="chip !py-0.5 !px-2 text-[11px] gap-1 text-accent-green">
                    <span className="w-1.5 h-1.5 rounded-full bg-accent-green" />{summary.available} ready
                  </span>
                )}
              </div>
            )}
          </div>
          {visibleRequests.length === 0 && mineError ? (
            <Trouble title="Your requests could not be loaded" text="They are safe, only the list did not come through." onRetry={() => void loadMine()} />
          ) : visibleRequests.length === 0 && staticLoading ? (
            <div className="h-24 rounded-xl bg-ink-850 animate-pulse" />
          ) : visibleRequests.length === 0 ? (
            <div className="card p-8 text-center">
              <p className="muted text-sm">You haven't requested anything yet. Search above to add movies and shows.</p>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {visibleRequests.map(req => {
                const e = enrichReq(req);
                const s = reqState(req);
                const watchable = s.tone === 'available';
                return (
                  <div key={req.id} className="card p-3 flex gap-3">
                    <div className="w-14 h-[84px] shrink-0 rounded-lg overflow-hidden bg-ink-700">
                      <Poster url={e.posterUrl} title={e.displayTitle} />
                    </div>
                    <div className="flex-1 min-w-0 flex flex-col">
                      <div className="flex items-start gap-2">
                        <p className="text-sm font-semibold text-white leading-tight line-clamp-2 flex-1">{e.displayTitle}</p>
                        <button
                          onClick={() => dismiss(req.ids)}
                          className="icon-btn !p-1 -mr-1 -mt-0.5 shrink-0 text-slate-500 hover:text-white"
                          aria-label={`Remove ${e.displayTitle} from your list`}
                          title="Remove from list"
                        >
                          <Icon.Close size={15} />
                        </button>
                      </div>
                      <div className="flex items-center gap-2 mt-1.5 flex-wrap">
                        <span className="chip !py-0.5 !px-2 text-[10px] gap-1">
                          {req.mediaType === 'movie' ? <Icon.Movie size={10} /> : <Icon.TV size={10} />}
                          {req.mediaType === 'movie' ? 'Movie' : 'TV'}
                        </span>
                        <Badge color={s.color}>
                          <StateIcon icon={s.icon} size={11} />
                          {s.label}
                        </Badge>
                      </div>
                      {/* progress feel */}
                      {s.tone !== 'declined' && (
                        <ProgressBar
                          value={s.progress}
                          className={cx('mt-2', s.tone === 'processing' && 'animate-pulse')}
                          color={s.tone === 'available' ? 'bg-accent-green' : s.tone === 'processing' ? 'bg-accent-cyan' : 'bg-accent-amber'}
                        />
                      )}
                      <div className="flex items-center gap-2 mt-auto pt-1.5">
                        <p className="text-[11px] muted truncate flex-1">
                          {[s.detail, req.createdAt ? formatRelative(req.createdAt) : ''].filter(Boolean).join(' · ')}
                        </p>
                        {watchable && (
                          <button
                            onClick={() => openInLibrary(e.resolvedName, req.mediaType, req.jellyfinMediaId)}
                            className="btn-ghost !py-1 !px-2 text-[11px] gap-1 text-accent-green shrink-0"
                          >
                            <Icon.Play size={11} /> Watch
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
      )}
      </>
      ) : (
        <div className="animate-fade-in">
          {/* ---- Music search bar ---- */}
          <div className="sticky top-0 z-20 -mx-1 px-1 py-2 mb-6 bg-ink-950">
            <div className="relative">
              <div className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none">
                {musicSearching ? <Spinner size={18} /> : <Icon.Search size={20} />}
              </div>
              <input
                ref={musicInputRef}
                value={musicQuery}
                onChange={e => setMusicQuery(e.target.value)}
                placeholder="Search for an artist…"
                autoComplete="off"
                className="input w-full !pl-12 !pr-11 !py-3.5 text-base rounded-2xl"
              />
              {musicQuery && (
                <button
                  onClick={() => { setMusicQuery(''); musicInputRef.current?.focus(); }}
                  className="absolute right-3 top-1/2 -translate-y-1/2 icon-btn"
                  aria-label="Clear search"
                >
                  <Icon.Close size={18} />
                </button>
              )}
            </div>
          </div>

          {/* ---- Music: trending + my requests (empty search) or results ---- */}
          {!musicDebounced ? (
            musicStaticLoading && musicTrending.length === 0 && musicMine.length === 0 ? (
              <GridSkeleton count={6} />
            ) : musicTrending.length === 0 && musicMine.length === 0 ? (
              <EmptyState
                icon={<Icon.Music size={30} />}
                title="Search any artist to add their music to your library"
                subtitle="Find any artist and Aerie will fetch their discography into your library."
              />
            ) : (
              <>
                {musicTrending.length > 0 && (
                  <div className="mb-10">
                    <div className="flex items-center gap-2 mb-4">
                      <Icon.Bolt size={18} className="text-brand-500" />
                      <h2 className="section-title !mb-0">Trending now</h2>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                      {musicTrending.map(musicCard)}
                    </div>
                  </div>
                )}
                <div className="mb-4">
                  <div className="flex items-center gap-2 mb-4">
                    <Icon.Clock size={18} className="text-brand-500" />
                    <h2 className="section-title !mb-0">My requests</h2>
                  </div>
                  {musicMine.length === 0 && musicMineError ? (
                    <Trouble title="Your requests could not be loaded" text="They are safe, only the list did not come through." onRetry={() => void loadMusicMine()} />
                  ) : musicMine.length === 0 ? (
                    <div className="card p-8 text-center">
                      <p className="muted text-sm">You haven't requested any music yet. Search above or pick a trending artist.</p>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                      {musicMine.map(mr => {
                        // Server: requested | downloading | available (maybe partial) | stalled | removed.
                        const s = mr.status as MusicRequest['status'] | 'stalled';
                        const partial = (mr as { partial?: boolean }).partial === true;
                        const badge = s === 'available' ? { color: 'green' as const, icon: 'check' as const, label: 'In library' }
                          : s === 'downloading' ? { color: 'cyan' as const, icon: 'download' as const, label: 'Downloading' }
                          : s === 'removed' ? { color: 'slate' as const, icon: 'close' as const, label: 'Removed' }
                          : s === 'stalled' ? { color: 'amber' as const, icon: 'clock' as const, label: 'Nothing found yet' }
                          : { color: 'amber' as const, icon: 'clock' as const, label: 'Searching' };
                        return (
                          <div key={mr.foreignArtistId || mr.name} className="card p-3 flex gap-3">
                            <div className="w-14 h-14 shrink-0 rounded-lg overflow-hidden bg-ink-700">
                              <ArtistImage url={mr.posterUrl} name={mr.name} />
                            </div>
                            <div className="flex-1 min-w-0 flex flex-col">
                              <div className="flex items-start gap-2">
                                <p className="text-sm font-semibold text-white leading-tight line-clamp-1 flex-1">{mr.name}</p>
                                <Badge color={badge.color}>
                                  <StateIcon icon={badge.icon} size={11} />
                                  {badge.label}
                                </Badge>
                              </div>
                              {s !== 'removed' && (
                                <ProgressBar
                                  value={s === 'available' ? 100 : s === 'downloading' ? Math.max(5, mr.percent) : 8}
                                  className={cx('mt-2', s === 'downloading' && 'animate-pulse')}
                                  color={s === 'available' ? 'bg-accent-green' : s === 'downloading' ? 'bg-accent-cyan' : 'bg-accent-amber'}
                                />
                              )}
                              <div className="flex items-center gap-2 mt-auto pt-1.5">
                                <p className="text-[11px] muted truncate flex-1">
                                  {[mr.createdAt ? formatRelative(mr.createdAt) : '', partial && mr.percent > 0 ? `${mr.percent}% of discography` : '']
                                    .filter(Boolean).join(' · ')}
                                </p>
                                {s === 'available' && (
                                  <button
                                    onClick={() => navigate(`/music?tab=artists&q=${encodeURIComponent(mr.name)}`)}
                                    className="btn-ghost !py-1 !px-2 text-[11px] gap-1 text-accent-green shrink-0"
                                  >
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
            )
          ) : musicSearching && musicResults.length === 0 ? (
            <div className="grid place-items-center py-24 text-brand-400">
              <Spinner size={32} />
            </div>
          ) : musicError ? (
            <Trouble title="The search did not work" text="Artists can't be searched right now. This is not about your words: try again in a moment."
              onRetry={() => setMusicTry(n => n + 1)} />
          ) : musicResults.length === 0 ? (
            <EmptyState
              icon={<Icon.Search size={28} />}
              title="No artists found"
              subtitle={`Nothing found for “${musicDebounced}”. Try another name.`}
            />
          ) : (
            <div className="mb-10">
              <div className="flex items-baseline justify-between mb-4">
                <h2 className="section-title">Artists</h2>
                <span className="muted text-sm">{musicResults.length} result{musicResults.length === 1 ? '' : 's'}</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
                {musicResults.map(musicCard)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ---- Detail modal ---- */}
      <Modal open={!!selected} onClose={() => setSelected(null)} size="lg" bleed>
        {selected && (() => {
          const avail = availFor(overrideFor(selected) ?? selected.status);
          const k = keyFor(selected);
          return (
            <div className="-m-5">
              <div className="relative h-44 sm:h-56 overflow-hidden rounded-t-2xl bg-ink-700">
                {selected.backdropUrl || selected.posterUrl
                  ? <img src={api.requests.imageUrl((selected.backdropUrl || selected.posterUrl)!)} alt="" className="w-full h-full object-cover" />
                  : <div className="w-full h-full bg-ink-700" />}
                <button aria-label="Close" onClick={() => setSelected(null)} className="absolute top-3 right-3 icon-btn !w-11 !h-11 bg-ink-950 text-white"><Icon.Close size={18} /></button>
              </div>
              <div className="px-5 sm:px-6 pb-6 -mt-16 relative flex gap-4">
                <div className="w-24 sm:w-32 shrink-0 self-start rounded-xl overflow-hidden ring-[5px] ring-ink-850 bg-ink-700 aspect-[2/3]">
                  <Poster url={selected.posterUrl} title={selected.title} />
                </div>
                <div className="flex-1 min-w-0 pt-16 sm:pt-20">
                  <h2 className="text-2xl sm:text-3xl font-bold text-white leading-tight">{selected.title}</h2>
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-2 text-sm text-slate-300">
                    <span className="chip !py-0.5 !px-2 text-[11px] gap-1">
                      {selected.mediaType === 'movie' ? <Icon.Movie size={11} /> : <Icon.TV size={11} />}
                      {selected.mediaType === 'movie' ? 'Movie' : 'TV Series'}
                    </span>
                    {selected.year && <span>{selected.year}</span>}
                    {!!selected.rating && <span className="font-bold text-white gap-1.5 inline-flex items-center"><Icon.Star size={13} filled /> {selected.rating.toFixed(1)}</span>}
                  </div>
                </div>
              </div>
              <div className="px-5 sm:px-6 pb-6 -mt-2">
                {selected.overview && <p className="text-slate-300 text-sm leading-relaxed">{selected.overview}</p>}
                {/* TV: pick seasons (also lets a partly available series request the rest). */}
                {selected.mediaType === 'tv' && (overrideFor(selected) ?? selected.status) !== 5 && (overrideFor(selected) ?? selected.status) !== 2 && (
                  <div className="mt-5">
                    <SeasonPicker key={sent} tmdbId={selected.tmdbId} busy={busy.has(k)} onRequest={seasons => doRequest(selected, seasons)} />
                  </div>
                )}
                <div className="mt-5 flex flex-wrap gap-3">
                  {avail.kind === 'request' && selected.mediaType === 'tv' ? null : avail.kind === 'request' ? (
                    <button
                      onClick={() => doRequest(selected)}
                      disabled={busy.has(k)}
                      className="btn-primary !px-6 !py-3 gap-2 disabled:opacity-60"
                    >
                      {busy.has(k) ? <Spinner size={16} /> : <Icon.Plus size={18} />}
                      {selected.mediaType === 'tv' ? 'Request all seasons' : 'Request movie'}
                    </button>
                  ) : isWatchable(overrideFor(selected) ?? selected.status) ? (
                    <button
                      onClick={() => openInLibrary(selected.title, selected.mediaType, selected.jellyfinMediaId, selected.year)}
                      className="btn-primary !px-6 !py-3 gap-2"
                    >
                      <Icon.Play size={16} /> Watch now
                    </button>
                  ) : (
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-300 px-4 py-3 rounded-xl bg-ink-700">
                      <Icon.Clock size={18} className={AVAIL_TEXT[avail.color]} />
                      {avail.label}
                    </div>
                  )}
                  <button className="btn-secondary !px-5 !py-3" onClick={() => setSelected(null)}>Close</button>
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>
    </div>
  );
}
