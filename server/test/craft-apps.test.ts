import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-craft-'));
process.env.DATA_DIR = dataDir;
const craft = path.join(dataDir, 'craft');
fs.mkdirSync(path.join(craft, 'photocraft-1.0.0', 'app'), { recursive: true });
fs.writeFileSync(path.join(craft, 'photocraft-1.0.0', 'index.html'), '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><canvas></canvas></body></html>');
fs.writeFileSync(path.join(craft, 'photocraft-1.0.0', 'app', 'x-abc.wasm'), Buffer.from([0, 97, 115, 109]));
fs.writeFileSync(path.join(craft, 'photocraft-1.0.0', '.htaccess'), 'secret');
fs.writeFileSync(path.join(craft, 'apps.json'), JSON.stringify({ apps: [
  { id: 'photocraft', version: '1.0.0', dir: 'photocraft-1.0.0' },
  { id: 'evilcraft', version: '1', dir: 'photocraft-1.0.0' },       // not a known app
  { id: 'vectorcraft', version: '1', dir: '../../etc' },            // traversal
  { id: 'pdfcraft', version: '1', dir: 'pdfcraft-missing' },        // not on disk
] }));

const { default: express } = await import('express');
const { default: craftRouter } = await import('../src/routes/craft.js');
const { catalog, readState, writeState } = await import('../src/services/craft-apps.js');
const app = express();
app.use('/craft', craftRouter);
const server = app.listen(0);
const base = `http://127.0.0.1:${(server.address() as any).port}`;
test.after(() => server.close());

test('only known, present, well-formed installs are listed', () => {
  assert.deepEqual(catalog().map(a => [a.id, a.version, a.url]), [['photocraft', '1.0.0', '/craft/photocraft/']]);
});

test('app documents are sandboxed and carry the bridge', async () => {
  const res = await fetch(`${base}/craft/photocraft/`);
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /^sandbox allow-scripts /);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.equal(res.headers.get('cache-control'), 'no-cache');
  assert.match(await res.text(), /<head><script src="..\/_bridge.js"><\/script>|<head>\s*<script src="..\/_bridge.js"><\/script>/);
  const bare = await fetch(`${base}/craft/photocraft`, { redirect: 'manual' });
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.get('location'), '/craft/photocraft/');
});

test('assets get wasm MIME, immutable caching and CORS for the opaque origin', async () => {
  const res = await fetch(`${base}/craft/photocraft/app/x-abc.wasm`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/wasm');
  assert.match(res.headers.get('cache-control') || '', /immutable/);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const miss = await fetch(`${base}/craft/photocraft/fonts/missing.ttf`);
  assert.equal(miss.status, 404);
  assert.equal(miss.headers.get('access-control-allow-origin'), '*');
  // No host fonts installed: an empty manifest instead of a 404 on every start.
  const fonts = await fetch(`${base}/craft/photocraft/fonts/manifest.txt`);
  assert.equal(fonts.status, 200);
  assert.equal(await fonts.text(), '');
  assert.equal(fonts.headers.get('cache-control'), 'no-cache');
  assert.equal(fonts.headers.get('access-control-allow-origin'), '*');
});

test('large uncompressed wasm travels compressed, byte for byte the same', async () => {
  const wasm = Buffer.alloc(200_000, 'aerie');
  fs.writeFileSync(path.join(craft, 'photocraft-1.0.0', 'app', 'big-abc.wasm'), wasm);
  const res = await fetch(`${base}/craft/photocraft/app/big-abc.wasm`, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  assert.equal(res.headers.get('content-type'), 'application/wasm');
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), wasm);
});

test('dotfiles, traversal and unknown apps are 404', async () => {
  for (const p of ['/craft/photocraft/.htaccess', '/craft/photocraft/..%2fapps.json', '/craft/photocraft/%2e%2e/apps.json', '/craft/evilcraft/', '/craft/vectorcraft/']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
});

test('the bridge script is served sandboxed', async () => {
  const res = await fetch(`${base}/craft/_bridge.js`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /javascript/);
  const js = await res.text();
  assert.match(js, /aerieCraft/);
  // Plain-http clipboard fallback: execCommand in the frame, relayed to the page if refused.
  assert.match(js, /execCommand\('copy'\)/);
  assert.match(js, /type: 'clipboard-write'/);
  assert.match(js, /clipboard-result/);
  assert.doesNotThrow(() => new Function(js));
});

test('app preferences are stored per member and validated', () => {
  assert.deepEqual(readState(7, 'photocraft'), {});
  assert.equal(writeState(7, 'photocraft', { egui_memory_ron: '(x)', 'photocraft.recent': '["a.psd"]' }), true);
  assert.deepEqual(readState(7, 'photocraft'), { egui_memory_ron: '(x)', 'photocraft.recent': '["a.psd"]' });
  assert.deepEqual(readState(8, 'photocraft'), {});
  assert.equal(writeState(7, 'photocraft', { n: 5 }), false);
  assert.equal(writeState(7, 'photocraft', ['x']), false);
  assert.equal(writeState(7, 'photocraft', { big: 'x'.repeat(5 * 1024 * 1024) }), false);
  assert.equal(readState(7, 'photocraft')['photocraft.recent'], '["a.psd"]');
  assert.ok(!fs.existsSync(path.join(craft, '7')), 'kept outside the app install folder');
});

test('a sandboxed app cannot reach the native bridge that Android puts in every frame', async () => {
  const { runInNewContext } = await import('node:vm');
  const { BRIDGE_JS } = await import('../src/services/craft-apps.js');
  const page: any = { CloudBoxNative: { authToken() {} } };
  page.window = page; page.parent = page;
  runInNewContext(BRIDGE_JS, page);
  assert.equal(page.CloudBoxNative, undefined);
  assert.equal(Object.getOwnPropertyDescriptor(page, 'CloudBoxNative')?.configurable, false);
});
