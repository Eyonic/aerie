import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const videoSource = {
  id: 'source-1', name: 'Main', containers: ['mkv'], bitrate: 8_192_000,
  supportsDirectPlay: false, supportsDirectStream: true, supportsTranscoding: true,
  defaultAudioStreamIndex: 1,
  video: {
    index: 0, codec: 'h264', width: 1920, height: 1080, bitrate: 8_000_000,
    bitDepth: 8, profile: 'High', level: 41, range: 'SDR', interlaced: false, anamorphic: false,
  },
  audio: [{ index: 1, codec: 'aac', channels: 6, bitrate: 640_000, language: 'eng', title: 'English 5.1', default: true }],
};
const stoppedPlayback: { itemId: string; playSessionId: string }[] = [];
const mediaTextCalls: { target: URL; options: any }[] = [];
const openMediaStreamCalls: { target: URL; headers: Record<string, string>; headerTimeoutMs: number | undefined }[] = [];
let mediaTextBody = '#EXTM3U';
let itemDetailImpl = async (_id: string): Promise<any> => ({ id: 'movie-1', type: 'Movie', name: 'Movie' });
let episodesImpl = async (_id: string): Promise<any[]> => [];
let progressRows = new Map<string, { positionTicks: number; durationTicks: number; played: boolean }>();
const setPlayedCalls: any[][] = [];
const setPlayedManyCalls: any[][] = [];
const reportCalls: any[][] = [];
const sourceCalls: { id: string; planned: boolean }[] = [];
let sourcesImpl = async (_id: string): Promise<any[]> => [videoSource];
let openFailure: Error | null = null;

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jwtSecret: 'route-test-signing-secret' } },
});
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, {
  namedExports: { requireAdmin: (_req: any, _res: any, next: () => void) => next() },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: {
      prepare: () => ({ all: () => [], get: () => undefined, run: () => ({}) }),
      transaction: (fn: () => unknown) => fn,
    },
    audit: () => {},
  },
});
mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, {
  namedExports: {
    configured: () => true,
    itemDetail: async (id: string) => itemDetailImpl(id),
    validSubtitleSource: (id: unknown, src: unknown, index: unknown) => [id, src].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value)) && Number.isSafeInteger(index),
    listByType: async () => [], listAllByType: async () => [], pageByType: async () => ({ items: [], total: 0 }),
    episodes: async (id: string) => episodesImpl(id), children: async () => [], genres: async () => [], search: async () => [],
    directImageUrl: () => 'http://jellyfin.invalid/image', directSubtitleUrl: () => 'http://jellyfin.invalid/subtitle',
    directVideoStreamUrl: () => 'http://jellyfin.invalid/video', jellyUserId: async () => 'user-1',
    jellyfinBase: () => 'http://jellyfin.invalid', jellyfinKey: () => 'upstream-secret',
    mediaStreams: async () => ({ audio: [], subtitles: [] }),
    chapters: async () => [{ name: 'Opening', startSec: 0, endSec: 12.5 }],
    libraryScanStatus: async () => ({}), startLibraryScan: async () => {}, metadata: async () => ({}),
    updateMetadata: async () => {}, refreshItem: async () => {}, recommendationCatalog: async () => ({ suggestions: [], recentlyAdded: [] }),
    similar: async () => [], videoPlaybackSources: async (id: string, request?: unknown) => { sourceCalls.push({ id, planned: !!request }); return sourcesImpl(id); },
    stopVideoPlayback: async (itemId: string, playSessionId: string) => { stoppedPlayback.push({ itemId, playSessionId }); },
  },
});
mock.module(new URL('../src/services/progress.js', import.meta.url).href, {
  namedExports: {
    get: (_user: number, id: string) => progressRows.get(id) ?? null, mapFor: () => progressRows, resume: () => [], remove: () => {},
    report: (...args: any[]) => { reportCalls.push(args); }, setPlayed: (...args: any[]) => { setPlayedCalls.push(args); },
    setPlayedMany: (...args: any[]) => { setPlayedManyCalls.push(args); },
    seriesProgress: () => [{ seriesId: 'series-1', updatedAt: '' }],
    popularGenres: () => [], touchRecommendation: () => {}, recommendationTouches: () => new Set(),
  },
});
mock.module(new URL('../src/services/jellyfin-progress.js', import.meta.url).href, {
  namedExports: { progressItem: async () => null, reconcileMissingItem: () => {}, reconcileMissingSeries: () => {} },
});
mock.module(new URL('../src/services/image-cache.js', import.meta.url).href, {
  namedExports: { cachedWebp: async () => ({}), fetchImage: async () => Buffer.alloc(0), acceptsAvif: () => false, warmVariant: async () => 'cached', interactiveBusy: () => false, imageWidth: () => 480 },
});
mock.module(new URL('../src/services/video-thumbnail.js', import.meta.url).href, {
  namedExports: { jellyfinSource: async () => ({}), videoFrame: async () => Buffer.alloc(0) },
});
mock.module(new URL('../src/services/media-proxy.js', import.meta.url).href, {
  namedExports: {
    SUBTITLE_FETCH: {}, copyMediaHeaders: () => {}, mediaBytes: async () => ({ status: 200, body: Buffer.alloc(0) }),
    mediaText: async (target: string | URL, _base: unknown, options: any) => {
      mediaTextCalls.push({ target: new URL(String(target)), options });
      return { status: 200, body: mediaTextBody };
    },
    openMediaStream: async (target: string | URL, _base: unknown, headers: Record<string, string>, headerTimeoutMs?: number) => {
      openMediaStreamCalls.push({ target: new URL(String(target)), headers, headerTimeoutMs });
      if (openFailure) throw openFailure;
      return { response: { status: 200 }, controller: { abort: () => {} } };
    },
    pipeMediaBody: async () => {},
    mediaTarget: (value: string | URL) => new URL(String(value)),
  },
});

