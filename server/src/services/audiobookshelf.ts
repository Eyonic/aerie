// Audiobookshelf client — powers Audiobooks and Podcasts sections.
import { config } from '../config.js';
import type { Book, Chapter, PodcastEpisode } from '../lib/model.js';
import { repairMojibake } from '../lib/text-repair.js';
import { cleanAuthor } from '../lib/series-order.js';
import { OutboundHttpError, outboundJson, outboundVoid } from './outbound-http.js';

const base = config.audiobookshelf.url.replace(/\/$/, '');
const key = () => config.audiobookshelf.apiKey;

export function configured(): boolean { return !!key(); }

async function abs(path: string, params: Record<string, any> = {}): Promise<any> {
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params)) if (v != null) url.searchParams.set(k, String(v));
  try {
    return (await outboundJson<any>(url, {
      headers: { Authorization: `Bearer ${key()}` }, timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024,
    })).body;
  } catch (error) {
    if (error instanceof OutboundHttpError && error.upstreamStatus) {
      // An unknown book is the caller's 404, not a server fault.
      throw Object.assign(new Error(`abs ${error.upstreamStatus} ${path}`, { cause: error }),
        error.upstreamStatus === 404 ? { status: 404 } : {});
    }
    throw error;
  }
}

// `v` (the item's updatedAt) makes the cached artwork immutable until the
// item changes in Audiobookshelf; without it covers are re-fetched weekly.
export function coverUrl(itemId: string, updatedAt?: unknown): string {
  const v = Number(updatedAt);
  return `/api/books/cover/${itemId}?w=480${Number.isSafeInteger(v) && v > 0 ? `&v=${v}` : ''}`;
}
export function directCoverUrl(itemId: string): string {
  return `${base}/api/items/${itemId}/cover?token=${key()}`;
}

export async function libraries(): Promise<{ id: string; name: string; mediaType: string }[]> {
  const data = await abs('/api/libraries');
  return (data.libraries || []).map((l: any) => ({ id: l.id, name: l.name, mediaType: l.mediaType }));
}

// Per-user listening progress lives in /api/me (mediaProgress[]), NOT on the
// library-items response — reading it inline always yields 0%. Fetch it once and
// merge by libraryItemId so "Continue listening" and resume actually work.
export async function progressMap(): Promise<Map<string, { progress: number; currentTime: number }>> {
  const map = new Map<string, { progress: number; currentTime: number }>();
  try {
    const me = await abs('/api/me');
    for (const p of me.mediaProgress || []) {
      if (p.libraryItemId) map.set(p.libraryItemId, { progress: p.progress || 0, currentTime: p.currentTime || 0 });
    }
  } catch { /* best-effort */ }
  return map;
}

// Library-relative folder of each item, kept server-side only (series
// inference reads folder names; clients never see paths).
const folders = new Map<string, string>();
export function bookFolder(id: string): string | undefined { return folders.get(id); }

function mapItem(it: any, progMap?: Map<string, { progress: number; currentTime: number }>): Book {
  const media = it.media || {};
  const meta = media.metadata || {};
  const prog = progMap?.get(it.id) || it.userMediaProgress || it.progress;
  if (typeof it.relPath === 'string' && it.id) {
    if (folders.size > 50_000) folders.clear();
    folders.set(String(it.id), it.relPath.slice(0, 500));
  }
  const series = meta.seriesName || meta.series?.[0]?.name;
  return {
    id: it.id,
    libraryItemId: it.id,
    // Folder/tag metadata often arrives mis-decoded or with credits in the author.
    title: repairMojibake(meta.title || it.title || 'Untitled'),
    author: cleanAuthor(meta.authorName || (meta.authors?.map((a: any) => a.name).join(', ')) || meta.author),
    narrator: meta.narratorName || (Array.isArray(meta.narrators) ? meta.narrators.join(', ') : undefined),
    series: series ? repairMojibake(String(series)) : undefined,
    coverUrl: coverUrl(it.id, it.updatedAt),
    durationSec: media.duration,
    numChapters: media.numChapters || media.chapters?.length,
    progressPct: prog ? Math.round((prog.progress || 0) * 100) : 0,
    currentTimeSec: prog?.currentTime,
    // Conditional has lower precedence than ||. The old expression therefore
    // classified every truthy `mediaType` (including "book") as a podcast.
    mediaType: it.mediaType === 'podcast' || media.metadata?.type === 'podcast' ? 'podcast' : 'book',
    addedAt: Number(it.addedAt) || undefined,
  };
}

