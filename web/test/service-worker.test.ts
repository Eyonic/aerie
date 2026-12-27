import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';

function testScope(accountId: number, origin: string) {
  const originHex = Array.from(new TextEncoder().encode(origin), byte => byte.toString(16).padStart(2, '0')).join('');
  return { key: `${origin}#${accountId}`, cacheName: `aerie-media-v2-${originHex}-u${accountId}`, serverOrigin: origin };
}

function testCacheKey(input: string): string {
  const url = new URL(input);
  url.searchParams.delete('token');
  url.searchParams.delete('access_token');
  url.searchParams.sort();
  return url.toString();
}

function keyOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return new URL(input, 'https://aerie.example').toString();
  if (input instanceof URL) return input.toString();
  return input.url;
}

class WorkerCache {
  readonly values = new Map<string, Response>();

  constructor(private readonly network: (input: string) => Promise<Response>) {}
  async addAll(paths: string[]) {
    await Promise.all(paths.map(async path => this.put(path, await this.network(path))));
  }
  async match(input: RequestInfo | URL) { return this.values.get(keyOf(input))?.clone(); }
  async put(input: RequestInfo | URL, response: Response) { this.values.set(keyOf(input), response.clone()); }
  async delete(input: RequestInfo | URL) { return this.values.delete(keyOf(input)); }
  async keys() { return [...this.values.keys()].map(url => ({ url: new URL(url, 'https://aerie.example').toString() })); }
}

class WorkerCaches {
  readonly values = new Map<string, WorkerCache>();
  constructor(private readonly network: (input: string) => Promise<Response>) {}

  async open(name: string) {
    let cache = this.values.get(name);
    if (!cache) { cache = new WorkerCache(this.network); this.values.set(name, cache); }
    return cache;
  }

  async delete(name: string) { return this.values.delete(name); }
  async keys() { return [...this.values.keys()]; }
  async match(input: RequestInfo | URL) {
    for (const cache of this.values.values()) {
      const response = await cache.match(input);
      if (response) return response;
    }
    return undefined;
  }
}

function workerHarness() {
  const listeners = new Map<string, (event: any) => void>();
  const network = vi.fn(async (_input?: unknown) => new Response('network'));
  const caches = new WorkerCaches(network);
  const workerSelf = {
    location: { origin: 'https://aerie.example' },
    clients: { claim: vi.fn(async () => undefined) },
    skipWaiting: vi.fn(async () => undefined),
    addEventListener: (type: string, listener: (event: any) => void) => listeners.set(type, listener),
  };
  const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    self: workerSelf,
    caches,
    fetch: network,
    setTimeout: (done: () => void) => done(),
    URL,
    TextEncoder,
    Response,
    Request,
    Headers,
    Blob,
    Map,
    Set,
    Promise,
    Number,
    Array,
  });

  const pending: Promise<unknown>[] = [];
  return {
    caches,
    network,
    settled: () => Promise.all(pending),
    async install() {
      let work: Promise<unknown> = Promise.resolve();
      listeners.get('install')!({ waitUntil: (value: Promise<unknown>) => { work = value; } });
      await work;
    },
    message(clientId: string, data: Record<string, unknown>) {
      listeners.get('message')!({ source: { id: clientId }, data });
    },
    async fetch(clientId: string, request: Request): Promise<Response> {
      let result: Promise<Response> | undefined;
      listeners.get('fetch')!({
        clientId,
        request,
        respondWith: (response: Promise<Response> | Response) => { result = Promise.resolve(response); },
        waitUntil: (work: Promise<unknown>) => { pending.push(work); },
      });
      if (!result) throw new Error('worker_did_not_respond');
      return result;
    },
  };
}

describe('offline service-worker authorization', () => {
  afterEach(() => vi.restoreAllMocks());

  it('serves a protected cache only to the bound client and account', async () => {
    const harness = workerHarness();
    const scope = testScope(7, 'https://aerie.example');
    const url = 'https://aerie.example/api/media/offline/track?token=secret&quality=high';
    const key = testCacheKey(url);
    const cache = await harness.caches.open(scope.cacheName);
    await cache.put(key, new Response('private-media', {
      headers: { 'X-Aerie-Offline-Scope': scope.key, 'Content-Type': 'audio/mpeg' },
    }));

    expect(await (await harness.fetch('unbound', new Request(url))).text()).toBe('network');
    harness.message('member-seven', {
      type: 'AERIE_OFFLINE_ACTIVATE',
      accountId: 7,
      serverOrigin: 'https://aerie.example',
    });
    expect(await (await harness.fetch('member-seven', new Request(url))).text()).toBe('private-media');
    expect(await (await harness.fetch('another-tab', new Request(url))).text()).toBe('network');

    harness.message('member-seven', {
      type: 'AERIE_OFFLINE_ACTIVATE',
      accountId: 8,
      serverOrigin: 'https://aerie.example',
    });
    expect(await (await harness.fetch('member-seven', new Request(url))).text()).toBe('network');
    expect(harness.network).toHaveBeenCalledTimes(3);
  });

  it('rejects mislabeled entries, locks immediately, and supports byte ranges', async () => {
    const harness = workerHarness();
    const scope = testScope(7, 'https://aerie.example');
    const url = 'https://aerie.example/api/books/stream/book-1?token=secret';
    const key = testCacheKey(url);
    const cache = await harness.caches.open(scope.cacheName);
    harness.message('member-seven', {
      type: 'AERIE_OFFLINE_ACTIVATE',
      accountId: 7,
      serverOrigin: 'https://aerie.example',
    });

    await cache.put(key, new Response('wrong-owner', { headers: { 'X-Aerie-Offline-Scope': 'https://aerie.example#8' } }));
    expect(await (await harness.fetch('member-seven', new Request(url))).text()).toBe('network');
    expect(await cache.match(key)).toBeUndefined();

    await cache.put(key, new Response('abcdef', {
      headers: { 'X-Aerie-Offline-Scope': scope.key, 'Content-Type': 'audio/mpeg' },
    }));
    const ranged = await harness.fetch('member-seven', new Request(url, { headers: { Range: 'bytes=1-3' } }));
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('Content-Range')).toBe('bytes 1-3/6');
    expect(await ranged.text()).toBe('bcd');

    harness.message('member-seven', { type: 'AERIE_OFFLINE_LOCK' });
    expect(await (await harness.fetch('member-seven', new Request(url))).text()).toBe('network');
  });
});

