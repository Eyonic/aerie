// Requests — search & request movies/TV via Jellyseerr, music via Lidarr,
// audiobooks via AudioBook Bay + bookarr.
import { Router } from 'express';
import { type AuthedRequest } from '../lib/auth.js';
import { audit, db } from '../lib/db.js';
import * as js from '../services/jellyseerr.js';
import * as lidarr from '../services/lidarr.js';
import * as abb from '../services/audiobookbay.js';
import * as catalog from '../services/audiobook-catalog.js';
import * as bookIdentify from '../services/book-identify.js';
import { acceptsAvif, cachedWebp, imageWidth } from '../services/image-cache.js';
import {
  MAX_REQUEST_OWNERSHIP_AUDIT_ROWS,
  mediaRequestAuditRecord,
  requestOwnershipAuditTargets,
  requestsOwnedByUser,
  validateMediaRequestInput,
} from '../services/request-ownership.js';
import { auditTime, bookRequestStatus, musicRequestStatus } from '../services/request-status.js';

const r = Router();

const booksAllowed = (req: AuthedRequest) => req.user!.features?.audiobooks !== false;

r.get('/status', async (req: AuthedRequest, res) => {
  // Probe the backends concurrently — sequential awaits stack their timeouts
  // (~27s worst case) and this call gates the whole Requests page. The
  // audiobook probe is not awaited past a short budget: the feed may be slow.
  const books = booksAllowed(req)
    ? Promise.race([catalog.status(), new Promise<{ online: boolean; requests: boolean; live?: boolean }>(resolve =>
      setTimeout(() => resolve({ online: false, requests: abb.requestsConfigured() }), 1_500).unref())])
    : Promise.resolve(null);
  const [online, musicOnline, booksStatus] = await Promise.all([
    js.configured() ? js.status() : Promise.resolve(false),
    lidarr.configured() ? lidarr.status() : Promise.resolve(false),
    books.catch(() => ({ online: false, requests: abb.requestsConfigured() })),
  ]);
  res.json({
    configured: js.configured(), online,
    music: { configured: lidarr.configured(), online: musicOnline },
    books: booksStatus ? { configured: true, online: booksStatus.online, live: booksStatus.live ?? booksStatus.online, requests: booksStatus.requests } : { configured: false, online: false, requests: false },
  });
});

// ---- Audiobook requests (AudioBook Bay → bookarr → Deluge → Audiobookshelf) ----
r.use('/books', (req: AuthedRequest, res, next) => {
  if (!booksAllowed(req)) return res.status(403).json({ error: 'feature_disabled' });
  next();
});

// Everything below reads Aerie's own catalogue (services/audiobook-catalog.ts),
// which keeps answering while AudioBook Bay is down.
r.get('/books/feed', async (_req, res, next) => {
  try { res.json(await catalog.latest()); } catch (e) { next(e); }
});

r.get('/books/browse', async (req, res, next) => {
  try {
    await catalog.ensureSynced();
    const q = req.query;
    res.json(await catalog.browse({
      category: typeof q.category === 'string' ? q.category.slice(0, 60) : undefined,
      language: typeof q.language === 'string' ? q.language.slice(0, 40) : undefined,
      q: typeof q.q === 'string' ? q.q.slice(0, 120) : undefined,
      sort: q.sort === 'title' || q.sort === 'author' ? q.sort : 'new',
      offset: Number(q.offset) || 0,
      limit: Number(q.limit) || 48,
    }));
  } catch (e) { next(e); }
});

// Other books in the same series, from the catalogue only (no AudioBook Bay traffic).
r.get('/books/series/:id', async (req, res, next) => {
  try {
    const view = await catalog.seriesOf(String(req.params.id).slice(0, 200));
    if (!view) return res.status(404).json({ error: 'not_found' });
    res.json(view);
  } catch (e) { next(e); }
});

// Admins: how far the background identifier got, and the books it is unsure about.
r.get('/books/library-check', (req: AuthedRequest, res) => {
  if (req.user!.role !== 'admin') return res.status(403).json({ error: 'admin_only' });
  res.json(bookIdentify.status());
});

r.get('/books/search', async (req, res, next) => {
  try { res.json(await catalog.search(String(req.query.q || ''))); } catch (e) { next(e); }
});

