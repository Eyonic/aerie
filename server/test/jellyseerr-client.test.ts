import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

class OutboundHttpError extends Error { constructor(readonly code: string, readonly upstreamStatus?: number) { super(code); } }
const urls: string[] = [];
let answer: () => any = () => ({});
let status = 200;
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, { namedExports: {
  OutboundHttpError,
  outboundBytes: async () => { throw new Error('unused'); },
  outboundJson: async (url: string) => { urls.push(url); return { status, body: answer() }; },
} });
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { jellyseerr: { url: 'http://requests.test', apiKey: 'k' } } } });
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: { COVER_HOSTS: [] } });
const js = await import('../src/services/jellyseerr.js');

test('a search leaves no reserved character in the query', async () => {
  answer = () => ({ results: [{ id: 1, mediaType: 'movie', title: 'Mamma Mia!', mediaInfo: { status: 5, jellyfinMediaId: 'a'.repeat(32) } }, { id: 2, mediaType: 'person' }] });
  const found = await js.search(" Mamma Mia! (it's) ");
  assert.equal(urls.at(-1), 'http://requests.test/api/v1/search?query=Mamma%20Mia%21%20%28it%27s%29&page=1');
  assert.deepEqual(found.map(r => [r.id, r.jellyfinMediaId]), [[1, 'a'.repeat(32)]]);
});

test('a double request is told apart from a failure', async () => {
  answer = () => { throw new OutboundHttpError('http_status', 409); };
  assert.deepEqual(await js.requestMedia('movie', 1), { already: true });
  status = 202; answer = () => ({ message: 'No seasons available to request' });
  assert.deepEqual(await js.requestMedia('tv', 1), { already: true });
  status = 200;
  answer = () => { throw new OutboundHttpError('http_status', 500); };
  await assert.rejects(js.requestMedia('movie', 1), /500/);
  answer = () => ({ id: 9 });
  assert.deepEqual(await js.requestMedia('movie', 1), { id: 9 });
});

test('download progress is only given when it is known', () => {
  assert.equal(js.downloadPercent(undefined), undefined);
  assert.equal(js.downloadPercent([]), undefined);
  assert.equal(js.downloadPercent([{ size: 0, sizeLeft: 0 }]), undefined);
  assert.equal(js.downloadPercent([{ size: 100, sizeLeft: 50 }, { size: 300, sizeLeft: 50 }]), 75);
});
