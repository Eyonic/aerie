// Drives the real Cast client, cast routes and source selection against a pretend Chromecast.
// The device follows Google's message reference (developers.google.com/cast/docs/media/messages)
// and public recordings of real devices: home-assistant/core#16319 (messages of a whole song),
// vishen/go-chromecast#265 (one film replacing another) and shenhab/Automated-Azan#75 (after the end).
// Everything stays on loopback. Timers and the clock are simulated, so minutes pass in milliseconds.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import test, { mock, type TestContext } from 'node:test';
import express from 'express';

// ---- Simulated clock ----
const nextLoop = setImmediate;
let traffic = 0;
/** Lets every message that is under way arrive, so the clock never runs ahead of the network. */
async function delivered() {
  for (let quiet = 0; quiet < 20; quiet++) {
    const before = traffic;
    await new Promise<void>(resolve => { nextLoop(resolve); });
    if (traffic !== before) quiet = 0;
  }
}
async function wait(seconds: number, step = 0.1) {
  for (const until = Date.now() + seconds * 1000; Date.now() < until;) { await delivered(); mock.timers.tick(step * 1000); }
  await delivered();
}
/** Runs the clock until the promise is settled. */
async function settle<T>(promise: Promise<T>, limitSec = 180): Promise<T> {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (const until = Date.now() + limitSec * 1000; ;) {
    await delivered();
    if (done) return promise;
    assert.ok(Date.now() < until, `no answer within ${limitSec} s`);
    mock.timers.tick(100);
  }
}
const failure = (promise: Promise<unknown>) => settle(promise.then(() => null, error => error as Error & { status?: number }));

// ---- Pretend Chromecast ----
const NS = 'urn:x-cast:com.google.cast.';
const OUR_APP = 'CC1AD845';
const sized = (text: string | Buffer) => Buffer.concat([Buffer.from([Buffer.byteLength(text)]), Buffer.from(text)]);

/** A self-signed certificate made on the spot, so no key has to live in the repository. */
function selfSigned() {
  const der = (tag: number, ...parts: Buffer[]) => {
    const body = Buffer.concat(parts);
    const size = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
  };
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const ecdsaSha256 = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
  const name = der(0x30, der(0x31, der(0x30, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from('Pretend Chromecast')))));
  const body = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), ecdsaSha256, name,
    der(0x30, der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z'))), name,
    publicKey.export({ type: 'spki', format: 'der' }));
  const signature = der(0x03, Buffer.from([0]), crypto.sign('sha256', body, privateKey));
  return {
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    cert: `-----BEGIN CERTIFICATE-----\n${der(0x30, body, ecdsaSha256, signature).toString('base64')}\n-----END CERTIFICATE-----\n`,
  };
}
const certificate = selfSigned();

function encode(src: string, dst: string, ns: string, payload: object): Buffer {
  const field = (tag: number, text: string) => {
    const size: number[] = [];
    let rest = Buffer.byteLength(text);
    for (; rest > 127; rest >>= 7) size.push((rest & 127) | 128);
    return Buffer.concat([Buffer.from([tag, ...size, rest]), Buffer.from(text)]);
  };
  const message = Buffer.concat([Buffer.from([8, 0]), field(0x12, src), field(0x1a, dst), field(0x22, ns), Buffer.from([0x28, 0]), field(0x32, JSON.stringify(payload))]);
  const length = Buffer.alloc(4); length.writeUInt32BE(message.length);
  return Buffer.concat([length, message]);
}
function decode(message: Buffer) {
  const fields: Record<number, any> = {};
  let at = 0;
  const varint = () => { let value = 0; for (let shift = 0; ; shift += 7) { const byte = message[at++]; value |= (byte & 127) << shift; if (byte < 128) return value; } };
  while (at < message.length) {
    const tag = varint();
    if ((tag & 7) === 0) fields[tag >> 3] = varint();
    else { const size = varint(); fields[tag >> 3] = message.subarray(at, at + size).toString(); at += size; }
  }
  assert.deepEqual([fields[1], fields[5]], [0, 0], 'protocol version 2.1.0 with a text payload');
  return { src: fields[2] as string, dst: fields[3] as string, ns: fields[4] as string, body: JSON.parse(fields[6]) };
}

type Service = { id: string; name: string; model: string; ca: number; port: number };
const chromecast: Service = { id: 'tv1', name: 'Living room TV', model: 'Chromecast', ca: 201221, port: 8009 };
const homeMini: Service = { id: 'mini1', name: 'Kitchen é', model: 'Google Home Mini', ca: 199172, port: 8009 };
const speakerGroup: Service = { id: 'group1', name: 'Whole house', model: 'Google Cast Group', ca: 199204, port: 32187 };
/** A DNS answer with PTR, TXT, SRV and A records, as a Cast device sends it. */
function mdnsAnswer(services: Service[]): Buffer {
  const domain = (...labels: string[]) => Buffer.concat([...labels.map(sized), Buffer.from([0])]);
  const u16 = (value: number) => Buffer.from([value >> 8, value & 255]);
  const record = (owner: Buffer, type: number, data: Buffer) => Buffer.concat([owner, u16(type), u16(1), u16(0), u16(120), u16(data.length), data]);
  const type = ['_googlecast', '_tcp', 'local'];
  const extra = services.flatMap(service => {
    const instance = domain(`cast-${service.id}`, ...type), host = domain(service.id, 'local');
    return [
      record(instance, 16, Buffer.concat([`id=${service.id}`, 've=05', `md=${service.model}`, `fn=${service.name}`, `ca=${service.ca}`, 'st=0'].map(sized))),
      record(instance, 33, Buffer.concat([u16(0), u16(0), u16(service.port), host])), record(host, 1, Buffer.from([127, 0, 0, 1])),
    ];
  });
  const pointers = services.map(service => record(domain(...type), 12, domain(`cast-${service.id}`, ...type)));
  return Buffer.concat([u16(0), u16(0x8400), u16(0), u16(pointers.length), u16(0), u16(extra.length), ...pointers, ...extra]);
}