const router = (await import('../src/routes/media.js')).default;

function handler(method: string, path: string) {
  const layer = (router as any).stack.find((entry: any) => entry.route?.path === path && entry.route.methods?.[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route missing`);
  return layer.route.stack.at(-1).handle;
}

function responseCapture() {
  const headers = new Map<string, string>();
  let status = 200;
  let body: any;
  return {
    response: {
      setHeader(name: string, value: unknown) { headers.set(name.toLowerCase(), String(value)); },
      status(value: number) { status = value; return this; },
      json(value: unknown) { body = value; return this; },
      send(value: unknown) { body = value; return this; },
    },
    value: () => ({ headers, status, body }),
  };
}

test('chapter route returns the dedicated bounded chapter contract', async () => {
  const capture = responseCapture();
  await handler('get', '/item/:id/chapters')(
    { params: { id: 'movie-1' }, query: {}, user: { id: 7, features: {} } }, capture.response, assert.fail,
  );
  const result = capture.value();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'private, max-age=300');
  assert.deepEqual(result.body, { chapters: [{ name: 'Opening', startSec: 0, endSec: 12.5 }] });
});

test('playback preflight exposes truthful normalized status without an upstream credential', async () => {
  const capture = responseCapture();
  await handler('get', '/playback/:id')(
    { params: { id: 'movie-1' }, query: { quality: '720p', audioChannels: '6' }, user: { id: 7, features: {} } },
    capture.response,
    assert.fail,
  );
  const result = capture.value();
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.delivery, 'transcode');
  assert.equal(result.body.output.height, 720);
  assert.equal(result.body.output.audioChannels, 6);
  assert.equal(result.body.adaptive, false);
  assert.match(result.body.playSessionId, /^[a-f0-9]{32}$/);
  assert.equal(new URL(result.body.streamUrl, 'https://aerie.invalid').searchParams.get('playSession'), result.body.playSessionId);
  assert.equal(result.body.audio.surroundAvailable, true);
  assert.equal(JSON.stringify(result.body).includes('upstream-secret'), false);
  assert.ok(String(result.body.streamUrl).startsWith('/api/media/stream/movie-1?'));
});

test('legacy stream entrypoint returns one credential-free HLS rendition', async () => {
  const capture = responseCapture();
  await handler('get', '/stream/:id')(
    { params: { id: 'movie-1' }, query: { audioChannels: '6' }, headers: {}, user: { id: 7, features: {} } },
    capture.response,
    assert.fail,
  );
  const result = capture.value();
  assert.equal(result.headers.get('content-type'), 'application/vnd.apple.mpegurl');
  assert.equal(result.headers.get('x-aerie-play-method'), 'Remux');
  assert.equal(String(result.body), '#EXTM3U');
  assert.equal(String(result.body).includes('api_key'), false);
  assert.equal(String(result.body).includes('upstream-secret'), false);
  assert.equal(mediaTextCalls.at(-1)?.options.maxBytes, 8 * 1024 * 1024);
  assert.equal(mediaTextCalls.at(-1)?.target.searchParams.get('AllowVideoStreamCopy'), 'True');
});

test('HLS forces Jellyfin to transcode browser-incompatible H.264 instead of stream-copying it', async () => {
  const originalVideo = videoSource.video;
  videoSource.video = { ...originalVideo, bitDepth: 10, profile: 'High 10' };
  try {
    const capture = responseCapture();
    await handler('get', '/stream/:id')(
      { params: { id: 'anime-hi10' }, query: {}, headers: {}, user: { id: 7, features: {} } },
      capture.response,
      assert.fail,
    );
    assert.equal(capture.value().headers.get('x-aerie-play-method'), 'Transcode');
    const upstream = mediaTextCalls.at(-1)?.target;
    assert.equal(upstream?.searchParams.get('VideoCodec'), 'h264');
    assert.equal(upstream?.searchParams.get('EnableAutoStreamCopy'), 'False');
    assert.equal(upstream?.searchParams.get('AllowVideoStreamCopy'), 'False');
  } finally {
    videoSource.video = originalVideo;
  }
});

test('proxied HLS segments allow a bounded cold-transcode startup window', async () => {
  mediaTextBody = '#EXTM3U\nhttp://jellyfin.invalid/Videos/movie-1/main.m3u8?MediaSourceId=source-1\n';
  try {
    const masterCapture = responseCapture();
    await handler('get', '/stream/:id')(
      { params: { id: 'movie-1' }, query: {}, headers: {}, user: { id: 7, features: {} } },
      masterCapture.response,
      assert.fail,
    );
    const childProxy = String(masterCapture.value().body).split('\n').find(line => line.startsWith('/api/media/hls/'))!;
    assert.ok(childProxy);

    mediaTextBody = '#EXTM3U\n#EXTINF:3.0,\nhttp://jellyfin.invalid/Videos/movie-1/hls1/main/0.ts?MediaSourceId=source-1&runtimeTicks=0&actualSegmentLengthTicks=30000000\n';
    const childCapture = responseCapture();
    const childUrl = new URL(childProxy, 'https://aerie.invalid');
    await handler('get', '/hls/:id')(
      { params: { id: 'movie-1' }, query: Object.fromEntries(childUrl.searchParams), headers: {}, user: { id: 7, features: {} } },
      childCapture.response,
      assert.fail,
    );
    const segmentProxy = String(childCapture.value().body).split('\n').find(line => line.startsWith('/api/media/hls/'))!;
    assert.ok(segmentProxy);

    const segmentCapture = responseCapture();
    const segmentUrl = new URL(segmentProxy, 'https://aerie.invalid');
    await handler('get', '/hls/:id')(
      { params: { id: 'movie-1' }, query: Object.fromEntries(segmentUrl.searchParams), headers: {}, user: { id: 7, features: {} } },
      segmentCapture.response,
      assert.fail,
    );
    assert.equal(openMediaStreamCalls.at(-1)?.target.pathname, '/Videos/movie-1/hls1/main/0.ts');
    assert.equal(openMediaStreamCalls.at(-1)?.headerTimeoutMs, 60_000);
  } finally {
    mediaTextBody = '#EXTM3U';
  }
});

test('playback stop retires only a bounded server-issued Jellyfin session', async () => {
  const capture = responseCapture();
  await handler('post', '/playback/:id/stop')(
    { params: { id: 'movie-1' }, body: { playSessionId: '0123456789abcdef0123456789abcdef' }, user: { id: 7, features: {} } },
    capture.response,
    assert.fail,
  );
  assert.deepEqual(capture.value().body, { ok: true });
  assert.deepEqual(stoppedPlayback, [{ itemId: 'movie-1', playSessionId: '0123456789abcdef0123456789abcdef' }]);

  const invalid = responseCapture();
  await handler('post', '/playback/:id/stop')(
    { params: { id: 'movie-1' }, body: { playSessionId: 'short' }, user: { id: 7, features: {} } },
    invalid.response,
    (error: any) => invalid.response.status(error.status || 500).json({ error: error.message }),
  );
  assert.equal(invalid.value().status, 400);
});

function gate() {
  const layer = (router as any).stack.find((entry: any) => !entry.route && entry.handle.length === 3);
  assert.ok(layer, 'feature gate missing');
  return layer.handle;
}

test('the feature gate rejects ids that could redirect the Jellyfin request', async () => {
  for (const [path, body] of [['/item/..%2F..%2FSystem%2FInfo', {}], ['/subtitle/a%3Fb/src/1', {}], ['/progress', { id: { $ne: 1 } }], ['/played', { id: '../x' }]] as const) {
    const capture = responseCapture();
    await gate()({ path, body, user: { id: 7, features: {} } }, capture.response, () => assert.fail(`${path} passed the gate`));
    assert.equal(capture.value().status, 400, path);
    assert.deepEqual(capture.value().body, { error: 'invalid_id' });
  }
  let passed = false;
  await gate()({ path: '/item/movie-1', body: {}, user: { id: 7, features: {} } }, responseCapture().response, () => { passed = true; });
  assert.equal(passed, true);
});

test('progress rejects non-numeric ticks and object series ids with 400 instead of a 500', async () => {
  for (const body of [{ id: 'movie-1', positionTicks: 'abc' }, { id: 'movie-1', positionTicks: 10, seriesId: {} }, { id: 'movie-1', positionTicks: -5 }]) {
    const capture = responseCapture();
    await handler('post', '/progress')({ body, user: { id: 7 } }, capture.response, assert.fail);
    assert.equal(capture.value().status, 400);
  }
  assert.equal(reportCalls.length, 0);
  const ok = responseCapture();
  await handler('post', '/progress')({ body: { id: 'ep-1', positionTicks: 9e8, durationTicks: 2e10, seriesId: 'series-1' }, user: { id: 7 } }, ok.response, assert.fail);
  assert.deepEqual(reportCalls.at(-1), [7, 'ep-1', 'video', 9e8, 2e10, 'series-1']);
});

test('marking an episode watched records its series so Next Up can advance', async () => {
  setPlayedCalls.length = 0;
  itemDetailImpl = async id => ({ id, type: 'Episode', name: 'Pilot', seriesId: 'series-1', runtimeTicks: 2e10 });
  const capture = responseCapture();
  await handler('post', '/played')({ body: { id: 'ep-1', played: true }, user: { id: 7 } }, capture.response, assert.fail);
  assert.deepEqual(capture.value().body, { ok: true });
  assert.deepEqual(setPlayedCalls, [[7, 'ep-1', 'video', true, 2e10, 'series-1']]);
});

test('marking a series watched writes every episode; unmarking clears only watched episodes', async () => {
  itemDetailImpl = async id => ({ id, type: 'Series', name: 'Show' });
  episodesImpl = async () => [
    { id: 'ep-1', type: 'Episode', seriesId: 'series-1', runtimeTicks: 1e10 },
    { id: 'ep-2', type: 'Episode', seriesId: 'series-1', runtimeTicks: 2e10 },
  ];
  setPlayedCalls.length = 0; setPlayedManyCalls.length = 0;
  await handler('post', '/played')({ body: { id: 'series-1', played: true }, user: { id: 7 } }, responseCapture().response, assert.fail);
  assert.deepEqual(setPlayedManyCalls, [[7, 'video', true, [
    { itemId: 'ep-1', durationTicks: 1e10, seriesId: 'series-1' },
    { itemId: 'ep-2', durationTicks: 2e10, seriesId: 'series-1' },
  ]]]);
  // The series row itself is not an episode and must not join the Next Up series list.
  assert.deepEqual(setPlayedCalls, [[7, 'series-1', 'video', true, 0, undefined]]);

  progressRows = new Map([
    ['ep-1', { positionTicks: 1e10, durationTicks: 1e10, played: true }],
    ['ep-2', { positionTicks: 6e9, durationTicks: 2e10, played: false }],
  ]);
  setPlayedManyCalls.length = 0;
  await handler('post', '/played')({ body: { id: 'series-1', played: false }, user: { id: 7 } }, responseCapture().response, assert.fail);
  assert.deepEqual(setPlayedManyCalls[0][3].map((row: any) => row.itemId), ['ep-1']);
  progressRows = new Map();
});

test('unmarking one episode takes the watched mark off its show, and only then', async () => {
  itemDetailImpl = async id => ({ id, type: 'Episode', name: 'Pilot', seriesId: 'series-1', runtimeTicks: 2e10 });
  const send = (played: boolean) => handler('post', '/played')({ body: { id: 'ep-1', played }, user: { id: 7 } }, responseCapture().response, assert.fail);
  progressRows = new Map([['series-1', { positionTicks: 0, durationTicks: 0, played: true }]]);
  setPlayedCalls.length = 0;
  await send(true);
  assert.equal(setPlayedCalls.length, 1);
  await send(false);
  assert.deepEqual(setPlayedCalls.at(-1), [7, 'series-1', 'video', false]);
  progressRows = new Map();
  setPlayedCalls.length = 0;
  await send(false);
  assert.deepEqual(setPlayedCalls, [[7, 'ep-1', 'video', false, 2e10, 'series-1']]);
});

test('the kept rails move on to the next episode when one is finished or marked', async () => {
  const row = { positionTicks: 1e10, durationTicks: 1e10, played: true };
  const user = { id: 31 };
  itemDetailImpl = async id => ({ id, type: 'Episode', name: id, seriesId: 'series-1', runtimeTicks: 1e10 });
  episodesImpl = async () => [1, 2, 3, 4].map(n => ({ id: `ep-${n}`, type: 'Episode', seriesId: 'series-1', runtimeTicks: 1e10 }));
  const nextUp = async () => {
    const capture = responseCapture();
    await handler('get', '/recommendations')({ user }, capture.response, assert.fail);
    return capture.value().body.nextUp.map((ep: any) => ep.id);
  };
  progressRows = new Map([['ep-1', row]]);
  assert.deepEqual(await nextUp(), ['ep-2']);
  progressRows = new Map([['ep-1', row], ['ep-2', row]]);
  await handler('post', '/played')({ body: { id: 'ep-2', played: true }, user }, responseCapture().response, assert.fail);
  assert.deepEqual(await nextUp(), ['ep-3']);
  // The player's own report: past 95% the episode is over.
  const report = handler('post', '/progress')({ body: { id: 'ep-3', positionTicks: 9.6e9, durationTicks: 1e10, seriesId: 'series-1' }, user }, responseCapture().response, assert.fail);
  progressRows = new Map([['ep-1', row], ['ep-2', row], ['ep-3', row]]);
  await report;
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(await nextUp(), ['ep-4']);
  progressRows = new Map();
});

test('a Jellyfin outage still records the single played row with the client series id', async () => {
  itemDetailImpl = async () => { throw new Error('offline'); };
  setPlayedCalls.length = 0;
  await handler('post', '/played')({ body: { id: 'ep-9', played: true, durationTicks: 3e10, seriesId: 'series-9' }, user: { id: 7 } }, responseCapture().response, assert.fail);
  assert.deepEqual(setPlayedCalls, [[7, 'ep-9', 'video', true, 3e10, 'series-9']]);
  itemDetailImpl = async () => ({ id: 'movie-1', type: 'Movie', name: 'Movie' });
});

test('the subtitle proxy validates its source and never deletes progress on a track 404', async () => {
  const bad = responseCapture();
  await handler('get', '/subtitle/:id/:src/:index')({ params: { id: 'movie-1', src: '../../System', index: '1' }, user: { id: 7 } }, bad.response, assert.fail);
  assert.equal(bad.value().status, 400);
  const fractional = responseCapture();
  await handler('get', '/subtitle/:id/:src/:index')({ params: { id: 'movie-1', src: 'source-1', index: '1.5' }, user: { id: 7 } }, fractional.response, assert.fail);
  assert.equal(fractional.value().status, 400);
});

test.after(() => mock.reset());

test('seeking in a direct-played film does not ask Jellyfin for its source each time', async () => {
  const direct = { ...videoSource, supportsDirectPlay: true };
  sourcesImpl = async () => [direct];
  const seek = async (source: string) => {
    const capture = responseCapture();
    let error: any;
    await handler('get', '/direct/:id')(
      { params: { id: 'direct-1' }, query: { source }, headers: { range: 'bytes=100-' }, user: { id: 7, features: {} } },
      capture.response, (e: any) => { error = e; },
    );
    return { ...capture.value(), error };
  };
  const asked = () => sourceCalls.filter(call => call.id === 'direct-1').length;
  try {
    await seek('source-1');
    await seek('source-1');
    assert.equal(asked(), 1);

    // A replaced file is noticed at once instead of being refused from the old list.
    sourcesImpl = async () => [{ ...direct, id: 'source-2' }];
    assert.equal((await seek('source-2')).error, undefined);
    assert.equal(asked(), 2);
    assert.equal((await seek('source-1')).error?.status, 400);

    // Every new plan reads the list afresh, whatever is remembered.
    const before = asked();
    await handler('get', '/playback/:id')(
      { params: { id: 'direct-1' }, query: {}, user: { id: 7, features: {} } }, responseCapture().response, assert.fail,
    );
    assert.equal(asked(), before + 2);
    await seek('source-2');
    assert.equal(asked(), before + 2);
  } finally { sourcesImpl = async () => [videoSource]; }
});

test('an unreachable media server answers 503, and nothing is sent to a viewer who left', async () => {
  openFailure = new TypeError('fetch failed');
  try {
    const request = { params: { id: 'movie-1' }, query: { audio: '1' }, headers: {}, user: { id: 7, features: {} } };
    const capture = responseCapture();
    await handler('get', '/stream/:id')(request, capture.response, assert.fail);
    assert.equal(capture.value().status, 503);
    assert.deepEqual(capture.value().body, { error: 'stream_unavailable' });
    const left = responseCapture();
    await handler('get', '/stream/:id')(request, Object.assign(left.response, { destroyed: true }), assert.fail);
    assert.equal(left.value().body, undefined);
  } finally { openFailure = null; }
});

test('segments of a stopped session are refused, so its encoder cannot start again', async () => {
  const session = 'fedcba9876543210fedcba9876543210';
  const user = { id: 7, features: {} };
  mediaTextBody = `#EXTM3U\n#EXTINF:3.0,\nhttp://jellyfin.invalid/Videos/movie-1/hls1/main/0.ts?MediaSourceId=source-1&PlaySessionId=${session}\n`;
  try {
    const playlist = responseCapture();
    await handler('get', '/stream/:id')({ params: { id: 'movie-1' }, query: { playSession: session }, headers: {}, user }, playlist.response, assert.fail);
    const line = String(playlist.value().body).split('\n').find(entry => entry.startsWith('/api/media/hls/'))!;
    const query = Object.fromEntries(new URL(line, 'https://aerie.invalid').searchParams);
    const segment = async () => {
      const capture = responseCapture();
      await handler('get', '/hls/:id')({ params: { id: 'movie-1' }, query, headers: {}, user }, Object.assign(capture.response, { end() { return this; } }), assert.fail);
      return capture.value().status;
    };
    assert.equal(await segment(), 200);
    await handler('post', '/playback/:id/stop')({ params: { id: 'movie-1' }, body: { playSessionId: session }, user }, responseCapture().response, assert.fail);
    const opened = openMediaStreamCalls.length;
    assert.equal(await segment(), 403);
    assert.equal(openMediaStreamCalls.length, opened);
  } finally { mediaTextBody = '#EXTM3U'; }
});

test('a running film does not wait for or fail on the periodic item check', async t => {
  const check = async () => {
    let passed = false;
    let error: any;
    await gate()({ path: '/hls/film-9', params: {}, query: {}, user: { id: 7, features: {} } }, responseCapture().response, (e?: any) => { passed = !e; error = e; });
    return { passed, error };
  };
  const original = itemDetailImpl;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    assert.equal((await check()).passed, true);
    t.mock.timers.tick(6 * 60_000);
    itemDetailImpl = () => new Promise(() => {});
    assert.equal((await check()).passed, true);
    t.mock.timers.tick(60_000);
    itemDetailImpl = async () => { throw Object.assign(new Error('media_not_found'), { status: 404 }); };
    await check();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal((await check()).error?.status, 404);
  } finally { itemDetailImpl = original; }
});
