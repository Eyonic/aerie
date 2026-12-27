import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { describe, DlnaClient, didl, formatClock, parseClock } from '../src/services/dlna.js';

/** A Samsung-like TV: plays nothing, but answers like one. */
async function fakeTv(options: { refusePlay?: number; notReady?: number; refuseSeek?: boolean; seekLater?: number; silentPlay?: boolean; stoppedFor?: number } = {}) {
  const tv = { state: 'NO_MEDIA_PRESENT', uri: '', position: 0, duration: 5400, calls: [] as string[], metadata: '', target: 0 };
  let notReady = options.notReady || 0, looks = 0, stopped = options.stoppedFor || 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/dmr') {
      res.end('<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>Living &amp; room</friendlyName><serviceList>'
        + '<service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType><controlURL>/upnp/control/RenderingControl1</controlURL></service>'
        + '<service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/upnp/control/AVTransport1</controlURL></service></serviceList></device></root>');
      return;
    }
    let body = ''; req.on('data', d => { body += d; }); req.on('end', () => {
      const action = String(req.headers.soapaction).replace(/^.*#|"$/g, '');
      tv.calls.push(action);
      const refuse = (code: number) => { res.statusCode = 500; res.end(`<s:Fault><detail><UPnPError><errorCode>${code}</errorCode><errorDescription>No</errorDescription></UPnPError></detail></s:Fault>`); };
      const field = (name: string) => new RegExp(`<${name}>([^<]*)<`).exec(body)?.[1] || '';
      if (action === 'SetAVTransportURI') { tv.uri = field('CurrentURI').replace(/&amp;/g, '&'); tv.metadata = field('CurrentURIMetaData'); tv.state = 'STOPPED'; tv.position = 0; }
      if (action === 'Play') { if (options.refusePlay) return refuse(options.refusePlay); if (notReady-- > 0) return refuse(701); if (!stopped) tv.state = 'PLAYING'; if (options.silentPlay) return req.socket.destroy(); }
      if (action === 'GetTransportInfo' && tv.calls.includes('Play') && stopped && --stopped === 0) tv.state = 'PLAYING';
      if (action === 'Pause') tv.state = 'PAUSED_PLAYBACK';
      if (action === 'Stop') tv.state = 'STOPPED';
      if (action === 'Seek') { assert.equal(field('Unit'), 'REL_TIME'); if (options.refuseSeek) return refuse(710); const to = parseClock(field('Target')); if (options.seekLater) { looks = options.seekLater; tv.position = 2; tv.target = to; } else tv.position = to; }
      if (action === 'GetPositionInfo' && looks && --looks === 0) tv.position = tv.target;
      res.end(action === 'GetTransportInfo' ? `<CurrentTransportState>${tv.state}</CurrentTransportState>`
        : action === 'GetPositionInfo' ? `<TrackDuration>${formatClock(tv.duration)}</TrackDuration><TrackURI>${tv.uri.replace(/&/g, '&amp;')}</TrackURI><RelTime>${formatClock(tv.position)}</RelTime>` : '<ok/>');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  return { tv, port, client: new DlnaClient('127.0.0.1', '/upnp/control/AVTransport1', port, async () => {}), close: () => server.close() };
}
const film = { url: 'http://192.168.1.2:8200/api/cast-stream/a.mkv?x=1&y=2', contentType: 'video/x-mkv', title: 'Tom & <Jerry>', canSeek: true, durationSec: 5400, controllerGeneration: 'a'.repeat(32) };

test('recognises a renderer and its control address', async () => {
  const { port, close } = await fakeTv();
  assert.deepEqual(await describe('127.0.0.1', port), { ip: '127.0.0.1', name: 'Living & room', controlPath: '/upnp/control/AVTransport1' });
  close();
  assert.equal(await describe('127.0.0.1', port), null);
});

test('plays from the wanted place, waits while the TV opens its player, and controls it', async () => {
  const { tv, client, close } = await fakeTv({ notReady: 2 });
  await client.play({ ...film, startTime: 1800 });
  assert.equal(tv.uri, film.url);
  assert.match(tv.metadata, /Tom &amp;amp; &amp;lt;Jerry/);
  assert.deepEqual(await client.status(), { active: true, title: film.title, controllerGeneration: film.controllerGeneration, playerState: 'PLAYING', currentTime: 1800, duration: 5400 });
  assert.equal(await client.control('pause', undefined, film.controllerGeneration), true);
  assert.equal((await client.status()).playerState, 'PAUSED');
  await client.control('seek', 60, film.controllerGeneration);
  assert.equal((await client.status()).currentTime, 60);
  assert.equal(await client.control('pause', undefined, 'b'.repeat(32)), false);
  assert.equal(await client.control('quit', undefined, film.controllerGeneration), true);
  assert.equal(tv.state, 'STOPPED');
  close();
});

test('tells the end of the film from somebody pressing Stop', async () => {
  const { tv, client, close } = await fakeTv();
  await client.play(film); tv.position = 5395; await client.status(); tv.state = 'STOPPED';
  assert.equal((await client.status()).idleReason, 'FINISHED');
  assert.equal((await client.status()).active, false);
  await client.play(film); tv.position = 900; await client.status(); tv.state = 'NO_MEDIA_PRESENT';
  const stopped = await client.status();
  assert.deepEqual([stopped.idleReason, stopped.currentTime], ['CANCELLED', 900]);
  close();
});

test('leaves the TV alone when somebody started something else on it', async () => {
  const { tv, client, close } = await fakeTv();
  await client.play(film);
  tv.uri = 'http://192.168.1.9/other.mp4'; tv.calls.length = 0;
  assert.equal(await client.control('quit', undefined, film.controllerGeneration), false);
  assert.ok(!tv.calls.includes('Stop'));
  close();
});

test('reports a refusal instead of pretending to play', async () => {
  const { client, close } = await fakeTv({ refusePlay: 716 });
  await assert.rejects(client.play(film), /tv_refused_Play_716/);
  await client.control('quit', undefined, film.controllerGeneration);
  assert.equal((await client.status()).active, false);
  close();
});

test('a live conversion is announced as not seekable', () => {
  assert.match(didl({ ...film, canSeek: false }), /DLNA\.ORG_OP=00/);
  assert.doesNotMatch(didl({ ...film, canSeek: false }), /duration=/);
  assert.match(didl(film), /DLNA\.ORG_OP=01.*duration="01:30:00\.000"/);
});

test('returns only when the TV has reached the wanted place', async () => {
  const { client, close } = await fakeTv({ seekLater: 4 });
  await client.play({ ...film, startTime: 3600 });
  assert.equal((await client.status()).currentTime, 3600);
  close();
});

test('a refused jump is an error, so the first seconds never become the saved place', async () => {
  const { tv, client, close } = await fakeTv({ refuseSeek: true });
  await assert.rejects(client.play({ ...film, startTime: 3600 }), /tv_cannot_jump/);
  assert.equal(await client.control('quit', undefined, film.controllerGeneration), true);
  assert.equal(tv.state, 'STOPPED');
  close();
});

test('a lost answer to Play does not leave a film nobody can stop', async () => {
  const { tv, client, close } = await fakeTv({ silentPlay: true });
  await client.play(film);
  assert.equal((await client.status()).playerState, 'PLAYING');
  assert.equal(await client.control('quit', undefined, film.controllerGeneration), true);
  assert.equal(tv.state, 'STOPPED');
  close();
});

test('waits longer for a live conversion, and stops a film that will not start', async () => {
  const slow = await fakeTv({ stoppedFor: 25 });
  await slow.client.play({ ...film, canSeek: false });
  assert.equal((await slow.client.status()).playerState, 'PLAYING');
  slow.close();
  const never = await fakeTv({ stoppedFor: 1000 });
  await assert.rejects(never.client.play(film), /tv_cannot_play_this/);
  assert.equal(await never.client.control('quit', undefined, film.controllerGeneration), true);
  assert.equal(never.tv.calls.at(-1), 'Stop');
  never.close();
});

test('a button pressed after the end neither restarts the film nor hides that it ended', async () => {
  for (const button of ['play', 'pause', 'seek'] as const) {
    const { tv, client, close } = await fakeTv();
    await client.play(film); tv.position = 5395; await client.status(); tv.state = 'STOPPED'; tv.calls.length = 0;
    assert.equal(await client.control(button, 5, film.controllerGeneration), true);
    assert.ok(!tv.calls.some(call => ['Play', 'Pause', 'Seek'].includes(call)));
    assert.equal((await client.status()).idleReason, 'FINISHED');
    assert.equal(client.inUse, false);
    close();
  }
});

test('follows the film by itself while the phone sleeps', async t => {
  const { tv, client, close } = await fakeTv();
  await client.play(film);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  tv.position = 5390; t.mock.timers.tick(10_000); await client.watch();
  tv.state = 'STOPPED'; t.mock.timers.tick(10_000); await client.watch();
  assert.equal(client.inUse, true);
  assert.deepEqual([(await client.status()).idleReason, client.inUse], ['FINISHED', false]);
  await client.play(film); tv.position = 700; t.mock.timers.tick(10_000); await client.watch(); close();
  t.mock.timers.tick(60_000); await client.watch(); assert.equal(client.inUse, true);
  t.mock.timers.tick(11 * 60_000); await client.watch();
  const gone = await client.status();
  assert.deepEqual([gone.idleReason, gone.currentTime], ['CANCELLED', 700]);
});

test('the growing length of a live conversion does not end the film early, and loading is not place 0', async () => {
  const { tv, client, close } = await fakeTv();
  await client.play({ ...film, canSeek: false }); tv.duration = 610; tv.position = 600;
  assert.equal((await client.status()).duration, 5400);
  tv.state = 'TRANSITIONING'; tv.position = 0;
  assert.deepEqual([(await client.status()).playerState, (await client.status()).currentTime], ['BUFFERING', 600]);
  tv.state = 'STOPPED';
  assert.equal((await client.status()).idleReason, 'CANCELLED');
  close();
});
