// Audiobooks + Podcasts — Audiobookshelf-backed, streamed through Aerie.
import { Router } from 'express';
import * as abs from '../services/audiobookshelf.js';
import { dedupeLibrary, groupSeries, sortSeries, type KnownPlace } from '../services/audiobook-series.js';
import { type AuthedRequest } from '../lib/auth.js';
import { bookDownloadName, BOOK_DOWNLOAD_TTL_MS, mintBookDownloadTicket } from '../services/book-download.js';
import { BOOK_DOWNLOAD_MAX_BYTES, bookDownloadSize, bookTooBigToDownload, combineMode } from '../services/book-combine.js';
import * as progress from '../services/progress.js';
import { isJellyfinItemId } from '../services/jellyfin-progress.js';
import { acceptsAvif, cachedWebp, imageWidth } from '../services/image-cache.js';
import { coverVariant, coverVersion } from '../services/artwork.js';
import type { Book, PodcastEpisode, PodcastShow } from '../lib/model.js';
import { copyMediaHeaders, openMediaStream, pipeMediaBody } from '../services/media-proxy.js';

const r = Router();

r.use((req: AuthedRequest, res, next) => {
  if (req.user!.features?.audiobooks === false) return res.status(403).json({ error: 'feature_disabled' });
  next();
});

r.get('/status', (_req, res) => res.json({ configured: abs.configured() }));

// Ids and inos are interpolated into upstream Audiobookshelf URLs that carry the
// service token; an encoded `/`, `?` or `..` must never reach that path.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
for (const name of ['id', 'ino']) {
  r.param(name, (_req, res, next, value) => SAFE_ID.test(String(value)) ? next() : void res.status(400).json({ error: 'invalid_id' }));
}

function overlayBook(book: Book, row?: { positionTicks: number; durationTicks: number; played: boolean } | null): Book {
  // No Aerie row = clean per-user state. ABS's own progressPct/currentTimeSec is
  // the SHARED backend account's — never surface it, or one member's listening
  // position would show for everyone.
  if (!row) return { ...book, currentTimeSec: 0, progressPct: 0 };
  const durationTicks = row.durationTicks || Math.round((book.durationSec || 0) * 1e7);
  // A stored position can exceed the real length (bad client input, re-encoded book).
  const bounded = durationTicks > 0 ? Math.min(row.positionTicks, durationTicks) : row.positionTicks;
  // Never round an unfinished book up to 100%: that would hide its last minutes from Continue listening.
  const progressPct = durationTicks > 0
    ? (progress.isFinished('audio', bounded, durationTicks) ? 100 : Math.min(99, Math.round((bounded / durationTicks) * 100)))
    : (row.played ? 100 : 0);
  return { ...book, currentTimeSec: bounded / 1e7, progressPct };
}

function overlayBooks(userId: number, books: Book[]): Book[] {
  const rows = progress.mapFor(userId, books.map(b => b.id));
  return books.map(b => overlayBook(b, rows.get(b.id)));
}

/** Series places the background identifier found; the library works without them. */
async function knownPlaces(): Promise<(id: string) => KnownPlace | undefined> {
  try {
    const places = (await import('../services/book-identify.js')).identifiedPlaces();
    return id => places.get(id);
  } catch { return () => undefined; }
}

// Every episode has its own place, saved under the episode's id.
function overlayEpisodes(userId: number, episodes: PodcastEpisode[]): PodcastEpisode[] {
  const rows = progress.mapFor(userId, episodes.map(e => e.id));
  return episodes.map(e => {
    const { currentTimeSec, progressPct } = overlayBook({ durationSec: e.durationSec } as Book, rows.get(e.id));
    return { ...e, currentTimeSec, progressPct };
  });
}

