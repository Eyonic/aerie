import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

let failure: any = null;
const removedItems: string[] = [];
const removedSeries: string[] = [];
const lookups: string[] = [];

mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, {
  namedExports: {
    itemDetail: async (id: string) => {
      lookups.push(id);
      if (failure) throw failure;
      return { id, type: 'Movie', name: 'Available' };
    },
    isJellyfinNotFound: (error: any) => error?.kind === 'missing',
  },
});
mock.module(new URL('../src/services/progress.js', import.meta.url).href, {
  namedExports: {
    remove: (_userId: number, itemId: string) => { removedItems.push(itemId); return true; },
    removeSeries: (_userId: number, seriesId: string) => { removedSeries.push(seriesId); return 1; },
  },
});

const reconciliation = await import('../src/services/jellyfin-progress.js');

test.beforeEach(() => {
  failure = null;
  removedItems.length = 0;
  removedSeries.length = 0;
  lookups.length = 0;
});

const GONE = 'a'.repeat(32);
const TEMPORARY = 'b'.repeat(32);

test('continue-watching reconciliation deletes only definitive stale items', async () => {
  failure = { kind: 'missing' };
  assert.equal(await reconciliation.progressItem(7, GONE), null);
  assert.deepEqual(removedItems, [GONE]);

  failure = { kind: 'unavailable' };
  assert.equal(await reconciliation.progressItem(7, TEMPORARY), null);
  assert.deepEqual(removedItems, [GONE]);
});

test('Audiobookshelf progress rows are never looked up in or reconciled against Jellyfin', async () => {
  // Audiobook resume rows share playback_progress (media='audio'). Jellyfin 404s
  // for their ids, which used to delete them whenever the Music page loaded.
  failure = { kind: 'missing' };
  const foreign = [
    '0b0a7a3e-6d5c-4f4e-9f6a-0c1d2e3f4a5b', // current ABS UUID
    'li_8gch9ve09orgn4fdz8',                 // legacy ABS id
    'abc', '', 'A'.repeat(31), 'a'.repeat(33), 'g'.repeat(32),
  ];
  for (const id of foreign) {
    assert.equal(reconciliation.isJellyfinItemId(id), false, id);
    assert.equal(await reconciliation.progressItem(7, id), null);
    assert.equal(reconciliation.reconcileMissingItem(failure, 7, id), false);
  }
  assert.deepEqual(lookups, []);
  assert.deepEqual(removedItems, []);

  assert.equal(reconciliation.isJellyfinItemId(GONE), true);
  assert.equal(reconciliation.isJellyfinItemId('0123456789ABCDEF0123456789abcdef'), true);
  assert.equal(reconciliation.reconcileMissingItem(failure, 7, GONE), true);
  assert.equal(reconciliation.reconcileMissingItem({ kind: 'unavailable' }, 7, TEMPORARY), false);
  assert.deepEqual(removedItems, [GONE]);
});

test('a missing series clears its stale child progress, not transient outages', () => {
  assert.equal(reconciliation.reconcileMissingSeries({ kind: 'unavailable' }, 7, 'series-1'), false);
  assert.deepEqual(removedSeries, []);
  assert.equal(reconciliation.reconcileMissingSeries({ kind: 'missing' }, 7, 'series-1'), true);
  assert.deepEqual(removedSeries, ['series-1']);
});

test.after(() => mock.reset());
