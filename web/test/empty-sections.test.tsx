// @vitest-environment jsdom
// Empty things are gone, but something that failed to load says so and can be retried.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Book, BookSeries, MediaItem } from '../src/lib/model';

const m = vi.hoisted(() => ({ media: {} as Record<string, any>, books: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, media: m.media, books: m.books, dashboard: async () => ({ recentPhotos: [], recentFiles: [] }) } }));
vi.mock('../src/lib/store', () => ({
  toast: vi.fn(), useAuth: () => ({ user: { displayName: 'Ada', features: { photos: false, files: false } } }), usePlayerControls: () => ({}),
  usePlayer: Object.assign((pick: (s: any) => unknown) => pick({ playbackRate: 1, currentTime: 0, playing: false }), { getState: () => ({}) }),
}));
vi.mock('../src/components/OnThisDay', () => ({ OnThisDay: () => null, useMemories: () => null }));
vi.mock('../src/lib/sleep-timer', () => ({ useSleepTimer: () => ({ active: false, remaining: 0, set() {}, stop() {} }) }));
vi.mock('../src/components/media', () => ({
  PosterCard: ({ item, onClick }: { item: MediaItem; onClick?: () => void }) => <button type="button" onClick={onClick}>{`poster:${item.name}`}</button>,
  ResumeTile: ({ item }: { item: MediaItem }) => <div>{item.name}</div>,
  VideoPlayer: () => null,
}));

import Audiobooks, { newestFirst, visibleSeries } from '../src/pages/Audiobooks';
import Dashboard from '../src/pages/Dashboard';
import Movies from '../src/pages/Movies';
import TVShows, { seasonsWithEpisodes } from '../src/pages/TVShows';

const MOVIE: MediaItem = { id: 'film1', type: 'Movie', name: 'Film One', genres: ['Drama'] };
const SHOW: MediaItem = { id: 'show1', type: 'Series', name: 'Show One', seriesId: 'show1' };
const season = (n: number): MediaItem => ({ id: `season${n}`, type: 'Season', name: `Season ${n}`, episodeNumber: n });
const episode = (n: number, over: Partial<MediaItem> = {}): MediaItem => ({ id: `ep${n}`, type: 'Episode', name: `Part ${n}`, seriesId: 'show1', seasonId: `season${n}`, seasonNumber: n, episodeNumber: 1, ...over });
const book = (id: string, over: Partial<Book> = {}): Book => ({ id, libraryItemId: id, title: `Book ${id}`, mediaType: 'book', ...over });
const page = <T,>(items: T[]) => ({ items, total: items.length, offset: 0, limit: 50, hasMore: false });
const never = () => new Promise<never>(() => {});
const fail = async () => { throw new Error('offline'); };

beforeEach(() => {
  Object.assign(m.media, {
    status: async () => ({ configured: true }), moviesPage: async () => page([MOVIE]), seriesPage: async () => page([SHOW]),
    favorites: async () => [], resumeVideo: async () => [], recent: async () => [], albums: async () => [], movies: async () => [], series: async () => [],
    recommendations: async () => ({ nextUp: [], suggestions: [], recentlyAdded: [] }), genres: async () => ({ genres: ['Comedy', 'Drama'] }),
    similar: async () => [], detail: never, item: async (id: string) => id === 'show1' ? SHOW : MOVIE,
    children: async (id: string) => id === 'show1' ? [season(1), season(2)] : [episode(2)].filter(e => e.seasonId === id),
    episodes: async () => [episode(2)],
  });
  Object.assign(m.books, {
    audiobooksPage: async () => page([book('a')]), resume: async () => [], recent: async () => [],
    series: async () => ({ items: [], total: 0, seriesCount: 0 }), item: async () => ({ ...book('a'), chapters: [] }),
  });
});
afterEach(cleanup);
const show = (node: React.ReactNode, at = '/') => render(<MemoryRouter initialEntries={[at]}>{node}</MemoryRouter>);

