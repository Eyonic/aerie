// Global state: auth, the app-wide media player (audio), and toast notifications.
import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { User, MediaItem, Book } from './model';
import {
  acknowledgeApiAuthMarker,
  api,
  configureApiCookieSessionSync,
  getToken,
  invalidateApiAccountScope,
  setApiAccountScope,
  setToken,
} from './api';
import { downloads } from './downloads';
import { accountScopedStorageKey } from './account-storage';
import { createAuthSync, type AuthSyncHandle, type AuthSyncReason } from './auth-sync';

// ---------- Auth ----------
interface AuthState {
  user: User | null;
  loading: boolean;
  /** The last session check got no answer from the server, so the session may still be good. */
  unreachable: boolean;
  /** Signed out here, while the server still has to be told. */
  signOutWaiting?: boolean;
  init: () => Promise<void>;
  login: (u: string, p: string, code?: string) => Promise<'ok' | 'needs2fa'>;
  logout: () => Promise<void>;
  setUser: (u: User) => void;
}

// Only the server can clear the session cookie. Until it has answered a sign-out,
// this mark keeps every later start from opening that account again.
const SIGN_OUT_PENDING_KEY = 'aerie_sign_out_pending';
let signOutPending = false;
let signingOut: Promise<boolean> | null = null;
function markSignOut(pending: boolean) {
  signOutPending = pending;
  try {
    if (pending) localStorage.setItem(SIGN_OUT_PENDING_KEY, '1');
    else localStorage.removeItem(SIGN_OUT_PENDING_KEY);
  } catch { /* storage can be disabled */ }
}
function isSignOutPending(): boolean {
  try { return localStorage.getItem(SIGN_OUT_PENDING_KEY) === '1'; } catch { return signOutPending; }
}
/** True once the server has ended the session, or says that it already was. */
function endRemoteSession(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout>;
  const run: Promise<boolean> = Promise.race([
    api.logout().then(() => true, error => error?.status === 401),
    new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 15_000); }),
  ]).then(ended => {
    clearTimeout(timer);
    // A newer sign-in or sign-out has taken over: this answer is not about that one.
    if (signingOut === run) { signingOut = null; if (ended) markSignOut(false); }
    return ended;
  });
  return signingOut = run;
}

let authOperation = 0;
let authSync: AuthSyncHandle | null = null;
let handledPeerMarker: string | null = null;
let peerMarkerListener: ((event: Event) => void) | null = null;
let invalidatedListener: (() => void) | null = null;

function stopPrivateMedia(removeSaved = false) {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('aerie:stop-private-media'));
  deactivatePlayerSession(removeSaved);
  usePlayer.getState().clear();
}

function lockLocalAuth(previousUserId: number | undefined, loading: boolean, invalidate = true, removeSaved = false): Promise<void> {
  stopPrivateMedia(removeSaved);
  const lock = downloads.lock(previousUserId).catch(() => undefined);
  setToken(null);
  if (invalidate) invalidateApiAccountScope();
  useAuth.setState({ user: null, loading });
  return lock;
}

function publishAuthChange(reason: AuthSyncReason) {
  const event = authSync?.publish(reason);
  if (!event) return;
  handledPeerMarker = event.marker;
  acknowledgeApiAuthMarker(event.marker);
}

async function revalidatePeerSession(operation: number) {
  try {
    if (isSignOutPending()) throw new Error('signed_out');
    const { user } = await api.me();
    if (operation !== authOperation) return;
    setApiAccountScope(user.id);
    try { await downloads.activate(user.id); }
    catch { await downloads.lock().catch(() => undefined); }
    if (operation !== authOperation) return;
    activatePlayerSession(user.id);
    useAuth.setState({ user, loading: false });
  } catch {
    if (operation !== authOperation) return;
    await downloads.lock().catch(() => undefined);
    deactivatePlayerSession(false);
    usePlayer.getState().clear();
    setToken(null);
    setApiAccountScope(null);
    useAuth.setState({ user: null, loading: false });
  }
}

function handlePeerSessionChange(marker: string, alreadyInvalidated = false) {
  if (!marker || marker === handledPeerMarker) return;
  handledPeerMarker = marker;
  acknowledgeApiAuthMarker(marker);
  const operation = ++authOperation;
  const previousUserId = useAuth.getState().user?.id;
  void lockLocalAuth(previousUserId, true, !alreadyInvalidated);
  void revalidatePeerSession(operation);
}