r.get('/books/mine', async (req: AuthedRequest, res, next) => {
  try {
    const rows = db.prepare(
      "SELECT ts, target, meta FROM audit WHERE user_id=? AND action='audiobook_requested' ORDER BY ts DESC LIMIT 60",
    ).all(req.user!.id) as any[];
    const seen = new Set<string>();
    const items: any[] = [];
    for (const row of rows) {
      const hash = String(row.target || '');
      if (!hash || seen.has(hash)) continue;
      seen.add(hash);
      let meta: any = {};
      try { meta = JSON.parse(row.meta || '{}'); } catch { /* */ }
      items.push({
        infoHash: hash, id: String(meta.id || ''), title: String(meta.title || 'Audiobook'), author: meta.author || undefined,
        coverUrl: typeof meta.coverUrl === 'string' && meta.coverUrl.startsWith('/api/requests/image?') ? meta.coverUrl : undefined,
        size: meta.size || undefined,
        createdAt: row.ts ? `${String(row.ts).replace(' ', 'T')}Z` : undefined,
      });
      if (items.length >= 40) break;
    }
    const matches = await abb.libraryMatches(items);
    const now = Date.now();
    res.json(items.map((item, i) => {
      const book = matches[i];
      return {
        ...item,
        // available | downloading | stalled (no library match after days).
        status: bookRequestStatus(!!book, auditTime(item.createdAt), now),
        ...(book ? { libraryItemId: book.id } : {}),
      };
    }));
  } catch (e) { next(e); }
});

r.post('/books', async (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.body?.id || '').trim().toLowerCase();
    const title = String(req.body?.title || '').trim().slice(0, 300);
    if (!id || !title) return res.status(400).json({ error: 'missing_book' });
    const author = String(req.body?.author || '').trim().slice(0, 200) || undefined;
    const coverUrl = typeof req.body?.coverUrl === 'string' && req.body.coverUrl.startsWith('/api/requests/image?') ? req.body.coverUrl.slice(0, 2000) : undefined;
    if (!abb.requestsConfigured()) return res.status(503).json({ error: 'audiobook_requests_not_configured' });
    const detail = await catalog.detail(id);
    // Somebody already asked for this exact torrent: Deluge has it (and would
    // refuse a duplicate), so do not re-add or steal attribution — just report it.
    const already = db.prepare("SELECT 1 FROM audit WHERE action='audiobook_requested' AND target=? LIMIT 1").get(detail.infoHash);
    if (!already) {
      await abb.queue(detail, title);
      audit(req.user!.id, req.user!.username, 'audiobook_requested', detail.infoHash, req.ip,
        { id, title, author, coverUrl, size: detail.size });
    }
    res.json({ ok: true, already: !!already, infoHash: detail.infoHash });
  } catch (e) { next(e); }
});

// ---- Music requests via Lidarr (Jellyseerr can't do music) ----
r.get('/music/search', async (req, res, next) => {
  try { res.json(await lidarr.searchArtists(String(req.query.q || ''))); }
  catch (e) { if (!lidarr.configured()) return res.json([]); next(e); }
});

// Trending artists (Deezer chart) — best-effort, an outage must not break the page.
r.get('/music/trending', async (_req, res) => {
  try { res.json(await lidarr.trendingArtists()); } catch { res.json([]); }
});

// Music "My requests": this member's audit timestamps merged with live Lidarr status.
r.get('/music/mine', async (req: AuthedRequest, res, next) => {
  try {
    const rows = db.prepare(
      "SELECT ts, target, meta FROM audit WHERE user_id=? AND action='music_requested' ORDER BY ts DESC LIMIT 100",
    ).all(req.user!.id) as any[];
    const lib = await lidarr.artistStatuses();
    const seen = new Set<string>();
    const out: any[] = [];
    for (const row of rows) {
      const mbid = String(row.target || '');
      if (!mbid || seen.has(mbid)) continue;
      let name = '';
      try { name = JSON.parse(row.meta || '{}').name || ''; } catch { /* legacy rows have no meta */ }
      const live = lib.get(mbid);
      // Removed from Lidarr with nothing to display — leave it unseen so an older
      // row for the same artist that does carry a name can still render "Removed".
      if (!live && !name) continue;
      seen.add(mbid);
      out.push({
        foreignArtistId: mbid,
        name: live?.name || name,
        posterUrl: live?.posterUrl,
        status: musicRequestStatus(live, auditTime(row.ts)),
        percent: live?.percent ?? 0,
        ...(live?.partial ? { partial: true } : {}),
        // sqlite datetime('now') is UTC without a zone marker — make it ISO.
        createdAt: row.ts ? `${String(row.ts).replace(' ', 'T')}Z` : undefined,
      });
      if (out.length >= 40) break;
    }
    res.json(out);
  } catch (e) { next(e); }
});

