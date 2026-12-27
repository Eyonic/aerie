// @vitest-environment jsdom
// A guest on a shared link is never sent to the sign-in page, and shared files are not lost or overwritten by accident.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const m = vi.hoisted(() => ({ account: {} as Record<string, any> }));
vi.mock('../src/lib/api', () => ({ api: {
  shares: { publicDownloadUrl: (id: string, path = '') => `/dl/${id}/${path}` }, accountShares: m.account,
} }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn(), usePlayer: (pick: (s: any) => unknown) => pick({ playTrack: vi.fn() }) }));

import SharePage from '../src/pages/SharePage';
import { SharedSpaces } from '../src/components/SharedSpaces';

const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const FOLDER = { id: 'x', name: 'Holiday', hasPassword: false, allowDownload: true, isFolder: true, sizeBytes: null, expiresAt: null };
const file = (name: string, isFolder = false) => ({ name, path: name, isFolder, size: 5, modifiedAt: '', kind: isFolder ? 'folder' : 'text' });
let routes: (url: string) => Response | Promise<Response>;

const open = () => render(<MemoryRouter initialEntries={['/s/x']}><Routes>
  <Route path="/s/:id" element={<SharePage />} /><Route path="/login" element={<p>sign in</p>} />
</Routes></MemoryRouter>);

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async (url: string) => routes(url))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('tells an expired link from a dead one and from a lost connection', async () => {
  routes = () => answer(410);
  open();
  expect(await screen.findByText('This link has expired')).toBeTruthy();
  cleanup();
  routes = () => answer(404);
  open();
  expect(await screen.findByText('This link no longer works')).toBeTruthy();
  cleanup();
  routes = () => { throw new TypeError('offline'); };
  open();
  await screen.findByText('This page could not be loaded');
  routes = url => url.endsWith('/list') ? answer(200, { entries: [file('a.txt')] }) : answer(200, FOLDER);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('a.txt')).toBeTruthy();
});

it('asks for the password again when the unlock has lapsed', async () => {
  let lapsed = false;
  routes = url => url.includes('/list') ? (lapsed ? answer(401) : answer(200, { entries: [file('Day 1', true)] })) : answer(200, { ...FOLDER, hasPassword: true });
  open();
  const folder = await screen.findByRole('button', { name: /Day 1/ });
  lapsed = true;
  fireEvent.click(folder);
  expect(await screen.findByText('Please enter the password again.')).toBeTruthy();
  expect(screen.queryByText('sign in')).toBeNull();
});

it('does not call a lost connection a wrong password', async () => {
  let status = 403;
  routes = url => url.endsWith('/open') ? answer(status) : url.includes('/list') ? answer(401) : answer(200, { ...FOLDER, name: '', hasPassword: true });
  open();
  const unlock = await screen.findByRole('button', { name: 'Unlock' }) as HTMLButtonElement;
  expect(unlock.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'guess' } });
  fireEvent.click(unlock);
  expect(await screen.findByText('That password is not right.')).toBeTruthy();
  status = 502;
  fireEvent.click(unlock);
  expect(await screen.findByText('Could not connect. Please try again.')).toBeTruthy();
});

it('shows a photo from a shared folder when it is tapped', async () => {
  routes = url => url.endsWith('/list') ? answer(200, { entries: [file('beach.jpg')] }) : answer(200, FOLDER);
  open();
  fireEvent.click(await screen.findByRole('button', { name: /beach\.jpg/ }));
  expect((await screen.findByAltText('beach.jpg')).getAttribute('src')).toBe('/dl/x/beach.jpg');
});

const SPACE = { id: 'as_1', name: 'Home', permission: 'editor', isFolder: true, sizeBytes: null, available: true, createdAt: '', updatedAt: '', owner: { displayName: 'Ada' } };
const shared = (name: string, kind = 'text') => ({ id: name, name, path: name, parent: '', kind, mime: '', size: 5, modifiedAt: '', createdAt: '', isFolder: kind === 'folder', starred: false });
const spaces = (links: any[] = []) => render(<SharedSpaces publicShares={links} onRevokePublic={() => {}} onOpenOwned={() => {}} />);

