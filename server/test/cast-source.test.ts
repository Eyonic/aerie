// The Android app casts by itself to a device in the house of whoever is watching. These are the
// routes that tell it what to load, and who counts as "at home". No device is involved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';

const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));

// ---- Pretend Jellyfin and Audiobookshelf ----
const picture = { Type: 'Video', Codec: 'h264', Profile: 'High', BitDepth: 8, Level: 41, Width: 1920, Height: 1080, RealFrameRate: 24 };
const sound = { Type: 'Audio', Codec: 'aac', Channels: 2, SampleRate: 48000 };
const file = (Bitrate?: number, Container = 'mp4', video: object = picture) => ({ Id: 's', Container, Bitrate, MediaStreams: [video, sound] });
const library: Record<string, any> = {
  film: { Type: 'Movie', ProductionYear: 1999, MediaSources: [file(11_900_000)] },
  big: { Type: 'Movie', MediaSources: [file(12_100_000)] },
  unknown: { Type: 'Movie', MediaSources: [file()] },
  hevc: { Type: 'Movie', MediaSources: [file(5_000_000, 'mkv', { ...picture, Codec: 'hevc' })] },
  episode: { Type: 'Episode', SeriesName: 'Show', ParentIndexNumber: 2, IndexNumber: 3, MediaSources: [file(4_000_000)] },
  song: { Type: 'Audio', AlbumArtist: 'Band', MediaSources: [{ Id: 's', Container: 'mp3', MediaStreams: [{ ...sound, Codec: 'mp3' }] }] },
  wma: { Type: 'Audio', MediaSources: [{ Id: 's', Container: 'asf', MediaStreams: [{ ...sound, Codec: 'wmav2' }] }] },
};
let openUpstream = 0;
const media = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://media'), id = /^\/Users\/u\/Items\/([\w-]+)/.exec(url.pathname)?.[1];
  const json = (body: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/Users') return json([{ Id: 'u' }]);
  if (id) return library[id] ? json({ Id: id, Name: `Item ${id}`, RunTimeTicks: 7200e7, ...library[id] }) : json({}, 404);
  if (url.pathname === '/api/items/book') {
    return json({ id: 'book', mediaType: 'book', media: { metadata: { title: 'Book', authorName: 'Writer' }, audioFiles: [1, 2].map(n => ({ ino: `10${n}`, index: n, duration: 600 * n, mimeType: 'audio/mpeg', metadata: { filename: `part ${n}.mp3` } })) } });
  }
  // A film that keeps coming, until somebody hangs up.
  openUpstream++;
  res.on('close', () => { openUpstream--; });
  res.writeHead(200, { 'content-type': 'video/mp4' });
  res.write('media');
});
const mediaPort = await listen(media);
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-cast-source-'));
process.env.DATA_DIR = data;
process.env.JELLYFIN_URL = process.env.ABS_URL = `http://127.0.0.1:${mediaPort}`;
process.env.JELLYFIN_API_KEY = process.env.ABS_API_KEY = 'secret-key';
process.env.CAST_SUBNET = '10.77.0';
process.env.PUBLIC_URL = 'https://aerie.example.test/';

const source = (name: string) => new URL(`../src/${name}`, import.meta.url).href;
const cast = await import('../src/services/cast.js');
let sweeps = 0;
const tv = { ip: '10.77.0.5', name: 'TV', kind: 'tv', via: 'cast' };
const forbidden = async () => { throw new Error('a device was contacted'); };
mock.module(source('services/cast.js'), { namedExports: { ...cast, discover: async () => { sweeps++; return [tv]; }, knownDevice: forbidden, play: forbidden, control: forbidden, status: forbidden } });
const users: Record<string, any> = {
  1: { id: 1, username: 'anna', role: 'user', features: {} },
  2: { id: 2, username: 'bas', role: 'user', features: { movies: false, music: false, audiobooks: false } },
  3: { id: 3, username: 'cas', role: 'admin', features: {} },
};
mock.module(source('lib/auth.js'), { namedExports: { findUserById: (id: number) => users[id], rowToUser: (row: any) => row } });
mock.module(source('lib/db.js'), { namedExports: { audit: () => {}, db: {}, notify: () => {} } });
const stereoFile = path.join(data, 'stereo', 'mine.cast.mp4');
fs.mkdirSync(path.dirname(stereoFile), { recursive: true });
fs.writeFileSync(stereoFile, 'stereo film');
mock.module(source('services/stereo.js'), { namedExports: {
  ownedRendition: (id: string, user: number, item: string) => user === 1 && item === 'film' && ['mine', 'gone'].includes(id) ? { id, kind: 'full' } : undefined,
  castRenditionPath: (row: any) => path.join(data, 'stereo', `${row.id}.cast.mp4`),
} });
const { default: castRoutes, castStreamRouter } = await import('../src/routes/cast.js');

