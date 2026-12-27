// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { MediaItem } from '../src/lib/model';

const { pending } = vi.hoisted(() => ({ pending: () => new Promise<never>(() => {}) }));
const streams = vi.fn(async () => ({ audio: [], subtitles: [], chapters: [] }));
const FILM: MediaItem = { id: 'film1', type: 'Movie', name: 'Film Y', runtimeTicks: 6000e7 };
vi.mock('hls.js', () => ({ default: class { static isSupported() { return false; } } }));
vi.mock('../src/lib/api', async original => ({
  ...await original<typeof import('../src/lib/api')>(),
  api: {
    media: {
      item: pending, streams: (...args: unknown[]) => (streams as any)(...args), playbackPlan: pending,
      segments: async () => ({ segments: [] }),
      chapters: async () => ({ chapters: [{ startSec: 0, name: 'Start' }, { startSec: 600, name: 'The storm' }] }),
      progress: async () => ({}), previewUrl: () => '', streamUrl: () => '', subtitleUrl: () => '', stopPlayback: async () => ({}),
    },
    subtitles: { list: async () => ({ subtitles: [] }), active: async () => ({ job: null }) },
    stereo: { list: async () => ({ available: false, renditions: [] }), active: async () => ({ job: null }) },
    settings: { get: pending, preferences: pending },
    history: { beat: async () => ({}) },
    cast: { devices: async () => [], control: async () => ({}) },
  },
}));

import { VideoPlayer } from '../src/components/media';

const onClose = vi.fn();
const film = () => document.querySelector('video')!;
beforeEach(async () => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  onClose.mockClear(); streams.mockClear();
  render(<VideoPlayer item={FILM} onClose={onClose} />);
  await act(async () => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('asks for the tracks at once, without waiting for the saved position', () => {
  expect(streams).toHaveBeenCalledWith('film1');
});

it('Back closes an open menu first and the player after that', async () => {
  fireEvent.click(screen.getByRole('button', { name: 'More playback options' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Subtitles' }));
  expect(screen.getByRole('dialog', { name: 'Subtitles menu' })).toBeTruthy();
  act(() => window.history.back());
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Subtitles menu' })).toBeNull());
  expect(onClose).not.toHaveBeenCalled();
  act(() => window.history.back());
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('leaves the whole seek bar to the seek bar when a film has chapters', async () => {
  await screen.findByRole('button', { name: 'More playback options' });
  expect(screen.queryByRole('button', { name: /The storm/ })).toBeNull();
  expect(screen.getByRole('slider', { name: 'Seek through video' })).toBeTruthy();
});

it('arrow up and down change the volume, and browser shortcuts stay with the browser', () => {
  const before = film().volume;
  fireEvent.keyDown(window, { key: 'ArrowDown' });
  fireEvent.keyDown(window, { key: 'ArrowDown' });
  expect(film().volume).toBeCloseTo(before - 0.1);
  film().muted = true;
  fireEvent.keyDown(window, { key: 'ArrowUp' });
  expect(film().muted).toBe(false);
  expect(film().volume).toBeCloseTo(before - 0.05);
  expect(fireEvent.keyDown(window, { key: 'l', ctrlKey: true })).toBe(true); // not prevented
  expect(fireEvent.keyDown(window, { key: 'l' })).toBe(false);
});
