// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const m = vi.hoisted(() => ({ apps: vi.fn(), entry: vi.fn(), upload: vi.fn(), toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: {
  craft: { apps: m.apps, state: async () => ({ data: {} }), saveState: async () => ({ ok: true }) },
  files: { entry: m.entry, upload: m.upload, mkdir: async () => ({}), rawUrl: (p: string) => `/raw${p}`,
    list: async () => ({ entries: [], breadcrumbs: [{ name: 'Home', path: '/' }] }) },
} }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, useAuth: (pick: (s: any) => unknown) => pick({ user: { id: 7 } }) }));

import Studio from '../src/pages/Studio';
import { planSave } from '../src/lib/craft';
import { readStudioRecents, rememberStudioFile } from '../src/lib/studio-recent';

const PHOTO = { id: 'photocraft', name: 'PhotoCraft', tagline: 'Photos', opens: ['png', 'psd'], version: '1', url: '/craft/photocraft/' };
const show = (at: string) => render(<MemoryRouter initialEntries={[at]}><Routes>
  <Route path="/studio" element={<Studio />} /><Route path="/studio/:app" element={<Studio />} />
</Routes></MemoryRouter>);
const frame = () => document.querySelector('iframe')!;
const fromFrame = (data: Record<string, unknown>) => act(async () => {
  window.dispatchEvent(new MessageEvent('message', { source: frame().contentWindow, data: { aerieCraft: 1, ...data } }));
});
const saves = (name: string) => fromFrame({ type: 'save', name, mime: 'image/png', bytes: new window.ArrayBuffer(4) });
const uploads = () => m.upload.mock.calls.flatMap(([dir, files]) => files.map((f: File) => `${dir}/${f.name}`));

