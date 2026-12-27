// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const m = vi.hoisted(() => ({ backups: {} as Record<string, any>, toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { backups: m.backups } }));
vi.mock('../src/lib/store', () => ({ toast: m.toast }));

import Backups from '../src/pages/Backups';

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const configuration = (extra = {}) => ({ retention: 14, running: false, lastFailure: null,
  nightly: { enabled: true, localTime: '03:00', timeZone: 'UTC', nextRunAt: ago(-5) }, ...extra });
const row = (name: string, hours: number, extra = {}) => ({ name, createdAt: ago(hours), success: true, kind: 'recovery_bundle', sizeBytes: 1000, ...extra });
const status = (hours: number, extra = {}) => ({ key: 'db', name: 'Aerie recovery bundle', lastRun: ago(hours), success: true, sizeBytes: 1000, ...extra });
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  m.toast.mockReset();
  vi.stubGlobal('fetch', vi.fn(async () => ({ headers: new Headers() })));
  Object.assign(m.backups, {
    list: async () => [status(2)], history: async () => [row('good', 2)],
    configuration: vi.fn(async () => configuration()), pendingRestore: async () => ({ pending: null }), run: vi.fn(),
  });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('says that the nightly backup failed, although an earlier one is fine', async () => {
  m.backups.configuration = async () => configuration({ lastFailure: { at: ago(1), error: 'source_changed_during_backup:x' } });
  render(<Backups />); await wait();
  expect(screen.queryByText('Healthy')).toBeNull();
  expect(screen.getByRole('alert').textContent).toMatch(/failed 1h ago: A file kept changing/);
});

it('forgets a failure once a newer backup exists', async () => {
  m.backups.configuration = async () => configuration({ lastFailure: { at: ago(3), error: 'x' } });
  render(<Backups />); await wait();
  expect(screen.getAllByText('Healthy').length).toBeGreaterThan(0);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('an unusable newest backup does not hide the good one before it', async () => {
  m.backups.list = async () => [status(1, { success: false })];
  m.backups.history = async () => [row('bad', 1, { success: false, note: 'Files are missing.' }), row('good', 26)];
  render(<Backups />); await wait();
  expect(screen.getByText('Not usable')).toBeTruthy();
  expect(screen.getByText('Files are missing.')).toBeTruthy();
  expect(screen.queryByText('None yet')).toBeNull();
  expect(screen.getByText('Latest of 1 recovery bundle')).toBeTruthy();
});

it('a lost connection during a run is not a failed backup, and the page notices the end', async () => {
  render(<Backups />); await wait();
  let running = true;
  m.backups.run = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
  m.backups.configuration = async () => configuration({ running });
  fireEvent.click(screen.getByText('Run backup now')); await wait();
  expect(m.toast).toHaveBeenCalledTimes(1);
  expect(m.toast.mock.calls[0][0]).toBe('A backup is running');
  expect((screen.getByText('Running…').closest('button') as HTMLButtonElement).disabled).toBe(true);
  running = false;
  await wait(5100);
  expect(screen.getByText('Run backup now')).toBeTruthy();
});

it('explains a refused restore, and never claims that nothing happened after a lost connection', async () => {
  render(<Backups />); await wait();
  const stage = async (error: Error) => {
    m.backups.restore = async () => { throw error; };
    fireEvent.click(screen.getByText('Restore')); await wait(500);
    fireEvent.click(screen.getByText('Validate and stage')); await wait(500);
    return m.toast.mock.calls.at(-1)!;
  };
  expect((await stage(Object.assign(new Error('backup_object_missing'), { status: 422 })))[2]).toMatch(/damaged or incomplete.*Nothing was changed/);
  expect((await stage(new TypeError('Failed to fetch')))[0]).toBe('Connection lost');
  expect((await stage(Object.assign(new Error('Gateway Time-out'), { status: 504 })))[0]).toBe('Connection lost');
});

it('a run that finished while the connection was gone is complete; without any answer it is not called failed', async () => {
  render(<Backups />); await wait();
  m.backups.run = vi.fn(async () => { throw Object.assign(new Error('Gateway Time-out'), { status: 504 }); });
  const history = m.backups.history;
  m.backups.history = async () => [row('new', 0), row('good', 2)];
  fireEvent.click(screen.getByText('Run backup now')); await wait();
  expect(m.toast.mock.calls.map(call => call[0])).toEqual(['Backup complete']);
  m.backups.history = history;
  m.backups.configuration = async () => { throw new TypeError('Failed to fetch'); };
  fireEvent.click(screen.getByText('Run backup now')); await wait();
  expect(m.toast.mock.calls.at(-1)![0]).toBe('Connection lost');
  m.backups.configuration = async () => configuration();
  m.backups.run = vi.fn(async () => { throw Object.assign(new Error('sqlite_integrity_failed'), { status: 422 }); });
  fireEvent.click(screen.getByText('Run backup now')); await wait();
  expect(m.toast.mock.calls.at(-1)![0]).toBe('Backup failed');
});
