import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

test('sync keeps deleted files, lost answers and conflict choices safe', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-sync-routes-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'sync-integration-password';
  process.env.JWT_SECRET = 'sync-integration-jwt-secret';
  process.env.PUBLIC_URL = '';
  const [{ db }, { rowToUser }, { default: syncRouter }, storage] = await Promise.all([
    import('../src/lib/db.js'), import('../src/lib/auth.js'), import('../src/routes/sync.js'), import('../src/services/storage.js'),
  ]);
  const user = rowToUser(db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get() as any);
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = user; next(); });
  app.use('/sync', syncRouter);
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error?.status || 500).json({ error: error?.message }));
  const server = http.createServer(app);
  t.after(async () => {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await fsp.rm(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = `http://127.0.0.1:${(server.address() as any).port}/sync`;
  const base = 'Sync/Laptop';
  const home = path.join(await storage.userRootAsync(user.username), base);
  const post = async (route: string, body: any) => {
    const response = await fetch(origin + route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const upload = async (rel: string, text: string, extra: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [key, value] of Object.entries({ base, rel, deviceId: 'laptop', ...extra })) form.append(key, value);
    form.append('file', new Blob([text]), path.basename(rel));
    const response = await fetch(`${origin}/upload`, { method: 'POST', headers: { 'X-Aerie-Upload-Length': String(text.length) }, body: form });
    return await response.json() as any;
  };

  // The answer to the first upload got lost; the device sends the same file again.
  const first = await upload('note.txt', 'same bytes', { expectedHash: 'missing' });
  const again = await upload('note.txt', 'same bytes', { expectedHash: 'missing' });
  assert.equal(again.conflict, undefined, JSON.stringify(again));
  assert.equal(again.entry.stableId, first.entry.stableId);
  assert.deepEqual(await fsp.readdir(home), ['note.txt']);
  const other = await upload('note.txt', 'other bytes', { expectedHash: 'missing' });
  assert.equal(other.conflict, true);

  // Renaming never replaces a file the journal does not know.
  await fsp.writeFile(path.join(home, '.hidden'), 'mine');
  assert.equal((await post('/rename', { base, from: 'note.txt', to: '.hidden' })).status, 409);
  assert.equal(await fsp.readFile(path.join(home, '.hidden'), 'utf8'), 'mine');

  // Deleting on a device leaves the last copy in the trash.
  assert.equal((await post('/delete', { base, rel: 'note.txt', expectedHash: first.entry.contentHash })).status, 200);
  const trashed = db.prepare('SELECT * FROM trash WHERE user_id=? AND original_path=?').get(user.id, `/${base}/note.txt`) as any;
  assert.equal(await fsp.readFile(trashed.trashed_path, 'utf8'), 'same bytes');

  // Conflict choices hold for exactly the versions the person saw.
  const file = path.join(home, 'plan.txt');
  const at = 1_700_000_000_000;
  const write = async (text: string, mtimeMs: number) => { await fsp.writeFile(file, text); await fsp.utimes(file, mtimeMs / 1000, mtimeMs / 1000); };
  const check = async (size = 3, mtimeMs = at) => (await post('/check', { base, files: [{ rel: 'plan.txt', size, mtimeMs }] })).body;
  const open = async () => (await (await fetch(`${origin}/conflicts`)).json() as any).items;
  await write('server version', at + 60_000);
  assert.deepEqual(await check(), { needed: [], conflicts: ['plan.txt'] });
  const id = (await open())[0].id;
  await post(`/conflicts/${id}/resolve`, { action: 'dismiss' });
  assert.deepEqual(await check(), { needed: [], conflicts: [] }, 'a dismissed conflict stays away');
  assert.equal((await open()).length, 0);
  assert.deepEqual((await check(5, at + 10_000)).conflicts, ['plan.txt'], 'a new edit on the device asks again');
  await post(`/conflicts/${id}/resolve`, { action: 'device' });
  assert.deepEqual((await check(5, at + 10_000)).needed, ['plan.txt']);
  await write('newer server version', at + 120_000);
  assert.deepEqual(await check(5, at + 10_000), { needed: [], conflicts: ['plan.txt'] }, 'an unseen server version is not replaced');
  await post(`/conflicts/${id}/resolve`, { action: 'server' });
  assert.deepEqual(await check(5, at + 10_000), { needed: [], conflicts: [] });
});
