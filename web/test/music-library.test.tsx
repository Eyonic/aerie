// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MediaItem } from '../src/lib/model';

const m = vi.hoisted(() => ({ media: {} as Record<string, any>, settings: {} as Record<string, any>, toast: vi.fn(), playQueue: vi.fn(), player: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: {
  url: (v: string) => v, media: m.media, history: { list: async () => ({ entries: [] }) }, settings: m.settings,
} }));
vi.mock('../src/lib/store', () => {
  const state = Object.assign(m.player, { queue: [], current: null, playing: false, shuffle: true, playQueue: m.playQueue, toggleShuffle: () => {} });
  return {
    toast: m.toast, useAuth: () => ({ user: { displayName: 'Ada', features: {} } }), usePlayerControls: () => state,
    usePlayer: Object.assign((pick: (s: any) => unknown) => pick(state), { getState: () => ({ ...state }) }),
  };
});

import Music from '../src/pages/Music';

const song = (id: string, name = `Song ${id}`, more: Partial<MediaItem> = {}): MediaItem => ({ id, type: 'Audio', name, ...more });
const page = (items: MediaItem[], total = items.length) => ({ items, total, offset: 0, limit: 50, hasMore: total > items.length });
const away = Object.assign(new Error('Bad gateway'), { status: 502 });

