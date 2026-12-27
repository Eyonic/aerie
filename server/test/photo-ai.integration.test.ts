import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';

// A stand-in for the Immich ML server: an image's CLIP vector is its mean
// colour, text "red/rood" or "blue/blauw" maps to that colour, and red photos
// carry one face whose embedding is shared (so three red photos = one person).
function fakeMl() {
  const calls: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/ping') { res.end('pong'); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const boundary = /boundary=(.+)$/.exec(String(req.headers['content-type']))![1];
    const parts = body.toString('latin1').split(`--${boundary}`);
    const field = (name: string) => {
      const part = parts.find(p => p.includes(`name="${name}"`));
      if (!part) return null;
      const start = part.indexOf('\r\n\r\n') + 4;
      return Buffer.from(part.slice(start, part.lastIndexOf('\r\n')), 'latin1');
    };
    const entries = JSON.parse(field('entries')!.toString('utf8'));
    const out: any = {};
    const image = field('image');
    if (image) {
      calls.push(Object.keys(entries).sort().join('+'));
      const stats = await sharp(image).stats();
      const [r, g, b] = stats.channels.map(c => c.mean);
      out.imageWidth = 100; out.imageHeight = 100;
      if (entries.clip) out.clip = JSON.stringify([r, g, b, 1]);
      if (entries['facial-recognition']) {
        out['facial-recognition'] = r > b ? [{ boundingBox: { x1: 10, y1: 10, x2: 60, y2: 70 }, score: 0.9, embedding: JSON.stringify([1, 0.01, 0, 0]) }] : [];
      }
    } else {
      const text = field('text')!.toString('utf8');
      calls.push(`text:${text}`);
      out.clip = JSON.stringify(/red|rood/.test(text) ? [255, 0, 0, 1] : /blue|blauw/.test(text) ? [0, 0, 255, 1] : [0, 255, 0, 1]);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out));
  });
  return { server, calls };
}

