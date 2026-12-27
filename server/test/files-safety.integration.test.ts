import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-files-safety-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.FILES_ROOT = path.join(root, 'files');
process.env.ADMIN_PASSWORD = 'files-safety-password';
process.env.JWT_SECRET = 'files-safety-jwt-secret';
process.env.PUBLIC_URL = '';

const [{ db }, { rowToUser }, { default: filesRouter }, storage, writes, catalog] = await Promise.all([
  import('../src/lib/db.js'), import('../src/lib/auth.js'), import('../src/routes/files.js'),
  import('../src/services/storage.js'), import('../src/services/storage-write.js'), import('../src/services/file-catalog.js'),
]);
const user = rowToUser(db.prepare("SELECT * FROM users WHERE role='admin' ORDER BY id LIMIT 1").get() as any);
const home = await storage.userRootAsync(user.username);
const app = express();
app.use(express.json());
app.use((req: any, _res, next) => { req.user = user; next(); });
app.use('/files', filesRouter);
app.use((error: any, _req: any, res: any, _next: any) =>
  res.status(error?.status || 500).json({ error: error?.message || 'server_error' }));
const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(server.address() as any).port}/files`;
const get = async (url: string) => (await fetch(origin + url)).json() as Promise<any>;
const post = async (url: string, body: unknown) => {
  const response = await fetch(origin + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const put = async (name: string, data: string | Buffer = name) => {
  await fsp.mkdir(path.dirname(path.join(home, name)), { recursive: true });
  await fsp.writeFile(path.join(home, name), data);
};
const has = (name: string) => fsp.access(path.join(home, name)).then(() => true, () => false);

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
  await fsp.rm(root, { recursive: true, force: true });
});

test('renaming a folder leaves the stars and shares of look-alike folders alone', async () => {
  for (const name of ['my_docs/a.txt', 'myXdocs/a.txt', 'MY_DOCS/a.txt']) await put(name);
  const star = db.prepare('INSERT INTO stars (user_id,path) VALUES (?,?)');
  const share = db.prepare('INSERT INTO shares (id,user_id,path,name) VALUES (?,?,?,?)');
  for (const folder of ['my_docs', 'myXdocs', 'MY_DOCS']) {
    star.run(user.id, `/${folder}/a.txt`);
    share.run(`s_${folder}`, user.id, `/${folder}/a.txt`, 'a.txt');
  }
  assert.equal((await post('/rename', { path: '/my_docs', newName: 'papers' })).status, 200);
  for (const table of ['stars', 'shares']) {
    const paths = (db.prepare(`SELECT path FROM ${table} WHERE user_id=? ORDER BY path`).all(user.id) as any[]).map(row => row.path);
    assert.deepEqual(paths, ['/MY_DOCS/a.txt', '/myXdocs/a.txt', '/papers/a.txt'], table);
  }
});

test('a name clash moves or copies nothing instead of half of the selection', async () => {
  for (const name of ['one.txt', 'two.txt', 'target/two.txt']) await put(name);
  for (const action of ['/move', '/copy']) {
    const result = await post(action, { paths: ['/one.txt', '/two.txt'], toDir: '/target' });
    assert.equal(result.status, 409);
    assert.equal(await has('one.txt'), true);
    assert.equal(await has('target/one.txt'), false);
  }
  // A folder that cannot go into itself, or a file that is already there, stops it all too.
  for (const other of ['/target', '/target/two.txt']) {
    assert.equal((await post('/move', { paths: ['/one.txt', other], toDir: '/target' })).status, 400);
    assert.equal(await has('one.txt'), true);
  }
  assert.equal((await post('/move', { paths: ['/one.txt'], toDir: '/target' })).status, 200);
  assert.equal(await has('target/one.txt'), true);
});

test('restore keeps both files when the old place is taken', async () => {
  await put('note.txt', 'old');
  await post('/delete', { paths: ['/note.txt'] });
  await put('note.txt', 'new');
  const [item] = await get('/trash');
  const restored = await post('/trash/restore', { id: item.id });
  assert.deepEqual([restored.status, restored.body.path], [200, '/note (restored).txt']);
  assert.equal(await fsp.readFile(path.join(home, 'note.txt'), 'utf8'), 'new');
  assert.equal(await fsp.readFile(path.join(home, 'note (restored).txt'), 'utf8'), 'old');
  assert.deepEqual(await get('/trash'), []);
});

test('an empty id never empties the whole trash', async () => {
  await put('keep.txt');
  await post('/delete', { paths: ['/keep.txt'] });
  assert.equal((await post('/trash/purge', { id: '' })).status, 400);
  assert.equal((await get('/trash')).length, 1);
  assert.equal((await post('/trash/purge', {})).status, 200);
  assert.deepEqual(await get('/trash'), []);
});

test('two uploads to the same name at the same moment keep the first as a version', async () => {
  const temps = await Promise.all(['first', 'second'].map(async text => {
    const temp = path.join(process.env.FILES_ROOT!, '.uploads-tmp', text);
    await fsp.writeFile(temp, text);
    return temp;
  }));
  await Promise.all(temps.map(tempPath => writes.commitTempFile({ user, virtualPath: '/image.jpg', tempPath })));
  const versions = await get('/versions?path=/image.jpg');
  assert.equal(versions.length, 1);
  const stored = db.prepare('SELECT stored_path FROM versions WHERE id=?').get(versions[0].id) as any;
  const contents = [await fsp.readFile(path.join(home, 'image.jpg'), 'utf8'), await fsp.readFile(stored.stored_path, 'utf8')];
  assert.deepEqual(contents.sort(), ['first', 'second']);
});

test('Recent follows a move and forgets a deleted file at once', async () => {
  await put('trip/day/photo.txt');
  await put('gone.txt');
  for (const near of ['trip.txt', 'trip2/a.txt', 'trip-b/a.txt']) await put(near);
  await catalog.refreshFileCatalog(user);
  await post('/rename', { path: '/trip', newName: 'holiday' });
  await post('/delete', { paths: ['/gone.txt'] });
  const rows = db.prepare('SELECT path,parent FROM file_catalog WHERE user_id=? AND is_folder=0').all(user.id) as any[];
  assert.ok(rows.some(row => row.path === '/holiday/day/photo.txt' && row.parent === '/holiday/day'));
  assert.ok(!rows.some(row => row.path === '/gone.txt' || row.path.startsWith('/trip/')));
  for (const near of ['/trip.txt', '/trip2/a.txt', '/trip-b/a.txt']) assert.ok(rows.some(row => row.path === near), near);
});

test('names with a leading dot are refused and backslashes become folders', async () => {
  assert.equal((await post('/mkdir', { path: '/', name: '.secret' })).status, 400);
  await put('plain.txt');
  assert.equal((await post('/rename', { path: '/plain.txt', newName: '.plain.txt' })).status, 400);
  const form = new FormData();
  form.append('path', '/');
  form.append('files', new Blob(['x']), 'b.txt');
  form.append('relativePaths', 'win\\b.txt');
  const uploaded = await (await fetch(origin + '/upload', { method: 'POST', body: form })).json() as any;
  assert.deepEqual(uploaded.saved, ['/win/b.txt']);
  assert.equal(await has('win/b.txt'), true);
});

test('text from old Windows programs opens with its accents intact', async () => {
  await put('latin.csv', Buffer.from([0x63, 0x61, 0x66, 0xe9])); // "café" in windows-1252
  await put('utf16.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('café', 'utf16le')]));
  await put('utf8.txt', 'café');
  await put('stray.txt', Buffer.concat([Buffer.from('café '), Buffer.from([0xff])]));
  for (const name of ['latin.csv', 'utf16.txt', 'utf8.txt']) {
    assert.equal((await get(`/content?path=/${name}`)).content, 'café', name);
  }
  assert.equal((await get('/content?path=/stray.txt')).content, 'café \ufffd');
});

test('sorted pages count folder items, and search finds both spellings of an accent', async () => {
  await put('big/sub/1.txt'); await put('big/sub/2.txt'); await put('big/cafe\u0301.txt');
  const page = await get('/list?path=/big&sort=modified&limit=10');
  assert.equal(page.entries[0].itemCount, 2);
  const found = await get(`/list?path=/big&limit=10&q=${encodeURIComponent('caf\u00e9')}`);
  assert.equal(found.total, 1);
});

test('a resumable upload stops reserving disk space it has already used', async () => {
  const init = await post('/upload-resumable/init', { path: '/', name: 'film.bin', size: 10 });
  const sent = await fetch(`${origin}/upload-resumable/${init.body.uploadId}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream', 'X-Upload-Offset': '0' }, body: '123456',
  });
  assert.equal(sent.status, 200);
  const held = db.prepare('SELECT bytes,physical_bytes FROM storage_reservations').get() as any;
  assert.deepEqual([held.bytes, held.physical_bytes], [10, 4]);
});

test('moving to another disk keeps the dates and leaves no half copy', async t => {
  let other: string;
  try { other = await fsp.mkdtemp('/dev/shm/aerie-move-'); } catch { t.skip('no second filesystem'); return; }
  t.after(() => fsp.rm(other, { recursive: true, force: true }));
  if ((await fsp.stat(other)).dev === (await fsp.stat(home)).dev) { t.skip('no second filesystem'); return; }
  await put('dated.txt');
  const taken = new Date('2019-07-01T10:00:00Z');
  await fsp.utimes(path.join(home, 'dated.txt'), taken, taken);
  await storage.safeMove(path.join(home, 'dated.txt'), path.join(other, 'dated.txt'));
  assert.equal((await fsp.stat(path.join(other, 'dated.txt'))).mtime.toISOString(), taken.toISOString());
  assert.equal(await has('dated.txt'), false);
});
