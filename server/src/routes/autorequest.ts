import { Router } from 'express';
import { rowToUser, type AuthedRequest } from '../lib/auth.js';
import { db } from '../lib/db.js';
import * as autorequest from '../services/autorequest.js';
import * as autoBooks from '../services/autorequest-books.js';

const r = Router();

function parseFeatures(raw: any) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

r.get('/suggestions', async (req: AuthedRequest, res, next) => {
  try { res.json(await autorequest.suggest(req.user!.id)); }
  catch (e) { next(e); }
});

// Audiobook picks for the Requests page (no request is made).
r.get('/books', async (req: AuthedRequest, res, next) => {
  try {
    if (req.user!.features?.audiobooks === false) return res.json({ picks: [], reason: 'feature disabled' });
    const { picks, reason } = await autoBooks.suggestBooks(req.user!.id);
    res.json({ picks: picks.slice(0, 12), reason });
  } catch (e) { next(e); }
});

r.post('/run', async (req: AuthedRequest, res, next) => {
  try {
    // "Surprise me" on a Requests tab asks for that tab's kinds only.
    const kinds = (Array.isArray(req.body?.kinds) ? req.body.kinds : [])
      .filter((k: unknown): k is autorequest.AutoKind => autorequest.AUTO_KINDS.includes(k as autorequest.AutoKind));
    res.json(await autorequest.runFor(req.user!.id, { manual: true, kinds: kinds.length ? kinds : ['movie', 'tv', 'artist'] }));
  }
  catch (e) { next(e); }
});

r.get('/status', (req: AuthedRequest, res) => {
  const recent = db.prepare(`
    SELECT target title, ts, meta
    FROM audit
    WHERE user_id=? AND action='auto_requested'
    ORDER BY ts DESC
    LIMIT 10
  `).all(req.user!.id) as any[];
  res.json({
    enabled: req.user!.features?.autoRequest !== false,
    thisWeek: autorequest.countThisWeek(req.user!.id),
    cap: Object.values(autorequest.WEEKLY_CAPS).reduce((a, b) => a + b, 0),
    kinds: autorequest.weekSummary(req.user!.id),
    recent: recent.map(row => {
      let meta: Record<string, unknown> = {};
      try { meta = JSON.parse(row.meta || '{}'); } catch { /* */ }
      const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title : row.title;
      return { title, ts: row.ts, meta };
    }),
  });
});

r.post('/enabled', (req: AuthedRequest, res) => {
  const enabled = !!req.body?.enabled;
  const row = db.prepare('SELECT features FROM users WHERE id=?').get(req.user!.id) as any;
  const features = { ...parseFeatures(row?.features), autoRequest: enabled };
  db.prepare('UPDATE users SET features=? WHERE id=?').run(JSON.stringify(features), req.user!.id);
  req.user = rowToUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.user!.id));
  res.json({ enabled });
});

export default r;
