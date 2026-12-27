// Movies / TV / Music / Videos — proxied through Aerie so playback stays in-app.
import { Router } from 'express';
import crypto from 'node:crypto';
import { requireAdmin, type AuthedRequest } from '../lib/auth.js';
import { db, audit } from '../lib/db.js';
import * as jf from '../services/jellyfin.js';
import * as progress from '../services/progress.js';
import {
  progressItem, reconcileMissingItem, reconcileMissingSeries,
} from '../services/jellyfin-progress.js';
import { acceptsAvif, cachedWebp, fetchImage, imageWidth } from '../services/image-cache.js';
import { jellyfinVariant } from '../services/artwork.js';
import { jellyfinSource, videoFrame } from '../services/video-thumbnail.js';
import type { MediaItem } from '../lib/model.js';
import { genreFilterParam, genreLanguage, normalizeGenreList } from '../lib/genres.js';
import {
  SUBTITLE_FETCH, copyMediaHeaders, mediaBytes, mediaText, openMediaStream, pipeMediaBody,
} from '../services/media-proxy.js';
import { config } from '../config.js';
import {
  credentialFreeHlsTarget, HlsCapabilityStore, rewriteHlsPlaylist, withJellyfinHlsAuth,
} from '../services/hls-capability.js';
import { cached } from '../services/media-cache.js';
import {
  adaptiveMasterPlaylist, buildPlaybackPlan, chooseVideoSource, parsePlaybackRequest,
  playbackAudioBitrate, playbackAudioChannels, playbackVariants, variantFromRequest,
  type PlaybackRequest, type PlaybackVariant, type VideoMediaSource,
} from '../services/video-playback.js';

const r = Router();
const hlsCapabilities = new HlsCapabilityStore(config.jwtSecret);
// Jellyfin emits VOD playlists containing every segment. Long recordings and
// high-frame-rate media can legitimately exceed the old 2 MiB ceiling, while
// 8 MiB remains a strict authenticated-response bound.
const MAX_HLS_PLAYLIST_BYTES = 8 * 1024 * 1024;
// A cold HEVC Main 10 transcode can take longer than the ordinary 15-second
// media header deadline to produce its first HLS segment. If Aerie cancels at
// that point Jellyfin tears down FFmpeg, and the player's retry starts the same
// doomed cycle again. Keep the longer allowance scoped to authenticated HLS
// segments; body transfer still has the separate idle watchdog.
const HLS_SEGMENT_HEADER_TIMEOUT_MS = 60_000;
const itemTypeCache = new Map<string, { type: string; expires: number }>();
// Jellyfin item / media-source ids are GUIDs; same shape as books.ts SAFE_ID.
const MEDIA_ID = /^[A-Za-z0-9_-]{1,64}$/;
// The newer browse/detail/favourite routes accept nothing looser than a real Jellyfin GUID.
const HEX_ID = /^[a-f0-9]{32}$/i;
function featureForType(type: string): 'videos' | 'movies' | 'tv' | 'music' {
  if (type === 'Movie') return 'movies';
  if (['Series', 'Season', 'Episode'].includes(type)) return 'tv';
  if (['Audio', 'MusicAlbum', 'MusicArtist'].includes(type)) return 'music';
  return 'videos';
}
async function loadItemType(id: string) {
  const item = await jf.itemDetail(id);
  const entry = { type: item.type, expires: Date.now() + 5 * 60_000 };
  itemTypeCache.set(id, entry);
  return entry;
}
async function itemAllowed(req: AuthedRequest, id: string) {
  let cached = itemTypeCache.get(id);
  if (!cached) cached = await loadItemType(id);
  else if (cached.expires < Date.now()) {
    // An item keeps its type: check again behind the scenes, so a running film
    // never waits for (or fails on) a busy library.
    cached.expires = Date.now() + 30_000;
    void loadItemType(id).catch(error => { if (error?.status === 404) itemTypeCache.delete(id); });
  }
  return req.user!.features?.[featureForType(cached.type)] !== false;
}

r.use(async (req: AuthedRequest, res, next) => {
  const p = req.path;
  let key: 'videos' | 'movies' | 'tv' | 'music' | null = null;
  if (p === '/videos' || p.startsWith('/video-thumbnail/')) key = 'videos';
  else if (p === '/movies') key = 'movies';
  else if (p === '/series') key = 'tv';
  else if (p.startsWith('/music/') || p === '/resume/audio') key = 'music';
  if (key && req.user!.features?.[key] === false) return res.status(403).json({ error: 'feature_disabled', feature: key });
  if (p === '/resume/video' && ['videos', 'movies', 'tv'].every(k => req.user!.features?.[k as 'videos'] === false)) {
    return res.status(403).json({ error: 'feature_disabled' });
  }
  try {
    const parts = p.split('/').filter(Boolean);
    const dynamic = ['item', 'playback', 'direct', 'stream', 'offline', 'streams', 'hls', 'image', 'preview', 'similar', 'subtitle', 'video-thumbnail'].includes(parts[0]);
    const bodyId = p === '/progress' || p === '/played';
    let id = dynamic ? parts[1] : bodyId ? req.body?.id : '';
    if (dynamic && id) { try { id = decodeURIComponent(id); } catch { id = '\0'; } }
    // The id is spliced into Jellyfin URLs: anything but a plain token could
    // redirect the (API-key bearing) upstream request to another endpoint.
    if ((bodyId || (dynamic && parts.length > 1)) && (typeof id !== 'string' || !MEDIA_ID.test(id))) return res.status(400).json({ error: 'invalid_id' });
    if (id && !await itemAllowed(req, id)) return res.status(403).json({ error: 'feature_disabled' });
    next();
  } catch (e) { next(e); }
});

r.get('/status', (_req, res) => res.json({ configured: jf.configured() }));

function overlayItem(item: MediaItem, row?: { positionTicks: number; durationTicks: number; played: boolean } | null): MediaItem {
  if (!row) return item;
  const runtimeTicks = item.runtimeTicks || row.durationTicks || undefined;
  const progressPct = row.played ? 100
    : row.durationTicks > 0 ? Math.round((row.positionTicks / row.durationTicks) * 100)
      : item.progressPct;
  return {
    ...item,
    runtimeTicks,
    runtimeMinutes: runtimeTicks ? Math.round(runtimeTicks / 600000000) : item.runtimeMinutes,
    positionTicks: row.positionTicks,
    progressPct,
    playedPct: row.played ? 100 : progressPct,
    played: row.played,
  };
}

function overlayItems(userId: number, items: MediaItem[]): MediaItem[] {
  const rows = progress.mapFor(userId, items.map(i => i.id));
  return items.map(i => overlayItem(i, rows.get(i.id)));
}

async function libraryItems(req: AuthedRequest, type: string, params: Record<string, any> = {}): Promise<MediaItem[]> {
  const raw = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
  const requested = Number(raw);
  if (Number.isFinite(requested) && requested > 0) {
    return jf.listByType(type, { ...params, Limit: Math.min(500, Math.floor(requested)) });
  }
  return jf.listAllByType(type, params);
}

