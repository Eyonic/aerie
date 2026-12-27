import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const listen = (server: http.Server) => new Promise<string>(resolve => server.listen(0, '127.0.0.1', () =>
  resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));

test('a picture can be followed while it is drawn, and older pictures can be paged', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-images-route-'));
  // A stand-in for the drawing engine; `ready` decides when the picture is finished.
  let ready = false;
  const engine = http.createServer((req, res) => {
    const url = String(req.url);
    if (url.startsWith('/view')) return res.end(Buffer.from('fake png'));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(url.startsWith('/object_info/UNETLoader')
      ? { UNETLoader: { input: { required: { unet_name: [['krea2_turbo_fp8_scaled.safetensors']] } } } }
      : url.startsWith('/prompt') ? { prompt_id: 'p1' }
        : url.startsWith('/history') ? (ready ? { p1: { outputs: { 12: { images: [{ filename: 'a.png' }] } } } } : {}) : {}));
  });
  process.env.SD_URL = await listen(engine);
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'images-route-admin-password';
  process.env.JWT_SECRET = 'images-route-test-secret';

  t.after(() => { engine.closeAllConnections(); engine.close(); });
  const express = (await import('express')).default;
  const { db } = await import('../src/lib/db.js');
  const { rowToUser } = await import('../src/lib/auth.js');
  const { config } = await import('../src/config.js');
  assert.equal(config.sd.url, process.env.SD_URL); // never the real engine
  await fsp.mkdir(config.generatedDir, { recursive: true });
  const user = rowToUser(db.prepare("SELECT * FROM users WHERE role='admin' LIMIT 1").get());
  const app = express();
  app.use(express.json(), (req, _res, next) => { (req as any).user = user; next(); });
  app.use('/', (await import('../src/routes/images.js')).default);
  const web = http.createServer(app);
  const base = await listen(web);
  t.after(async () => { web.closeAllConnections(); web.close(); await fsp.rm(root, { recursive: true, force: true }); });
  const get = async (url: string) => (await fetch(base + url)).json() as Promise<any[]>;

  const answer = fetch(`${base}/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'an owl', key: 'img-12345678' }) });
  let job: any;
  for (let i = 0; i < 40 && job?.status !== 'drawing'; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    [job] = await get('/active');
  }
  assert.deepEqual([job.key, job.status, job.prompt], ['img-12345678', 'drawing', 'an owl']);
  ready = true;
  assert.equal((await answer).status, 200);
  assert.equal((await get('/active'))[0].status, 'done');
  assert.equal((await get('/gallery')).length, 1);

  const add = db.prepare("INSERT INTO generated_images (id,user_id,prompt,filename,width,height,workflow,created_at) VALUES (?,?,'x',?,64,64,'txt2img','2020-01-01 00:00:00')");
  for (let i = 0; i < 204; i++) add.run(`g${i}`, user.id, `${i}.png`);
  const [first, second] = [await get('/gallery'), await get('/gallery?offset=200')];
  assert.deepEqual([first.length, second.length], [200, 5]);
  assert.equal(new Set([...first, ...second].map(g => g.id)).size, 205);
});
