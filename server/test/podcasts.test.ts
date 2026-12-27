import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import express from 'express';
import type { AddressInfo } from 'node:net';

// Audiobookshelf keeps podcast audio in media.episodes, never in audioFiles/chapters.
const episode = (id: string, ino: string, publishedAt: number, extra: object = {}) =>
  ({ id, title: `Episode ${id}`, publishedAt, audioFile: { ino, duration: 1000, mimeType: 'audio/mpeg' }, ...extra });
const show = { id: 'show-1', mediaType: 'podcast', updatedAt: 5, media: {
  metadata: { title: 'The Show', author: 'Ada Host', description: 'About things' },
  episodes: [episode('old', '11', 1000), episode('new', '13', 3000), episode('mid', '12', 2000), { id: 'not-downloaded', title: 'x' }],
} };
let detailReads = 0;
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { audiobookshelf: { url: 'http://abs.invalid', apiKey: 'k' } } } });
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, { namedExports: {
  OutboundHttpError: class extends Error {},
  outboundVoid: async () => ({}),
  outboundJson: async (url: URL) => {
    const path = new URL(url).pathname;
    if (path === '/api/libraries') return { body: { libraries: [{ id: 'l1', name: 'Podcasts', mediaType: 'podcast' }] } };
    if (path === '/api/libraries/l1/items') return { body: { results: [{ ...show, media: { ...show.media, episodes: undefined, numEpisodes: 3 } }], total: 1 } };
    if (path === '/api/items/show-1') { detailReads++; return { body: show }; }
    return { body: {} };
  },
} });
const rows = new Map<string, any>();
mock.module(new URL('../src/services/progress.js', import.meta.url).href, { namedExports: {
  get: (_u: number, id: string) => rows.get(id) || null,
  mapFor: (_u: number, ids: string[]) => new Map(ids.filter(id => rows.has(id)).map(id => [id, rows.get(id)])),
  resume: (_u: number, _m: string, _limit: number, episodes = false) => [...rows.entries()].filter(([id, r]) => !r.played && id.startsWith('pod_') === episodes).reverse().map(([itemId, r]) => ({ itemId, ...r })),
  isFinished: (_m: string, pos: number, dur: number) => dur - pos <= dur * 0.05,
  report: () => {},
} });
const noop = () => {};
mock.module(new URL('../src/services/media-proxy.js', import.meta.url).href, { namedExports: { copyMediaHeaders: noop, openMediaStream: noop, pipeMediaBody: noop } });
mock.module(new URL('../src/services/artwork.js', import.meta.url).href, { namedExports: { coverVariant: noop, coverVersion: noop } });
mock.module(new URL('../src/services/image-cache.js', import.meta.url).href, { namedExports: { acceptsAvif: noop, cachedWebp: noop, imageWidth: noop } });
mock.module(new URL('../src/services/book-download.js', import.meta.url).href, { namedExports: { bookDownloadName: noop, BOOK_DOWNLOAD_TTL_MS: 1, mintBookDownloadTicket: noop } });
mock.module(new URL('../src/services/book-combine.js', import.meta.url).href, { namedExports: { BOOK_DOWNLOAD_MAX_BYTES: 1, bookDownloadSize: noop, bookTooBigToDownload: noop, combineMode: noop } });

const abs = await import('../src/services/audiobookshelf.js');
const { default: router } = await import('../src/routes/books.js');
const app = express();
app.use((req: any, _res, next) => { req.user = { id: 1 }; next(); });
app.use(router);
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
test.after(() => { server.close(); });
const get = async (path: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`)).json() as Promise<any>;
const at = (sec: number) => ({ positionTicks: sec * 1e7, durationTicks: 1000 * 1e7, played: sec > 950 });

test('a show opens with its downloaded episodes, newest first, each with its own place', async () => {
  rows.clear(); rows.set('pod_mid', at(250));
  const item = await get('/item/show-1');
  assert.equal(item.author, 'Ada Host');
  assert.deepEqual(item.episodes.map((e: any) => [e.id, e.ino, e.progressPct, e.currentTimeSec]), [['pod_new', '13', 0, 0], ['pod_mid', '12', 25, 250], ['pod_old', '11', 0, 0]]);
});

test('the play button of a show goes on with the started episode, else the newest one not heard', async () => {
  rows.clear();
  let [s] = await get('/podcasts');
  assert.deepEqual([s.episode.id, s.episodeIsNewest, s.progressPct, s.episodeCount], ['pod_new', true, 0, 3]);
  rows.set('pod_new', at(1000));
  [s] = await get('/podcasts');
  assert.deepEqual([s.episode.id, s.episodeIsNewest], ['pod_mid', false]);
  rows.set('pod_old', at(100));
  [s] = await get('/podcasts');
  assert.deepEqual([s.episode.id, s.progressPct], ['pod_old', 10]);
});

test('listing the shows again does not read every show again', async () => {
  detailReads = 0;
  await get('/podcasts');
  assert.equal(detailReads, 0);
});

test('streaming and casting find the audio file of an episode', async () => {
  const tracks = await abs.getAudioTracks('show-1');
  assert.deepEqual(tracks.map(t => t.ino), ['13', '12', '11']);
  assert.equal(tracks[1].title, 'Episode mid');
});
