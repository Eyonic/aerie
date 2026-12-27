// StepRace API. Mounted BEFORE the global /api session guard because most of
// its endpoints also accept the narrow `Authorization: StepToken …` credential
// the Android app keeps instead of a password or session. Every route below
// therefore names its own guard; a StepToken is never consulted anywhere else.
import { Router, type NextFunction, type Response } from 'express';
import { authMiddleware, csrfProtection, rowToUser, type AuthedRequest } from '../lib/auth.js';
import { audit } from '../lib/db.js';
import multer from 'multer';
import { sendAvatar } from '../services/avatars.js';
import * as steps from '../services/steps.js';
import * as chat from '../services/steprace/chat.js';
import { MAX_IMAGE_BYTES, discardUpload, sendImage, uploadTmpDir } from '../services/steprace/images.js';
import * as player from '../services/steprace/me.js';
import * as moments from '../services/steprace/moments.js';
import { notify } from '../services/steprace/notify.js';
import * as quests from '../services/steprace/quests.js';
import * as rewards from '../services/steprace/rewards.js';

const r = Router();
const clientIp = (req: any): string => String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 100);

// Normal Aerie auth: session + the cookie CSRF origin check.
function sessionOnly(req: AuthedRequest, res: Response, next: NextFunction) {
  authMiddleware(req, res, (error?: any) => (error ? next(error) : csrfProtection(req, res, next)));
}

// Session OR StepToken. A presented StepToken decides the request on its own
// (no silent fallback to a cookie). It needs no Origin check: it only ever
// arrives in a custom Authorization scheme, which a cross-site page cannot send
// without a CORS preflight — and the native app sends no Origin at all. The
// query form exists solely for <img> avatars, which cannot carry headers.
function stepScope(allowQueryToken = false) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    const presented = header?.startsWith('StepToken ') ? header.slice(10).trim()
      : allowQueryToken && typeof req.query.st === 'string' ? req.query.st : null;
    if (presented === null) return sessionOnly(req, res, next);
    const ip = clientIp(req);
    const wait = steps.stepTokenBlockedMs(ip);
    if (wait > 0) {
      res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
      return res.status(429).json({ error: 'step_token_rate_limited', retryAfterSeconds: Math.ceil(wait / 1000) });
    }
    let match: ReturnType<typeof steps.authenticateStepToken>;
    try { match = steps.authenticateStepToken(presented); } catch (error) { return next(error); }
    if (!match) {
      steps.recordStepTokenFailure(ip);
      return res.status(401).json({ error: 'invalid_step_token' });
    }
    req.user = rowToUser(match.user);
    req.authMethod = 'steptoken';
    next();
  };
}

r.post('/device-tokens', sessionOnly, (req: AuthedRequest, res, next) => {
  try {
    const created = steps.createDeviceToken(req.user!.id, req.body?.deviceName);
    audit(req.user!.id, req.user!.username, 'step_token_created', created.id, clientIp(req), { deviceName: steps.cleanDeviceName(req.body?.deviceName) });
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json(created);
  } catch (error) { next(error); }
});

r.get('/device-tokens', sessionOnly, (req: AuthedRequest, res, next) => {
  try { res.json(steps.listDeviceTokens(req.user!.id)); } catch (error) { next(error); }
});

r.delete('/device-tokens/:id', sessionOnly, (req: AuthedRequest, res, next) => {
  try {
    const revoked = steps.revokeDeviceToken(req.user!.id, String(req.params.id));
    if (!revoked) return res.status(404).json({ error: 'not_found' });
    audit(req.user!.id, req.user!.username, 'step_token_revoked', String(req.params.id), clientIp(req), revoked);
    res.json({ ok: true });
  } catch (error) { next(error); }
});

r.put('/days', stepScope(), (req: AuthedRequest, res, next) => {
  try { res.json({ ok: true, accepted: player.uploadDays(req.user!.id, req.body) }); } catch (error) { next(error); }
});

// ---- v2 (same guard as v1: session OR the scoped device token) ----
type Handler = (req: AuthedRequest) => unknown | Promise<unknown>;
const uid = (req: AuthedRequest) => req.user!.id;
/** JSON endpoint: personal state, so never cached. */
function json(handler: Handler) {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try { res.setHeader('Cache-Control', 'no-store'); res.json(await handler(req)); } catch (error) { next(error); }
  };
}
const withMe = (req: AuthedRequest, extra: Record<string, unknown>) => ({ ...extra, me: player.me(uid(req)) });

