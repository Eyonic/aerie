// Starts the real server process: what index.ts wires together is only provable there.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-boot-'));
const freePort = () => new Promise<number>(resolve => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});

function start(port: number, name: string) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'downloads'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'downloads', 'Aerie.AppImage'), Buffer.alloc(200_000, 'a'));
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env, PORT: String(port), AERIE_PRIVATE_CANARY: '1',
      DATA_DIR: path.join(dir, 'data'), FILES_ROOT: path.join(dir, 'files'), DOWNLOADS_DIR: path.join(dir, 'downloads'),
      ADMIN_PASSWORD: 'boot-test-password', JWT_SECRET: 'boot-test-secret-boot-test-secret',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    // A server that fails to stop must fail this test, not hang the whole run.
    timeout: 100_000, killSignal: 'SIGKILL',
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const exited = new Promise<number | null>(resolve => child.once('exit', resolve));
  return { child, exited, output: () => output };
}

const get = (port: number, url: string, agent?: http.Agent) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: url, agent, headers: { 'Accept-Encoding': 'gzip' } }, response => {
    const chunks: Buffer[] = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});

test('installers, missing downloads, port conflicts and a quick stop', { timeout: 120_000 }, async t => {
  const port = await freePort();
  const server = start(port, 'one');
  t.after(() => { server.child.kill('SIGKILL'); fs.rmSync(root, { recursive: true, force: true }); });
  for (let i = 0; ; i++) {
    if (await get(port, '/api/health').then(r => r.status === 200, () => false)) break;
    assert.ok(i < 400 && server.child.exitCode === null, `server did not start:\n${server.output()}`);
    await new Promise(resolve => setTimeout(resolve, 150));
  }

  const installer = await get(port, '/downloads/Aerie.AppImage');
  assert.equal(installer.headers['content-encoding'], undefined, 'a binary is not gzipped again');
  assert.equal(installer.headers['content-length'], '200000', 'the browser can show progress');

  const gone = await get(port, '/downloads/Aerie-1.0.0.apk');
  assert.equal(gone.status, 404);
  assert.match(gone.body.toString(), /no longer available/);

  const second = start(port, 'two');
  t.after(() => { second.child.kill('SIGKILL'); });
  assert.equal(await second.exited, 1, second.output());
  assert.doesNotMatch(second.output(), /listening on/);

  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await get(port, '/api/health', agent);
  const stopping = Date.now();
  server.child.kill('SIGTERM');
  assert.equal(await server.exited, 0, server.output());
  assert.ok(Date.now() - stopping < 5_000, 'an open but idle connection does not delay the stop');
});
