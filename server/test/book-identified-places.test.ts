import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import Database from 'better-sqlite3';

const db = new Database(':memory:');
db.exec('CREATE TABLE library_books (key TEXT PRIMARY KEY, abs_item_id TEXT, title TEXT, series TEXT, series_n REAL, score INTEGER)');
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db, getSetting: () => '', setSetting: () => {} } });
const { identifiedPlaces } = await import('../src/services/book-identify.js');

test('only an item that is one well-recognised book has a place in a series', () => {
  const add = db.prepare('INSERT INTO library_books VALUES (?,?,?,?,?,?)');
  add.run('a', 'one', 'Rampage', 'Nexus Runner', 3, 95);
  add.run('b1', 'folder', 'A', 'Saga', 1, 95);
  add.run('b2', 'folder', null, null, null, 20);
  add.run('c', 'unsure', 'C', 'Saga', 2, 60);
  add.run('d', 'single', 'D', null, null, 99);
  add.run('e', null, 'E', 'Saga', 4, 99);
  assert.deepEqual([...identifiedPlaces()], [['one', { series: 'Nexus Runner', n: 3 }]]);
});
