import { Router } from 'express';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { type AuthedRequest } from '../lib/auth.js';
import { audit, db } from '../lib/db.js';
import * as stereo from '../services/stereo.js';
import { authorizeSubtitleItem } from '../services/subtitles.js';

const r = Router();

function payload(row: any): stereo.StereoPayload | null {
  try {
    const parsed = JSON.parse(String(row.payload || ''));
    if (parsed?.itemId && ['preview', 'full'].includes(parsed.kind)) return parsed;
  } catch { /* invalid durable payload */ }
  return null;
}

function jobJson(row: any) {
  let renditionId: string | undefined;
  try { renditionId = JSON.parse(String(row.result_urls || '[]'))?.[0]; } catch { /* no result yet */ }
  const p = payload(row);
  return {
    id: row.id,
    kind: p?.kind || String(row.prompt || '').split(':', 1)[0],
    status: row.status,
    progress: Number(row.progress || 0),
    error: row.error || undefined,
    renditionId,
  };
}

r.get('/status', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ available: stereo.stereoAvailable(), profile: 'Dubois red/cyan · temporally stable AI depth' });
});

r.get('/item/:itemId', async (req: AuthedRequest, res, next) => {
  try {
    const itemId = String(req.params.itemId);
    await authorizeSubtitleItem(req.user!.id, itemId);
    res.json({ available: stereo.stereoAvailable(), renditions: stereo.list(itemId, req.user!.id) });
  } catch (error) { next(error); }
});

r.post('/generate', async (req: AuthedRequest, res, next) => {
  try {
    const itemId = String(req.body?.itemId || '');
    const kind = String(req.body?.kind || 'full') as stereo.StereoKind;
    if (!itemId) return res.status(400).json({ error: 'itemId_required' });
    if (!['preview', 'full'].includes(kind)) return res.status(400).json({ error: 'bad_stereo_kind' });
    await authorizeSubtitleItem(req.user!.id, itemId);
    const jobId = stereo.enqueue(itemId, req.user!.id, kind, Number(req.body?.startSec || 0));
    audit(req.user!.id, req.user!.username, 'stereo_conversion_queued', itemId, req.ip, { kind });
    res.status(202).json({ jobId, kind });
  } catch (error) { next(error); }
});

r.get('/active/:itemId', async (req: AuthedRequest, res, next) => {
  try {
    const itemId = String(req.params.itemId);
    await authorizeSubtitleItem(req.user!.id, itemId);
    const row = db.prepare(`SELECT * FROM jobs WHERE user_id=? AND type='stereo'
      AND status IN ('queued','running') AND prompt IN (?,?) ORDER BY created_at DESC LIMIT 1`)
      .get(req.user!.id, `full:${itemId}`, `preview:${itemId}`) as any;
    res.json({ job: row ? jobJson(row) : null });
  } catch (error) { next(error); }
});

r.get('/job/:id', async (req: AuthedRequest, res, next) => {
  try {
    const row = db.prepare("SELECT * FROM jobs WHERE id=? AND user_id=? AND type='stereo'")
      .get(req.params.id, req.user!.id) as any;
    if (!row) return res.status(404).json({ error: 'not_found' });
    const p = payload(row);
    if (!p) throw Object.assign(new Error('stereo_job_item_unknown'), { status: 409 });
    await authorizeSubtitleItem(req.user!.id, p.itemId);
    res.json(jobJson(row));
  } catch (error) { next(error); }
});

r.post('/job/:id/cancel', async (req: AuthedRequest, res, next) => {
  try {
    const row = db.prepare("SELECT * FROM jobs WHERE id=? AND user_id=? AND type='stereo'")
      .get(req.params.id, req.user!.id) as any;
    if (!row) return res.status(404).json({ error: 'not_found' });
    const p = payload(row);
    if (p) await authorizeSubtitleItem(req.user!.id, p.itemId);
    stereo.cancel(String(req.params.id), req.user!.id);
    audit(req.user!.id, req.user!.username, 'stereo_conversion_cancelled', p?.itemId || String(req.params.id), req.ip);
    res.json({ ok: true });
  } catch (error) { next(error); }
});

r.get('/file/:id', async (req: AuthedRequest, res, next) => {
  try {
    const row = stereo.ownedRendition(String(req.params.id), req.user!.id);
    if (!row) return res.status(404).end();
    await authorizeSubtitleItem(req.user!.id, String(row.item_id));
    const file = stereo.renditionPath(row);
    try { await fsp.access(file); } catch { return res.status(404).end(); }
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(row.filename)}"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    res.sendFile(file, error => { if (error && !res.headersSent) next(error); });
  } catch (error) { next(error); }
});

r.delete('/:id', async (req: AuthedRequest, res, next) => {
  try {
    const row = db.prepare('SELECT * FROM stereo_renditions WHERE id=?').get(req.params.id) as any;
    if (!row) return res.json({ ok: true });
    if (row.created_by !== req.user!.id && req.user!.role !== 'admin') return res.status(403).json({ error: 'forbidden' });
    await authorizeSubtitleItem(req.user!.id, String(row.item_id));
    await Promise.all([
      fsp.rm(stereo.renditionPath(row), { force: true }),
      fsp.rm(stereo.castRenditionPath(row), { force: true }),
    ]);
    db.prepare('DELETE FROM stereo_renditions WHERE id=?').run(req.params.id);
    audit(req.user!.id, req.user!.username, 'stereo_rendition_removed', String(row.item_id), req.ip, { kind: row.kind });
    res.json({ ok: true });
  } catch (error) { next(error); }
});

export default r;
