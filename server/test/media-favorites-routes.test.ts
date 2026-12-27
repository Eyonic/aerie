import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

const MOVIE = 'a'.repeat(32), SERIES = 'b'.repeat(32), SONG = 'c'.repeat(32), SEEN = 'd'.repeat(32), PERSON = 'e'.repeat(32);
const library: Record<string, any> = {
  [MOVIE]: { id: MOVIE, type: 'Movie', name: 'Movie' },
  [SEEN]: { id: SEEN, type: 'Movie', name: 'Seen movie' },
  [SERIES]: { id: SERIES, type: 'Series', name: 'Series' },
  [SONG]: { id: SONG, type: 'Audio', name: 'Song' },
};

// The real migration on a real SQLite engine, so the route SQL is exercised too.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`PRAGMA foreign_keys = ON; CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL);
  INSERT INTO users (id,username) VALUES (7,'ann'),(8,'bob');`);
AERIE_MIGRATIONS.find(item => item.version === 11)!.up({
  exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn,
} as any);

const metadataChanges: any[] = [];
let pageCalls: any[] = [];
let listAllCalls: any[] = [];
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: { config: { jwtSecret: 'route-test-signing-secret' } } });
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, {
  namedExports: { requireAdmin: (_req: any, _res: any, next: () => void) => next() },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: { db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn }, audit: () => {} },
});
mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, {
  namedExports: {
    configured: () => true,
    updateMetadata: async (_id: string, changes: any) => { metadataChanges.push(changes); },
    itemDetail: async (id: string) => { const item = library[id]; if (!item) throw Object.assign(new Error('media_not_found'), { status: 404 }); return item; },
    videosByIds: async (ids: string[]) => ids.map(id => library[id]).filter(Boolean),
    listAllByType: async (type: string, params: any) => { listAllCalls.push({ type, params }); return [library[MOVIE], library[SEEN]]; },
    pageByType: async (type: string, offset: number, limit: number, params: any) => { pageCalls.push({ type, offset, limit, params }); return { items: [library[MOVIE]], total: 1 }; },
    itemExtras: async (_id: string, admin: boolean) => ({ people: [], studios: [], versions: [], admin }),
    collectionFor: async () => ({ id: 'f'.repeat(32), name: 'Saga', items: [library[MOVIE], library[SEEN], library[SERIES]] }),
    listByType: async () => [], episodes: async () => [], children: async () => [], genres: async () => [], search: async () => [],
    directImageUrl: () => 'http://jellyfin.invalid/image', directPersonImageUrl: () => 'http://jellyfin.invalid/person',
    validSubtitleSource: () => false, jellyfinBase: () => 'http://jellyfin.invalid', jellyfinKey: () => 'upstream-secret',
    recommendationCatalog: async () => ({ suggestions: [], recentlyAdded: [] }), similar: async () => [],
  },
});
mock.module(new URL('../src/services/progress.js', import.meta.url).href, {
  namedExports: {
    get: () => null, resume: () => [], remove: () => {}, report: () => {}, setPlayed: () => {}, setPlayedMany: () => {}, seriesProgress: () => [],
    // Only user 7 has watched SEEN: played state is per Aerie user, never Jellyfin's.
    mapFor: (userId: number) => new Map(userId === 7 ? [[SEEN, { positionTicks: 10, durationTicks: 10, played: true }]] : []),
  },
});
mock.module(new URL('../src/services/jellyfin-progress.js', import.meta.url).href, {
  namedExports: { progressItem: async () => null, reconcileMissingItem: () => {}, reconcileMissingSeries: () => {} },
});
mock.module(new URL('../src/services/image-cache.js', import.meta.url).href, {
  namedExports: { cachedWebp: async () => ({ file: '/tmp/x.webp', hit: true }), fetchImage: async () => Buffer.alloc(0), acceptsAvif: () => false, warmVariant: async () => 'cached', interactiveBusy: () => false, imageWidth: () => 240 },
});
mock.module(new URL('../src/services/video-thumbnail.js', import.meta.url).href, {
  namedExports: { jellyfinSource: async () => ({}), videoFrame: async () => Buffer.alloc(0) },
});
mock.module(new URL('../src/services/media-proxy.js', import.meta.url).href, {
  namedExports: {
    SUBTITLE_FETCH: {}, copyMediaHeaders: () => {}, mediaBytes: async () => ({ status: 200, body: Buffer.alloc(0) }), mediaText: async () => ({ status: 200, body: '' }),
    openMediaStream: async () => ({ response: { status: 200 }, controller: { abort: () => {} } }), pipeMediaBody: async () => {},
    mediaTarget: (value: string | URL) => new URL(String(value)),
  },
});

const mediaModule = await import('../src/routes/media.js');
const router = mediaModule.default;

function handler(method: string, path: string) {
  const layer = (router as any).stack.find((entry: any) => entry.route?.path === path && entry.route.methods?.[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route missing`);
  return layer.route.stack.at(-1).handle;
}
async function call(method: string, path: string, req: any) {
  let status = 200; let body: any; let failure: any;
  const response = {
    setHeader() {}, sendFile() { body = 'file'; },
    status(value: number) { status = value; return this; }, json(value: unknown) { body = value; return this; },
  };
  await handler(method, path)({ params: {}, query: {}, ...req }, response, (error: any) => { failure = error; });
  return { status: failure?.status || status, body, failure };
}
const ann = { id: 7, role: 'user', features: {} };
const bob = { id: 8, role: 'user', features: {} };

