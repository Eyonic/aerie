// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

const shares = vi.hoisted(() => ({ create: vi.fn() }));
const files = vi.hoisted(() => ({
  list: vi.fn(), usage: vi.fn(), trash: vi.fn(), restore: vi.fn(), delete: vi.fn(), move: vi.fn(), rename: vi.fn(), entry: vi.fn(), mkdir: vi.fn(),
  rawUrl: (p: string) => `/raw${p}`, thumbUrl: (p: string) => `/thumb${p}`,
}));
vi.mock('../src/lib/api', async original => ({ ...await original<any>(), api: { files, shares, users: async () => [], url: (s: string) => s } }));
vi.mock('../src/lib/craft', () => ({ appsFor: () => [], craftApps: async () => [], studioUrl: () => '' }));
vi.mock('../src/components/SharedSpaces', () => ({ SharedSpaces: () => null }));
import Files from '../src/pages/Files';
import { Toaster } from '../src/components/ui';
import { useToasts } from '../src/lib/store';
import { UploadPanel } from '../src/components/UploadPanel';

const entry = (name: string, isFolder = false, parent = '/') => ({ id: name, name, path: `${parent === '/' ? '' : parent}/${name}`, parent, isFolder,
  kind: isFolder ? 'folder' : name.endsWith('.heic') ? 'image' : 'other', size: 5, modifiedAt: '2026-01-01T00:00:00Z', starred: false });
