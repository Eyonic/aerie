import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const id = (c: string) => c.repeat(32);
const movie = (c: string, extra = {}) => ({ id: id(c), type: 'Movie', name: `Movie ${c}`, genres: ['Actie'], ...extra });
const episode = (c: string, n: number) => ({ id: id(c), type: 'Episode', name: `Episode ${n}`, seriesId: id('9'), episodeNumber: n });
let down = false;
const answer = <T>(value: T) => async () => { if (down) throw new Error('jellyfin_unavailable'); return value; };
const pageCalls: any[] = [];
let recent = [movie('a')];

const at = (path: string) => new URL(path, import.meta.url).href;
mock.module(at('../src/config.js'), { namedExports: { config: { jwtSecret: 'route-test-signing-secret' } } });
mock.module(at('../src/lib/auth.js'), { namedExports: { requireAdmin: (_q: any, _s: any, next: () => void) => next() } });
mock.module(at('../src/lib/db.js'), { namedExports: { audit: () => {}, db: {
  transaction: (fn: any) => fn,
  prepare: (sql: string) => ({ get: () => undefined, run: () => ({}), all: () => sql.includes('playback_progress') ? [{ item_id: id('1') }, { item_id: id('b') }] : [] }),
} } });
mock.module(at('../src/services/media-cache.js'), { namedExports: { cached: (_k: string, _f: number, load: () => Promise<unknown>) => load() } });
mock.module(at('../src/services/jellyfin.js'), { namedExports: {
  configured: () => true, directImageUrl: () => '', LIST_WAIT_MS: 10,
  episodes: async (series: string) => answer(series === id('9') ? [episode('1', 1), episode('2', 2)] : [])(),
  listByType: async () => answer(recent)(),
  recommendationCatalog: async () => answer({ suggestions: [movie('b'), movie('c'), movie('d')] })(),
  pageByType: async (_t: string, _o: number, _l: number, params: any) => { pageCalls.push(params); return answer({ items: [movie('e'), { ...movie('9'), type: 'Series' }, { ...movie('8'), type: 'Series' }], total: 3 })(); },
} });
mock.module(at('../src/services/progress.js'), { namedExports: {
  seriesProgress: () => [{ seriesId: id('9') }, { seriesId: id('8') }],
  mapFor: () => new Map([[id('1'), { positionTicks: 0, durationTicks: 10, played: true }], [id('d'), { positionTicks: 0, durationTicks: 10, played: true }]]),
} });
mock.module(at('../src/services/jellyfin-progress.js'), { namedExports: {
  progressItem: async (_u: number, item: string) => item === id('1') ? { ...episode('1', 1), genres: ['Actie'] } : null,
  reconcileMissingItem: () => false, reconcileMissingSeries: () => false,
} });
mock.module(at('../src/services/image-cache.js'), { namedExports: { cachedWebp: async () => ({}), fetchImage: async () => Buffer.alloc(0), acceptsAvif: () => false, warmVariant: async () => 'cached', interactiveBusy: () => false, imageWidth: () => 240 } });
mock.module(at('../src/services/video-thumbnail.js'), { namedExports: { jellyfinSource: async () => ({}), videoFrame: async () => Buffer.alloc(0) } });

const router = (await import('../src/routes/media.js')).default;
const handle = (router as any).stack.find((l: any) => l.route?.path === '/recommendations').route.stack.at(-1).handle;
const load = async (user = 7) => {
  let body: any;
  await handle({ user: { id: user, features: {} }, query: {} }, { json: (v: any) => { body = v; } }, (e: unknown) => { throw e; });
  return body;
};
const ids = (items: any[]) => items.map(i => i.id[0]).join('');
const settle = () => new Promise(r => setTimeout(r, 20));

test('suggestions leave out what the member has seen or is watching, and match every language of a genre', async () => {
  const body = await load();
  assert.equal(ids(body.nextUp), '2');
  assert.equal(ids(body.suggestions), 'ec', 'started (b), played (d) and both series being watched (9, and 8 of longer ago) are gone');
  assert.match(pageCalls[0].Genres, /Action/);
  assert.match(pageCalls[0].Genres, /Actie/);
});

test('rails keep their titles while Jellyfin does not answer; new additions show without waiting for the rebuild', async () => {
  const now = Date.now(); let shift = 0;
  const clock = mock.method(Date, 'now', () => now + shift);
  recent = [movie('f'), movie('a')];
  assert.equal(ids((await load()).recentlyAdded), 'fa');
  shift = 5 * 60_000; down = true;
  await load(); await settle();
  const during = await load(); await settle();
  assert.equal(ids(during.nextUp), '2');
  assert.match(ids(during.suggestions), /c/);
  down = false;
  await load(); await settle();
  assert.equal(ids((await load()).suggestions), 'ec', 'an incomplete result is rebuilt at the next visit');
  clock.mock.restore();
});