// The play button of a show: the episode last listened to, else the newest one not heard yet.
function withEpisodes(userId: number, shows: { show: Book; episodes: PodcastEpisode[] }[]): PodcastShow[] {
  const recent = new Map(progress.resume(userId, 'audio', 200, true).map((row, order) => [row.itemId, order]));
  const order = (e: PodcastEpisode) => recent.get(e.id) ?? Infinity;
  return shows.map(({ show, episodes: raw }) => {
    const episodes = overlayEpisodes(userId, raw);
    const started = episodes.filter(e => recent.has(e.id) && e.progressPct! < 100).sort((a, b) => order(a) - order(b))[0];
    const episode = started || episodes.find(e => e.progressPct! < 100) || episodes[0];
    return { ...show, currentTimeSec: episode?.currentTimeSec || 0, progressPct: episode?.progressPct || 0,
      episodeCount: episodes.length, episode, episodeIsNewest: !!episode && episode === episodes[0] };
  });
}

r.get('/audiobooks', async (req: AuthedRequest, res, next) => {
  try {
    if (req.query.paged) {
      const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
      const pageLimit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 50)));
      // Paged from the (cached) whole library with the series view's dedupe, so
      // "All books" counts re-imported copies once, like the series view does.
      // Progress is overlaid first: the copy with this member's progress is kept.
      const q = String(req.query.q || '').trim().toLowerCase();
      const all = dedupeLibrary(overlayBooks(req.user!.id, await abs.allBooks('book')), abs.bookFolder, await knownPlaces())
        .filter(b => !q || b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q) || (b.series || '').toLowerCase().includes(q));
      if (!q) all.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
      const items = all.slice(offset, offset + pageLimit);
      return res.json({ items, total: all.length, offset, limit: pageLimit, hasMore: offset + items.length < all.length });
    }
    const raw = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    const limit = Math.min(500, Math.max(0, Math.floor(Number(raw) || 0)));
    const books = await abs.allBooks('book');
    res.json(overlayBooks(req.user!.id, limit ? books.slice(0, limit) : books));
  } catch (e) { if (!abs.configured()) return res.json([]); next(e); }
});
// Series view: the library grouped by series (books in reading order), paged by series.
r.get('/series', async (req: AuthedRequest, res, next) => {
  try {
    const offset = Math.max(0, Math.floor(Number(req.query.offset) || 0));
    const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 48)));
    const sort = req.query.sort === 'books' ? 'books' : req.query.sort === 'name' ? 'name' : 'recent';
    const groups = sortSeries(groupSeries(overlayBooks(req.user!.id, await abs.allBooks('book')), abs.bookFolder, await knownPlaces()), sort);
    // ?standalone=1 pages the books that belong to no series (its own view on
    // the Audiobooks page instead of a card after hundreds of series).
    if (req.query.standalone === '1') {
      const books = groups.find(g => g.standalone)?.books || [];
      return res.json({ items: books.slice(offset, offset + limit), total: books.length, offset, limit });
    }
    // ?exclude=standalone: the series grid only (the page shows standalone separately).
    const list = req.query.exclude === 'standalone' ? groups.filter(g => !g.standalone) : groups;
    res.json({ items: list.slice(offset, offset + limit), total: list.length, seriesCount: groups.filter(g => !g.standalone).length,
      standaloneCount: groups.find(g => g.standalone)?.bookCount || 0, offset, limit });
  } catch (e) { if (!abs.configured()) return res.json({ items: [], total: 0, seriesCount: 0 }); next(e); }
});

r.get('/podcasts', async (req: AuthedRequest, res, next) => {
  try { res.json(withEpisodes(req.user!.id, await abs.podcastShows())); } catch (e) { if (!abs.configured()) return res.json([]); next(e); }
});

// Newest books first (the library itself is alphabetical).
r.get('/recent', async (req: AuthedRequest, res, next) => {
  try {
    if (!abs.configured()) return res.json([]);
    const raw = Array.isArray(req.query.limit) ? req.query.limit[0] : req.query.limit;
    res.json(overlayBooks(req.user!.id, await abs.recentlyAdded('book', Number(raw) || 24)));
  } catch (e) { next(e); }
});

