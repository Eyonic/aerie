const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

let userData = '';
const load = Module._load;
Module._load = function patched(name, ...rest) {
  if (name === 'electron') return { app: { getPath: () => userData, getVersion: () => '0.0.0' }, dialog: {} };
  return load.call(this, name, ...rest);
};
const { createSyncEngine } = require('../sync');
Module._load = load;

async function scenario(t, { capabilities = 200, fileDev, files = {} }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-sync-safety-')));
  userData = path.join(root, 'data');
  const localPath = path.join(root, 'folder');
  fs.mkdirSync(userData); fs.mkdirSync(localPath);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(localPath, name), text);
  const calls = [];
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://x');
    calls.push(pathname);
    req.resume();
    const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (pathname === '/api/sync/capabilities') return json(calls.filter(call => call === pathname).length > 1 ? 200 : capabilities, { protocol: 2, features: [] });
    if (pathname === '/api/sync/changes') return json(200, { items: [], nextCursor: 1, hasMore: false });
    return json(200, { ok: true, needed: [], conflicts: [], files: [] });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const dev = fileDev ?? fs.statSync(localPath).dev;
  fs.writeFileSync(path.join(userData, 'sync.json'), JSON.stringify({
    deviceId: 'desktop-test', token: 'test', serverUrl: `http://127.0.0.1:${server.address().port}`,
    folders: [{
      id: 'f1', label: 'Docs', localPath, mode: 'two', enabled: true, cursor: 1, fabric: 2, fabricBase: 'Sync/Docs',
      snapshot: { s1: { stableId: 's1', rel: 'a.txt', contentHash: 'a'.repeat(64), size: 1, mtimeMs: 1, fileId: `${dev}:12` } },
    }],
  }));
  const engine = createSyncEngine();
  t.after(async () => {
    await engine.shutdown();
    server.closeAllConnections(); server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sync = async done => {
    engine.syncNow();
    for (let i = 0; i < 200 && !done(engine.status()[0]); i++) await new Promise(resolve => setTimeout(resolve, 20));
    return engine.status()[0];
  };
  const status = await sync(now => now.state === 'error' || (now.state === 'idle' && now.lastSync));
  return { calls, status, sync };
}

test('an unplugged drive does not delete the synced files from the server', async t => {
  const { calls, status } = await scenario(t, { fileDev: 999999999 });
  assert.equal(status.lastError, 'sync_folder_not_available');
  assert.ok(!calls.includes('/api/sync/delete'));
});

test('files removed by the user on the same disk are still deleted from the server', async t => {
  const { calls, status } = await scenario(t, {});
  assert.equal(status.lastError, '');
  assert.ok(calls.includes('/api/sync/delete'));
});

test('one failed capability request does not fall back to the older protocol', async t => {
  const { calls, status, sync } = await scenario(t, { capabilities: 503 });
  assert.equal(status.lastError, 'http_503');
  assert.ok(!calls.includes('/api/sync/check') && !calls.includes('/api/sync/list'));
  // The next sync asks the server again instead of repeating the old answer.
  const next = await sync(now => now.state === 'idle' && now.lastSync);
  assert.equal(next.lastError, '');
  assert.ok(calls.includes('/api/sync/changes'));
});
