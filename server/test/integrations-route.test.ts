// Connection tests on the Integrations page: a green result must mean the saved
// address and key really work, and nothing it says may contain a key.
import assert from 'node:assert/strict';
import http from 'node:http';
import test, { mock } from 'node:test';

const saved = new Map<string, string>();
mock.module(new URL('../src/lib/auth.js', import.meta.url).href, {
  namedExports: { requireAdmin: (_req: any, _res: any, next: () => void) => next() },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: { getSetting: () => '', setSetting: (k: string, v: string) => { saved.set(k, v); }, audit: () => {} },
});
mock.module(new URL('../src/services/secrets.js', import.meta.url).href, {
  namedExports: { isSealed: () => true, seal: (v: string) => `sealed:${v.length}`, unseal: (v: string) => v },
});

const { setOverride } = await import('../src/lib/overrides.js');
const routes = (await import('../src/routes/integrations.js')).default as any;
const handler = (method: string, path: string) =>
  routes.stack.find((l: any) => l.route?.path === path && l.route.methods[method]).route.stack.at(-1).handle;

async function call(method: string, path: string, req: any = {}) {
  const out = { status: 200, body: undefined as any };
  const res = { status(n: number) { out.status = n; return res; }, json(v: any) { out.body = v; return res; } };
  await handler(method, path)({ user: { id: 'u', username: 'admin' }, params: {}, body: {}, ...req }, res);
  return out;
}
const run = async (service: string) => (await call('post', '/test/:service', { params: { service } })).body;
const save = (body: Record<string, string>) => call('put', '/', { body });

// Stands in for every service: /web is an ordinary website, /moved forwards.
const paths: string[] = [];
const server = http.createServer((req, res) => {
  const url = req.url!;
  paths.push(url);
  const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (url.startsWith('/web')) { res.end('<!doctype html><title>Hello</title>'); return; }
  if (url.startsWith('/moved')) { res.writeHead(302, { location: '/web' }); res.end(); return; }
  if (url === '/api/v1/status') return json({ version: '2.1' });
  if (url === '/api/v1/auth/me') return req.headers['x-api-key'] === 'right-key' ? json({ id: 1 }) : json({}, 403);
  if (url === '/api/libraries') return json({ libraries: [{}] });
  if (url === '/api/tags') return json({ models: [{}, {}] });
  return json({}, 404);
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${(server.address() as any).port}`;

test('a wrong Jellyseerr key is not reported as working', async () => {
  await save({ JELLYSEERR_URL: origin, JELLYSEERR_API_KEY: 'wrong-key' });
  const bad = await run('jellyseerr');
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /refuses access/);
  assert.doesNotMatch(bad.detail, /wrong-key/);
  await save({ JELLYSEERR_API_KEY: 'right-key' });
  assert.deepEqual(await run('jellyseerr'), { ok: true, detail: 'Jellyseerr 2.1' });
});

test('another website at the address is not reported as the service', async () => {
  for (const [key, service] of [['OLLAMA_URL', 'ollama'], ['SD_URL', 'comfyui'], ['ACESTEP_URL', 'acestep'], ['ML_URL', 'ml']]) {
    await save({ [key]: `${origin}/web` });
    const result = await run(service);
    assert.equal(result.ok, false, service);
    assert.match(result.detail, /not this service/);
  }
});

test('a closing slash in a pasted address is harmless, also one from the server environment', async () => {
  await save({ OLLAMA_URL: `${origin}/` });
  assert.equal(saved.get('integration.OLLAMA_URL'), origin);
  assert.deepEqual(await run('ollama'), { ok: true, detail: '2 models available' });
  setOverride('OLLAMA_URL', `${origin}/`);
  assert.equal((await run('ollama')).ok, true);
  assert.ok(paths.every(p => !p.startsWith('//')));
});

test('failures are explained in plain words', async () => {
  setOverride('LIDARR_URL', '');
  assert.match((await run('lidarr')).detail, /No address saved/);
  await save({ LIDARR_URL: origin });
  assert.match((await run('lidarr')).detail, /No API key saved/);
  await save({ ABS_URL: origin, ABS_API_KEY: 'k' });
  assert.deepEqual(await run('abs'), { ok: true, detail: '1 library' });
  await save({ OLLAMA_URL: `${origin}/moved` });
  assert.match((await run('ollama')).detail, /forwards to another/);
  await save({ OLLAMA_URL: 'http://127.0.0.1:1', WHISPER_URL: 'http://127.0.0.1:1' });
  assert.match((await run('ollama')).detail, /Cannot be reached/);
  assert.match((await run('whisper')).detail, /Cannot be reached/);
});

test('saved keys are never sent back, and a damaged key is refused before anything is saved', async () => {
  await save({ LIDARR_API_KEY: 'top-secret-key' });
  const { body } = await call('get', '/');
  assert.deepEqual(body.fields.LIDARR_API_KEY, { set: true, source: 'app' });
  assert.doesNotMatch(JSON.stringify(body), /top-secret-key/);
  const bad = await save({ LIDARR_URL: 'http://new.example', LIDARR_API_KEY: 'top\u200bsecret' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body, { error: 'invalid_value:LIDARR_API_KEY' });
  assert.equal(saved.get('integration.LIDARR_URL'), origin);
});

test('the Cast network has to be an address', async () => {
  assert.equal((await save({ CAST_SUBNET: '192.168.0.0/24' })).status, 400);
  assert.equal((await save({ CAST_SUBNET: '192.168.0.0' })).status, 200);
  assert.equal((await save({ CAST_SUBNET: '192.168.0' })).status, 200);
});

test.after(() => { server.close(); mock.reset(); });
