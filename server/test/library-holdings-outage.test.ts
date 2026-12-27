import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

let answer: () => Promise<any[]> = async () => [];
let calls = 0;
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { audiobooksDir: '/nonexistent-aerie-test' } } });
mock.module(new URL('../src/services/book-identify.js', import.meta.url).href, { namedExports: { identifiedHoldings: () => [] } });
mock.module(new URL('../src/services/audiobookshelf.js', import.meta.url).href, { namedExports: {
  configured: () => true, allBooks: async () => { calls++; return answer(); }, bookFolder: () => undefined,
} });
const { libraryHoldings, holds } = await import('../src/services/library-holdings.js');
const settle = () => new Promise(r => setTimeout(r, 20));

test('owned books stay "In library" through an outage, and a start without the book server recovers within a minute', async () => {
  const now = Date.now(); let shift = 0;
  const clock = mock.method(Date, 'now', () => now + shift);
  const want = { title: 'The Hobbit', author: 'J.R.R. Tolkien' };
  answer = async () => { throw new Error('starting'); };
  assert.equal(holds(await libraryHoldings(), want), false);
  answer = async () => [{ id: '1', title: 'The Hobbit', author: 'J.R.R. Tolkien' }];
  await libraryHoldings();
  assert.equal(calls, 1);
  shift = 61_000;
  await libraryHoldings(); await settle();
  assert.equal(holds(await libraryHoldings(), want), true);
  answer = async () => { throw new Error('down'); };
  shift = 20 * 60_000;
  await libraryHoldings(); await settle();
  assert.equal(calls, 3);
  assert.equal(holds(await libraryHoldings(), want), true);
  clock.mock.restore();
});
