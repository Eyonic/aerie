// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  users: vi.fn(), invites: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), createInvite: vi.fn(), createUser: vi.fn(), activity: vi.fn(), resetTwoFactor: vi.fn(), toast: vi.fn(),
}));
vi.mock('../src/lib/api', () => ({ api: { admin: mocks, activity: mocks.activity } }));
vi.mock('../src/lib/store', () => {
  const state = { user: { id: 1, username: 'boss', displayName: 'Boss', role: 'admin' } };
  return { useAuth: (pick?: any) => pick ? pick(state) : state, toast: mocks.toast };
});
vi.mock('qrcode', () => ({ default: { toDataURL: async () => 'data:image/png;base64,AA==' } }));
import Admin from '../src/pages/Admin';

const member = { id: 2, username: 'jane', displayName: 'Jane', email: null, role: 'user', avatarColor: '#123456', storageQuotaBytes: null, aiMode: 'local_only', disabledAt: null };
const settings = { publicSharingEnabled: true, externalAiEnabled: false, locationIndexing: true, maxUploadMb: 20480, allowedFileTypes: '*' };
const backdrop = () => screen.getByRole('dialog').parentElement!;
beforeEach(() => {
  vi.resetAllMocks();
  mocks.users.mockResolvedValue([member]);
  mocks.invites.mockResolvedValue({ items: [] });
  mocks.settings.mockResolvedValue(settings);
  mocks.saveSettings.mockResolvedValue({ ok: true });
  mocks.activity.mockResolvedValue([]);
});
afterEach(cleanup);

it('shows the members when only the invitations fail, and offers a retry when the members fail', async () => {
  mocks.invites.mockRejectedValueOnce(new Error('offline'));
  render(<Admin />);
  expect((await screen.findAllByText('Jane')).length).toBeGreaterThan(0);
  cleanup();
  mocks.users.mockRejectedValueOnce(new Error('offline'));
  render(<Admin />);
  expect(await screen.findByText('Could not load the members')).toBeTruthy();
  expect(screen.queryByText('No users found')).toBeNull();
  fireEvent.click(screen.getByText('Try again'));
  expect((await screen.findAllByText('Jane')).length).toBeGreaterThan(0);
});

it('never shows invented settings after a failed load', async () => {
  mocks.settings.mockRejectedValueOnce(new Error('offline'));
  render(<Admin />);
  expect(await screen.findByText('Could not load the settings')).toBeTruthy();
  expect(screen.queryByText('Save settings')).toBeNull();
  fireEvent.click(screen.getByText('Try again'));
  expect(await screen.findByDisplayValue('20480')).toBeTruthy();
});

it('asks before turning off location indexing erases the photo places', async () => {
  render(<Admin />);
  fireEvent.click(await screen.findByLabelText('Location indexing'));
  fireEvent.click(screen.getByText('Save settings'));
  expect(mocks.saveSettings).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Save and erase'));
  await waitFor(() => expect(mocks.saveSettings).toHaveBeenCalledWith({ locationIndexing: false }));
});

it('keeps a filled-in member form on a stray tap or Back, and closes an untouched one', async () => {
  render(<Admin />);
  fireEvent.click(await screen.findByText('Add user'));
  fireEvent.click(backdrop());
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(() => new Promise(done => setTimeout(done, 50)));

  fireEvent.click(screen.getByText('Add user'));
  fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'New Person' } });
  fireEvent.click(backdrop());
  expect(screen.getByText('Discard what you filled in?')).toBeTruthy();
  const question = screen.getByText('Discard what you filled in?').closest<HTMLElement>('[role="dialog"]')!;
  fireEvent.click(within(question).getByText('Cancel'));
  expect(screen.getByDisplayValue('New Person')).toBeTruthy();
  await act(() => new Promise(done => setTimeout(done, 50)));
  // Back asks, Back again cancels the question, and a third Back must ask again instead of leaving the page.
  for (const asks of [true, false, true]) {
    await act(async () => { window.history.back(); await new Promise(done => setTimeout(done, 80)); });
    expect(screen.getByDisplayValue('New Person')).toBeTruthy();
    expect(!!screen.queryByText('Discard')).toBe(asks);
  }
  fireEvent.click(screen.getByText('Discard'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps other edits when two-factor sign-in is reset from the same form', async () => {
  mocks.users.mockResolvedValue([{ ...member, twoFactorEnabled: true }]);
  mocks.resetTwoFactor.mockResolvedValue({});
  render(<Admin />);
  fireEvent.click((await screen.findAllByLabelText('Edit Jane'))[0]);
  fireEvent.change(screen.getByPlaceholderText('Jane Doe'), { target: { value: 'Jane Smith' } });
  fireEvent.click(screen.getByText('Reset 2FA'));
  fireEvent.click(screen.getByText('Click again to confirm'));
  await waitFor(() => expect(screen.queryByText('Two-factor authentication is on')).toBeNull());
  expect(mocks.resetTwoFactor).toHaveBeenCalledWith(2);
  expect(screen.getByDisplayValue('Jane Smith')).toBeTruthy();
});

it('a tap on the text of a section switches it, and the one-time link survives a stray tap', async () => {
  mocks.createInvite.mockResolvedValue({ token: 'secret', invite: { id: 'i', displayName: '', expiresAt: '2030-01-01T00:00:00Z', status: 'active' } });
  render(<Admin />);
  fireEvent.click(await screen.findByText('Invite'));
  fireEvent.click(screen.getByText('Photo library and uploads'));
  expect(screen.getByLabelText('Photos access').getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByText('Create secure invitation'));
  const link = await screen.findByLabelText('Invitation link');
  expect(mocks.createInvite.mock.calls[0][0].features).toMatchObject({ photos: false, files: true });
  fireEvent.click(backdrop());
  expect(link.isConnected).toBe(true);
  fireEvent.click(screen.getByText('Done'));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('the audit log says that it stops at 500 events and searches older ones on request', async () => {
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ id: i + 1, ts: '2026-01-01 10:00:00', username: i === 450 ? 'rare' : 'jane', action: 'login' }));
  mocks.activity.mockImplementation(async (limit: number) => rows(Math.min(limit, 500)));
  render(<Admin />);
  fireEvent.click(await screen.findByText('Audit Log'));
  fireEvent.change(await screen.findByLabelText('Filter the audit log'), { target: { value: 'rare' } });
  expect(screen.getByText('Searched the last 200 events.')).toBeTruthy();
  fireEvent.click(screen.getByText('Search older events'));
  await waitFor(() => expect(screen.getByText('Searched the last 400 events.')).toBeTruthy());
  fireEvent.click(screen.getByText('Search older events'));
  expect(await screen.findByText('Only the last 500 events are shown here.')).toBeTruthy();
});
