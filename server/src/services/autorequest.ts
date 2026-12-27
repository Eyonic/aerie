import { db, audit, notify, getSetting, setSetting } from '../lib/db.js';
import * as jf from './jellyfin.js';
import * as jellyseerr from './jellyseerr.js';
import { mediaRequestAuditRecord } from './request-ownership.js';
import * as lidarr from './lidarr.js';
import * as ai from './ai.js';
import * as books from './autorequest-books.js';
import { aiDecision } from './policy.js';
import { OutboundHttpError } from './outbound-http.js';
import { findUserById, rowToUser } from '../lib/auth.js';
import { KeyedLock } from '../lib/keyed-lock.js';

type Profile = {
  topArtists: string[];
  topGenres: string[];
  likedTitles: string[];
  hasVideo: boolean;
  hasMusic: boolean;
  noHistory?: boolean;
};

type AutoMovie = { tmdbId: number; mediaType: 'movie' | 'tv'; title: string; year?: string; posterUrl?: string; why: string };
type AutoArtist = { name: string; why: string };
type Suggestions = { movies: AutoMovie[]; tv: AutoMovie[]; artists: AutoArtist[]; reason?: string; profile?: Pick<Profile, 'topGenres' | 'topArtists'> };
type LibraryIndex = {
  movieTitles: Set<string>; seriesTitles: Set<string>; requested: Set<string>; artists: Set<string>;
  // Display names, for telling the model what is already owned.
  names: { movies: string[]; series: string[]; artists: string[] };
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const uniq = (arr: string[]) => Array.from(new Set(arr.map(s => s.trim()).filter(Boolean)));
// Comparable title key: a leading article and a trailing year do not make a different title
// ("The Witcher (2019)" = "witcher").
const titleKey = (s: string) => norm(s).replace(/^(the|a|an) /, '').replace(/ (19|20)\d\d$/, '').trim();
// Whole-word containment only, and only for distinctive titles. Plain substring tests let a
// short library title ("Ted", "You", "F1") veto every suggestion that merely contains it.
const titleMatches = (a: string, b: string) => {
  const ka = titleKey(a);
  const kb = titleKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  return short.length >= 5 && ` ${long} `.includes(` ${short} `);
};
const setMatches = (set: Set<string>, title: string) => {
  const k = titleKey(title);
  return !!k && set.has(k);
};

export async function profile(userId: number): Promise<Profile> {
  const music = db.prepare(`
    SELECT subtitle artist, SUM(seconds) s
    FROM play_history
    WHERE user_id=? AND kind='music' AND subtitle IS NOT NULL
    GROUP BY subtitle
    ORDER BY s DESC
    LIMIT 12
  `).all(userId) as any[];

  const video = db.prepare(`
    SELECT item_id itemId,title,subtitle,kind,SUM(seconds) s
    FROM play_history
    WHERE user_id=? AND kind IN ('movie','episode','video')
    GROUP BY item_id
    ORDER BY s DESC
    LIMIT 15
  `).all(userId) as any[];

  const genres = new Map<string, number>();
  await Promise.all(video.map(async row => {
    try {
      const detail = await jf.itemDetail(String(row.itemId));
      for (const g of detail.genres || []) genres.set(g, (genres.get(g) || 0) + Number(row.s || 0));
    } catch { /* best-effort */ }
  }));

  const likedTitles = uniq(video.map(row => String(row.kind) === 'episode' && row.subtitle ? String(row.subtitle) : String(row.title || ''))).slice(0, 15);
  const topArtists = uniq(music.map(row => String(row.artist || ''))).slice(0, 12);
  const topGenres = [...genres.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g).slice(0, 12);
  return {
    topArtists,
    topGenres,
    likedTitles,
    hasVideo: likedTitles.length > 0,
    hasMusic: topArtists.length > 0,
    noHistory: topArtists.length === 0 && likedTitles.length === 0,
  };
}

let indexCache: { at: number; value: LibraryIndex } | null = null;
export async function libraryIndex(): Promise<LibraryIndex> {
  if (indexCache && Date.now() - indexCache.at < 10 * 60_000) return indexCache.value;
  const [movies, series, reqs, artists] = await Promise.all([
    jf.configured() ? jf.listByType('Movie', { Limit: 10000 }).catch(() => []) : Promise.resolve([]),
    jf.configured() ? jf.listByType('Series', { Limit: 10000 }).catch(() => []) : Promise.resolve([]),
    jellyseerr.configured() ? jellyseerr.listRequests().catch(() => []) : Promise.resolve([]),
    lidarr.configured() ? lidarr.listArtistNames().catch(() => []) : Promise.resolve([]),
  ]);
  const value = {
    movieTitles: new Set(movies.map(m => titleKey(m.name)).filter(Boolean)),
    seriesTitles: new Set(series.map(s => titleKey(s.name)).filter(Boolean)),
    requested: new Set(reqs.map((r: any) => titleKey(String(r.title || ''))).filter(Boolean)),
    artists: new Set(artists.map(norm).filter(Boolean)),
    names: {
      movies: uniq(movies.map(m => String(m.name || ''))),
      series: uniq(series.map(s => String(s.name || ''))),
      artists: uniq(artists.map(String)),
    },
  };
  indexCache = { at: Date.now(), value };
  return value;
}

function stripJson(raw: string): string {
  return raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
}

// How much of the library the prompt may list. DeepSeek has a large context, so it gets the
// whole catalogue; a local Ollama model usually runs with a small context window.
const EXCLUDE_LIMITS = { external: 3000, local: 150 } as const;
// The rail wants this many requestable picks; fewer triggers one corrective round.
const ENOUGH_MEDIA = 6;
const ENOUGH_ARTISTS = 3;

function ownedList(idx: LibraryIndex, provider: 'local' | 'external'): string {
  const limit = EXCLUDE_LIMITS[provider];
  return [
    `Movies: ${idx.names.movies.slice(0, limit).join('; ') || 'none'}`,
    `TV shows: ${idx.names.series.slice(0, limit).join('; ') || 'none'}`,
    `Music artists: ${idx.names.artists.slice(0, limit).join('; ') || 'none'}`,
  ].join('\n');
}

async function ask(profile: Profile, idx: LibraryIndex, provider: 'local' | 'external',
  signal: AbortSignal, rejected: string[] = [], attempts = 2): Promise<any | null> {
  const prompt = [
    `Liked titles: ${profile.likedTitles.join(', ') || 'none'}`,
    `Top video genres: ${profile.topGenres.join(', ') || 'none'}`,
    `Top music artists: ${profile.topArtists.join(', ') || 'none'}`,
    'Already in the library (never suggest any of these):',
    ownedList(idx, provider),
    ...(rejected.length ? [`Also already owned or requested, from your previous answer (do not repeat): ${rejected.join('; ')}`] : []),
    'Suggest 10 movies, 10 TV shows, and 8 music artists that are NOT in the library above.',
    'Prefer titles that are a close match to the taste but less obvious than the most famous picks.',
    'Return JSON exactly as {"movies":[{"title":"...","year":"YYYY","why":"..."}],"tv":[{"title":"...","year":"YYYY","why":"..."}],"artists":[{"name":"...","why":"..."}]}.',
    'Only use specific, well-known real titles/artists. Do not include audiobooks or podcasts.',
  ].join('\n');
  for (let i = 0; i < attempts && !signal.aborted; i++) {
    try {
      const raw = await ai.instruct('You are a media recommender. Given a person\'s taste, suggest specific real titles they\'d likely enjoy. Return ONLY compact JSON.', prompt, 0.7,
        { provider, signal, json: true, thinking: false, maxTokens: 2400, fast: true });
      const parsed = JSON.parse(stripJson(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && ['movies', 'tv', 'artists'].some(key => Array.isArray(parsed[key]))) return parsed;
    } catch { /* retry once */ }
  }
  return null;
}

function avoidedMedia(result: any, idx: LibraryIndex): boolean {
  const title = String(result.title || '');
  return !norm(title)
    || setMatches(idx.requested, title)
    || (result.mediaType === 'movie' ? setMatches(idx.movieTitles, title) : setMatches(idx.seriesTitles, title));
}

// Seerr media status: 1 unknown, 2 pending, 3 processing, 4 partially available, 5 available,
// 6 blocklisted, 7 deleted. Unknown and deleted (removed from the library) can be requested.
const requestableStatus = (status: unknown) => status == null || Number(status) <= 1 || Number(status) === 7;

async function validateMedia(items: any[], mediaType: 'movie' | 'tv', idx: LibraryIndex, rejected: string[] = []): Promise<AutoMovie[]> {
  if (!jellyseerr.configured()) return [];
  const matches = await Promise.all((Array.isArray(items) ? items : []).slice(0, 12).map(async (item): Promise<AutoMovie | null> => {
    const title = String(item?.title || '').trim();
    if (!title) return null;
    try {
      const results = (await jellyseerr.search(title)).filter((r: any) => r.mediaType === mediaType && titleMatches(r.title, title));
      const year = String(item?.year || '');
      const picked = results.find((r: any) => year && String(r.year || '') === year) || results[0];
      if (!picked) return null;
      if (!requestableStatus(picked.status) || avoidedMedia(picked, idx)) {
        rejected.push(String(picked.title || title));
        return null;
      }
      return {
        tmdbId: Number(picked.tmdbId),
        mediaType,
        title: picked.title,
        year: picked.year,
        posterUrl: picked.posterUrl,
        why: String(item?.why || 'Matches your recent taste.').slice(0, 240),
      };
    } catch { return null; }
  }));
  const seen = new Set<number>();
  return matches.filter((item): item is AutoMovie => {
    if (!item || !Number.isSafeInteger(item.tmdbId) || item.tmdbId <= 0 || seen.has(item.tmdbId)) return false;
    seen.add(item.tmdbId);
    return true;
  });
}

function validateArtists(items: any[], idx: LibraryIndex, rejected: string[] = [], seen = new Set<string>()): AutoArtist[] {
  if (!lidarr.configured()) return [];
  const out: AutoArtist[] = [];
  for (const item of (Array.isArray(items) ? items : []).slice(0, 10)) {
    const name = String(item?.name || '').trim();
    const n = norm(name);
    if (!name || !n || seen.has(n)) continue;
    if (idx.artists.has(n)) { rejected.push(name); continue; }
    seen.add(n);
    out.push({ name, why: String(item?.why || 'Matches your recent listening.').slice(0, 240) });
  }
  return out;
}

// Picks are kept in the database (they survive restarts and deploys). A fresh
// set is served as is; an older one is still served at once while a new one is
// built in the background, so a page visit never waits on the AI once a set exists.
const SUGGESTION_FRESH_MS = 6 * 3600_000;
const EMPTY_FRESH_MS = 30 * 60_000;            // "all owned": try again sooner
const SUGGESTION_KEEP_MS = 7 * 24 * 3600_000;
const cacheKey = (userId: number) => `autorequest.suggestions.${userId}`;

function cachedSuggestions(userId: number): { at: number; value: Suggestions } | null {
  try {
    const hit = JSON.parse(getSetting(cacheKey(userId), '') || 'null');
    return hit && typeof hit.at === 'number' && hit.value ? hit : null;
  } catch { return null; }
}
function saveSuggestions(userId: number, value: Suggestions) {
  try { setSetting(cacheKey(userId), JSON.stringify({ at: Date.now(), value })); } catch { /* cache only */ }
}

const pendingSuggestions = new Map<number, Promise<Suggestions>>();
function rebuild(userId: number): Promise<Suggestions> {
  const pending = pendingSuggestions.get(userId);
  if (pending) return pending;
  const work = buildSuggestions(userId).finally(() => { if (pendingSuggestions.get(userId) === work) pendingSuggestions.delete(userId); });
  pendingSuggestions.set(userId, work);
  return work;
}
export async function suggest(userId: number, opts: { fresh?: boolean } = {}): Promise<Suggestions> {
  const hit = opts.fresh ? null : cachedSuggestions(userId);
  if (hit && Date.now() - hit.at < SUGGESTION_KEEP_MS) {
    if (Date.now() - hit.at > (hit.value.reason ? EMPTY_FRESH_MS : SUGGESTION_FRESH_MS)) void rebuild(userId).catch(() => {});
    return hit.value;
  }
  return rebuild(userId);
}

/** Drop picks that were just requested from the saved set (keeps it instant). */
function dropFromSaved(userId: number, done: { kind: string; title: string }[]) {
  const hit = cachedSuggestions(userId);
  if (!hit) return;
  const gone = (kind: string, title: string) => done.some(d => d.kind === kind && titleKey(d.title) === titleKey(title));
  saveSuggestionsAt(userId, hit.at, {
    ...hit.value,
    movies: hit.value.movies.filter(m => !gone('movie', m.title)),
    tv: hit.value.tv.filter(m => !gone('tv', m.title)),
    artists: hit.value.artists.filter(a => !gone('artist', a.name)),
  });
}
function saveSuggestionsAt(userId: number, at: number, value: Suggestions) {
  try { setSetting(cacheKey(userId), JSON.stringify({ at, value })); } catch { /* cache only */ }
}

function mergeMedia(into: AutoMovie[], more: AutoMovie[]): AutoMovie[] {
  const seen = new Set(into.map(item => item.tmdbId));
  for (const item of more) if (!seen.has(item.tmdbId)) { seen.add(item.tmdbId); into.push(item); }
  return into;
}

async function buildSuggestions(userId: number): Promise<Suggestions> {
  const prof = await profile(userId);
  if (prof.noHistory) return { movies: [], tv: [], artists: [], reason: 'no history yet' };
  const row = findUserById(userId);
  if (!row) return { movies: [], tv: [], artists: [], reason: 'user unavailable' };
  let provider: 'local' | 'external';
  try { provider = aiDecision(rowToUser(row)).provider; }
  catch { return { movies: [], tv: [], artists: [], reason: 'ai disabled', profile: { topGenres: prof.topGenres, topArtists: prof.topArtists } }; }
  const profileView = { topGenres: prof.topGenres, topArtists: prof.topArtists };
  if (!(await ai.available({ provider }).catch(() => false))) return { movies: [], tv: [], artists: [], reason: 'ai unavailable', profile: profileView };
  const idx = await libraryIndex();
  // All rounds share one deadline so a page load stays well inside the client's wait.
  const signal = AbortSignal.timeout(45_000);
  const movies: AutoMovie[] = [];
  const tv: AutoMovie[] = [];
  const artists: AutoArtist[] = [];
  const seenArtists = new Set<string>();
  const rejected: string[] = [];
  let answered = false;
  for (let round = 0; round < 2 && !signal.aborted; round++) {
    // The second round only runs when the first mostly named things the family already has.
    if (round === 1 && movies.length + tv.length >= ENOUGH_MEDIA && artists.length >= ENOUGH_ARTISTS) break;
    const raw = await ask(prof, idx, provider, signal, uniq(rejected).slice(0, 60), round === 0 ? 2 : 1);
    if (!raw) break;
    answered = true;
    const [m, t] = await Promise.all([
      validateMedia(raw.movies, 'movie', idx, rejected),
      validateMedia(raw.tv, 'tv', idx, rejected),
    ]);
    mergeMedia(movies, m);
    mergeMedia(tv, t);
    artists.push(...validateArtists(raw.artists, idx, rejected, seenArtists));
  }
  if (!answered) return { movies: [], tv: [], artists: [], reason: 'recommendations unavailable', profile: profileView };
  const value: Suggestions = { movies: movies.slice(0, 8), tv: tv.slice(0, 8), artists: artists.slice(0, 8), profile: profileView };
  if (!value.movies.length && !value.tv.length && !value.artists.length) value.reason = 'all owned';
  saveSuggestions(userId, value);
  return value;
}

// Weekly allowance per member and kind. Picks are spread through the week: a
// kind is not requested again until 80% of its share of the week has passed.
export const AUTO_KINDS = ['movie', 'tv', 'artist', 'audiobook'] as const;
export type AutoKind = typeof AUTO_KINDS[number];
export const WEEKLY_CAPS: Record<AutoKind, number> = { movie: 3, tv: 1, artist: 3, audiobook: 5 };
const minGapMs = (k: AutoKind) => Math.round((7 * 24 * 3600_000 / WEEKLY_CAPS[k]) * 0.8);
// The account feature each kind needs (members without it never get that kind).
const KIND_FEATURE: Record<AutoKind, 'movies' | 'tv' | 'music' | 'audiobooks'> = { movie: 'movies', tv: 'tv', artist: 'music', audiobook: 'audiobooks' };

/** Auto-requests in the last 7 days, for one kind or all. */
export function countThisWeek(userId: number, kind?: AutoKind): number {
  const row = (kind
    ? db.prepare("SELECT COUNT(*) c FROM audit WHERE user_id=? AND action='auto_requested' AND json_extract(meta,'$.kind')=? AND ts >= datetime('now','-7 days')").get(userId, kind)
    : db.prepare("SELECT COUNT(*) c FROM audit WHERE user_id=? AND action='auto_requested' AND ts >= datetime('now','-7 days')").get(userId)) as any;
  return Number(row?.c || 0);
}

function lastAt(userId: number, kind: AutoKind): number {
  const row = db.prepare("SELECT MAX(ts) ts FROM audit WHERE user_id=? AND action='auto_requested' AND json_extract(meta,'$.kind')=?").get(userId, kind) as any;
  const ms = row?.ts ? Date.parse(`${String(row.ts).replace(' ', 'T')}Z`) : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function weekSummary(userId: number): Record<AutoKind, { thisWeek: number; cap: number }> {
  return Object.fromEntries(AUTO_KINDS.map(k => [k, { thisWeek: countThisWeek(userId, k), cap: WEEKLY_CAPS[k] }])) as any;
}

type Requested = { kind: AutoKind; title: string; why: string };

// No answer at all (timeout, dropped connection), as opposed to a refusal.
const unanswered = (error: any) => {
  const cause = error instanceof OutboundHttpError ? error : error?.cause;
  return cause instanceof OutboundHttpError && !cause.upstreamStatus;
};
const JUST_NOW_MS = 5 * 60_000;

/** The request a timed-out call made after all, or null. */
async function madeAnyway(m: AutoMovie): Promise<any | null> {
  const hit = (await jellyseerr.listRequests()).find((r: any) => r.mediaType === m.mediaType && Number(r.tmdbId) === m.tmdbId
    && Math.abs(Date.now() - Date.parse(r.createdAt)) < JUST_NOW_MS);
  return hit ? { id: hit.id } : null;
}

async function requestMediaPick(userId: number, username: string, kind: 'movie' | 'tv' | 'artist', s: Suggestions): Promise<Requested | null> {
  const list = kind === 'movie' ? s.movies : kind === 'tv' ? s.tv : s.artists;
  // Saved picks can be days old: skip what the family got or asked for since.
  const idx = await libraryIndex();
  for (const item of list) {
    if (kind === 'artist' ? idx.artists.has(norm((item as AutoArtist).name)) : avoidedMedia(item, idx)) continue;
    try {
      let auditTarget: string;
      let requestOwnership: Record<string, unknown> = {};
      let title: string;
      if (kind === 'artist') {
        const a = item as AutoArtist;
        const res = await lidarr.requestArtistByName(a.name, { exact: true }).catch(async error => {
          if (!unanswered(error)) throw error;
          return { ok: (await lidarr.listArtistNames()).some(name => norm(name) === norm(a.name)), already: false, silent: true };
        });
        if (!res.ok && 'silent' in res) return null;
        if (!res.ok || res.already) continue;
        auditTarget = title = a.name;
      } else {
        const m = item as AutoMovie;
        const result = await jellyseerr.requestMedia(m.mediaType, m.tmdbId).catch(async error => {
          if (!unanswered(error)) throw error;
          return await madeAnyway(m);
        });
        if (!result) return null;
        if (result.already) continue;
        const record = mediaRequestAuditRecord({ mediaType: m.mediaType, mediaId: m.tmdbId }, result);
        auditTarget = record.target;
        requestOwnership = record.meta;
        title = m.title;
      }
      const why = item.why;
      audit(userId, username, 'auto_requested', auditTarget, undefined, { kind, title, why, ...requestOwnership });
      return { kind, title, why };
    } catch (error) {
      // Refused: next candidate. Silence may hide a request that went through,
      // so trying the rest of the list could ask for all of it at once.
      if (unanswered(error)) return null;
    }
  }
  return null;
}

/**
 * One auto-request pass for a member. Each kind (movie, tv, artist, audiobook)
 * gets at most one pick per pass, within its weekly cap; scheduled passes also
 * wait out the kind's spacing. `kinds` limits a manual "Surprise me".
 */
export function runFor(userId: number, opts: { manual?: boolean; kinds?: AutoKind[] } = {}): Promise<any> {
  // One pass at a time per member: a double tap, or a tap during the scheduled
  // sweep, would otherwise count the week before the other pass is recorded.
  return passes.run(String(userId), () => runPass(userId, opts));
}
const passes = new KeyedLock();

async function runPass(userId: number, opts: { manual?: boolean; kinds?: AutoKind[] }): Promise<any> {
  try {
    const row = db.prepare('SELECT username, features FROM users WHERE id=? AND disabled_at IS NULL').get(userId) as any;
    if (!row) return { none: true };
    let features: Record<string, unknown> = {};
    try { features = JSON.parse(row.features || '{}') || {}; } catch { /* defaults */ }
    const wanted = (opts.kinds?.length ? opts.kinds : [...AUTO_KINDS]).filter(k => features[KIND_FEATURE[k]] !== false);
    const due = wanted.filter(k => countThisWeek(userId, k) < WEEKLY_CAPS[k] && (opts.manual || Date.now() - lastAt(userId, k) >= minGapMs(k)));
    if (!due.length) return wanted.length && wanted.every(k => countThisWeek(userId, k) >= WEEKLY_CAPS[k]) ? { capped: true } : { none: true };

    const requested: Requested[] = [];
    const mediaKinds = due.filter((k): k is 'movie' | 'tv' | 'artist' => k !== 'audiobook');
    let noHistory = true;
    if (mediaKinds.length) {
      const prof = await profile(userId);
      if (!prof.noHistory) {
        noHistory = false;
        const s = await suggest(userId);
        for (const kind of mediaKinds) {
          if (kind === 'artist' ? !lidarr.configured() : !jellyseerr.configured()) continue;
          const got = await requestMediaPick(userId, row.username, kind, s);
          if (got) requested.push(got);
          // A manual "Surprise me" adds one thing.
          if (got && opts.manual) break;
        }
      }
    }
    if (due.includes('audiobook') && !(opts.manual && requested.length)) {
      const pick = await books.requestBookFor(userId, row.username).catch(() => null);
      if (pick) {
        noHistory = false;
        audit(userId, row.username, 'auto_requested', pick.id, undefined, { kind: 'audiobook', title: pick.title, why: pick.why, author: pick.author });
        requested.push({ kind: 'audiobook', title: pick.title, why: pick.why });
      } else if (await books.bookTaste(userId).then(t => !!t, () => false)) noHistory = false;
    }
    for (const r of requested) {
      notify(userId, 'Added something you might like', `${r.title} — ${r.why}`, 'success', '/requests', { category: 'requests', push: false });
    }
    if (requested.length) {
      dropFromSaved(userId, requested);
      indexCache = null;
      return { requested: requested[0], all: requested };
    }
    return noHistory ? { noHistory: true } : { none: true };
  } catch {
    return { none: true };
  }
}
