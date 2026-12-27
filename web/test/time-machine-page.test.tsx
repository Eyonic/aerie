// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TimeMachine, { folderChanges } from '../src/pages/TimeMachine';

const entry = (path: string, type: 'file' | 'directory' = 'file') => ({ path, type, size: 5, mtimeMs: 1, mode: 420 });
const snap = (id: string, createdAt: string, label: string | null) =>
  ({ id, createdAt, label, entryCount: 3, fileCount: 2, totalBytes: 10, warningCount: 0, manifestHash: 'x' });
const diff = {
  status: 'complete', against: 'current', path: '/', total: 2, offset: 0, limit: 1000,
  summary: { added: 0, removed: 1, modified: 1, typeChanged: 0, unchanged: 0 },
  changes: [
    { path: '/Docs/deep/lost.txt', change: 'removed', before: entry('/Docs/deep/lost.txt') },
    { path: '/note.txt', change: 'modified', before: entry('/note.txt'), after: entry('/note.txt') },
  ],
};
let restores: any[] = [];
let restoreReply: () => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  restores = [];
  restoreReply = () => json({ destinationPath: '/note.txt', restored: 1, skipped: 0, replaced: true, sync: { reconciled: true } });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    const target = new URL(url, 'http://x');
    const path = target.searchParams.get('path');
    if (url.endsWith('/restore')) { restores.push(JSON.parse(init.body)); return restoreReply(); }
    if (url.endsWith('/snapshots')) return json({ snapshots: [snap('new', '2026-12-20T10:00:00Z', 'Automatic snapshot'), snap('old', '2026-12-10T10:00:00Z', 'Before trip')] });
    if (url.endsWith('/tasks/latest')) return json({ task: null });
    if (url.endsWith('/retention')) return json({ enabled: true });
    if (target.pathname.endsWith('/diff')) return json(diff);
    if (path === '/Docs') return target.pathname.includes('/old/') ? json({ error: 'snapshot_path_not_found' }, 404)
      : json({ path, entry: entry('/Docs', 'directory'), entries: [entry('/Docs/deep', 'directory')], warnings: [] });
    return json({ path: '/', entry: entry('/', 'directory'), entries: [entry('/Docs', 'directory'), entry('/note.txt')], warnings: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const open = () => render(<MemoryRouter><TimeMachine /></MemoryRouter>);

it('counts lost files per folder', () => {
  expect(folderChanges(diff as any, '/').get('/Docs')).toEqual({ missing: 1, changed: 0 });
  expect(folderChanges(diff as any, '/Docs').get('/Docs/deep')).toEqual({ missing: 1, changed: 0 });
  expect(folderChanges(diff as any, '/').has('/note.txt')).toBe(false);
});

it('keeps the open folder when another moment is chosen, and explains when it is not there', async () => {
  open();
  expect(await screen.findByText('1 missing')).toBeTruthy();
  fireEvent.click(screen.getByText('Docs'));
  await screen.findByText('deep');
  fireEvent.click(screen.getByText('Before trip'));
  await screen.findByText('This folder is not in this snapshot');
  fireEvent.click(screen.getByRole('button', { name: 'Show all files' }));
  await screen.findByText('note.txt');
});

it('replace says where the current file goes and shows the result', async () => {
  open();
  fireEvent.click(await screen.findByText('note.txt'));
  fireEvent.click(screen.getByRole('radio', { name: /^Replace/ }));
  expect(screen.getByText(/The current file moves to Trash/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  await screen.findByText('Restore finished');
  expect(restores).toEqual([{ path: '/note.txt', destinationPath: '/note.txt', mode: 'overwrite' }]);
  expect(screen.getByRole('link', { name: 'Trash' }).getAttribute('href')).toBe('/files?tab=trash');
});

it('restoring everything can only go into a new folder', async () => {
  open();
  await screen.findByText('note.txt');
  fireEvent.click(screen.getByRole('button', { name: 'Restore this folder' }));
  expect((screen.getByRole('radio', { name: /^Replace/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Restore' , hidden: false }));
  await waitFor(() => expect(restores).toEqual([{ path: '/', mode: 'rename' }]));
});

it('a failed restore stays open with a plain explanation', async () => {
  restoreReply = () => json({ error: 'time_machine_busy' }, 409);
  open();
  fireEvent.click(await screen.findByText('note.txt'));
  const buttons = screen.getAllByRole('button', { name: 'Restore' });
  fireEvent.click(buttons[buttons.length - 1]);
  expect((await screen.findByRole('alert')).textContent).toContain('Another snapshot or restore is still running');
  // 5xx answers carry a reference number; the plain text must still be found.
  restoreReply = () => json({ error: 'storage_quota_exceeded', requestId: '12345678-aaaa' }, 507);
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('not enough free space in your cloud'));
});

it('a snapshot made by hand without a label is not called automatic', async () => {
  const reply = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => url.endsWith('/snapshots')
    ? json({ snapshots: [snap('mine', '2026-12-20T10:00:00Z', null)] }) : reply(url, init)));
  open();
  expect(await screen.findByText(/^Made by hand/)).toBeTruthy();
  expect(screen.queryByText(/^Automatic (·|snapshot)/)).toBeNull();
});
