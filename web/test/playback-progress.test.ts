import { describe, expect, it, vi } from 'vitest';
import { freshResumeItem, patchPlaybackProgress, patchResumeRail, withPlaybackProgress } from '../src/lib/playback-progress';
import { episodeResumeSeconds } from '../src/lib/cast-episode';
import type { MediaItem } from '../src/lib/model';

const HOUR = 3600 * 1e7;
const movie = (id: string, extra: Partial<MediaItem> = {}): MediaItem => ({ id, type: 'Movie', name: id, runtimeTicks: 2 * HOUR, ...extra });

describe('withPlaybackProgress', () => {
  it('patches the closed title so the next play resumes and the label reads Resume', () => {
    const patched = withPlaybackProgress(movie('a'), { itemId: 'a', positionTicks: HOUR, runtimeTicks: 2 * HOUR });
    expect(patched.positionTicks).toBe(HOUR);
    expect(patched.progressPct).toBe(50);
    expect(patched.played).toBe(false);
    expect(episodeResumeSeconds(patched)).toBe(3600);
  });

  it('marks a title finished at the server 95% boundary and leaves other items untouched', () => {
    const done = withPlaybackProgress(movie('a'), { itemId: 'a', positionTicks: 1.95 * HOUR, runtimeTicks: 2 * HOUR });
    expect(done.played).toBe(true);
    expect(done.progressPct).toBe(100);
    const other = movie('b');
    expect(withPlaybackProgress(other, { itemId: 'a', positionTicks: HOUR, runtimeTicks: 2 * HOUR })).toBe(other);
    expect(withPlaybackProgress(other, undefined)).toBe(other);
  });

  it('keeps list identity when the item is absent', () => {
    const list = [movie('a'), movie('b')];
    expect(patchPlaybackProgress(list, { itemId: 'zzz', positionTicks: 1, runtimeTicks: 2 })).toBe(list);
    expect(patchPlaybackProgress(list, { itemId: 'b', positionTicks: HOUR, runtimeTicks: 2 * HOUR })[1].positionTicks).toBe(HOUR);
  });
});

describe('patchResumeRail', () => {
  it('moves an in-progress title to the front, adds a new one and drops a finished one', () => {
    const rail = [movie('a', { positionTicks: 5e8 }), movie('b', { positionTicks: 6e8 })];
    expect(patchResumeRail(rail, null, { itemId: 'b', positionTicks: HOUR, runtimeTicks: 2 * HOUR }).map(i => i.id)).toEqual(['b', 'a']);
    expect(patchResumeRail(rail, movie('c'), { itemId: 'c', positionTicks: HOUR, runtimeTicks: 2 * HOUR }).map(i => i.id)).toEqual(['c', 'a', 'b']);
    expect(patchResumeRail(rail, null, { itemId: 'a', positionTicks: 1.99 * HOUR, runtimeTicks: 2 * HOUR }).map(i => i.id)).toEqual(['b']);
    expect(patchResumeRail(rail, movie('c'), undefined)).toBe(rail);
  });
});

describe('freshResumeItem', () => {
  it('replaces a stale passed position with the saved server position', async () => {
    const stale = movie('a', { positionTicks: 0 });
    const fresh = await freshResumeItem(stale, async () => movie('a', { positionTicks: HOUR }));
    expect(episodeResumeSeconds(fresh)).toBe(3600);
    expect(fresh.name).toBe('a');
  });

  it('honours a server position of zero (progress was cleared elsewhere)', async () => {
    const fresh = await freshResumeItem(movie('a', { positionTicks: HOUR }), async () => movie('a', { positionTicks: 0 }));
    expect(episodeResumeSeconds(fresh)).toBe(0);
    // A response without a position (old server) must not wipe the passed one.
    const item = movie('a', { positionTicks: HOUR });
    expect(await freshResumeItem(item, async () => movie('a'))).toBe(item);
  });

  it('falls back to the passed item when the lookup fails, mismatches or is too slow', async () => {
    const item = movie('a', { positionTicks: HOUR });
    expect(await freshResumeItem(item, async () => { throw new Error('offline'); })).toBe(item);
    expect(await freshResumeItem(item, async () => movie('other', { positionTicks: 5 }))).toBe(item);
    vi.useFakeTimers();
    try {
      const pending = freshResumeItem(item, () => new Promise(() => {}), 1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await pending).toBe(item);
    } finally { vi.useRealTimers(); }
  });
});
