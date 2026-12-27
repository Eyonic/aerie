import { Router } from 'express';
import { requireAiPolicy } from '../services/policy.js';
import { requireFeature, type AuthedRequest } from '../lib/auth.js';
import { retrySubtitleJob } from '../services/subtitles.js';
import { db } from '../lib/db.js';

const r = Router();

function parsed(value: string | null) {
  if (!value) return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}

r.get('/', (req: AuthedRequest, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 100));
  const rows = db.prepare(`SELECT id,type,status,prompt,progress,result_urls resultUrls,error,
    created_at createdAt,finished_at finishedAt,payload,acknowledged_at acknowledgedAt FROM jobs WHERE user_id=?
    ORDER BY CASE status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,created_at DESC LIMIT ?`)
    .all(req.user!.id, limit) as any[];
  const music = db.prepare(`SELECT m.id,'music' type,m.status,m.prompt,
    CASE WHEN m.status='done' THEN 1 ELSE 0 END progress,NULL resultUrls,m.error,
    m.created_at createdAt,NULL finishedAt,
    -- Tracks without a job row cannot be acknowledged or retried: history only.
    CASE WHEN m.status='error' THEN m.created_at END acknowledgedAt FROM generated_music m WHERE m.user_id=?
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id=m.id AND j.type='music')
    ORDER BY m.created_at DESC LIMIT 30`)
    .all(req.user!.id) as any[];
  const items = [...rows, ...music]
    .sort((a, b) => ((a.status === 'running' ? 0 : a.status === 'queued' ? 1 : 2) - (b.status === 'running' ? 0 : b.status === 'queued' ? 1 : 2)) || String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit)
    .map(j => {
      const payload = parsed(j.payload);
      const itemId = typeof payload?.itemId === 'string' ? payload.itemId : /^(?:generate|translate|sync):([^:]+)/.exec(String(j.prompt || ''))?.[1] || null;
      const link = itemId ? `/movies?item=${encodeURIComponent(itemId)}` : j.type === 'image' ? '/ai-images' : j.type === 'music' ? '/music-studio' : j.type === 'dedup' ? '/sync' : null;
      return { ...j, payload: undefined, link, retryable: j.type === 'subtitles' && !!payload?.itemId && ['generate','translate','sync'].includes(payload?.kind),
        progress: Number(j.progress || 0), result: parsed(j.resultUrls), resultUrls: undefined };
    });
  res.json({ items, active: items.filter(j => j.status === 'queued' || j.status === 'running').length });
});

r.post('/:id/retry', requireFeature('ai'), requireAiPolicy, async (req: AuthedRequest, res, next) => {
  try { await retrySubtitleJob(String(req.params.id), req.user!.id); res.json({ ok: true }); }
  catch (error) { next(error); }
});
r.post('/:id/acknowledge', (req: AuthedRequest, res) => {
  const result = db.prepare("UPDATE jobs SET acknowledged_at=datetime('now') WHERE id=? AND user_id=? AND status='error'")
    .run(String(req.params.id), req.user!.id);
  if (!result.changes) return res.status(404).json({ error: 'job_not_found' });
  res.json({ ok: true });
});
export default r;