test('browse filters accept only well-formed values and refuse the rest', () => {
  assert.deepEqual(mediaModule.browseFilters({ person: PERSON.toUpperCase(), studio: MOVIE, year: '1999', letter: 'b' }),
    { PersonIds: PERSON, StudioIds: MOVIE, Years: '1999', NameStartsWith: 'B' });
  assert.deepEqual(mediaModule.browseFilters({ letter: '#' }), { NameLessThan: 'A' });
  assert.deepEqual(mediaModule.browseFilters({ person: '', year: undefined }), {});
  for (const bad of [{ person: '../Users' }, { person: [PERSON] }, { studio: 'x&api_key=1' }, { year: '99999' }, { year: '1500' }, { letter: 'AB' }, { letter: '%' }]) {
    assert.throws(() => mediaModule.browseFilters(bad as any), (error: any) => error.status === 400 && error.message === 'invalid_filter', JSON.stringify(bad));
  }
});

test('saving a title without a rating leaves it without one', async () => {
  const admin = { id: 7, username: 'ann', role: 'admin', features: {} };
  for (const communityRating of [null, '', '7.5']) await call('patch', '/item/:id/metadata', { params: { id: MOVIE }, user: admin, body: { communityRating } });
  assert.deepEqual(metadataChanges, [{ CommunityRating: null }, { CommunityRating: null }, { CommunityRating: 7.5 }]);
});

test('favourites are validated, typed by Jellyfin, feature-gated and private to each user', async () => {
  assert.equal((await call('put', '/favorites/:id', { params: { id: '../System' }, user: ann })).status, 400);
  assert.equal((await call('put', '/favorites/:id', { params: { id: SONG }, user: ann })).body.error, 'unsupported_media_type');
  assert.equal((await call('put', '/favorites/:id', { params: { id: '9'.repeat(32) }, user: ann })).status, 404);
  assert.equal((await call('put', '/favorites/:id', { params: { id: SERIES }, user: { ...ann, features: { tv: false } } })).status, 403);
  assert.deepEqual((await call('put', '/favorites/:id', { params: { id: MOVIE.toUpperCase() }, user: ann })).body, { ok: true, favorite: true });
  assert.equal((await call('put', '/favorites/:id', { params: { id: MOVIE }, user: ann })).status, 200, 'adding twice is idempotent');
  assert.equal((await call('put', '/favorites/:id', { params: { id: SERIES }, user: ann })).status, 200);
  assert.deepEqual(sqlite.prepare('SELECT item_id,type FROM media_favorites WHERE user_id=7 ORDER BY type').all()
    .map((row: any) => [row.item_id, row.type]), [[MOVIE, 'Movie'], [SERIES, 'Series']]);

  const mine = await call('get', '/favorites', { user: ann });
  assert.deepEqual(mine.body.items.map((item: any) => item.id).sort(), [MOVIE, SERIES]);
  assert.deepEqual((await call('get', '/favorites', { user: { ...ann, features: { tv: false } } })).body.items.map((item: any) => item.id), [MOVIE]);
  assert.deepEqual((await call('get', '/favorites', { user: bob })).body.items, []);
  assert.deepEqual((await call('get', '/favorites/ids', { user: bob })).body.ids, []);

  assert.equal((await call('delete', '/favorites/:id', { params: { id: 'nope' }, user: ann })).status, 400);
  await call('delete', '/favorites/:id', { params: { id: MOVIE }, user: bob }); // someone else's row is untouched
  assert.equal((await call('get', '/favorites/ids', { user: ann })).body.ids.length, 2);
  assert.deepEqual((await call('delete', '/favorites/:id', { params: { id: MOVIE }, user: ann })).body, { ok: true, favorite: false });
  assert.deepEqual((await call('get', '/favorites/ids', { user: ann })).body.ids, [SERIES]);
});

