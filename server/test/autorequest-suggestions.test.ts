import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

let calls: any[][] = [];
let reply = async () => JSON.stringify({
  movies: [{ title: 'Unknown movie' }, { title: 'Pending movie' }, { title: 'Unknown movie' }],
  tv: [{ title: 'New show' }], artists: [{ name: 'New artist' }],
});
const searches: string[] = [];
const settings = new Map<string, string>();
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: {
  db: { prepare: (sql: string) => ({ all: (id: number) => id === 99 ? []
    : sql.includes("kind='music'") ? [{ artist: 'Favourite artist' }]
      : [{ itemId: 'watched', title: 'Watched movie', kind: 'movie', s: 100 }] }) },
  audit: () => {}, notify: () => {},
  getSetting: (k: string, d = '') => settings.get(k) ?? d,
  setSetting: (k: string, v: string) => { settings.set(k, v); },
} });
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, { namedExports: {
  findUserById: (id: number) => ({ id }), rowToUser: (row: any) => row,
} });
mock.module(new URL('../src/services/policy.js', import.meta.url).href, { namedExports: {
  aiDecision: () => ({ provider: 'external' }),
} });
mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, { namedExports: {
  configured: () => true, itemDetail: async () => ({ genres: ['Adventure'] }),
  // Includes short titles that used to veto any suggestion merely containing them.
  listByType: async (type: string) => [
    ...Array.from({ length: 250 }, (_, i) => ({ name: `${type} owned ${i}` })),
    ...(type === 'Movie' ? [{ name: 'Ted' }, { name: 'F1' }] : [{ name: 'You' }]),
  ],
} });
mock.module(new URL('../src/services/jellyseerr.js', import.meta.url).href, { namedExports: {
  configured: () => true,
  listRequests: async () => Array.from({ length: 25 }, (_, i) => ({ title: `Requested ${i}` })),
  search: async (title: string) => {
    searches.push(title);
    // All lookups must start before any finishes (no per-category serial wait).
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(searches.length >= 4);
    const ids: Record<string, number> = { 'Unknown movie': 10, 'New show': 30, 'Pending movie': 20, 'Haunted Mansion': 40, 'Deleted movie': 50,
      'Owned movie': 60, 'Thank You for Smoking': 70, 'Second round movie': 80 };
    const status: Record<string, number> = { 'Pending movie': 2, 'Deleted movie': 7, 'Owned movie': 5 };
    const tv = title === 'New show' || title === 'Thank You for Smoking';
    return [{ title, tmdbId: ids[title] ?? 1000 + [...title].reduce((sum, ch) => sum * 31 % 100_000 + ch.charCodeAt(0), 0), mediaType: tv ? 'tv' : 'movie', status: status[title] ?? 1 }];
  },
} });
mock.module(new URL('../src/services/lidarr.js', import.meta.url).href, { namedExports: {
  configured: () => true, listArtistNames: async () => ['Already owned artist'],
} });
mock.module(new URL('../src/services/autorequest-books.js', import.meta.url).href, { namedExports: {
  requestBookFor: async () => null, bookTaste: async () => null,
} });
mock.module(new URL('../src/services/ai.js', import.meta.url).href, { namedExports: {
  available: async () => true,
  instruct: async (...args: any[]) => { calls.push(args); return reply(); },
} });
const { suggest } = await import('../src/services/autorequest.js');

test('requestable unknown titles survive validation, pending titles and duplicates do not', async () => {
  const result = await suggest(1);
  assert.deepEqual(result.movies.map(item => item.tmdbId), [10]);
  assert.deepEqual(result.tv.map(item => item.tmdbId), [30]);
  assert.equal(result.artists.length, 1);
  assert.match(calls[0][1], /Already owned artist/);
  // The whole owned catalogue reaches the model, not an arbitrary first hundred.
  assert.match(calls[0][1], /Movie owned 249/);
  assert.match(calls[0][1], /Series owned 249/);
  const options = calls[0][3];
  assert.equal(options.provider, 'external');
  assert.equal(options.thinking, false);
  assert.equal(options.json, true);
  assert.equal(options.maxTokens, 2400);
  assert.ok(options.signal instanceof AbortSignal);
  // Too few picks survived, so one corrective round names what was already owned.
  assert.equal(calls.length, 2);
  assert.match(calls[1][1], /from your previous answer \(do not repeat\): Pending movie/);
  assert.equal(calls[0][3].signal, calls[1][3].signal);
});

