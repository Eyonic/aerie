// Photos — native Aerie photo library.
import { Router } from 'express';
import multer from 'multer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import mime from 'mime-types';
import { type AuthedRequest } from '../lib/auth.js';
import { db, audit, notify } from '../lib/db.js';
import { config } from '../config.js';
import * as photolib from '../services/photolib.js';
import * as photoAi from '../services/photo-ai.js';
import { cachedWebp, imageWidth } from '../services/image-cache.js';
import { videoFrame } from '../services/video-thumbnail.js';
import * as storage from '../services/storage.js';
import { markFileCatalogStale } from '../services/file-catalog.js';
import * as writes from '../services/storage-write.js';
import * as albums from '../services/photo-albums.js';
import * as albumShares from '../services/photo-album-shares.js';
import { assertFileAllowed } from '../services/policy.js';
import { neutraliseUserContent } from '../lib/safe-send.js';
import {
  boundedDiskStorage, claimUploadIngress, releaseIngress, reserveUploadIngress, withUploadIngressCleanup,
} from '../services/upload-ingress.js';

const r = Router();
r.get('/native/item', (req: AuthedRequest, res) => {
  const rel = photolib.assertPhotoPath(String(req.query.path || ''));
  const row = db.prepare(`SELECT rel_path path,taken_at takenAt,width,height,size,camera,lat,lon,favorite,mtime
    FROM photo_index WHERE user_id=? AND rel_path=?`).get(req.user!.id, rel) as any;
  if (!row) return res.status(404).json({ error: 'photo_not_found' });
  res.json({ ...row, favorite: !!row.favorite });
});
const uploadTmp = path.join(config.filesRoot, '.photo-uploads-tmp');
fs.mkdirSync(uploadTmp, { recursive: true });
// busboy decodes multipart filenames as latin1 unless told otherwise.
const upload = multer({ storage: boundedDiskStorage(uploadTmp), defParamCharset: 'utf8', limits: {
  files: 50, fields: 60, parts: 111, fieldNameSize: 100, fieldSize: 1024,
} });

function u(req: AuthedRequest) { return req.user!; }

function photoDateDir(ms: number): string {
  const d = Number.isFinite(ms) ? new Date(ms) : new Date();
  const valid = Number.isNaN(d.getTime()) ? new Date() : d;
  return `Photos/${valid.getFullYear()}/${String(valid.getMonth() + 1).padStart(2, '0')}`;
}

async function uniquePhotoPath(username: string, dir: string, filename: string): Promise<string> {
  const parsed = path.parse(filename.replace(/[\\/]/g, '_'));
  const stem = parsed.name || 'photo';
  const ext = parsed.ext;
  let rel = path.posix.join(dir, stem + ext);
  let n = 2;
  while (true) {
    try { await fsp.access(await storage.resolveAsync(username, rel)); rel = path.posix.join(dir, `${stem} (${n++})${ext}`); }
    catch { return rel; }
  }
}

r.get('/status', (_req: AuthedRequest, res) => res.json({ configured: true, native: true }));

r.get('/native/status', (req: AuthedRequest, res) => {
  res.json(photolib.status(u(req).id));
});

r.post('/native/scan', async (req: AuthedRequest, res, next) => {
  try { res.json({ count: await photolib.scan(u(req)) }); } catch (e) { next(e); }
});

r.get('/native/timeline', (req: AuthedRequest, res, next) => {
  try {
    res.json(photolib.timeline(u(req), {
      cursor: req.query.cursor as string, limit: Number(req.query.limit) || undefined, videos: req.query.videos !== '0',
    }));
  }
  catch (e) { next(e); }
});

// ---- Content search + people (services/photo-ai.ts) -------------------------
// Everything below reads and writes only the calling account's rows.

