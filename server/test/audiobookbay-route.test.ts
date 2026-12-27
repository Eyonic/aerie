import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { OutboundHttpError } from '../src/services/outbound-http.js';

// How Aerie reaches AudioBook Bay: direct first, the VPN proxy when direct
// cannot connect, sticky on what worked, backing off on block statuses, and
// never more than a person's worth of requests.
const calls: string[] = [];
let direct: 'ok' | 'down' | 429 = 'down';
let proxy: 'ok' | 429 = 'ok';
const FEED = '<rss><channel><item><title>Book - Au Thor</title><link>https://abb.test/abss/book-one/</link></item></channel></rss>';
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, { namedExports: {
  OutboundHttpError,
  outboundJson: async () => { throw new Error('unused'); },
  outboundVoid: async () => { throw new Error('unused'); },
  outboundBytes: async () => { throw new Error('unused'); },
  validateOutboundUrl: (u: string) => new URL(u),
  outboundText: async (url: string) => {
    calls.push(`direct ${new URL(url).pathname}`);
    if (direct === 'down') throw new OutboundHttpError('timeout');
    if (direct === 429) throw new OutboundHttpError('upstream_status', 429);
    return { body: FEED };
  },
} });
mock.module(new URL('../src/services/http-proxy.js', import.meta.url).href, { namedExports: {
  proxiedText: async (url: string, via: string) => {
    calls.push(`proxy ${new URL(url).pathname} via ${via}`);
    return proxy === 'ok' ? { status: 200, body: FEED } : { status: 429, body: '' };
  },
} });
process.env.ABB_URL = 'https://abb.test';
process.env.ABB_PROXY_URL = 'http://vpn.test:8118';
const abb = await import('../src/services/audiobookbay.js');
// The real spacing is 5 s; the test only checks order, so skip the waits.
const realTimeout = globalThis.setTimeout;
(globalThis as any).setTimeout = (fn: () => void, _ms?: number) => realTimeout(fn, 0);
test.after(() => { globalThis.setTimeout = realTimeout; });

test('direct timeout falls back to the VPN proxy, which then stays preferred', async () => {
  abb._resetForTests();
  calls.length = 0;
  assert.equal((await abb.feedPage(1))[0].id, 'book-one');
  assert.deepEqual(calls, ['direct /feed/', 'proxy /feed/ via http://vpn.test:8118']);
  calls.length = 0;
  await abb.feedPage(1);
  assert.deepEqual(calls, ['proxy /feed/ via http://vpn.test:8118'], 'no second wasted direct attempt');
  assert.equal(abb.routeInfo().route, 'proxy');
});

test('a block status pauses that route; with both paused nothing is sent', async () => {
  abb._resetForTests();
  direct = 429; proxy = 429;
  calls.length = 0;
  await assert.rejects(abb.feedPage(1));
  assert.deepEqual(calls.map(c => c.split(' ')[0]), ['direct', 'proxy']);
  calls.length = 0;
  await assert.rejects(abb.feedPage(1));
  assert.deepEqual(calls, [], 'both routes cool down instead of retrying');
});

test('at most 30 requests an hour reach the site', async () => {
  abb._resetForTests();
  direct = 'ok';
  calls.length = 0;
  let refused = 0;
  for (let i = 0; i < 35; i++) await abb.feedPage(1).catch(() => { refused++; });
  assert.equal(calls.length, 30);
  assert.equal(refused, 5);
});

test('without a proxy configured only direct is used', async () => {
  abb._resetForTests();
  delete process.env.ABB_PROXY_URL;
  direct = 'down';
  calls.length = 0;
  await assert.rejects(abb.feedPage(1));
  assert.deepEqual(calls, ['direct /feed/']);
});
