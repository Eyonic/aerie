// Aerie Speakers — multi-room Raspberry Pi speakers (see services/speakers.ts).
// The home's speakers belong to exactly one account (SPEAKERS_OWNER): nobody
// else can see the rooms or send audio to them, whatever their role.
import { Router, type Response, type NextFunction } from 'express';
import type { AuthedRequest } from '../lib/auth.js';
import { audit } from '../lib/db.js';
import { assertContentFeature } from '../services/content-access.js';
import * as speakers from '../services/speakers.js';

const r = Router();

function isOwner(req: AuthedRequest) {
  const owner = speakers.speakersSettings.owner.trim().toLowerCase();
  return !!owner && String(req.user?.username || '').toLowerCase() === owner;
}

r.get('/access', (req: AuthedRequest, res) => {
  res.json({ allowed: isOwner(req) && speakers.isConfigured() });
});

r.use((req: AuthedRequest, res: Response, next: NextFunction) => {
  if (!isOwner(req)) {
    audit(req.user?.id ?? null, req.user?.username || '', 'speakers_denied', `${req.method} ${req.path}`, req.ip);
    return res.status(403).json({ error: 'speakers_owner_only' });
  }
  if (!speakers.isConfigured()) return res.status(503).json({ error: 'speakers_not_configured' });
  next();
});

const wrap = (fn: (req: AuthedRequest, res: Response) => Promise<any>) =>
  (req: AuthedRequest, res: Response, next: NextFunction) => { fn(req, res).catch(next); };

r.get('/state', wrap(async (_req, res) => { res.json(await speakers.state()); }));

r.post('/rooms', wrap(async (req, res) => {
  const room = speakers.createRoom(req.body?.name);
  audit(req.user!.id, req.user!.username, 'speakers_room_create', room.name, req.ip);
  res.json(room);
}));
r.patch('/rooms/:id', wrap(async (req, res) => {
  speakers.renameRoom(String(req.params.id), req.body?.name);
  res.json({ ok: true });
}));
r.delete('/rooms/:id', wrap(async (req, res) => {
  await speakers.deleteRoom(String(req.params.id));
  audit(req.user!.id, req.user!.username, 'speakers_room_delete', String(req.params.id), req.ip);
  res.json({ ok: true });
}));
r.post('/rooms/:id/volume', wrap(async (req, res) => {
  await speakers.setRoomVolume(String(req.params.id), req.body?.volume, req.body?.muted);
  res.json({ ok: true });
}));

r.patch('/speakers/:id', wrap(async (req, res) => {
  const { name, roomId, latency, volume, muted } = req.body || {};
  await speakers.updateSpeaker(String(req.params.id), { name, roomId, latency, volume, muted });
  res.json({ ok: true });
}));
r.delete('/speakers/:id', wrap(async (req, res) => {
  await speakers.forgetSpeaker(String(req.params.id));
  res.json({ ok: true });
}));

r.post('/play', wrap(async (req, res) => {
  assertContentFeature(req.user!, 'music');
  const session = await speakers.play(req.user!.id, req.body);
  audit(req.user!.id, req.user!.username, 'speakers_play', `${session.queue.length} tracks -> ${session.roomIds.join(',')}`, req.ip);
  res.json(session);
}));
r.post('/sessions/:id/control', wrap(async (req, res) => {
  res.json({ session: await speakers.control(String(req.params.id), String(req.body?.action || ''), req.body?.value) });
}));
r.post('/sessions/:id/rooms', wrap(async (req, res) => {
  res.json(await speakers.setSessionRooms(String(req.params.id), req.body?.roomIds));
}));
r.post('/sessions/:id/queue', wrap(async (req, res) => {
  assertContentFeature(req.user!, 'music');
  res.json(await speakers.appendTracks(String(req.params.id), req.body?.tracks, req.body?.playNext === true));
}));

export default r;