const app = express();
app.set('trust proxy', 1); // as TRUST_PROXY=1 does
app.use('/api/cast-stream', castStreamRouter);
app.use('/api/cast', express.json(), (req: any, _res, next) => { req.user = users[String(req.get('x-user') || 1)]; next(); }, castRoutes);
app.use(((error, _req, res, _next) => { res.status(error.status || 500).json({ error: error.message }); }) as express.ErrorRequestHandler);
const aerie = http.createServer(app);
const port = await listen(aerie);
process.env.PORT = String(port);
test.after(() => {
  for (const server of [media, aerie]) { server.close(); server.closeAllConnections(); }
  fs.rmSync(data, { recursive: true, force: true });
  mock.reset();
});

const HOME = '10.77.0.40', AWAY = '203.0.113.9';
async function call(route: string, body?: object, { from = AWAY, user = 1 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/cast${route}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-forwarded-for': from, 'x-user': String(user) }, ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() as any };
}
const video = (itemId: string, extra: object = {}, who: Parameters<typeof call>[2] = {}) => call('/source', { kind: 'video', itemId, positionSec: 0, ...extra }, who);
const audio = (extra: object, who: Parameters<typeof call>[2] = {}) => call('/source', { kind: 'audio', source: 'jellyfin', itemId: 'song', positionSec: 0, ...extra }, who);
const upstream = (token: string) => new URL(cast.resolveStreamToken(token)!.url);
const until = async (ready: () => boolean) => { for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(ready()); };

// ---- At home or not ----
test('home is this machine and the network that is searched, and nothing else', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.77.0.1', '::ffff:10.77.0.254']) assert.equal(cast.isHomeAddress(ip), true, ip);
  for (const ip of ['10.77.1.1', '10.77.0.1.evil', '172.17.0.1', '::ffff:172.18.0.1', '192.168.1.5', AWAY, '2001:db8::1', 'fe80::1', '127.evil', '', undefined]) assert.equal(cast.isHomeAddress(ip), false, String(ip));
});

test('without a network to search only this machine is home', () => {
  const keep = { CAST_SUBNET: process.env.CAST_SUBNET, JELLYFIN_URL: process.env.JELLYFIN_URL };
  process.env.CAST_SUBNET = ''; process.env.JELLYFIN_URL = 'http://jellyfin:8096';
  try { assert.deepEqual(['127.0.0.1', HOME].map(ip => cast.isHomeAddress(ip)), [true, false]); }
  finally { Object.assign(process.env, keep); }
});

test('the devices in the house are only shown there, and nothing is searched for somebody else', async () => {
  for (const from of [AWAY, '172.17.0.1', '2001:db8::1']) assert.deepEqual((await call('/devices?refresh=1', undefined, { from, user: 3 })).body, []);
  assert.equal(sweeps, 0);
  assert.deepEqual((await call('/devices', undefined, { from: HOME })).body, [tv]);
  assert.equal(sweeps, 1);
});

test('outside nothing on a device in the house can be started or asked, also not by an administrator', async () => {
  for (const [route, body] of [['/play', { itemId: 'film' }], ['/play-audio', { source: 'jellyfin', itemId: 'song' }]] as const) {
    const { status, body: answer } = await call(route, { ip: tv.ip, ...body }, { user: 3 });
    assert.deepEqual([status, answer.error, answer.message], [403, 'cast_home_only', 'You can only cast to this device at home.']);
  }
  assert.deepEqual((await call('/control', { ip: tv.ip, action: 'quit' }, { user: 3 })).body, { ok: false });
  assert.deepEqual((await call(`/status?ip=${tv.ip}`, undefined, { user: 3 })).body, { active: false });
});

