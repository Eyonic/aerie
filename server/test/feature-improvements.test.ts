import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import http from 'node:http';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aerie-features-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.FILES_ROOT = path.join(root, 'files');
process.env.JWT_SECRET = 'isolated-improvements-test';
process.env.ADMIN_PASSWORD = 'isolated-improvements-password';
const { db } = await import('../src/lib/db.js');
const storage = await import('../src/services/storage.js');
const user = { id: 1, username: 'admin', role: 'admin', features: {}, storageQuotaBytes: null, aiMode: 'local_only' };
const app = express(); app.use(express.json());
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/search', (await import('../src/routes/search.js')).default);
app.use('/jobs', (await import('../src/routes/jobs.js')).default);
app.use('/photos', (await import('../src/routes/photos.js')).default);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ error: error.message }));
const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
test.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(root, { recursive: true, force: true }); });

test('folder pages cover all items with stable order and filter the whole directory', async () => {
  const dir = await storage.userRootAsync('admin');
  for (let index = 0; index < 245; index++) await fs.writeFile(path.join(dir, `file${index}.txt`), String(index));
  await fs.symlink('/tmp', path.join(dir, 'unsafe'));
  const pages = await Promise.all([0, 100, 200].map(offset => storage.listAsync('admin', 1, '/', { limit: 100, offset })));
  assert.equal(pages[0].total, 245);
  assert.deepEqual(pages.map(page => page.entries.length), [100, 100, 45]);
  assert.equal(new Set(pages.flatMap(page => page.entries.map(entry => entry.path))).size, 245);
  assert.equal(pages[1].entries[0].name, 'file100.txt');
  const filtered = await storage.listAsync('admin', 1, '/', { limit: 100, query: 'file244' });
  assert.deepEqual(filtered.entries.map(entry => entry.name), ['file244.txt']);
});

test('photo search reaches old entries beyond 2000 and links to exact account-scoped metadata', async () => {
  db.transaction(() => {
    const insert = db.prepare('INSERT INTO photo_index(user_id,rel_path,taken_at,size,mtime) VALUES (1,?,?,0,0)');
    for (let index = 0; index < 2400; index++) insert.run(`Photos/recent-${index}.jpg`, '2026-09-01');
    insert.run('Photos/very-old-holiday.jpg', '2001-01-01');
  })();
  const response = await fetch(base + '/search?kind=photo&q=very-old-holiday');
  const result = await response.json() as any;
  const match = result.groups[0].results.find((item: any) => item.id === 'Photos/very-old-holiday.jpg');
  assert.equal(match.link, '/photos?item=Photos%2Fvery-old-holiday.jpg');
  const item = await fetch(base + '/photos/native/item?path=Photos%2Fvery-old-holiday.jpg');
  assert.equal(item.status, 200);
  assert.equal((await item.json() as any).takenAt, '2001-01-01');
  assert.equal((await fetch(base + '/photos/native/item?path=Photos%2Fprivate.jpg')).status, 404);
});

test('failed jobs link to their media, acknowledgment preserves history, and ownership is enforced', async () => {
  db.prepare("INSERT INTO jobs(id,user_id,type,status,prompt,payload,error) VALUES ('failed-job',1,'subtitles','error','generate:movie-1',?, 'upstream failed')")
    .run(JSON.stringify({ kind: 'generate', itemId: 'movie-1' }));
  let items = (await (await fetch(base + '/jobs')).json() as any).items;
  assert.equal(items[0].link, '/movies?item=movie-1'); assert.equal(items[0].retryable, true);
  assert.equal((await fetch(base + '/jobs/unknown/acknowledge', { method: 'POST' })).status, 404);
  assert.equal((await fetch(base + '/jobs/failed-job/acknowledge', { method: 'POST' })).status, 200);
  items = (await (await fetch(base + '/jobs')).json() as any).items;
  assert.equal(items[0].status, 'error'); assert.ok(items[0].acknowledgedAt);
});

test('a failed track without a job row is history, not something that needs attention forever', async () => {
  db.prepare("INSERT INTO generated_music(id,user_id,prompt,status,error) VALUES ('old-track',1,'song','error','failed'),('old-good',1,'song','done',NULL)").run();
  const items = (await (await fetch(base + '/jobs')).json() as any).items;
  assert.ok(items.find((item: any) => item.id === 'old-track').acknowledgedAt);
  assert.equal(items.find((item: any) => item.id === 'old-good').acknowledgedAt, null);
});

test('subtitle checkpoints retain successful work, retry missing passages, and recheck authorization', async () => {
  const { transcribeSegment } = await import('../src/services/subtitle-segments.js');
  let calls = 0;
  const ok = async () => { calls++; return { text: 'A completed passage.', language: 'en' }; };
  const authorize = () => {};
  assert.equal((await transcribeSegment('failed-job', 'first', Buffer.alloc(1), authorize, ok))?.text, 'A completed passage.');
  assert.equal(await transcribeSegment('failed-job', 'second', Buffer.alloc(1), authorize, async () => { throw new Error('offline'); }), null);
  await transcribeSegment('failed-job', 'first', Buffer.alloc(1), authorize, ok);
  assert.equal(calls, 1, 'saved work must not be sent for transcription again');
  assert.ok(await transcribeSegment('failed-job', 'second', Buffer.alloc(1), authorize, ok));
  assert.equal(calls, 2, 'only the missing passage is retried');
  await assert.rejects(transcribeSegment('failed-job', 'first', Buffer.alloc(1), () => { throw new Error('revoked'); }, ok), /revoked/);
});

test('health checks distinguish ready, authentication failures, wrong paths, and upstream failures', async () => {
  const { httpServiceState } = await import('../src/services/monitoring.js');
  assert.equal(httpServiceState(200).online, true);
  for (const code of [301,401,403,404,500]) assert.equal(httpServiceState(code).online, false);
  assert.match(httpServiceState(401).detail, /Authentication/);
  assert.match(httpServiceState(404).detail, /not found/);
});