function startAuthSynchronization() {
  if (authSync || typeof window === 'undefined') return;
  authSync = createAuthSync(event => handlePeerSessionChange(event.marker));
  configureApiCookieSessionSync(authSync.enabled);

  peerMarkerListener = (event: Event) => {
    const marker = (event as CustomEvent<{ marker?: string }>).detail?.marker;
    if (marker) handlePeerSessionChange(marker, true);
  };
  invalidatedListener = () => {
    ++authOperation;
    const previousUserId = useAuth.getState().user?.id;
    void lockLocalAuth(previousUserId, false, false);
    publishAuthChange('session-invalidated');
  };
  window.addEventListener('aerie:peer-auth-marker', peerMarkerListener);
  window.addEventListener('aerie:auth-invalidated', invalidatedListener);
}

export function stopAuthSynchronization() {
  authSync?.close();
  authSync = null;
  configureApiCookieSessionSync(false);
  if (typeof window !== 'undefined') {
    if (peerMarkerListener) window.removeEventListener('aerie:peer-auth-marker', peerMarkerListener);
    if (invalidatedListener) window.removeEventListener('aerie:auth-invalidated', invalidatedListener);
  }
  peerMarkerListener = null;
  invalidatedListener = null;
}

export const useAuth = create<AuthState>((set, get) => ({
  user: null,
  loading: true,
  unreachable: false,
  init: async () => {
    startAuthSynchronization();
    const operation = ++authOperation;
    try {
      if (isSignOutPending()) {
        // Signing out drops the token, so one that is here now came from a newer sign-in.
        if (getToken()) markSignOut(false);
        else throw Object.assign(new Error('signed_out'), { status: await (signingOut ?? endRemoteSession()) ? 401 : 0 });
      }
      const { user } = await api.me();
      if (operation !== authOperation) return;
      setApiAccountScope(user.id);
      try { await downloads.activate(user.id); }
      catch { await downloads.lock().catch(() => undefined); }
      if (operation !== authOperation) return;
      activatePlayerSession(user.id);
      set({ user, loading: false, unreachable: false });
    } catch (error: any) {
      if (operation !== authOperation) return;
      // A stale or rejected session must not leave a previous account's player
      // queue or offline-cache binding alive in this tab.
      void downloads.lock().catch(() => undefined);
      deactivatePlayerSession(false);
      usePlayer.getState().clear();
      // Only a refusal ends the session. A server that is restarting or out of
      // reach must not make the apps forget their stored sign-in.
      const unreachable = error?.status !== 401;
      if (!unreachable) setToken(null);
      setApiAccountScope(null);
      set({ user: null, loading: false, unreachable, signOutWaiting: unreachable && isSignOutPending() });
    }
  },
  login: async (username, password, code) => {
    startAuthSynchronization();
    const operation = ++authOperation;
    // A sign-out that is still on its way would clear the new session's cookie.
    if (signingOut) await Promise.race([signingOut, new Promise(resolve => setTimeout(resolve, 5_000))]);
    signingOut = null;
    const res = await api.login(username, password, code);
    if (!('needs2fa' in res)) markSignOut(false);
    if (operation !== authOperation) throw new Error('account_session_changed');
    if ('needs2fa' in res) return 'needs2fa';
    const previous = get().user;
    if (previous?.id !== res.user.id) stopPrivateMedia();
    setToken(res.token);
    setApiAccountScope(res.user.id);
    // activate() locks a different account synchronously before its first
    // await; expose the new identity only after that lock has started.
    const activation = downloads.activate(res.user.id);
    set({ user: res.user, loading: false, unreachable: false });
    publishAuthChange('login');
    try { await activation; }
    catch { await downloads.lock().catch(() => undefined); }
    if (operation !== authOperation) throw new Error('account_session_changed');
    activatePlayerSession(res.user.id);
    try { await api.devices.heartbeat(navigator.platform || 'Web', 'web'); } catch { /* */ }
    return 'ok';
  },
  logout: async () => {
    // Start the authenticated server request before dropping the token, while
    // locking private local state synchronously for the current account.
    const operation = ++authOperation;
    const user = get().user;
    markSignOut(true);
    const remoteLogout = endRemoteSession().then(ended => {
      if (operation !== authOperation) return;
      publishAuthChange('logout');
      if (!ended) set({ unreachable: true, signOutWaiting: true });
    });
    const offlineLock = lockLocalAuth(user?.id, false, true, true);
    await Promise.all([remoteLogout, offlineLock]);
  },
  setUser: (user) => {
    startAuthSynchronization();
    markSignOut(false);
    setApiAccountScope(user.id);
    if (get().user?.id !== user.id) {
      ++authOperation;
      stopPrivateMedia();
    }
    // activate() immediately locks a different current scope before its first
    // await, so an account switch cannot briefly expose the old member's list.
    void downloads.activate(user.id).catch(() => downloads.lock(user.id).catch(() => undefined));
    activatePlayerSession(user.id);
    set({ user, loading: false, unreachable: false });
  },
}));