test('behind a proxy that Aerie does not know about nobody is at home', async () => {
  // Every request then seems to come from the proxy, here 127.0.0.1.
  const via = (headers: Record<string, string>, route = '/devices', body?: object) => fetch(`http://127.0.0.1:${port}/api/cast${route}`, {
    method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
  }).then(async response => ({ status: response.status, body: await response.json() as any }));
  const warn = mock.method(console, 'warn', () => {});
  app.set('trust proxy', false);
  try {
    for (const headers of [{ 'x-forwarded-for': AWAY }, { 'x-forwarded-for': HOME }, { 'x-real-ip': AWAY }, { forwarded: `for=${AWAY}` }] as Record<string, string>[]) {
      assert.deepEqual((await via(headers)).body, [], JSON.stringify(headers));
      assert.equal((await via(headers, '/play', { ip: tv.ip, itemId: 'film' })).status, 403);
      assert.match((await via(headers, '/source', { kind: 'video', itemId: 'film' })).body.url, /^https:/);
    }
    assert.equal(warn.mock.callCount(), 1, 'the owner hears why, once');
    assert.deepEqual((await via({})).body, [tv], 'without a proxy nothing changes');
  } finally { app.set('trust proxy', 1); warn.mock.restore(); }
  assert.deepEqual((await via({ 'x-real-ip': AWAY })).body, [], 'a proxy that leaves out the address Aerie looks for');
  assert.deepEqual((await via({ 'x-real-ip': HOME, 'x-forwarded-for': HOME })).body, [tv]);
});