type Options = {
  services?: Service[]; missQuestions?: number; launchSec?: number; loadSec?: number; launchError?: string; loadFails?: boolean; captionsFail?: boolean;
  /** What the player says about the length: null = nothing, 'growing' = only what it has loaded. */
  length?: number | null | 'growing';
  framing?: 'pieces' | 'joined';
};
type Playing = { id: number; state: string; at: number; since: number; media: any };
type Connection = { socket: tls.TLSSocket; virtual: Set<string>; heard: number; silent: boolean; queue: Buffer[] };
let lastAddress = 20;

async function device(t: TestContext, options: Options = {}) {
  const ip = `127.0.0.${++lastAddress}`;
  const connections = new Set<Connection>();
  let started = 0;
  const tv = {
    ip, lanIp: ip.replace('127.0.0', '10.77.0'), app: null as any, playing: null as Playing | null, received: [] as any[],
    connected: 0, pings: 0, pongs: 0, asked: 0, longestSilence: 0,
    /** The next message of this type is carried out, but its answer gets lost or the connection breaks. */
    lose: '', breakOn: '', refuse: '', omitMedia: false,
    count: (type: string) => tv.received.filter(message => message.type === type).length,
    last: (type: string) => tv.received.filter(message => message.type === type).at(-1),
    position: () => !tv.playing ? 0 : tv.playing.at + (tv.playing.state === 'PLAYING' ? (Date.now() - tv.playing.since) / 1000 : 0),
    /** The song or film ends, breaks off, or is stopped by voice: said once, to everybody. */
    end(idleReason: 'FINISHED' | 'ERROR' | 'CANCELLED') {
      const { media, ...status } = mediaStatus()[0]; tv.playing = null;
      broadcast(tv.app.transportId, 'media', { type: 'MEDIA_STATUS', requestId: 0, status: [{ ...status, playerState: 'IDLE', currentTime: 0, idleReason }] });
    },
    open(appId: string, displayName: string) { closeApp(); const id = `${displayName}-${++started}`; tv.app = { appId, displayName, sessionId: id, transportId: id, statusText: displayName, isIdleScreen: false, namespaces: [{ name: `${NS}media` }] }; },
    /** Home on the remote. */
    home() { closeApp(); broadcast('receiver-0', 'receiver', receiverStatus(0)); },
    otherSenderPlays() { tv.playing = { id: ++started, state: 'PLAYING', at: 0, since: Date.now(), media: { contentId: 'http://phone/holiday.mp4', contentType: 'video/mp4' } }; },
    dropConnections() { for (const { socket } of connections) socket.destroy(); },
    /** Power or Wi-Fi gone without a goodbye; afterwards only new connections work. */
    goSilent() { for (const connection of connections) connection.silent = true; },
    reboot() { tv.app = null; tv.playing = null; tv.dropConnections(); },
    /** The app drops its senders, for example after a stall, and plays on. */
    dropSenders() { for (const c of connections) if (tv.app && c.virtual.delete(tv.app.transportId)) send(c, tv.app.transportId, 'sender-aerie', 'tp.connection', { type: 'CLOSE' }); },
  };
  const flush = (connection: Connection) => {
    const bytes = Buffer.concat(connection.queue.splice(0));
    if (connection.socket.destroyed) return;
    const size = options.framing === 'pieces' ? 5 : bytes.length || 1;
    for (let at = 0; at < bytes.length; at += size) connection.socket.write(bytes.subarray(at, at + size));
  };
  const send = (connection: Connection, src: string, dst: string, ns: string, body: object) => {
    if (connection.silent) return;
    if (!connection.queue.length) queueMicrotask(() => flush(connection));
    connection.queue.push(encode(src, dst, NS + ns, body));
  };
  const broadcast = (src: string, ns: string, body: object) => {
    for (const connection of connections) if (connection.virtual.has(src)) send(connection, src, '*', ns, body);
  };
  const closeApp = () => {
    const id = tv.app?.transportId; tv.app = null; tv.playing = null;
    if (id) for (const connection of connections) if (connection.virtual.delete(id)) send(connection, id, 'sender-aerie', 'tp.connection', { type: 'CLOSE' });
  };
  const receiverStatus = (requestId: number) => ({ type: 'RECEIVER_STATUS', requestId, status: { applications: tv.app ? [tv.app] : [], volume: { level: 0.5, muted: false } } });
  const mediaStatus = (): any[] => {
    if (!tv.playing) return [];
    const { id, state, media } = tv.playing;
    const length = options.length === 'growing' ? tv.position() + 30 : options.length === undefined ? 6000 : options.length;
    const base = { mediaSessionId: id, playbackRate: 1, currentTime: tv.position(), supportedMediaCommands: 274447, currentItemId: 1 };
    if (state === 'LOADING') return [{ ...base, playerState: 'IDLE', media, extendedStatus: { playerState: 'LOADING', media, mediaSessionId: id } }];
    if (state === 'REPLACING') return [{ ...base, mediaSessionId: id - 1, playerState: 'IDLE', idleReason: 'INTERRUPTED', extendedStatus: { playerState: 'LOADING', media, mediaSessionId: id } }];
    return [{ ...base, playerState: state, ...(tv.omitMedia ? {} : { media: { ...media, duration: length } }) }];
  };

  function receive(connection: Connection, { src, dst, ns, body }: ReturnType<typeof decode>) {
    tv.longestSilence = Math.max(tv.longestSilence, Date.now() - connection.heard);
    connection.heard = Date.now();
    if (ns === `${NS}tp.connection`) { if (body.type === 'CONNECT') connection.virtual.add(dst); else connection.virtual.delete(dst); return; }
    if (ns === `${NS}tp.heartbeat`) {
      if (body.type === 'PING') { tv.pings++; send(connection, dst, src, 'tp.heartbeat', { type: 'PONG' }); } else tv.pongs++;
      return;
    }
    if (!connection.virtual.has(dst)) return; // a device ignores senders that did not CONNECT
    tv.received.push({ ...body, dst });
    const lost = tv.lose === body.type, id = body.requestId;
    if (lost) tv.lose = '';
    if (tv.breakOn === body.type) { tv.breakOn = ''; connection.socket.destroy(); return; }
    const reply = (kind: string, answer: object) => { if (!lost) send(connection, dst, src, kind, answer); };
    if (dst === 'receiver-0') {
      if (body.type === 'STOP') { if (tv.app?.sessionId !== body.sessionId) return reply('receiver', { type: 'INVALID_REQUEST', requestId: id }); closeApp(); }
      if (body.type !== 'LAUNCH') return reply('receiver', receiverStatus(id));
      if (options.launchError) return reply('receiver', { type: 'LAUNCH_ERROR', reason: options.launchError, requestId: id });
      reply('receiver', { type: 'LAUNCH_STATUS', launchRequestId: id, status: 'USER_ALLOWED' });
      setTimeout(() => { tv.open(body.appId, 'Default Media Receiver'); reply('receiver', receiverStatus(id)); }, (options.launchSec ?? 1) * 1000);
      return;
    }
    if (dst !== tv.app?.transportId) return;
    if (body.type === 'LOAD') {
      const mine: Playing = { id: ++started, state: tv.playing ? 'REPLACING' : 'LOADING', at: 0, since: Date.now(), media: body.media };
      tv.playing = mine;
      broadcast(dst, 'media', { type: 'MEDIA_STATUS', requestId: 0, status: mediaStatus() });
      setTimeout(() => {
        if (tv.playing !== mine) return;
        const token = /cast-stream\/([a-f0-9]{32})/.exec(body.media.contentId)?.[1];
        if (options.loadFails || (options.captionsFail && body.media.tracks) || (token && !cast.resolveStreamToken(token))) { tv.end('ERROR'); return reply('media', { type: 'LOAD_FAILED', requestId: id }); }
        Object.assign(mine, { state: 'PLAYING', at: body.currentTime || 0, since: Date.now() });
        reply('media', { type: 'MEDIA_STATUS', requestId: id, status: mediaStatus() });
      }, (options.loadSec ?? 1) * 1000);
      return;
    }
    if (body.type !== 'GET_STATUS') {
      if (tv.refuse) return reply('media', { type: tv.refuse, requestId: id });
      if (body.mediaSessionId !== tv.playing?.id) return reply('media', { type: 'INVALID_REQUEST', reason: 'INVALID_MEDIA_SESSION_ID', requestId: id });
      if (body.type === 'STOP') tv.playing = null;
      else Object.assign(tv.playing!, { at: body.type === 'SEEK' ? body.currentTime : tv.position(), since: Date.now(), state: body.type === 'PAUSE' ? 'PAUSED' : body.type === 'PLAY' ? 'PLAYING' : tv.playing!.state });
    }
    // Joined with an unasked message, as happens when the device has more to say.
    if (options.framing === 'joined') send(connection, 'receiver-0', '*', 'receiver', receiverStatus(0));
    reply('media', { type: 'MEDIA_STATUS', requestId: id, status: mediaStatus() });
  }

  const server = tls.createServer({ ...certificate, noDelay: true }, socket => {
    traffic++; tv.connected++;
    const connection: Connection = { socket, virtual: new Set(), heard: Date.now(), silent: false, queue: [] };
    connections.add(connection);
    let bytes = Buffer.alloc(0);
    socket.on('data', data => {
      traffic++;
      if (connection.silent) return;
      for (bytes = Buffer.concat([bytes, data]); bytes.length >= 4 && bytes.length >= 4 + bytes.readUInt32BE(0);) {
        const end = 4 + bytes.readUInt32BE(0), message = decode(bytes.subarray(4, end));
        bytes = bytes.subarray(end); receive(connection, message);
      }
    });
    const heartbeat = setInterval(() => {
      if (connection.silent) return;
      if (Date.now() - connection.heard > 10_000) return void socket.destroy(); // the documented inactivity limit
      tv.asked++; send(connection, 'receiver-0', 'sender-aerie', 'tp.heartbeat', { type: 'PING' });
    }, 5000);
    socket.on('error', () => {});
    socket.on('close', () => { traffic++; clearInterval(heartbeat); connections.delete(connection); });
  });
  const names = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  names.on('message', (_question, sender) => { traffic++; if (!(options.missQuestions && options.missQuestions-- > 0)) names.send(mdnsAnswer(options.services || [chromecast]), sender.port, sender.address); });
  await new Promise<void>((resolve, reject) => { server.on('error', reject); server.listen(8009, ip, resolve); });
  await new Promise<void>((resolve, reject) => { names.on('error', reject); names.bind(5353, ip, resolve); });
  t.after(async () => { tv.dropConnections(); server.close(); names.close(); await delivered(); });
  return tv;
}