export async function listLibraryItems(libraryId: string): Promise<Book[]> {
  const pageSize = 200;
  const items: any[] = [];
  let page = 0;

  // Audiobookshelf paginates this endpoint. Fetch every page instead of
  // silently treating the first 200 results as the complete library.
  while (true) {
    const data = await abs(`/api/libraries/${libraryId}/items`, {
      limit: pageSize,
      page,
      sort: 'media.metadata.title',
    });
    const results = Array.isArray(data.results) ? data.results : [];
    items.push(...results);

    const total = Number(data.total);
    if (results.length === 0
      || (Number.isFinite(total) && items.length >= total)
      || results.length < pageSize) break;
    page++;
  }

  const progs = await progressMap();
  return items.map((it: any) => mapItem(it, progs));
}

export async function listLibraryItemsPage(libraryId: string, offset: number, limit: number) {
  const pageSize = Math.min(100, Math.max(1, limit));
  const page = Math.floor(Math.max(0, offset) / pageSize);
  const data = await abs(`/api/libraries/${libraryId}/items`, { limit: pageSize, page, sort: 'media.metadata.title' });
  const progs = await progressMap();
  return { items: (data.results || []).map((it: any) => mapItem(it, progs)), total: Number(data.total || 0) };
}

const recentCache = new Map<'book' | 'podcast', { expires: number; items: Book[] }>();

// Newest arrivals across every library of one type. Audiobookshelf sorts by its
// own `addedAt`, so one small page per library is enough.
export async function recentlyAdded(mediaType: 'book' | 'podcast', limit: number): Promise<Book[]> {
  const count = Math.min(60, Math.max(1, Math.floor(limit) || 24));
  const cached = recentCache.get(mediaType);
  if (cached && cached.expires > Date.now() && cached.items.length >= count) return cached.items.slice(0, count);
  try { return (await loadRecent(mediaType)).slice(0, count); } catch (error) {
    if (cached) return cached.items.slice(0, count);
    throw error;
  }
}

async function loadRecent(mediaType: 'book' | 'podcast'): Promise<Book[]> {
  const target = (await libraries()).filter(l => l.mediaType === mediaType);
  const rows: any[] = [];
  let failure: unknown;
  for (const library of target) {
    try {
      const data = await abs(`/api/libraries/${library.id}/items`, { limit: 60, page: 0, sort: 'addedAt', desc: 1 });
      rows.push(...(Array.isArray(data.results) ? data.results : []));
    } catch (error) { failure = error; /* show what the others have */ }
  }
  // "Unreachable" is not "nothing new".
  if (failure && !rows.length) throw failure;
  rows.sort((a, b) => Number(b.addedAt || 0) - Number(a.addedAt || 0));
  const progs = await progressMap();
  const items = rows.slice(0, 60).map(it => mapItem(it, progs));
  if (!failure) recentCache.set(mediaType, { expires: Date.now() + 60_000, items });
  return items;
}

const libraryCache = new Map<'book' | 'podcast', { expires: number; items: Book[] }>();