// Continue listening comes from this user's progress rows, not from whichever
// page of the (alphabetical) library the client has loaded.
r.get('/resume', async (req: AuthedRequest, res, next) => {
  if (!abs.configured()) return res.json([]);
  // Car mode stores song positions under media='audio' too; those are Jellyfin ids.
  // Read well past them: twenty half-played songs must not push every book out.
  const rows = progress.resume(req.user!.id, 'audio', 300).filter(row => SAFE_ID.test(row.itemId) && !isJellyfinItemId(row.itemId)).slice(0, 20);
  let failure: unknown;
  const books = await Promise.all(rows.map(async row => {
    const known = abs.knownBook(row.itemId);
    if (known) return overlayBook(known, row);
    try {
      const { chapters: _chapters, overview: _overview, ...book } = await abs.itemDetail(row.itemId);
      return overlayBook(book, row);
    } catch (e: any) { if (e?.status !== 404) failure = e; return null; }
  }));
  // Audiobookshelf being away is an error, not "nothing to continue".
  if (failure && books.every(b => !b)) return next(failure);
  res.json(books.filter(b => b && b.mediaType === 'book' && (b.progressPct || 0) < 100));
});

r.get('/item/:id', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const item = await abs.itemDetail(id);
    const book = overlayBook(item, progress.get(req.user!.id, id));
    res.json(item.episodes ? { ...book, episodes: overlayEpisodes(req.user!.id, item.episodes) } : book);
  } catch (e) { next(e); }
});

r.get('/cover/:id', async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const width = imageWidth(req.query.w, 480, 960);
    const version = coverVersion(req.query.v);
    const cached = await cachedWebp(coverVariant(id, width, version, acceptsAvif(req.headers?.accept)));
    res.setHeader('Content-Type', cached.type || 'image/webp'); res.setHeader('Vary', 'Accept');
    res.setHeader('Cache-Control', version ? 'private, max-age=604800, immutable' : 'private, max-age=86400');
    res.setHeader('X-Aerie-Image-Cache', cached.hit ? 'HIT' : 'MISS');
    res.sendFile(cached.file);
  } catch (e) { next(e); }
});

// Range-aware, backpressure-safe proxy of any ABS URL to the browser.
export async function proxyAudio(req: any, res: any, target: string, beforeBody?: () => void) {
  // A syntactically invalid Range is ignored (RFC 9110), never forwarded upstream.
  const range = /^bytes=(\d+-\d*|-\d+)$/.test(String(req.headers.range || '')) ? req.headers.range : undefined;
  const opened = await openMediaStream(target, abs.absBase, range ? { Range: range } : {});
  const status = opened.response.status;
  if (status < 200 || status >= 300) {
    // Never relay an upstream error page as audio: the player would surface a
    // raw decode error instead of a readable reason.
    opened.controller.abort();
    if (status === 404) return res.status(404).json({ error: 'audio_file_missing' });
    // ABS answers an unsatisfiable Range with a 5xx. Probe the real size so a
    // seek past the end is reported as 416 rather than as a server fault.
    const start = /^bytes=(\d+)-/.exec(String(range || ''))?.[1];
    if (start !== undefined) {
      const probe = await openMediaStream(target, abs.absBase, { Range: 'bytes=0-0' }).catch(() => null);
      probe?.controller.abort();
      const size = Number(/\/(\d+)$/.exec(probe?.response.headers.get('content-range') || '')?.[1]);
      if (status === 416 || (Number.isFinite(size) && Number(start) >= size)) {
        if (Number.isFinite(size)) res.setHeader('Content-Range', `bytes */${size}`);
        return res.status(416).end();
      }
    }
    return res.status(status === 416 ? 416 : 502).json({ error: 'stream_unavailable' });
  }
  copyMediaHeaders(opened.response, res);
  if (!res.getHeader('accept-ranges')) res.setHeader('Accept-Ranges', 'bytes');
  beforeBody?.();
  await pipeMediaBody(req, res, opened);
}

