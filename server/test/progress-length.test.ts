import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import Database from 'better-sqlite3';

const db = new Database(':memory:');
db.exec(`CREATE TABLE playback_progress (user_id INTEGER, item_id TEXT, media TEXT, position_ticks INTEGER, duration_ticks INTEGER,
  played INTEGER, series_id TEXT, updated_at TEXT, PRIMARY KEY (user_id, item_id))`);
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db } });
const progress = await import('../src/services/progress.js');
const s = (seconds: number) => seconds * 1e7;

test('a book first saved with the length of its first file does not count as finished later', () => {
  progress.report(1, 'book', 'audio', s(500), s(900));
  progress.report(1, 'book', 'audio', s(5000), 0);
  const row = progress.get(1, 'book')!;
  assert.deepEqual([row.positionTicks, row.durationTicks, row.played], [s(5000), 0, false]);
});

test('a report without a length keeps the known one', () => {
  progress.report(1, 'b2', 'audio', s(500), s(9000));
  progress.report(1, 'b2', 'audio', s(600), 0);
  assert.equal(progress.get(1, 'b2')!.durationTicks, s(9000));
});
