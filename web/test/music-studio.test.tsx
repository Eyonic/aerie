// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ musicGen: {} as Record<string, any>, toast: vi.fn(), userId: 1 }));
vi.mock('../src/lib/api', () => ({ api: { musicGen: m.musicGen } }));
vi.mock('../src/lib/store', () => ({
  toast: m.toast,
  useAuth: (pick: (s: any) => unknown) => pick({ user: { id: m.userId } }),
  usePlayer: (pick: (s: any) => unknown) => pick({ playTrack: vi.fn() }),
}));

import MusicStudio from '../src/pages/MusicStudio';

const song = (over: object) => ({ id: 'a', prompt: 'calm piano', status: 'done', url: '/a.mp3', durationSec: 60, ...over });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { render(<MemoryRouter><MusicStudio /></MemoryRouter>); await wait(50); };
const style = () => screen.getByLabelText('Style / genre') as HTMLTextAreaElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('')));
  sessionStorage.clear();
  m.toast.mockClear();
  m.userId = 1;
  m.musicGen.status = vi.fn(async () => ({ up: true, gpu: { busy: false, running: null } }));
  m.musicGen.tracks = vi.fn(async () => []);
  m.musicGen.generate = vi.fn(async () => ({ id: 'b', status: 'queued' }));
  m.musicGen.remove = vi.fn(async () => ({ ok: true }));
  m.musicGen.audioUrl = (url: string) => url;
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('keeps the songs and keeps checking when the server misses an answer', async () => {
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'running', url: null, progress: 0.4 })]);
  await open();
  expect(screen.getByText('Composing… 40%')).toBeTruthy();
  m.musicGen.tracks = vi.fn(async () => { throw new Error('Bad gateway'); });
  await wait(3100);
  expect(screen.getByText('calm piano')).toBeTruthy();
  expect(screen.queryByText('No songs yet')).toBeNull();
  m.musicGen.tracks = vi.fn(async () => [song({})]);
  await wait(3100);
  expect(screen.getByText('Done')).toBeTruthy();
});

it('does not call a failed first load an empty list, and fills it in later', async () => {
  m.musicGen.tracks = vi.fn(async () => { throw new Error('Bad gateway'); });
  await open();
  expect(screen.getByText('Could not load your songs')).toBeTruthy();
  m.musicGen.tracks = vi.fn(async () => [song({})]);
  await wait(15_100);
  expect(screen.getByText('calm piano')).toBeTruthy();
});

it('notices by itself that the music maker is back', async () => {
  m.musicGen.status = vi.fn(async () => ({ up: false }));
  await open();
  expect(screen.getByText('The music maker is not available')).toBeTruthy();
  m.musicGen.status = vi.fn(async () => ({ up: true }));
  await wait(15_100);
  expect(screen.getByText('Ready')).toBeTruthy();
});

it('says a running song waits while an image is being made', async () => {
  m.musicGen.status = vi.fn(async () => ({ up: true, gpu: { busy: true, running: 'image' } }));
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'running', url: null, progress: 0 })]);
  await open();
  expect(screen.getByText('Waiting for an image to finish…')).toBeTruthy();
});

it('makes a failed song again with the same words and removes the failed card', async () => {
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'error', url: null, error: 'network_error', lyrics: 'la la' })]);
  await open();
  expect(screen.getByText(/could not be reached/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(50);
  expect(m.musicGen.generate).toHaveBeenCalledWith({ prompt: 'calm piano', lyrics: 'la la', durationSec: 60 });
  expect(m.musicGen.remove).toHaveBeenCalledWith('a');
});

it('starts one song when Try again is tapped again while the old card is still being removed', async () => {
  let removed = () => {};
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'error', url: null, error: 'timeout' })]);
  m.musicGen.remove = vi.fn(() => new Promise<void>(done => { removed = done; }));
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(50);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(50);
  m.musicGen.tracks = vi.fn(async () => [song({ id: 'b', status: 'queued', url: null })]);
  removed();
  await wait(50);
  expect(m.musicGen.generate).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  expect(screen.getByText('Waiting its turn…')).toBeTruthy();
});

it('shows a song the server accepted although its answer got lost', async () => {
  await open();
  fireEvent.change(style(), { target: { value: 'sea shanty' } });
  m.musicGen.generate = vi.fn(async () => { throw new Error('Failed to fetch'); });
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'queued', url: null })]);
  fireEvent.click(screen.getByRole('button', { name: /Generate music/ }));
  await wait(50);
  expect(screen.getByText('Waiting its turn…')).toBeTruthy();
  expect(style().value).toBe('sea shanty');
});

it('ignores an older list that arrives after a newer one', async () => {
  let late = (_: any[]) => {};
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'running', url: null })]);
  await open();
  m.musicGen.tracks = vi.fn(() => new Promise<any[]>(done => { late = done; }));
  await wait(3000);
  m.musicGen.tracks = vi.fn(async () => [song({})]);
  await wait(3000);
  late([]);
  await wait(50);
  expect(screen.getByText('Done')).toBeTruthy();
});

it('keeps the failed card when a new attempt is refused, and says why in plain words', async () => {
  m.musicGen.tracks = vi.fn(async () => [song({ status: 'error', url: null, error: 'timeout' })]);
  m.musicGen.generate = vi.fn(async () => { throw new Error('too_many_active_music_jobs'); });
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(50);
  expect(m.musicGen.remove).not.toHaveBeenCalled();
  expect(m.toast).toHaveBeenCalledWith('Could not start your song', 'error', expect.stringContaining('already have 3 songs'));
});

it('adds a preset to typed words but swaps one preset for another', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: /Metal/ }));
  fireEvent.click(screen.getByRole('button', { name: /Ambient/ }));
  expect(style().value).toMatch(/^ambient soundscape/);
  fireEvent.change(style(), { target: { value: 'a song for grandma,' } });
  fireEvent.click(screen.getByRole('button', { name: /Ambient/ }));
  expect(style().value).toMatch(/^a song for grandma, ambient soundscape/);
  fireEvent.click(screen.getByRole('button', { name: /Metal/ }));
  fireEvent.click(screen.getByRole('button', { name: /Ambient/ }));
  expect(style().value).toMatch(/^a song for grandma, heavy metal/);
  fireEvent.click(screen.getByRole('button', { name: /Metal/ }));
  expect(style().value).toBe('a song for grandma');
});

it('keeps what was typed after leaving the page, only for the same person', async () => {
  await open();
  fireEvent.change(style(), { target: { value: 'sea shanty' } });
  fireEvent.change(screen.getByLabelText(/Lyrics/), { target: { value: 'heave ho' } });
  cleanup();
  await open();
  expect(style().value).toBe('sea shanty');
  expect((screen.getByLabelText(/Lyrics/) as HTMLTextAreaElement).value).toBe('heave ho');
  cleanup();
  m.userId = 2;
  await open();
  expect(style().value).toBe('');
});
