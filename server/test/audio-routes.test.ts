import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const ABS_ID = '0b0a7a3e-6d5c-4f4e-9f6a-0c1d2e3f4a5b';
const SONG_ID = 'c'.repeat(32);
const reports: any[][] = [];
let resumeRows: any[] = [];
let resumeLimit = 0;
let known: any[] = [];
let detailError: any;
const absLookups: string[] = [];
let streams: { status: number; contentRange?: string }[] = [];
const streamCalls: Record<string, string>[] = [];
const historyRuns: { sql: string; args: any[] }[] = [];
let historyRow: any;

mock.module(new URL('../src/services/audiobookshelf.js', import.meta.url).href, {
  namedExports: {
    configured: () => true, absBase: 'http://abs.invalid', bookFolder: () => undefined,
    knownBook: (id: string) => known.find(b => b.id === id),
    itemDetail: async (id: string) => {
      absLookups.push(id);
      if (detailError) throw detailError;
      return { id, libraryItemId: id, title: `Book ${id}`, mediaType: 'book', durationSec: 1000, chapters: [{ id: 1 }], overview: 'long' };
    },
    directFileUrl: (id: string, ino: string) => `http://abs.invalid/api/items/${id}/file/${ino}/download`,
    getAudioTracks: async () => [], fileStreamUrl: () => '', directCoverUrl: () => '',
    allBooks: async () => [], allBooksPage: async () => ({ items: [], total: 0 }),
  },
});
mock.module(new URL('../src/services/progress.js', import.meta.url).href, {
  namedExports: {
    get: () => null, mapFor: () => new Map(), resume: (_user: number, _media: string, limit: number) => { resumeLimit = limit; return resumeRows.slice(0, limit); },
    report: (...args: any[]) => { reports.push(args); }, isFinished: () => false,
  },
});
mock.module(new URL('../src/services/jellyfin-progress.js', import.meta.url).href, {
  namedExports: { isJellyfinItemId: (id: unknown) => typeof id === 'string' && /^[a-f0-9]{32}$/i.test(id) },
});
mock.module(new URL('../src/services/image-cache.js', import.meta.url).href, {
  namedExports: { cachedWebp: async () => ({}), fetchImage: async () => Buffer.alloc(0), acceptsAvif: () => false, warmVariant: async () => 'cached', interactiveBusy: () => false, imageWidth: () => 480 },
});
mock.module(new URL('../src/services/media-proxy.js', import.meta.url).href, {
  namedExports: {
    openMediaStream: async (_target: string, _base: string, headers: Record<string, string>) => {
      streamCalls.push(headers);
      const next = streams.shift()!;
      return {
        response: { status: next.status, headers: { get: (name: string) => name === 'content-range' ? next.contentRange ?? null : null } },
        controller: { abort: () => {} },
      };
    },
    copyMediaHeaders: (upstream: any, res: any) => { res.status(upstream.status); },
    pipeMediaBody: async (_req: any, res: any) => { res.end(); },
  },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: {
      prepare: (sql: string) => ({
        get: () => historyRow,
        all: () => [],
        run: (...args: any[]) => { historyRuns.push({ sql, args }); return {}; },
      }),
    },
  },
});

const books = (await import('../src/routes/books.js')).default as any;
const history = (await import('../src/routes/history.js')).default as any;

function handler(router: any, method: string, path: string) {
  const layer = router.stack.find((entry: any) => entry.route?.path === path && entry.route.methods?.[method]);
  assert.ok(layer, `${method.toUpperCase()} ${path} route missing`);
  return layer.route.stack.at(-1).handle;
}

function capture() {
  const headers = new Map<string, string>();
  const out = { status: 200, body: undefined as any, ended: false, headers };
  const response: any = {
    setHeader(name: string, value: unknown) { headers.set(name.toLowerCase(), String(value)); },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    status(value: number) { out.status = value; return response; },
    json(value: unknown) { out.body = value; return response; },
    end() { out.ended = true; return response; },
  };
  return { response, out };
}

test.beforeEach(() => {
  reports.length = 0; resumeRows = []; absLookups.length = 0; streams = []; streamCalls.length = 0;
  historyRuns.length = 0; historyRow = undefined;
});