r.get('/native/ai/status', (req: AuthedRequest, res, next) => {
  try {
    // Opening Photos also resumes a paused/idle indexer (debounced, no-op when idle).
    photoAi.tick();
    res.setHeader('Cache-Control', 'no-store');
    res.json(photoAi.progress(u(req).id));
  } catch (e) { next(e); }
});

r.put('/native/ai/settings', (req: AuthedRequest, res, next) => {
  try {
    const body = req.body || {};
    const patch: Record<string, boolean> = {};
    for (const key of ['search', 'faces', 'facesPromptDismissed'] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'boolean') return res.status(400).json({ error: `invalid_${key}` });
        patch[key] = body[key];
      }
    }
    const before = photoAi.prefs(u(req).id);
    const next = photoAi.setPrefs(u(req).id, patch);
    if (before.faces !== next.faces) audit(u(req).id, u(req).username, next.faces ? 'photo_faces_enabled' : 'photo_faces_disabled', undefined, req.ip);
    if (before.search !== next.search) audit(u(req).id, u(req).username, next.search ? 'photo_search_enabled' : 'photo_search_disabled', undefined, req.ip);
    res.json(photoAi.progress(u(req).id));
  } catch (e) { next(e); }
});

r.get('/native/search', async (req: AuthedRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(await photoAi.search(u(req), String(req.query.q || ''), {
      offset: Number(req.query.offset) || 0, limit: Number(req.query.limit) || undefined,
      language: String(req.query.lang || '').slice(0, 2),
    }));
  } catch (e) { next(e); }
});

function requireFaces(req: AuthedRequest) {
  if (!photoAi.prefs(u(req).id).faces) throw Object.assign(new Error('photo_faces_disabled'), { status: 409 });
}

r.get('/native/people', (req: AuthedRequest, res, next) => {
  try {
    requireFaces(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: photoAi.listPeople(u(req).id, { hidden: req.query.hidden === '1' }) });
  } catch (e) { next(e); }
});

r.get('/native/people/:id/photos', (req: AuthedRequest, res, next) => {
  try { requireFaces(req); res.json({ items: photoAi.personPhotos(u(req).id, String(req.params.id)) }); } catch (e) { next(e); }
});

r.patch('/native/people/:id', (req: AuthedRequest, res, next) => {
  try { requireFaces(req); res.json(photoAi.updatePerson(u(req).id, String(req.params.id), req.body || {})); } catch (e) { next(e); }
});

r.post('/native/people/:id/merge', (req: AuthedRequest, res, next) => {
  try { requireFaces(req); res.json(photoAi.mergePeople(u(req).id, String(req.params.id), req.body?.from)); } catch (e) { next(e); }
});

r.post('/native/people/:id/remove', (req: AuthedRequest, res, next) => {
  try { requireFaces(req); res.json(photoAi.removeFromPerson(u(req).id, String(req.params.id), req.body?.paths, req.body?.faceIds)); } catch (e) { next(e); }
});

r.get('/native/photo-faces', (req: AuthedRequest, res, next) => {
  try {
    const rel = photolib.assertPhotoPath(String(req.query.path || ''));
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: photoAi.prefs(u(req).id).faces ? photoAi.photoFaces(u(req).id, rel) : [] });
  } catch (e) { next(e); }
});

// Face crops: the face id is looked up WITH the caller's user id, so another
// account's face id is a 404 — crops are never served across accounts.
r.get('/native/faces/:id/crop', async (req: AuthedRequest, res, next) => {
  try {
    requireFaces(req);
    const file = await photoAi.faceCrop(u(req), Number(req.params.id));
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(file);
  } catch (e) { next(e); }
});

