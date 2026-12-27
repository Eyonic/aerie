// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const m = vi.hoisted(() => ({ api: {} as Record<string, any>, toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { integrations: m.api } }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, useAuth: () => ({ user: { role: 'admin' } }) }));

import Integrations from '../src/pages/Integrations';

let fields: Record<string, any>;
beforeEach(() => {
  m.toast.mockClear();
  fields = { LIDARR_URL: { value: 'http://old', set: true, source: 'app' }, LIDARR_API_KEY: { set: true, source: 'app' } };
  m.api.get = vi.fn(async () => ({ fields: { ...fields } }));
  m.api.save = vi.fn(async (c: Record<string, string>) => { for (const [k, v] of Object.entries(c)) fields[k] = k.endsWith('_KEY') ? { set: !!v, source: 'app' } : { value: v, set: !!v, source: 'app' }; return { ok: true }; });
  m.api.test = vi.fn(async () => ({ ok: true, detail: 'Lidarr 2' }));
});
afterEach(cleanup);

async function lidarr() {
  render(<Integrations />);
  const card = (await screen.findByText('Lidarr')).closest('form')!;
  const ui = within(card);
  return { card, ui, url: ui.getByLabelText('Server URL') as HTMLInputElement, key: ui.getByLabelText('API key') as HTMLInputElement, test: ui.getByRole('button', { name: 'Test' }) as HTMLButtonElement };
}

it('forgets a test result as soon as a value changes, also one still on its way', async () => {
  const { ui, url, test } = await lidarr();
  fireEvent.click(test);
  await ui.findByText('Lidarr 2');
  fireEvent.change(url, { target: { value: 'http://new' } });
  expect(ui.queryByText('Lidarr 2')).toBeNull();
  expect(test.disabled).toBe(true);
  ui.getByText('Save first, then test');
  fireEvent.change(url, { target: { value: 'http://old' } });
  expect(ui.queryByText('Lidarr 2')).toBeNull();

  let answer!: (v: unknown) => void;
  m.api.test = vi.fn(() => new Promise(r => { answer = r; }));
  fireEvent.click(test);
  fireEvent.change(url, { target: { value: 'http://new' } });
  answer({ ok: true, detail: 'late' });
  await new Promise(r => setTimeout(r, 10));
  fireEvent.change(url, { target: { value: 'http://old' } });
  expect(ui.queryByText('late')).toBeNull();
});

it('saves with Enter, tests the new values at once and empties the key field', async () => {
  const { card, ui, key } = await lidarr();
  expect(key.value).toBe('');
  fireEvent.change(key, { target: { value: ' new-key ' } });
  fireEvent.submit(card);
  await ui.findByText('Lidarr 2');
  expect(m.api.save).toHaveBeenCalledWith({ LIDARR_API_KEY: 'new-key' });
  expect(m.api.test).toHaveBeenCalledWith('lidarr');
  expect(key.value).toBe('');
});

it('keeps what was typed while a save was running', async () => {
  const { card, url } = await lidarr();
  let done!: () => void;
  m.api.save = vi.fn(() => new Promise<void>(r => { done = r; }));
  fireEvent.change(url, { target: { value: 'http://one' } });
  fireEvent.submit(card);
  fireEvent.change(url, { target: { value: 'http://two' } });
  done();
  await waitFor(() => expect(m.api.get).toHaveBeenCalledTimes(2));
  expect(url.value).toBe('http://two');
});

it('does not send a push by itself after saving the alerts', async () => {
  render(<Integrations />);
  const topic = await screen.findByLabelText('Topic');
  fireEvent.change(topic, { target: { value: 'home' } });
  fireEvent.submit(topic.closest('form')!);
  await waitFor(() => expect(m.toast).toHaveBeenCalled());
  expect(m.api.test).not.toHaveBeenCalled();
});

it('asks before a key is cleared for good', async () => {
  const { ui } = await lidarr();
  fireEvent.click(ui.getByRole('button', { name: 'Clear API key' }));
  expect(m.api.save).not.toHaveBeenCalled();
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Clear' }));
  await waitFor(() => expect(m.api.save).toHaveBeenCalledWith({ LIDARR_API_KEY: '' }));
});

it('names the field and the rule when a value is refused', async () => {
  const { card, url } = await lidarr();
  m.api.save = vi.fn(async () => { throw new Error('invalid_value:LIDARR_URL'); });
  fireEvent.change(url, { target: { value: '10.0.0.1:8686' } });
  fireEvent.submit(card);
  await waitFor(() => expect(m.toast).toHaveBeenCalledWith('Save failed', 'error', expect.stringMatching(/^Server URL: Start with http/)));
  expect(url.value).toBe('10.0.0.1:8686');
});

it('says so when the settings cannot be loaded, and can retry', async () => {
  const get = m.api.get;
  m.api.get = vi.fn(async () => { throw new Error('offline'); });
  render(<Integrations />);
  await screen.findByText('Could not load the settings');
  expect(screen.queryByText('Lidarr')).toBeNull();
  m.api.get = get;
  fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
  await screen.findByText('Lidarr');
});

it('does not show a cleared key as saved when the reload fails', async () => {
  const { ui, key } = await lidarr();
  expect(key.placeholder).toMatch(/saved/);
  m.api.get = vi.fn(async () => { throw new Error('offline'); });
  fireEvent.click(ui.getByRole('button', { name: 'Clear API key' }));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Clear' }));
  await waitFor(() => expect(m.toast).toHaveBeenCalledWith('Value cleared', 'success'));
  expect(key.placeholder).not.toMatch(/saved/);
  expect(ui.queryByRole('button', { name: 'Clear API key' })).toBeNull();
});