test('paged browse forwards validated filters; unwatched / my-list use Aerie per-user state', async () => {
  pageCalls = []; listAllCalls = [];
  const plain = await call('get', '/movies', { query: { paged: '1', person: PERSON, year: '1999', sort: 'runtime', letter: 'C' }, user: ann });
  assert.equal(plain.status, 200);
  assert.equal(pageCalls[0].params.PersonIds, PERSON);
  assert.equal(pageCalls[0].params.Years, '1999');
  assert.equal(pageCalls[0].params.NameStartsWith, 'C');
  assert.equal(pageCalls[0].params.SortBy, 'Runtime,SortName');
  assert.equal('IsUnplayed' in pageCalls[0].params, false);

  assert.equal((await call('get', '/movies', { query: { paged: '1', person: 'not-hex' }, user: ann })).status, 400);

  const annUnwatched = await call('get', '/movies', { query: { paged: '1', unwatched: '1' }, user: ann });
  assert.deepEqual(annUnwatched.body.items.map((item: any) => item.id), [MOVIE]);
  assert.equal(annUnwatched.body.total, 1);
  const bobUnwatched = await call('get', '/movies', { query: { paged: '1', unwatched: '1' }, user: bob });
  assert.deepEqual(bobUnwatched.body.items.map((item: any) => item.id), [MOVIE, SEEN], 'another user has not watched it');
  assert.equal(listAllCalls.every(entry => !('IsUnplayed' in entry.params) && !('IsFavorite' in entry.params)), true);

  sqlite.prepare('INSERT OR IGNORE INTO media_favorites (user_id,item_id,type) VALUES (8,?,?)').run(SEEN, 'Movie');
  assert.deepEqual((await call('get', '/movies', { query: { paged: '1', favorites: '1' }, user: bob })).body.items.map((item: any) => item.id), [SEEN]);
  sqlite.prepare('DELETE FROM media_favorites WHERE user_id=8').run();
  assert.deepEqual((await call('get', '/movies', { query: { paged: '1', favorites: '1' }, user: bob })).body, { items: [], total: 0, offset: 0, limit: 50, hasMore: false });
});

test('detail route rejects loose ids, hides disabled sections in the collection and reserves file facts for admins', async () => {
  assert.equal((await call('get', '/item/:id/detail', { params: { id: 'movie-1' }, user: ann })).status, 400);
  const member = await call('get', '/item/:id/detail', { params: { id: MOVIE }, user: { ...ann, features: { tv: false } } });
  assert.equal(member.body.admin, false);
  assert.deepEqual(member.body.collection.items.map((item: any) => item.id), [MOVIE, SEEN]);
  assert.equal(member.body.collection.items[1].played, true);
  assert.equal(member.body.favorite, false);
  assert.equal((await call('get', '/item/:id/detail', { params: { id: MOVIE }, user: { ...ann, role: 'admin' } })).body.admin, true);
});

test('person portraits take only a GUID and follow the movies/tv flags', async () => {
  assert.equal((await call('get', '/person-image/:id', { params: { id: '../../System/Logs' }, user: ann })).status, 400);
  assert.equal((await call('get', '/person-image/:id', { params: { id: PERSON }, user: { ...ann, features: { movies: false, tv: false } } })).status, 403);
  assert.equal((await call('get', '/person-image/:id', { params: { id: PERSON }, user: ann })).body, 'file');
});
