import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

function pushWorker(windows: any[] = []) {
  const listeners = new Map<string, (event: any) => void>();
  const shown: { title: string; options: any }[] = [];
  const opened: string[] = [];
  const self: any = {
    location: new URL('https://aerie.example/sw.js'),
    registration: { showNotification: vi.fn(async (title: string, options: any) => { shown.push({ title, options }); }) },
    clients: {
      claim: vi.fn(), matchAll: vi.fn(async () => windows),
      openWindow: vi.fn(async (url: string) => { opened.push(url); }),
    },
    skipWaiting: vi.fn(),
    addEventListener: (type: string, listener: (event: any) => void) => listeners.set(type, listener),
  };
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self, caches: {}, fetch: vi.fn(), URL, TextEncoder, Response, Request, Headers, Blob, Map, Set, Promise, Number, Array,
  });
  const fire = async (type: string, event: any) => {
    let pending: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => { pending = p; } });
    await pending;
  };
  return { shown, opened, fire };
}

describe('service worker web push', () => {
  afterEach(() => vi.restoreAllMocks());

  it('shows the server item with a per-category tag and a safe link', async () => {
    const worker = pushWorker();
    await worker.fire('push', { data: { json: () => ({ title: '3 nieuwe titels staan klaar', body: 'Dune · Shogun', link: '/requests', category: 'requests' }) } });
    expect(worker.shown[0].title).toBe('3 nieuwe titels staan klaar');
    expect(worker.shown[0].options.tag).toBe('aerie-requests');
    expect(worker.shown[0].options.data.link).toBe('/requests');
    await worker.fire('push', { data: { json: () => ({ title: 'x', link: 'https://evil.example/' }) } });
    expect(worker.shown[1].options.data.link).toBe('/');
    await worker.fire('push', { data: { json: () => { throw new Error('bad'); } } });
    expect(worker.shown[2].title).toBe('Aerie');
  });

  it('a click focuses an open Aerie window and navigates it, or opens one', async () => {
    const navigate = vi.fn(async () => undefined);
    const client = { url: 'https://aerie.example/files', focus: vi.fn(async () => client), navigate };
    const worker = pushWorker([client]);
    const notification = { close: vi.fn(), data: { link: '/requests' } };
    await worker.fire('notificationclick', { notification });
    expect(notification.close).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith('https://aerie.example/requests');
    const empty = pushWorker([]);
    await empty.fire('notificationclick', { notification: { close: vi.fn(), data: { link: '//evil.example' } } });
    expect(empty.opened).toEqual(['https://aerie.example/']);
  });
});

describe('push client environment', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it('picks the delivery channel for this window', async () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal('window', { isSecureContext: false, addEventListener() {}, removeEventListener() {} });
    const client = await import('../src/lib/push-client');
    expect(client.pushChannel()).toBe('insecure');
    (window as any).aerieNotify = { show: vi.fn() };
    expect(client.pushChannel()).toBe('desktop');
    delete (window as any).aerieNotify;
    (window as any).CloudBoxNative = { pushStatus: () => JSON.stringify({ supported: true, permission: 'prompt', asked: false, disabled: false }) };
    expect(client.pushChannel()).toBe('android');
    expect(client.androidPushStatus()?.permission).toBe('prompt');
    expect(client.localDevice('desktop', 7)).toEqual({ deviceId: null, cursor: 0, disabled: false });
    store.set('aerie_push:desktop:u7', JSON.stringify({ deviceId: 'pd_abc', cursor: 12, disabled: false }));
    expect(client.localDevice('desktop', 7)).toEqual({ deviceId: 'pd_abc', cursor: 12, disabled: false });
    expect(client.localDevice('desktop', 8).deviceId).toBeNull();
  });
});
