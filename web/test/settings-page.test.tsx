// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({
  toast: vi.fn(), setUser: vi.fn(),
  user: { id: 1, username: 'ada', displayName: 'Ada', email: null, avatarColor: '#ec4899', aiMode: 'local_only', features: { photos: false } } as any,
  settings: {} as Record<string, any>, notifications: {} as Record<string, any>,
}));
vi.mock('../src/lib/api', () => ({ api: {
  url: (v: string) => v, settings: m.settings, notifications: m.notifications,
  autorequest: { status: async () => ({ enabled: false, kinds: null }) },
} }));
vi.mock('../src/lib/store', () => ({
  toast: m.toast, useAuth: Object.assign(() => ({ user: m.user }), { getState: () => ({ setUser: m.setUser }) }),
}));

import Settings from '../src/pages/Settings';
import { prepareAvatar } from '../src/lib/avatar-image';

const open = (tab: string) => render(<MemoryRouter initialEntries={[`/settings?tab=${tab}`]}><Settings /></MemoryRouter>);
const on = (name: string) => screen.getByRole('switch', { name }).getAttribute('aria-checked');

beforeEach(() => {
  m.toast.mockClear(); m.setUser.mockClear();
  m.settings.get = vi.fn(async () => ({ preferences: { largeText: true } }));
  m.settings.preferences = vi.fn(async () => ({ preferences: {} }));
  m.settings.password = vi.fn(async () => ({ ok: true }));
  m.settings.twoFa = { status: async () => ({ enabled: false, recoveryCodesRemaining: 0 }), setup: async () => ({ secret: 'ABC', otpauth: 'otpauth://totp/x?secret=ABC' }), enable: vi.fn() };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('saves a preference as soon as it is switched', async () => {
  open('preferences');
  fireEvent.click(await screen.findByRole('switch', { name: 'Reduce motion' }));
  await waitFor(() => expect(m.settings.preferences).toHaveBeenCalledWith({ reduceMotion: true }));
  expect((await screen.findByRole('button', { name: 'Saved' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps the choice after a failed save and offers to save everything again', async () => {
  m.settings.preferences.mockRejectedValueOnce(new Error('offline'));
  open('preferences');
  fireEvent.click(await screen.findByRole('switch', { name: 'High contrast' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save preferences' }));
  await screen.findByRole('button', { name: 'Saved' });
  expect(on('High contrast')).toBe('true');
  expect(m.settings.preferences).toHaveBeenLastCalledWith({ compact: false, reduceMotion: false, highContrast: true, largeText: true, language: 'en' });
});

it('calls a short password too short, however varied it is, and shows a wrong current password at the field', async () => {
  m.settings.password.mockRejectedValueOnce(new Error('wrong_password'));
  open('security');
  fireEvent.change(screen.getByLabelText(/^Current password/), { target: { value: 'old one' } });
  const next = screen.getByLabelText(/^New password/);
  fireEvent.change(next, { target: { value: 'Ab1!Ab1!' } });
  screen.getByText('Too short: 4 more characters');
  fireEvent.change(next, { target: { value: 'four random words here' } });
  screen.getByText('Good');
  const again = screen.getByLabelText(/^Confirm new password/);
  fireEvent.change(again, { target: { value: 'four random' } });
  screen.getByText('The two passwords are not the same yet.');
  fireEvent.change(again, { target: { value: 'four random words here' } });
  fireEvent.keyDown(again, { key: 'Enter' });
  await screen.findByText('That is not your current password.');
});

it('accepts a sign-in code that is pasted with a space in it', async () => {
  open('security');
  fireEvent.click(await screen.findByRole('button', { name: 'Enable 2FA' }));
  fireEvent.change(screen.getByLabelText('Account password'), { target: { value: 'pw' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  const code = await screen.findByPlaceholderText('000000') as HTMLInputElement;
  expect(code.maxLength).toBe(-1);
  fireEvent.change(code, { target: { value: '123 456' } });
  expect(code.value).toBe('123456');
});

it('does not pick a color when the text above the colors is tapped', () => {
  open('profile');
  fireEvent.click(screen.getByText('Avatar color'));
  expect(screen.getByRole('button', { name: 'Select color #ec4899' }).getAttribute('aria-pressed')).toBe('true');
  expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);
});

it('shows a way out when the notification settings do not load', async () => {
  m.notifications.list = async () => [];
  m.notifications.devices = async () => ({ devices: [] });
  m.notifications.prefs = vi.fn(async () => { throw new Error('offline'); });
  open('notifications');
  await screen.findByText('Notification settings could not be loaded.');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
  expect(m.notifications.prefs).toHaveBeenCalledTimes(2);
});

it('saves quick changes one after the other, and a later success does not hide an earlier failure', async () => {
  let fail!: (e: Error) => void;
  m.settings.preferences.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
  open('preferences');
  fireEvent.click(await screen.findByRole('switch', { name: 'Reduce motion' }));
  fireEvent.click(screen.getByRole('switch', { name: 'High contrast' }));
  await waitFor(() => expect(m.settings.preferences).toHaveBeenCalledTimes(1));
  await act(async () => { fail(new Error('offline')); });
  await waitFor(() => expect(m.settings.preferences).toHaveBeenLastCalledWith({ highContrast: true }));
  await screen.findByRole('button', { name: 'Save preferences' });
  expect([on('Reduce motion'), on('High contrast')]).toEqual(['true', 'true']);
});

it('keeps what is typed while the profile is being saved', async () => {
  let done!: (user: any) => void;
  m.settings.profile = vi.fn(() => new Promise(resolve => { done = resolve; }));
  open('profile');
  const name = screen.getByLabelText(/^Display name/) as HTMLInputElement;
  const email = screen.getByLabelText(/^Email/) as HTMLInputElement;
  fireEvent.change(name, { target: { value: 'Ada L ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  fireEvent.change(email, { target: { value: 'ada@example.com' } });
  await act(async () => { done({ ...m.user, displayName: 'Ada L' }); });
  expect([name.value, email.value]).toEqual(['Ada L', 'ada@example.com']);
});

it('makes a large photo a small square, and sends the original when the browser cannot read it', async () => {
  const photo = new File(['x'], 'photo.jpg', { type: 'image/jpeg' });
  const drawImage = vi.fn(), close = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage } as any);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(done => done(new Blob(['small'], { type: 'image/webp' })));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 12000, height: 9000, close })));
  expect((await prepareAvatar(photo)).type).toBe('image/webp');
  expect(drawImage.mock.calls[0].slice(1)).toEqual([1500, 0, 9000, 9000, 0, 0, 512, 512]);
  expect((toBlob.mock.contexts[0] as HTMLCanvasElement).width).toBe(512);
  expect(close).toHaveBeenCalled();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('unreadable'); }));
  expect(await prepareAvatar(photo)).toBe(photo);
});
