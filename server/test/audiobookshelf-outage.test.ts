import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

let down = false;
let hang: Promise<void> | undefined;
let title = 'First';
let libraryCalls = 0;
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { audiobookshelf: { url: 'http://books.lan', apiKey: 'k' } }, cfgVal: () => '' } });
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, {
  namedExports: {
    OutboundHttpError: class extends Error {}, outboundVoid: async () => {},
    outboundJson: async (value: URL) => {
      if (value.pathname === '/api/me') return { body: {} };
      if (value.pathname === '/api/libraries') { libraryCalls++; await hang; return { body: { libraries: [{ id: 'l', name: 'Books', mediaType: 'book' }] } }; }
      if (down) throw new Error('network_error');
      return { body: { total: 1, results: [{ id: 'b1', media: { metadata: { title } } }] } };
    },
  },
});
const abs = await import('../src/services/audiobookshelf.js');
const titles = async () => (await abs.allBooks('book')).map(b => b.title);

test('an unreachable library is an error at first, and later the previous list', async () => {
  abs.libraryTuning.staleAfterMs = 0;
  down = true;
  await assert.rejects(abs.allBooks('book'), /network_error/);
  await assert.rejects(abs.recentlyAdded('book', 5), /network_error/);
  assert.equal(abs.knownBook('b1'), undefined);
  down = false;
  assert.deepEqual(await titles(), ['First']);
  down = true;
  assert.deepEqual(await titles(), ['First']);
  assert.equal(abs.knownBook('b1')?.title, 'First');
  down = false;
});

test('a slow library shows the previous list at once and the new one after', async () => {
  abs.libraryTuning.waitMs = 5;
  title = 'Second';
  let release = () => {};
  hang = new Promise(resolve => { release = resolve; });
  const before = libraryCalls;
  assert.deepEqual(await titles(), ['First']);
  assert.deepEqual(await titles(), ['First']);
  assert.equal(libraryCalls, before + 1, 'visitors share one load');
  hang = undefined; release();
  await new Promise(resolve => setTimeout(resolve, 20));
  abs.libraryTuning.waitMs = 1000;
  assert.deepEqual(await titles(), ['Second']);
});