startAuthSynchronization();

// ---------- Global audio player (music / audiobooks / podcasts) ----------
export interface Track {
  id: string;
  title: string;
  subtitle?: string;
  artUrl?: string;
  streamUrl: string;
  kind: 'music' | 'audiobook' | 'podcast';
  durationSec?: number;
  startAt?: number;   // resume position in seconds (audiobooks)
  timelineOffsetSec?: number; // local stream position -> whole book position
  totalDurationSec?: number;
  workTitle?: string; // the book's own title when `title` names one file of it
  albumId?: string;
  artistId?: string;
  replayGain?: {
    trackDb?: number;
    albumDb?: number;
    trackPeak?: number;
    albumPeak?: number;
  };
  cast?: {
    source: 'jellyfin' | 'audiobookshelf';
    itemId: string;
    fileId?: string;
  };
}
interface PlayerState {
  queue: Track[];
  index: number;
  current: Track | null;
  playing: boolean;
  progress: number;   // 0..1
  currentTime: number;
  duration: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  normalizationEnabled: boolean;
  shuffle: boolean;
  repeat: 'off' | 'one' | 'all';
  selectionId: number;
  /** Queue positions still to come while shuffling. Shuffle reorders the queue
   * itself, so the list on screen is always the order that plays. */
  shuffleRemaining: number[];
  /** Track ids in the order from before shuffle; empty when nothing was shuffled. */
  unshuffled: string[];
  /** When and where the listener stopped a book or podcast; null once playing or moved. */
  pause: { at: number; positionSec: number } | null;
  playTrack: (t: Track, queue?: Track[]) => void;
  playQueue: (q: Track[], startIndex?: number) => void;
  playAt: (i: number) => void;
  playNext: (tracks: Track | Track[]) => void;
  addToQueue: (tracks: Track | Track[]) => void;
  clearUpcoming: () => void;
  toggle: () => void;
  next: () => void;
  prev: () => void;
  removeAt: (i: number) => void;
  moveTrack: (from: number, to: number) => void;
  setPlaying: (p: boolean) => void;
  setProgress: (t: number, d: number) => void;
  markPaused: (positionSec: number) => void;
  forgetPause: () => void;
  setVolume: (v: number) => void;
  setMuted: (m: boolean) => void;
  setPlaybackRate: (rate: number) => void;
  setNormalizationEnabled: (enabled: boolean) => void;
  consumeStartAt: () => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  clear: () => void;
}

const PLAYER_SESSION_VERSION = 1;
const PLAYER_SESSION_NAMESPACE = 'aerie-player-v1';
const MAX_SAVED_QUEUE = 500;
const MAX_SESSION_AGE_MS = 30 * 24 * 60 * 60 * 1000;

type SavedPlayerSession = {
  version: 1;
  accountId: number;
  savedAt: number;
  queue: Track[];
  index: number;
  positionSec: number;
  durationSec: number;
  volume: number;
  muted: boolean;
  playbackRate: number;
  normalizationEnabled?: boolean;
  shuffle: boolean;
  repeat: PlayerState['repeat'];
  unshuffled?: string[]; // missing only in a session from before shuffle reordered the queue
  listenedAt?: number; // last moment a book or podcast was playing
};

let activePlayerAccountId: number | null = null;
let persistPlayerTimer: ReturnType<typeof setTimeout> | null = null;

function playerStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

function playerSessionKey(accountId: number): string {
  return accountScopedStorageKey(PLAYER_SESSION_NAMESPACE, accountId);
}

function finiteNumber(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function safePlayerUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 4096) return undefined;
  try {
    if (typeof location === 'undefined') return value.startsWith('/') ? value : undefined;
    const url = new URL(value, location.origin);
    if (url.origin !== location.origin || url.username || url.password) return undefined;
    // Playback URLs authenticate with the HttpOnly session cookie. Never retain
    // legacy bearer credentials if an older server happened to return one.
    url.searchParams.delete('token');
    url.searchParams.delete('access_token');
    return value.startsWith('/') ? `${url.pathname}${url.search}${url.hash}` : url.toString();
  } catch { return undefined; }
}

