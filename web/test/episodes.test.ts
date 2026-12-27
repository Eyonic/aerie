import { describe, expect, it } from 'vitest';
import type { MediaItem } from '../src/lib/model';
import { episodeCode, episodeNeighbors, episodeNumberLabel, episodeRange, episodeWatched, orderEpisodes, seasonForFocus, upNextEpisode } from '../src/lib/episodes';

const episode = (id: string, seasonNumber?: number, episodeNumber?: number, name = id): MediaItem => ({
  id, type: 'Episode', name, seasonNumber, episodeNumber,
});

describe('episode navigation', () => {
  it('orders episodes by season and episode while retaining specials', () => {
    const items = [episode('s2e1', 2, 1), episode('s1e2', 1, 2), episode('special', 0, 1), episode('s1e1', 1, 1)];
    expect(orderEpisodes(items).map(item => item.id)).toEqual(['special', 's1e1', 's1e2', 's2e1']);
  });

  it('navigates across season boundaries', () => {
    const queue = [episode('s1e1', 1, 1), episode('s2e1', 2, 1), episode('s1e2', 1, 2)];
    expect(episodeNeighbors(queue, 's1e2')).toEqual({ previous: queue[0], next: queue[1] });
  });

  it('keeps backend order when episode numbers are unavailable and labels numbered episodes clearly', () => {
    expect(orderEpisodes([episode('b'), episode('a')]).map(item => item.id)).toEqual(['b', 'a']);
    expect(episodeNumberLabel(episode('id', 3, 7, 'A title'))).toBe('S3E7 · A title');
  });
});

describe('episode labels and deep-link focus', () => {
  it('shows a multi-episode file as a range', () => {
    expect(episodeRange({ ...episode('a', 2, 5), episodeNumberEnd: 6 })).toBe('5–6');
    expect(episodeCode({ ...episode('a', 2, 5), episodeNumberEnd: 6 })).toBe('S2E5–E6');
    expect(episodeRange({ ...episode('a', 2, 5), episodeNumberEnd: 5 })).toBe('5');
    expect(episodeCode(episode('a', 2, 5))).toBe('S2E5');
    expect(episodeCode(episode('a'))).toBe('');
  });

  it('treats played / ≥99% as watched', () => {
    expect(episodeWatched({ ...episode('a', 1, 1), played: true })).toBe(true);
    expect(episodeWatched({ ...episode('a', 1, 1), progressPct: 99 })).toBe(true);
    expect(episodeWatched({ ...episode('a', 1, 1), progressPct: 42, playedPct: 42, played: false })).toBe(false);
  });

  it('finds the linked season by id first, then by number on either field', () => {
    // Jellyfin keeps a Season's index in IndexNumber, which mapItem exposes as episodeNumber.
    const season = (id: string, index: number): MediaItem => ({ id, type: 'Season', name: `Season ${index}`, episodeNumber: index });
    const seasons = [season('s1', 1), season('s2', 2), season('s3', 3)];
    expect(seasonForFocus(seasons, { seasonId: 's3', seasonNumber: 1 })?.id).toBe('s3');
    expect(seasonForFocus(seasons, { seasonId: 'gone', seasonNumber: 2 })?.id).toBe('s2');
    expect(seasonForFocus(seasons, { seasonNumber: 2 })?.id).toBe('s2');
    expect(seasonForFocus([{ id: 'x', type: 'Season', name: 'S', seasonNumber: 4 }], { seasonNumber: 4 })?.id).toBe('x');
    expect(seasonForFocus(seasons, { seasonNumber: 9 })).toBeUndefined();
    // Flat library: the "seasons" are episodes — never match an episode number as a season.
    expect(seasonForFocus([episode('e2', 1, 2)], { seasonNumber: 2 })).toBeUndefined();
  });
});

describe('up next', () => {
  const ep = (season: number, number: number, progressPct = 0): MediaItem => ({ ...episode(`s${season}e${number}`, season, number), progressPct });
  it('continues at the furthest started episode and ignores specials', () => {
    expect(upNextEpisode([ep(0, 1), ep(1, 1), ep(1, 2)])?.id).toBe('s1e1');
    expect(upNextEpisode([ep(0, 1), ep(1, 1, 100), ep(1, 2, 100), ep(2, 1)])?.id).toBe('s2e1');
    expect(upNextEpisode([ep(1, 1), ep(1, 2, 100), ep(1, 3, 40), ep(1, 4)])?.id).toBe('s1e3');
    expect(upNextEpisode([ep(1, 1), ep(1, 2, 100)])?.id).toBe('s1e1');
    expect(upNextEpisode([ep(0, 1), ep(1, 1, 100)])).toBeNull();
  });
});