it('"More like this" shows a slow wait, leaves when nothing is similar and offers a retry when it failed', async () => {
  m.media.similar = vi.fn(never);
  show(<Movies />, '/movies?item=film1');
  const dialog = await screen.findByRole('dialog');
  // The room is kept from the start, or the window would grow when the row arrives.
  expect(screen.getByText('More like this').nextElementSibling?.className).toContain('min-h-');
  expect(dialog.querySelector('.animate-spin')).toBeNull(); // a quick answer never flashes a spinner
  await waitFor(() => expect(dialog.querySelector('.animate-spin')).toBeTruthy(), { timeout: 2000 });
  cleanup();

  m.media.similar = vi.fn(async () => [MOVIE]); // only the title itself
  show(<Movies />, '/movies?item=film1');
  await screen.findByRole('dialog');
  await waitFor(() => expect(screen.queryByText('More like this')).toBeNull());
  cleanup();

  m.media.similar = vi.fn(fail);
  show(<Movies />, '/movies?item=film1');
  await screen.findByText(/Could not load similar titles/);
  m.media.similar.mockImplementation(async () => [{ ...MOVIE, id: 'film2', name: 'Film Two' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'poster:Film Two' });
});

it('an empty result says so once, without "0 titles" next to it', async () => {
  m.media.moviesPage = async () => page([]);
  show(<Movies />, '/movies?mylist=1');
  await screen.findByText('Nothing on your list here');
  expect(document.body.textContent).not.toMatch(/\b0 (titles|movies)/);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Comedy' })).toBeNull());
  expect(screen.getByRole('button', { name: 'My list only' })).toBeTruthy(); // the way back stays
});

it('My list only offers the genres that are on it', async () => {
  show(<Movies />, '/movies?mylist=1');
  await screen.findByRole('button', { name: 'Drama' });
  expect(screen.queryByRole('button', { name: 'Comedy' })).toBeNull();
});

it('a title taken off My list takes its genres along', async () => {
  const listed: MediaItem = { ...MOVIE, id: 'a'.repeat(32) }; // details are only asked for real ids
  const other: MediaItem = { ...MOVIE, id: 'film2', name: 'Film Two', genres: ['Comedy'] };
  m.media.moviesPage = async () => page([listed, other]);
  m.media.item = async () => listed;
  m.media.detail = async () => ({ people: [], studios: [], trailers: [], versions: [], collection: null, favorite: true });
  m.media.setFavorite = async () => ({});
  show(<Movies />, '/movies?mylist=1&item=' + listed.id);
  const chips = () => [...document.querySelectorAll('button.chip.shrink-0')].map(chip => chip.textContent).filter(text => /^(Comedy|Drama)$/.test(text!));
  await waitFor(() => expect(chips()).toEqual(['Comedy', 'Drama']));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(await within(dialog).findByRole('button', { name: /my list/i, pressed: true }));
  await waitFor(() => expect(chips()).toEqual(['Comedy']));
});

it('seasonsWithEpisodes: unknown keeps all, known hides the empty ones, a flat library is untouched', () => {
  const seasons = [season(1), season(2)];
  expect(seasonsWithEpisodes(seasons, null, 'show1')).toEqual(seasons);
  expect(seasonsWithEpisodes(seasons, [episode(2)], 'show1').map(s => s.id)).toEqual(['season2']);
  expect(seasonsWithEpisodes(seasons, [episode(2)], 'show1', 'season1')).toEqual(seasons);
  // Without a season id Jellyfin's index decides; another show's episode never counts.
  expect(seasonsWithEpisodes(seasons, [episode(1, { seasonId: undefined })], 'show1').map(s => s.id)).toEqual(['season1']);
  expect(seasonsWithEpisodes(seasons, [episode(1, { seriesId: 'other' })], 'show1')).toEqual([]);
  expect(seasonsWithEpisodes([episode(1)], [episode(1)], 'show1')).toHaveLength(1);
});

it('a show opens on its first season with episodes; the empty season is not offered', async () => {
  show(<TVShows />, '/tv?item=show1');
  await screen.findByRole('button', { name: /Play episode/ });
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Season 1/ })).toBeNull());
  expect(screen.getByRole('button', { name: /^Season 2/ }).getAttribute('aria-pressed')).toBe('true');
});