describe('offline app shell', () => {
  const origin = 'https://aerie.example';
  const page = (build: string) => `<title>Aerie</title><div id="root"></div><script src="/assets/index-${build}.js"></script>`;
  const html = (body: string) => new Response(body, { headers: { 'Content-Type': 'text/html' } });
  // Node refuses mode "navigate" in the Request constructor; the worker only reads these fields.
  const navigation = (path: string) => ({ url: origin + path, method: 'GET', mode: 'navigate' }) as unknown as Request;

  it('keeps a built file although the page reads it at once, and does not fetch it again', async () => {
    const harness = workerHarness();
    const url = `${origin}/assets/index-new.js`;
    const first = await harness.fetch('tab', new Request(url));
    expect(await first.text()).toBe('network');
    await harness.settled();
    expect(await (await harness.fetch('tab', new Request(url))).text()).toBe('network');
    expect(harness.network).toHaveBeenCalledTimes(1);
  });

  it('starts offline with the newest page and drops the files of older builds', async () => {
    const harness = workerHarness();
    const cache = await harness.caches.open('aerie-v2');
    await cache.put('/', html(page('old')));
    await cache.put(`${origin}/assets/index-old.js`, new Response('old'));
    await cache.put(`${origin}/assets/index-new.js`, new Response('new'));
    await cache.put(`${origin}/logo.png`, new Response('logo'));
    harness.network.mockResolvedValueOnce(html(page('new')));
    expect(await (await harness.fetch('tab', navigation('/movies'))).text()).toBe(page('new'));
    await harness.settled();
    expect(await cache.match(`${origin}/assets/index-old.js`)).toBeUndefined();
    expect(await cache.match(`${origin}/assets/index-new.js`)).toBeDefined();
    expect(await cache.match(`${origin}/logo.png`)).toBeDefined();

    harness.network.mockRejectedValueOnce(new Error('offline'));
    expect(await (await harness.fetch('tab', navigation('/music'))).text()).toBe(page('new'));
  });

  it('never keeps an error page or a foreign page as the offline start', async () => {
    const harness = workerHarness();
    const cache = await harness.caches.open('aerie-v2');
    await cache.put('/', html(page('old')));
    harness.network.mockResolvedValueOnce(new Response(page('x'), { status: 502, headers: { 'Content-Type': 'text/html' } }));
    await harness.fetch('tab', navigation('/'));
    harness.network.mockResolvedValueOnce(html('<h1>Sign in to the wifi</h1>'));
    await harness.fetch('tab', navigation('/'));
    await harness.settled();
    expect(await (await cache.match('/'))!.text()).toBe(page('old'));
  });

  it('keeps the old start page when the files of the new one do not arrive', async () => {
    const harness = workerHarness();
    const cache = await harness.caches.open('aerie-v2');
    await cache.put('/', html(page('old')));
    await cache.put(`${origin}/assets/index-old.js`, new Response('old'));
    harness.network.mockResolvedValueOnce(html(page('new'))).mockRejectedValueOnce(new Error('connection lost'));
    await harness.fetch('tab', navigation('/'));
    await harness.settled();
    expect(await (await cache.match('/'))!.text()).toBe(page('old'));
    expect(await cache.match(`${origin}/assets/index-old.js`)).toBeDefined();
  });

  it('does not take the page of a craft app for its own', async () => {
    const harness = workerHarness();
    const cache = await harness.caches.open('aerie-v2');
    await cache.put('/', html(page('old')));
    harness.network.mockResolvedValueOnce(html('<title>Paint</title><div id="root"></div>'));
    await harness.fetch('tab', navigation('/craft/paint/'));
    await harness.settled();
    expect(await (await cache.match('/'))!.text()).toBe(page('old'));
  });

  it('has the files of the start page after the first visit', async () => {
    const harness = workerHarness();
    harness.network.mockResolvedValueOnce(html(page('new')));
    await harness.install();
    expect(await (await harness.caches.match(`${origin}/assets/index-new.js`))!.text()).toBe('network');
  });
});