test('short library titles do not veto unrelated suggestions; deleted media is requestable', async () => {
  calls = [];
  reply = async () => JSON.stringify({
    movies: [{ title: 'Haunted Mansion' }, { title: 'Deleted movie' }, { title: 'Owned movie' }, { title: 'Ted' }],
    tv: [{ title: 'Thank You for Smoking' }],
  });
  const result = await suggest(5);
  // "Ted" (owned) is dropped; "Haunted" and "Thank You…" no longer match "Ted"/"You".
  assert.deepEqual(result.movies.map(item => item.tmdbId).sort(), [40, 50]);
  assert.deepEqual(result.tv.map(item => item.tmdbId), [70]);
});

test('a second round fills the rail when the first answer was mostly owned', async () => {
  calls = [];
  let round = 0;
  reply = async () => JSON.stringify(round++ === 0
    ? { movies: [{ title: 'Owned movie' }, { title: 'Pending movie' }] }
    : { movies: [{ title: 'Second round movie' }] });
  const result = await suggest(6);
  assert.deepEqual(result.movies.map(item => item.tmdbId), [80]);
  assert.match(calls[1][1], /Owned movie; Pending movie/);
});

test('an answer that is entirely owned explains itself and is not re-asked on every load', async () => {
  calls = [];
  reply = async () => JSON.stringify({ movies: [{ title: 'Owned movie' }] });
  const first = await suggest(7);
  assert.equal(first.reason, 'all owned');
  assert.equal(calls.length, 2);
  await suggest(7);
  assert.equal(calls.length, 2);
});

test('overlapping loads share work per account and successful results are cached', async () => {
  calls = [];
  reply = async () => JSON.stringify({
    movies: Array.from({ length: 6 }, (_, i) => ({ title: `Fresh movie ${i}` })),
    artists: [{ name: 'A1' }, { name: 'A2' }, { name: 'A3' }],
  });
  const [a, b] = await Promise.all([suggest(2), suggest(2)]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 1);
  await suggest(2);
  assert.equal(calls.length, 1);
  await suggest(3);
  assert.equal(calls.length, 2);
});

test('invalid AI output is retried within one deadline and failures can be retried', async () => {
  calls = [];
  reply = async () => 'not JSON';
  assert.equal((await suggest(4)).reason, 'recommendations unavailable');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][3].signal, calls[1][3].signal);
  reply = async () => JSON.stringify({ artists: [{ name: 'Recovered artist' }] });
  assert.equal((await suggest(4)).artists[0].name, 'Recovered artist');
  // One recovered pick is not enough for the rail, so a single corrective round follows.
  assert.equal(calls.length, 4);
});

test('members without history get an explanation without calling AI', async () => {
  calls = [];
  assert.equal((await suggest(99)).reason, 'no history yet');
  assert.equal(calls.length, 0);
});

test('picks are saved: a repeat visit costs no AI call, an old set is served at once and rebuilt behind it', async () => {
  reply = async () => JSON.stringify({ movies: [{ title: 'Cache movie' }], tv: [], artists: [{ name: 'Cache artist' }] });
  const first = await suggest(42);
  const afterFirst = calls.length;
  assert.ok(first.movies.length + first.artists.length > 0);
  assert.ok(settings.get('autorequest.suggestions.42'), 'stored in the database');
  const again = await suggest(42);
  assert.equal(calls.length, afterFirst, 'no new AI call');
  const same = (a: unknown, b: unknown) => assert.equal(JSON.stringify(a), JSON.stringify(b));
  same(again, first);
  // Seven hours later: still answered immediately from the saved set...
  const saved = JSON.parse(settings.get('autorequest.suggestions.42')!);
  settings.set('autorequest.suggestions.42', JSON.stringify({ ...saved, at: Date.now() - 7 * 3600_000 }));
  const stale = await suggest(42);
  same(stale, first);
  // ...while a fresh set is built in the background.
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(calls.length > afterFirst, 'background rebuild asked the AI again');
  assert.ok(JSON.parse(settings.get('autorequest.suggestions.42')!).at > Date.now() - 60_000, 'saved set refreshed');
});

test('recommendation calls ask for the quick model', async () => {
  const last = calls.at(-1)!;
  assert.equal(last[3]?.fast, true);
});
