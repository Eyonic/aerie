// @vitest-environment jsdom
// An album opened while the server restarts fills itself in once the server is back.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { MediaItem } from '../src/lib/model';

const m = vi.hoisted(() => ({ media: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: {
  url: (v: string) => v, media: m.media, history: { list: async () => ({ entries: [] }) }, settings: { get: async () => null },
} }));
vi.mock('../src/lib/store', () => ({
  toast: vi.fn(), useAuth: () => ({ user: { displayName: 'Ada', features: {} } }), usePlayerControls: () => ({ queue: [] }),
  usePlayer: Object.assign((pick: (s: any) => unknown) => pick({ current: null, playing: false, queue: [] }), { getState: () => ({ queue: [] }) }),
}));

import Music from '../src/pages/Music';
import { loadWithRetry } from '../src/lib/retry';

const ALBUM: MediaItem = { id: 'album1', type: 'MusicAlbum', name: 'First Album' };
const SONG: MediaItem = { id: 'song1', type: 'Audio', name: 'First Song' };
const page = <T,>(items: T[]) => ({ items, total: items.length, offset: 0, limit: 50, hasMore: false });
const away = Object.assign(new Error('Bad gateway'), { status: 502 });
const gone = Object.assign(new Error('not found'), { status: 404 });

beforeEach(() => {
  vi.useFakeTimers();
  for (const name of ['albumsPage', 'artistsPage', 'songsPage']) m.media[name] = async () => page(name === 'albumsPage' ? [ALBUM] : []);
  for (const name of ['albums', 'artists', 'songs', 'recent', 'resumeAudio', 'songsByIds']) m.media[name] = async () => [];
  m.media.recommendations = async () => null;
  m.media.streamUrl = (id: string) => `/stream/${id}`;
  m.media.status = async () => ({ configured: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const openAlbum = async () => {
  render(<MemoryRouter initialEntries={['/music']}><Music /></MemoryRouter>);
  await wait(100);
  fireEvent.click(screen.getAllByText('First Album')[0]);
  await wait(100);
};

it('fills in by itself when the server comes back after 40 seconds', async () => {
  const back = Date.now() + 40_000;
  m.media.children = vi.fn(async () => { if (Date.now() < back) throw away; return [SONG]; });
  await openAlbum();
  await wait(30_000);
  expect(screen.queryByText('Could not load the songs')).toBeNull();
  await wait(30_000);
  expect(screen.getByText('First Song')).toBeTruthy();
  expect(m.media.children.mock.calls.length).toBeLessThan(9);
});

it('says so and offers a button when the album stays away, and an empty album is still called empty', async () => {
  m.media.children = async () => { throw gone; };
  await openAlbum();
  expect(screen.getByText('Could not load the songs')).toBeTruthy();
  m.media.children = async () => [];
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(100);
  expect(screen.getByText('This album is empty.')).toBeTruthy();
});

it('stops asking when nobody waits for the answer any more, and gives up after about a minute', async () => {
  let wanted = true;
  const load = vi.fn(async () => { throw away; });
  const closed = loadWithRetry(load, () => wanted).catch(e => e);
  await vi.advanceTimersByTimeAsync(2000);
  wanted = false;
  await vi.advanceTimersByTimeAsync(100_000);
  expect(await closed).toBe(away);
  expect(load).toHaveBeenCalledTimes(2);
  const never = loadWithRetry(load, () => true).catch(e => e);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(await never).toBe(away);
  const hangs = vi.fn(() => new Promise<never>((_, reject) => { setTimeout(() => reject(new DOMException('slow', 'TimeoutError')), 30_000); }));
  const slow = loadWithRetry(hangs, () => true).catch(e => e.name);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(await slow).toBe('TimeoutError');
  expect(hangs).toHaveBeenCalledTimes(2);
});