// ---- Aerie, with a pretend Jellyfin ----
const mp4 = 'mov,mp4,m4a,3gp,3g2,mj2';
const picture = { Type: 'Video', Codec: 'h264', Profile: 'High', BitDepth: 8, Level: 41, Width: 1920, Height: 1080, RealFrameRate: 24 };
const sound = { Type: 'Audio', Codec: 'aac', Channels: 2, SampleRate: 48000 };
const library: Record<string, { Type?: string; Container: string; MediaStreams: object[] }> = {
  film: { Container: mp4, MediaStreams: [picture, sound] },
  mkv: { Container: 'mkv', MediaStreams: [{ ...picture, Codec: 'hevc' }, sound] },
  subbed: { Container: mp4, MediaStreams: [picture, sound,
    { Type: 'Subtitle', Index: 2, Language: 'eng', DisplayTitle: 'English', IsTextSubtitleStream: true },
    { Type: 'Subtitle', Index: 3, Language: 'dut', DisplayTitle: 'Dutch signs', IsForced: true, IsTextSubtitleStream: true },
    { Type: 'Subtitle', Index: 4, Language: 'dut', DisplayTitle: 'Dutch', IsTextSubtitleStream: true },
    { Type: 'Subtitle', Index: 5, Language: 'fre', DisplayTitle: 'French', IsTextSubtitleStream: false }] },
  surround: { Container: mp4, MediaStreams: [picture, { ...sound, Channels: 6 }] },
  tenBit: { Container: mp4, MediaStreams: [{ ...picture, Profile: 'High 10', BitDepth: 10 }, sound] },
  tenBitMkv: { Container: 'mkv', MediaStreams: [{ ...picture, Profile: 'High 10', BitDepth: 10 }, sound] },
  level51: { Container: mp4, MediaStreams: [{ ...picture, Level: 51, RealFrameRate: 60 }, sound] },
  song: { Type: 'Audio', Container: 'mp3', MediaStreams: [{ ...sound, Codec: 'mp3' }] },
  m4a: { Type: 'Audio', Container: mp4, MediaStreams: [sound] },
  alac: { Type: 'Audio', Container: 'm4a', MediaStreams: [{ ...sound, Codec: 'alac' }] },
  flac192: { Type: 'Audio', Container: 'flac', MediaStreams: [{ ...sound, Codec: 'flac', SampleRate: 192_000, BitDepth: 24 }] },
};
const listen = (server: http.Server) => new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as any).port)));
const jellyfinServer = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://jellyfin'), id = /^\/Users\/u\/Items\/(\w+)/.exec(url.pathname)?.[1];
  if (url.pathname === '/Users' || id) {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(id ? { Id: id, Name: `Item ${id}`, Type: library[id].Type || 'Movie', RunTimeTicks: 7200e7, MediaSources: [{ Id: 's', ...library[id] }] } : [{ Id: 'u' }]));
  }
  res.setHeader('content-type', url.pathname.startsWith('/Audio') ? 'audio/mpeg' : 'video/mp4');
  res.end('media');
});
process.env.JELLYFIN_URL = `http://127.0.0.1:${await listen(jellyfinServer)}`;
process.env.JELLYFIN_API_KEY = 'secret-key';
process.env.CAST_SUBNET = '127.0.0';