// A podcast keeps its audio in episodes (books keep it in audioFiles/chapters).
// Newest first, only what is really downloaded and can be played.
function mapEpisodes(it: any): PodcastEpisode[] {
  return (Array.isArray(it.media?.episodes) ? it.media.episodes : [])
    .filter((e: any) => e?.id && e.audioFile?.ino)
    .map((e: any): PodcastEpisode => ({
      id: `pod_${e.id}`, // progress.resume tells episodes from books by this
      title: repairMojibake(String(e.title || 'Untitled episode')),
      ino: String(e.audioFile.ino),
      mimeType: e.audioFile.mimeType || 'audio/mpeg',
      durationSec: Number(e.audioFile.duration || e.duration) || undefined,
      publishedAt: Number(e.publishedAt) || Date.parse(e.pubDate || '') || Number(e.addedAt) || undefined,
    }))
    .sort((a: PodcastEpisode, b: PodcastEpisode) => (b.publishedAt || 0) - (a.publishedAt || 0));
}

const episodeCache = new Map<string, { expires: number; episodes: PodcastEpisode[] }>();

/** Every show with its episodes. The list itself has none, so each show is read once and kept for ten minutes. */
export async function podcastShows(): Promise<{ show: Book; episodes: PodcastEpisode[] }[]> {
  const shows = await allBooks('podcast');
  const out: { show: Book; episodes: PodcastEpisode[] }[] = [];
  for (let i = 0; i < shows.length; i += 6) {
    out.push(...await Promise.all(shows.slice(i, i + 6).map(async show => {
      const cached = episodeCache.get(show.id);
      if (cached && cached.expires > Date.now()) return { show, episodes: cached.episodes };
      try {
        const episodes = mapEpisodes(await abs(`/api/items/${show.id}`, { expanded: 1 }));
        episodeCache.set(show.id, { expires: Date.now() + 10 * 60_000, episodes });
        return { show, episodes };
      } catch { return { show, episodes: cached?.episodes || [] }; }
    })));
  }
  return out;
}

const libraryLoads = new Map<'book' | 'podcast', Promise<Book[]>>();

/** How long a visitor waits for a fresh list before getting the previous one (tests lower it). */
export const libraryTuning = { staleAfterMs: 60_000, waitMs: 700 };

/** A book from the last loaded library, without asking Audiobookshelf. */
export function knownBook(id: string): Book | undefined {
  return libraryCache.get('book')?.items.find(book => book.id === id);
}

/**
 * The whole library, fresh for a minute. After that it is read again; when that
 * takes long or fails, the previous list is shown instead of a wait or an error.
 * Callers that arrive during a load share it.
 */
export async function allBooks(mediaType: 'book' | 'podcast'): Promise<Book[]> {
  const cached = libraryCache.get(mediaType);
  if (cached && cached.expires > Date.now()) return cached.items;
  let load = libraryLoads.get(mediaType);
  if (!load) {
    load = loadAllBooks(mediaType).finally(() => libraryLoads.delete(mediaType));
    libraryLoads.set(mediaType, load);
  }
  if (!cached) return load;
  let timer: NodeJS.Timeout | undefined;
  const previous = new Promise<Book[]>(resolve => { timer = setTimeout(resolve, libraryTuning.waitMs, cached.items); });
  return Promise.race([load.catch(() => cached.items), previous]).finally(() => clearTimeout(timer));
}

async function loadAllBooks(mediaType: 'book' | 'podcast'): Promise<Book[]> {
  const target = (await libraries()).filter(library => library.mediaType === mediaType);
  const out: Book[] = [];
  let failure: unknown;
  for (const library of target) {
    try { out.push(...await listLibraryItems(library.id)); } catch (error) { failure = error; /* show what the others have */ }
  }
  // Do not show or remember a library that happened to be unreachable as empty.
  if (failure && (!out.length || libraryCache.has(mediaType))) throw failure;
  if (!failure) libraryCache.set(mediaType, { expires: Date.now() + libraryTuning.staleAfterMs, items: out });
  return out;
}

export async function allBooksPage(mediaType: 'book' | 'podcast', offset: number, limit: number, query = '') {
  const libs = (await libraries()).filter(l => l.mediaType === mediaType);
  // ABS can page one library efficiently. Multi-library and text searches are
  // uncommon, and fall back to the complete cached list for correct ordering.
  if (libs.length === 1 && !query) return listLibraryItemsPage(libs[0].id, offset, limit);
  const q = query.trim().toLowerCase();
  const all = (await allBooks(mediaType)).filter(b => !q || b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.series || '').toLowerCase().includes(q));
  return { items: all.slice(offset, offset + limit), total: all.length };
}

