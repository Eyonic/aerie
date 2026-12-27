// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ trust: {} as Record<string, any>, fabric: {} as Record<string, any> }));
vi.mock('../src/lib/api', async original => {
  const real = await original<typeof import('../src/lib/api')>();
  return { ...real, api: { ...real.api, deviceTrust: m.trust, deviceFabric: m.fabric,
    drive: { credentials: async () => ({ items: [], mountUrl: '/dav', username: 'ada' }) } } };
});
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:,' } }));
import DeviceHub from '../src/pages/DeviceHub';

const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { render(<MemoryRouter><DeviceHub /></MemoryRouter>); await wait(); };
beforeEach(() => {
  vi.useFakeTimers();
  m.fabric.devices = vi.fn(async () => ({ currentDeviceId: 'me', devices: [{ id: 'me', name: 'Phone', activity: { title: 'Aerie', path: '/music' } }] }));
  m.trust.list = vi.fn(async () => [{ id: 't1', name: 'Laptop', fingerprint: 'abc' }]);
  m.trust.revoke = vi.fn(async () => ({}));
  m.trust.cancelPairing = vi.fn(async () => ({}));
  m.trust.createPairing = vi.fn(async () => ({ id: 'p1', code: 'ABCD-EFGH', qrPayload: 'aerie://pair?a', status: 'waiting' }));
  m.trust.pairing = vi.fn(async () => ({ id: 'p1', status: 'waiting' }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('asks before it signs a device out', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
  expect(m.trust.revoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  await wait();
  expect(m.trust.revoke).toHaveBeenCalledWith('t1');
});

it('keeps the lists when a refresh fails, and says so when nothing could be loaded', async () => {
  await open();
  m.trust.list.mockRejectedValue(new Error('offline'));
  m.fabric.devices.mockRejectedValue(new Error('offline'));
  await wait(30_000);
  expect(screen.getByText('Laptop')).toBeTruthy();
  cleanup();
  await open();
  expect(screen.getByText(/Could not load your paired devices/)).toBeTruthy();
});

it('names only the list that failed', async () => {
  m.trust.list.mockResolvedValue([]);
  m.fabric.devices.mockRejectedValue(new Error('offline'));
  await open();
  expect(screen.getByText(/Could not load your devices/)).toBeTruthy();
  expect(screen.getByText('No paired devices yet.')).toBeTruthy();
});

it('replaces an expired pairing code by a way to get a new one', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: /Pair a device/ }));
  await wait();
  expect(screen.getByText('ABCD-EFGH')).toBeTruthy();
  m.trust.pairing.mockResolvedValue({ id: 'p1', status: 'expired' });
  await wait(2100);
  expect(screen.queryByText('ABCD-EFGH')).toBeNull();
  const asked = m.trust.pairing.mock.calls.length;
  await wait(10_000);
  expect(m.trust.pairing.mock.calls.length).toBe(asked);
  m.trust.createPairing.mockResolvedValue({ id: 'p2', code: 'JKLM-NPQR', qrPayload: 'aerie://pair?b', status: 'waiting' });
  fireEvent.click(screen.getByRole('button', { name: 'Make a new code' }));
  await wait();
  expect(screen.getByText('JKLM-NPQR')).toBeTruthy();
});
