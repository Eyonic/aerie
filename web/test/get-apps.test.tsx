// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  apps: vi.fn(), list: vi.fn(), remove: vi.fn(), toast: vi.fn(), setPlaying: vi.fn(), playQueue: vi.fn(),
  pwa: { canInstall: vi.fn(), isStandalone: vi.fn(), install: vi.fn(), onChange: () => () => {} },
}));
vi.mock('../src/lib/api', () => ({ api: { apps: mocks.apps, url: (path: string) => path } }));
vi.mock('../src/lib/pwa', () => ({ pwa: mocks.pwa }));
vi.mock('../src/lib/downloads', () => ({ downloads: {
  supported: () => true, list: mocks.list, remove: mocks.remove, onChange: () => () => {}, totalBytes: () => 5000 } }));
vi.mock('../src/lib/store', () => ({
  toast: mocks.toast, usePlayerControls: () => ({ playQueue: mocks.playQueue, setPlaying: mocks.setPlaying }),
}));
import GetApps from '../src/pages/GetApps';
import Downloads from '../src/pages/Downloads';

const release = (key: string, label: string, build: number | null, extra = {}) => ({
  key, label, kind: 'APK', available: build != null, url: build == null ? null : `/downloads/${key}.apk`, filename: `${key}.apk`,
  sizeBytes: 2_000_000, sha256: 'ab'.repeat(32), version: `1.${build}.0`, build, certificateSha256: 'cd'.repeat(32),
  minServerVersion: null, publishedAt: '2026-12-20T10:00:00Z', notes: null, signatureAlgorithm: null, signatureKeyId: null,
  signature: null, verified: build != null, signatureVerified: false, ...extra,
});
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36';
const device = (ua: string, touch = 5) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua);
  Object.defineProperty(navigator, 'maxTouchPoints', { value: touch, configurable: true });
};
const nativeApp = (version: string, build: number) => {
  window.CloudBoxNative = { appVersion: () => JSON.stringify({ platform: 'android', version, build }) };
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pwa.canInstall.mockReturnValue(false);
  mocks.pwa.isStandalone.mockReturnValue(false);
  mocks.apps.mockResolvedValue({ platforms: [release('windows', 'Windows', null), release('android', 'Android', 25), release('frost', 'Frost Recepten (Android)', 3)] });
  device(ANDROID);
});
afterEach(async () => {
  cleanup();
  delete window.CloudBoxNative;
  vi.restoreAllMocks();
  await new Promise(done => setTimeout(done, 20));
});

it('offers the Android app first on an Android phone and explains the next steps', async () => {
  render(<GetApps />);
  const link = await screen.findByRole('link', { name: 'Download for Android' });
  expect(link.getAttribute('href')).toBe('/downloads/android.apk');
  fireEvent.click(link);
  expect(screen.getByRole('status').textContent).toContain('allow your browser to install apps');
});

it('says there is nothing to install inside an up-to-date Android app', async () => {
  nativeApp('1.25.0', 25);
  render(<GetApps />);
  expect(await screen.findByText(/Up to date · version 1\.25\.0/)).toBeTruthy();
  expect(screen.getByText('You are using the Aerie app')).toBeTruthy();
  expect(screen.queryByText('Add from the browser')).toBeNull();
  expect(screen.queryByText('Update available')).toBeNull();
});

it('names the new and the installed version when the Android app is behind', async () => {
  nativeApp('1.24.0', 24);
  render(<GetApps />);
  expect(await screen.findByText('An update is ready')).toBeTruthy();
  expect(screen.getByText(/Version 1\.25\.0 is ready, you have 1\.24\.0/)).toBeTruthy();
  expect(screen.getAllByRole('link', { name: 'Download update' })).toHaveLength(2);
});

it('never announces an update whose package is not verified', async () => {
  nativeApp('1.24.0', 24);
  mocks.apps.mockResolvedValue({ platforms: [release('android', 'Android', 25, { verified: false })] });
  render(<GetApps />);
  await screen.findByText(/Version 1\.25\.0/);
  expect(screen.queryByText('An update is ready')).toBeNull();
  expect(screen.queryByText('Update available')).toBeNull();
});

it('recognises an iPad and shows the Safari steps on the page', async () => {
  device('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15');
  mocks.pwa.install.mockResolvedValue(false);
  render(<GetApps />);
  fireEvent.click(await screen.findByRole('button', { name: 'Show me how' }));
  expect((await screen.findByRole('status')).textContent).toContain('Tap the Share button');
});

it('does not tell people to install again when Aerie was added from the browser', async () => {
  mocks.pwa.isStandalone.mockReturnValue(true);
  render(<GetApps />);
  expect(await screen.findByText(/You added it from your browser.*app for Android is also in the list below/)).toBeTruthy();
  expect(screen.getByText('Aerie is on this device')).toBeTruthy();
  expect(screen.queryByText(/best choice/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add from the browser' })).toBeNull();
});

it('gives no verdict about updates before the list has loaded or when it fails', async () => {
  nativeApp('1.24.0', 24);
  let fail!: (error: Error) => void;
  mocks.apps.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  render(<GetApps />);
  expect(screen.getByText('Looking for updates…')).toBeTruthy();
  expect(screen.queryByText(/nothing to install/)).toBeNull();
  await act(async () => { fail(new Error('offline')); });
  expect(screen.getByText('The list of apps did not load')).toBeTruthy();
  expect(screen.queryByText(/nothing to install|Up to date/)).toBeNull();
});

it('recognises an Android tablet that asks for the desktop site, not a Linux touch laptop', async () => {
  device('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36');
  mocks.apps.mockResolvedValue({ platforms: [release('linux', 'Linux', 25), release('android', 'Android', 25)] });
  let coarse = true;
  vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
  try {
    const page = render(<GetApps />);
    expect(await screen.findByRole('link', { name: 'Download for Android' })).toBeTruthy();
    page.unmount();
    coarse = false;
    render(<GetApps />);
    expect(await screen.findByRole('link', { name: 'Download for Linux' })).toBeTruthy();
  } finally { vi.unstubAllGlobals(); }
});

const video = { id: 'video:1', url: '/api/media/offline/1', title: 'Saved film', kind: 'video', sizeBytes: 5000, savedAt: 1 };

it('closes a saved video with Back and with Escape and stays on Downloads', async () => {
  mocks.list.mockReturnValue([video]);
  render(<Downloads />);
  const play = await screen.findByRole('button', { name: 'Play Saved film' });
  fireEvent.click(play);
  expect(mocks.setPlaying).toHaveBeenCalledWith(false);
  expect(screen.getByRole('dialog', { name: 'Saved film' })).toBeTruthy();
  await act(async () => { window.history.back(); await new Promise(done => setTimeout(done, 40)); });
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(play);
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('tells when a saved video does not play and when removing fails', async () => {
  mocks.list.mockReturnValue([video]);
  mocks.remove.mockRejectedValue(new Error('offline_account_locked'));
  render(<Downloads />);
  fireEvent.click(await screen.findByRole('button', { name: 'Play Saved film' }));
  fireEvent.error(document.querySelector('video')!);
  expect(screen.getByRole('alert').textContent).toContain('does not play');
  fireEvent.click(screen.getByRole('button', { name: 'Close video' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove Saved film' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove' })); });
  expect(mocks.toast).toHaveBeenCalledWith('Couldn’t remove this download', 'error', expect.any(String));
});
