import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Local wall-clock instants, the way parseExifDate stores EXIF times.
const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h, 0, 0).toISOString();

test('photo memories: "On this day" date logic', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-memories-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'memories-test-admin-password';
  process.env.JWT_SECRET = 'memories-test-secret';
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const [{ db }, photolib] = await Promise.all([import('../src/lib/db.js'), import('../src/services/photolib.js')]);
  const today = { year: 2026, month: 10, day: 19 };
  const row = (rel: string, takenAt: string | null) => ({ rel_path: `Photos/${rel}.jpg`, taken_at: takenAt, size: 1, favorite: 0, mtime: 1 });

  await t.test('parses the client date, falling back to the server day for junk', () => {
    assert.deepEqual(photolib.parseMemoryDay('2026-10-19'), today);
    const now = new Date(2025, 2, 4, 10);
    assert.deepEqual(photolib.parseMemoryDay('2026-02-30', now), { year: 2025, month: 3, day: 4 });
    assert.deepEqual(photolib.parseMemoryDay('nonsense', now), { year: 2025, month: 3, day: 4 });
    assert.deepEqual(photolib.parseMemoryDay(undefined, now), { year: 2025, month: 3, day: 4 });
  });

  await t.test('day distance ignores the year and wraps over New Year', () => {
    assert.equal(photolib.memoryDayDistance(new Date(2020, 9, 19), today), 0);
    assert.equal(photolib.memoryDayDistance(new Date(2020, 9, 22), today), 3);
    assert.equal(photolib.memoryDayDistance(new Date(2019, 11, 30), { year: 2026, month: 1, day: 2 }), 3);
    assert.equal(photolib.memoryDayDistance(new Date(2021, 0, 1), { year: 2026, month: 12, day: 31 }), 1);
  });

  await t.test('exact day wins; earlier years only; grouped by year, newest first', () => {
    const groups = photolib.pickMemories([
      row('a', local(2024, 10, 19, 9)), row('b', local(2024, 10, 19, 8)), row('c', local(2019, 10, 19)),
      row('near', local(2023, 10, 20)), row('thisyear', local(2026, 10, 19)), row('none', null),
    ], today);
    assert.deepEqual(groups.map(g => [g.year, g.yearsAgo, g.items.map(i => i.path)]), [
      [2024, 2, ['Photos/b.jpg', 'Photos/a.jpg']],
      [2019, 7, ['Photos/c.jpg']],
    ]);
  });

  await t.test('falls back to ±3 days when nothing matches exactly', () => {
    const groups = photolib.pickMemories([
      row('near', local(2023, 10, 21)), row('edge', local(2022, 10, 16)), row('far', local(2021, 10, 23)),
    ], today);
    assert.deepEqual(groups.map(g => g.items.map(i => i.path)).flat(), ['Photos/near.jpg', 'Photos/edge.jpg']);
    assert.deepEqual(photolib.pickMemories([row('far', local(2021, 10, 25))], today), []);
  });

  await t.test('respects the limit', () => {
    const rows = Array.from({ length: 10 }, (_, i) => row(`p${i}`, local(2020 - i, 10, 19)));
    assert.equal(photolib.pickMemories(rows, today, { limit: 4 }).flatMap(g => g.items).length, 4);
  });

  await t.test('candidate keys cover the window plus a day of zone skew', () => {
    const keys = photolib.memoryCandidateKeys({ year: 2026, month: 3, day: 1 }, 3);
    for (const key of ['02-26', '02-29', '03-01', '03-05']) assert.ok(keys.includes(key), key);
    assert.ok(!keys.includes('02-25'));
    assert.ok(!keys.includes('03-06'));
  });

  await t.test('per-user query over the index', () => {
    const insert = (username: string) => Number(db.prepare(`INSERT INTO users
      (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode,features)
      VALUES (?,?,?,?,?,?,?,?)`).run(username, crypto.randomUUID(), username, 'unused', 'user', '#445566', 'local_only', '{}').lastInsertRowid);
    const me = insert('memories-me'), other = insert('memories-other');
    const add = (userId: number, rel: string, takenAt: string) => db.prepare(`INSERT INTO photo_index
      (user_id,rel_path,taken_at,width,height,size,camera,lat,lon,mtime) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(userId, rel, takenAt, 10, 10, 1, null, null, null, 1);
    add(me, 'Photos/2021/10/mine.jpg', local(2021, 10, 19, 23));
    add(me, 'Photos/2021/10/later.jpg', local(2021, 11, 19));
    add(other, 'Photos/2021/10/theirs.jpg', local(2021, 10, 19));
    const result = photolib.memories(me, { date: '2026-10-19' });
    assert.equal(result.exact, true);
    assert.deepEqual(result.groups.map(g => g.items.map(i => i.path)), [['Photos/2021/10/mine.jpg']]);
    assert.deepEqual(photolib.memories(me, { date: '2026-06-01' }).groups, []);
  });
});
