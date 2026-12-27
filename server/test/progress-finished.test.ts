import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db: { prepare: () => ({ get: () => undefined, run: () => ({ changes: 0 }), all: () => [] }) } } });
const { isFinished } = await import('../src/services/progress.js');
const h = (hours: number) => Math.round(hours * 3600 * 1e7);

test('a film is finished at 95%, a long audiobook only in its last two minutes', () => {
  assert.equal(isFinished('video', h(1.95), h(2)), true);
  assert.equal(isFinished('audio', h(19), h(20)), false);
  assert.equal(isFinished('audio', h(20) - 121 * 1e7, h(20)), false);
  assert.equal(isFinished('audio', h(20) - 119 * 1e7, h(20)), true);
});

test('short audio still needs most of its length, and an unknown length is never finished', () => {
  assert.equal(isFinished('audio', 60 * 1e7, 100 * 1e7), false);
  assert.equal(isFinished('audio', 96 * 1e7, 100 * 1e7), true);
  assert.equal(isFinished('audio', h(1), 0), false);
});