// Small messages normally wait up to 40 ms for each other in the kernel. The simulated clock would run on meanwhile.
const connectTls = tls.connect;
mock.method(tls, 'connect', (...args: any[]) => (connectTls as any)(...args).setNoDelay(true));
mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: Date.now() });
const cast = await import('../src/services/cast.js');
const jellyfin = await import('../src/services/jellyfin.js');
// The routes only accept home network addresses. Those are translated to loopback here, so nothing can leave this machine.
const loopback = <A extends unknown[], R>(call: (ip: string, ...rest: A) => R) => (ip: string, ...rest: A) => call(ip.replace(/^10\.77\.0/, '127.0.0'), ...rest);
const source = (file: string) => new URL(`../src/${file}`, import.meta.url).href;
mock.module(source('services/cast.js'), { namedExports: { ...cast, knownDevice: loopback(cast.knownDevice), play: loopback(cast.play), control: loopback(cast.control), status: loopback(cast.status), ownsSession: loopback(cast.ownsSession) } });
mock.module(source('lib/auth.js'), { namedExports: { findUserById: (id: number) => ({ id, role: 'user' }), rowToUser: (row: any) => row } });
mock.module(source('lib/db.js'), { namedExports: { audit: () => {} } });
mock.module(source('services/content-access.js'), { namedExports: { assertContentFeature: () => {}, assertJellyfinItemFeature: () => 'movies' } });
const { default: castRoutes, castStreamRouter } = await import('../src/routes/cast.js');

const app = express();
app.set('trust proxy', 1);
app.use((_req, res, next) => { res.setHeader('Cross-Origin-Resource-Policy', 'same-origin'); next(); }); // as in src/index.ts
app.use('/api/cast-stream', castStreamRouter);
app.use('/api/cast', express.json(), (req: any, _res, next) => { req.user = { id: Number(req.get('x-user') || 1), username: 'anna', role: req.get('x-role') || 'user' }; next(); }, castRoutes);
app.use(((error, _req, res, _next) => { res.status(error.status || 500).json({ error: error.message }); }) as express.ErrorRequestHandler);
const aerie = http.createServer(app);
const port = await listen(aerie);
process.env.PORT = String(port);
test.after(() => { for (const server of [jellyfinServer, aerie]) { server.close(); server.closeAllConnections(); } mock.timers.reset(); mock.reset(); });