test('book ids and inos that could reshape the upstream URL are rejected', () => {
  for (const name of ['id', 'ino']) {
    const [validate] = books.params[name];
    for (const bad of ['..%2F..%2Fapi%2Fusers', 'a/b', 'a?token=1', '../x', '', 'x'.repeat(65), 'a b']) {
      const { response, out } = capture();
      validate({}, response, () => assert.fail(`accepted ${bad}`), bad, name);
      assert.equal(out.status, 400, bad);
    }
    for (const good of [ABS_ID, 'li_8gch9ve09orgn4fdz8', '1234567']) {
      let passed = false;
      validate({}, capture().response, () => { passed = true; }, good, name);
      assert.equal(passed, true, good);
    }
  }
});

test('book progress rejects junk and never stores absurd or backwards-pulling values', async () => {
  const post = handler(books, 'post', '/progress');
  for (const body of [{ id: { a: 1 }, currentTime: 5 }, { id: 'x'.repeat(100_000), currentTime: 5 }, { id: '../x', currentTime: 5 },
    { id: ABS_ID, currentTime: {} }, { id: ABS_ID, currentTime: -1 }, { id: ABS_ID, currentTime: 5, duration: 'abc' }, undefined]) {
    const { response, out } = capture();
    await post({ body, user: { id: 7 } }, response);
    assert.equal(out.status, 400);
  }
  assert.deepEqual(reports, []);

  await post({ body: { id: ABS_ID, currentTime: 1e300, duration: 1e300 }, user: { id: 7 } }, capture().response);
  await post({ body: { id: ABS_ID, currentTime: 120.5, duration: 3600 }, user: { id: 7 } }, capture().response);
  // Whole-book position with a single file's duration: keep the position.
  await post({ body: { id: ABS_ID, currentTime: 5000, duration: 900 }, user: { id: 7 } }, capture().response);
  const tenYears = 10 * 365 * 24 * 60 * 60 * 1e7;
  assert.deepEqual(reports, [
    [7, ABS_ID, 'audio', tenYears, tenYears],
    [7, ABS_ID, 'audio', 1_205_000_000, 36_000_000_000],
    [7, ABS_ID, 'audio', 50_000_000_000, 0],
  ]);
});

test('continue listening is built from progress rows and skips Jellyfin song rows', async () => {
  resumeRows = [
    { itemId: SONG_ID, positionTicks: 9e8, durationTicks: 2e9, played: false },
    { itemId: ABS_ID, positionTicks: 2500 * 1e7, durationTicks: 10_000 * 1e7, played: false },
    { itemId: '../evil', positionTicks: 9e8, durationTicks: 2e9, played: false },
  ];
  const { response, out } = capture();
  await handler(books, 'get', '/resume')({ user: { id: 7 } }, response);
  assert.deepEqual(absLookups, [ABS_ID]);
  assert.equal(out.body.length, 1);
  assert.equal(out.body[0].id, ABS_ID);
  assert.equal(out.body[0].progressPct, 25);
  assert.equal(out.body[0].currentTimeSec, 2500);
  assert.equal('chapters' in out.body[0], false);
});

test('continue listening: many half-played songs do not hide a book, loaded books need no lookup, an outage is an error', async () => {
  const book = { itemId: ABS_ID, positionTicks: 2500 * 1e7, durationTicks: 10_000 * 1e7, played: false };
  resumeRows = [...Array.from({ length: 60 }, (_, i) => ({ itemId: String(i).padStart(32, 'a'), positionTicks: 9e8, durationTicks: 2e9, played: false })), book];
  known = [{ id: ABS_ID, title: 'Known', mediaType: 'book', durationSec: 10_000 }];
  absLookups.length = 0;
  const first = capture();
  await handler(books, 'get', '/resume')({ user: { id: 7 } }, first.response);
  assert.deepEqual(first.out.body.map((b: any) => [b.title, b.currentTimeSec]), [['Known', 2500]]);
  assert.deepEqual(absLookups, []);
  assert.ok(resumeLimit >= 100);

  known = []; detailError = new Error('network_error');
  let passed: any;
  await handler(books, 'get', '/resume')({ user: { id: 7 } }, capture().response, (e: any) => { passed = e; });
  assert.equal(passed, detailError);
  // A book that was removed is simply not listed.
  detailError = Object.assign(new Error('gone'), { status: 404 });
  const gone = capture();
  await handler(books, 'get', '/resume')({ user: { id: 7 } }, gone.response);
  assert.deepEqual(gone.out.body, []);
  detailError = undefined;
});