// ---- Phone videos in the timeline ------------------------------------------
r.get('/native/video-thumb', async (req: AuthedRequest, res, next) => {
  try {
    const rel = photolib.assertVideoPath(String(req.query.path || ''));
    const { real, stat } = await storage.statRealAsync(u(req).username, rel);
    if (!stat.isFile()) return res.status(404).json({ error: 'not_found' });
    const cached = await cachedWebp({
      namespace: 'photo-videos', key: `${u(req).id}:${rel}:${stat.size}:${Math.floor(stat.mtimeMs)}`, source: () => videoFrame(real),
      sourceMtimeMs: stat.mtimeMs, width: imageWidth(req.query.w, 480, 960), quality: 74,
    });
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(cached.file);
  } catch (e) { next(e); }
});

// Same delivery as Files' raw video: the original file, Range-capable.
r.get('/native/video', async (req: AuthedRequest, res, next) => {
  try {
    const rel = photolib.assertVideoPath(String(req.query.path || ''));
    const { real, stat } = await storage.statRealAsync(u(req).username, rel);
    if (!stat.isFile()) return res.status(404).json({ error: 'not_found' });
    res.setHeader('Content-Type', mime.lookup(rel) || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    neutraliseUserContent(res, rel);
    res.sendFile(real);
  } catch (e) { next(e); }
});

// "On this day": this user's photos from earlier years on today's date (the
// client sends its local date), ±3 days when the exact day has none.
r.get('/native/memories', (req: AuthedRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-cache');
    res.json(photolib.memories(u(req).id, { date: req.query.date, limit: req.query.limit }));
  } catch (e) { next(e); }
});

r.get('/native/months', (req: AuthedRequest, res, next) => {
  try { res.json(photolib.months(u(req).id)); } catch (e) { next(e); }
});

r.get('/native/geo', (req: AuthedRequest, res, next) => {
  try { res.json(photolib.geo(u(req).id)); } catch (e) { next(e); }
});

r.get('/native/favorites', (req: AuthedRequest, res, next) => {
  try { res.json({ items: albums.favorites(u(req).id, Number(req.query.limit) || undefined) }); }
  catch (e) { next(e); }
});

r.post('/native/favorite', (req: AuthedRequest, res, next) => {
  try {
    const result = albums.setFavorite(u(req).id, photolib.assertPhotoPath(req.body?.path), req.body?.favorite === true);
    audit(u(req).id, u(req).username, result.favorite ? 'photo_favorited' : 'photo_unfavorited', result.path, req.ip);
    res.json(result);
  } catch (e) { next(e); }
});

r.get('/native/albums', (req: AuthedRequest, res, next) => {
  try { res.json({ items: albums.listAlbums(u(req).id) }); } catch (e) { next(e); }
});

// Authenticated household album sharing is intentionally separate from public
// file links. Recipients can only read photos that remain in the granted album.
r.get('/native/albums/shared', (req: AuthedRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: albumShares.listSharedAlbums(u(req).id) });
  } catch (e) { next(e); }
});

r.get('/native/albums/shared/:shareId/items', (req: AuthedRequest, res, next) => {
  try {
    const access = albumShares.sharedAlbumAccess(u(req).id, req.params.shareId);
    const items = albumShares.sharedAlbumItems(access);
    audit(u(req).id, u(req).username, 'photo_album_share_viewed', access.album.id, req.ip, {
      shareId: access.share.id, ownerUserId: access.owner.id, itemCount: items.length,
    });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items });
  } catch (e) { next(e); }
});

r.get('/native/albums/shared/:shareId/thumb', async (req: AuthedRequest, res, next) => {
  try {
    const access = albumShares.sharedAlbumAccess(u(req).id, req.params.shareId);
    const relPath = albumShares.assertSharedAlbumPhoto(access, req.query.path);
    const file = await photolib.thumb(access.owner, relPath);
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(file);
  } catch (e) { next(e); }
});