function pageParams(req: AuthedRequest, defaults: Record<string, any>) {
  const sort = String(req.query.sort || '');
  const sortMap: Record<string, [string, string]> = {
    recent: ['DateCreated', 'Descending'], title: ['SortName', 'Ascending'],
    rating: ['CommunityRating', 'Descending'], year: ['ProductionYear', 'Descending'],
    release: ['PremiereDate,ProductionYear,SortName', 'Descending'], runtime: ['Runtime,SortName', 'Descending'],
  };
  const pair = sortMap[sort];
  return {
    ...defaults,
    ...(pair ? { SortBy: pair[0], SortOrder: pair[1] } : {}),
    ...(req.query.q ? { SearchTerm: String(req.query.q).slice(0, 120) } : {}),
    // A genre chip matches every language the library uses for it (Actie|Action).
    ...(req.query.genre && req.query.genre !== 'all' ? { Genres: genreFilterParam(String(req.query.genre)) } : {}),
    ...browseFilters(req.query as Record<string, unknown>),
  };
}

/** person / studio / year / letter → Jellyfin query parameters. Every value is
 * shape-checked: ids are 32-hex, the year is a plausible integer and the letter
 * is one character, so nothing caller-shaped reaches the upstream query. A
 * malformed value is a 400 — silently dropping it would answer "films with X"
 * with the whole library. */
export function browseFilters(query: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  const read = (name: string, valid: (value: string) => boolean): string => {
    const raw = query[name];
    if (raw == null || raw === '') return '';
    if (typeof raw !== 'string' || !valid(raw.trim())) throw Object.assign(new Error('invalid_filter'), { status: 400 });
    return raw.trim();
  };
  const person = read('person', v => HEX_ID.test(v));
  if (person) out.PersonIds = person.toLowerCase();
  const studio = read('studio', v => HEX_ID.test(v));
  if (studio) out.StudioIds = studio.toLowerCase();
  const year = read('year', v => /^\d{4}$/.test(v) && Number(v) >= 1870 && Number(v) <= 2100);
  if (year) out.Years = year;
  const letter = read('letter', v => /^[A-Za-z#]$/.test(v)).toUpperCase();
  if (letter === '#') out.NameLessThan = 'A';
  else if (letter) out.NameStartsWith = letter;
  return out;
}

const flag = (value: unknown) => value === '1' || value === 'true';

async function pagedLibrary(req: AuthedRequest, type: string, defaults: Record<string, any>) {
  const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 50)));
  const unwatched = flag(req.query.unwatched);
  const mine = flag(req.query.favorites);
  if (unwatched || mine) {
    // Played state and "My list" are Aerie's own per-user data (Jellyfin is one
    // shared account, so IsUnplayed/IsFavorite would be the household's). Filter
    // the cached full listing here and page the result.
    const favoriteIds = mine ? new Set(favoriteRows(req.user!.id).map(row => row.item_id)) : null;
    if (favoriteIds && !favoriteIds.size) return { items: [], total: 0, offset, limit, hasMore: false };
    const all = overlayItems(req.user!.id, await jf.listAllByType(type, pageParams(req, defaults)))
      .filter(item => (!unwatched || !item.played) && (!favoriteIds || favoriteIds.has(item.id)));
    const items = all.slice(offset, offset + limit);
    return { items, total: all.length, offset, limit, hasMore: offset + items.length < all.length };
  }
  const page = await jf.pageByType(type, offset, limit, pageParams(req, defaults));
  return { items: overlayItems(req.user!.id, page.items), total: page.total, offset, limit, hasMore: offset + page.items.length < page.total };
}

function favoriteRows(userId: number): { item_id: string; type: string }[] {
  return db.prepare('SELECT item_id,type FROM media_favorites WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT 500')
    .all(userId) as { item_id: string; type: string }[];
}

async function resumeItems(userId: number, media: 'video' | 'audio', limit = 20): Promise<MediaItem[]> {
  const rows = progress.resume(userId, media, limit);
  const items = await Promise.all(rows.map(async row => {
    const item = await progressItem(userId, row.itemId);
    return item
      ? overlayItem(item, { positionTicks: row.positionTicks, durationTicks: row.durationTicks, played: false })
      : null;
  }));
  return items.filter(Boolean) as MediaItem[];
}