beforeEach(() => {
  vi.useFakeTimers();
  m.toast.mockClear(); m.playQueue.mockClear();
  for (const name of ['albumsPage', 'artistsPage']) m.media[name] = async () => page([]);
  for (const name of ['recent', 'resumeAudio', 'songsByIds']) m.media[name] = async () => [];
  m.media.songsPage = async () => page([song('a'), song('b')]);
  m.media.artistItems = async () => ({ albums: [], songs: [] });
  m.media.recommendations = async () => null;
  m.media.streamUrl = (id: string) => `/stream/${id}`;
  m.media.status = async () => ({ configured: true });
  m.settings.get = async () => ({ preferences: {} });
  m.settings.preferences = vi.fn(async () => ({}));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async (path: string, ms = 100) => {
  render(<MemoryRouter initialEntries={[path]}><Music /></MemoryRouter>);
  await wait(ms);
};
const type = (value: string) => fireEvent.change(screen.getByPlaceholderText(/Search songs/), { target: { value } });

it('shows what the server found although it is spelled with accents or curly quotes', async () => {
  m.media.songsPage = async (_o: number, _l: number, q = '') => page(q ? [song('c', 'Ain’t No Sad Song'), song('d', 'EL ÚLTIMO TOUR')] : []);
  await open("/music?q=ain't%20no");
  expect(screen.getByText('Ain’t No Sad Song')).toBeTruthy();
  type('ultimo tour');
  await wait(400);
  expect(screen.getByText('EL ÚLTIMO TOUR')).toBeTruthy();
});

it('finds the songs of a band also when the page opens with that search', async () => {
  m.media.artistsPage = async () => page([{ id: 'x', type: 'MusicArtist', name: 'Queen' }]);
  m.media.songsPage = async () => page([]);
  m.media.artistItems = async () => ({ albums: [], songs: [song('q', 'Innuendo', { albumArtist: 'Queen' })] });
  await open('/music?q=queen');
  expect(screen.getByText('Innuendo')).toBeTruthy();
  expect(screen.getByText('1 song · 0 albums · 1 artist')).toBeTruthy();
});

it('says "No matches" only once the answer is there', async () => {
  await open('/music');
  m.media.songsPage = () => new Promise(resolve => setTimeout(() => resolve(page([])), 3000));
  type('zzz');
  await wait(1000);
  expect(screen.queryByText('No matches')).toBeNull();
  expect(screen.getByRole('status', { name: 'Searching' })).toBeTruthy();
  await wait(3000);
  expect(screen.getByText('No matches')).toBeTruthy();
});

it('does not call a library empty that could not be loaded', async () => {
  for (const name of ['albumsPage', 'artistsPage', 'songsPage', 'status']) m.media[name] = async () => { throw away; };
  await open('/music', 15_000);
  expect(screen.getByText('Could not load your music')).toBeTruthy();
  for (const name of ['albumsPage', 'artistsPage', 'songsPage']) m.media[name] = async () => page([song('a', 'Back again')]);
  m.media.status = async () => ({ configured: true });
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(100);
  expect(screen.getAllByText('Back again').length).toBeGreaterThan(0);
});

it('never saves over liked songs it has not read, and keeps likes made on another phone', async () => {
  m.settings.get = async () => { throw away; };
  await open('/music?tab=songs');
  fireEvent.click(screen.getByRole('button', { name: 'Add Song a to Liked Songs' }));
  await wait(100);
  expect(m.settings.preferences).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Add Song a to Liked Songs' })).toBeTruthy();
  expect(m.toast).toHaveBeenCalledWith('Could not add it to Liked Songs', 'error', 'Song a');
  m.settings.get = async () => ({ preferences: { likedSongs: ['old', 'other-phone'] } });
  fireEvent.click(screen.getByRole('button', { name: 'Add Song a to Liked Songs' }));
  await wait(100);
  expect(m.settings.preferences).toHaveBeenCalledWith({ likedSongs: ['old', 'other-phone', 'a'] });
});

it('stops asking when a next page fails, and goes on after a tap', async () => {
  vi.stubGlobal('IntersectionObserver', class { constructor(private cb: any) {} observe() { this.cb([{ isIntersecting: true }]); } disconnect() {} });
  const first = Array.from({ length: 50 }, (_, i) => song(`s${i}`));
  const more = vi.fn(async (): Promise<any> => { throw away; });
  m.media.songsPage = (offset: number) => offset ? more() : Promise.resolve(page(first, 51));
  await open('/music?tab=songs');
  await wait(5000);
  expect(more).toHaveBeenCalledTimes(1);
  more.mockImplementation(async () => page([song('last')], 51));
  fireEvent.click(screen.getByRole('button', { name: /Could not load more/ }));
  await wait(100);
  expect(screen.getByText('Song last')).toBeTruthy();
});

it('shuffles a big library from a few pages', async () => {
  const load = vi.fn(async (offset: number) => page(Array.from({ length: 50 }, (_, i) => song(`s${offset + i}`)), 9000));
  m.media.songsPage = load;
  await open('/music');
  load.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Shuffle all songs' }));
  await wait(100);
  expect(load.mock.calls.length).toBeLessThanOrEqual(10);
  expect(m.playQueue.mock.calls[0][0]).toHaveLength(500);
});

it('goes back to the artist when an album opened from there is closed', async () => {
  m.media.artistsPage = async () => page([{ id: 'x', type: 'MusicArtist', name: 'Queen' }]);
  m.media.artistItems = async () => ({ albums: [{ id: 'al', type: 'MusicAlbum', name: 'Jazz', albumArtist: 'Queen' }], songs: [] });
  m.media.children = async () => [];
  await open('/music?tab=artists');
  fireEvent.click(screen.getByText('Queen'));
  await wait(100);
  fireEvent.click(screen.getByText('Jazz'));
  await wait(100);
  fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
  await wait(100);
  expect(screen.getByRole('dialog', { name: 'Queen' })).toBeTruthy();
});

it('leaves the song somebody picked while the shuffle was still loading', async () => {
  await open('/music?q=song');
  m.media.songsPage = () => new Promise(resolve => setTimeout(() => resolve(page([song('a'), song('b')])), 2000));
  fireEvent.click(screen.getByRole('button', { name: 'Shuffle all songs' }));
  await wait(500);
  const { queue, current } = m.player;
  Object.assign(m.player, { queue: [{ id: 'picked' }], current: { id: 'picked' } });
  await wait(3000);
  Object.assign(m.player, { queue, current });
  expect(m.playQueue).not.toHaveBeenCalled();
});

it('does not show old search results as the library after the search is cleared', async () => {
  m.media.albumsPage = async () => page([{ id: 'al', type: 'MusicAlbum', name: 'Found album' }]);
  await open('/music?q=found');
  expect(screen.getByText('Found album')).toBeTruthy();
  for (const name of ['albumsPage', 'artistsPage', 'songsPage']) m.media[name] = async () => { throw Object.assign(new Error('no'), { status: 400 }); };
  type('');
  await wait(100);
  expect(screen.getByRole('status', { name: 'Loading music' })).toBeTruthy();
  await wait(500);
  expect(screen.getByText('Could not load your music')).toBeTruthy();
  for (const name of ['artistsPage', 'songsPage']) m.media[name] = async () => page([]);
  m.media.albumsPage = async () => page([{ id: 'z', type: 'MusicAlbum', name: 'Whole library' }]);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(500);
  expect(screen.getAllByText('Whole library').length).toBeGreaterThan(0);
});