function savedTrack(value: unknown): Track | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<Track>;
  const streamUrl = safePlayerUrl(raw.streamUrl);
  if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 512
    || typeof raw.title !== 'string' || !raw.title || raw.title.length > 1000
    || !streamUrl || !['music', 'audiobook', 'podcast'].includes(String(raw.kind))) return null;
  const track: Track = {
    id: raw.id,
    title: raw.title,
    streamUrl,
    kind: raw.kind as Track['kind'],
  };
  if (typeof raw.subtitle === 'string' && raw.subtitle.length <= 1000) track.subtitle = raw.subtitle;
  const artUrl = safePlayerUrl(raw.artUrl);
  if (artUrl) track.artUrl = artUrl;
  const durationSec = finiteNumber(raw.durationSec, 0, 366 * 24 * 3600);
  if (durationSec != null) track.durationSec = durationSec;
  const startAt = finiteNumber(raw.startAt, 0, 366 * 24 * 3600);
  if (startAt != null) track.startAt = startAt;
  const timelineOffsetSec = finiteNumber(raw.timelineOffsetSec, 0, 366 * 24 * 3600);
  if (timelineOffsetSec != null) track.timelineOffsetSec = timelineOffsetSec;
  const totalDurationSec = finiteNumber(raw.totalDurationSec, 0, 366 * 24 * 3600);
  if (totalDurationSec != null) track.totalDurationSec = totalDurationSec;
  if (typeof raw.workTitle === 'string' && raw.workTitle.length <= 1000) track.workTitle = raw.workTitle;
  if (typeof raw.albumId === 'string' && raw.albumId.length <= 512) track.albumId = raw.albumId;
  if (typeof raw.artistId === 'string' && raw.artistId.length <= 512) track.artistId = raw.artistId;
  const replayGain = raw.replayGain;
  if (replayGain && typeof replayGain === 'object') {
    const safeGain = {
      trackDb: finiteNumber(replayGain.trackDb, -60, 24),
      albumDb: finiteNumber(replayGain.albumDb, -60, 24),
      trackPeak: finiteNumber(replayGain.trackPeak, Number.MIN_VALUE, 16),
      albumPeak: finiteNumber(replayGain.albumPeak, Number.MIN_VALUE, 16),
    };
    if (Object.values(safeGain).some(value => value != null)) {
      track.replayGain = {};
      if (safeGain.trackDb != null) track.replayGain.trackDb = safeGain.trackDb;
      if (safeGain.albumDb != null) track.replayGain.albumDb = safeGain.albumDb;
      if (safeGain.trackPeak != null) track.replayGain.trackPeak = safeGain.trackPeak;
      if (safeGain.albumPeak != null) track.replayGain.albumPeak = safeGain.albumPeak;
    }
  }
  const cast = raw.cast;
  if (cast && (cast.source === 'jellyfin' || cast.source === 'audiobookshelf')
    && typeof cast.itemId === 'string' && cast.itemId.length <= 512) {
    track.cast = {
      source: cast.source,
      itemId: cast.itemId,
      ...(typeof cast.fileId === 'string' && cast.fileId.length <= 512 ? { fileId: cast.fileId } : {}),
    };
  }
  return track;
}