// Movies
r.get('/movies', async (req: AuthedRequest, res, next) => {
  try { res.json(req.query.paged ? await pagedLibrary(req, 'Movie', { SortBy: 'DateCreated', SortOrder: 'Descending' }) : overlayItems(req.user!.id, await libraryItems(req, 'Movie', { SortBy: 'DateCreated', SortOrder: 'Descending' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});

// Series
r.get('/series', async (req: AuthedRequest, res, next) => {
  try { res.json(req.query.paged ? await pagedLibrary(req, 'Series', { SortBy: 'SortName' }) : overlayItems(req.user!.id, await libraryItems(req, 'Series', { SortBy: 'SortName' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});
r.get('/series/:id/episodes', async (req: AuthedRequest, res, next) => {
  try {
    if (req.user!.features?.tv === false) return res.status(403).json({ error: 'feature_disabled' });
    res.json(overlayItems(req.user!.id, await jf.episodes(String(req.params.id))));
  } catch (e) { next(e); }
});

// Music: artists / albums / songs
r.get('/music/albums', async (req: AuthedRequest, res, next) => {
  try { res.json(req.query.paged ? await pagedLibrary(req, 'MusicAlbum', { SortBy: 'SortName' }) : overlayItems(req.user!.id, await libraryItems(req, 'MusicAlbum', { SortBy: 'SortName' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});
r.get('/music/artists', async (req: AuthedRequest, res, next) => {
  try { res.json(req.query.paged ? await pagedLibrary(req, 'MusicArtist', { SortBy: 'SortName' }) : overlayItems(req.user!.id, await libraryItems(req, 'MusicArtist', { SortBy: 'SortName' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});
r.get('/music/songs', async (req: AuthedRequest, res, next) => {
  // Jellyfin prefixes an Audio SortName with disc/track numbers, so SortName
  // would order the Songs tab by track number instead of title.
  try { res.json(req.query.paged ? await pagedLibrary(req, 'Audio', { SortBy: 'Name' }) : overlayItems(req.user!.id, await libraryItems(req, 'Audio', { SortBy: 'Name' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});
r.get('/music/artists/:id/items', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    if (!/^[a-f0-9]{32}$/i.test(id)) return res.status(400).json({ error: 'invalid_id' });
    if (!jf.configured()) return res.json({ albums: [], songs: [] });
    const { albums, songs } = await jf.artistItems(id);
    res.json({ albums: overlayItems(req.user!.id, albums), songs: overlayItems(req.user!.id, songs) });
  } catch (e) { next(e); }
});
// "Recently added" rail for the media pages: newest by date added, whatever the grid's sort.
const RECENT_TYPES: Record<string, { type: string; feature: 'movies' | 'tv' | 'music' }> = {
  movies: { type: 'Movie', feature: 'movies' }, series: { type: 'Series', feature: 'tv' }, albums: { type: 'MusicAlbum', feature: 'music' },
};
const recentItems = (type: string, limit = 18): Promise<MediaItem[]> => cached(`recent:${type}`, 2 * 60_000,
  () => jf.listByType(type, { SortBy: 'DateCreated', SortOrder: 'Descending', Limit: limit }), undefined, jf.LIST_WAIT_MS);
r.get('/recent/:kind', async (req: AuthedRequest, res, next) => {
  try {
    const kind = RECENT_TYPES[String(req.params.kind)];
    if (!kind) return res.status(400).json({ error: 'invalid_kind' });
    if (req.user!.features?.[kind.feature] === false) return res.status(403).json({ error: 'feature_disabled' });
    if (!jf.configured()) return res.json([]);
    res.json(overlayItems(req.user!.id, await recentItems(kind.type)));
  } catch (e) { next(e); }
});
// Liked Songs live in user preferences as ids; resolve them independently of
// whichever page of the library the client happens to have loaded.
r.post('/music/songs/by-ids', async (req: AuthedRequest, res, next) => {
  try {
    const raw: unknown = req.body?.ids;
    if (!Array.isArray(raw) || raw.length > 500) return res.status(400).json({ error: 'invalid_ids' });
    const ids = Array.from(new Set(raw.filter((id): id is string => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id))));
    if (!ids.length || !jf.configured()) return res.json({ items: [] });
    res.json({ items: overlayItems(req.user!.id, await jf.songsByIds(ids)) });
  } catch (e) { next(e); }
});

// Genre chips in one language for the whole library (TRANSLATE_LANG Dutch →
// Dutch names, otherwise English) — the same vocabulary item genres use.
const genreLanguageFor = (_userId: number) => genreLanguage(config.translateLang);

r.get('/genres/:type', async (req, res, next) => {
  try {
    const types: Record<string, string> = { movies: 'Movie', series: 'Series' };
    const type = types[String(req.params.type)];
    if (!type) return res.status(400).json({ error: 'invalid_media_type' });
    const feature = type === 'Movie' ? 'movies' : 'tv';
    if ((req as AuthedRequest).user!.features?.[feature] === false) return res.status(403).json({ error: 'feature_disabled' });
    res.json({ genres: normalizeGenreList(await jf.genres(type), genreLanguageFor((req as AuthedRequest).user!.id)) });
  } catch (e) { next(e); }
});

// Personal videos (Home videos / everything with MediaType Video not Movie/Episode)
r.get('/videos', async (req: AuthedRequest, res, next) => {
  try { res.json(overlayItems(req.user!.id, await libraryItems(req, 'Video', { SortBy: 'DateCreated', SortOrder: 'Descending' }))); }
  catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});

// Continue watching / listening
r.get('/resume/video', async (req: AuthedRequest, res, next) => {
  try { if (!jf.configured()) return res.json([]); res.json((await resumeItems(req.user!.id, 'video', 30)).filter(i => req.user!.features?.[featureForType(i.type)] !== false).slice(0, 20)); } catch (e) { next(e); }
});
r.get('/resume/audio', async (req: AuthedRequest, res, next) => {
  try { if (!jf.configured()) return res.json([]); res.json(await resumeItems(req.user!.id, 'audio', 20)); } catch (e) { next(e); }
});

// Item detail + children (seasons/episodes/tracks)
r.get('/item/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    res.json(overlayItem(await jf.itemDetail(id), progress.get(req.user!.id, id)));
  } catch (e) { next(e); }
});
r.get('/item/:id/children', async (req: AuthedRequest, res, next) => {
  try { res.json(overlayItems(req.user!.id, await jf.children(String(req.params.id)))); } catch (e) { next(e); }
});

// Rich detail: cast & crew, studios, rating, trailer link, versions, box set.
// The router guard above has already feature-gated the id by its item type.
r.get('/item/:id/detail', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    if (!HEX_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    const user = req.user!;
    const allowed = (i: MediaItem) => user.features?.[featureForType(i.type)] !== false;
    const [extras, collection] = await Promise.all([
      jf.itemExtras(id, user.role === 'admin'),
      jf.collectionFor(id).catch(() => null),
    ]);
    const members = collection ? overlayItems(user.id, collection.items.filter(allowed)) : [];
    const favorite = !!db.prepare('SELECT 1 FROM media_favorites WHERE user_id=? AND item_id=?').get(user.id, id.toLowerCase());
    res.json({ ...extras, favorite, collection: collection && members.length > 1 ? { id: collection.id, name: collection.name, items: members } : null });
  } catch (e) { next(e); }
});

// Person portraits. People are not library items with a feature of their own,
// so this is gated on the sections that show a cast rail rather than by type.
r.get('/person-image/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id).toLowerCase();
    if (!HEX_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    if (req.user!.features?.movies === false && req.user!.features?.tv === false) return res.status(403).json({ error: 'feature_disabled' });
    const rawTag = typeof req.query.tag === 'string' ? req.query.tag.toLowerCase() : '';
    const tag = HEX_ID.test(rawTag) ? rawTag : '';
    const width = imageWidth(req.query.w, 240, 480);
    const cached = await cachedWebp({
      namespace: 'jellyfin',
      key: `person:${id}:${tag || 'untagged'}`,
      avif: acceptsAvif(req.headers?.accept),
      width,
      quality: 80,
      maxAgeMs: tag ? undefined : 7 * 86400_000,
      source: () => fetchImage(jf.directPersonImageUrl(id, width)),
    });
    res.setHeader('Content-Type', cached.type || 'image/webp'); res.setHeader('Vary', 'Accept');
    res.setHeader('Cache-Control', tag ? 'private, max-age=604800, immutable' : 'private, max-age=86400');
    res.sendFile(cached.file);
  } catch (e) { next(e); }
});

// My list: per-user favourites for movies and series (Aerie-owned, see migration 11).
r.get('/favorites', async (req: AuthedRequest, res, next) => {
  try {
    const user = req.user!;
    const rows = favoriteRows(user.id).filter(row => user.features?.[featureForType(row.type)] !== false);
    if (!rows.length || !jf.configured()) return res.json({ items: [] });
    const limit = Math.min(500, Math.max(1, Math.floor(Number(req.query.limit) || 500)));
    res.json({ items: overlayItems(user.id, await jf.videosByIds(rows.slice(0, limit).map(row => row.item_id))) });
  } catch (e) { next(e); }
});
r.get('/favorites/ids', (req: AuthedRequest, res) => {
  res.json({ ids: favoriteRows(req.user!.id).map(row => row.item_id) });
});
r.put('/favorites/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id).toLowerCase();
    if (!HEX_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    // The type comes from Jellyfin, never from the client, so a favourite can
    // only ever be a real movie/series in a section this user may open.
    const item = await jf.itemDetail(id);
    if (item.type !== 'Movie' && item.type !== 'Series') return res.status(400).json({ error: 'unsupported_media_type' });
    if (req.user!.features?.[featureForType(item.type)] === false) return res.status(403).json({ error: 'feature_disabled' });
    const count = (db.prepare('SELECT COUNT(*) count FROM media_favorites WHERE user_id=?').get(req.user!.id) as any).count;
    if (count >= 500) return res.status(409).json({ error: 'favorites_limit_reached' });
    db.prepare('INSERT OR IGNORE INTO media_favorites (user_id,item_id,type) VALUES (?,?,?)').run(req.user!.id, id, item.type);
    res.json({ ok: true, favorite: true });
  } catch (e) { next(e); }
});
r.delete('/favorites/:id', (req: AuthedRequest, res) => {
  const id = String(req.params.id).toLowerCase();
  if (!HEX_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
  db.prepare('DELETE FROM media_favorites WHERE user_id=? AND item_id=?').run(req.user!.id, id);
  res.json({ ok: true, favorite: false });
});

r.get('/search', async (req: AuthedRequest, res, next) => {
  try { res.json((await jf.search(String(req.query.q || ''))).filter(i => req.user!.features?.[featureForType(i.type)] !== false)); } catch (e) { if (!jf.configured()) return res.json([]); next(e); }
});

// Image proxy
r.get('/image/:id/:type', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const type = String(req.params.type);
    if (!/^(Primary|Backdrop|Thumb|Logo|Banner|Art)$/i.test(type)) return res.status(400).end();
    const fallback = type.toLowerCase() === 'backdrop' ? 1280 : type.toLowerCase() === 'thumb' ? 640 : 480;
    const width = imageWidth(req.query.w, fallback, type.toLowerCase() === 'backdrop' ? 1920 : 960);
    const variant = jellyfinVariant(id, type, req.query.tag, width, acceptsAvif(req.headers?.accept));
    const tag = variant.maxAgeMs === undefined;
    const cached = await cachedWebp(variant);
    res.setHeader('Content-Type', cached.type || 'image/webp'); res.setHeader('Vary', 'Accept');
    res.setHeader('Cache-Control', tag ? 'private, max-age=604800, immutable' : 'private, max-age=86400');
    res.setHeader('X-Aerie-Image-Cache', cached.hit ? 'HIT' : 'MISS');
    res.sendFile(cached.file);
  } catch (e) { next(e); }
});

// Artwork fallback for home/personal videos that Jellyfin has not generated a
// Primary/Thumb image for. The extracted frame is persisted as a responsive
// WebP by the same cache used for normal artwork.
r.get('/video-thumbnail/:id', async (req, res) => {
  try {
    const id = String(req.params.id);
    const width = imageWidth(req.query.w, 480, 960);
    const src = await jellyfinSource(id);
    const cached = await cachedWebp({
      namespace: 'jellyfin-videos', key: id, source: () => videoFrame(src.source),
      sourceMtimeMs: src.mtimeMs, maxAgeMs: src.mtimeMs ? undefined : 7 * 86400_000,
      width, height: Math.round(width * 9 / 16), fit: 'cover', quality: 76,
    });
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Aerie-Image-Cache', cached.hit ? 'HIT' : 'MISS');
    res.sendFile(cached.file);
  } catch { res.status(204).end(); }
});

// Responsive timeline frames, quantized to 10-second buckets so repeated hover
// requests from every user share a small persistent WebP cache.
r.get('/preview/:id', async (req, res) => {
  try {
    const id = String(req.params.id);
    const at = Math.max(0, Math.min(12 * 3600, Math.round((Number(req.query.t) || 0) / 10) * 10));
    const width = imageWidth(req.query.w, 240, 480);
    const src = await jellyfinSource(id);
    const cached = await cachedWebp({
      namespace: 'jellyfin-previews', key: `${id}:${at}`, source: () => videoFrame(src.source, at),
      sourceMtimeMs: src.mtimeMs, maxAgeMs: src.mtimeMs ? undefined : 7 * 86400_000,
      width, height: Math.round(width * 9 / 16), fit: 'cover', quality: 72,
    });
    res.setHeader('Content-Type', 'image/webp'); res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
    res.setHeader('X-Aerie-Image-Cache', cached.hit ? 'HIT' : 'MISS'); res.sendFile(cached.file);
  } catch { res.status(204).end(); }
});

r.get('/item/:id/chapters', async (req: AuthedRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.json({ chapters: await jf.chapters(String(req.params.id)) });
  } catch (e) { next(e); }
});

r.get('/item/:id/segments', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const saved = db.prepare('SELECT kind,start_sec startSec,end_sec endSec,source FROM skip_segments WHERE item_id=? ORDER BY start_sec').all(id) as any[];
    if (saved.length) return res.json({ segments: saved });
    const item = await jf.itemDetail(id);
    const ch = await jf.chapters(id);
    const duration = (item.runtimeTicks || 0) / 1e7;
    const auto: any[] = [];
    ch.forEach((c, i) => {
      const n = c.name.toLowerCase();
      const kind = /intro|opening|op\b/.test(n) ? 'intro' : /credit|ending|outro|end\b/.test(n) ? 'credits' : '';
      if (kind) auto.push({ kind, startSec: c.startSec, endSec: ch[i + 1]?.startSec || duration, source: 'chapter' });
    });
    res.json({ segments: auto.filter(s => s.endSec > s.startSec) });
  } catch (e) { next(e); }
});

r.put('/item/:id/segments', requireAdmin, (req: AuthedRequest, res) => {
  const id = String(req.params.id);
  const segments = Array.isArray(req.body?.segments) ? req.body.segments : [];
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM skip_segments WHERE item_id=?').run(id);
    const add = db.prepare(`INSERT INTO skip_segments (item_id,kind,start_sec,end_sec,source,updated_by)
      VALUES (?,?,?,?,?,?)`);
    for (const s of segments.slice(0, 4)) {
      const kind = String(s.kind); const start = Number(s.startSec); const end = Number(s.endSec);
      if (!['intro', 'credits'].includes(kind) || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
      add.run(id, kind, start, end, 'manual', req.user!.id);
    }
  });
  tx(); audit(req.user!.id, req.user!.username, 'skip_segments_updated', id); res.json({ ok: true });
});

r.get('/library-scan', requireAdmin, async (_req, res, next) => { try { res.json(await jf.libraryScanStatus()); } catch (e) { next(e); } });
r.post('/library-scan', requireAdmin, async (req: AuthedRequest, res, next) => {
  try { await jf.startLibraryScan(); audit(req.user!.id, req.user!.username, 'media_library_scan_started'); res.json({ ok: true }); } catch (e) { next(e); }
});
r.get('/item/:id/metadata', requireAdmin, async (req, res, next) => { try { res.json(await jf.metadata(String(req.params.id))); } catch (e) { next(e); } });
r.patch('/item/:id/metadata', requireAdmin, async (req: AuthedRequest, res, next) => {
  try {
    const b = req.body || {}; const changes: Record<string, any> = {};
    if (b.name !== undefined) changes.Name = String(b.name).slice(0, 300);
    if (b.sortName !== undefined) changes.SortName = String(b.sortName).slice(0, 300);
    if (b.overview !== undefined) changes.Overview = String(b.overview).slice(0, 20_000);
    if (b.year !== undefined) changes.ProductionYear = b.year ? Math.max(1800, Math.min(2200, Number(b.year))) : null;
    if (b.genres !== undefined) changes.Genres = (Array.isArray(b.genres) ? b.genres : String(b.genres).split(',')).map((x: any) => String(x).trim()).filter(Boolean).slice(0, 30);
    if (b.communityRating !== undefined) changes.CommunityRating = b.communityRating === '' || b.communityRating === null ? null : Math.max(0, Math.min(10, Number(b.communityRating)));
    if (b.officialRating !== undefined) changes.OfficialRating = String(b.officialRating).slice(0, 30);
    await jf.updateMetadata(String(req.params.id), changes); audit(req.user!.id, req.user!.username, 'media_metadata_updated', String(req.params.id)); res.json({ ok: true });
  } catch (e) { next(e); }
});
r.post('/item/:id/refresh', requireAdmin, async (req: AuthedRequest, res, next) => {
  try { await jf.refreshItem(String(req.params.id)); audit(req.user!.id, req.user!.username, 'media_metadata_refreshed', String(req.params.id)); res.json({ ok: true }); } catch (e) { next(e); }
});

const BUILTIN_COLLECTIONS: Record<string, { name: string; rule: any }> = {
  'recently-added': { name: 'Recently added', rule: { types: 'Movie,Series', sort: 'DateCreated', order: 'Descending' } },
  'top-rated': { name: 'Top rated', rule: { types: 'Movie,Series', sort: 'CommunityRating', order: 'Descending', minRating: 7 } },
  'unwatched-movies': { name: 'Unwatched movies', rule: { types: 'Movie', sort: 'DateCreated', order: 'Descending', unwatched: true } },
  'recent-music': { name: 'Recently added music', rule: { types: 'MusicAlbum', sort: 'DateCreated', order: 'Descending' } },
};
r.get('/collections', (req: AuthedRequest, res) => {
  const saved = (db.prepare('SELECT id,name,rule,created_at createdAt,updated_at updatedAt FROM smart_collections WHERE user_id=? ORDER BY updated_at DESC').all(req.user!.id) as any[])
    .map(x => ({ ...x, rule: JSON.parse(x.rule || '{}'), builtin: false }));
  res.json({ items: [...Object.entries(BUILTIN_COLLECTIONS).map(([id, c]) => ({ id, ...c, builtin: true })), ...saved] });
});
const validCollectionNumbers = (rule: any) => [rule?.minRating, rule?.year]
  .every(value => value == null || value === '' || Number.isFinite(Number(value)));
r.post('/collections', (req: AuthedRequest, res) => {
  const id = crypto.randomUUID(); const name = String(req.body?.name || 'New collection').trim().slice(0, 120);
  const rule = req.body?.rule && typeof req.body.rule === 'object' ? req.body.rule : {};
  if (!validCollectionNumbers(rule)) return res.status(400).json({ error: 'invalid_rule' });
  db.prepare('INSERT INTO smart_collections (id,user_id,name,rule) VALUES (?,?,?,?)').run(id, req.user!.id, name, JSON.stringify(rule));
  res.json({ id, name, rule, builtin: false });
});
r.patch('/collections/:id', (req: AuthedRequest, res) => {
  const old = db.prepare('SELECT * FROM smart_collections WHERE id=? AND user_id=?').get(String(req.params.id), req.user!.id) as any;
  if (!old) return res.status(404).json({ error: 'not_found' });
  const name = req.body?.name !== undefined ? String(req.body.name).trim().slice(0, 120) : old.name;
  const rule = req.body?.rule && typeof req.body.rule === 'object' ? req.body.rule : JSON.parse(old.rule || '{}');
  if (req.body?.rule && !validCollectionNumbers(rule)) return res.status(400).json({ error: 'invalid_rule' });
  db.prepare("UPDATE smart_collections SET name=?,rule=?,updated_at=datetime('now') WHERE id=?").run(name, JSON.stringify(rule), old.id);
  res.json({ id: old.id, name, rule, builtin: false });
});
r.delete('/collections/:id', (req: AuthedRequest, res) => {
  db.prepare('DELETE FROM smart_collections WHERE id=? AND user_id=?').run(String(req.params.id), req.user!.id); res.json({ ok: true });
});
r.get('/collections/:id/items', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id); let rule = BUILTIN_COLLECTIONS[id]?.rule;
    if (!rule) { const row = db.prepare('SELECT rule FROM smart_collections WHERE id=? AND user_id=?').get(id, req.user!.id) as any; if (!row) return res.status(404).json({ error: 'not_found' }); rule = JSON.parse(row.rule || '{}'); }
    const types = ['Movie', 'Series', 'MusicAlbum', 'Audio'].includes(rule.types) || /^((Movie|Series|MusicAlbum|Audio),?)+$/.test(rule.types || '') ? rule.types : 'Movie,Series';
    const params: Record<string, any> = { SortBy: rule.sort || 'SortName', SortOrder: rule.order || 'Ascending' };
    // Stored rules may predate validation: a NaN here made Jellyfin answer 400 (→ 503).
    const minRating = Number(rule.minRating), year = Number(rule.year);
    if (rule.genre) params.Genres = genreFilterParam(String(rule.genre).slice(0, 100)); if (rule.minRating && minRating > 0 && minRating <= 10) params.MinCommunityRating = minRating;
    if (rule.year && Number.isInteger(year) && year > 1800 && year < 3000) params.Years = year;
    const page = await jf.pageByType(types, 0, 50, params);
    let items = overlayItems(req.user!.id, page.items);
    if (rule.unwatched) items = items.filter(i => !i.played && (i.progressPct || 0) < 95);
    items = items.filter(i => req.user!.features?.[featureForType(i.type)] !== false);
    res.json({ items, total: items.length });
  } catch (e) { next(e); }
});

async function pipeStream(req: AuthedRequest, res: any, target: string, headerTimeoutMs = 15_000) {
  const range = req.headers.range;
  let opened: Awaited<ReturnType<typeof openMediaStream>>;
  try { opened = await openMediaStream(target, jf.jellyfinBase(), range ? { Range: range } : {}, headerTimeoutMs, res); }
  catch {
    if (res.destroyed) return; // the viewer left before the first byte
    return res.status(503).json({ error: 'stream_unavailable' });
  }
  if (opened.response.status < 200 || opened.response.status >= 300) {
    // A 404 here also means "this transcode was stopped or crashed", so stream
    // errors never touch the viewer's saved position.
    opened.controller.abort();
    return res.status(opened.response.status === 404 ? 404 : 503).json({ error: 'stream_unavailable' });
  }
  copyMediaHeaders(opened.response, res);
  await pipeMediaBody(req, res, opened);
}

function playbackRequest(req: AuthedRequest): PlaybackRequest {
  return parsePlaybackRequest(req.query as Record<string, unknown>);
}

// A direct-played film asks for its source again on every seek, and an HLS start
// right after its plan. Every new plan reads the list afresh.
const SOURCES_FRESH_MS = 5 * 60_000;
const sourcesCache = new Map<string, { at: number; sources: Promise<VideoMediaSource[]> }>();
function readSources(id: string): Promise<VideoMediaSource[]> {
  const entry = { at: Date.now(), sources: jf.videoPlaybackSources(id) };
  sourcesCache.delete(id);
  sourcesCache.set(id, entry);
  if (sourcesCache.size > 200) sourcesCache.delete(sourcesCache.keys().next().value!);
  entry.sources.catch(() => { if (sourcesCache.get(id) === entry) sourcesCache.delete(id); });
  return entry.sources;
}

async function playbackSource(id: string, request: PlaybackRequest): Promise<VideoMediaSource> {
  const hit = sourcesCache.get(id);
  if (hit && Date.now() - hit.at < SOURCES_FRESH_MS) {
    const sources = await hit.sources.catch(() => null);
    if (sources?.length && (!request.sourceId || sources.some(source => source.id === request.sourceId))) return chooseVideoSource(sources, request);
  }
  return chooseVideoSource(await readSources(id), request);
}

function jellyfinHlsMaster(id: string, source: VideoMediaSource, request: PlaybackRequest,
  variant: PlaybackVariant): URL {
  const target = new URL(`${jf.jellyfinBase()}/Videos/${encodeURIComponent(id)}/master.m3u8`);
  target.searchParams.set('api_key', jf.jellyfinKey());
  target.searchParams.set('MediaSourceId', source.id);
  // Stream v2: a remux copies the source video into fMP4 segments (HEVC/AV1/VP9 can't go in TS for MSE);
  // only a real transcode produces H.264 in MPEG-TS.
  const remux = variant.delivery === 'remux';
  target.searchParams.set('VideoCodec', remux ? source.video.codec : 'h264');
  target.searchParams.set('AudioCodec', 'aac');
  target.searchParams.set('TranscodingMaxAudioChannels', String(request.capabilities.maxAudioChannels));
  target.searchParams.set('MaxAudioChannels', String(request.capabilities.maxAudioChannels));
  target.searchParams.set('SegmentContainer', remux ? 'mp4' : 'ts');
  target.searchParams.set('MinSegments', '1');
  target.searchParams.set('MaxStreamingBitrate', String(variant.bitrate));
  target.searchParams.set('VideoBitrate', String(variant.videoBitrate));
  target.searchParams.set('AudioBitrate', String(playbackAudioBitrate(source, request)));
  target.searchParams.set('MaxHeight', String(variant.height || source.video.height || 1080));
  if (variant.width) target.searchParams.set('MaxWidth', String(variant.width));
  // The planner accounts for browser-decodable H.264 profiles and the chosen
  // resolution/bitrate. Do not let Jellyfin second-guess a transcode decision:
  // in particular, copying Hi10P H.264 produces valid HLS that browsers cannot
  // decode even though Jellyfin's own clients can play the source.
  target.searchParams.set('EnableAutoStreamCopy', variant.delivery === 'remux' ? 'True' : 'False');
  target.searchParams.set('AllowVideoStreamCopy', variant.delivery === 'remux' ? 'True' : 'False');
  target.searchParams.set('AllowAudioStreamCopy', 'True');
  // Every request in one player load shares a server-issued session. Randomizing
  // this per playlist/variant leaves orphaned FFmpeg jobs behind and prevents
  // Jellyfin from retiring the previous job during a quality or item change.
  target.searchParams.set('PlaySessionId', request.playSessionId || crypto.randomBytes(16).toString('hex'));
  if (!request.nativeHls) target.searchParams.set('BreakOnNonKeyFrames', 'True');
  if (request.audioStreamIndex !== null) target.searchParams.set('AudioStreamIndex', String(request.audioStreamIndex));
  if (request.burnSubtitleIndex !== null) {
    target.searchParams.set('SubtitleStreamIndex', String(request.burnSubtitleIndex));
    target.searchParams.set('SubtitleMethod', 'Encode');
  }
  return target;
}

function firstPlaylistTarget(text: string, masterUrl: URL): URL | null {
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (value && !value.startsWith('#')) return new URL(value, masterUrl);
  }
  return null;
}

async function sendJellyfinHls(req: AuthedRequest, res: any, id: string, source: VideoMediaSource,
  request: PlaybackRequest, variant: PlaybackVariant, mediaPlaylist: boolean) {
  const base = jf.jellyfinBase();
  const masterUrl = jellyfinHlsMaster(id, source, request, variant);
  const upstream = await mediaText(masterUrl, base, { timeoutMs: 15_000, maxBytes: MAX_HLS_PLAYLIST_BYTES, requireOk: false });
  if (upstream.status < 200 || upstream.status >= 300) {
    return res.status(upstream.status === 404 ? 404 : 503).json({ error: 'stream_unavailable' });
  }

  let text = upstream.body;
  let playlistBase: string | URL = masterUrl;
  if (mediaPlaylist && !/^#EXTINF:/m.test(text)) {
    const child = firstPlaylistTarget(text, masterUrl);
    if (!child) return res.status(503).json({ error: 'stream_unavailable' });
    // The generated URI must remain within this item/source before credentials
    // are added back for the one upstream fetch.
    const clean = credentialFreeHlsTarget(child, base, id, source.id);
    const authenticated = withJellyfinHlsAuth(clean, jf.jellyfinKey());
    const media = await mediaText(authenticated, base, { timeoutMs: 15_000, maxBytes: MAX_HLS_PLAYLIST_BYTES, requireOk: false });
    if (media.status < 200 || media.status >= 300) {
      return res.status(media.status === 404 ? 404 : 503).json({ error: 'stream_unavailable' });
    }
    text = media.body;
    playlistBase = clean;
  }

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Aerie-Play-Method', variant.delivery === 'remux' ? 'Remux' : 'Transcode');
  res.setHeader('X-Aerie-Resolution', variant.height ? `${variant.height}p` : 'source');
  res.setHeader('X-Aerie-Bitrate', String(variant.bitrate));
  const outputChannels = playbackAudioChannels(source, request);
  if (outputChannels) res.setHeader('X-Aerie-Audio-Channels', String(outputChannels));
  return res.send(rewriteHlsPlaylist(text, String(playlistBase), base, id, req.user!.id, hlsCapabilities, source.id));
}

// Capability-aware preflight. The response contains only Aerie URLs and safe
// normalized source metadata; Jellyfin paths, origins and API keys stay private.
r.get('/playback/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const request = playbackRequest(req);
    request.playSessionId = crypto.randomBytes(16).toString('hex');
    readSources(id).catch(() => {}); // ready by the time the player opens the stream
    const sources = await jf.videoPlaybackSources(id, request);
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildPlaybackPlan(id, sources, request));
  } catch (e) { next(e); }
});

// Retire Jellyfin's transcode as soon as the Aerie player changes source or
// closes. Transport cancellation alone is insufficient for Jellyfin VOD HLS:
// FFmpeg can otherwise continue encoding the entire movie with no viewer.
r.post('/playback/:id/stop', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const playSessionId = parsePlaybackRequest({ playSession: req.body?.playSessionId }).playSessionId;
    if (!playSessionId) return res.status(400).json({ error: 'invalid_playback_options' });
    hlsCapabilities.revokeSession(req.user!.id, playSessionId);
    await jf.stopVideoPlayback(id, playSessionId);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Progressive source used only after the preflight has selected Direct Play.
// The source id is revalidated against this exact Jellyfin item before proxying.
r.get('/direct/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const request = parsePlaybackRequest({ source: req.query.source, quality: 'original' });
    const source = await playbackSource(id, request);
    if (!source.supportsDirectPlay) return res.status(409).json({ error: 'direct_play_unavailable' });
    res.setHeader('X-Aerie-Play-Method', 'Direct Play');
    if (source.video.height) res.setHeader('X-Aerie-Resolution', `${source.video.height}p`);
    if (source.bitrate) res.setHeader('X-Aerie-Bitrate', String(source.bitrate));
    const directAudio = source.audio.find(stream => stream.index === source.defaultAudioStreamIndex)
      || source.audio.find(stream => stream.default) || source.audio[0];
    if (directAudio?.channels) res.setHeader('X-Aerie-Audio-Channels', String(directAudio.channels));
    return pipeStream(req, res, jf.directVideoStreamUrl(id, source.id));
  } catch (e) { next(e); }
});

// Stream entrypoint: video -> one bounded rewritten HLS rendition; audio -> progressive stream.
r.get('/stream/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const base = jf.jellyfinBase(), key = jf.jellyfinKey();
    if (req.query.audio === '1') {
      const uid = await jf.jellyUserId();
      const target = `${base}/Audio/${id}/universal?api_key=${key}&UserId=${uid}&DeviceId=cloudbox-web`
        + `&Container=mp3,aac,m4a,flac,ogg,opus,wav&TranscodingContainer=aac&TranscodingProtocol=http`
        + `&AudioCodec=aac&MaxStreamingBitrate=320000`;
      return pipeStream(req, res, target);
    }
    const request = playbackRequest(req);
    const source = await playbackSource(id, request);
    const variants = playbackVariants(source, request);
    const rawVariant = Array.isArray(req.query.variant) ? req.query.variant : req.query.variant;
    if (request.quality === 'auto' && rawVariant === undefined && variants.length > 1) {
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('X-Aerie-Play-Method', 'Adaptive');
      return res.send(adaptiveMasterPlaylist(id, source, request, variants));
    }
    const variant = rawVariant === undefined ? variants[variants.length - 1]
      : variantFromRequest(source, request, rawVariant);
    return sendJellyfinHls(req, res, id, source, request, variant, rawVariant !== undefined);
  } catch (e) { next(e); }
});

// Progressive original stream for explicit offline saving. Unlike HLS this is
// one cacheable file and keeps Range support for the offline video element.
r.get('/offline/:id', async (req: AuthedRequest, res, next) => {
  try { return pipeStream(req, res, jf.directVideoStreamUrl(String(req.params.id))); } catch (e) { next(e); }
});

// Proxy for sub-playlists (rewritten again) and .ts segments (streamed).
r.get('/hls/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const token = String(req.query.p || '');
    if (token.length > 256) return res.status(403).end();
    let target: URL;
    try { target = hlsCapabilities.resolve(token, req.user!.id, id); }
    catch { return res.status(403).end(); }
    const base = jf.jellyfinBase();
    const abs = withJellyfinHlsAuth(target, jf.jellyfinKey());
    const mediaSourceId = target.searchParams.get('MediaSourceId') || id;
    const isPlaylist = target.pathname.endsWith('.m3u8');
    if (isPlaylist) {
      const upstream = await mediaText(abs, base, { timeoutMs: 15_000, maxBytes: MAX_HLS_PLAYLIST_BYTES, requireOk: false });
      if (upstream.status < 200 || upstream.status >= 300) {
        return res.status(upstream.status === 404 ? 404 : 503).end();
      }
      const text = upstream.body;
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      return res.send(rewriteHlsPlaylist(text, target.toString(), base, id, req.user!.id, hlsCapabilities, mediaSourceId));
    }
    return pipeStream(req, res, abs.toString(), HLS_SEGMENT_HEADER_TIMEOUT_MS);
  } catch (e) { next(e); }
});