const post = (path: string, body: object) => settle(fetch(`http://127.0.0.1:${port}/api/cast${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  .then(async response => ({ status: response.status, body: await response.json() as any })));
/** The same request from another house, through the proxy. */
const outside = (path: string, body?: object, headers: Record<string, string> = {}) => settle(fetch(`http://127.0.0.1:${port}/api/cast${path}`, {
  method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
}).then(async response => ({ status: response.status, body: await response.json() as any })));
const [A, B] = ['a'.repeat(32), 'b'.repeat(32)];
const film = (extra: Partial<Parameters<typeof cast.play>[1]> = {}) => {
  const streamToken = cast.mintStreamToken('http://127.0.0.1:8096/Videos/x', 'video/mp4', 1, 'movies');
  return { url: `http://127.0.0.1:8200/api/cast-stream/${streamToken}.mp4`, contentType: 'video/mp4', title: 'Film', streamToken, canSeek: true, durationSec: 6000, ...extra };
};
const play = (ip: string, generation: string, extra = {}, user = 1) => cast.play(ip, film(extra), user, false, generation);
const status = (ip: string, generation: string, user = 1) => settle(cast.status(ip, user, false, generation));
const control = (ip: string, action: Parameters<typeof cast.control>[1], generation: string, value?: number, user = 1) => settle(cast.control(ip, action, value, user, false, generation));
const near = (actual: number | undefined, expected: number, margin = 3) => assert.ok(Math.abs(Number(actual) - expected) <= margin, `${actual} is not about ${expected}`);

/** Our playback is over, but not because the film reached its end. */
const takenOver = (now: Awaited<ReturnType<typeof status>>) => {
  assert.ok(!now.active || now.playerState === 'IDLE', JSON.stringify(now));
  assert.notEqual(now.idleReason, 'FINISHED');
};

// ---- Starting ----
test('starts the receiver, plays from the wanted place and controls it', async t => {
  const tv = await device(t);
  const title = 'Amélie – 千と千尋の神隠し 🎬 ' + 'é'.repeat(80);
  const media = film({ title, subtitle: '2001', imageUrl: 'http://127.0.0.1:8200/art', startTime: 1800 });
  assert.equal(await settle(cast.play(tv.ip, media, 1, false, A)), A);
  assert.deepEqual(tv.received.map(message => message.type), ['GET_STATUS', 'LAUNCH', 'LOAD']);
  assert.equal(tv.last('LAUNCH').appId, OUR_APP);
  const load = tv.last('LOAD');
  assert.deepEqual([load.currentTime, load.autoplay, load.media.contentId, load.media.contentType, load.media.streamType], [1800, true, media.url, 'video/mp4', 'BUFFERED']);
  assert.deepEqual(load.media.metadata, { metadataType: 0, title, subtitle: '2001', images: [{ url: 'http://127.0.0.1:8200/art' }] });
  const now = await status(tv.ip, A);
  assert.deepEqual([now.active, now.playerState, now.title, now.duration, now.controllerGeneration], [true, 'PLAYING', title, 6000, A]);
  near(now.currentTime, 1800);

  assert.equal(await control(tv.ip, 'pause', A), true);
  await wait(30);
  assert.equal((await status(tv.ip, A)).playerState, 'PAUSED');
  near(tv.position(), 1800);
  assert.equal(await control(tv.ip, 'play', A), true);
  assert.equal(await control(tv.ip, 'seek', A, 60), true);
  const later = await status(tv.ip, A);
  assert.equal(later.playerState, 'PLAYING'); near(later.currentTime, 60);
  assert.equal(await control(tv.ip, 'pause', B), false, 'an old player cannot control a newer one');
  assert.equal(await control(tv.ip, 'quit', A), true);
  assert.equal(tv.app, null);
  assert.equal(cast.resolveStreamToken(media.streamToken), null, 'the stream address stops working');
  assert.equal((await status(tv.ip, A)).active, false);
});

for (const framing of ['pieces', 'joined'] as const) test(`reads messages that arrive ${framing === 'pieces' ? 'in pieces' : 'joined together'}`, async t => {
  const tv = await device(t, { framing });
  await settle(play(tv.ip, A, { title: 'Ōkami 狼 🐺' }));
  assert.equal((await status(tv.ip, A)).title, 'Ōkami 狼 🐺');
  assert.equal(await control(tv.ip, 'pause', A), true);
  assert.equal((await status(tv.ip, A)).playerState, 'PAUSED');
});

test('waits for a TV that needs 20 seconds to wake up', async t => {
  const tv = await device(t, { launchSec: 20 }); // Chromium waits 60 seconds
  await settle(play(tv.ip, A));
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('reports a refused start quickly, without leaving a working stream address', async t => {
  for (const options of [{ launchError: 'NOT_FOUND' }, { loadFails: true }]) {
    const tv = await device(t, options), media = film(), began = Date.now();
    assert.ok(await failure(cast.play(tv.ip, media, 1, false, A)));
    assert.ok(Date.now() - began < 5000, 'the answer of the device is used, not a time limit');
    assert.equal(cast.resolveStreamToken(media.streamToken), null);
    assert.equal((await status(tv.ip, A)).active, false);
    Object.assign(options, { launchError: undefined, loadFails: false });
    assert.equal(await settle(play(tv.ip, B, {}, 2)), B, 'somebody else can try after that');
  }
});

test('a slow next episode either plays or leaves the TV free, never something in between', async t => {
  const options = { loadSec: 1 }, tv = await device(t, options);
  await settle(play(tv.ip, A));
  options.loadSec = 25;
  const error = await failure(play(tv.ip, B));
  await wait(120);
  if (error) assert.equal(tv.app, null, 'after "failed" our empty receiver must not stay on the TV');
  else assert.equal((await status(tv.ip, B)).playerState, 'PLAYING');
});

test('a lost answer to LOAD does not leave a film playing that Aerie calls failed', async t => {
  const tv = await device(t); tv.lose = 'LOAD';
  const error = await failure(play(tv.ip, A));
  await wait(5);
  if (error) assert.equal(tv.app, null); else assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

// ---- Ending ----
test('tells that the film or song finished', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A, { startTime: 5990 }));
  await status(tv.ip, A);
  tv.end('FINISHED');
  await wait(4);
  const end = await status(tv.ip, A);
  assert.deepEqual([end.active, end.playerState, end.idleReason], [true, 'IDLE', 'FINISHED']);
});

test('tells that a film which ended while the phone slept has finished', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A, { startTime: 5000 }));
  await wait(14 * 60, 1);
  tv.end('FINISHED');
  await wait(60, 1);
  assert.equal((await status(tv.ip, A)).idleReason, 'FINISHED');
});

