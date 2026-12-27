// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MediaItem } from '../src/lib/model';

const m = vi.hoisted(() => ({ media: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, media: m.media } }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn() }));
vi.mock('../src/components/media', () => ({
  PosterCard: ({ item, onClick }: { item: MediaItem; onClick?: () => void }) => <button type="button" onClick={onClick}>{`poster:${item.name}`}</button>,
  VideoPlayer: () => null,
}));

import Movies from '../src/pages/Movies';

const film = (n: number, over: Partial<MediaItem> = {}): MediaItem => ({ id: `film${n}`, type: 'Movie', name: `Film ${n}`, ...over });
const page = (items: MediaItem[], total = items.length) => ({ items, total, offset: 0, limit: 50, hasMore: false });
const poster = (name: string) => screen.queryAllByRole('button', { name: `poster:${name}` });
const search = () => screen.getByRole('textbox', { name: 'Search movies…' });
const show = (at = '/movies') => render(<MemoryRouter initialEntries={[at]}><Movies /></MemoryRouter>);

beforeEach(() => {
  Object.assign(m.media, {
    status: async () => ({ configured: true }), moviesPage: vi.fn(async () => page([film(1)])), favorites: async () => [], resumeVideo: async () => [], recent: async () => [],
    recommendations: async () => ({ nextUp: [], suggestions: [], recentlyAdded: [] }), genres: async () => ({ genres: [] }),
    similar: async () => [], detail: async () => ({}), item: async () => film(1), setPlayed: vi.fn(async () => ({})),
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('clearing a search without results keeps the search field, also when the list cannot be loaded', async () => {
  m.media.moviesPage = vi.fn(async (_o: number, _l: number, opts: any) => { if (opts.q) return page([]); throw new Error('offline'); });
  show('/movies?q=zzz');
  await screen.findByText('No matches');
  const field = search();
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(search()).toBe(field);
  expect(document.activeElement).toBe(field);
  expect(screen.queryByText('No movies found')).toBeNull();
  await screen.findByText(/Could not load these movies/);
  m.media.moviesPage.mockImplementation(async () => page([film(1)]));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(poster('Film 1').length).toBeGreaterThan(0));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a failed next page is said once and only asked again on request', async () => {
  vi.stubGlobal('IntersectionObserver', class { constructor(private cb: (e: any[]) => void) {} observe() { this.cb([{ isIntersecting: true }]); } disconnect() {} });
  let online = false;
  m.media.moviesPage = vi.fn(async (offset: number) => { if (!offset) return page([film(1)], 2); if (!online) throw new Error('offline'); return page([film(2)], 2); });
  show();
  await screen.findByText('Could not load more movies.');
  await act(async () => { await new Promise(done => setTimeout(done, 50)); });
  expect(m.media.moviesPage).toHaveBeenCalledTimes(2);
  online = true;
  fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
  await waitFor(() => expect(poster('Film 2').length).toBeGreaterThan(0));
  expect(screen.queryByText('Could not load more movies.')).toBeNull();
});

it('a late next page of the previous filters never lands in the new results', async () => {
  let late: (value: any) => void = () => {};
  m.media.moviesPage = vi.fn((offset: number, _l: number, opts: any) =>
    offset ? new Promise(done => { late = done; }) : Promise.resolve(opts.q ? page([film(7)]) : page([film(1)], 2)));
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Show more/ }));
  fireEvent.change(search(), { target: { value: 'seven' } });
  await waitFor(() => expect(poster('Film 7').length).toBeGreaterThan(0));
  await act(async () => { late(page([film(2)], 2)); });
  expect(poster('Film 2')).toHaveLength(0);
});

it('Continue watching holds no episodes, and a film marked as watched leaves it', async () => {
  const half = film(3, { progressPct: 40, positionTicks: 4, runtimeTicks: 10 });
  m.media.resumeVideo = async () => [{ id: 'ep', type: 'Episode', name: 'Part 1' }, { id: 'home', type: 'Video', name: 'Holiday' }, half];
  m.media.recent = async () => [half];
  show();
  fireEvent.click((await screen.findAllByRole('button', { name: 'poster:Film 3' }))[0]);
  expect(poster('Part 1')).toHaveLength(0);
  expect(poster('Holiday')).toHaveLength(0);
  const dialog = await screen.findByRole('dialog');
  within(dialog).getByRole('button', { name: 'Resume' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Mark watched' }));
  await within(dialog).findByRole('button', { name: 'Play' });
  within(dialog).getByRole('button', { name: 'Watched' });
  expect(screen.queryByText('Continue watching')).toBeNull();
  // The same film in another row does not offer the old position again.
  fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' })[0]);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  fireEvent.click(poster('Film 3')[0]);
  within(await screen.findByRole('dialog')).getByRole('button', { name: 'Play' });
});

it('a search typed and undone at once keeps the loaded pages', async () => {
  m.media.moviesPage = vi.fn(async (offset: number) => page([film(offset + 1)], 2));
  show();
  fireEvent.click(await screen.findByRole('button', { name: /Show more/ }));
  await waitFor(() => expect(poster('Film 2').length).toBeGreaterThan(0));
  fireEvent.change(search(), { target: { value: 's' } });
  fireEvent.change(search(), { target: { value: '' } });
  await act(async () => { await new Promise(done => setTimeout(done, 350)); });
  expect(m.media.moviesPage).toHaveBeenCalledTimes(2);
  expect(poster('Film 2').length).toBeGreaterThan(0);
});

it('a similar title opens at the top of the detail', async () => {
  m.media.similar = async (id: string) => id === 'film1' ? [film(2)] : [];
  show('/movies?item=film1');
  const next = await screen.findByRole('button', { name: 'poster:Film 2' });
  const dialog = screen.getByRole('dialog');
  const scroller = dialog.querySelector<HTMLElement>('.overflow-y-auto')!;
  scroller.scrollTop = 600;
  fireEvent.click(next);
  await screen.findByRole('dialog', { name: 'Film 2' });
  expect(scroller.scrollTop).toBe(0);
  expect(document.activeElement).toBe(dialog);
});

it('without a connection says so in plain words, and loads by itself when it is back', async () => {
  m.media.status = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
  show();
  expect(await screen.findByText('No connection. Check your internet and try again.')).toBeTruthy();
  expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  m.media.status.mockImplementation(async () => ({ configured: true }));
  fireEvent(window, new Event('online'));
  await waitFor(() => expect(poster('Film 1').length).toBeGreaterThan(0));
  expect(screen.queryByRole('alert')).toBeNull();
});