beforeEach(() => {
  window.localStorage?.clear();
  vi.stubGlobal('ArrayBuffer', window.ArrayBuffer ?? ArrayBuffer);
  m.apps.mockReset().mockResolvedValue([PHOTO]);
  m.entry.mockReset().mockImplementation(async (p: string) => ({ name: p.split('/').pop(), size: 4, isFolder: false, mime: 'image/png', modifiedAt: '2026-01-01' }));
  m.upload.mockReset().mockResolvedValue({ saved: [] });
  m.toast.mockReset();
  vi.stubGlobal('fetch', async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('where a save goes', () => {
  const cat = { path: '/pics/cat.png', name: 'cat.png' }, hat = { path: '/art/hat.png', name: 'hat.png' };
  const plan = (name: string, answers = new Map()) => planSave(name, [hat, cat], answers, hat, '/Creative/PhotoCraft');
  it('replaces only the opened file of that name, also when another was placed into it', () => {
    expect(plan('Cat.PNG')).toEqual({ kind: 'replace', dir: '/pics', name: 'cat.png' });
    expect(plan('other.png')).toEqual({ kind: 'beside', dir: '/art', name: 'other.png', beside: 'hat.png' });
  });
  it('asks when two opened files share the name', () => {
    expect(planSave('cat.png', [cat, { path: '/old/cat.png', name: 'cat.png' }], new Map(), cat, '/x')).toEqual({ kind: 'ask', dir: '/pics', name: 'cat.png' });
  });
  it('does not write a file of this computer over the one of that name in Files', () => {
    expect(planSave('cat.png', [], new Map(), cat, '/x')).toEqual({ kind: 'ask', dir: '/x', name: 'cat.png' });
  });
  it('puts an export in another format next to its own source', () => {
    expect(plan('cat.psd')).toEqual({ kind: 'beside', dir: '/pics', name: 'cat.psd', beside: 'cat.png' });
  });
  it('remembers the name given to an untitled document', () => {
    expect(plan('Untitled.psd', new Map([['untitled.psd', { dir: '/x', name: 'card.psd' }]]))).toEqual({ kind: 'ask', dir: '/x', name: 'card.psd' });
    expect(planSave('Untitled.psd', [], new Map(), null, '/Creative/PhotoCraft')).toEqual({ kind: 'ask', dir: '/Creative/PhotoCraft', name: 'Untitled.psd' });
  });
});

it('does not call the apps missing when the list could not be loaded, and can try again', async () => {
  vi.useFakeTimers();
  m.apps.mockRejectedValue(Object.assign(new Error('Bad gateway'), { status: 502 }));
  show('/studio');
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(screen.queryByText('No creative apps installed')).toBeNull();
  expect(screen.getByText('Could not load Creative Studio')).toBeTruthy();
  m.apps.mockResolvedValue([PHOTO]);
  fireEvent.click(screen.getByText('Try again'));
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByText('PhotoCraft')).toBeTruthy();
});

it('keeps every file of one export', async () => {
  show('/studio/photocraft');
  await waitFor(() => expect(frame()).toBeTruthy());
  for (const name of ['a.png', 'b.png', 'c.png', 'b.png']) await saves(name);
  fireEvent.click(screen.getByText('Save all'));
  await waitFor(() => expect(uploads().sort()).toEqual(['a.png', 'b.png', 'c.png'].map(n => `/Creative/PhotoCraft/${n}`)));
  await waitFor(() => expect(screen.queryByText('Save to Aerie Files')).toBeNull());
});

it('keeps the files and says why when an upload fails', async () => {
  show('/studio/photocraft');
  await waitFor(() => expect(frame()).toBeTruthy());
  await saves('a.png'); await saves('b.png');
  m.upload.mockRejectedValueOnce(Object.assign(new Error('storage_quota_exceeded'), { status: 413 }));
  fireEvent.click(screen.getByText('Save all'));
  await waitFor(() => expect(m.toast).toHaveBeenCalledWith('Save failed', 'error', expect.stringContaining('storage is full')));
  expect(screen.getByLabelText('Files to save').children).toHaveLength(2);
  expect(screen.getByText('Save all')).toBeTruthy();
});

it('drops a file that no longer exists from Recent files and says so', async () => {
  rememberStudioFile(7, { path: '/pics/gone.png', name: 'gone.png', appId: 'photocraft' });
  m.entry.mockRejectedValue(Object.assign(new Error('not_found'), { status: 404 }));
  show('/studio/photocraft?path=%2Fpics%2Fgone.png');
  await waitFor(() => expect(frame()).toBeTruthy());
  await fromFrame({ type: 'ready' });
  await waitFor(() => expect(m.toast).toHaveBeenCalledWith('Could not open file', 'error', 'This file is no longer in Files.'));
  expect(readStudioRecents(7)).toEqual([]);
});

it('offers the chosen name again for the next save of a new document', async () => {
  show('/studio/photocraft');
  await waitFor(() => expect(frame()).toBeTruthy());
  await saves('Untitled.png');
  fireEvent.change(document.querySelector('input.input')!, { target: { value: 'card.png' } });
  fireEvent.click(screen.getByText('Save'));
  await waitFor(() => expect(uploads()).toEqual(['/Creative/PhotoCraft/card.png']));
  await waitFor(() => expect(screen.queryByText('Save to Aerie Files')).toBeNull());
  await saves('Untitled.png');
  expect((document.querySelector('input.input') as HTMLInputElement).value).toBe('card.png');
  expect(screen.getByText(/This replaces the card.png you saved before/)).toBeTruthy();
  fireEvent.change(document.querySelector('input.input')!, { target: { value: 'second.png' } });
  expect(screen.queryByText(/This replaces/)).toBeNull();
});

it('says so when an editor does not start, and can load it again', async () => {
  vi.useFakeTimers();
  show('/studio/photocraft');
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
  const first = frame();
  fireEvent.click(screen.getByText('Try again'));
  expect(frame()).not.toBe(first);
  expect(screen.queryByText(/taking longer than usual/)).toBeNull();
  await fromFrame({ type: 'ready' });
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(screen.queryByText(/taking longer than usual/)).toBeNull();
});
