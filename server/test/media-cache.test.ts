import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

const sqlite = new DatabaseSync(':memory:');
AERIE_MIGRATIONS.find(m => m.version === 15)!.up({ exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn } as any);
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db: { prepare: (sql: string) => sqlite.prepare(sql) } } });
const cache = await import('../src/services/media-cache.js');
const tick = () => new Promise(r => setTimeout(r, 10));

test('a miss waits once; a fresh copy is served without asking upstream', async () => {
  let calls = 0;
  const load = async () => ({ n: ++calls });
  assert.deepEqual(await cache.cached('k1', 60_000, load), { n: 1 });
  assert.deepEqual(await cache.cached('k1', 60_000, load), { n: 1 });
  assert.equal(calls, 1);
});

test('an old copy is served at once and refreshed behind it; it survives a restart (database)', async () => {
  let calls = 0;
  const load = async () => ({ n: ++calls });
  await cache.cached('k2', 60_000, load);
  sqlite.prepare('UPDATE media_cache SET updated_at = ? WHERE key = ?').run(Date.now() - 120_000, 'k2');
  cache._resetForTests();                      // "restart": memory gone, database kept
  const stale = await cache.cached('k2', 60_000, load);
  assert.deepEqual(stale, { n: 1 }, 'served from the database copy');
  await tick();
  assert.equal(calls, 2, 'refreshed in the background');
  assert.deepEqual(await cache.cached('k2', 60_000, load), { n: 2 });
});

test('a failing background refresh keeps the copy and reports the error; forget and prefix clearing work', async () => {
  await cache.cached('item:x', 60_000, async () => 'ok');
  sqlite.prepare('UPDATE media_cache SET updated_at = ? WHERE key = ?').run(Date.now() - 120_000, 'item:x');
  cache._resetForTests();
  const errors: unknown[] = [];
  assert.equal(await cache.cached('item:x', 60_000, async () => { throw new Error('gone'); }, e => errors.push(e)), 'ok');
  await tick();
  assert.equal(errors.length, 1);
  cache.forget('item:x');
  await cache.cached('page:a', 60_000, async () => 1);
  await cache.cached('page:b', 60_000, async () => 2);
  await cache.cached('other', 60_000, async () => 3);
  cache.forgetPrefix('page:');
  await tick();
  assert.deepEqual((sqlite.prepare('SELECT key FROM media_cache ORDER BY key').all() as any[]).map(r => r.key), ['k1', 'k2', 'other']);
});

const age = (key: string, ms: number) => {
  sqlite.prepare('UPDATE media_cache SET updated_at = ? WHERE key = ?').run(Date.now() - ms, key);
  cache._resetForTests();
};

test('a copy from long ago first gives the refresh a moment, so new additions show on the first visit', async () => {
  await cache.cached('w1', 1000, async () => 'old');
  age('w1', 3600_000);
  assert.equal(await cache.cached('w1', 1000, async () => 'new', undefined, 500), 'new');
  age('w1', 5000);
  assert.equal(await cache.cached('w1', 1000, async () => 'newer', undefined, 500), 'new', 'a slightly old copy is still served at once');
});

test('a slow or failing upstream gives the old copy after that moment, and the next list does not wait again', async () => {
  for (const key of ['s1', 's2', 's3']) await cache.cached(key, 1000, async () => 'old');
  for (const key of ['s1', 's2', 's3']) age(key, 3600_000);
  const slow = () => new Promise<string>(resolve => setTimeout(() => resolve('late'), 200));
  let started = Date.now();
  assert.equal(await cache.cached('s1', 1000, slow, undefined, 40), 'old');
  assert.ok(Date.now() - started < 150);
  assert.equal(await cache.cached('s2', 1000, async () => 'new', undefined, 40), 'old', 'no second wait');
  cache._resetForTests();
  assert.equal(await cache.cached('s3', 1000, async () => { throw new Error('down'); }, undefined, 40), 'old');
});