beforeEach(() => {
  Object.assign(m.account, {
    received: async () => [SPACE], owned: async () => [], versions: async () => [], thumbUrl: () => '', rawUrl: () => '',
    list: async (_id: string, path: string) => ({ path, parent: null, breadcrumbs: [{ name: 'Home', path: '' }], entries: path ? [shared('inside.txt')] : [shared('Letters', 'folder'), shared('note.txt')] }),
    content: async () => ({ content: 'hello', revision: 'r1' }), saveContent: vi.fn(async () => ({ revision: 'r2' })),
  });
});

it.each(['storage_offline', ''])('never offers to save over a shared file that could not be read (%s)', async message => {
  m.account.content = async () => { throw new Error(message); };
  spaces();
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  fireEvent.click(await screen.findByRole('button', { name: /^note\.txt/ }));
  await screen.findByText('Could not open this file');
  expect(screen.queryByRole('textbox', { name: /Contents/ })).toBeNull();
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
});

it('asks before unsaved text is thrown away', async () => {
  m.account.versions = async () => [{ id: 'v1', author: 'Ada', createdAt: '2026-01-01T00:00:00Z', sizeBytes: 5 }];
  m.account.restoreVersion = vi.fn(async () => ({ revision: 'r3' }));
  spaces();
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  fireEvent.click(await screen.findByRole('button', { name: /^note\.txt/ }));
  fireEvent.change(await screen.findByLabelText('Contents of note.txt'), { target: { value: 'my long letter' } });
  fireEvent.keyDown(document.activeElement || document.body, { key: 'Escape' });
  await screen.findByText('Close without saving?');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
  expect(m.account.restoreVersion).not.toHaveBeenCalled();
  expect((screen.getByLabelText('Contents of note.txt') as HTMLTextAreaElement).value).toBe('my long letter');
});

it('phone Back goes up one shared folder, and the filter does not hide the next folder', async () => {
  spaces();
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  fireEvent.change(await screen.findByLabelText('Find in shared folder'), { target: { value: 'letters' } });
  fireEvent.click(await screen.findByRole('button', { name: /^Letters/ }));
  expect(await screen.findByText('inside.txt')).toBeTruthy();
  window.history.back();
  expect(await screen.findByText('note.txt')).toBeTruthy();
  window.history.back();
  expect(await screen.findByText('Shared with me')).toBeTruthy();
});

it('says when the list could not be loaded, and marks expired links', async () => {
  const received = m.account.received;
  m.account.received = async () => { throw new TypeError('offline'); };
  spaces();
  await screen.findByText('Could not load what is shared');
  expect(screen.queryByText('Nothing shared yet')).toBeNull();
  m.account.received = received;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Home')).toBeTruthy();
  cleanup();
  spaces([{ id: 'l', name: 'old.zip', path: '/old.zip', expiresAt: '2020-01-01T00:00:00Z' }]);
  await waitFor(() => expect(screen.getByText('Expired')).toBeTruthy());
  expect(screen.queryByLabelText('Copy link for old.zip')).toBeNull();
});

it('shows the open folder after an upload that was started in another one', async () => {
  let finish = () => {};
  m.account.upload = () => new Promise<void>(resolve => { finish = resolve; });
  const { container } = spaces();
  fireEvent.click(await screen.findByRole('button', { name: 'Open' }));
  const folder = await screen.findByRole('button', { name: /^Letters/ });
  fireEvent.change(container.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'x.txt')] } });
  fireEvent.click(folder);
  await screen.findByText('inside.txt');
  finish();
  await waitFor(() => expect(screen.queryByText(/Uploading/)).toBeNull());
  expect(screen.getByText('inside.txt')).toBeTruthy();
  expect(screen.queryByText('note.txt')).toBeNull();
});
