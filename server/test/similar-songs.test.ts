import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { after, beforeEach, mock } from 'node:test';
import express from 'express';

// The real route and the real Jellyfin client against a fake Jellyfin.
class TestOutboundError extends Error {
  constructor(readonly code: string, readonly upstreamStatus?: number) { super(code); }
}
const hex = (n: number) => n.toString(16).padStart(32, '0');
const SONG = hex(1), ALBUM = hex(2), ARTIST = hex(3), MOVIE = hex(4), GONE = hex(5), TRACK_ONE = hex(6);
const song = (n: number, extra: Record<string, unknown> = {}) => ({
  Id: hex(n), Type: 'Audio', Name: `Song ${n}`, AlbumArtist: 'Band', AlbumArtists: [{ Id: ARTIST }], RunTimeTicks: 1_800_000_000,
  Genres: ['Rock'], AlbumId: ALBUM, AlbumPrimaryImageTag: 'tag', ...extra,
});
const items: Record<string, any> = {
  [SONG]: song(1), [ALBUM]: { Id: ALBUM, Type: 'MusicAlbum', Name: 'Album' }, [ARTIST]: { Id: ARTIST, Type: 'MusicArtist', Name: 'Band' },
  [MOVIE]: { Id: MOVIE, Type: 'Movie', Name: 'Film' },
};
let mix: any[] | number = [];
let alike: any[] | number = [];
let lists: (query: URLSearchParams) => any[] | number = () => [];
let asked: URL[] = [];
let reconciled: string[] = [];

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jwtSecret: 'route-test-signing-secret', jellyfin: { url: 'http://jellyfin.invalid', apiKey: 'secret' } } },
});
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, {
  namedExports: {
    OutboundHttpError: TestOutboundError,
    outboundVoid: async () => ({ status: 204 }),
    outboundJson: async (value: string | URL) => {
      const url = new URL(String(value));
      asked.push(url);
      const answer = (body: any) => {
        if (typeof body === 'number') throw new TestOutboundError('upstream_status', body);
        return { status: 200, headers: new Headers(), body };
      };
      const wrap = (found: any[] | number) => answer(typeof found === 'number' ? found : { Items: found });
      if (url.pathname === '/Users') return answer([{ Id: 'user-1' }]);
      if (url.pathname.endsWith('/InstantMix')) return wrap(mix);
      // Like Jellyfin 12: nothing for a movie unless a user is named.
      if (url.pathname.endsWith('/Similar')) return wrap(typeof alike === 'number' || url.searchParams.get('UserId') === 'user-1' ? alike : []);
      if (url.pathname === '/Users/user-1/Items') return wrap(lists(url.searchParams));
      return answer(items[url.pathname.split('/').at(-1)!] || 404);
    },
  },
});
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, {
  namedExports: { requireAdmin: (_req: any, _res: any, next: () => void) => next() },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: { db: { prepare: () => ({ all: () => [], get: () => undefined, run: () => ({}) }), transaction: (fn: unknown) => fn }, audit: () => {} },
});
mock.module(new URL('../src/services/progress.js', import.meta.url).href, {
  namedExports: {
    get: () => null, resume: () => [], remove: () => {}, report: () => {}, setPlayed: () => {}, setPlayedMany: () => {}, seriesProgress: () => [],
    mapFor: () => new Map([[hex(11), { positionTicks: 5, durationTicks: 10, played: false }]]),
  },
});
mock.module(new URL('../src/services/jellyfin-progress.js', import.meta.url).href, {
  namedExports: {
    progressItem: async () => null, reconcileMissingSeries: () => {},
    reconcileMissingItem: (error: any, _user: number, id: string) => { if (error?.upstreamStatus === 404) reconciled.push(id); },
  },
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

const router = (await import('../src/routes/media.js')).default;
let features: Record<string, boolean> = {};
const app = express();
app.use((req: any, _res, next) => { req.user = { id: 7, role: 'user', features }; next(); });
app.use(router);
app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ error: error.message }));
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
after(() => { server.closeAllConnections(); server.close(); });
const get = async (id: string) => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/similar/${id}/songs`);
  return { status: res.status, body: await res.json() as any };
};
const ids = (body: any[]) => body.map(item => item.id);
beforeEach(() => { mix = []; alike = []; lists = () => []; asked = []; reconciled = []; features = {}; });

test('a song comes first, then its mix: only songs, never twice, with the usual song fields', async () => {
  mix = [song(10), song(1), song(11), song(11), song(12, { Name: 'SONG 10' }), { Id: MOVIE, Type: 'Movie', Name: 'Film' }];
  const { status, body } = await get(SONG);
  assert.equal(status, 200);
  assert.deepEqual(ids(body), [SONG, hex(10), hex(11)]);
  assert.equal(body[1].posterUrl, `/api/media/image/${ALBUM}/Primary?w=480&tag=tag`);
  assert.equal(body[1].artistId, ARTIST);
  assert.equal(body[2].progressPct, 50, "the member's own progress is laid over it");
  const request = asked.find(url => url.pathname.endsWith('/InstantMix'))!;
  assert.equal(request.pathname, `/Items/${SONG}/InstantMix`);
  assert.equal(request.searchParams.get('UserId'), 'user-1');
  assert.equal(request.searchParams.get('Limit'), '50');
});

test('the queue stays at 50 songs', async () => {
  mix = Array.from({ length: 80 }, (_, i) => song(100 + i));
  assert.equal((await get(SONG)).body.length, 50);
});

test('an album starts with its own first track, an artist with one of their songs', async () => {
  const asks: Record<string, string>[] = [];
  lists = query => { asks.push(Object.fromEntries(query)); return [song(6)]; };
  mix = [song(10), song(6)];
  assert.deepEqual(ids((await get(ALBUM)).body), [TRACK_ONE, hex(10)]);
  assert.equal(asks[0].ParentId, ALBUM);
  assert.equal(asks[0].SortBy, 'ParentIndexNumber,IndexNumber,SortName');
  assert.deepEqual(ids((await get(ARTIST)).body), [TRACK_ONE, hex(10)]);
  assert.equal(asks[1].ArtistIds, ARTIST);
  lists = () => [];
  assert.deepEqual((await get(ALBUM)).body, [], 'an album without songs has nothing to play');
});

test('without a mix it falls back to the same artist, then the same genre', async () => {
  lists = query => query.has('ArtistIds') ? [song(1), song(20)] : query.has('Genres') ? [song(20), song(30)] : [];
  for (const nothing of [[], [song(1)], 500, 404]) {
    mix = nothing;
    assert.deepEqual(ids((await get(SONG)).body), [SONG, hex(20), hex(30)]);
  }
  mix = []; lists = () => [];
  assert.deepEqual(ids((await get(SONG)).body), [SONG], 'nothing similar: only the song itself');
});

test('a Jellyfin failure is a clear error and never clears the progress of an existing song', async () => {
  mix = 404;
  assert.deepEqual(await get(SONG), { status: 503, body: { error: 'jellyfin_unavailable' } });
  lists = () => 500;
  assert.equal((await get(SONG)).status, 503);
  assert.deepEqual(reconciled, []);
  assert.deepEqual(await get(GONE), { status: 404, body: { error: 'media_not_found' } });
});

test('ids are checked, films are refused and a member without Music gets nothing', async () => {
  for (const bad of ['..%2FSystem', 'song-1', `${SONG}%3Fapi_key=1`]) {
    const { status } = await get(bad);
    assert.ok(status === 400 || status === 404, `${bad}: ${status}`);
  }
  assert.equal(asked.some(url => url.pathname.endsWith('/InstantMix')), false);
  assert.deepEqual(await get(MOVIE), { status: 400, body: { error: 'not_music' } });
  features = { music: false };
  assert.deepEqual(await get(SONG), { status: 403, body: { error: 'feature_disabled' } });
  assert.equal((await get(MOVIE)).status, 400, 'a film does not open a way around it');
  assert.equal(asked.some(url => url.pathname.endsWith('/InstantMix')), false);
});

const getSimilar = async (id: string) => {
  const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/similar/${id}`);
  return { status: res.status, body: await res.json() as any };
};