r.get('/native/albums/shared/:shareId/file', async (req: AuthedRequest, res, next) => {
  try {
    const access = albumShares.sharedAlbumAccess(u(req).id, req.params.shareId);
    const relPath = albumShares.assertSharedAlbumPhoto(access, req.query.path);
    const { real, stat } = await storage.statRealAsync(access.owner.username, relPath);
    if (!stat.isFile()) return res.status(404).json({ error: 'not_found' });
    if (req.query.preview === '1' && photolib.needsPreview(relPath)) {
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'private, no-store');
      return res.sendFile(await photolib.preview(access.owner, relPath));
    }
    res.setHeader('Content-Type', mime.lookup(relPath) || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    neutraliseUserContent(res, relPath);
    res.sendFile(real);
  } catch (e) { next(e); }
});

r.post('/native/albums', (req: AuthedRequest, res, next) => {
  try {
    const album = albums.createAlbum(u(req).id, req.body || {});
    audit(u(req).id, u(req).username, 'photo_album_created', album.id, req.ip, { name: album.name });
    res.status(201).json(album);
  } catch (e) { next(e); }
});

r.patch('/native/albums/:id', (req: AuthedRequest, res, next) => {
  try {
    const album = albums.updateAlbum(u(req).id, String(req.params.id), req.body || {});
    audit(u(req).id, u(req).username, 'photo_album_updated', album.id, req.ip);
    res.json(album);
  } catch (e) { next(e); }
});

r.delete('/native/albums/:id', (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    if (!albums.deleteAlbum(u(req).id, id)) return res.status(404).json({ error: 'album_not_found' });
    audit(u(req).id, u(req).username, 'photo_album_deleted', id, req.ip);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.get('/native/albums/:id/shares', (req: AuthedRequest, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ items: albumShares.listOwnedAlbumShares(u(req).id, req.params.id) });
  } catch (e) { next(e); }
});

r.post('/native/albums/:id/shares', (req: AuthedRequest, res, next) => {
  try {
    if (req.body?.permission !== undefined && req.body.permission !== 'viewer') {
      return res.status(400).json({ error: 'photo_album_shares_are_view_only' });
    }
    const share = albumShares.createAlbumShare(u(req), req.params.id, req.body?.recipientId);
    const album = db.prepare('SELECT name FROM photo_albums WHERE id=? AND user_id=?')
      .get(share.albumId, u(req).id) as any;
    audit(u(req).id, u(req).username, 'photo_album_share_created', share.albumId, req.ip, {
      shareId: share.id, recipientUserId: share.recipient.id, permission: 'viewer',
    });
    notify(share.recipient.id, `${u(req).displayName} shared “${String(album?.name || 'Photo album')}”`,
      'You can privately view this album. Only the owner can change it.', 'info', `/photos?tab=albums&shared=${share.id}`, { category: 'shares', actorId: u(req).id });
    res.status(201).json(share);
  } catch (e) { next(e); }
});

