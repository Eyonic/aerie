// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

const mocks = vi.hoisted(() => ({ list: vi.fn(), videos: vi.fn(), mkdir: vi.fn(), upload: vi.fn(), toast: vi.fn(), user: { id: 7, features: {} as Record<string, boolean> } }));
vi.mock('../src/lib/api', () => ({ api: {
  files: { list: mocks.list, mkdir: mocks.mkdir, upload: mocks.upload, rawUrl: (p: string) => `/raw${p}`, videoThumbUrl: (p: string) => `/thumb${p}` },
  media: { videos: mocks.videos, streamUrl: (id: string) => `/stream/${id}` },
} }));
vi.mock('../src/lib/store', () => ({
  toast: mocks.toast,
  useAuth: (pick: (state: any) => unknown) => pick({ user: mocks.user }),
  usePlayer: { getState: () => ({ playing: false }) },
}));
vi.mock('../src/components/media', () => ({
  VideoPlayer: ({ item }: any) => <div data-testid="library-player">{item.name}</div>,
  continuePosition: (position: number) => position, watchLongPauses: () => ({ detach: () => {} }),
}));
import Videos, { folderLabels, scanDriveVideos } from '../src/pages/Videos';
import { loadDriveVideoResume } from '../src/lib/drive-video-resume';
import { setUploadAccount, useUploadQueue } from '../src/lib/upload-queue';

const video = (path: string) => ({ name: path.split('/').pop(), path, parent: path.slice(0, path.lastIndexOf('/')) || '/', kind: 'video', size: 1000, modifiedAt: '2026-07-01T10:00:00Z' });
const dir = (path: string) => ({ name: path.split('/').pop(), path, parent: '/', isFolder: true });
let tree: Record<string, any[]>;
const Where = () => <output data-testid="where">{useLocation().search}</output>;
const open = (at = '/videos') => render(<MemoryRouter initialEntries={[at]}><Videos /><Where /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  HTMLMediaElement.prototype.load = vi.fn(); HTMLMediaElement.prototype.pause = vi.fn();
  HTMLMediaElement.prototype.play = vi.fn(async () => {});
  tree = { '/': [dir('/Videos'), dir('/Trip')], '/Videos': [video('/Videos/beach.mp4')], '/Trip': [] };
  mocks.user.features = {};
  mocks.list.mockImplementation(async (path: string) => ({ entries: tree[path] || [] }));
  mocks.videos.mockResolvedValue([{ id: 'lib1', name: 'Wedding', type: 'Video' }]);
  mocks.mkdir.mockResolvedValue({}); mocks.upload.mockResolvedValue({ saved: [] });
});
afterEach(() => { cleanup(); setUploadAccount(undefined); vi.unstubAllGlobals(); });

it('finds videos in nested folders, skips a folder that fails, and reports an unreadable top folder', async () => {
  tree = { '/': [dir('/A'), dir('/B')], '/A': [dir('/A/C'), video('/A/one.mp4')], '/A/C': [video('/A/C/two.mov')] };
  const list = async (path: string) => { if (path === '/B') throw new Error('gone'); return { entries: tree[path] }; };
  expect((await scanDriveVideos(list)).map(v => v.path).sort()).toEqual(['/A/C/two.mov', '/A/one.mp4']);
  await expect(scanDriveVideos(async () => { throw new Error('offline'); })).rejects.toThrow('offline');
  // The connection drops after the top folder: not "no videos". A folder the server refuses is just skipped.
  const only = (error: Error) => scanDriveVideos(async path => { if (path !== '/') throw error; return { entries: [dir('/A') as any] }; });
  await expect(only(new Error('offline'))).rejects.toThrow('offline');
  await expect(only(Object.assign(new Error('no'), { status: 403 }))).resolves.toEqual([]);
});

it('tells folders with the same name apart', () => {
  expect([...folderLabels(['/Videos', '/Trip/Videos', '/Holiday', '/']).values()]).toEqual(['Videos', 'Trip / Videos', 'Holiday', 'Home']);
});

it('says that loading failed instead of "No videos yet", and Retry works', async () => {
  mocks.list.mockRejectedValueOnce(new Error('offline')); mocks.videos.mockRejectedValueOnce(new Error('offline'));
  open();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('No videos yet')).toBeNull();
  fireEvent.click(screen.getByText('Retry'));
  expect(await screen.findByText('beach')).toBeTruthy();
});

it('opens the library video that search points to, once', async () => {
  open('/videos?item=lib1');
  expect((await screen.findByTestId('library-player')).textContent).toBe('Wedding');
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(''));
});

it('says so when the video from search is gone', async () => {
  open('/videos?item=old');
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('This video is no longer here', 'error'));
});

it('does not call a searched video gone when the library could not be read', async () => {
  mocks.videos.mockRejectedValue(new Error('library is down'));
  open('/videos?item=lib1');
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith('Could not open this video', 'error', 'Try again in a moment.'));
  expect(mocks.toast).not.toHaveBeenCalledWith('This video is no longer here', 'error');
});

it('phone Back closes the player, stays on the page and keeps the place in the video', async () => {
  open();
  fireEvent.click((await screen.findByText('beach')).closest('button')!);
  const player = document.querySelector('[role=dialog] video') as HTMLVideoElement;
  Object.defineProperty(player, 'duration', { value: 100 });
  player.currentTime = 42;
  act(() => { window.history.back(); });
  await waitFor(() => expect(document.querySelector('[role=dialog]')).toBeNull());
  expect(screen.getAllByText('beach').length).toBeGreaterThan(0);
  expect(loadDriveVideoResume(7)['f:/Videos/beach.mp4'].pos).toBe(42);
});

it('on a touch screen the first tap shows the controls and the next one pauses', async () => {
  open();
  fireEvent.click((await screen.findByText('beach')).closest('button')!);
  const player = document.querySelector('[role=dialog] video') as HTMLVideoElement;
  Object.defineProperty(player, 'paused', { value: false });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    act(() => { player.dispatchEvent(new Event('play')); (document.activeElement as HTMLElement)?.blur(); });
    act(() => { vi.advanceTimersByTime(3500); });
    const tap = () => {
      const up = new Event('pointerup', { bubbles: true }); Object.assign(up, { pointerType: 'touch' });
      fireEvent.pointerDown(player); act(() => { player.dispatchEvent(up); }); fireEvent.click(player);
    };
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    tap();
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    tap();
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it('uploads through the shared queue and refreshes without blanking the page', async () => {
  setUploadAccount(7);
  const { container } = open();
  await screen.findByText('beach');
  mocks.videos.mockRejectedValue(new Error('library is down'));
  mocks.upload.mockImplementation(async () => { tree['/Videos'].push(video('/Videos/new.mp4')); return { saved: [] }; });
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'new.mp4', { type: 'video/mp4' }), new File(['x'], 'note.txt')] } });
  await waitFor(() => expect(useUploadQueue.getState().items.map(i => i.name)).toEqual(['new.mp4']));
  expect(mocks.mkdir).toHaveBeenCalledWith('/', 'Videos', { existOk: true });
  expect(screen.getByText('beach')).toBeTruthy();
  expect(await screen.findByText('new')).toBeTruthy();
  expect(screen.getByText('Wedding')).toBeTruthy(); // the part that could not be refreshed stays
});

it('offers no upload to a member without files', async () => {
  mocks.user.features = { files: false };
  open();
  await screen.findByText('Wedding');
  expect(screen.queryByText('Upload')).toBeNull();
  expect(mocks.list).not.toHaveBeenCalled();
});