test('more like this asks Jellyfin with a user, and its titles can be opened as they are', async () => {
  alike = [{ Id: hex(11), Type: 'Movie', Name: 'Other film', Overview: 'A story.', Genres: ['Drama'] }, { Id: hex(7), Type: 'Movie', Name: 'Third film' }];
  const { status, body } = await getSimilar(MOVIE);
  assert.equal(status, 200);
  assert.deepEqual(ids(body), [hex(11), hex(7)]);
  assert.equal(body[0].overview, 'A story.');
  assert.deepEqual(body[0].genres, ['Drama']);
  assert.equal(body[0].progressPct, 50, "the member's own progress is laid over it");
  assert.equal(body[1].progressPct, 0);
  const fields = asked.find(url => url.pathname.endsWith('/Similar'))!.searchParams.get('Fields')!.split(',');
  for (const field of ['Overview', 'Genres', 'RunTimeTicks']) assert.ok(fields.includes(field), field);
});

test('more like this: a Jellyfin failure is an error, not an empty list, and clears no progress', async () => {
  for (const failure of [500, 503, 401]) {
    alike = failure;
    assert.deepEqual(await getSimilar(MOVIE), { status: 503, body: { error: 'jellyfin_unavailable' } });
  }
  assert.deepEqual(reconciled, []);
  alike = 404; // the title itself is gone
  assert.equal((await getSimilar(GONE)).status, 404);
  assert.deepEqual(reconciled, [GONE]);
});