it('opening a similar show in the same dialog does not judge its seasons by the previous show', async () => {
  const other: MediaItem = { ...SHOW, id: 'show2', seriesId: 'show2', name: 'Show Two' };
  const theirs = [3, 4].map(n => ({ ...season(n), seriesId: 'show2' }));
  const { children, episodes } = m.media;
  m.media.similar = async (id: string) => id === 'show1' ? [other] : [];
  m.media.children = async (id: string) => id === 'show2' ? theirs : /season[34]/.test(id) ? [episode(Number(id.slice(-1)), { seriesId: 'show2' })] : children(id);
  m.media.episodes = async (id: string) => { if (id === 'show2') throw new Error('offline'); return episodes(id); };
  show(<TVShows />, '/tv?item=show1');
  fireEvent.click(await screen.findByRole('button', { name: 'poster:Show Two' }));
  await screen.findByRole('dialog', { name: 'Show Two' });
  await screen.findByRole('button', { name: /^Season 3/ });
  await screen.findByRole('button', { name: /Play episode/ });
  expect(screen.getByRole('button', { name: /^Season 4/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Season 2/ })).toBeNull();
});

it('episodes that failed to load are not called missing, and can be retried', async () => {
  const children = m.media.children;
  m.media.children = fail;
  show(<TVShows />, '/tv?item=show1');
  await screen.findByText('Could not load the episodes');
  expect(screen.queryByText('No episodes found')).toBeNull();
  m.media.children = async (id: string) => { if (id !== 'show1') throw new Error('offline'); return children(id); };
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Could not load this season');
  m.media.children = children;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: /Play episode/ });
});

it('a TV library that could not be reached is an error with a retry, not "No shows yet"', async () => {
  const seriesPage = m.media.seriesPage;
  m.media.seriesPage = fail;
  show(<TVShows />, '/tv');
  await screen.findByText('Could not load TV shows');
  m.media.seriesPage = seriesPage;
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByRole('button', { name: 'poster:Show One' });
});

it('a book without chapters has no Chapters heading, a failed one keeps it with a retry', async () => {
  show(<Audiobooks />, '/audiobooks?item=a');
  await screen.findByRole('dialog');
  await waitFor(() => expect(screen.queryByText('Chapters')).toBeNull());
  cleanup();
  let calls = 0;
  m.books.item = async () => {
    calls += 1;
    if (calls === 2) throw new Error('offline'); // 1 = the deep link, 2 = the sheet itself
    return { ...book('a', { numChapters: 1 }), chapters: [{ id: 1, title: 'The start', start: 0, end: 9 }] };
  };
  show(<Audiobooks />, '/audiobooks?item=a');
  await screen.findByText(/Could not load the chapters/);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('The start');
});

it('series without books and the standalone group are no cards; standalone books come newest first', async () => {
  const group = (id: string, books: Book[], standalone = false): BookSeries => ({ id, name: `Set ${id}`, bookCount: books.length, books, standalone });
  const old = book('old', { addedAt: 1 }), fresh = book('new', { addedAt: 9 }), undated = book('none');
  expect(visibleSeries([group('a', [old]), group('b', []), group('c', [old], true)]).map(g => g.id)).toEqual(['a']);
  const list = [undated, old, fresh];
  expect(newestFirst(list).map(b => b.id)).toEqual(['new', 'old', 'none']);
  expect(list[0]).toBe(undated); // the input is not reordered

  m.books.series = async () => ({ items: [group('c', [old, fresh], true)], total: 1, seriesCount: 0 });
  show(<Audiobooks />, '/audiobooks?view=standalone');
  await screen.findByText('Book new');
  expect(screen.getAllByText(/^Book (new|old)$/).map(node => node.textContent)).toEqual(['Book new', 'Book old']);
});

it('book series that failed to load are not called "No series"', async () => {
  const good = m.books.series;
  m.books.series = fail;
  show(<Audiobooks />, '/audiobooks');
  await screen.findByText('Could not load these books');
  expect(screen.queryByText('No series')).toBeNull();
  m.books.series = good;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('No series');
});

it('home: the friendly line is only for a page without any rail', async () => {
  show(<Dashboard />);
  await screen.findByText('Nothing in progress yet');
  cleanup();
  m.media.recent = vi.fn(async () => [SHOW]);
  show(<Dashboard />);
  await screen.findByRole('button', { name: 'poster:Show One' });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
  expect(screen.queryByText('Nothing in progress yet')).toBeNull();
  expect(m.media.recent).toHaveBeenCalledWith('series'); // newest first, not the alphabetical list
});
