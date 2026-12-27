import { Router } from 'express';
import { db } from '../lib/db.js';

const r = Router();
const KINDS = new Set(['movie', 'episode', 'video', 'music', 'audiobook', 'podcast']);
const MAX_SECONDS = 10 * 365 * 24 * 60 * 60;

function cleanImageUrl(u?: string | null) {
  if (!u) return null;
  try {
    const url = new URL(u, 'http://aerie.local');
    // data:, blob:, javascript: … have no place in a stored artwork path.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.searchParams.delete('token');
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}

const rowFields = `
  kind, item_id itemId, day, title, subtitle, image_url imageUrl, seconds,
  position_sec positionSec, duration_sec durationSec, last_ts lastTs
`;

r.post('/beat', (req: any, res) => {
  const body = req.body || {};
  const { kind, positionSec, durationSec, playedSec } = body;
  if (!KINDS.has(kind)) return res.status(400).json({ error: 'invalid_kind' });
  // Everything below is stored verbatim per user, so bound it here.
  const itemId = typeof body.itemId === 'number' ? String(body.itemId) : body.itemId;
  if (typeof itemId !== 'string' || typeof body.title !== 'string' || !itemId || !body.title) {
    return res.status(400).json({ error: 'missing_fields' });
  }
  if (itemId.length > 128) return res.status(400).json({ error: 'invalid_item_id' });
  const title = body.title.slice(0, 300);
  const subtitle = typeof body.subtitle === 'string' && body.subtitle ? body.subtitle.slice(0, 300) : null;
  const imageUrl = typeof body.imageUrl === 'string' && body.imageUrl.length <= 2048 ? body.imageUrl : null;

  const now = new Date();
  const nowIso = now.toISOString();
  const day = nowIso.slice(0, 10);
  const userId = req.user!.id;
  const row = db.prepare('SELECT last_ts lastTs FROM play_history WHERE user_id=? AND kind=? AND item_id=? AND day=?')
    .get(userId, kind, String(itemId), day) as any;

  const seconds = (value: unknown) => {
    const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
    return Number.isFinite(n) ? Math.min(MAX_SECONDS, Math.max(0, n)) : 0;
  };
  const dur = seconds(durationSec);
  const pos = dur > 0 ? Math.min(seconds(positionSec), dur) : seconds(positionSec);
  const img = cleanImageUrl(imageUrl);
  if (row) {
    const last = Date.parse(String(row.lastTs));
    const gap = Number.isFinite(last) ? Math.max(0, (now.getTime() - last) / 1000) : 20;
    // Current clients report the seconds actually played since their last beat,
    // so a pause is never counted; wall-clock time still bounds the claim. Older
    // clients only imply it through the gap: a long gap is a resume (they beat
    // on `play`), which by itself proves no listening at all.
    const credit = playedSec != null && Number.isFinite(Number(playedSec))
      ? Math.min(Math.max(Number(playedSec), 0), 60, gap + 5)
      : gap > 120 ? 0 : Math.min(gap, 60);
    // Floored, never rounded up: over many short beats the half seconds added up to extra listening time.
    db.prepare(`UPDATE play_history
      SET seconds=seconds+?, position_sec=?, duration_sec=?, last_ts=?, title=?, subtitle=?, image_url=?
      WHERE user_id=? AND kind=? AND item_id=? AND day=?`)
      .run(Math.floor(credit), pos, dur, nowIso, String(title), subtitle ?? null, img, userId, kind, String(itemId), day);
  } else {
    db.prepare(`INSERT INTO play_history
      (user_id, kind, item_id, day, title, subtitle, image_url, seconds, position_sec, duration_sec, first_ts, last_ts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      // The first beat fires as playback starts: nothing has been heard yet.
      .run(userId, kind, String(itemId), day, String(title), subtitle ?? null, img, 0, pos, dur, nowIso, nowIso);
  }
  res.json({ ok: true });
});

r.get('/', (req: any, res) => {
  const kind = req.query.kind as string | undefined;
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit) || 300));
  let rows: any[];
  if (!kind) {
    rows = db.prepare(`SELECT ${rowFields} FROM play_history WHERE user_id=? ORDER BY last_ts DESC LIMIT ?`).all(req.user!.id, limit) as any[];
  } else if (kind === 'video') {
    rows = db.prepare(`SELECT ${rowFields} FROM play_history WHERE user_id=? AND kind IN ('movie','episode','video') ORDER BY last_ts DESC LIMIT ?`).all(req.user!.id, limit) as any[];
  } else if (KINDS.has(kind)) {
    rows = db.prepare(`SELECT ${rowFields} FROM play_history WHERE user_id=? AND kind=? ORDER BY last_ts DESC LIMIT ?`).all(req.user!.id, kind, limit) as any[];
  } else {
    return res.status(400).json({ error: 'invalid_kind' });
  }
  res.json({ entries: rows });
});

r.get('/stats', (req: any, res) => {
  const sums = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN kind IN ('movie','episode','video') THEN seconds ELSE 0 END), 0) watchSec,
      COALESCE(SUM(CASE WHEN kind='music' THEN seconds ELSE 0 END), 0) musicSec,
      COALESCE(SUM(CASE WHEN kind IN ('audiobook','podcast') THEN seconds ELSE 0 END), 0) bookSec,
      COALESCE(SUM(CASE WHEN day >= date('now','-6 days') THEN seconds ELSE 0 END), 0) weekSec
    FROM play_history WHERE user_id=?`).get(req.user!.id) as any;
  const topItems = db.prepare(`
    WITH totals AS (
      SELECT kind, item_id, SUM(seconds) totalSec, MAX(last_ts) lastTs
      FROM play_history
      WHERE user_id=?
      GROUP BY kind, item_id
    )
    SELECT t.kind, t.item_id itemId, p.title, p.subtitle, p.image_url imageUrl, t.totalSec, t.lastTs
    FROM totals t
    JOIN play_history p ON p.user_id=? AND p.kind=t.kind AND p.item_id=t.item_id AND p.last_ts=t.lastTs
    ORDER BY t.totalSec DESC
    LIMIT 10`).all(req.user!.id, req.user!.id) as any[];
  res.json({ watchSec: sums.watchSec, musicSec: sums.musicSec, bookSec: sums.bookSec, weekSec: sums.weekSec, topItems });
});

export default r;