// ---- What to load ----
test('a film for a device elsewhere comes from the public https address', async () => {
  const { status, body } = await video('film', { positionSec: 1200 });
  assert.equal(status, 200);
  const { url, imageUrl, token, ...rest } = body;
  assert.deepEqual(rest, { contentType: 'video/mp4', title: 'Item film', subtitle: '1999', startTime: 1200, canSeek: true, offset: 0, durationSec: 7200 });
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.equal(url, `https://aerie.example.test/api/cast-stream/${token}.mp4`);
  assert.match(imageUrl, /^https:\/\/aerie\.example\.test\/api\/cast-stream\/[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(body), /secret-key/);
});

test('at home the device gets the address on the home network, as with /play', async () => {
  const { body } = await video('episode', {}, { from: HOME });
  assert.deepEqual([body.url, body.subtitle], [`http://127.0.0.1:${port}/api/cast-stream/${body.token}.mp4`, 'Show · S2E3']);
});

test('a conversion starts at the wanted place through its address', async () => {
  const { body } = await video('hevc', { positionSec: 1200 });
  assert.deepEqual([body.startTime, body.canSeek, body.offset, body.durationSec], [0, false, 1200, 6000]);
  assert.equal(upstream(body.token).searchParams.get('StartTimeTicks'), String(1200e7));
});

for (const [id, from, untouched, bitrate] of [
  ['film', AWAY, true, null], ['unknown', AWAY, true, null], ['big', AWAY, false, '8000000'], ['hevc', AWAY, false, '8000000'],
  ['big', HOME, true, null], ['hevc', HOME, false, '12000000'],
] as const) test(`${id} for ${from === HOME ? 'a device at home' : 'a device elsewhere'} goes ${untouched ? 'as it is' : `converted to ${Number(bitrate) / 1e6} Mbit/s`}`, async () => {
  const { body } = await video(id, {}, { from });
  const query = upstream(body.token).searchParams;
  assert.deepEqual([body.canSeek, query.get('Static'), query.get('VideoBitrate')], [untouched, untouched ? 'true' : null, bitrate]);
  if (!untouched) assert.equal(query.get('MaxHeight'), '1080');
});

test('music and books', async () => {
  const song = (await audio({ positionSec: 30 })).body;
  assert.deepEqual([song.contentType, song.title, song.subtitle, song.startTime, song.offset, song.canSeek, song.durationSec], ['audio/mpeg', 'Item song', 'Band', 30, 0, true, 7200]);
  assert.equal(song.url, `https://aerie.example.test/api/cast-stream/${song.token}`);
  const converted = (await audio({ itemId: 'wma', positionSec: 30 })).body;
  assert.deepEqual([converted.startTime, converted.offset, converted.canSeek, converted.durationSec], [0, 30, false, 7170]);
  const part = (await audio({ source: 'audiobookshelf', itemId: 'book', fileId: '102', positionSec: 5 })).body;
  assert.deepEqual([part.subtitle, part.durationSec, part.startTime], ['Writer', 1200, 5]);
  assert.equal(upstream(part.token).pathname, '/api/items/book/file/102/download');
  assert.equal(upstream((await audio({ source: 'audiobookshelf', itemId: 'book' })).body.token).pathname, '/api/items/book/file/101/download');
});

test('a 3D copy, only for the person who made it', async () => {
  const { body } = await video('film', { stereoId: 'mine', positionSec: 60 });
  assert.deepEqual([body.title, body.startTime, body.canSeek], ['Item film · Red/cyan 3D', 60, true]);
  assert.equal(await (await fetch(body.url.replace('https://aerie.example.test', `http://127.0.0.1:${port}`))).text(), 'stereo film');
  for (const [who, stereoId, status, error] of [[3, 'mine', 404, 'stereo_rendition_not_found'], [1, 'gone', 409, 'stereo_cast_copy_unavailable']] as const) {
    const refused = await video('film', { stereoId }, { user: who });
    assert.deepEqual([refused.status, refused.body.error], [status, error]);
  }
});

test('the same checks as for a device in the house', async () => {
  const cases: [object, number, string, number?][] = [
    [{}, 400, 'bad_kind'], [{ kind: 'photo', itemId: 'film' }, 400, 'bad_kind'],
    [{ kind: 'video' }, 400, 'missing_item'], [{ kind: 'video', itemId: '../../System/Info' }, 400, 'missing_item'],
    [{ kind: 'audio', source: 'elsewhere', itemId: 'song' }, 400, 'missing_item'], [{ kind: 'audio', source: 'jellyfin', itemId: 'a/b' }, 400, 'missing_item'],
    [{ kind: 'audio', source: 'jellyfin', itemId: 'film' }, 400, 'item_is_not_audio'],
    [{ kind: 'audio', source: 'audiobookshelf', itemId: 'book', fileId: '1/2' }, 400, 'bad_audio_file'],
    [{ kind: 'audio', source: 'audiobookshelf', itemId: 'book', fileId: '999' }, 404, 'audio_file_not_found'],
    [{ kind: 'video', itemId: 'nothing' }, 404, 'media_not_found'],
    [{ kind: 'video', itemId: 'film' }, 403, 'feature_disabled', 2],
    [{ kind: 'audio', source: 'jellyfin', itemId: 'song' }, 403, 'feature_disabled', 2],
    [{ kind: 'audio', source: 'audiobookshelf', itemId: 'book' }, 403, 'feature_disabled', 2],
  ];
  for (const [body, status, error, user] of cases) {
    const refused = await call('/source', body, { user });
    assert.deepEqual([refused.status, refused.body.error], [status, error], JSON.stringify(body));
  }
});

test('without a public https address there is nothing for a device elsewhere, but still at home', async () => {
  const keep = process.env.PUBLIC_URL;
  try {
    for (const address of ['', 'http://aerie.example.test', 'aerie.example.test']) {
      process.env.PUBLIC_URL = address;
      const refused = await video('film');
      assert.deepEqual([refused.status, refused.body.error], [503, 'cast_no_public_address'], address);
      assert.equal((await video('film', {}, { from: HOME })).status, 200);
    }
  } finally { process.env.PUBLIC_URL = keep; }
});

// ---- Until it ends ----
test('only its owner ends a stream, and then it is cut at once', async () => {
  const { body } = await video('film');
  const response = await fetch(`http://127.0.0.1:${port}/api/cast-stream/${body.token}.mp4`);
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), 'media');
  for (const [end, user] of [[{ token: body.token }, 3], [{ token: 'nonsense' }, 1], [{}, 1]] as const) assert.deepEqual((await call('/source/end', end, { user })).body, { ok: true });
  assert.ok(cast.resolveStreamToken(body.token));
  assert.equal(openUpstream, 1);
  const cut = assert.rejects(reader.read());
  assert.deepEqual((await call('/source/end', { token: body.token })).body, { ok: true });
  await cut;
  await until(() => openUpstream === 0);
  assert.equal(cast.resolveStreamToken(body.token), null);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/cast-stream/${body.token}.mp4`)).status, 404);
});

test('somebody holds at most 20 streams: the oldest goes first, and other people and devices keep theirs', async () => {
  cast.revokeStreamTokensForUser(1);
  const other = (await video('film', {}, { user: 3 })).body.token;
  const inHouse = cast.mintStreamToken('http://127.0.0.1:8096/x', 'video/mp4', 1, 'movies');
  const mine: any[] = [];
  for (let i = 0; i < 22; i++) mine.push((await (i % 2 ? audio({}) : video('film'))).body);
  assert.deepEqual(mine.map(m => !!cast.resolveStreamToken(m.token)), mine.map((_, i) => i >= 2));
  assert.deepEqual(mine.map(m => !!cast.resolveStreamToken(m.imageUrl.split('/').at(-1))), mine.map((_, i) => i >= 2), 'the picture goes with it');
  assert.ok(cast.resolveStreamToken(other) && cast.resolveStreamToken(inHouse));
});
