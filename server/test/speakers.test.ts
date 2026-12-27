import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';

// Everything stays on this machine: a pretend speaker server and a pretend ffmpeg.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'speakers-'));
const ffmpegLog = path.join(dir, 'ffmpeg.log');
fs.writeFileSync(path.join(dir, 'ffmpeg'), `#!/bin/sh\necho run >> '${ffmpegLog}'\nexit 1\n`, { mode: 0o755 });
process.env.PATH = `${dir}:${process.env.PATH}`;

const client = { id: 'c1', connected: true, host: { name: 'pi' }, config: { volume: { percent: 50, muted: false } } };
const group = { id: 'g1', stream_id: 'idle', muted: false, clients: [client] };
const open = new Set<net.Socket>();
const snap = net.createServer(sock => {
  open.add(sock);
  sock.on('error', () => {}).on('close', () => open.delete(sock));
  sock.on('data', data => {
    for (const line of String(data).split('\n').filter(Boolean)) {
      const { id, method, params } = JSON.parse(line);
      if (method === 'Group.SetStream') group.stream_id = params.stream_id;
      sock.write(`${JSON.stringify({ id, result: { server: { groups: [group], streams: [] } } })}\n`);
    }
  });
});
await new Promise<void>(resolve => snap.listen(0, '127.0.0.1', resolve));
const control = `127.0.0.1:${(snap.address() as net.AddressInfo).port}`;

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { dataDir: dir }, cfgVal: (key: string, fallback: string) => (key === 'SPEAKERS_SNAPSERVER' ? control : key === 'SPEAKERS_OWNER' ? 'Owner' : fallback) },
});
const asked: string[] = [];
let libraryAway = true;
mock.module(new URL('../src/services/jellyfin.js', import.meta.url).href, {
  namedExports: {
    itemDetail: async (id: string) => { asked.push(id); if (libraryAway) throw new Error('jellyfin_timeout'); return { type: 'Audio' }; },
    castAudioSource: async () => ({ url: '/nowhere.flac' }),
  },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { audit: () => {} } });
mock.module(new URL('../src/services/content-access.js', import.meta.url).href, { namedExports: { assertContentFeature: () => {} } });

const speakers = await import('../src/services/speakers.js');
const { default: router } = await import('../src/routes/speakers.js');
after(() => {
  speakers.shutdown();
  open.forEach(sock => sock.destroy());
  snap.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const tracks = Array.from({ length: 50 }, (_, i) => ({ itemId: `t${i}`, title: `Track ${i}` }));
const room = speakers.createRoom('Kitchen');

/** Runs a request through the real router with a signed-in user. */
const request = (method: string, url: string, username: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
  const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json(body: any) { resolve({ status: this.statusCode, body }); } };
  (router as any)({ method, url, body: {}, headers: {}, user: { id: 2, username } }, res, reject);
});

test('only the owner may see or use the speakers', async () => {
  assert.deepEqual((await request('GET', '/access', 'admin')).body, { allowed: false });
  assert.deepEqual((await request('GET', '/access', 'owner')).body, { allowed: true });
  for (const [method, url] of [['GET', '/state'], ['POST', '/play'], ['POST', '/rooms'], ['DELETE', `/rooms/${room.id}`], ['POST', '/sessions/x/control']]) {
    assert.deepEqual(await request(method, url, 'admin'), { status: 403, body: { error: 'speakers_owner_only' } });
  }
  assert.equal((await request('GET', '/state', 'owner')).body.rooms.length, 1);
});

test('a library that is away does not run through the whole queue', async () => {
  await speakers.updateSpeaker('c1', { roomId: room.id });
  await assert.rejects(speakers.play(1, { roomIds: [room.id], tracks, index: 4 }), (e: any) => e.message === 'track_unavailable' && e.status === 502);
  assert.deepEqual(asked, ['t4', 't5', 't6']);
  assert.equal((await speakers.state()).sessions!.length, 0);
});

test('a file that cannot be read stops instead of starting ffmpeg for ever', async () => {
  libraryAway = false;
  const playing = speakers.play(1, { roomIds: [room.id], tracks, index: 2, repeat: 'one' });
  // The pretend speaker server connects to its stream slot, as the real one does.
  let slot: net.Socket | undefined;
  for (let i = 0; i < 50 && !slot; i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    slot = await new Promise(resolve => {
      const sock = net.connect({ host: '127.0.0.1', port: 4953 }, () => resolve(sock));
      sock.on('error', () => resolve(undefined));
    });
  }
  const { id } = await playing;
  await new Promise(resolve => setTimeout(resolve, 800));
  const session = (await speakers.state()).sessions!.find(s => s.id === id)!;
  assert.deepEqual([session.state, session.index, session.error], ['stopped', 2, 'track_unavailable']);
  assert.equal(fs.readFileSync(ffmpegLog, 'utf8').trim().split('\n').length, 1);
  await speakers.control(id, 'jump', 'nonsense');
  assert.equal((await speakers.state()).sessions![0].index, 2);
  slot?.destroy();
});

test('stopping works and errors are plain while the speaker server is away', async () => {
  const { sessions } = await speakers.state();
  await new Promise<void>(resolve => { snap.close(() => resolve()); open.forEach(sock => sock.destroy()); });
  assert.equal(await speakers.control(sessions![0].id, 'stop'), null);
  await assert.rejects(speakers.updateSpeaker('c1', { volume: 20 }), (e: any) => e.message === 'speaker_server_unavailable' && e.status === 503);
});
