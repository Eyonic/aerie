// "Your request is ready": tell a member once when a movie/series (Jellyseerr),
// an artist (Lidarr) or an audiobook (AudioBook Bay → Audiobookshelf) they
// requested is in the library, with a link that opens it. Runs from the
// scheduler. Notified keys persist in settings; the first time a source is
// seen, everything already available is recorded silently (no backlog spam).
import { db, getSetting, notify, setSetting } from '../lib/db.js';
import * as jellyseerr from './jellyseerr.js';
import * as lidarr from './lidarr.js';
import * as audiobookbay from './audiobookbay.js';
import { MAX_REQUEST_OWNERSHIP_AUDIT_ROWS, requestOwnershipAuditTargets, requestOwners } from './request-ownership.js';
import { selectNewlyReady, type ReadyItem, type ReadySource, type ReadyState } from './request-status.js';

const STATE_KEY = 'request_ready_notified';
const MAX_KEYS = 4000;
function loadState(): ReadyState {
  try {
    const parsed = JSON.parse(getSetting(STATE_KEY, '') || '{}');
    return {
      sources: parsed && typeof parsed.sources === 'object' && parsed.sources ? parsed.sources : {},
      keys: Array.isArray(parsed?.keys) ? parsed.keys.filter((k: unknown) => typeof k === 'string') : [],
    };
  } catch { return { sources: {}, keys: [] }; }
}

function saveState(state: ReadyState) {
  setSetting(STATE_KEY, JSON.stringify({ sources: state.sources, keys: state.keys.slice(-MAX_KEYS) }));
}

const enc = encodeURIComponent;

// Before the list was widened, only this many of the newest requests were watched.
const OLD_LIST_SIZE = 40;

/** Is one of the asked seasons there? A series that was already partly in the library is not news. */
async function askedSeasonReady(request: any): Promise<boolean | undefined> {
  if (!Array.isArray(request.seasons) || !request.seasons.length) return true;
  try {
    const seasons = await jellyseerr.tvSeasons(Number(request.tmdbId));
    return seasons.some(s => request.seasons.includes(s.seasonNumber) && (s.state === 'available' || s.state === 'partial'));
  } catch { return undefined; } // unknown
}

async function mediaReady(state: ReadyState): Promise<ReadyItem[]> {
  const requests = await jellyseerr.listRequests();
  const targets = requestOwnershipAuditTargets(requests);
  if (!targets.length) return [];
  const rows = db.prepare(`SELECT id, ts, user_id, action, target, meta FROM audit
    WHERE user_id IS NOT NULL AND action IN ('media_requested','auto_requested')
      AND target IN (${targets.map(() => '?').join(',')})
    ORDER BY ts DESC, id DESC LIMIT ?`).all(...targets, MAX_REQUEST_OWNERSHIP_AUDIT_ROWS + 1) as any[];
  if (rows.length > MAX_REQUEST_OWNERSHIP_AUDIT_ROWS) return [];
  const owners = requestOwners(requests, rows);
  const known = new Set(state.keys);
  const out: ReadyItem[] = [];
  for (const [index, request] of (requests as any[]).entries()) {
    const userId = owners.get(Number(request.id));
    // 5 = available; 4 = partially available (a series' first seasons).
    if (!userId || (request.mediaStatus !== 5 && request.mediaStatus !== 4)) continue;
    const tv = request.mediaType === 'tv';
    if (known.has(`media:${request.id}`)) continue;
    const ready = tv && request.mediaStatus === 4 ? await askedSeasonReady(request) : true;
    if (ready === false) continue;
    // First sweep over the wider list: what was ready long ago is recorded, not announced.
    if (state.sources.media && !state.sources.media_wide && index >= OLD_LIST_SIZE) {
      state.keys.push(`media:${request.id}`);
      continue;
    }
    if (!ready) continue; // unknown: look again next sweep
    const page = tv ? '/tv' : '/movies';
    out.push({
      key: `media:${request.id}`,
      userId,
      title: `${tv ? 'Series' : 'Movie'} ready: ${request.title}`,
      body: request.mediaStatus === 4 ? 'Your request is partly in the library — the first episodes are ready to watch.'
        : 'Your request is in the library and ready to watch.',
      link: request.jellyfinMediaId ? `${page}?item=${enc(request.jellyfinMediaId)}` : page,
    });
  }
  state.sources.media_wide = true;
  return out;
}