function shuffledTracks(tracks: Track[]): Track[] {
  const values = tracks.slice();
  for (let i = values.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

/** The chosen song first, all others after it in random order. */
function shuffledAround(queue: Track[], index: number) {
  return {
    queue: [queue[index], ...shuffledTracks(queue.filter((_, i) => i !== index))],
    index: 0,
    unshuffled: queue.map(track => track.id),
  };
}

/** Back to the order from before shuffle, with the same song still playing. */
function inOriginalOrder(queue: Track[], index: number, unshuffled: string[]) {
  const places = new Map<string, number[]>();
  unshuffled.forEach((id, place) => { const list = places.get(id); if (list) list.push(place); else places.set(id, [place]); });
  const order = queue
    .map((track, i) => ({ i, place: places.get(track.id)?.shift() ?? unshuffled.length + i }))
    .sort((left, right) => left.place - right.place)
    .map(entry => entry.i);
  return { queue: order.map(i => queue[i]), index: order.indexOf(index), unshuffled: [] as string[] };
}

function upcoming(shuffle: boolean, queue: Track[], index: number): number[] {
  return shuffle && queue[index]?.kind === 'music' ? queue.slice(index + 1).map((_, offset) => index + 1 + offset) : [];
}

/** Listening that can be picked up again later; music just plays on. */
export const isLongform = (track: Track | null | undefined): track is Track => track?.kind === 'audiobook' || track?.kind === 'podcast';

/** Further than this from the place of the pause means the listener moved. */
export const PAUSE_MOVED_SEC = 1;

function playerSelection(queue: Track[], index: number, selectionId: number) {
  const current = queue[index] || null;
  const currentTime = current?.startAt || 0;
  const duration = current?.durationSec || 0;
  return {
    queue,
    index: current ? index : 0,
    current,
    playing: !!current,
    progress: duration > 0 ? Math.min(1, currentTime / duration) : 0,
    currentTime,
    duration,
    selectionId: selectionId + 1,
    pause: null,
  };
}

function startQueue(s: PlayerState, tracks: Track[], at: number) {
  const { queue, index, unshuffled } = s.shuffle && tracks[at]?.kind === 'music'
    ? shuffledAround(tracks, at) : { queue: tracks.slice(), index: at, unshuffled: [] as string[] };
  return { ...playerSelection(queue, index, s.selectionId), unshuffled, shuffleRemaining: upcoming(s.shuffle, queue, index) };
}

export const usePlayer = create<PlayerState>((set, get) => ({
  queue: [], index: 0, current: null, playing: false,
  progress: 0, currentTime: 0, duration: 0, volume: 1, muted: false, playbackRate: 1, normalizationEnabled: false,
  shuffle: false, repeat: 'off', selectionId: 0, shuffleRemaining: [], unshuffled: [], pause: null,
  playTrack: (t, suppliedQueue) => set(s => {
    let queue = suppliedQueue?.length ? suppliedQueue.slice() : [t];
    let index = queue.indexOf(t);
    if (index < 0) index = queue.findIndex(x => x.id === t.id && x.streamUrl === t.streamUrl);
    if (index < 0) index = queue.findIndex(x => x.id === t.id);
    if (index < 0) { queue = [t, ...queue]; index = 0; }
    return startQueue(s, queue, index);
  }),
  playQueue: (q, startIndex = 0) => set(s => {
    if (!q.length) return {
      queue: [], index: 0, current: null, playing: false, progress: 0,
      currentTime: 0, duration: 0, shuffleRemaining: [], unshuffled: [], pause: null,
      selectionId: s.selectionId + 1,
    };
    const index = Math.min(Math.max(0, Math.trunc(startIndex) || 0), q.length - 1);
    return startQueue(s, q, index);
  }),
  playAt: (i) => set(s => {
    if (!Number.isInteger(i) || i < 0 || i >= s.queue.length || i === s.index) {
      return i === s.index && s.current ? { playing: true } : {};
    }
    return {
      ...playerSelection(s.queue, i, s.selectionId),
      shuffleRemaining: upcoming(s.shuffle, s.queue, i),
    };
  }),
  playNext: (value) => set(s => {
    const additions = (Array.isArray(value) ? value : [value]).filter(Boolean);
    if (!additions.length) return {};
    if (!s.current || !s.queue.length) {
      return startQueue(s, additions, 0);
    }
    const insertion = s.index + 1;
    const queue = s.queue.slice();
    queue.splice(insertion, 0, ...additions);
    // Without shuffle they should still follow the song they were put behind.
    const unshuffled = s.unshuffled.slice();
    if (unshuffled.length) unshuffled.splice(unshuffled.indexOf(s.current.id) + 1, 0, ...additions.map(track => track.id));
    return { queue, current: queue[s.index], unshuffled, shuffleRemaining: upcoming(s.shuffle, queue, s.index) };
  }),
  addToQueue: (value) => set(s => {
    const additions = (Array.isArray(value) ? value : [value]).filter(Boolean);
    if (!additions.length) return {};
    if (!s.current || !s.queue.length) {
      return startQueue(s, additions, 0);
    }
    const queue = [...s.queue, ...additions];
    return {
      queue,
      current: queue[s.index],
      unshuffled: s.unshuffled.length ? [...s.unshuffled, ...additions.map(track => track.id)] : [],
      shuffleRemaining: upcoming(s.shuffle, queue, s.index),
    };
  }),
  clearUpcoming: () => set(s => {
    if (!s.current || s.index >= s.queue.length - 1) return {};
    const queue = s.queue.slice(0, s.index + 1);
    const kept = new Set(queue.map(track => track.id));
    return { queue, current: s.current, unshuffled: s.unshuffled.filter(id => kept.has(id)), shuffleRemaining: [] };
  }),
  toggle: () => set(s => ({ playing: !s.playing })),
  setPlaying: (playing) => set({ playing }),
  next: () => {
    const { queue, index, repeat, shuffle, selectionId, current } = get();
    if (!queue.length) return;
    const isMusic = current?.kind === 'music';
    let nextQueue = queue;
    let ni = index + 1;
    if (ni >= queue.length) {
      if (repeat !== 'all' || !isMusic || (shuffle && queue.length < 2)) return set({ playing: false });
      ni = 0;
      // A new round in a new order; the song that just ended comes last.
      if (shuffle) nextQueue = [...shuffledTracks(queue.slice(0, index)), queue[index]];
    }
    set({ ...playerSelection(nextQueue, ni, selectionId), shuffleRemaining: upcoming(shuffle, nextQueue, ni) });
  },
  prev: () => {
    const { queue, index, shuffle, selectionId } = get();
    if (!queue.length || index === 0) return;
    set({ ...playerSelection(queue, index - 1, selectionId), shuffleRemaining: upcoming(shuffle, queue, index - 1) });
  },
  removeAt: (i) => set(s => {
    if (!Number.isInteger(i) || i < 0 || i >= s.queue.length) return {};
    if (s.queue.length === 1) return {
      queue: [], index: 0, current: null, playing: false, progress: 0,
      currentTime: 0, duration: 0, shuffleRemaining: [], unshuffled: [], pause: null,
      selectionId: s.selectionId + 1,
    };
    const queue = s.queue.filter((_, index) => index !== i);
    const place = s.unshuffled.indexOf(s.queue[i].id);
    const unshuffled = place < 0 ? s.unshuffled : s.unshuffled.filter((_, index) => index !== place);
    if (i !== s.index) {
      const index = i < s.index ? s.index - 1 : s.index;
      return { queue, index, current: queue[index], unshuffled, shuffleRemaining: upcoming(s.shuffle, queue, index) };
    }
    const index = Math.min(i, queue.length - 1);
    return {
      ...playerSelection(queue, index, s.selectionId),
      playing: s.playing,
      unshuffled,
      shuffleRemaining: upcoming(s.shuffle, queue, index),
    };
  }),
  moveTrack: (from, to) => set(s => {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0
      || from >= s.queue.length || to >= s.queue.length || from === to) return {};
    const queue = s.queue.slice();
    const [track] = queue.splice(from, 1);
    queue.splice(to, 0, track);
    const remap = (value: number) => {
      if (value === from) return to;
      if (from < to && value > from && value <= to) return value - 1;
      if (to < from && value >= to && value < from) return value + 1;
      return value;
    };
    const index = remap(s.index);
    return {
      queue,
      index,
      current: queue[index],
      shuffleRemaining: upcoming(s.shuffle, queue, index),
    };
  }),
  markPaused: (positionSec) => set(s => isLongform(s.current) ? { pause: { at: Date.now(), positionSec } } : {}),
  forgetPause: () => set(s => s.pause ? { pause: null } : {}),
  setProgress: (currentTime, duration) => set(s => ({
    currentTime: Math.max(0, Number.isFinite(currentTime) ? currentTime : 0),
    duration: Math.max(0, Number.isFinite(duration) ? duration : 0),
    progress: duration > 0 && Number.isFinite(duration) ? Math.max(0, Math.min(1, currentTime / duration)) : 0,
    // Another place than where it stopped: the listener chose it.
    pause: s.pause && Math.abs(currentTime - s.pause.positionSec) > PAUSE_MOVED_SEC ? null : s.pause,
  })),
  setVolume: (value) => set({ volume: Math.max(0, Math.min(1, Number.isFinite(value) ? value : 1)), muted: false }),
  setMuted: (muted) => set({ muted }),
  setPlaybackRate: (value) => set({ playbackRate: Math.max(0.5, Math.min(3, Number.isFinite(value) ? value : 1)) }),
  setNormalizationEnabled: (normalizationEnabled) => set({ normalizationEnabled: !!normalizationEnabled }),
  consumeStartAt: () => set(s => {
    if (!s.current || s.current.startAt == null) return {};
    const current = { ...s.current };
    delete current.startAt;
    const queue = s.queue.slice();
    if (queue[s.index]) queue[s.index] = current;
    return { current, queue };
  }),
  toggleShuffle: () => set(s => {
    const shuffle = !s.shuffle;
    const reordered = shuffle
      ? s.current?.kind === 'music' ? shuffledAround(s.queue, s.index) : null
      : s.current && s.unshuffled.length ? inOriginalOrder(s.queue, s.index, s.unshuffled) : null;
    return { shuffle, ...reordered, shuffleRemaining: upcoming(shuffle, reordered?.queue ?? s.queue, reordered?.index ?? s.index) };
  }),
  cycleRepeat: () => set(s => ({ repeat: s.repeat === 'off' ? 'all' : s.repeat === 'all' ? 'one' : 'off' })),
  clear: () => set(s => ({
    queue: [], index: 0, current: null, playing: false, progress: 0,
    currentTime: 0, duration: 0, shuffleRemaining: [], unshuffled: [], pause: null,
    selectionId: s.selectionId + 1,
  })),
}));

function parsePlayerSession(raw: string | null, accountId: number): SavedPlayerSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<SavedPlayerSession>;
    if (value.version !== PLAYER_SESSION_VERSION || value.accountId !== accountId
      || !Array.isArray(value.queue) || value.queue.length > MAX_SAVED_QUEUE
      || !Number.isFinite(value.savedAt) || Date.now() - Number(value.savedAt) > MAX_SESSION_AGE_MS) return null;
    const queue = value.queue.map(savedTrack);
    if (queue.some(track => !track)) return null;
    const index = queue.length ? finiteNumber(value.index, 0, queue.length - 1) : 0;
    const volume = finiteNumber(value.volume, 0, 1);
    const playbackRate = finiteNumber(value.playbackRate, 0.5, 3) ?? 1;
    const positionSec = finiteNumber(value.positionSec, 0, 366 * 24 * 3600) || 0;
    const durationSec = finiteNumber(value.durationSec, 0, 366 * 24 * 3600) || 0;
    if (index == null || volume == null || typeof value.muted !== 'boolean' || typeof value.shuffle !== 'boolean'
      || !['off', 'one', 'all'].includes(String(value.repeat))) return null;
    return {
      version: 1,
      accountId,
      savedAt: Number(value.savedAt),
      queue: queue as Track[],
      index,
      positionSec,
      durationSec,
      volume,
      muted: value.muted,
      playbackRate,
      normalizationEnabled: value.normalizationEnabled === true,
      shuffle: value.shuffle,
      repeat: value.repeat as PlayerState['repeat'],
      unshuffled: Array.isArray(value.unshuffled) ? value.unshuffled.filter(id => typeof id === 'string') : undefined,
      listenedAt: finiteNumber(value.listenedAt, 1, Date.now()),
    };
  } catch { return null; }
}

