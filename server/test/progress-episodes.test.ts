import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import Database from 'better-sqlite3';

const db = new Database(':memory:');
db.exec(`CREATE TABLE playback_progress (user_id INTEGER NOT NULL, item_id TEXT NOT NULL, media TEXT NOT NULL,
  position_ticks INTEGER NOT NULL DEFAULT 0, duration_ticks INTEGER NOT NULL DEFAULT 0, played INTEGER NOT NULL DEFAULT 0,
  series_id TEXT, updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id, item_id))`);
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db } });
const progress = await import('../src/services/progress.js');
const min = 60 * 1e7;

test('started podcast episodes never push books out of Continue listening', () => {
  progress.report(1, 'book', 'audio', 5 * min, 600 * min);
  for (let i = 0; i < 30; i++) progress.report(1, `pod_${i}`, 'audio', 5 * min, 60 * min);
  progress.report(2, 'pod_other-member', 'audio', 5 * min, 60 * min);
  db.exec("UPDATE playback_progress SET updated_at='2020-01-01' WHERE item_id='book'");
  assert.deepEqual(progress.resume(1, 'audio', 8).map(row => row.itemId), ['book']);
  const episodes = progress.resume(1, 'audio', 200, true).map(row => row.itemId);
  assert.equal(episodes.length, 30);
  assert.ok(episodes.every(id => id.startsWith('pod_') && id !== 'pod_other-member'));
});

test('films are still resumed', () => {
  progress.report(1, 'film', 'video', 5 * min, 100 * min);
  assert.deepEqual(progress.resume(1, 'video').map(row => row.itemId), ['film']);
});
