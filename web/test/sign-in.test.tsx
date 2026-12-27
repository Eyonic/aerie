// @vitest-environment jsdom
// Signing in: right place afterwards, clear errors, and a server that is away is not a sign-out.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';

const h = vi.hoisted(() => ({ auth: null as any, inspect: null as any, accept: null as any, pair: null as any }));
vi.mock('../src/lib/store', async () => {
  const { create } = await import('zustand');
  h.auth = create(() => ({}));
  return { useAuth: h.auth };
});
vi.mock('../src/lib/api', () => ({ setToken: vi.fn(), api: { invite: { inspect: (t: string) => h.inspect(t), accept: (t: string, d: any) => h.accept(t, d) } } }));
vi.mock('../src/lib/native-device', () => ({ hasNativeDeviceIdentity: () => true, pairCurrentNativeDevice: (c: string) => h.pair(c) }));
vi.mock('../src/components/VaseArt', () => ({ VaseArt: () => null }));

import Login from '../src/pages/Login';
import Join from '../src/pages/Join';
import PairDevice from '../src/pages/PairDevice';

const user = { id: 1, displayName: 'Ada' };
const Where = () => { const l = useLocation(); return <p>{`at ${l.pathname}${l.search}`}</p>; };
const open = (url: string) => render(<MemoryRouter initialEntries={[url]}><Routes>
  <Route path="/login" element={<Login />} /><Route path="/join/:token" element={<Join />} /><Route path="/pair" element={<PairDevice />} /><Route path="*" element={<Where />} />
</Routes></MemoryRouter>);
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  sessionStorage.clear();
  h.auth.setState({ user: null, loading: false, unreachable: false, init: vi.fn(async () => {}), logout: vi.fn(), setUser: vi.fn(),
    login: vi.fn(async () => { h.auth.setState({ user }); return 'ok'; }) }, true);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it('returns to the page where the session ended', async () => {
  open(`/login?from=${encodeURIComponent('/music?tab=albums')}`);
  expect(screen.getByRole('status').textContent).toContain('You were signed out');
  type('Username', ' ada '); type('Password', 'secret'); press('Sign in');
  await screen.findByText('at /music?tab=albums');
  expect(h.auth.getState().login).toHaveBeenCalledWith('ada', 'secret', undefined);
});

it.each(['//evil.test', '/\\evil.test', '/\t/evil.test', 'https://evil.test'])('never returns to another site: %s', async from => {
  open(`/login?from=${encodeURIComponent(from)}`);
  type('Username', 'ada'); type('Password', 'secret'); press('Sign in');
  await screen.findByText('at /');
});

it('does not bounce forever between a refusing page and a session that is fine', async () => {
  h.auth.setState({ user });
  open('/login?from=%2Fphotos'); await screen.findByText('at /photos'); cleanup();
  open('/login?from=%2Fphotos'); await screen.findByText('at /');
});

it('asks for what is missing without spending a sign-in attempt', () => {
  open('/login');
  press('Sign in');
  expect(screen.getByRole('alert').textContent).toBe('Enter your username.');
  type('Username', 'ada'); press('Sign in');
  expect(screen.getByRole('alert').textContent).toBe('Enter your password.');
  expect(document.activeElement).toBe(screen.getByLabelText('Password'));
  expect(h.auth.getState().login).not.toHaveBeenCalled();
});

it('tells a wrong password from a server that is away, and hides the password again', async () => {
  h.auth.setState({ login: vi.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { status: 401 })).mockRejectedValueOnce(new TypeError('Failed to fetch')) });
  open('/login');
  type('Username', 'ada'); type('Password', 'wrong');
  press('Show password');
  expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('text');
  press('Sign in');
  await screen.findByText('Wrong username or password.');
  expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('password');
  expect(document.activeElement).toBe(screen.getByLabelText('Password'));
  press('Sign in');
  await screen.findByText(/cannot be reached/);
});

it('lets go of the code step when another account is typed', async () => {
  h.auth.setState({ login: vi.fn(async () => 'needs2fa') });
  open('/login');
  type('Username', 'ada'); type('Password', 'secret'); press('Sign in');
  await screen.findByLabelText('Authentication or recovery code');
  type('Username', 'bob');
  expect(screen.queryByLabelText('Authentication or recovery code')).toBeNull();
});

it('keeps asking a server that is away and opens the page when it answers', async () => {
  vi.useFakeTimers();
  const init = vi.fn(async () => { h.auth.setState({ user, unreachable: false }); });
  h.auth.setState({ unreachable: true, init });
  open('/login?from=%2Fphotos');
  expect(screen.getByRole('status').textContent).toContain('cannot be reached');
  await act(async () => { await vi.advanceTimersByTimeAsync(5_100); });
  expect(init).toHaveBeenCalledOnce();
  expect(screen.getByText('at /photos')).toBeTruthy();
});

it('gives a slow server the time to answer instead of cancelling its own check', async () => {
  vi.useFakeTimers();
  const init = vi.fn(() => new Promise<void>(resolve => { setTimeout(resolve, 12_000); }));
  h.auth.setState({ unreachable: true, init });
  open('/login');
  await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
  expect(init).toHaveBeenCalledOnce();
  await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
  expect(init).toHaveBeenCalledTimes(2);
});

it('an invitation that could not be checked can be tried again', async () => {
  h.inspect = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValueOnce({ displayName: 'Ada', email: null, role: 'user', expiresAt: '2030-01-01T00:00:00Z' });
  h.accept = vi.fn(async () => ({}));
  let finish!: () => void;
  h.auth.setState({ login: vi.fn(() => { h.auth.setState({ user }); return new Promise(resolve => { finish = () => resolve('ok'); }); }) });
  open('/join/abc');
  await screen.findByText('Aerie cannot be reached');
  press('Try again');
  await screen.findByText('Create your Aerie account');
  type('Username', 'ada '); type('Password', 'twelve letters'); type('Confirm password', 'twelve letters'); press('Create account');
  await waitFor(() => expect(h.auth.getState().user).toBe(user));
  expect(h.accept.mock.calls[0][1].username).toBe('ada');
  expect(screen.queryByText(/already signed in/)).toBeNull();
  await act(async () => finish());
  await screen.findByText('at /');
});

it('a spent invitation still says so', async () => {
  h.inspect = async () => { throw Object.assign(new Error('invite_not_found'), { status: 404 }); };
  open('/join/abc');
  await screen.findByText('Invitation unavailable');
});

it('explains a refused pairing code in words', async () => {
  h.pair = async () => { throw new Error("Error invoking remote method 'pair': Error: invalid_or_expired_pairing"); };
  open('/pair?code=ABCD-EFGH');
  expect((await screen.findByRole('alert')).textContent).toMatch(/^This code is wrong, used or expired/);
});

it('says that signing out still has to finish instead of trying to get back in', () => {
  h.auth.setState({ unreachable: true, signOutWaiting: true });
  open('/login');
  expect(screen.getByRole('status').textContent).toContain('You are signed out here.');
});