export function flushPlayerSession(): void {
  if (persistPlayerTimer) { clearTimeout(persistPlayerTimer); persistPlayerTimer = null; }
  const accountId = activePlayerAccountId;
  const storage = playerStorage();
  if (!accountId || !storage) return;
  const state = usePlayer.getState();
  if (!state.current || !state.queue.length) {
    const preferences: SavedPlayerSession = {
      version: 1, accountId, savedAt: Date.now(), queue: [], index: 0,
      positionSec: 0, durationSec: 0, volume: state.volume, muted: state.muted,
      playbackRate: state.playbackRate, normalizationEnabled: state.normalizationEnabled, shuffle: state.shuffle, repeat: state.repeat,
    };
    try { storage.setItem(playerSessionKey(accountId), JSON.stringify(preferences)); } catch { /* quota/private mode */ }
    return;
  }
  const from = Math.max(0, Math.min(state.index - Math.floor(MAX_SAVED_QUEUE / 2), state.queue.length - MAX_SAVED_QUEUE));
  const queue = state.queue.slice(from, from + MAX_SAVED_QUEUE).map(savedTrack);
  // If a runtime-only/blob/cross-origin track cannot be restored safely, do not
  // write a partial queue whose index and next/previous semantics would differ.
  if (queue.some(track => !track)) return;
  const index = state.index - from;
  const durationSec = Number.isFinite(state.duration) ? Math.max(0, state.duration) : (state.current.durationSec || 0);
  const nearEnd = durationSec > 0 && durationSec - state.currentTime < 3;
  const positionSec = nearEnd ? 0 : Math.max(0, Number.isFinite(state.currentTime) ? state.currentTime : 0);
  const safeQueue = queue as Track[];
  safeQueue[index] = { ...safeQueue[index], startAt: positionSec || undefined };
  const savedIds = new Set(safeQueue.map(track => track.id));
  const value: SavedPlayerSession = {
    version: 1,
    accountId,
    savedAt: Date.now(),
    queue: safeQueue,
    index,
    positionSec,
    durationSec,
    volume: state.volume,
    muted: state.muted,
    playbackRate: state.playbackRate,
    normalizationEnabled: state.normalizationEnabled,
    shuffle: state.shuffle,
    repeat: state.repeat,
    unshuffled: state.unshuffled.filter(id => savedIds.has(id)),
    listenedAt: !isLongform(state.current) ? undefined : state.playing ? Date.now() : state.pause?.at,
  };
  try { storage.setItem(playerSessionKey(accountId), JSON.stringify(value)); } catch { /* quota/private mode */ }
}