let url = '';
const Where = () => { url = useLocation().pathname + useLocation().search; return null; };
const open = async (at = '/files') => {
  render(<MemoryRouter initialEntries={[at]}><Files /><Toaster /><Where /></MemoryRouter>);
  await screen.findByText('note.bin');
};
beforeEach(() => {
  vi.clearAllMocks();
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v), removeItem: (k: string) => stored.delete(k) });
  useToasts.setState({ toasts: [] });
  files.list.mockImplementation(async (path: string) => ({ path, parent: null, total: 2, offset: 0, breadcrumbs: [{ name: 'Home', path: '/' }],
    entries: path === '/' ? [entry('Trips', true), entry('note.bin')] : [] }));
  files.usage.mockResolvedValue({ usedBytes: 1, quotaBytes: 10, fileCount: 1, byKind: {} });
  files.mkdir.mockResolvedValue({ ok: true });
  for (const name of ['restore', 'delete', 'move', 'rename'] as const) files[name].mockResolvedValue({ ok: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const action = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Actions for note.bin' }));
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};

it.each([['before', 200], ['after', 600]])('a long press stays selected when Android sends its context menu %s our timer', async (_when, at) => {
  await open();
  vi.useFakeTimers();
  const card = screen.getByRole('button', { name: 'Open file note.bin' });
  fireEvent.touchStart(card);
  act(() => { vi.advanceTimersByTime(at as number); });
  const menu = createEvent.contextMenu(card);
  fireEvent(card, menu);
  act(() => { vi.advanceTimersByTime(700); });
  fireEvent.touchEnd(card);
  expect(menu.defaultPrevented).toBe(true);
  expect(screen.getAllByRole('button', { name: 'Deselect note.bin' })[0].getAttribute('aria-pressed')).toBe('true');
});

it('delete offers undo, which restores the newest copy of exactly that path', async () => {
  files.trash.mockResolvedValue([{ id: 'other', originalPath: '/x' }, { id: 'new', originalPath: '/note.bin' }, { id: 'old', originalPath: '/note.bin' }]);
  await open();
  await action('Delete');
  fireEvent.click(await screen.findByRole('button', { name: 'Move to Trash' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
  expect(await screen.findByText('Put back')).toBeTruthy();
  expect(files.restore.mock.calls).toEqual([['new']]);
});

it('move cannot go to the same folder, and undo moves the item back', async () => {
  await open();
  await action('Move to…');
  const dialog = await screen.findByRole('dialog');
  await within(dialog).findByRole('button', { name: 'Trips' });
  const here = () => within(dialog).getByRole('button', { name: 'Move here' }) as HTMLButtonElement;
  expect(here().disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Trips' }));
  await waitFor(() => expect(here().disabled).toBe(false));
  fireEvent.click(here());
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
  await screen.findByText('Put back');
  expect(files.move.mock.calls).toEqual([[['/note.bin'], '/Trips'], [['/Trips/note.bin'], '/']]);
});

it('rename keeps the extension out of the selection and explains a taken name', async () => {
  files.rename.mockRejectedValue(new Error('already_exists'));
  await open();
  await action('Rename');
  const input = await screen.findByRole('textbox', { name: 'New name' }) as HTMLInputElement;
  fireEvent.focus(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([0, 4]);
  fireEvent.change(input, { target: { value: 'taken.bin' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(await screen.findByText(/already something with this name/)).toBeTruthy();
  expect(files.rename).toHaveBeenCalledTimes(1);
});

it('many finished uploads refresh the folder once', async () => {
  await open();
  files.list.mockClear();
  vi.useFakeTimers();
  for (let i = 0; i < 50; i++) window.dispatchEvent(new Event('aerie:upload-complete'));
  await act(() => vi.advanceTimersByTimeAsync(1500));
  expect(files.list).toHaveBeenCalledTimes(1);
});

it('a file opened from search leaves the address, and HEIC falls back to its thumbnail', async () => {
  files.entry.mockResolvedValue(entry('beach.heic'));
  await open('/files?item=%2Fbeach.heic');
  const picture = await screen.findByRole('img', { name: 'beach.heic' });
  await waitFor(() => expect(url).not.toContain('item='));
  fireEvent.error(picture);
  expect(screen.getByRole('img', { name: 'beach.heic' }).getAttribute('src')).toBe('/thumb/beach.heic');
});

it('the upload panel shows running files first, limits its rows and retries all', () => {
  const item = (i: number, status: any) => ({ id: `${i}`, name: `f${i}`, relativePath: `f${i}`, targetPath: '/', size: 1, lastModified: 1, pct: 0, status, file: new File(['x'], `f${i}`), controller: new AbortController() });
  const props = { open: true, setOpen: vi.fn(), onClear: vi.fn(), onRetry: vi.fn(), onCancel: vi.fn(), positionClass: '' };
  const many = Array.from({ length: 200 }, (_, i) => item(i, i < 150 ? 'done' : i === 150 ? 'uploading' : 'queued'));
  const view = render(<UploadPanel {...props} uploads={many} />);
  expect(screen.getByText('f150')).toBeTruthy();
  expect(screen.getByText('and 140 more')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel all' }));
  expect(props.onCancel).toHaveBeenCalledTimes(50);
  view.rerender(<UploadPanel {...props} uploads={[item(1, 'error'), item(2, 'cancelled'), item(3, 'done')]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry all' }));
  expect(props.onRetry.mock.calls).toEqual([['1'], ['2']]);
});

it('a second new folder works while the first refresh is still running', async () => {
  await open();
  files.list.mockImplementation(() => new Promise(() => {}));
  for (const name of ['One', 'Two']) {
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }));
    const field = await screen.findByPlaceholderText('Folder name');
    fireEvent.change(field, { target: { value: name } });
    fireEvent.keyDown(field, { key: 'Enter' });
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByPlaceholderText('Folder name')).toBeNull());
  }
  expect(files.mkdir.mock.calls).toEqual([['/', 'One'], ['/', 'Two']]);
});

it('a double tap on Move here moves once', async () => {
  await open();
  await action('Move to…');
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(await within(dialog).findByRole('button', { name: 'Trips' }));
  const here = within(dialog).getByRole('button', { name: 'Move here' }) as HTMLButtonElement;
  await waitFor(() => expect(here.disabled).toBe(false));
  fireEvent.click(here); fireEvent.click(here);
  await screen.findByRole('button', { name: 'Undo' });
  expect(files.move).toHaveBeenCalledTimes(1);
});

it('Password protect never makes a link without a password of 8 characters', async () => {
  shares.create.mockResolvedValue({ id: 'sh_1', name: 'note.bin', permission: 'view', allowDownload: true, hasPassword: true });
  await open();
  await action('Share');
  fireEvent.click(await screen.findByRole('tab', { name: 'Public link' }));
  const create = () => screen.getByRole('button', { name: 'Create link' }) as HTMLButtonElement;
  expect(create().disabled).toBe(false);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Password protect' }));
  const field = screen.getByLabelText('Share password');
  for (const value of ['', '          ', 'geheim1']) {
    fireEvent.change(field, { target: { value } });
    expect(create().disabled).toBe(true);
    fireEvent.click(create());
  }
  expect(shares.create).not.toHaveBeenCalled();
  expect(screen.getByText('Use at least 8 characters.')).toBeTruthy();
  fireEvent.change(field, { target: { value: 'geheim123' } });
  fireEvent.click(create());
  await waitFor(() => expect(shares.create).toHaveBeenCalledWith(expect.objectContaining({ password: 'geheim123' })));
});

it('Back clears the selection and stays in the folder', async () => {
  await open();
  fireEvent.click(screen.getAllByRole('button', { name: 'Select note.bin' })[0]);
  expect(await screen.findByRole('button', { name: 'Clear selection' })).toBeTruthy();
  act(() => window.history.back());
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Clear selection' })).toBeNull());
  expect(screen.getByText('note.bin')).toBeTruthy();
});

it('Retry also loads the storage numbers that failed', async () => {
  files.usage.mockRejectedValueOnce(new Error('offline'));
  files.list.mockRejectedValueOnce(new Error('offline'));
  render(<MemoryRouter initialEntries={['/files']}><Files /></MemoryRouter>);
  expect((await screen.findAllByText('Could not be loaded right now.')).length).toBeGreaterThan(0);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect((await screen.findAllByText(/1 file ·/)).length).toBeGreaterThan(0);
  expect(screen.queryByText('Could not be loaded right now.')).toBeNull();
});
