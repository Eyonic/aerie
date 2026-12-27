import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { OutboundHttpError } from '../src/services/outbound-http.js';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

// Weekly auto-requests per kind (3 movies, 1 series, 3 artists, 5 audiobooks)
// over a real SQLite audit log and catalogue; the services they call are fakes.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`PRAGMA foreign_keys = ON;
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, features TEXT NOT NULL DEFAULT '{}', disabled_at TEXT);
  CREATE TABLE audit (id INTEGER PRIMARY KEY, ts TEXT NOT NULL DEFAULT (datetime('now')), user_id INTEGER, username TEXT, action TEXT, target TEXT, ip TEXT, meta TEXT);
  CREATE TABLE play_history (user_id INTEGER, kind TEXT, item_id TEXT, day TEXT, title TEXT, subtitle TEXT, seconds INTEGER);
  INSERT INTO users (id, username, features) VALUES (1, 'ann', '{}'), (2, 'bob', '{"music":false,"audiobooks":false}');
  INSERT INTO play_history VALUES (1,'movie','m1','2026-10-01','Watched movie',NULL,4000), (1,'music','t1','2026-10-01','Song','Favourite artist',900),
    (1,'audiobook','abs-1','2026-10-01','Enchanter 6','Jack Bryce',20000), (2,'movie','m1','2026-10-01','Watched movie',NULL,4000);`);
AERIE_MIGRATIONS.find(m => m.version === 14)!.up({ exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn } as any);
const notes: string[] = [];
process.env.AUTO_REQUEST_BOOK_EXCLUDE = 'zombie, horror';
let saved = '';
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: {
  db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn },
  audit: (userId: number, username: string, action: string, target?: string, _ip?: string, meta?: any) =>
    sqlite.prepare('INSERT INTO audit (user_id, username, action, target, meta) VALUES (?,?,?,?,?)').run(userId, username, action, target ?? null, meta ? JSON.stringify(meta) : null),
  notify: (_u: number, _t: string, body: string) => { notes.push(body); },
  getSetting: (k: string, d = '') => (k === 'autorequest.suggestions.1' && saved) || d, setSetting: () => {},
} });
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, { namedExports: { findUserById: (id: number) => ({ id }), rowToUser: (r: any) => r } });
mock.module(new URL('../src/services/policy.js', import.meta.url).href, { namedExports: { aiDecision: () => ({ provider: 'external' }) } });
mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, { namedExports: {
  configured: () => true, itemDetail: async () => ({ genres: ['Drama'] }), listByType: async () => [],
} });
let tmdb = 100;
const seerr: number[] = [];
let listed: any[] = [];
let onRequest: ((id: number) => any) | null = null;
mock.module(new URL('../src/services/jellyseerr.js', import.meta.url).href, { namedExports: {
  configured: () => true, listRequests: async () => listed,
  search: async (title: string) => [{ title, tmdbId: ++tmdb, mediaType: title.startsWith('Show') ? 'tv' : 'movie', status: 1 }],
  requestMedia: async (_type: string, id: number) => { seerr.push(id); return onRequest ? onRequest(id) : { id: 9000 + id }; },
} });
const artistsAdded: string[] = [];
mock.module(new URL('../src/services/lidarr.js', import.meta.url).href, { namedExports: {
  configured: () => true, listArtistNames: async () => [],
  requestArtistByName: async (name: string) => { artistsAdded.push(name); return { ok: true }; },
} });
let bookAi = true;
mock.module(new URL('../src/services/ai.js', import.meta.url).href, { namedExports: {
  available: async () => true,
  instruct: async (system: string) => system.includes('audiobooks')
    ? (bookAi ? JSON.stringify({ picks: [{ id: 'dragon-knight-3', why: 'A standalone you will love.' }] }) : 'not json')
    : JSON.stringify({
      movies: [1, 2, 3, 4, 5].map(i => ({ title: `Movie ${i}` })), tv: [1, 2].map(i => ({ title: `Show ${i}` })),
      artists: [1, 2, 3, 4].map(i => ({ name: `Artist ${i}` })),
    }),
} });
let library: { title: string; series?: string }[] = [];
mock.module(new URL('../src/services/audiobookshelf.js', import.meta.url).href, { namedExports: {
  configured: () => true, itemDetail: async () => ({ series: 'Enchanter #6', genres: ['Fantasy'] }),
  allBooks: async () => library,
} });
const queued: string[] = [];
let queueError: Error | null = null;
const book = (id: string, extra: any = {}) => ({ id, title: id, link: '', categories: ['fantasy'], source: 'feed', postedAt: '2026-10-10T00:00:00.000Z', ...extra });
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: {
  LANGUAGES: new Set(['english', 'dutch']), DEFAULT_TRACKERS: [], requestsConfigured: () => true, indexConfigured: () => false,
  postUrl: (id: string) => id,
  withLibrary: async (items: any[]) => items.map(b => ({ ...b, inLibrary: b.title === 'Owned Already' })),
  fetchDetail: async (id: string) => ({ infoHash: Buffer.from(id).toString('hex').padEnd(40, '0').slice(0, 40), trackers: [] }),
  queue: async (_d: any, title: string) => { queued.push(title); if (queueError) throw queueError; },
} });

const catalog = await import('../src/services/audiobook-catalog.js');
Object.assign(catalog.catalogTuning, { pauseMs: 0, jitterMs: 0 });
catalog.store([
  book('enchanter-7', { title: 'Enchanter 7', author: 'Jack Bryce', postedAt: '2026-10-18T00:00:00.000Z' }),
  book('owned', { title: 'Owned Already', author: 'Jack Bryce' }),
  book('zombie-romance', { title: 'A Zombie Fantasy Romance', author: 'Jack Bryce Jr' }),
  book('horror-cat', { title: 'Some Story', author: 'Jack Bryce', categories: ['horror', 'fantasy'] }),
  book('dragon-knight-3', { title: 'The Dragon Knight', author: 'Someone Else' }),
  book('other-fantasy', { title: 'Other Fantasy', author: 'Nobody' }),
  book('enchanter-7-reupload', { title: 'Enchanter 7', author: 'Jack Bryce', postedAt: '2026-10-01T00:00:00.000Z' }),
  book('enchanter-es', { title: 'Enchanter 7 (Spanish Edition) Libros 1-2', author: 'Jack Bryce', postedAt: '2026-10-19T00:00:00.000Z' }),
  book('enchanter-7-long', { title: 'Enchanter 7: A Fantasy Adventure', author: 'Jack Bryce', postedAt: '2026-10-02T00:00:00.000Z' }),
  book('enchanter-box', { title: 'Enchanter, Books 1-7', author: 'Jack Bryce', postedAt: '2026-10-03T00:00:00.000Z' }),
]);
const auto = await import('../src/services/autorequest.js');
const kinds = (userId: number) => (sqlite.prepare("SELECT json_extract(meta,'$.kind') k FROM audit WHERE user_id=? AND action='auto_requested' ORDER BY id").all(userId) as any[]).map(r => r.k);

test('one scheduled pass picks one of each kind; spacing holds the next pass', async () => {
  const res = await auto.runFor(1);
  assert.deepEqual(res.all.map((r: any) => r.kind), ['movie', 'tv', 'artist', 'audiobook']);
  assert.equal(seerr.length, 2);
  assert.deepEqual(artistsAdded, ['Artist 1']);
  assert.equal(notes.length, 4);
  const again = await auto.runFor(1);
  assert.equal(again.requested, undefined, 'spacing: nothing new straight away');
  assert.deepEqual(kinds(1), ['movie', 'tv', 'artist', 'audiobook']);
});

test('the AI-ranked audiobook pick is requested like a manual request; excluded genres are never picked', async () => {
  const req = sqlite.prepare("SELECT target, meta FROM audit WHERE action='audiobook_requested'").all() as any[];
  assert.equal(req.length, 1);
  const meta = JSON.parse(req[0].meta);
  assert.equal(meta.title, 'The Dragon Knight');
  assert.equal(meta.auto, true);
  assert.deepEqual(queued, ['The Dragon Knight']);
  // Without AI the rule order wins: same author first, newest first; owned, excluded and already-requested skipped.
  bookAi = false;
  library = [1, 2, 3, 4, 5].map(n => ({ title: `Enchanter ${n}` }));
  const { picks } = await (await import('../src/services/autorequest-books.js')).suggestBooks(1, { fresh: true });
  library = [];
  assert.deepEqual(picks.map(p => p.id), ['enchanter-7', 'other-fantasy'], 're-uploads, the same title with a subtitle, a foreign edition and a box set of a followed series are not picks');
  assert.match(picks[0].why, /Jack Bryce/);
  bookAi = true;
});

test('weekly caps per kind: 3 movies, 1 series, 3 artists, 5 audiobooks', async () => {
  for (let i = 0; i < 6; i++) await auto.runFor(1, { manual: true, kinds: ['movie'] });
  for (let i = 0; i < 3; i++) await auto.runFor(1, { manual: true, kinds: ['tv'] });
  const week = auto.weekSummary(1);
  assert.equal(week.movie.thisWeek, 3);
  assert.equal(week.tv.thisWeek, 1);
  assert.deepEqual([week.artist.cap, week.audiobook.cap], [3, 5]);
  const capped = await auto.runFor(1, { manual: true, kinds: ['movie', 'tv'] });
  assert.equal(capped.capped, true);
});

test('members only get kinds their account has access to', async () => {
  const res = await auto.runFor(2);
  assert.deepEqual(res.all.map((r: any) => r.kind), ['movie', 'tv']);
});

test('the rolling week frees the slots again', async () => {
  sqlite.exec("UPDATE audit SET ts = datetime('now','-8 days') WHERE user_id = 1");
  const res = await auto.runFor(1);
  assert.ok(res.all.some((r: any) => r.kind === 'movie'));
});

test('a double tap cannot go over the weekly cap', async () => {
  sqlite.exec("DELETE FROM audit");
  await Promise.all([1, 2, 3].map(() => auto.runFor(1, { manual: true, kinds: ['tv'] })));
  assert.deepEqual(kinds(1), ['tv']);
});

test('nothing new to ask for is not counted as a pick; the next candidate is tried', async () => {
  sqlite.exec("DELETE FROM audit");
  seerr.length = 0;
  onRequest = () => seerr.length === 1 ? { already: true } : { id: 77 };
  const res = await auto.runFor(1, { manual: true, kinds: ['movie'] });
  assert.equal(res.requested.title, 'Movie 2');
  assert.deepEqual(kinds(1), ['movie']);
});

test('Jellyseerr not answering: one try, counted only when the request turns out to exist', async () => {
  sqlite.exec("DELETE FROM audit");
  seerr.length = 0;
  onRequest = () => { throw new OutboundHttpError('timeout'); };
  assert.equal((await auto.runFor(1, { manual: true, kinds: ['movie'] })).requested, undefined);
  assert.equal(seerr.length, 1, 'never the whole list');
  assert.deepEqual(kinds(1), []);
  onRequest = id => { listed = [{ id: 88, mediaType: 'movie', tmdbId: id, title: 'x', createdAt: new Date().toISOString() }]; throw new OutboundHttpError('timeout'); };
  assert.equal((await auto.runFor(1, { manual: true, kinds: ['movie'] })).requested.title, 'Movie 1');
  assert.equal((sqlite.prepare("SELECT target FROM audit WHERE action='auto_requested'").get() as any).target, 'jellyseerr-request:88');
  onRequest = null;
});

test('picks saved days ago skip what the family got or asked for since', async () => {
  sqlite.exec("DELETE FROM audit");
  seerr.length = 0;
  listed = [{ id: 1, mediaType: 'movie', tmdbId: 501, title: 'Movie 1' }];
  saved = JSON.stringify({ at: Date.now() - 3600_000, value: { tv: [], artists: [],
    movies: [{ tmdbId: 501, mediaType: 'movie', title: 'Movie 1', why: '' }, { tmdbId: 502, mediaType: 'movie', title: 'Movie 2', why: '' }] } });
  const res = await auto.runFor(1, { manual: true, kinds: ['movie'] });
  assert.equal(res.requested.title, 'Movie 2');
  assert.deepEqual(seerr, [502]);
  listed = [];
  saved = '';
});

test('series titles are read the way ABB and Audiobookshelf write them', async () => {
  const { seriesPosition } = await import('../src/services/autorequest-books.js');
  const cases: [string, any][] = [
    ['Culmination (Battle Mage Farmer #9)', { series: 'battle mage farmer', n: 9 }],
    ['This Inevitable Ruin: Dungeon Crawler Carl, Book 7', { series: 'dungeon crawler carl', n: 7 }],
    ["A Hero's Return, Book Two", { series: 'a heros return', n: 2 }],
    ['Time Core #1', { series: 'time core', n: 1 }],
    ['Lady of Fire: The Wandering Inn, Book 17', { series: 'wandering inn', n: 17 }],
    ['Enchanter 7', { series: 'enchanter', n: 7, weak: true }],
    ['Battle Mage Farmer [05] Transformation', { series: 'battle mage farmer', n: 5 }],
    ['Dungeon Explorers 3 - A Dungeon Academy LitRPG', { series: 'dungeon explorers', n: 3 }],
    ['Seth Ring - Iron Tyrant 03 - Healing Skies', { series: 'iron tyrant', n: 3 }],
    ['Nine Rivers Sect A LitRPG Adventure (The Undying Immortal System, Book 3)', { series: 'undying immortal system', n: 3 }],
    ['Conservation: A Fantasy LitRPG Adventure (Battle Mage Farmer, Book 8)', { series: 'battle mage farmer', n: 8 }],
    ["Iron Tyrant Book 2 - Crow's Fortune - Seth Ring", { series: 'iron tyrant', n: 2 }],
    ['The Exlian Syndrome Book 1 - Advent', { series: 'exlian syndrome', n: 1 }],
    ['Mushoku Tensei - Redundant Reincarnation v03', { series: 'mushoku tensei redundant reincarnation', n: 3 }],
    ['Enchanter 7: A Fantasy Adventure', { series: 'enchanter', n: 7, weak: true }],
    ['Defiance of the Fall 3 (chapterized)', { series: 'defiance of the fall', n: 3, weak: true }],
    ['Dune', null],
    ['Fahrenheit 451', null],
  ];
  for (const [title, want] of cases) assert.deepEqual(seriesPosition(title), want, title);
});

test('a later book in a series is replaced by the first one missing; without it the series is skipped', async () => {
  const books = await import('../src/services/autorequest-books.js');
  sqlite.exec("DELETE FROM abb_books; DELETE FROM audit WHERE action='audiobook_requested';");
  sqlite.exec("DELETE FROM play_history WHERE kind='audiobook'; INSERT INTO play_history VALUES (1,'audiobook','abs-9','2026-10-01','Some Book','Seth Ring',20000);");
  catalog.store([
    book('bmf-5', { title: 'Harvest (Battle Mage Farmer #5)', author: 'Seth Ring', postedAt: '2026-10-18T00:00:00.000Z' }),
    book('bmf-3', { title: 'Sowing (Battle Mage Farmer #3)', author: 'Seth Ring', postedAt: '2025-01-01T00:00:00.000Z' }),
    book('bmf-1', { title: 'Seeds (Battle Mage Farmer #1)', author: 'Seth Ring', postedAt: '2024-01-01T00:00:00.000Z' }),
    book('other-4', { title: 'Lost Tales, Book 4', author: 'Seth Ring', postedAt: '2026-10-17T00:00:00.000Z' }),
  ]);
  bookAi = false;
  // Library has books 1, 2 and 4 of Battle Mage Farmer, nothing of Lost Tales.
  library = [{ title: '01 Seeds', series: 'Battle Mage Farmer' }, { title: 'Roots', series: 'Battle Mage Farmer #2' }, { title: 'Battle Mage Farmer, Book 4' },
    { title: 'Seth Ring - Iron Tyrant 03 - Healing Skies' }];
  catalog.store([book('it-3', { title: 'Healing Skies (Iron Tyrant #3)', author: 'Seth Ring', postedAt: '2026-10-16T00:00:00.000Z' }),
    book('coll', { title: 'Seth Ring Collection 2', author: 'Seth Ring', postedAt: '2026-10-16T00:00:00.000Z' }),
    book('de-2', { title: 'Dungeon Explorers 2', author: 'Seth Ring', postedAt: '2026-10-15T00:00:00.000Z' }),
    book('de-1', { title: 'Dungeon Explorers - A Dungeon Academy LitRPG', author: 'Seth Ring', postedAt: '2026-01-15T00:00:00.000Z' })]);
  const { picks } = await books.suggestBooks(1, { fresh: true });
  const ids = picks.map(p => p.id);
  assert.equal(ids[0], 'bmf-3', 'book 5 becomes the missing book 3');
  assert.ok(!ids.includes('bmf-5'));
  assert.ok(!ids.includes('other-4'), 'Lost Tales book 1 is not in the catalogue: skip, never start at book 4');
  assert.match(picks[0].why, /Book 3 comes before/);
  assert.ok(!ids.includes('it-3'), 'already in the library under another title');
  assert.ok(!ids.includes('coll'), 'collections are never auto-picked');
  assert.ok(ids.includes('de-1') && !ids.includes('de-2'), 'a bare "2" also needs book 1, which may be unnumbered');
  bookAi = true;
});

test('the download service not answering stops the audiobook pass, a refusal tries the next book', async () => {
  const books = await import('../src/services/autorequest-books.js');
  sqlite.exec("DELETE FROM audit");
  queued.length = 0;
  queueError = new OutboundHttpError('timeout');
  assert.equal(await books.requestBookFor(1, 'ann'), null);
  assert.equal(queued.length, 1);
  queued.length = 0;
  queueError = new OutboundHttpError('upstream_status', 500);
  assert.equal(await books.requestBookFor(1, 'ann'), null);
  assert.ok(queued.length > 1);
  queueError = null;
});