test('tells that the TV could not play on', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A, { startTime: 600 }));
  tv.end('ERROR');
  await wait(4);
  assert.equal((await status(tv.ip, A)).idleReason, 'ERROR');
});

test('a stop by voice or with the remote is not the end of the film, and frees the TV', async t => {
  for (const stop of ['voice', 'remote']) {
    const tv = await device(t);
    await settle(play(tv.ip, A, { startTime: 900 }));
    if (stop === 'voice') tv.end('CANCELLED'); else tv.home();
    await wait(4);
    takenOver(await status(tv.ip, A));
    assert.equal(await settle(play(tv.ip, B, {}, 2)), B);
  }
});

test('the next episode uses the open receiver, during and after the previous one', async t => {
  const tv = await device(t), first = film();
  await settle(cast.play(tv.ip, first, 1, false, A));
  await settle(play(tv.ip, B));
  assert.equal(tv.count('LAUNCH'), 1);
  assert.equal(cast.resolveStreamToken(first.streamToken), null);
  assert.equal((await status(tv.ip, A)).active, false);
  assert.equal(await control(tv.ip, 'quit', A), false, 'the previous player cannot stop the new episode');
  assert.equal((await status(tv.ip, B)).playerState, 'PLAYING');
  tv.end('FINISHED');
  await settle(play(tv.ip, 'c'.repeat(32)));
  assert.equal(tv.count('LAUNCH'), 1);
  assert.equal((await status(tv.ip, 'c'.repeat(32))).playerState, 'PLAYING');
});

// ---- Other people ----
test('another member cannot look at, control or replace a running film', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  for (const attempt of [() => cast.play(tv.ip, film(), 2, false, B), () => cast.status(tv.ip, 2, false, A), () => cast.control(tv.ip, 'quit', undefined, 2, false, A)]) {
    assert.equal((await failure(attempt()))?.status, 403);
  }
  assert.equal(tv.count('LOAD'), 1);
  assert.equal(await settle(cast.control(tv.ip, 'pause', undefined, 9, true, A)), true, 'an administrator can');
  tv.end('FINISHED');
  assert.equal(await settle(play(tv.ip, B, {}, 2)), B, 'free again after the end');
});

test('a TV that is switched off is not called "in use by somebody else"', async () => {
  const nobody = '127.0.0.250';
  assert.ok(await failure(play(nobody, A)));
  await wait(120);
  assert.notEqual((await failure(play(nobody, B, {}, 2)))?.status, 403);
});

test('leaves YouTube and films from another app alone', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  tv.otherSenderPlays();
  takenOver(await status(tv.ip, A));
  assert.equal(await control(tv.ip, 'quit', A), false);
  await settle(play(tv.ip, B));
  tv.open('233637DE', 'YouTube'); tv.otherSenderPlays();
  takenOver(await status(tv.ip, B));
  assert.equal(await control(tv.ip, 'quit', B), false);
  assert.deepEqual([tv.app.displayName, tv.count('STOP')], ['YouTube', 0]);
  await settle(play(tv.ip, A));
  assert.equal(tv.app.appId, OUR_APP, 'Play replaces it, as with every other sender');
});

// ---- Trouble ----
test('one connection stays alive for a minute without anybody asking', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  await wait(60);
  assert.equal(tv.connected, 1);
  assert.ok(tv.pings >= 11 && tv.longestSilence <= 10_000, `${tv.pings} pings, ${tv.longestSilence} ms silent`);
  assert.ok(tv.asked >= 11 && tv.pongs === tv.asked, 'every question of the device is answered');
  near((await status(tv.ip, A)).currentTime, 60);
});

test('a lost answer or a broken connection costs one call, not the film', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  tv.lose = 'PAUSE';
  assert.ok(await failure(cast.control(tv.ip, 'pause', undefined, 1, false, A)));
  assert.equal((await status(tv.ip, A)).playerState, 'PAUSED');
  tv.dropConnections(); await wait(1);
  assert.equal((await status(tv.ip, A)).playerState, 'PAUSED');
  tv.breakOn = 'PLAY';
  const began = Date.now();
  assert.ok(await failure(cast.control(tv.ip, 'play', undefined, 1, false, A)));
  assert.ok(Date.now() - began < 2000, 'a broken connection is noticed at once');
  assert.equal(await control(tv.ip, 'play', A), true);
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
  assert.deepEqual([tv.connected, tv.count('LOAD')], [3, 1]);
});

