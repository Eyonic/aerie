// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ progress: vi.fn(async () => ({})) }));
vi.mock('../src/lib/api', () => ({
  configureApiCookieSessionSync: () => {},
  api: {
    settings: { get: async () => ({}), preferences: async () => ({}) },
    history: { beat: async () => ({}) },
    cast: { devices: async () => [] },
    speakers: async () => ({ allowed: false }),
    books: {
      progress: h.progress,
      item: async () => ({ chapters: [{ start: 0, end: 100, title: 'The Gate' }, { start: 100, end: 900, title: 'The Garden' }] }),
    },
  },
}));

import { GlobalAudioPlayer } from '../src/components/GlobalAudioPlayer';
import { listeningProgress } from '../src/lib/listening-progress';
import { sleepTimer } from '../src/lib/sleep-timer';
import { usePlayer, type Track } from '../src/lib/store';

const song = (id: string): Track => ({ id, title: `Song ${id}`, streamUrl: `/s/${id}`, kind: 'music', durationSec: 200 });
const book: Track = {
  id: 'b1:f2', title: 'Book part 2', streamUrl: '/s/b1', kind: 'audiobook', durationSec: 500, timelineOffsetSec: 90, totalDurationSec: 900,
  cast: { source: 'audiobookshelf', itemId: 'b1', fileId: 'f2' },
};

let root: Root, host: HTMLElement, ready: number;
const engine = () => document.querySelector<HTMLAudioElement>('audio[data-aerie-player-engine]')!;
const fire = (name: string) => act(async () => { engine().dispatchEvent(new Event(name)); });
async function show(queue: Track[], index = 0) {
  usePlayer.getState().playQueue(queue, index);
  await act(async () => { root.render(<MemoryRouter><GlobalAudioPlayer /></MemoryRouter>); });
}

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ready = 4;
  vi.spyOn(HTMLMediaElement.prototype, 'readyState', 'get').mockImplementation(() => ready);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { sleepTimer.stop(); root.unmount(); });
  host.remove();
  usePlayer.getState().clear();
  usePlayer.setState({ repeat: 'off' });
  delete (window as any).CloudBoxNative;
  vi.useRealTimers(); vi.restoreAllMocks(); h.progress.mockClear();
});

describe('a download that stalls', () => {
  it('says nothing while there is still sound to play', async () => {
    await show([song('a')]);
    await fire('playing'); await fire('stalled');
    expect(host.textContent).not.toContain('Buffering');
  });

  it('loads again when the sound runs out, then stops with a plain message and continues when back online', async () => {
    await show([song('a')]);
    await fire('playing'); await fire('stalled');
    vi.useFakeTimers();
    ready = 2;
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    load.mockClear();
    await fire('waiting');
    expect(host.textContent).toContain('Buffering');
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(load).toHaveBeenCalledTimes(1);
    await fire('stalled');
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(host.textContent).toContain('too slow');
    expect(usePlayer.getState().playing).toBe(false);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(usePlayer.getState().playing).toBe(true);
  });

  it('keeps what is already in when the data starts coming again', async () => {
    await show([song('a')]);
    await fire('playing'); await fire('stalled');
    vi.useFakeTimers();
    ready = 2;
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    load.mockClear();
    await fire('waiting'); await fire('progress');
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(load).not.toHaveBeenCalled();
    expect(usePlayer.getState().playing).toBe(true);
  });

  it('loads again from the notification after it gave up', async () => {
    (window as any).CloudBoxNative = {};
    await show([song('a')]);
    vi.useFakeTimers();
    ready = 2;
    for (let i = 0; i < 2; i++) { await fire('stalled'); await act(async () => { vi.advanceTimersByTime(10_000); }); }
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    load.mockClear();
    await act(async () => { (window as any).__cbMediaControl('play'); });
    expect(load).toHaveBeenCalledTimes(1);
    expect(usePlayer.getState().playing).toBe(true);
  });

  it('stays silent when the connection returns much later', async () => {
    await show([song('a')]);
    vi.useFakeTimers();
    ready = 2;
    for (let i = 0; i < 2; i++) { await fire('stalled'); await act(async () => { vi.advanceTimersByTime(10_000); }); }
    expect(usePlayer.getState().playing).toBe(false);
    vi.setSystemTime(Date.now() + 60 * 60_000);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(usePlayer.getState().playing).toBe(false);
  });
});

describe('choosing a place from the notification', () => {
  it('keeps it as the place in the book, also while paused', async () => {
    (window as any).CloudBoxNative = {};
    await show([book]);
    await fire('loadedmetadata');
    await act(async () => { usePlayer.getState().setPlaying(false); });
    await act(async () => { (window as any).__cbMediaControl('seek', 60); });
    await listeningProgress.flush();
    expect(h.progress).toHaveBeenLastCalledWith('b1', 150, 900);
  });

  it('waits for a file that is still loading', async () => {
    (window as any).CloudBoxNative = {};
    ready = 0;
    await show([{ ...book, startAt: 20 }]);
    await act(async () => { (window as any).__cbMediaControl('seek', 60); });
    ready = 4;
    await fire('loadedmetadata');
    expect(engine().currentTime).toBe(60);
  });
});

it('sleeps at the end of a track that is on repeat', async () => {
  await show([song('a')]);
  usePlayer.setState({ repeat: 'one' });
  sleepTimer.setEndOfTrack();
  await fire('ended');
  expect(usePlayer.getState().playing).toBe(false);
  expect(sleepTimer.mode()).toBeNull();
});

it('names the chapter that plays in the full screen player', async () => {
  await show([book]);
  await act(async () => { usePlayer.getState().setProgress(5, 500); });
  await act(async () => { host.querySelector<HTMLElement>('[title="Open now playing"]')!.click(); });
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('The Gate');
  await act(async () => { usePlayer.getState().setProgress(20, 500); });
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('The Garden');
});
