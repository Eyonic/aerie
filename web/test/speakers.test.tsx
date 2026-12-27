// @vitest-environment jsdom
// The home speakers: private to one account, one request per slider move, and
// plain words when the speaker server is away.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ speakers: vi.fn(), toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { speakers: m.speakers } }));
vi.mock('../src/lib/store', async () => {
  const { create } = await import('zustand');
  return { toast: m.toast, useAuth: create(() => ({ user: { id: 1 } })) };
});

import Speakers from '../src/pages/Speakers';
import { SpeakerBar } from '../src/components/SpeakerBar';
import { useSpeakers } from '../src/lib/speakers';
import { useAuth } from '../src/lib/store';

const song = { itemId: 'a', title: 'Song A', durationSec: 200 };
const home = () => ({
  configured: true, online: true, error: null,
  rooms: [
    { id: 'r1', name: 'Kitchen', speakerIds: ['s1'], online: true, volume: 40, muted: false, sessionId: 'p1' },
    { id: 'r2', name: 'Attic', speakerIds: [], online: false, volume: 0, muted: false, sessionId: null },
  ],
  speakers: [{ id: 's1', name: 'Pi', hostname: 'pi', ip: '', connected: true, volume: 40, muted: false, latency: 0, version: '', lastSeen: 0, roomId: 'r1' }],
  sessions: [{ id: 'p1', streamId: 'x', roomIds: ['r1'], state: 'paused', error: null, index: 0, repeat: 'off', positionSec: 10, track: song, durationSec: 200, queue: [song] }],
});
let answer: (path: string) => unknown;
const sent = () => m.speakers.mock.calls.filter(c => c[0] !== 'GET');
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (page = <Speakers />) => { render(<MemoryRouter>{page}</MemoryRouter>); await wait(50); };

beforeEach(() => {
  vi.useFakeTimers();
  m.speakers.mockReset(); m.toast.mockReset();
  answer = path => (path === '/access' ? { allowed: true } : home());
  m.speakers.mockImplementation(async (method: string, path: string) => (method === 'GET' ? answer(path) : {}));
  useSpeakers.setState({ allowed: null, failed: false, state: null, fetchedAt: 0 });
  useAuth.setState({ user: { id: 1 } } as any);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('dragging through a song seeks once, where the finger lets go', async () => {
  await show();
  const slider = screen.getByLabelText('Playback position') as HTMLInputElement;
  fireEvent.pointerDown(slider);
  for (const value of ['50', '80', '120']) fireEvent.change(slider, { target: { value } });
  expect(slider.value).toBe('120');
  expect(sent()).toHaveLength(0);
  fireEvent.pointerUp(slider);
  await wait(10);
  expect(sent()).toEqual([['POST', '/sessions/p1/control', { action: 'seek', value: 120 }]]);
});

it('keys send the volume once they stop; passing by with Tab sends nothing', async () => {
  await show();
  const slider = screen.getByLabelText('Kitchen volume');
  fireEvent.keyUp(slider, { key: 'Tab' });
  fireEvent.blur(slider);
  await wait(1000);
  expect(sent()).toHaveLength(0);
  for (const value of ['41', '42']) fireEvent.change(slider, { target: { value } });
  await wait(500);
  expect(sent()).toEqual([['POST', '/rooms/r1/volume', { volume: 42, muted: undefined }]]);
});

it('others see that the speakers are private and nothing else', async () => {
  answer = () => ({ allowed: false });
  await show(<><Speakers /><SpeakerBar /></>);
  await wait(20_000);
  expect(screen.getByText('Speakers are private')).toBeTruthy();
  expect(m.speakers.mock.calls.every(c => c[1] === '/access')).toBe(true);
  expect(screen.queryByRole('region')).toBeNull();
});

it('the next person signing in on this device does not see the owner\'s music', async () => {
  await show(<SpeakerBar />);
  expect(screen.getByText('Song A')).toBeTruthy();
  answer = () => ({ allowed: false });
  await act(async () => { useAuth.setState({ user: { id: 2 } } as any); });
  expect(screen.queryByText('Song A')).toBeNull();
  await wait(20_000);
  expect(useSpeakers.getState()).toMatchObject({ allowed: false, state: null });
});

it('a late answer for the previous person does not count for the next one', async () => {
  let late: (value: unknown) => void = () => {};
  answer = () => new Promise(resolve => { late = resolve; });
  await show(<SpeakerBar />);
  await act(async () => { useAuth.setState({ user: { id: 2 } } as any); });
  await act(async () => { late({ allowed: true }); });
  expect(useSpeakers.getState()).toMatchObject({ allowed: null, state: null });
  expect(m.speakers.mock.calls.every(c => c[1] === '/access')).toBe(true);
});

it('a missed answer is not "private": the page says so and recovers by itself', async () => {
  answer = () => { throw Object.assign(new Error('Bad gateway'), { status: 502 }); };
  await show();
  expect(screen.getByText('Speakers are not reachable')).toBeTruthy();
  answer = path => (path === '/access' ? { allowed: true } : home());
  await wait(6000);
  expect(screen.getByLabelText('Kitchen volume')).toBeTruthy();
});

it('explains a failure in plain words', async () => {
  await show();
  m.speakers.mockImplementation(async (method: string, path: string) => {
    if (method === 'GET') return answer(path);
    throw new Error('speaker_server_unavailable (reference 1a2b3c4d)');
  });
  fireEvent.click(screen.getByLabelText('Play'));
  await wait(10);
  expect(m.toast).toHaveBeenCalledWith('Speaker control failed', 'error', 'The speakers do not answer right now. Try again in a minute.');
});
