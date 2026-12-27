// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
const mocks = vi.hoisted(() => ({
  dashboard: vi.fn(), search: vi.fn(), upload: vi.fn(),
  movies: vi.fn(), series: vi.fn(), albums: vi.fn(), resumeVideo: vi.fn(), recommendations: vi.fn(), audiobooks: vi.fn(), favorites: vi.fn(),
  recent: vi.fn(async () => []),
}));
vi.mock('../src/lib/api', () => ({ api: { ...mocks, media: mocks, books: { audiobooks: mocks.audiobooks, resume: mocks.resumeVideo, recent: mocks.audiobooks }, files: { upload: mocks.upload }, url: (s: string) => s } }));
vi.mock('../src/lib/store', () => ({
  useAuth: () => ({ user: { id: 1, displayName: 'Tester', features: {} } }),
  usePlayer: () => ({ playQueue: vi.fn(), playTrack: vi.fn() }),
  usePlayerControls: () => ({ playQueue: vi.fn(), playTrack: vi.fn() }),
  useUi: () => ({ searchOpen: true, setSearchOpen: vi.fn() }), toast: vi.fn(),
}));
vi.mock('../src/components/media', () => ({ PosterCard: ({ item }: any) => <div>{item.name}</div>, VideoPlayer: () => null }));
import Dashboard from '../src/pages/Dashboard';
import { SearchOverlay } from '../src/components/SearchOverlay';
import { enqueueUploads, setUploadAccount, useUploadQueue, cancelUpload, uploadProgress } from '../src/lib/upload-queue';
beforeEach(() => {
  vi.clearAllMocks();
  const stored = new Map<string,string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key), clear: () => stored.clear() });
  HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const name of ['movies','series','albums','resumeVideo','audiobooks','favorites'] as const) mocks[name].mockResolvedValue([]);
  mocks.recommendations.mockResolvedValue({ nextUp: [], suggestions: [], recentlyAdded: [] });
});
afterEach(() => { cleanup(); vi.useRealTimers(); setUploadAccount(undefined); vi.unstubAllGlobals(); });
it('dashboard renders available content after its main request fails and retries successfully', async () => {
  mocks.dashboard.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ recentPhotos: [], recentFiles: [] });
  mocks.movies.mockResolvedValue([{ id: 'movie', name: 'Movie still available', type: 'Movie' }]);
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  expect(await screen.findByText('Movie still available')).toBeTruthy();
  expect(await screen.findByRole('alert')).toBeTruthy();
  fireEvent.click(screen.getByText('Try again'));
  expect(await screen.findByText('No files yet — upload to get started.')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('late search responses cannot replace a newer query or repopulate cleared results', async () => {
  vi.useFakeTimers();
  const resolve: ((value: any) => void)[] = [];
  mocks.search.mockImplementation(() => new Promise(done => resolve.push(done)));
  render(<MemoryRouter><SearchOverlay /></MemoryRouter>);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'oldquery' } });
  await act(() => vi.advanceTimersByTimeAsync(300));
  fireEvent.change(input, { target: { value: 'newquery' } });
  await act(() => vi.advanceTimersByTimeAsync(300));
  const result = (title: string) => ({ groups: [{ label: 'Matches', results: [{ id: title, title, link: '/files' }] }] });
  await act(async () => resolve[1](result('New result')));
  expect(screen.getByText('New result')).toBeTruthy();
  await act(async () => resolve[0](result('Obsolete result')));
  expect(screen.queryByText('Obsolete result')).toBeNull();
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByText('New result')).toBeNull();
});
it('upload workers stay bounded, survive page lifetime, and cannot leak into another account', async () => {
  const done: (() => void)[] = [];
  mocks.upload.mockImplementation(() => new Promise<void>(resolve => done.push(resolve)));
  setUploadAccount(11);
  enqueueUploads('/', [1,2,3].map(n => new File([String(n)], `${n}.txt`, { lastModified: 100 })));
  expect(mocks.upload).toHaveBeenCalledTimes(2);
  expect(useUploadQueue.getState().items).toHaveLength(3);
  cancelUpload(useUploadQueue.getState().items[2].id);
  await act(async () => done[0]());
  expect(mocks.upload).toHaveBeenCalledTimes(2);
  setUploadAccount(12);
  await act(async () => done[1]());
  expect(useUploadQueue.getState().items).toHaveLength(0);
  setUploadAccount(11);
  expect(useUploadQueue.getState().items.every(item => !item.file && item.status === 'error')).toBe(true);
});
it('upload progress is weighted by bytes', () => {
  expect(uploadProgress([{ size: 1, pct: 100, status: 'done' }, { size: 999, pct: 0, status: 'uploading' }])).toBe(0);
});