function schedulePlayerSessionSave(): void {
  if (!activePlayerAccountId || persistPlayerTimer) return;
  persistPlayerTimer = setTimeout(flushPlayerSession, 4000);
}

export function activatePlayerSession(accountId: number): void {
  if (!Number.isSafeInteger(accountId) || accountId < 1 || activePlayerAccountId === accountId) return;
  if (activePlayerAccountId) flushPlayerSession();
  activePlayerAccountId = accountId;
  const storage = playerStorage();
  const saved = parsePlayerSession(storage?.getItem(playerSessionKey(accountId)) || null, accountId);
  if (!saved) return;
  if (!saved.queue.length) {
    usePlayer.setState({ volume: saved.volume, muted: saved.muted, playbackRate: saved.playbackRate, normalizationEnabled: saved.normalizationEnabled === true, shuffle: saved.shuffle, repeat: saved.repeat });
    return;
  }
  const restored = saved.queue.slice();
  restored[saved.index] = { ...restored[saved.index], startAt: saved.positionSec || undefined };
  // A session from before shuffle reordered the queue still has to be shuffled once.
  const { queue, index, unshuffled } = saved.shuffle && !saved.unshuffled && restored[saved.index].kind === 'music'
    ? shuffledAround(restored, saved.index) : { queue: restored, index: saved.index, unshuffled: saved.unshuffled || [] };
  usePlayer.setState(state => ({
    ...playerSelection(queue, index, state.selectionId),
    // Browsers correctly block surprise autoplay after a reload. Restore the
    // exact queue and position, visibly paused, so one tap resumes it.
    playing: false,
    pause: saved.listenedAt ? { at: saved.listenedAt, positionSec: saved.positionSec } : null,
    currentTime: saved.positionSec,
    duration: saved.durationSec || queue[index]?.durationSec || 0,
    progress: (saved.durationSec || queue[index]?.durationSec || 0) > 0
      ? Math.max(0, Math.min(1, saved.positionSec / (saved.durationSec || queue[index]!.durationSec!))) : 0,
    volume: saved.volume,
    muted: saved.muted,
    playbackRate: saved.playbackRate,
    normalizationEnabled: saved.normalizationEnabled === true,
    shuffle: saved.shuffle,
    repeat: saved.repeat,
    unshuffled,
    shuffleRemaining: upcoming(saved.shuffle, queue, index),
  }));
}