test('photo content search, people and videos are per account and follow their photos', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-photo-ai-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'photo-ai-admin-password';
  process.env.JWT_SECRET = 'photo-ai-test-secret';
  process.env.ML_CLIP_MODEL = 'test-clip';

  const ml = fakeMl();
  try { await new Promise<void>((resolve, reject) => { ml.server.once('error', reject); ml.server.listen(0, '127.0.0.1', resolve); }); }
  catch (error: any) { if (error?.code === 'EPERM') { t.skip('environment blocks loopback listeners'); return; } throw error; }
  process.env.ML_URL = `http://127.0.0.1:${(ml.server.address() as any).port}`;

  const [{ db }, { authMiddleware }, { default: photosRouter }, storage, photoAi] = await Promise.all([
    import('../src/lib/db.js'),
    import('../src/lib/auth.js'),
    import('../src/routes/photos.js'),
    import('../src/services/storage.js'),
    import('../src/services/photo-ai.js'),
  ]);

  const addUser = (username: string) => Number(db.prepare(`INSERT INTO users
      (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode,features)
      VALUES (?,?,?,?,?,?,?,?)`).run(username, crypto.randomUUID(), username, 'unused', 'user', '#445566', 'local_only', '{}').lastInsertRowid);
  const ownerId = addUser('ai-owner');
  const strangerId = addUser('ai-stranger');
  const token = (id: number) => {
    const row = db.prepare('SELECT * FROM users WHERE id=?').get(id) as any;
    const sid = `photo-ai-session-${id}`;
    db.prepare('INSERT INTO auth_sessions (id,user_id,device_name,device_type,expires_at) VALUES (?,?,?,?,?)')
      .run(sid, id, 'Test', 'web', new Date(Date.now() + 3600_000).toISOString());
    return jwt.sign({ id, username: row.username, role: row.role, sid }, process.env.JWT_SECRET!, { audience: 'aerie-account', expiresIn: '1h' });
  };
  const tokens = new Map([[ownerId, token(ownerId)], [strangerId, token(strangerId)]]);

  const ownerRoot = await storage.userRootAsync('ai-owner');
  await fsp.mkdir(path.join(ownerRoot, 'Photos'), { recursive: true });
  const solid = (r: number, g: number, b: number) => sharp({ create: { width: 64, height: 64, channels: 3, background: { r, g, b } } }).png().toBuffer();
  for (const [name, color] of [['red1.png', [250, 10, 10]], ['red2.png', [240, 20, 5]], ['red3.png', [230, 0, 20]], ['blue.png', [5, 10, 250]]] as const) {
    await fsp.writeFile(path.join(ownerRoot, 'Photos', name), await solid(...color));
  }
  // A phone video joins the timeline but not the photo count.
  await fsp.writeFile(path.join(ownerRoot, 'Photos', 'clip.mp4'), Buffer.from('not really a video'));

  const app = express();
  app.use(express.json());
  app.use('/photos', authMiddleware, photosRouter);
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error?.status || 500).json({ error: error?.message || 'server_error' }));
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    photoAi.stop();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await new Promise<void>(resolve => ml.server.close(() => resolve()));
    db.close();
    await fsp.rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}/photos`;
  const call = async (id: number, method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { Authorization: `Bearer ${tokens.get(id)}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.arrayBuffer() } as { status: number; body: any };
  };

  // Scan: 4 photos + 1 video; the timeline interleaves them, counts stay photo-only.
  assert.equal((await call(ownerId, 'POST', '/native/scan')).body.count, 4);
  const status = (await call(ownerId, 'GET', '/native/status')).body;
  assert.equal(status.count, 4);
  assert.equal(status.videos, 1);
  const timeline = (await call(ownerId, 'GET', '/native/timeline')).body.items;
  assert.equal(timeline.length, 5);
  assert.equal(timeline.filter((i: any) => i.kind === 'video').map((i: any) => i.path).join(), 'Photos/clip.mp4');
  assert.equal((await call(ownerId, 'GET', '/native/timeline?videos=0')).body.items.length, 4);
  assert.equal((await call(strangerId, 'GET', '/native/timeline')).body.items.length, 0);

  // Defaults: content search on, faces off (one-time offer pending).
  let ai = (await call(ownerId, 'GET', '/native/ai/status')).body;
  assert.equal(ai.search, true);
  assert.equal(ai.faces, false);
  assert.equal(ai.facesPromptDismissed, false);
  assert.equal((await call(ownerId, 'GET', '/native/people')).status, 409);

  // Turning faces on dismisses the offer; one background pass indexes both.
  ai = (await call(ownerId, 'PUT', '/native/ai/settings', { faces: true })).body;
  assert.equal(ai.faces, true);
  assert.equal(ai.facesPromptDismissed, true);
  assert.equal((await call(ownerId, 'PUT', '/native/ai/settings', { faces: 'yes' })).status, 400);
  await photoAi.photoAiTestApi.runLoop();
  ai = (await call(ownerId, 'GET', '/native/ai/status')).body;
  assert.equal(ai.searchable, 4);
  assert.equal(ai.facesDone, 4);
  assert.equal(ai.indexing, false);
  assert.ok(ml.calls.includes('clip+facial-recognition'), 'faces on: one request carries both models');
  assert.ok(photoAi.initialIndexComplete(), 'the drained queue reports the initial index complete');

  // Dutch and English find the same photos; the blue one is cut by the threshold.
  const rood = (await call(ownerId, 'GET', '/native/search?q=rood')).body;
  assert.deepEqual(rood.items.map((i: any) => i.path).sort(), ['Photos/red1.png', 'Photos/red2.png', 'Photos/red3.png']);
  const blue = (await call(ownerId, 'GET', '/native/search?q=blue')).body;
  assert.deepEqual(blue.items.map((i: any) => i.path), ['Photos/blue.png']);
  // Another account has no vectors of its own and never sees these.
  assert.equal((await call(strangerId, 'GET', '/native/search?q=rood')).body.total, 0);

  // People: three red faces form one person.
  const people = (await call(ownerId, 'GET', '/native/people')).body.items;
  assert.equal(people.length, 1);
  assert.equal(people[0].photos, 3);
  const person = people[0];
  const crop = await call(ownerId, 'GET', `/native/faces/${person.faceId}/crop`);
  assert.equal(crop.status, 200);
  // Face crops are never served across accounts (even with faces enabled there).
  await call(strangerId, 'PUT', '/native/ai/settings', { faces: true });
  assert.equal((await call(strangerId, 'GET', `/native/faces/${person.faceId}/crop`)).status, 404);
  assert.equal((await call(strangerId, 'GET', '/native/people')).body.items.length, 0);
  assert.equal((await call(strangerId, 'PATCH', `/native/people/${person.id}`, { name: 'x' })).status, 404);
  assert.equal((await call(strangerId, 'GET', `/native/people/${person.id}/photos`)).status, 404);

  // Name → person-name search (with and without CLIP text).
  assert.equal((await call(ownerId, 'PATCH', `/native/people/${person.id}`, { name: 'Anna' })).body.name, 'Anna');
  const anna = (await call(ownerId, 'GET', '/native/search?q=anna')).body;
  assert.equal(anna.total, 3);
  assert.deepEqual(anna.parsed.personNames, ['Anna']);
  assert.equal((await call(ownerId, 'GET', '/native/search?q=Anna%20blue')).body.total, 3, 'person filter ranks, never cuts');
  assert.equal((await call(ownerId, 'GET', '/native/search?q=Anna%201999')).body.total, 0, 'year filter applies');

  // Without words to rank on, pages run newest first from one page to the next.
  db.prepare("UPDATE photo_index SET taken_at='2020-01-01T00:00:00.000Z' WHERE user_id=? AND rel_path='Photos/red1.png'").run(ownerId);
  db.prepare("UPDATE photo_index SET taken_at='2022-01-01T00:00:00.000Z' WHERE user_id=? AND rel_path='Photos/red2.png'").run(ownerId);
  db.prepare("UPDATE photo_index SET taken_at='2024-01-01T00:00:00.000Z' WHERE user_id=? AND rel_path='Photos/red3.png'").run(ownerId);
  const paged: string[] = [];
  for (const offset of [0, 1, 2]) paged.push((await call(ownerId, 'GET', `/native/search?q=photos%20of%20Anna&limit=1&offset=${offset}`)).body.items[0].path);
  assert.deepEqual(paged, ['Photos/red3.png', 'Photos/red2.png', 'Photos/red1.png']);

  // Two face groups with the same name answer as one person; a hidden one stays out.
  db.prepare("INSERT INTO photo_people (id,user_id,name) VALUES ('second-anna',?,'anna')").run(ownerId);
  db.prepare("UPDATE photo_faces SET person_id='second-anna' WHERE user_id=? AND rel_path='Photos/red3.png'").run(ownerId);
  assert.equal((await call(ownerId, 'GET', '/native/search?q=Anna')).body.total, 3);
  await call(ownerId, 'PATCH', '/native/people/second-anna', { hidden: true });
  assert.equal((await call(ownerId, 'GET', '/native/search?q=Anna')).body.total, 2);
  assert.equal((await call(ownerId, 'POST', `/native/people/${person.id}/merge`, { from: ['second-anna'] })).body.moved, 1);

  // "Not this person": that face leaves Anna and is not re-attached by reclustering.
  assert.equal((await call(ownerId, 'POST', `/native/people/${person.id}/remove`, { paths: ['Photos/red3.png'] })).body.removed, 1);
  await photoAi.reclusterUser(ownerId);
  assert.equal((await call(ownerId, 'GET', `/native/people/${person.id}/photos`)).body.items.length, 2);

  // Deleting a photo drops its vector and faces (cascade) and its search hit.
  assert.equal((await call(ownerId, 'DELETE', '/native', { paths: ['Photos/red1.png'] })).status, 200);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM photo_ai WHERE user_id=? AND rel_path=?').get(ownerId, 'Photos/red1.png') as any).c, 0);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM photo_faces WHERE user_id=? AND rel_path=?').get(ownerId, 'Photos/red1.png') as any).c, 0);
  assert.equal((await call(ownerId, 'GET', '/native/search?q=red')).body.items.some((i: any) => i.path === 'Photos/red1.png'), false);

  // Turning faces off deletes every face and person of that account.
  await call(ownerId, 'PUT', '/native/ai/settings', { faces: false });
  assert.equal((db.prepare('SELECT COUNT(*) c FROM photo_faces WHERE user_id=?').get(ownerId) as any).c, 0);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM photo_people WHERE user_id=?').get(ownerId) as any).c, 0);
  assert.equal((await call(ownerId, 'GET', '/native/search?q=red')).body.total, 2, 'search vectors survive');

  // An unreachable ML server pauses indexing instead of burning retries.
  process.env.ML_URL = 'http://127.0.0.1:9';
  await fsp.writeFile(path.join(ownerRoot, 'Photos', 'new.png'), await solid(10, 200, 10));
  await call(ownerId, 'POST', '/native/scan');
  await photoAi.photoAiTestApi.runLoop();
  ai = (await call(ownerId, 'GET', '/native/ai/status')).body;
  assert.equal(ai.paused, true);
  assert.equal((db.prepare('SELECT COUNT(*) c FROM photo_ai WHERE user_id=? AND rel_path=?').get(ownerId, 'Photos/new.png') as any).c, 0, 'no failure recorded');

  // Without ML configured, text search answers 503 and nothing else changes.
  process.env.ML_URL = '';
  assert.equal((await call(ownerId, 'GET', '/native/search?q=red')).status, 503);
  assert.equal((await call(ownerId, 'GET', '/native/ai/status')).body.configured, false);
});

