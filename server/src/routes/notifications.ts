import { Router, type Response } from 'express';
import { type AuthedRequest } from '../lib/auth.js';
import { db } from '../lib/db.js';
import { streamCapReached, subscribe } from '../services/events.js';
import { attachDeviceStream } from './device-fabric.js';
import {
  PushError, fetchPush, getPushPrefs, installPushHook, listPushDevices, markActive, registerPushDevice,
  removePushDevice, savePushPrefs, sendTestPush, vapidKeys,
} from '../services/push.js';
import { PUSH_CATEGORIES, pushPrefsError } from '../services/push-policy.js';

// Every process that serves the API also feeds the push outbox.
installPushHook();

const r = Router();

// `combined` also carries the caller's device-fabric events on the same
// response (named SSE events), so a browser tab holds ONE connection instead of
// two — three visible tabs used to exhaust HTTP/1.1's six-per-origin limit.
function openStream(req: AuthedRequest, res: Response, combined: boolean) {
  // 204 tells EventSource to stop reconnecting; the client still polls the list.
  if (streamCapReached(req.user!.id)) return void res.status(204).end();
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write(`${combined ? 'event: notification\n' : ''}data: ${JSON.stringify({ type: 'hello' })}\n\n`);
  const unsub = subscribe(req.user!.id, res, req.sessionId, combined);
  let detach = () => {};
  // The fabric half is only a fast path (its inbox is polled too); never let it take notifications down.
  if (combined) { try { detach = attachDeviceStream(req, res, true); } catch { /* notifications still flow */ } }
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* */ } }, 25000);
  ping.unref?.();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearInterval(ping);
    unsub();
    detach();
  };
  req.once('close', cleanup);
  res.once('close', cleanup);
  res.once('finish', cleanup);
}

// Live notification stream. Same-origin EventSource requests carry the
// HttpOnly account cookie; account credentials never need to appear in URLs.
// Kept for older clients (native apps); the web app uses the combined stream.
r.get('/stream', (req: AuthedRequest, res) => openStream(req, res, false));

/** GET /api/events/stream — notifications + device-fabric events multiplexed on one SSE response. */
export const combinedStream = (req: AuthedRequest, res: Response) => openStream(req, res, true);

r.get('/', (req: AuthedRequest, res) => {
  const rows = db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY ts DESC,rowid DESC LIMIT 50').all(req.user!.id) as any[];
  res.json(rows.map(n => ({ id: n.id, ts: n.ts, title: n.title, body: n.body, level: n.level, read: !!n.read, link: n.link, category: n.category ?? null })));
});

r.post('/read', (req: AuthedRequest, res) => {
  const { id, ids } = req.body || {};
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(value => typeof value !== 'string')) return res.status(400).json({ error: 'invalid_id' });
    const mark = db.prepare('UPDATE notifications SET read=1 WHERE id=? AND user_id=?');
    db.transaction(() => { for (const value of ids) mark.run(value, req.user!.id); })();
    return res.json({ ok: true });
  }
  if (id != null && typeof id !== 'string' && typeof id !== 'number') return res.status(400).json({ error: 'invalid_id' });
  if (id) db.prepare('UPDATE notifications SET read=1 WHERE id=? AND user_id=?').run(id, req.user!.id);
  else db.prepare('UPDATE notifications SET read=1 WHERE user_id=?').run(req.user!.id);
  res.json({ ok: true });
});

// ---- off-app push (services/push.ts) ------------------------------------------
const pushFail = (res: Response, error: unknown) => {
  if (error instanceof PushError) return void res.status(error.status).json({ error: error.code });
  throw error;
};

r.get('/prefs', (req: AuthedRequest, res) => {
  res.json({ prefs: getPushPrefs(req.user!.id), categories: PUSH_CATEGORIES, isAdmin: req.user!.role === 'admin' });
});

r.put('/prefs', (req: AuthedRequest, res) => {
  const error = pushPrefsError(req.body);
  if (error) return res.status(400).json({ error });
  res.json({ prefs: savePushPrefs(req.user!.id, req.body) });
});

// The web UI calls this while a window is visible, focused and recently used:
// pushes are then held back because the user sees them in-app.
r.post('/active', (req: AuthedRequest, res) => {
  markActive(req.user!.id);
  res.json({ ok: true });
});

r.get('/devices', (req: AuthedRequest, res) => {
  res.json({ devices: listPushDevices(req.user!.id) });
});

r.post('/devices', (req: AuthedRequest, res) => {
  try { res.json(registerPushDevice(req.user!.id, req.body || {})); } catch (error) { pushFail(res, error); }
});

r.delete('/devices/:id', (req: AuthedRequest, res) => {
  res.json({ ok: removePushDevice(req.user!.id, String(req.params.id)) });
});

// Cheap cursor poll for the Android app and the desktop app.
r.get('/push', (req: AuthedRequest, res) => {
  const device = String(req.query.device || '');
  if (!/^pd_[A-Za-z0-9_-]{10,40}$/.test(device)) return res.status(400).json({ error: 'invalid_device' });
  res.setHeader('Cache-Control', 'no-store');
  try { res.json(fetchPush(req.user!.id, device, req.query.since)); } catch (error) { pushFail(res, error); }
});

r.post('/test', (req: AuthedRequest, res) => {
  try {
    const result = sendTestPush(req.user!.id);
    res.json({ ok: true, deliveredTo: result.devices, item: result.item });
  } catch (error) { pushFail(res, error); }
});

r.get('/webpush/key', (_req: AuthedRequest, res) => {
  res.json({ publicKey: vapidKeys().publicKey });
});

export default r;