r.post('/music', async (req: AuthedRequest, res, next) => {
  try {
    const { foreignArtistId, name } = req.body || {};
    if (!foreignArtistId && !name) return res.status(400).json({ error: 'missing_artist' });
    const result = foreignArtistId
      ? await lidarr.requestArtist(String(foreignArtistId))
      : await lidarr.requestArtistByName(String(name));
    // A redundant click on an already-added artist must not steal attribution
    // (my-requests dedupes by newest audit row per artist).
    if (!result.already) {
      audit(req.user!.id, req.user!.username, 'music_requested',
        result.foreignArtistId || String(foreignArtistId || name), undefined, { name: result.name });
    }
    res.json(result);
  } catch (e) { next(e); }
});

r.get('/search', async (req, res, next) => {
  try { res.json(await js.search(String(req.query.q || ''))); }
  catch (e) { if (!js.configured()) return res.json([]); next(e); }
});

r.get('/trending', async (_req, res, next) => {
  try { res.json(await js.trending()); } catch (e) { if (!js.configured()) return res.json([]); next(e); }
});

r.get('/', async (req: AuthedRequest, res, next) => {
  try {
    const requests = await js.listRequests();
    const targets = requestOwnershipAuditTargets(requests);
    if (!targets.length) return res.json([]);
    const placeholders = targets.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT id, ts, user_id, action, target, meta
      FROM audit
      WHERE user_id IS NOT NULL AND action IN ('media_requested','auto_requested')
        AND target IN (${placeholders})
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `).all(...targets, MAX_REQUEST_OWNERSHIP_AUDIT_ROWS + 1) as any[];
    // More than the fixed reconciliation budget is abnormal. Fail closed
    // instead of making an ownership decision from a truncated audit history.
    if (rows.length > MAX_REQUEST_OWNERSHIP_AUDIT_ROWS) return res.json([]);
    res.json(requestsOwnedByUser(requests, rows, req.user!.id));
  } catch (e) { if (!js.configured()) return res.json([]); next(e); }
});

r.post('/', async (req: AuthedRequest, res, next) => {
  try {
    const parsed = validateMediaRequestInput(req.body);
    if (parsed.ok === false) return res.status(400).json({ error: parsed.error });
    const { mediaType, mediaId, seasons } = parsed.value;
    const result = await js.requestMedia(mediaType, mediaId, seasons);
    // Nothing new was asked for: no audit row, so it stays with whoever asked first.
    if (result?.already) return res.json({ ok: true, already: true });
    const record = mediaRequestAuditRecord(parsed.value, result);
    audit(req.user!.id, req.user!.username, 'media_requested', record.target, req.ip, record.meta);
    res.json({ ok: true, request: result });
  } catch (e) { next(e); }
});

// Season picker for TV requests: per-season library/request state.
r.get('/tv/:tmdbId/seasons', async (req, res, next) => {
  try {
    const tmdbId = Number(req.params.tmdbId);
    if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return res.status(400).json({ error: 'invalid_media_id' });
    res.json(await js.tvSeasons(tmdbId));
  } catch (e) { if (!js.configured()) return res.json([]); next(e); }
});

r.get('/image', async (req, res, next) => {
  try {
    const p = String(req.query.p || '');
    if (!p) return res.status(400).end();
    const width = imageWidth(req.query.w, 480, 1280);
    const cached = await cachedWebp({
      namespace: 'requests', key: p, width, quality: 80, avif: acceptsAvif(req.headers?.accept),
      maxAgeMs: 30 * 86400_000,
      source: async () => {
        const img = await js.imageProxy(p, width);
        if (!img) throw Object.assign(new Error('image_not_found'), { status: 404 });
        return img.buf;
      },
    });
    res.setHeader('Content-Type', cached.type || 'image/webp'); res.setHeader('Vary', 'Accept');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('X-Aerie-Image-Cache', cached.hit ? 'HIT' : 'MISS');
    res.sendFile(cached.file);
  } catch (e) { next(e); }
});

export default r;