// Per-book tracks (one per audio file) — the frontend plays these as a queue so
// multi-file audiobooks work; single-file books just get a one-item queue.
r.get('/tracks/:id', async (req, res, next) => {
  try {
    const tracks = await abs.getAudioTracks(req.params.id);
    res.json(tracks.map(t => ({ ...t, streamUrl: abs.fileStreamUrl(req.params.id, t.ino) })));
  } catch (e) { next(e); }
});

// Stream a specific audio FILE (correct for multi-file + folders with extras).
r.get('/file/:id/:ino', async (req, res, next) => {
  try { await proxyAudio(req, res, abs.directFileUrl(req.params.id, req.params.ino)); }
  catch (e) { next(e); }
});

// Back-compat single stream: resolve to the book's FIRST audio file (never the
// item-level /download, which returns a ZIP when the folder has cover/metadata).
r.get('/stream/:id', async (req, res, next) => {
  try {
    const tracks = await abs.getAudioTracks(req.params.id);
    if (!tracks.length) return res.status(404).json({ error: 'no_audio' });
    await proxyAudio(req, res, abs.directFileUrl(req.params.id, tracks[0].ino));
  } catch (e) { next(e); }
});

// ---- Save a book to the device as a real file ----
// The in-app "offline" copy lives in browser storage: it only downloads while
// the app stays open and is invisible to the phone. This hands the phone's own
// download manager a link it can fetch without Aerie's session (see
// services/book-download.ts): one audio file as it is, several joined into one MP3.
r.post('/download-link/:id', async (req: AuthedRequest, res, next) => {
  try {
    const plan = await abs.downloadPlan(String(req.params.id));
    if (!plan.files.length) return res.status(404).json({ error: 'no_audio' });
    if (bookTooBigToDownload(plan.files)) {
      return res.status(413).json({ error: 'book_too_big', sizeBytes: bookDownloadSize(plan.files), maxBytes: BOOK_DOWNLOAD_MAX_BYTES });
    }
    const filename = bookDownloadName(plan);
    const ticket = mintBookDownloadTicket(String(req.params.id), req.user!.id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      url: `/api/books/dl/${ticket}/${encodeURIComponent(filename)}`,
      filename,
      files: plan.files.length,
      // Several files are joined into one MP3 while downloading; its size is an estimate.
      combined: plan.files.length > 1,
      reencoded: plan.files.length > 1 && combineMode(plan.files).mode === 'encode',
      sizeBytes: bookDownloadSize(plan.files),
      expiresInSec: Math.floor(BOOK_DOWNLOAD_TTL_MS / 1000),
    });
  } catch (e) { next(e); }
});

const MAX_BOOK_SECONDS = 10 * 365 * 24 * 60 * 60;
r.post('/progress', async (req, res) => {
  const { id, currentTime, duration } = req.body || {};
  if (typeof id !== 'string' || !SAFE_ID.test(id)) return res.status(400).json({ error: 'invalid_id' });
  const seconds = (value: unknown) => value == null ? 0 : typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  const rawPosition = seconds(currentTime);
  const rawDuration = seconds(duration);
  if (!Number.isFinite(rawPosition) || !Number.isFinite(rawDuration) || rawPosition < 0 || rawDuration < 0) {
    return res.status(400).json({ error: 'invalid_progress' });
  }
  // A position past the reported duration means the duration is the wrong one
  // (e.g. one file of a multi-file book), so drop the duration — never pull a
  // listener's place backwards to fit it.
  const positionSec = Math.min(MAX_BOOK_SECONDS, rawPosition);
  // Players run a fraction past the listed length at the very end: that is a finished book.
  const atEnd = rawDuration > 60 && positionSec > rawDuration && positionSec - rawDuration <= 2;
  const durationSec = atEnd ? positionSec : rawDuration >= positionSec ? Math.min(MAX_BOOK_SECONDS, rawDuration) : 0;
  progress.report(
    (req as AuthedRequest).user!.id,
    id,
    'audio',
    Math.round(positionSec * 1e7),
    Math.round(durationSec * 1e7),
  );
  res.json({ ok: true });
});

export default r;
