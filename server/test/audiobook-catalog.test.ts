import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

// Real migration + real SQLite; the network side (audiobookbay.ts) is faked so
// the test can take AudioBook Bay "down" and check the catalogue still serves.
const sqlite = new DatabaseSync(':memory:');
sqlite.exec('PRAGMA foreign_keys = ON; CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
AERIE_MIGRATIONS.find(m => m.version === 14)!.up({ exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn } as any);
const settings = new Map<string, string>();
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: {
  db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn },
  getSetting: (k: string, d = '') => settings.get(k) ?? d,
  setSetting: (k: string, v: string) => { settings.set(k, v); },
} });

let siteUp = true;
const book = (id: string, extra: any = {}) => ({ id, title: `Book ${id}`, link: '', categories: [], source: 'feed', ...extra });
const feedPages: any[][] = [
  [book('enchanter-7', { author: 'Jack Bryce', categories: ['Fantasy', 'LitRPG', 'English', 'Adults', 'Prequel'], language: 'English', postedAt: '2026-10-18T10:00:00.000Z' }),
   book('de-heks', { title: 'De Heks', categories: ['Horror'], language: 'Dutch', postedAt: '2026-10-17T10:00:00.000Z' })],
  [book('old-one', { categories: ['Science Fiction'], postedAt: '2026-01-01T00:00:00.000Z' })],
];
const fetched: string[] = [];
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: {
  LANGUAGES: new Set(['english', 'dutch']),
  DEFAULT_TRACKERS: ['udp://t/announce'],
  requestsConfigured: () => true,
  indexConfigured: () => true,
  postUrl: (id: string) => `https://abb.test/abss/${id}/`,
  withLibrary: async (items: any[]) => items.map(b => ({ ...b, inLibrary: b.title === 'De Heks' })),
  feedPage: async (page: number) => { if (!siteUp) throw new Error('down'); return feedPages[page - 1] || []; },
  siteSearch: async (q: string) => { if (!siteUp) throw new Error('down'); return q === 'wizard' ? [book('wizard-1', { title: 'The Wizard', source: 'search', size: '1 GB' })] : []; },
  indexAll: async () => [
    { id: `hash-${'c'.repeat(40)}`, title: 'Indexed Only', link: '', categories: ['litrpg'], source: 'index', infoHash: 'c'.repeat(40), trackers: ['udp://idx/announce'] },
    { id: `hash-${'a'.repeat(40)}`, title: 'Enchanter 7', link: '', categories: ['humor', 'violence'], source: 'index', infoHash: 'a'.repeat(40) },
  ],
  fetchDetail: async (id: string) => {
    fetched.push(id);
    if (!siteUp) throw new Error('down');
    return { infoHash: (id === 'enchanter-7' ? 'a' : id === 'de-heks' ? 'b' : 'd').repeat(40), trackers: ['udp://live/announce'], size: '500 MB' };
  },
} });

const catalog = await import('../src/services/audiobook-catalog.js');
catalog.catalogTuning.pauseMs = 0;
catalog.catalogTuning.jitterMs = 0;

test('a sync fills the catalogue from the feed and the index, without duplicates', async () => {
  await catalog.syncCatalog({ force: true });
  const all = await catalog.browse({ limit: 96 });
  assert.deepEqual(all.items.map(b => b.id).sort(), ['de-heks', 'enchanter-7', `hash-${'c'.repeat(40)}`, 'old-one'],
    'the index copy of Enchanter 7 folds into its post once the hash is known');
  const ench = all.items.find(b => b.id === 'enchanter-7')!;
  assert.deepEqual(ench.categories, ['fantasy', 'humor', 'litrpg'], 'only real ABB categories (no language, age or post tags); the index genre is kept');
  assert.equal(all.live, true);
  assert.ok(settings.get('abb.backfilled'));
});

test('browse filters by category and language and sorts', async () => {
  const lit = await catalog.browse({ category: 'litrpg', sort: 'title' });
  assert.deepEqual(lit.items.map(b => b.title), ['Book enchanter-7', 'Indexed Only']);
  const sf = await catalog.browse({ category: 'sci-fi' });
  assert.deepEqual(sf.items.map(b => b.id), ['old-one'], 'Sci-Fi / Science Fiction are one category');
  const dutch = await catalog.browse({ language: 'Dutch' });
  assert.deepEqual(dutch.items.map(b => b.title), ['De Heks']);
  assert.equal(dutch.items[0].inLibrary, true);
  const english = await catalog.browse({ language: 'English' });
  assert.equal(english.items.some(b => b.id === `hash-${'c'.repeat(40)}`), true, 'index rows without a language count as English');
  const newest = await catalog.browse({ sort: 'new' });
  assert.equal(newest.items[0].id, 'enchanter-7');
  assert.ok(lit.categories.find(c => c.name === 'litrpg')!.count >= 2);
});

test('search keeps live results and still answers from the catalogue when the site is down', async () => {
  const live = await catalog.search('wizard');
  assert.deepEqual(live.map(b => b.id), ['wizard-1']);
  siteUp = false;
  const offline = await catalog.search('wizard');
  assert.deepEqual(offline.map(b => b.id), ['wizard-1'], 'the earlier live result was kept');
  const byAuthor = await catalog.search('bryce');
  assert.deepEqual(byAuthor.map(b => b.id), ['enchanter-7']);
  siteUp = true;
});