test('a TV that was restarted plays again with its new address inside', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  const before = tv.last('LOAD').dst;
  tv.reboot(); await wait(1);
  takenOver(await status(tv.ip, A));
  await settle(play(tv.ip, B));
  tv.home(); // the receiver alone was closed, the connection stays
  await settle(play(tv.ip, A));
  assert.equal(new Set([before, ...tv.received.filter(message => message.type === 'LOAD').map(message => message.dst)]).size, 3);
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('notices within half a minute that a connection is dead and makes a new one', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  tv.goSilent();
  await wait(30);
  await failure(cast.status(tv.ip, 1, false, A)); // one failed call is fine
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('connects again after the receiver dropped its senders', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  tv.dropSenders();
  await failure(cast.status(tv.ip, 1, false, A)); // one failed call is fine
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('a refused command is not reported as done, and the film stays ours', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  for (const refuse of ['INVALID_PLAYER_STATE', 'INVALID_REQUEST']) {
    tv.refuse = refuse;
    const result = await settle(cast.control(tv.ip, 'pause', undefined, 1, false, A).catch(() => 'refused'));
    assert.notEqual(result, true);
  }
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('keeps the film when a status leaves out the media, which Google allows', async t => {
  const tv = await device(t);
  await settle(play(tv.ip, A));
  tv.omitMedia = true;
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
  assert.equal(await control(tv.ip, 'pause', A), true);
});

for (const length of [null, 'growing'] as const) test(`a live conversion keeps its real length when the TV says ${length || 'nothing'}`, async t => {
  const tv = await device(t, { length });
  await settle(play(tv.ip, A, { canSeek: false, durationSec: 4800 }));
  near((await status(tv.ip, A)).duration, 4800);
});

// ---- Finding devices ----
test('tells a TV from a speaker, also when the first question gets lost', async t => {
  const [tv, speaker] = [await device(t), await device(t, { services: [homeMini], missQuestions: 1 })];
  const found = await settle(cast.discover(true));
  assert.deepEqual(found.find(d => d.ip === tv.ip), { ip: tv.ip, name: 'Living room TV', kind: 'tv', via: 'cast' });
  assert.deepEqual(found.find(d => d.ip === speaker.ip), { ip: speaker.ip, name: 'Kitchen é', kind: 'speaker', via: 'cast' });
});

test('a TV that leads a speaker group keeps its own name', async t => {
  const tv = await device(t, { services: [speakerGroup, chromecast] });
  assert.deepEqual((await settle(cast.discover(true))).find(d => d.ip === tv.ip), { ip: tv.ip, name: 'Living room TV', kind: 'tv', via: 'cast' });
});

// ---- Through the routes ----
test('a speaker takes music but no film', async t => {
  const speaker = await device(t, { services: [homeMini] });
  await settle(cast.discover(true));
  const refused = await post('/play', { ip: speaker.lanIp, itemId: 'film' });
  assert.deepEqual([refused.status, refused.body.error, speaker.connected], [400, 'device_has_no_screen', 0]);
  const music = await post('/play-audio', { ip: speaker.lanIp, source: 'jellyfin', itemId: 'song', positionSec: 30, controllerGeneration: A });
  assert.deepEqual(music.body, { ok: true, canSeek: true, offset: 0, controllerGeneration: A });
  assert.deepEqual([speaker.last('LOAD').media.contentType, speaker.last('LOAD').currentTime], ['audio/mpeg', 30]);
});

test('a live conversion starts at the wanted place through its address, not by jumping', async t => {
  const tv = await device(t, { length: null });
  await settle(cast.discover(true));
  const started = await post('/play', { ip: tv.lanIp, itemId: 'mkv', positionSec: 1200, controllerGeneration: A });
  assert.deepEqual(started.body, { ok: true, canSeek: false, offset: 1200, controllerGeneration: A });
  const load = tv.last('LOAD'), token = /cast-stream\/([a-f0-9]{32})/.exec(load.media.contentId)![1];
  assert.equal(load.currentTime, 0);
  assert.equal(new URL(cast.resolveStreamToken(token)!.url).searchParams.get('StartTimeTicks'), String(1200e7));
  assert.doesNotMatch(JSON.stringify(tv.received), /secret-key/, 'the device never sees the Jellyfin key');
});

test('the chosen subtitles go along, and in the next episode those of the same language', async t => {
  const tv = await device(t);
  await settle(cast.discover(true));
  const cases = [[{ index: 2, lang: 'eng' }, 2], [{ index: 9, lang: 'dut' }, 4], [{ index: 2, lang: 'dut', forced: true }, 3],
    [{ index: 3, lang: 'dut' }, 4],
    [{ index: 5, lang: 'fre' }, null], [{ index: 2, lang: 'ger' }, null], [undefined, null], ['x', null]] as const;
  for (const [subtitle, index] of cases) {
    assert.equal((await post('/play', { ip: tv.lanIp, itemId: 'subbed', positionSec: 600, controllerGeneration: A, subtitle })).status, 200);
    const load = tv.last('LOAD');
    if (index == null) { assert.deepEqual([load.media.tracks, load.activeTrackIds], [undefined, undefined], JSON.stringify(subtitle)); continue; }
    const [track] = load.media.tracks;
    assert.deepEqual([load.activeTrackIds, track.trackId, track.type, track.trackContentType], [[1], 1, 'TEXT', 'text/vtt']);
    const stream = cast.resolveStreamToken(track.trackContentId.split('/').at(-1))!;
    assert.equal(new URL(stream.url).pathname, `/Videos/subbed/s/Subtitles/${index}/0/Stream.vtt`);
  }
  assert.doesNotMatch(JSON.stringify(tv.received), /secret-key/);
});

test('subtitles of a live conversion start where the film starts', async t => {
  const tv = await device(t, { length: null });
  await settle(cast.discover(true));
  library.subbedMkv = { ...library.subbed, Container: 'mkv' };
  await post('/play', { ip: tv.lanIp, itemId: 'subbedMkv', positionSec: 1200, controllerGeneration: A, subtitle: { index: 4, lang: 'dut' } });
  const stream = cast.resolveStreamToken(tv.last('LOAD').media.tracks[0].trackContentId.split('/').at(-1))!;
  assert.equal(new URL(stream.url).pathname, `/Videos/subbedMkv/s/Subtitles/4/${1200e7}/Stream.vtt`);
});

test('a TV that refuses the subtitles still plays the film', async t => {
  const tv = await device(t, { captionsFail: true });
  await settle(play(tv.ip, A, { captions: { url: 'http://127.0.0.1:8200/api/cast-stream/vtt', name: 'Dutch', lang: 'dut' } }));
  assert.deepEqual([tv.count('LOAD'), tv.last('LOAD').media.tracks], [2, undefined]);
  assert.equal((await status(tv.ip, A)).playerState, 'PLAYING');
});

test('without the subtitles it still has to start before the proxy gives up', async t => {
  const tv = await device(t, { captionsFail: true, loadSec: 30 });
  const began = Date.now();
  await settle(assert.rejects(play(tv.ip, A, { captions: { url: 'http://127.0.0.1:8200/api/cast-stream/vtt', name: 'Dutch' } })));
  assert.equal(tv.count('LOAD'), 2);
  assert.ok(Date.now() - began < 60_000, String(Date.now() - began));
});

test('an album does not search the network again between its songs', async t => {
  const tv = await device(t);
  await settle(cast.discover(true));
  await post('/play-audio', { ip: tv.lanIp, source: 'jellyfin', itemId: 'song', controllerGeneration: A });
  for (let minute = 0; minute < 7; minute++) { await wait(60, 1); await status(tv.ip, A); }
  tv.end('FINISHED');
  assert.equal((await status(tv.ip, A)).idleReason, 'FINISHED');
  const connect = net.connect;
  let searched = 0;
  const probe = mock.method(net, 'connect', (...args: any[]) => { if (args[0]?.port === 8009) searched++; return (connect as any)(...args); });
  try {
    const next = await post('/play-audio', { ip: tv.lanIp, source: 'jellyfin', itemId: 'song', controllerGeneration: B });
    assert.deepEqual([next.status, searched], [200, 0]);
  } finally { probe.mock.restore(); }
});

test('somebody outside cannot start anything here, not even on a device the server knows', async t => {
  const tv = await device(t);
  await settle(cast.discover(true));
  assert.deepEqual((await outside('/devices?refresh=1')).body, []);
  for (const [path, body] of [['/play', { itemId: 'film' }], ['/play-audio', { source: 'jellyfin', itemId: 'song' }]] as const) {
    const refused = await outside(path, { ip: tv.lanIp, ...body }, { 'x-role': 'admin' });
    assert.deepEqual([refused.status, refused.body], [403, { error: 'cast_home_only', message: 'You can only cast to this device at home.' }]);
  }
  assert.equal(tv.connected, 0);
});

test('who started at home and lost the Wi-Fi can still follow and stop it, nobody else outside', async t => {
  const tv = await device(t);
  await settle(cast.discover(true));
  await post('/play', { ip: tv.lanIp, itemId: 'film', controllerGeneration: A });
  const where = `/status?ip=${tv.lanIp}&controllerGeneration=${A}`, stop = { ip: tv.lanIp, action: 'quit', controllerGeneration: A };
  assert.equal((await outside(where)).body.playerState, 'PLAYING');
  for (const headers of [{ 'x-user': '2' }, { 'x-user': '2', 'x-role': 'admin' }]) {
    assert.deepEqual(await outside(where, undefined, headers), { status: 200, body: { active: false } });
    assert.deepEqual(await outside('/control', stop, headers), { status: 200, body: { ok: false } });
  }
  assert.equal(tv.playing?.state, 'PLAYING');
  assert.deepEqual((await outside('/control', stop)).body, { ok: true });
  assert.equal(tv.app, null);
});

test('the receiver page of Google may load the stream', async t => {
  const tv = await device(t);
  await settle(cast.discover(true));
  await post('/play', { ip: tv.lanIp, itemId: 'film' });
  const response = await settle(fetch(tv.last('LOAD').media.contentId));
  assert.deepEqual([response.status, response.headers.get('content-type'), await settle(response.text())], [200, 'video/mp4', 'media']);
  // A browser throws the film away when a page on another site gets "same-origin".
  assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin');
});

// ---- What goes to the device (developers.google.com/cast/docs/media) ----
for (const [id, why, untouched] of [
  ['film', 'H.264 High 4.1 with stereo AAC', true],
  ['mkv', 'HEVC in mkv', false],
  ['surround', 'AAC with six channels', false],
  ['tenBit', '10-bit H.264', false],
  ['level51', 'H.264 level 5.1 at 60 frames', false],
] as const) test(`${why} goes to a TV ${untouched ? 'untouched' : 'converted'}`, async () => {
  assert.equal((await settle(jellyfin.castSource(id))).canSeek, untouched);
});
for (const [id, why, untouched] of [
  ['song', 'mp3', true],
  ['m4a', 'AAC in m4a', true],
  ['alac', 'Apple Lossless', false],
  ['flac192', 'FLAC of 192 kHz', false],
] as const) test(`${why} goes to a speaker ${untouched ? 'untouched' : 'converted'}`, async () => {
  assert.equal((await settle(jellyfin.castAudioSource(id))).canSeek, untouched);
});
test('a conversion does not copy a 10-bit picture', async () => {
  const { url } = await settle(jellyfin.castSource('tenBitMkv'));
  assert.match(url, /[?&](MaxVideoBitDepth=8|AllowVideoStreamCopy=false)(&|$)/i);
});

test('a TV that is switched off does not stay in use by the person who tried it', async t => {
  const tv = await device(t, { loadSec: 1000 });
  const attempt = failure(cast.play(tv.ip, film(), 1, false, A));
  await wait(5); tv.goSilent();
  assert.ok(await attempt);
  await wait(200);
  const other = await failure(cast.play(tv.ip, film(), 2, false, B));
  assert.notEqual(other?.message, 'cast_session_forbidden');
});
