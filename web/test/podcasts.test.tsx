// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { PodcastEpisode, PodcastShow } from '../src/lib/model';

const m = vi.hoisted(() => ({ books: {} as Record<string, any> }));
vi.mock('../src/lib/api', async (original) => ({ ...await original<object>(), api: { url: (v: string) => v, books: m.books } }));

import Podcasts from '../src/pages/Podcasts';
import { usePlayer } from '../src/lib/store';

const episode = (id: string, over: Partial<PodcastEpisode> = {}): PodcastEpisode =>
  ({ id, title: `Part ${id}`, ino: `1${id.length}`, mimeType: 'audio/mpeg', durationSec: 1000, progressPct: 0, currentTimeSec: 0, ...over });
const started = episode('mid', { progressPct: 25, currentTimeSec: 250 });
const show: PodcastShow = { id: 'show', libraryItemId: 'show', title: 'The Show', mediaType: 'podcast', progressPct: 25,
  episodeCount: 3, episode: started, episodeIsNewest: false };
const page = () => render(<MemoryRouter><Podcasts /></MemoryRouter>);

beforeEach(() => {
  usePlayer.setState({ current: null, queue: [], index: 0, playing: false, currentTime: 0 });
  Object.assign(m.books, {
    status: async () => ({ configured: true }), podcasts: async () => [show],
    item: async () => ({ ...show, chapters: [], overview: '<p>All about <b>pots</b></p>', episodes: [episode('newest'), started, episode('done', { progressPct: 100, currentTimeSec: 1000 })] }),
    fileUrl: (id: string, ino: string) => `/file/${id}/${ino}`, coverUrl: (v: string) => v,
  });
});
afterEach(cleanup);

it('goes on with the started episode, at its place and under its own id', async () => {
  page();
  fireEvent.click(await screen.findByText('25% listened · 16:40'));
  expect(usePlayer.getState().current).toMatchObject({ id: 'mid', title: 'Part mid', streamUrl: '/file/show/13', startAt: 250, cast: { itemId: 'show', fileId: '13' } });
});

it('lists the episodes; a tap plays, a second tap pauses, and what was heard here is remembered', async () => {
  page();
  fireEvent.click(await screen.findByRole('button', { name: 'Open The Show' }));
  expect(await screen.findByText('All about pots')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Continue' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Play Part newest' }));
  expect(usePlayer.getState()).toMatchObject({ playing: true, current: { id: 'newest' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Pause Part newest' }));
  expect(usePlayer.getState().playing).toBe(false);

  act(() => usePlayer.setState({ currentTime: 400 }));
  fireEvent.click(screen.getByRole('button', { name: 'Play Part done' }));
  expect(usePlayer.getState().current?.startAt, 'a finished episode starts at the beginning').toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: 'Play Part newest' }));
  expect(usePlayer.getState().current?.startAt).toBe(400);
});

it('keeps the shows on screen when a refresh fails', async () => {
  page();
  await screen.findByRole('button', { name: 'Open The Show' });
  m.books.podcasts = async () => { throw new Error('offline'); };
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.getByRole('button', { name: 'Open The Show' })).toBeTruthy();
});