// busboy decodes multipart text as latin1 unless told otherwise. Runs AFTER the guard.
const imageUpload = multer({ dest: uploadTmpDir(), defParamCharset: 'utf8', limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 6, fieldSize: 8 * 1024, parts: 8 } });
function singleImage(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.is('multipart/form-data')) return next();
  imageUpload.single('image')(req, res, (error: any) => {
    if (!error) return next();
    if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'image_too_large', maxBytes: MAX_IMAGE_BYTES });
    if (error instanceof multer.MulterError) return res.status(400).json({ error: 'invalid_upload' });
    next(error);
  });
}
const uploaded = (req: AuthedRequest) => (req as any).file as { path: string } | undefined;

r.get('/summary', stepScope(), json(req => player.summary(uid(req))));
r.get('/race', stepScope(), json(req => player.race(uid(req), req.query.month)));

r.get('/me', stepScope(), json(req => { player.warmAiQuests(); return player.me(uid(req)); }));
r.put('/me', stepScope(), json(req => player.putMe(uid(req), req.body)));
r.get('/history', stepScope(), json(req => player.history(uid(req), req.query)));

r.get('/quests', stepScope(), json(req => quests.quests(uid(req))));
r.post('/quests/:id/complete', stepScope(), json(req => quests.complete(uid(req), req.params.id, req.body)));
r.post('/quests/:id/claim', stepScope(), json(req => withMe(req, quests.claim(uid(req), req.params.id))));

r.get('/achievements', stepScope(), json(req => rewards.achievements(uid(req))));
r.post('/chest/open', stepScope(), json(req => withMe(req, { reward: rewards.openChest(uid(req)) })));
r.get('/shop', stepScope(), json(req => rewards.shop(uid(req))));
r.post('/shop/:code/buy', stepScope(), json(req => { const item = rewards.buy(uid(req), req.params.code); return { me: player.me(uid(req)), item }; }));
r.post('/equip', stepScope(), json(req => { rewards.equip(uid(req), req.body); return player.me(uid(req)); }));
r.get('/gifts', stepScope(), json(req => rewards.gifts(uid(req))));
r.post('/gifts', stepScope(), json(req => { const gift = rewards.sendGift(uid(req), req.body); quests.refresh(uid(req)); return withMe(req, { gift }); }));
r.post('/gifts/:id/open', stepScope(), json(req => withMe(req, { gift: rewards.openGift(uid(req), req.params.id) })));

r.get('/moments', stepScope(), json(req => moments.list(uid(req))));
r.post('/moments', stepScope(), singleImage, json(async req => {
  try { const moment = await moments.create(uid(req), req.body, uploaded(req)); quests.refresh(uid(req)); return moment; }
  finally { discardUpload(uploaded(req)); }
}));
// <img> cannot send headers, hence the query form on the two image GETs only.
r.get('/moments/:id/image', stepScope(true), (req: AuthedRequest, res, next) => {
  try { sendImage('moments', moments.liveImageId(req.params.id), res, 3600).catch(next); } catch (error) { next(error); }
});
r.post('/moments/:id/view', stepScope(), json(req => moments.view(uid(req), req.params.id)));
r.post('/moments/:id/react', stepScope(), json(req => moments.react(uid(req), req.params.id, req.body?.emoji)));
r.delete('/moments/:id', stepScope(), json(req => moments.remove(uid(req), req.params.id)));

r.get('/chat', stepScope(), json(req => chat.list(uid(req), req.query)));
r.post('/chat', stepScope(), singleImage, json(async req => {
  try { const message = await chat.post(uid(req), req.body, uploaded(req)); quests.refresh(uid(req)); return message; }
  finally { discardUpload(uploaded(req)); }
}));
r.post('/chat/read', stepScope(), json(req => chat.markRead(uid(req), req.body?.lastReadId)));
r.post('/chat/:id/react', stepScope(), json(req => chat.react(uid(req), req.params.id, req.body?.emoji)));
r.delete('/chat/:id', stepScope(), json(req => chat.remove(req.user!, req.params.id)));
r.get('/chat/:id/image', stepScope(true), (req: AuthedRequest, res, next) => {
  const id = chat.hasImage(req.params.id);
  if (id === null) return res.status(404).json({ error: 'not_found' });
  sendImage('chat', id, res, 31_536_000).catch(next);
});

r.get('/notify', stepScope(), json(req => { player.warmAiQuests(); return notify(uid(req), req.query.since); }));

r.get('/avatar/:userId', stepScope(true), (req, res, next) => { sendAvatar(req.params.userId, res).catch(next); });

// Anything else under /api/steps is unknown; never let it fall through to the
// session-guarded routers below with a half-authenticated request.
r.use((_req, res) => { res.status(404).json({ error: 'not_found' }); });

export default r;