// Audio + subtitle tracks for the player's pickers.
r.get('/streams/:id', async (req, res, next) => {
  try {
    const sourceId = parsePlaybackRequest({ source: req.query.source }).sourceId || undefined;
    res.json(await jf.mediaStreams(String(req.params.id), sourceId));
  } catch (e) { next(e); }
});

// Subtitle proxy (VTT).
r.get('/subtitle/:id/:src/:index', async (req: AuthedRequest, res, next) => {
  try {
    const index = /^\d{1,6}$/.test(String(req.params.index)) ? Number(req.params.index) : NaN;
    if (!jf.validSubtitleSource(String(req.params.id), String(req.params.src), index)) return res.status(400).json({ error: 'invalid_subtitle' });
    const url = jf.directSubtitleUrl(String(req.params.id), String(req.params.src), index);
    const up = await mediaBytes(url, jf.jellyfinBase(), SUBTITLE_FETCH);
    // A 404 here usually means "no such track/source" (the item itself already
    // passed the feature gate), so it must not delete the user's progress row.
    if (up.status < 200 || up.status >= 300) return res.status(up.status === 404 ? 404 : 503).end();
    res.setHeader('Content-Type', 'text/vtt');
    res.end(up.body);
  } catch (e) { next(e); }
});

// Body ticks/ids reach SQLite bindings: a string or object used to surface as a 500.
const ticks = (value: unknown): number | null =>
  value == null ? 0 : typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const optionalSeriesId = (value: unknown): string | undefined | null =>
  value == null || value === '' ? undefined : typeof value === 'string' && MEDIA_ID.test(value) ? value : null;