r.delete('/native/albums/:id/shares/:shareId', (req: AuthedRequest, res, next) => {
  try {
    const revoked = albumShares.revokeAlbumShare(u(req).id, req.params.id, req.params.shareId);
    audit(u(req).id, u(req).username, 'photo_album_share_revoked', revoked.albumId, req.ip, {
      shareId: revoked.id, recipientUserId: revoked.recipientUserId,
    });
    notify(revoked.recipientUserId, `Access to “${revoked.albumName}” was removed`,
      'The album owner revoked this private photo share.', 'info', '/photos?tab=albums', { category: 'shares', push: false });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

r.get('/native/albums/:id/items', (req: AuthedRequest, res, next) => {
  try { res.json({ items: albums.albumItems(u(req).id, String(req.params.id)) }); }
  catch (e) { next(e); }
});

r.post('/native/albums/:id/items', (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const result = albums.addAlbumItems(u(req).id, id, req.body?.paths);
    audit(u(req).id, u(req).username, 'photo_album_items_added', id, req.ip, result);
    res.json(result);
  } catch (e) { next(e); }
});

r.delete('/native/albums/:id/items', (req: AuthedRequest, res, next) => {
  try {
    const id = String(req.params.id);
    const result = albums.removeAlbumItems(u(req).id, id, req.body?.paths);
    audit(u(req).id, u(req).username, 'photo_album_items_removed', id, req.ip, result);
    res.json(result);
  } catch (e) { next(e); }
});

r.post('/native/upload', reserveUploadIngress, withUploadIngressCleanup(upload.array('files', 50)), async (req: AuthedRequest, res, next) => {
  const files = ((req as any).files as any[]) || [];
  let failure: unknown;
  try {
    const reservation = claimUploadIngress(req);
    const lastModified: string[] = [].concat(req.body?.lastModified || []);
    if (!files.length) return res.status(400).json({ error: 'missing_file' });
    for (const f of files) {
      if (!photolib.IMAGE_EXT.has(path.extname(String(f.originalname)).toLowerCase())) throw Object.assign(new Error('not_a_photo'), { status: 415 });
      photolib.assertPhotoPath(`Photos/_/${f.originalname}`);
      assertFileAllowed(f.originalname, f.size);
      await photolib.assertDecodable(f.path, String(f.originalname));
    }
    const created = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const dir = photoDateDir(Number(lastModified[i]));
      const rel = await uniquePhotoPath(u(req).username, dir, f.originalname);
      const lm = Number(lastModified[i]);
      await writes.commitTempFile({ user: u(req), virtualPath: rel, tempPath: f.path,
        reservation, releaseReservation: false, createVersion: false,
        mtimeMs: Number.isFinite(lm) && lm > 0 ? lm : undefined });
      const item = await photolib.indexFile(u(req), rel);
      if (item) created.push(item);
    }
    res.json({ items: created });
  } catch (e) {
    failure = e;
  } finally {
    await Promise.all(files.map(f => fsp.rm(f.path, { force: true }).catch(() => {})));
    releaseIngress(req);
  }
  if (failure) next(failure);
});

r.get('/native/thumb', async (req: AuthedRequest, res, next) => {
  try {
    const file = await photolib.thumb(u(req), req.query.path as string);
    res.setHeader('Content-Type', 'image/webp');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(file);
  } catch (e) { next(e); }
});

r.get('/native/file', async (req: AuthedRequest, res, next) => {
  try {
    const rel = photolib.assertPhotoPath(req.query.path as string);
    const { real, stat } = await storage.statRealAsync(u(req).username, rel);
    if (stat.isDirectory()) return res.status(400).json({ error: 'is_folder' });
    // Formats a browser cannot draw (TIFF) are shown as a transcoded preview; downloads keep the original.
    if (req.query.preview === '1' && photolib.needsPreview(rel)) {
      res.setHeader('Content-Type', 'image/webp');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      return res.sendFile(await photolib.preview(u(req), rel));
    }
    res.setHeader('Content-Type', mime.lookup(rel) || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    neutraliseUserContent(res, rel);
    res.sendFile(real);
  } catch (e) { next(e); }
});

r.delete('/native', async (req: AuthedRequest, res, next) => {
  try {
    const raw: string[] = Array.isArray(req.body?.paths) ? req.body.paths.map(String) : [];
    const videos = raw.filter(p => photolib.isVideoName(p)).map(p => photolib.assertVideoPath(p));
    const paths = raw.filter(p => !photolib.isVideoName(p)).map(p => photolib.assertPhotoPath(p));
    for (const p of paths) {
      await photolib.dropCached(u(req), p);
      await storage.trash(u(req).username, u(req).id, p);
      // Cascades to the photo's search vector and faces.
      db.prepare('DELETE FROM photo_index WHERE user_id=? AND rel_path=?').run(u(req).id, p);
      photoAi.forget(u(req).id, p);
    }
    for (const p of videos) {
      await storage.trash(u(req).username, u(req).id, p);
      photolib.forgetVideo(u(req).id, p);
    }
    markFileCatalogStale(u(req).id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default r;