export function deactivatePlayerSession(removeSaved: boolean): void {
  const accountId = activePlayerAccountId;
  if (persistPlayerTimer) { clearTimeout(persistPlayerTimer); persistPlayerTimer = null; }
  if (accountId && !removeSaved) flushPlayerSession();
  activePlayerAccountId = null;
  if (accountId && removeSaved) {
    try { playerStorage()?.removeItem(playerSessionKey(accountId)); } catch { /* storage unavailable */ }
  }
}

usePlayer.subscribe((state, previous) => {
  if (!activePlayerAccountId) return;
  if (!state.current) {
    if (persistPlayerTimer) { clearTimeout(persistPlayerTimer); persistPlayerTimer = null; }
    flushPlayerSession();
    return;
  }
  if (state.current !== previous.current || state.queue !== previous.queue || state.index !== previous.index || state.currentTime !== previous.currentTime
    || state.playing !== previous.playing || state.pause !== previous.pause || state.volume !== previous.volume || state.muted !== previous.muted
    || state.playbackRate !== previous.playbackRate || state.normalizationEnabled !== previous.normalizationEnabled
    || state.shuffle !== previous.shuffle || state.repeat !== previous.repeat) schedulePlayerSessionSave();
});

if (typeof window !== 'undefined') window.addEventListener('pagehide', flushPlayerSession);

// ---------- Toasts ----------
export interface Toast { id: string; title: string; body?: string; level: 'info' | 'success' | 'warning' | 'error'; action?: { label: string; onClick: () => void }; }
interface ToastState { toasts: Toast[]; push: (t: Omit<Toast, 'id'>) => void; dismiss: (id: string) => void; }
export const useToasts = create<ToastState>((set) => ({
  toasts: [],
  push: (t) => {
    const id = Math.random().toString(36).slice(2);
    set(s => ({ toasts: [...s.toasts, { ...t, id }] }));
    setTimeout(() => set(s => ({ toasts: s.toasts.filter(x => x.id !== id) })), t.action ? 8000 : 4200);
  },
  dismiss: (id) => set(s => ({ toasts: s.toasts.filter(x => x.id !== id) })),
}));

export function toast(title: string, level: Toast['level'] = 'info', body?: string, action?: Toast['action']) {
  useToasts.getState().push({ title, body, level, action });
}

// ---------- Command palette / search open state ----------
interface UiState { searchOpen: boolean; setSearchOpen: (o: boolean) => void; sidebarOpen: boolean; setSidebarOpen: (o: boolean) => void; }
export const useUi = create<UiState>((set) => ({
  searchOpen: false, setSearchOpen: (searchOpen) => set({ searchOpen }),
  sidebarOpen: false, setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
}));

/** The player without its clock. `usePlayer()` re-renders about four times a second
 * while audio plays; pages that only need the queue and the buttons use this. */
export function usePlayerControls(): Omit<PlayerState, 'currentTime' | 'duration' | 'progress'> {
  return usePlayer(useShallow(({ currentTime: _time, duration: _duration, progress: _progress, ...rest }) => rest));
}
