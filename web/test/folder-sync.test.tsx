// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ sync: {} as Record<string, any>, dedup: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, sync: m.sync, dedup: m.dedup } }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn() }));

import FolderSync, { syncReason } from '../src/pages/FolderSync';

const fail = async () => { throw new Error('offline'); };
const show = () => render(<MemoryRouter><FolderSync /></MemoryRouter>);
beforeEach(() => {
  Object.assign(m.sync, { bases: async () => ({ bases: [] }), conflicts: async () => ({ items: [] }), resolveConflict: vi.fn(async () => ({})) });
  Object.assign(m.dedup, { last: async () => ({ type: null, status: 'idle', progress: 0 }) });
});
afterEach(() => { cleanup(); delete window.CloudBoxNative; });

it('a failed load is not shown as "all fine" or "nothing synced", and can be retried', async () => {
  Object.assign(m.sync, { bases: fail, conflicts: fail });
  show();
  await screen.findByText('Could not check for conflicts.');
  const servers = await screen.findByText('Could not load your synced folders.');
  expect(screen.queryByText('No unresolved conflicts.')).toBeNull();
  expect(screen.queryByText('Nothing synced yet')).toBeNull();
  m.sync.bases = async () => ({ bases: [{ base: 'Sync/Papers', files: 1, bytes: 10, lastChange: 0 }] });
  fireEvent.click(within(servers.parentElement!).getByRole('button', { name: 'Try again' }));
  await screen.findByText('Papers');
});

it('the bin on the phone asks first and codes become sentences', async () => {
  const syncRemove = vi.fn();
  window.CloudBoxNative = {
    syncList: () => JSON.stringify({ folders: [{ uri: 'content://a', label: 'Papers', health: { state: 'error', message: 'http_503' } }] }),
    syncStatus: () => JSON.stringify({ running: false, lastResult: 'uploaded 1', lastRun: 1 }), syncRemove,
  };
  show();
  await screen.findByText('1 file uploaded');
  screen.getByText('The server could not do this now. The next run tries again.');
  fireEvent.click(screen.getByRole('button', { name: 'Remove Papers' }));
  expect(syncRemove).not.toHaveBeenCalled();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(syncRemove).toHaveBeenCalledWith('content://a'));
});

it('keeps readable messages and never shows a bare code', () => {
  expect(syncReason('3 up, 2 down, 0 removed, 0 conflicts')).toBe('3 up, 2 down, 0 removed, 0 conflicts');
  expect(syncReason('')).toBe('');
  for (const code of ['unauthorized', 'upload_507', 'http_409', 'local_conflict_name_collision', 'sync_failed', 'Unable_to_resolve_host']) {
    expect(syncReason(code)).toMatch(/^[A-Z][^_]+\.$/);
  }
});
