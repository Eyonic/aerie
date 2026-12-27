// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ media: {} as Record<string, any>, books: {} as Record<string, any>, dashboard: null as any, user: { id: 1, displayName: 'Ada Example', features: {} as any }, toast: vi.fn(), playQueue: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { media: m.media, books: m.books, dashboard: () => m.dashboard() } }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, useAuth: () => ({ user: m.user }), usePlayerControls: () => ({ playQueue: m.playQueue }), usePlayer: { getState: () => ({}) } }));
vi.mock('../src/components/OnThisDay', () => ({ OnThisDay: () => null, useMemories: () => null, localDateKey: () => '2026-01-01' }));
vi.mock('../src/components/media', () => ({
  PosterCard: ({ item }: any) => <div>{item.name}</div>, VideoPlayer: () => null,
  ResumeTile: ({ item, actions }: any) => <div>{item.name}{actions.map((a: any) => <button key={a.label} onClick={a.onClick}>{`${a.label}: ${item.name}`}</button>)}</div>,
}));
import Dashboard from '../src/pages/Dashboard';

const never = () => new Promise<never>(() => {});
const fail = async () => { throw new Error('offline'); };
const open = () => render(<MemoryRouter><Dashboard /></MemoryRouter>);
beforeEach(() => {
  m.user = { id: m.user.id + 1, displayName: 'Ada Example', features: {} }; // each test starts as somebody new
  m.dashboard = vi.fn(async () => ({ recentPhotos: [], recentFiles: [] }));
  Object.assign(m.media, { resumeVideo: async () => [], movies: vi.fn(async () => []), recent: async () => [], favorites: async () => [], children: async () => [], setPlayed: vi.fn(async () => ({})),
    recommendations: vi.fn(async () => ({ nextUp: [], suggestions: [], recentlyAdded: [] })) });
  Object.assign(m.books, { recent: async () => [], resume: async () => [], coverUrl: (v: string) => v });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it('photos and files that are still loading are not called unavailable', async () => {
  m.dashboard = never;
  open();
  await act(async () => {});
  expect(screen.queryByText(/could not be loaded/)).toBeNull();
  expect(screen.queryByText(/No files yet/)).toBeNull();
  cleanup();
  m.dashboard = fail;
  open();
  expect(await screen.findByText('Your files could not be loaded.')).toBeTruthy();
});

it('a long book shows from its first minutes until its last', async () => {
  m.books.resume = async () => [
    { id: 'a', title: 'Just begun', progressPct: 0, currentTimeSec: 400, durationSec: 180000 },
    { id: 'b', title: 'Nearly done', progressPct: 99, currentTimeSec: 178500, durationSec: 180000 },
    { id: 'c', title: 'Finished', progressPct: 100, currentTimeSec: 180000, durationSec: 180000 },
  ];
  open();
  expect(await screen.findByText('Just begun')).toBeTruthy();
  expect(screen.getByText('Nearly done')).toBeTruthy();
  expect(screen.queryByText('Finished')).toBeNull();
});

it('coming back shows the last Home at once, but never to another member', async () => {
  m.media.movies = async () => [{ id: 'f', name: 'Film One', type: 'Movie' }];
  open();
  await screen.findByText('Film One');
  cleanup();
  m.media.movies = never;
  open();
  expect(screen.getByText('Film One')).toBeTruthy();
  cleanup();
  m.user = { ...m.user, id: 900 };
  open();
  expect(screen.queryByText('Film One')).toBeNull();
});

it('asks again when the app comes back in view after a while, and stays quiet when that fails', async () => {
  vi.useFakeTimers();
  m.media.movies = vi.fn(async () => [{ id: 'f', name: 'Film One', type: 'Movie' }]);
  open();
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  const back = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); await vi.advanceTimersByTimeAsync(10); });
  await back();
  expect(m.media.movies).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
  m.media.movies = vi.fn(fail);
  await back();
  expect(m.media.movies).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Film One')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  m.media.movies = vi.fn(async () => [{ id: 'g', name: 'Film Two', type: 'Movie' }]);
  await back(); // a failed round is tried again without the wait
  expect(screen.getByText('Film Two')).toBeTruthy();
});

it('"Mark watched" in Next up takes the episode away at once and gives it back when it failed', async () => {
  const recs = { nextUp: [{ id: 'e1', name: 'Part 1', type: 'Episode', seriesName: 'Show' }], suggestions: [], recentlyAdded: [] };
  m.media.recommendations = vi.fn(async () => recs);
  m.media.setPlayed = vi.fn(fail);
  open();
  fireEvent.click(await screen.findByText('Mark watched: Part 1'));
  expect(screen.queryByText('Part 1')).toBeNull();
  expect(await screen.findByText('Part 1')).toBeTruthy();
});

it('one clear line when nothing at all can be reached', async () => {
  m.dashboard = fail;
  for (const key of ['resumeVideo', 'movies', 'recent', 'favorites', 'recommendations']) m.media[key] = fail;
  m.books.recent = fail; m.books.resume = fail;
  open();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Aerie is not answering right now'));
});

it('an album that cannot be played says so', async () => {
  m.media.recent = async (kind: string) => kind === 'albums' ? [{ id: 'al', name: 'Album', type: 'MusicAlbum' }] : [];
  open();
  fireEvent.click(await screen.findByText('Album'));
  await waitFor(() => expect(m.toast).toHaveBeenCalledWith('Could not play this album', 'error', 'It has no songs.'));
});

it('"Try again" also keeps asking for a section that was still loading', async () => {
  m.media.movies = vi.fn(never);
  m.dashboard = vi.fn(fail);
  open();
  await screen.findByRole('alert');
  m.dashboard = vi.fn(async () => ({ recentPhotos: [], recentFiles: [] }));
  m.media.movies = vi.fn(async () => [{ id: 'f', name: 'Slow Film', type: 'Movie' }]);
  fireEvent.click(screen.getByText('Try again'));
  expect(await screen.findByText('Slow Film')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('without a connection the last Home stays, and the message does not list every section', async () => {
  m.media.movies = async () => [{ id: 'f', name: 'Film One', type: 'Movie' }];
  open();
  await screen.findByText('Film One');
  cleanup();
  m.dashboard = fail;
  for (const key of ['resumeVideo', 'movies', 'recent', 'favorites', 'recommendations']) m.media[key] = fail;
  m.books.recent = fail; m.books.resume = fail;
  open();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('may be a little old'));
  expect(screen.getByRole('alert').textContent).not.toContain('Continue watching');
  expect(screen.getByText('Film One')).toBeTruthy();
});

it('what was loaded under other rights is not kept', async () => {
  m.media.movies = async () => [{ id: 'f', name: 'Film One', type: 'Movie' }];
  const page = open();
  await screen.findByText('Film One');
  m.user = { ...m.user, features: { movies: false } };
  page.rerender(<MemoryRouter><Dashboard /></MemoryRouter>);
  cleanup();
  open();
  await act(async () => {});
  expect(screen.queryByText('Film One')).toBeNull();
});

it('opens at the top, not where the page before it was scrolled to', async () => {
  const main = document.createElement('main');
  main.id = 'main-content';
  document.body.append(main);
  main.scrollTop = 1500;
  open();
  await act(async () => {});
  expect(main.scrollTop).toBe(0);
  main.remove();
});