r.post('/progress', async (req, res) => {
  const { id } = req.body || {};
  const positionTicks = ticks(req.body?.positionTicks);
  const durationTicks = ticks(req.body?.durationTicks);
  const seriesId = optionalSeriesId(req.body?.seriesId);
  if (positionTicks === null || durationTicks === null || seriesId === null) return res.status(400).json({ error: 'invalid_progress' });
  const userId = (req as AuthedRequest).user!.id;
  const finished = !!seriesId && durationTicks > 0 && positionTicks >= durationTicks * 0.95 && !progress.get(userId, id)?.played;
  progress.report(userId, id, 'video', positionTicks, durationTicks, seriesId);
  if (finished) void updateNextUp(userId, seriesId!);
  res.json({ ok: true });
});

r.post('/played', async (req, res, next) => {
  try {
    const userId = (req as AuthedRequest).user!.id;
    const { id } = req.body || {};
    const played = req.body?.played !== false;
    const durationTicks = ticks(req.body?.durationTicks);
    const clientSeriesId = optionalSeriesId(req.body?.seriesId);
    if (durationTicks === null || clientSeriesId === null) return res.status(400).json({ error: 'invalid_progress' });
    // Per-user state is Aerie-owned, so nothing cascades in Jellyfin: a Series or
    // Season must be expanded into its episodes here, and an episode row needs
    // its series_id or Next Up never learns about it. Best effort: if Jellyfin
    // is unreachable the single row is still written.
    const item = await jf.itemDetail(id).catch(() => null);
    if (item && (item.type === 'Series' || item.type === 'Season')) {
      const episodes = await jf.episodes(item.id);
      const rows = progress.mapFor(userId, episodes.map(ep => ep.id));
      progress.setPlayedMany(userId, 'video', played, episodes
        // Unmarking only clears what "watched" set; a partly re-watched episode keeps its position.
        .filter(ep => played || rows.get(ep.id)?.played)
        .map(ep => ({ itemId: ep.id, durationTicks: ep.runtimeTicks || 0, seriesId: ep.seriesId || (item.type === 'Series' ? item.id : item.seriesId) })));
    }
    progress.setPlayed(userId, id, 'video', played, durationTicks || item?.runtimeTicks || 0,
      item?.type === 'Episode' ? item.seriesId || clientSeriesId : item ? undefined : clientSeriesId);
    // A show with an unwatched episode is no longer a watched show.
    const parent = item?.type === 'Episode' || item?.type === 'Season' ? item.seriesId : undefined;
    if (!played && parent && progress.get(userId, parent)?.played) progress.setPlayed(userId, parent, 'video', false);
    const show = item?.type === 'Series' ? item.id : item?.seriesId || clientSeriesId;
    if (show) await updateNextUp(userId, show);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/** The episode after the furthest one this member started in a show. */
async function nextUpOf(userId: number, seriesId: string): Promise<MediaItem | undefined> {
  const episodes = overlayItems(userId, await jf.episodes(seriesId));
  // Un-marking an episode leaves a played=0 / position=0 row; that is not
  // "watching this show" and must neither anchor nor create a Next Up entry.
  const touched = episodes.map((ep, idx) => ({ ep, idx }))
    .filter(x => x.ep.played || (x.ep.positionTicks || 0) > 5 * 1e7);
  if (!touched.length) return undefined;
  const start = Math.max(...touched.map(x => x.idx));
  return episodes.slice(start).find(ep => {
    const pos = ep.positionTicks || 0;
    const dur = ep.runtimeTicks || 0;
    const inProgress = pos > 5 * 1e7 && (!dur || pos < dur * 0.95);
    return ep.playedPct !== 100 && !inProgress;
  });
}

// Recommendations: Next Up, suggestions, recently added.
async function buildRecommendations(req: AuthedRequest): Promise<{ complete: boolean; value: Recommendations }> {
    const userId = req.user!.id;
    // When Jellyfin does not answer, a rail keeps what it showed before instead of going empty.
    const previous = recsCache.get(userId)?.value;
    let complete = true;
    const nextUp: MediaItem[] = [];
    const seen = new Set<string>();
    const watching = progress.seriesProgress(userId).slice(0, 15);
    for (const s of watching) {
      if (nextUp.length >= 20) break;
      try {
        const pick = await nextUpOf(userId, s.seriesId);
        if (pick && !seen.has(pick.id)) { seen.add(pick.id); nextUp.push(pick); }
      } catch (error) {
        if (reconcileMissingSeries(error, userId, s.seriesId)) continue;
        complete = false;
        const kept = previous?.nextUp.find(ep => ep.seriesId === s.seriesId);
        if (kept && !seen.has(kept.id)) { seen.add(kept.id); nextUp.push(kept); }
      }
    }
    const catalog = await jf.recommendationCatalog().catch(() => { complete = false; return { suggestions: previous?.suggestions || [] }; });
    // Build a private taste profile from this Aerie user's own recent playback.
    // Jellyfin is shared by the household, so its Suggestions endpoint alone is
    // not personal enough.
    const recent = db.prepare(`SELECT item_id FROM playback_progress WHERE user_id=? AND media='video'
      ORDER BY updated_at DESC LIMIT 30`).all(userId) as { item_id: string }[];
    const touched = new Set([...recent.map(x => x.item_id), ...watching.map(s => s.seriesId)]);
    const genreCounts = new Map<string, number>();
    for (const row of recent.slice(0, 12)) {
      const item = await progressItem(userId, row.item_id);
      for (const genre of item?.genres || []) genreCounts.set(genre, (genreCounts.get(genre) || 0) + 1);
    }
    const topGenres = [...genreCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(x => x[0]);
    let personal: MediaItem[] = [];
    for (const genre of topGenres) {
      try {
        const page = await jf.pageByType('Movie,Series', 0, 24, { Genres: genreFilterParam(genre), SortBy: 'CommunityRating', SortOrder: 'Descending' });
        for (const item of page.items) if (!touched.has(item.id) && !personal.some(x => x.id === item.id)) personal.push(item);
      } catch { /* one genre should not fail all recommendations */ }
    }
    // Nothing this member has already seen or is watching now.
    const unseen = (items: MediaItem[]) => overlayItems(userId, items.filter(x => !touched.has(x.id))).filter(x => !x.played);
    personal = unseen(personal).slice(0, 24);
    const combined = [...personal, ...unseen(catalog.suggestions)].filter((x, i, all) => all.findIndex(y => y.id === x.id) === i).slice(0, 24);
    const allowed = (i: MediaItem) => req.user!.features?.[featureForType(i.type)] !== false;
    return { complete, value: { nextUp: nextUp.filter(allowed), personalized: personal.filter(allowed), becauseGenres: topGenres,
      suggestions: combined.filter(allowed) } };
}

// Building the rails walks Jellyfin series by series (~3 s). The last result is
// served at once and rebuilt in the background when it is over two minutes old,
// so "Next up" catches up by the following visit without anyone waiting.
const RECS_FRESH_MS = 2 * 60_000;
const RECS_KEEP_MS = 24 * 60 * 60_000;
type Recommendations = { nextUp: MediaItem[]; personalized: MediaItem[]; becauseGenres: string[]; suggestions: MediaItem[] };
const recsCache = new Map<number, { at: number; value: Recommendations }>();
const recsPending = new Map<number, Promise<Recommendations>>();
function refreshRecommendations(req: AuthedRequest): Promise<Recommendations> {
  const userId = req.user!.id;
  let job = recsPending.get(userId);
  if (!job) {
    job = buildRecommendations(req)
      // An incomplete result counts as old at once: the next visit tries again.
      .then(({ complete, value }) => { recsCache.set(userId, { at: Date.now() - (complete ? 0 : RECS_FRESH_MS + 1), value }); return value; })
      .finally(() => recsPending.delete(userId));
    recsPending.set(userId, job);
  }
  return job;
}
/** The kept rails may be a day old: put the right next episode of one show in them
 * as soon as something in it was finished or (un)marked. Best effort. */
async function updateNextUp(userId: number, seriesId: string): Promise<void> {
  const patch = async () => {
    if (!recsCache.has(userId)) return;
    const pick = await nextUpOf(userId, seriesId);
    const hit = recsCache.get(userId)!;
    const others = hit.value.nextUp.filter(ep => ep.seriesId !== seriesId);
    hit.value = { ...hit.value, nextUp: pick ? [pick, ...others] : others };
  };
  // A rebuild that started before this change would bring the old episode back.
  void recsPending.get(userId)?.then(patch).catch(() => {});
  await patch().catch(() => {});
}
r.get('/recommendations', async (req: AuthedRequest, res, next) => {
  try {
    // New additions come from their own copy, which is newer than the slowly built rails.
    const recent = async () => ({ recentlyAdded: (await recentItems('Movie,Series', 20).catch(() => []))
      .filter(i => req.user!.features?.[featureForType(i.type)] !== false) });
    const hit = recsCache.get(req.user!.id);
    if (hit && Date.now() - hit.at < RECS_KEEP_MS) {
      if (Date.now() - hit.at > RECS_FRESH_MS) void refreshRecommendations(req).catch(() => {});
      return res.json({ ...hit.value, ...await recent() });
    }
    const [value, added] = await Promise.all([refreshRecommendations(req), recent()]);
    res.json({ ...value, ...added });
  }
  catch (e) { if (!jf.configured()) return res.json({ nextUp: [], suggestions: [], recentlyAdded: [] }); next(e); }
});

// "More like this".
r.get('/similar/:id', async (req: AuthedRequest, res, next) => {
  try { res.json(overlayItems(req.user!.id, await jf.similar(String(req.params.id)))); } catch (e) { next(e); }
});

// "Play similar" for a song, album or artist. The guard above has checked the id
// and the member's access to its section.
r.get('/similar/:id/songs', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    if (!HEX_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
    res.json(overlayItems(req.user!.id, await jf.similarSongs(id)));
  } catch (e) { next(e); }
});

// A cached type lookup can outlive an item by a few minutes. Reconcile the
// exact row here as a final guard before the safe 404 reaches the app handler.
r.use((error: unknown, req: AuthedRequest, _res: any, next: (error: unknown) => void) => {
  const parts = req.path.split('/').filter(Boolean);
  const dynamic = ['item', 'playback', 'direct', 'stream', 'offline', 'streams', 'hls', 'image', 'preview', 'similar', 'subtitle']
    .includes(parts[0]);
  const id = dynamic ? parts[1]
    : (req.path === '/progress' || req.path === '/played') ? String(req.body?.id || '') : '';
  if (id) reconcileMissingItem(error, req.user!.id, id);
  next(error);
});

export default r;
