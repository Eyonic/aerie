import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-copy-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.FILES_ROOT = path.join(root, 'files');
process.env.ADMIN_PASSWORD = 'download-copy-admin-password';
process.env.JWT_SECRET = 'download-copy-test-secret';

const { db } = await import('../src/lib/db.js');
const { default: express } = await import('express');
const { rowToUser } = await import('../src/lib/auth.js');
const { default: filesRouter } = await import('../src/routes/files.js');
const { default: downloadRouter } = await import('../src/routes/file-download.js');
const { storeDownloadCopy, dropExpiredFileDownloadTickets, FILE_DOWNLOAD_TTL_MS, revokeFileDownloadTicketsForUser } = await import('../src/services/file-download.js');

const row = db.prepare('SELECT * FROM users LIMIT 1').get() as any;
const app = express();
app.use('/api/files/dl', downloadRouter);
app.use('/api/files', (req: any, _res, next) => { req.user = rowToUser(row); next(); }, filesRouter);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error?.status || 500).json({ error: error?.message }));
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
test.after(() => { server.close(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
const copies = () => fs.readdirSync(path.join(root, 'data', 'download-copies')).length;

test('something the page made comes back as a download without a session', async () => {
  const made = await fetch(`${base}/api/files/download-copy?name=${encodeURIComponent('Begroting é.xlsx')}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'sheet-bytes',
  });
  const link = await made.json() as any;
  assert.equal(made.status, 200, JSON.stringify(link));
  assert.equal(link.sizeBytes, 11);
  const got = await fetch(base + link.url);
  assert.equal(got.status, 200);
  assert.match(got.headers.get('content-disposition') || '', /^attachment; .*Begroting%20%C3%A9\.xlsx/);
  assert.match(got.headers.get('content-type') || '', /spreadsheetml/);
  assert.equal(await got.text(), 'sheet-bytes');
  const page = await (await fetch(`${base}/api/files/download-copy?name=x.html`, { method: 'POST', body: Buffer.from('<script>1</script>') })).json() as any;
  assert.match((await fetch(base + page.url)).headers.get('content-type') || '', /^text\/plain/, 'a made page never runs on this site');
});

test('a bad name is refused, too large is refused, and nothing is left behind', async () => {
  const before = copies();
  assert.equal((await fetch(`${base}/api/files/download-copy?name=..%2Fx`, { method: 'POST', body: Buffer.from('x') })).status, 400);
  await assert.rejects(storeDownloadCopy(Readable.from([Buffer.alloc(20)]), 'big.bin', 900, 10), /file_too_large/);
  assert.equal(copies(), before);
});

test('only the latest copies are kept, and they go with the account', async () => {
  const before = copies();
  for (let i = 0; i < 13; i++) await storeDownloadCopy(Readable.from([Buffer.from('x')]), `${i}.txt`, 901);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(copies() - before, 10);
  assert.equal(revokeFileDownloadTicketsForUser(901), 10);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(copies(), before);
});

test('a copy leaves the disk when its link has ended', async () => {
  await storeDownloadCopy(Readable.from([Buffer.from('x')]), 'late.txt', 902);
  assert.ok(copies() > 0);
  dropExpiredFileDownloadTickets(Date.now() + FILE_DOWNLOAD_TTL_MS + 1000);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(copies(), 0);
});

test('a nearly full disk refuses a copy and keeps the room for the database', async t => {
  const before = copies();
  t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 10, bsize: 4096 }));
  await assert.rejects(storeDownloadCopy(Readable.from([Buffer.from('x')]), 'x.txt', 903), (error: any) => error.status === 507);
  assert.equal(copies(), before);
});
