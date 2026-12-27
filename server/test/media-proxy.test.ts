import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import test from 'node:test';
import { mediaTarget, openMediaStream, pipeMediaBody } from '../src/services/media-proxy.js';

test('media proxy accepts only the configured origin and base path', () => {
  assert.equal(mediaTarget('http://media.local:8096/jellyfin/Videos/1', 'http://media.local:8096/jellyfin').pathname,
    '/jellyfin/Videos/1');
  assert.throws(() => mediaTarget('http://media.local.evil.test:8096/jellyfin/Videos/1', 'http://media.local:8096/jellyfin'),
    /upstream_target_denied/);
  assert.throws(() => mediaTarget('http://media.local:8096/other/secret', 'http://media.local:8096/jellyfin'),
    /upstream_target_denied/);
  assert.throws(() => mediaTarget('file:///etc/passwd', 'http://media.local:8096/jellyfin'));
});

async function withServer(handle: http.RequestListener, run: (base: string) => Promise<void>) {
  const server = http.createServer(handle);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { server.closeAllConnections(); server.close(); }
}

test('a viewer who leaves before the first byte cancels the waiting upstream request', { timeout: 10_000 }, async () => {
  let asked!: () => void, dropped!: () => void;
  const upstreamAsked = new Promise<void>(resolve => { asked = resolve; });
  const upstreamDropped = new Promise<void>(resolve => { dropped = resolve; });
  await withServer((_req, res) => { res.once('close', dropped); asked(); }, async upstream => {
    let failure: unknown;
    await withServer((_req, res) => {
      openMediaStream(`${upstream}/segment`, upstream, {}, 60_000, res).catch(error => { failure = error; });
    }, async proxy => {
      const viewer = new AbortController();
      const watching = fetch(proxy, { signal: viewer.signal }).catch(() => null);
      await upstreamAsked;
      viewer.abort();
      await watching;
      await upstreamDropped;
      assert.equal((failure as Error)?.name, 'AbortError');
    });
  });
});

test('a paused viewer keeps the stream; a silent upstream is still cut off', { timeout: 20_000 }, async () => {
  const size = 48 * 1024 * 1024;
  await withServer((req, res) => {
    if (req.url === '/silent') { res.write('x'); return; }
    res.setHeader('Content-Length', String(size));
    Readable.from((function* () { for (let sent = 0; sent < size; sent += 65_536) yield Buffer.alloc(65_536); })()).pipe(res);
  }, async upstream => {
    await withServer(async (req, res) => {
      try { await pipeMediaBody(req as any, res as any, await openMediaStream(`${upstream}${req.url}`, upstream), 150); }
      catch { res.destroy(); }
    }, async proxy => {
      const received = await new Promise<number>((resolve, reject) => {
        http.get(`${proxy}/film`, response => {
          let total = 0;
          response.on('data', chunk => {
            if (total === 0) { response.pause(); setTimeout(() => response.resume(), 900); }
            total += chunk.length;
          });
          response.on('end', () => resolve(total)).on('error', reject);
        }).on('error', reject);
      });
      assert.equal(received, size);
      await assert.rejects(fetch(`${proxy}/silent`).then(response => response.text()));
    });
  });
});