export async function itemDetail(id: string): Promise<Book & { chapters: Chapter[]; tracks?: any[]; genres: string[]; overview?: string; episodes?: PodcastEpisode[] }> {
  const it = await abs(`/api/items/${id}`, { expanded: 1 });
  const book = mapItem(it);
  const chapters: Chapter[] = (it.media?.chapters || []).map((c: any) => ({
    id: c.id, title: c.title, start: c.start, end: c.end,
  }));
  const genres = Array.isArray(it.media?.metadata?.genres) ? it.media.metadata.genres.map(String).filter(Boolean) : [];
  return { ...book, chapters, genres, overview: it.media?.metadata?.description,
    ...(book.mediaType === 'podcast' ? { episodes: mapEpisodes(it) } : {}) };
}

// One playable track per audio file (audiobooks can be multi-file — one MP3 per
// chapter — and even single-file books must be streamed per-FILE, because the
// item-level /download zips the whole folder when it contains cover/metadata).
export async function getAudioTracks(id: string): Promise<{ ino: string; index: number; title: string; durationSec: number; mimeType: string }[]> {
  const it = await abs(`/api/items/${id}`, { expanded: 1 });
  if (it.mediaType === 'podcast') {
    return mapEpisodes(it).map((e, i) => ({ ino: e.ino, index: i + 1, title: e.title, durationSec: e.durationSec || 0, mimeType: e.mimeType }));
  }
  const files = it.media?.audioFiles || [];
  return files
    .filter((f: any) => !f.exclude && f.ino)
    .sort((a: any, b: any) => (a.index || 0) - (b.index || 0))
    .map((f: any) => ({
      ino: String(f.ino),
      index: f.index,
      title: f.metadata?.filename?.replace(/\.[^.]+$/, '') || `Part ${f.index}`,
      durationSec: f.duration || 0,
      mimeType: f.mimeType || 'audio/mpeg',
    }));
}

// What a "save this book to my device" download consists of: the audio files
// in play order, with the size and extension of each.
export async function downloadPlan(id: string): Promise<{ title: string; author: string; files: { ino: string; ext: string; size: number; codec: string; channels: number; durationSec: number }[] }> {
  const it = await abs(`/api/items/${id}`, { expanded: 1 });
  const book = mapItem(it);
  const files = (it.media?.audioFiles || [])
    .filter((f: any) => !f.exclude && f.ino)
    .sort((a: any, b: any) => (a.index || 0) - (b.index || 0))
    .map((f: any) => ({
      ino: String(f.ino),
      ext: String(f.metadata?.ext || '').toLowerCase(),
      size: Number(f.metadata?.size) > 0 ? Number(f.metadata.size) : 0,
      codec: String(f.codec || '').toLowerCase(),
      channels: Number(f.channels) > 0 ? Number(f.channels) : 2,
      durationSec: Number(f.duration) > 0 ? Number(f.duration) : 0,
    }));
  return { title: book.title, author: book.author || '', files };
}

export function directFileUrl(id: string, ino: string): string {
  return `${base}/api/items/${id}/file/${ino}/download?token=${key()}`;
}

export function streamUrl(id: string): string {
  return `/api/books/stream/${id}`;
}
export function fileStreamUrl(id: string, ino: string): string {
  return `/api/books/file/${id}/${ino}`;
}
export function directPlayUrl(id: string): string {
  return `${base}/api/items/${id}/play?token=${key()}`;
}

export async function updateProgress(id: string, currentTime: number, duration: number) {
  try {
    await outboundVoid(`${base}/api/me/progress/${id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ currentTime, duration, progress: duration ? currentTime / duration : 0 }),
      timeoutMs: 10_000,
    });
  } catch { /* best-effort */ }
}

export { base as absBase, key as absKey };