test('requests resolve from the stored hash when the site is down', async () => {
  siteUp = false;
  const d = await catalog.detail('enchanter-7');
  assert.equal(d.infoHash, 'a'.repeat(40));
  assert.deepEqual(d.trackers, ['udp://live/announce']);
  const idx = await catalog.detail(`hash-${'c'.repeat(40)}`);
  assert.deepEqual(idx.trackers, ['udp://idx/announce']);
  await assert.rejects(catalog.detail('never-seen'));
  siteUp = true;
});

test('a failed feed poll keeps the catalogue and reports it as not live', async () => {
  siteUp = false;
  settings.set('abb.feedSyncedAt', new Date(Date.now() - 3 * 3600_000).toISOString());
  await catalog.syncCatalog({ force: true });
  const s = await catalog.status();
  assert.equal(s.online, true);
  assert.equal(s.live, false);
  assert.equal(s.catalogSize, 5);
  siteUp = true;
});

test('a failed check right after a good one already shows as not live; a settings change checks again at once', async () => {
  siteUp = false;
  settings.set('abb.feedSyncedAt', new Date(Date.now() - 10 * 60_000).toISOString());
  await catalog.syncCatalog({ force: true });
  assert.equal((await catalog.browse({ limit: 1 })).live, false);
  siteUp = true;
  catalog.checkSoon();
  await catalog.syncCatalog();
  const after = await catalog.browse({ limit: 1 });
  assert.equal(after.live, true);
  assert.ok(after.checkedAt);
});

test('a book\'s series comes from the catalogue in reading order, one upload per book', async () => {
  const bmf = (id: string, title: string, extra: any = {}) => book(id, { title, author: 'Seth Ring', source: 'index', ...extra });
  catalog.store([
    bmf('bmf-9', 'Culmination (Battle Mage Farmer #9)'),
    bmf('bmf-7', 'Separation: Battle Mage Farmer, Book 7'),
    bmf('bmf-5', 'Battle Mage Farmer [05] Transformation'),
    bmf('bmf-2', 'Germination,  Battle Mage Farmer Book 2'),
    bmf('bmf-2b', 'Germination: Battle Mage Farmer, Book 2 (retail)'),
    bmf('bmf-1', 'Battle Mage Farmer Book 1 - Domestication'),
    bmf('bmf-box', 'Battle Mage Farmer, Books 1-5'),
    bmf('bmf-de', 'Germination (Battle Mage Farmer #2)', { language: 'German' }),
    book('other-bmf', { title: 'Battle Mage Farmer 3', author: 'Someone Else', source: 'index' }),
    bmf('ring-solo', 'A Standalone Tale'),
  ]);
  const view = (await catalog.seriesOf('bmf-7'))!;
  assert.equal(view.series, 'Battle Mage Farmer');
  assert.deepEqual(view.books.map(b => [b.n, b.id]), [[1, 'bmf-1'], [2, 'bmf-2'], [5, 'bmf-5'], [7, 'bmf-7'], [9, 'bmf-9']],
    'other authors and other languages stay out');
  assert.equal(view.books.find(b => b.n === 2)!.uploads, 2);
  assert.deepEqual(view.collections.map(b => b.id), ['bmf-box']);
  assert.equal((await catalog.seriesOf('bmf-2b'))!.books.find(b => b.n === 2)!.id, 'bmf-2b', 'the opened upload represents its number');

  const solo = (await catalog.seriesOf('ring-solo'))!;
  assert.equal(solo.series, undefined);
  assert.ok(solo.books.length >= 6 && solo.books.every(b => b.author === 'Seth Ring' && b.id !== 'ring-solo'), 'no series: the author\'s other books');
  assert.equal(await catalog.seriesOf('nope'), null);
});

test('a title that folds its own name into the series still finds the whole series', async () => {
  catalog.store([
    book('bmf-6d', { title: 'Preservation [Dramatized Adaptation] Battle Mage Farmer 6', author: 'Seth Ring', source: 'index' }),
    book('bmf-4', { title: 'Fermentation, Battle Mage Farmer Book 4', author: 'Seth Ring', source: 'index' }),
  ]);
  const view = (await catalog.seriesOf('bmf-6d'))!;
  assert.equal(view.series, 'Battle Mage Farmer');
  assert.deepEqual(view.books.map(b => b.n), [1, 2, 4, 5, 6, 7, 9]);
});

test('an upload named just like the series counts as book 1', async () => {
  catalog.store([
    book('ph-1', { title: 'The Primal Hunter 1', author: 'Zogarth', source: 'index' }),
    book('ph-2', { title: 'The Primal Hunter 2', author: 'Zogarth', source: 'index' }),
    book('ph-bare', { title: 'The Primal Hunter', author: 'Zogarth', source: 'index' }),
  ]);
  const view = (await catalog.seriesOf('ph-2'))!;
  assert.deepEqual(view.books.map(b => [b.n, b.uploads]), [[1, 2], [2, 1]]);
});
