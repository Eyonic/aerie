import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-dedup-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.FILES_ROOT = path.join(root, 'files');
process.env.ADMIN_PASSWORD = 'dedup-test-password';
const { db } = await import('../src/lib/db.js');
const storage = await import('../src/services/storage.js');
const dedup = await import('../src/services/dedup.js');

const user = db.prepare('SELECT id, username FROM users LIMIT 1').get() as any;
const home = await storage.userRootAsync(user.username);
const photo = (name: string) => path.join(home, 'Photos', name);
function put(name: string, content: string, ageMinutes: number) {
  fs.mkdirSync(path.dirname(photo(name)), { recursive: true });
  fs.writeFileSync(photo(name), content);
  const when = new Date(Date.now() - ageMinutes * 60_000);
  fs.utimesSync(photo(name), when, when);
}
async function finished(id: string) {
  for (let i = 0; i < 500; i++) {
    const job = dedup.jobStatus(user, id);
    if (job && ['done', 'error'].includes(job.status)) return job;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('job did not finish');
}
test.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

test('sizes read as people say them', () => {
  assert.deepEqual([12, 1536 * 1024, 5 * 1024 ** 3].map(dedup.readableSize), ['1 KB', '2 MB', '5.0 GB']);
});

test('the oldest copy stays, the others go to the trash', async () => {
  put('a.jpg', 'same picture', 60);
  put('copy/a.jpg', 'same picture', 5);
  put('b.jpg', 'other pixels', 5); // same size, other content
  assert.equal((await finished(dedup.scan(user))).result.sets, 1);
  assert.equal((await finished(dedup.remove(user))).result.removed, 1);
  assert.deepEqual([photo('a.jpg'), photo('copy/a.jpg'), photo('b.jpg')].map(file => fs.existsSync(file)), [true, false, true]);
  const { body } = db.prepare("SELECT body FROM notifications WHERE title='Duplicates moved to trash'").get() as any;
  assert.match(body, /^Moved 1 duplicate file \(1 KB\) to the trash\./);
  assert.equal((await finished(dedup.remove(user))).result.removed, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM notifications WHERE title='Duplicates moved to trash'").get() as any).n, 1, 'no "Moved 0 files"');
});

test('when the kept file disappears during the cleanup, its copies are left alone', async t => {
  put('k1.jpg', 'first set', 60);
  put('k1-copy.jpg', 'first set', 5);
  put('k2.jpg', 'second set!', 60);
  put('k2-copy.jpg', 'second set!', 5);
  // The member deletes k2.jpg while the first set is being cleaned up.
  const original = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', async (file: any, ...rest: any[]) => {
    if (String(file).endsWith('k2.jpg') && !fs.existsSync(photo('k1-copy.jpg'))) fs.rmSync(photo('k2.jpg'), { force: true });
    return (original as any).call(fs.promises, file, ...rest);
  });
  const job = await finished(dedup.remove(user));
  assert.equal(job.result?.removed, 1, job.error);
  assert.equal(fs.existsSync(photo('k2.jpg')), false);
  assert.equal(fs.existsSync(photo('k2-copy.jpg')), true, 'the last copy survives');
});