async function musicReady(): Promise<ReadyItem[]> {
  const rows = db.prepare(`SELECT user_id, target, meta FROM audit
    WHERE action='music_requested' AND user_id IS NOT NULL ORDER BY ts DESC LIMIT 1000`).all() as any[];
  if (!rows.length) return [];
  const live = await lidarr.artistStatuses();
  const out: ReadyItem[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const mbid = String(row.target || '');
    const key = `music:${row.user_id}:${mbid}`;
    if (!mbid || seen.has(key)) continue;
    seen.add(key);
    const artist = live.get(mbid);
    if (!artist || artist.status !== 'available') continue;
    out.push({ key, userId: Number(row.user_id), title: `Music ready: ${artist.name}`,
      body: 'The artist you requested is in the music library.', link: `/music?tab=artists&q=${enc(artist.name)}` });
  }
  return out;
}

async function booksReady(): Promise<ReadyItem[]> {
  const rows = db.prepare(`SELECT user_id, target, meta FROM audit
    WHERE action='audiobook_requested' AND user_id IS NOT NULL ORDER BY ts DESC LIMIT 500`).all() as any[];
  const requests: { key: string; userId: number; title: string; author?: string }[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = `book:${row.user_id}:${row.target}`;
    if (!row.target || seen.has(key)) continue;
    seen.add(key);
    let meta: any = {};
    try { meta = JSON.parse(row.meta || '{}'); } catch { /* legacy */ }
    if (!meta.title) continue;
    requests.push({ key, userId: Number(row.user_id), title: String(meta.title), author: meta.author ? String(meta.author) : undefined });
  }
  if (!requests.length) return [];
  const matches = await audiobookbay.libraryMatches(requests);
  return requests.flatMap((request, index) => {
    const book = matches[index];
    return book ? [{ key: request.key, userId: request.userId, title: `Audiobook ready: ${book.title}`,
      body: 'The audiobook you requested is in Audiobooks.', link: `/audiobooks?item=${enc(book.id)}` }] : [];
  });
}

function activeUserIds(): Set<number> {
  return new Set((db.prepare('SELECT id FROM users WHERE disabled_at IS NULL').all() as any[]).map(row => Number(row.id)));
}

/** One sweep. Returns how many notifications were sent. */
export async function notifyReadyRequests(): Promise<number> {
  const sources: [ReadySource, boolean, (state: ReadyState) => Promise<ReadyItem[]>][] = [
    ['media', jellyseerr.configured(), mediaReady],
    ['music', lidarr.configured(), musicReady],
    ['books', audiobookbay.requestsConfigured(), booksReady],
  ];
  let state = loadState();
  let sent = 0;
  const active = activeUserIds();
  for (const [source, configured, collect] of sources) {
    if (!configured) continue;
    let ready: ReadyItem[];
    // An outage must neither seed nor notify: try again next sweep.
    try { ready = await collect(state); } catch (error: any) {
      console.warn('[request-ready]', source, String(error?.message || error).slice(0, 120));
      continue;
    }
    const step = selectNewlyReady(state, source, ready);
    state = step.state;
    for (const item of step.notify) {
      if (!active.has(item.userId)) continue;
      try { notify(item.userId, item.title, item.body, 'success', item.link, { category: 'requests' }); sent++; } catch { /* best effort */ }
    }
  }
  saveState(state);
  return sent;
}
