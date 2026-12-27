// @vitest-environment jsdom
// Moving what you are doing to another device: what is sent, and how the other device asks.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

const fabric = vi.hoisted(() => ({} as Record<string, any>));
vi.mock('../src/lib/api', async original => {
  const real = await original<typeof import('../src/lib/api')>();
  return { ...real, api: { ...real.api, deviceFabric: fabric } };
});

import { ContinuityButton, ContinuityReceiver } from '../src/components/Continuity';
import { activityLabel } from '../src/lib/activity-label';
import { usePlayer, useToasts, type Track } from '../src/lib/store';

const part: Track = {
  id: 'book:2', title: 'Part 2', workTitle: 'The Book', kind: 'audiobook',
  streamUrl: '/api/books/file/book/2', timelineOffsetSec: 3600, totalDurationSec: 7200,
};
const handoff = (id: string, path = '/audiobooks', extra = {}) => ({ id, kind: 'handoff', payload: { path, title: 'Aerie', ...extra } });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
let push: (event: any) => void;
const Where = () => <p data-testid="path">{useLocation().pathname}</p>;
const show = async (node: React.ReactNode) => {
  render(<MemoryRouter initialEntries={['/music']}>{node}<Where /></MemoryRouter>);
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers();
  usePlayer.getState().clear();
  useToasts.setState({ toasts: [] });
  Object.assign(fabric, {
    presence: vi.fn(async () => ({ messages: [] })), offline: vi.fn(async () => ({ ok: true })), ack: vi.fn(async () => ({})),
    subscribe: vi.fn((on: any) => { push = on; return () => {}; }), send: vi.fn(async (_id: string, _kind: string, payload: any) => ({ payload })),
    devices: vi.fn(async () => ({ currentDeviceId: 'me', devices: [{ id: 'me', name: 'Phone' }, { id: 'pc', name: 'PC', trusted: true }] })),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('names the page or what is playing instead of the tab title', () => {
  expect(activityLabel({ title: 'Aerie', path: '/movies?item=1' })).toBe('Movies');
  expect(activityLabel({ title: 'The Book', path: '/movies' })).toBe('The Book');
  expect(activityLabel({ path: '/unknown' })).toBe('Aerie is open');
  expect(activityLabel(null)).toBe('Aerie is open');
});

it('sends the exact place in a book and pauses here', async () => {
  usePlayer.getState().playQueue([part]);
  usePlayer.getState().setProgress(42, 3600);
  await show(<ContinuityButton />);
  fireEvent.click(screen.getByLabelText('Continue on another device'));
  await flush();
  fireEvent.click(screen.getByRole('menuitem', { name: 'PC' }));
  await flush();
  expect(fabric.send).toHaveBeenCalledWith('pc', 'handoff', expect.objectContaining({
    title: 'The Book', audio: expect.objectContaining({ playing: true, position: 42 }),
  }));
  expect(usePlayer.getState().playing).toBe(false);
});

it('keeps playing here when the other device cannot play it', async () => {
  fabric.send = vi.fn(async () => ({ payload: { path: '/music' } }));
  usePlayer.getState().playQueue([part]);
  await show(<ContinuityButton />);
  fireEvent.click(screen.getByLabelText('Continue on another device'));
  await flush();
  fireEvent.click(screen.getByRole('menuitem', { name: 'PC' }));
  await flush();
  expect(usePlayer.getState().playing).toBe(true);
  expect(useToasts.getState().toasts[0].body).not.toContain('Paused here');
});

it('keeps playing here when sending fails', async () => {
  fabric.send = vi.fn(async () => { throw new Error('offline'); });
  usePlayer.getState().playQueue([part]);
  await show(<ContinuityButton />);
  fireEvent.click(screen.getByLabelText('Continue on another device'));
  await flush();
  fireEvent.click(screen.getByRole('menuitem', { name: 'PC' }));
  await flush();
  expect(usePlayer.getState().playing).toBe(true);
  expect(useToasts.getState().toasts.map(t => t.title)).toEqual(['Could not send to PC']);
});

it('asks once, even when a late presence reply still carries the answered handoff', async () => {
  const message = handoff('m1', '/audiobooks', { audio: { queue: [part], index: 0, position: 42, playing: true } });
  fabric.presence = vi.fn(async () => ({ messages: [message] }));
  fabric.ack = vi.fn(async () => { throw new Error('offline'); });
  await show(<ContinuityReceiver />);
  expect(screen.getByText('Audiobooks')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await flush();
  expect(screen.getByTestId('path').textContent).toBe('/audiobooks');
  expect(usePlayer.getState().current).toMatchObject({ startAt: 42, timelineOffsetSec: 3600, workTitle: 'The Book' });
  expect(fabric.presence.mock.calls.length).toBeGreaterThan(1);
  expect(screen.queryByText('Continue here?')).toBeNull();
});

it('offers the newest handoff and stops asking after five minutes', async () => {
  const waiting = [handoff('old', '/music'), handoff('new', '/photos')];
  fabric.presence = vi.fn(async () => ({ messages: waiting }));
  await show(<ContinuityReceiver />);
  expect(screen.getByText('Photos')).toBeTruthy();
  act(() => push({ type: 'message', message: handoff('newer', '/files') }));
  expect(screen.getByText('Files')).toBeTruthy();
  fabric.presence.mockRejectedValue(new Error('offline'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000 + 10); });
  expect(screen.queryByText('Continue here?')).toBeNull();
});

it('drops the question once the server no longer has it, but not for a reply that was already under way', async () => {
  let reply!: (result: any) => void;
  fabric.presence = vi.fn(() => new Promise(resolve => { reply = resolve; }));
  await show(<ContinuityReceiver />);
  act(() => push({ type: 'message', message: handoff('new', '/files') }));
  await act(async () => reply({ messages: [handoff('old', '/music')] }));
  expect(screen.getByText('Files')).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  await act(async () => reply({ messages: [] }));
  expect(screen.queryByText('Continue here?')).toBeNull();
});