test('search query parsing pulls out person names and years', async () => {
  const { parseQuery } = await import('../src/services/photo-ai.js');
  const people = [{ id: 'a', name: 'Emma' }, { id: 'b', name: 'Anna Maria' }, { id: 'c', name: 'Anna' }];
  assert.deepEqual(parseQuery('Emma strand 2023', people), { text: 'strand', years: [2023], personIds: ['a'], personNames: ['Emma'] });
  assert.deepEqual(parseQuery('anna maria op het strand', people).personIds, ['b']);
  assert.deepEqual(parseQuery('verjaardagstaart', people), { text: 'verjaardagstaart', years: [], personIds: [], personNames: [] });
  assert.deepEqual(parseQuery('Emmas hond', people).personIds, [], 'whole names only');
  assert.deepEqual(parseQuery('Emma, Anna & 2023', people), { text: '', years: [2023], personIds: ['a', 'c'], personNames: ['Emma', 'Anna'] });
  assert.equal(parseQuery("foto's van Emma in 2023", people).text, '');
  assert.equal(parseQuery("Emma's hond", people).text, 'hond');
  assert.deepEqual(parseQuery('zoe strand', [{ id: 'z', name: 'Zoë' }]).personIds, ['z']);
  assert.equal(parseQuery('foto van', people).text, 'foto van', 'without a name or year the words are kept');
});
