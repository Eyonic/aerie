// @vitest-environment jsdom
// The image studio keeps following a picture when the page was left or the connection dropped.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ images: {} as Record<string, any>, toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { images: m.images } }));
vi.mock('../src/lib/store', () => ({
  toast: m.toast, useAuth: (pick: (s: any) => unknown) => pick({ user: { id: 7 } }),
}));

import AIImageStudio from '../src/pages/AIImageStudio';

const pic = (id: string, workflow = 'txt2img') => ({ id, prompt: `prompt ${id}`, url: `/f/${id}`, thumbUrl: `/t/${id}`, createdAt: '2026-01-01 10:00:00', width: 768, height: 768, workflow });
const job = (over: object) => ({ id: 'j1', key: null, prompt: 'an owl', count: 1, status: 'drawing', seconds: 5, waitingFor: null, error: null, ...over });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { render(<MemoryRouter><AIImageStudio /></MemoryRouter>); await wait(50); };
const ask = async () => {
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'an owl' } });
  fireEvent.click(screen.getByRole('button', { name: /^Generate/ }));
  await wait(50);
};

beforeEach(() => {
  vi.useFakeTimers();
  m.toast.mockClear();
  m.images.status = vi.fn(async () => ({ available: true }));
  m.images.gallery = vi.fn(async () => []);
  m.images.active = vi.fn(async () => []);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('shows a picture that is still being made when you come back, and then the picture', async () => {
  m.images.active = vi.fn(async () => [job({ key: 'img-old' })]);
  await open();
  expect(screen.getAllByText(/^Drawing… \d+ s$/).length).toBeGreaterThan(0);
  m.images.active = vi.fn(async () => [job({ key: 'img-old', status: 'done' })]);
  m.images.gallery = vi.fn(async () => [pic('a')]);
  await wait(4000);
  expect(screen.getByRole('button', { name: 'Open picture: prompt a' })).toBeTruthy();
  expect(screen.queryByText(/^Drawing/)).toBeNull();
  expect(m.toast).toHaveBeenCalledTimes(1);
});

it('a dropped connection is not a failure: the picture still arrives', async () => {
  let key = '';
  m.images.generate = vi.fn(async (p: any) => { key = p.key; throw new TypeError('Failed to fetch'); });
  m.images.active = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
  await open();
  await ask();
  await wait(5000);
  expect(screen.getAllByText('No connection. Looking for it…').length).toBeGreaterThan(0);
  expect(m.toast).not.toHaveBeenCalled();
  m.images.active = vi.fn(async () => [job({ key, status: 'done' })]);
  m.images.gallery = vi.fn(async () => [pic('b')]);
  await wait(4000);
  expect(screen.getByRole('button', { name: 'Open picture: prompt b' })).toBeTruthy();
  expect(m.toast.mock.calls.map(c => c[0])).toEqual(['Your picture is ready']);
});

it('tells what goes first, and answers only once when it is ready', async () => {
  let finish = (_: any) => {};
  let key = '';
  m.images.generate = vi.fn((p: any) => { key = p.key; return new Promise(resolve => { finish = resolve; }); });
  m.images.active = vi.fn(async () => [job({ key, status: 'waiting', seconds: 0, waitingFor: 'music' })]);
  await open();
  await ask();
  await wait(1500);
  expect(screen.getAllByText('Waiting: a song goes first').length).toBe(2); // the button and the card
  await act(async () => { finish({ images: [pic('c')] }); });
  await wait(8000);
  expect(screen.queryByText(/^Waiting/)).toBeNull();
  expect(m.toast).toHaveBeenCalledTimes(1);
});

it('explains a refusal in plain words and keeps the text', async () => {
  m.images.generate = vi.fn(async () => { throw Object.assign(new Error('storage_quota_exceeded'), { status: 413 }); });
  await open();
  await ask();
  expect(m.toast).toHaveBeenCalledWith('No picture this time', 'error', expect.stringContaining('Your storage is full'));
  expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe('an owl');
});

it('a gallery that did not load says so instead of looking empty', async () => {
  m.images.gallery = vi.fn(async () => { throw new Error('offline'); });
  await open();
  expect(screen.queryByText('No pictures yet')).toBeNull();
  m.images.gallery = vi.fn(async () => [pic('d', 'assistant:j_123')]);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await wait(50);
  fireEvent.keyDown(screen.getByRole('button', { name: 'Open picture: prompt d' }), { key: 'Enter' });
  await wait(50);
  expect(screen.getByText('Generated')).toBeTruthy();
});

it('older pictures than the first 200 can be reached', async () => {
  m.images.gallery = vi.fn(async (offset = 0) => offset ? [pic('old')] : Array.from({ length: 200 }, (_, i) => pic(`n${i}`)));
  await open();
  fireEvent.click(screen.getByRole('button', { name: /Show older pictures/ }));
  await wait(50);
  expect(m.images.gallery).toHaveBeenLastCalledWith(200);
  expect(screen.getByRole('button', { name: 'Open picture: prompt old' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Show older/ })).toBeNull();
});

it('leaving and coming back tells the ending once, not twice', async () => {
  let finish = (_: any) => {};
  let key = '';
  m.images.generate = vi.fn((p: any) => { key = p.key; return new Promise(resolve => { finish = resolve; }); });
  m.images.active = vi.fn(async () => key ? [job({ key })] : []);
  await open();
  await ask();
  cleanup();
  await open();
  m.images.active = vi.fn(async () => [job({ key, status: 'done' })]);
  m.images.gallery = vi.fn(async () => [pic('e')]);
  await act(async () => { finish({ images: [pic('e')] }); });
  await wait(4000);
  expect(screen.getByRole('button', { name: 'Open picture: prompt e' })).toBeTruthy();
  expect(m.toast).toHaveBeenCalledTimes(1);
});

it('a list that was asked for before the connection dropped does not decide that the request got lost', async () => {
  let drop = () => {}; let list = (_: any) => {}; let key = '';
  m.images.generate = vi.fn((p: any) => { key = p.key; return new Promise((_, reject) => { drop = () => reject(new TypeError('Failed to fetch')); }); });
  await open();
  m.images.active = vi.fn(() => new Promise(resolve => { list = resolve; }));
  await ask();
  await wait(1500);
  await act(async () => { drop(); });
  m.images.active = vi.fn(async () => [job({ key })]);
  await act(async () => { list([]); });
  expect(m.toast).not.toHaveBeenCalled();
  await wait(4000);
  expect(m.toast).not.toHaveBeenCalled();
  expect(screen.getAllByText(/^Drawing/).length).toBeGreaterThan(0);
});

it('a new picture brings back the gallery that had not loaded', async () => {
  m.images.gallery = vi.fn(async () => { throw new Error('offline'); });
  m.images.generate = vi.fn(async () => ({ images: [pic('new')] }));
  await open();
  m.images.gallery = vi.fn(async () => [pic('new'), pic('earlier')]);
  await ask();
  expect(screen.getByRole('button', { name: 'Open picture: prompt earlier' })).toBeTruthy();
});