test('a book that ends a second past its listed length is stored as finished', async () => {
  reports.length = 0;
  await handler(books, 'post', '/progress')({ body: { id: ABS_ID, currentTime: 36_001.2, duration: 36_000 }, user: { id: 7 } }, capture().response);
  assert.deepEqual(reports, [[7, ABS_ID, 'audio', 360_012_000_000, 360_012_000_000]]);
});

test('a missing or out-of-range audiobook file is a clean 404 / 416, never an audio-typed error', async () => {
  const file = handler(books, 'get', '/file/:id/:ino');
  streams = [{ status: 404 }];
  let result = capture();
  await file({ params: { id: ABS_ID, ino: '42' }, headers: {} }, result.response, assert.fail);
  assert.equal(result.out.status, 404);
  assert.deepEqual(result.out.body, { error: 'audio_file_missing' });

  streams = [{ status: 500 }, { status: 206, contentRange: 'bytes 0-0/1000' }];
  result = capture();
  await file({ params: { id: ABS_ID, ino: '42' }, headers: { range: 'bytes=5000-' } }, result.response, assert.fail);
  assert.equal(result.out.status, 416);
  assert.equal(result.out.headers.get('content-range'), 'bytes */1000');
  assert.deepEqual(streamCalls.at(-1), { Range: 'bytes=0-0' });

  // A satisfiable range that still fails upstream is an upstream fault, not a 416.
  streams = [{ status: 500 }, { status: 206, contentRange: 'bytes 0-0/1000' }];
  result = capture();
  await file({ params: { id: ABS_ID, ino: '42' }, headers: { range: 'bytes=10-' } }, result.response, assert.fail);
  assert.equal(result.out.status, 502);

  streams = [{ status: 206 }];
  result = capture();
  await file({ params: { id: ABS_ID, ino: '42' }, headers: { range: 'bytes=10-' }, once: () => {} }, result.response, assert.fail);
  assert.equal(result.out.status, 206);
});

test('history beats validate input and only credit time that was actually played', () => {
  const beat = handler(history, 'post', '/beat');
  const send = (body: any) => { const c = capture(); beat({ body, user: { id: 7 } }, c.response); return c.out; };
  const base = { kind: 'music', itemId: SONG_ID, title: 'Song' };

  for (const body of [{ ...base, itemId: { a: 1 } }, { ...base, itemId: 'x'.repeat(129) }, { ...base, title: {} }, { ...base, kind: 'nope' }]) {
    assert.equal(send(body).status, 400);
  }
  assert.deepEqual(historyRuns, []);

  // First beat of an item: nothing has been heard yet, and junk fields are bounded.
  assert.equal(send({ ...base, title: 'T'.repeat(200_000), subtitle: {}, imageUrl: 'javascript:alert(1)', positionSec: 1e300, durationSec: 100, playedSec: 60 }).status, 200);
  let run = historyRuns.at(-1)!;
  assert.match(run.sql, /INSERT INTO play_history/);
  const [, , , , title, subtitle, image, seconds, pos, dur] = run.args;
  assert.equal(title.length, 300);
  assert.equal(subtitle, null);
  assert.equal(image, null);
  assert.equal(seconds, 0);
  assert.equal(pos, 100);
  assert.equal(dur, 100);

  const credited = (body: any, secondsAgo: number) => {
    historyRow = { lastTs: new Date(Date.now() - secondsAgo * 1000).toISOString() };
    send({ ...base, imageUrl: '/api/media/image/x/Primary?tag=1&token=secret', ...body });
    run = historyRuns.at(-1)!;
    assert.match(run.sql, /UPDATE play_history/);
    assert.equal(run.args[6], '/api/media/image/x/Primary?tag=1');
    return run.args[0];
  };
  assert.equal(credited({ playedSec: 20 }, 20), 20);
  assert.equal(credited({ playedSec: 0 }, 45), 0, 'resume after a pause credits nothing');
  assert.equal(credited({ playedSec: 3 }, 45), 3, 'pause flush credits only the played part');
  assert.equal(credited({ playedSec: 3.9 }, 45), 3, 'a beat is never rounded up');
  assert.equal(credited({ playedSec: 1e9 }, 20), 25, 'claims are bounded by wall-clock time');
  assert.equal(credited({ playedSec: 1e9 }, 600), 60);
  assert.equal(credited({ playedSec: -5 }, 20), 0);
  // Older clients send no playedSec: steady beats still count, a long gap is a resume.
  assert.equal(credited({}, 20), 20);
  assert.equal(credited({}, 3600), 0);
});

test.after(() => mock.reset());
