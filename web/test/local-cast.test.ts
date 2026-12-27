// api.cast with a device on the network of the phone: a pretend app, a pretend device and a pretend server.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure, near, pretendApp, pretendDevice, settle, wait, type PretendDevice } from './pretend-chromecast';

const [A, B] = ['a'.repeat(32), 'b'.repeat(32)];
const TV = { id: 'tv1', name: 'Living room', model: 'Chromecast', screen: true };
const SPEAKER = { id: 'mini', name: 'Kitchen', model: 'Google Home Mini', screen: false };
let tv: PretendDevice, app: ReturnType<typeof pretendApp>, api: typeof import('../src/lib/api')['api'], page: EventTarget & { visibilityState: string };
/** The server: what it was asked, and how it answers. */
let server: { asked: any[]; ended: string[]; home: any[] | Error; canSeek: boolean; fails: string };

const answer = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
beforeEach(async () => {
  vi.useFakeTimers(); vi.resetModules();
  tv = pretendDevice();
  app = pretendApp({ tv1: tv, mini: tv });
  server = { asked: [], ended: [], home: [], canSeek: true, fails: '' };
  const target = new EventTarget() as any;
  target.CloudBoxNative = app.bridge;
  page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', target); vi.stubGlobal('document', page);
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {}, setItem: () => {}, length: 0, key: () => null });
  vi.stubGlobal('location', { pathname: '/', href: '/', origin: 'https://aerie.test' });
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    if (path.startsWith('/api/cast/devices')) return server.home instanceof Error ? answer({ error: server.home.message }, 502) : answer(server.home);
    if (path === '/api/cast/source/end') { server.ended.push(body.token); return answer({ ok: true }); }
    if (path !== '/api/cast/source') throw new Error(`unexpected request: ${path}`);
    if (server.fails) return answer({ error: server.fails, requestId: '1234567890' }, 503);
    server.asked.push(body);
    const token = `token${server.asked.length}`, at = body.positionSec;
    return answer({ url: `https://aerie.test/api/cast-stream/${token}.mp4`, contentType: 'video/mp4', title: `Item ${body.itemId}`, subtitle: '', imageUrl: 'https://aerie.test/art',
      startTime: server.canSeek ? at : 0, canSeek: server.canSeek, offset: server.canSeek ? 0 : at, durationSec: 6000 - (server.canSeek ? 0 : at), token });
  }));
  ({ api } = await import('../src/lib/api'));
  await import('../src/lib/local-cast'); // loaded on first use; ready here, so slow computers do not change the timing
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

const find = async (...devices: object[]) => {
  const list = api.cast.devices(true);
  await vi.advanceTimersByTimeAsync(10);
  await vi.waitFor(() => expect(app.searches).toBeGreaterThan(0));
  app.report(devices, true);
  return settle(list);
};
const cast = { get play() { return (id: string, at = 0, generation = A) => settle(api.cast.play('local:tv1', id, at, generation)); },
  status: (generation = A) => settle(api.cast.status('local:tv1', generation)),
  control: (action: 'play' | 'pause' | 'quit', generation = A) => settle(api.cast.control('local:tv1', action, undefined, generation)) };
const screen = (state: 'visible' | 'hidden') => { page.visibilityState = state; page.dispatchEvent(new Event('visibilitychange')); };

describe('finding devices', () => {
  it('lists those of the server first and those of the phone after them, each once', async () => {
    server.home = [{ ip: '10.0.0.5', name: 'Samsung', kind: 'tv' }, { ip: '10.0.0.6', name: 'Living room', kind: 'tv' }];
    expect(await find(SPEAKER, TV, { id: 'x', name: 'Bedroom', screen: null })).toEqual([...server.home,
      { ip: 'local:x', name: 'Bedroom', kind: 'tv' }, { ip: 'local:mini', name: 'Kitchen', kind: 'speaker' }]);
  });

  it('a failing half never hides the other', async () => {
    server.home = new Error('server_error');
    expect(await find(TV)).toEqual([{ ip: 'local:tv1', name: 'Living room', kind: 'tv' }]);
    server.home = [{ ip: '10.0.0.5', name: 'Samsung', kind: 'tv' }];
    app.bridge.castDiscover.mockImplementation(() => { throw new Error('no'); });
    app.report([], true);
    expect(await settle(api.cast.devices(true))).toEqual(server.home);
    server.home = new Error('server_error');
    expect(await failure(api.cast.devices(true))).toBeTruthy();
  });

  it('answers one second after the last find, without waiting for the end of the search', async () => {
    const began = Date.now(), list = api.cast.devices();
    await vi.waitFor(() => expect(app.searches).toBe(1));
    await wait(0.5); app.report([TV], false);
    await wait(0.6); app.report([TV, SPEAKER], false);
    expect(await settle(list)).toHaveLength(2);
    expect(Date.now() - began).toBeLessThan(2500);
    expect(await settle(api.cast.devices())).toHaveLength(2);
    expect(app.searches, 'remembered for a while').toBe(1);
  });

  it('a Chromecast that is slower than another TV still gets into the open menu', async () => {
    const more = vi.fn();
    window.addEventListener('aerie:cast-devices', more);
    const other = { id: 'tv2', name: 'Upstairs', screen: true }, list = api.cast.devices();
    await vi.waitFor(() => expect(app.searches).toBe(1));
    await wait(0.3); app.report([other], false);
    expect(await settle(list)).toHaveLength(1);
    expect(more, 'the answer itself has it').not.toHaveBeenCalled();
    app.report([other], false);
    app.report([other, TV], false);
    app.report([other, TV], true);
    expect(more).toHaveBeenCalledTimes(1);
    expect((await settle(api.cast.devices())).map(device => device.name)).toEqual(['Living room', 'Upstairs']);
    expect(app.searches, 'without searching again').toBe(1);
  });

  it('a speaker that answers first does not hide the TV', async () => {
    const list = api.cast.devices(true);
    await vi.waitFor(() => expect(app.searches).toBe(1));
    await wait(0.5); app.report([SPEAKER], false);
    await wait(2.5);
    const other = api.cast.devices(); // another player opens while the search still runs
    await wait(0.5); app.report([SPEAKER, TV], false);
    for (const answer of [list, other]) expect((await settle(answer)).map(device => device.name)).toEqual(['Living room', 'Kitchen']);
    const speakers = api.cast.devices(true);
    await wait(0.5); app.report([SPEAKER], false); await wait(5); app.report([SPEAKER], true);
    expect(await settle(speakers, 1), 'only a speaker').toHaveLength(1);
  });

  it('at home the list of the server does not wait for the phone', async () => {
    server.home = [{ ip: '10.0.0.5', name: 'Samsung', kind: 'tv' }];
    for (let player = 0; player < 2; player++) {
      const began = Date.now();
      expect(await settle(api.cast.devices())).toEqual(server.home);
      expect(Date.now() - began).toBeLessThan(700);
      await wait(6); app.report([], true); await wait(20);
    }
    void api.cast.devices(true);
    await wait(3); app.report([TV], true); await wait(1);
    expect(await settle(api.cast.devices()), 'found meanwhile').toHaveLength(2);
    // Outside, the server knows nothing and the phone gets all the time it needs.
    server.home = [];
    const outside = api.cast.devices(true);
    await wait(5); app.report([TV], false);
    expect(await settle(outside)).toHaveLength(1);
  });

  it('does not wait forever for an app that never reports', async () => {
    expect(await settle(api.cast.devices(), 15)).toEqual([]);
  });

  it('asks only the server in a browser or an older app', async () => {
    (window as any).CloudBoxNative = { authToken: () => {} };
    server.home = [{ ip: '10.0.0.5', name: 'Samsung', kind: 'tv' }];
    expect(await settle(api.cast.devices())).toEqual(server.home);
    const { noCastDeviceText } = await import('../src/lib/castError');
    expect(noCastDeviceText('No TV found.')).toMatch(/^No TV found\. .*newest Aerie app/);
    for (const other of [undefined, app.bridge]) { (window as any).CloudBoxNative = other; expect(noCastDeviceText('No TV found.')).toBe('No TV found.'); }
  });
});

describe('playing', () => {
  beforeEach(async () => { await find(TV, SPEAKER); });

  it('asks for the subtitles that are on', async () => {
    await find(TV);
    await settle(api.cast.play('local:tv1', 'film', 60, A, undefined, { index: 4, lang: 'dut' }));
    expect(server.asked).toEqual([{ kind: 'video', itemId: 'film', positionSec: 60, subtitle: { index: 4, lang: 'dut' } }]);
  });

  it('plays, controls and stops, and ends the stream', async () => {
    expect(await cast.play('film', 1800)).toEqual({ ok: true, canSeek: true, offset: 0, controllerGeneration: A });
    expect(server.asked).toEqual([{ kind: 'video', itemId: 'film', positionSec: 1800 }]);
    expect([tv.last('LOAD').media.contentId, tv.last('LOAD').currentTime]).toEqual(['https://aerie.test/api/cast-stream/token1.mp4', 1800]);
    expect(JSON.stringify(tv.received)).not.toContain('"token"');
    near((await cast.status()).currentTime, 1800);
    expect(await cast.control('pause', B)).toEqual({ ok: false });
    expect(await cast.control('pause')).toEqual({ ok: true });
    expect((await cast.status()).playerState).toBe('PAUSED');
    expect(await settle(api.cast.status('local:tv1'))).toEqual({ active: false });
    expect(await cast.control('quit')).toEqual({ ok: true });
    expect([tv.app, server.ended]).toEqual([null, ['token1']]);
    expect(await cast.status()).toEqual({ active: false });
    await wait(40);
    expect(tv.open, 'the connection is closed when nothing plays').toBe(0);
  });

  it('makes its own generation when the player gives none', async () => {
    const started = await settle(api.cast.play('local:tv1', 'film'));
    expect(started.controllerGeneration).toMatch(/^[a-f0-9]{32}$/);
    expect((await cast.status(started.controllerGeneration)).playerState).toBe('PLAYING');
  });

  it('music goes to a speaker, a film does not', async () => {
    const error = await failure(api.cast.play('local:mini', 'film', 0, A));
    expect([error?.message, server.asked.length]).toEqual(['device_has_no_screen', 0]);
    await settle(api.cast.playAudio('local:mini', { source: 'audiobookshelf', itemId: 'book', fileId: '12' }, 30, A));
    expect(server.asked).toEqual([{ kind: 'audio', source: 'audiobookshelf', itemId: 'book', fileId: '12', positionSec: 30 }]);
  });

  it('the next episode ends the stream of the one before, only after it plays', async () => {
    await cast.play('one');
    tv.options.loadSec = 5;
    const next = api.cast.play('local:tv1', 'two', 0, B);
    await wait(4);
    expect(server.ended).toEqual([]);
    await settle(next);
    expect(server.ended).toEqual(['token1']);
    expect(await cast.status(A)).toEqual({ active: false });
    expect((await cast.status(B)).playerState).toBe('PLAYING');
    tv.end('FINISHED'); await wait(1);
    expect((await cast.status(B)).idleReason).toBe('FINISHED');
    expect(server.ended).toEqual(['token1', 'token2']);
  });

  it('a failed start ends its stream, frees the TV and says why', async () => {
    const { castErrorText } = await import('../src/lib/castError');
    server.fails = 'cast_no_public_address';
    expect(castErrorText(await failure(api.cast.play('local:tv1', 'film', 0, A)), 'TV')).toContain('no address on the internet');
    expect(tv.connected, 'the TV was left alone').toBe(0);
    server.fails = ''; tv.options.loadFails = true;
    expect((await failure(api.cast.play('local:tv1', 'film', 0, A)))?.message).toBe('tv_cannot_play_this');
    expect([server.ended, tv.app]).toEqual([['token1'], null]);
    tv.reachable = false; await wait(40);
    expect((await failure(api.cast.play('local:tv1', 'film', 0, A)))?.message).toBe('tv_not_responding');
    expect(server.ended).toEqual(['token1', 'token2']);
    expect((await failure(api.cast.play('local:gone', 'film', 0, A)))?.message).toBe('unknown_device');
  });

  it('a TV that starts after all is stopped again', async () => {
    tv.lose = 'LOAD'; tv.options.loadSec = 1;
    const attempt = api.cast.play('local:tv1', 'film', 0, A);
    attempt.catch(() => {});
    await wait(40); tv.goSilent(); tv.reachable = false;
    await failure(attempt);
    expect(tv.playing?.state).toBe('PLAYING');
    tv.reachable = true;
    await wait(30);
    expect(tv.app).toBeNull();
  });

  it('two things at once happen one after the other', async () => {
    const [first, second] = [api.cast.play('local:tv1', 'one', 0, A), api.cast.play('local:tv1', 'two', 0, B)];
    await settle(Promise.all([first, second]));
    expect(tv.last('LOAD').media.contentId).toContain('token2');
    expect((await cast.status(B)).playerState).toBe('PLAYING');
    expect(tv.connected).toBe(1);
  });
});

describe('a phone that is locked while the TV still starts', () => {
  beforeEach(async () => { await find(TV); });
  const lock = async () => { await wait(3); screen('hidden'); await wait(5); app.network = false; tv.dropConnections(); };
  const unlock = async () => { screen('visible'); await wait(3); app.network = true; };

  it('keeps the film that the TV started meanwhile', async () => {
    for (const sleep of [2, 30, 1800]) {
      const loads = tv.count('LOAD');
      tv.options.loadSec = 10;
      const attempt = api.cast.play('local:tv1', 'film', 600, A);
      let heard = false; void attempt.then(() => { heard = true; }, () => { heard = true; });
      await lock(); await wait(sleep);
      expect(heard, 'nothing is known yet').toBe(false);
      await unlock();
      expect(await settle(attempt, 5)).toMatchObject({ ok: true, controllerGeneration: A });
      await wait(100);
      const now = await cast.status();
      expect([now.playerState, tv.count('LOAD') - loads, tv.count('STOP'), server.ended]).toEqual(['PLAYING', 1, 0, []]);
      expect(await cast.control('quit')).toEqual({ ok: true });
      expect([tv.app, server.ended]).toEqual([null, [`token${server.asked.length}`]]);
      server.ended = []; tv.received = [];
    }
  });

  it('counts a film that is still loading as started', async () => {
    tv.options.loadSec = 40;
    const attempt = api.cast.play('local:tv1', 'film', 0, A);
    await lock(); await unlock();
    await settle(attempt, 5);
    expect((await cast.status()).playerState).toBe('BUFFERING');
    await wait(40);
    expect([(await cast.status()).playerState, tv.count('LOAD')]).toEqual(['PLAYING', 1]);
  });

  it('sends the film when only the receiver had opened', async () => {
    tv.options.launchSec = 20;
    const attempt = api.cast.play('local:tv1', 'film', 0, A);
    await lock(); await wait(20);
    expect([tv.app?.appId, tv.count('LOAD')]).toEqual(['CC1AD845', 0]);
    await unlock();
    expect(await settle(attempt, 10)).toMatchObject({ ok: true });
    expect([(await cast.status()).playerState, tv.count('LAUNCH'), tv.count('LOAD'), server.asked.length, server.ended]).toEqual(['PLAYING', 1, 1, 1, []]);
  });

  it('does not start a film long after it was asked for, and closes the empty receiver', async () => {
    tv.options.launchSec = 20;
    const attempt = api.cast.play('local:tv1', 'film', 0, A).then(() => null, error => error as Error);
    await lock(); await wait(1200); await unlock();
    expect((await settle(attempt))?.message).toBe('tv_not_responding');
    await wait(5);
    expect([tv.count('LOAD'), tv.app, server.ended]).toEqual([0, null, ['token1']]);
  });

  it('leaves what somebody else started meanwhile', async () => {
    tv.options.loadSec = 10;
    const attempt = failure(api.cast.play('local:tv1', 'film', 0, A));
    await lock(); tv.openApp('233637DE', 'YouTube'); tv.otherSenderPlays(); await unlock();
    expect((await attempt)?.message).toBe('tv_not_responding');
    await wait(90);
    expect([tv.app.displayName, tv.count('STOP'), tv.count('LAUNCH'), server.ended]).toEqual(['YouTube', 0, 1, ['token1']]);
  });

  it('a short loss of the connection with the screen on is no failure either', async () => {
    tv.options.loadSec = 5;
    const attempt = api.cast.play('local:tv1', 'film', 0, A);
    await wait(3); app.network = false; tv.dropConnections(); await wait(4); app.network = true;
    expect(await settle(attempt, 5)).toMatchObject({ ok: true });
    expect([(await cast.status()).playerState, tv.count('LOAD'), server.ended]).toEqual(['PLAYING', 1, []]);
  });

  it('a stop asked for just before the phone slept still happens after it', async () => {
    await cast.play('film');
    app.network = false; tv.dropConnections();
    expect(await failure(api.cast.control('local:tv1', 'quit', undefined, A))).toBeTruthy();
    screen('hidden'); await wait(1800);
    expect(tv.playing?.state).toBe('PLAYING');
    await unlock(); await wait(20);
    expect(tv.app).toBeNull();
  });
});

describe('a phone that sleeps', () => {
  beforeEach(async () => { await find(TV); });

  it('finds its film again after waking up, and the player hears of no error', async () => {
    await cast.play('film');
    screen('hidden'); app.network = false; tv.dropConnections();
    const asked = api.cast.status('local:tv1', A);
    let heard = false; void asked.then(() => { heard = true; }, () => { heard = true; });
    await wait(1800);
    expect(heard).toBe(false);
    screen('visible');
    await wait(4); app.network = true; // Wi-Fi needs a moment
    const now = await settle(asked, 5);
    expect([now.active, now.playerState, now.controllerGeneration, tv.count('LOAD')]).toEqual([true, 'PLAYING', A, 1]);
    near(now.currentTime, 1804, 8);
  });

  it('drops a dead connection at once when the screen goes on', async () => {
    await cast.play('film');
    tv.goSilent(); await wait(14);
    const connections = tv.connected;
    screen('visible'); await wait(0.1);
    expect(tv.connected).toBe(connections + 1);
    const began = Date.now();
    expect((await cast.status()).playerState).toBe('PLAYING');
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it('throws when the phone is awake and the TV does not answer, never "inactive"', async () => {
    await cast.play('film');
    tv.reachable = false; tv.dropConnections(); await wait(1);
    expect((await failure(api.cast.status('local:tv1', A)))?.message).toBe('tv_not_responding');
    tv.reachable = true;
    expect((await cast.status()).playerState).toBe('PLAYING');
  });

  it('a film that ended while nobody listened has finished; one that was stopped early has not', async () => {
    for (const [at, reason] of [[5000, 'FINISHED'], [600, 'CANCELLED']] as const) {
      await cast.play('film', at); await cast.status();
      screen('hidden'); app.network = false; tv.dropConnections();
      await wait(1200); tv.playing = null;
      app.network = true; screen('visible');
      const end = await cast.status();
      expect(end.idleReason).toBe(reason);
      near(end.currentTime, reason === 'FINISHED' ? 6000 : 600);
    }
  });

  it('hours later nobody knows whether it ended or was stopped, so the place is kept', async () => {
    await cast.play('film', 600); await cast.status();
    screen('hidden'); app.network = false; tv.dropConnections();
    await wait(600); tv.home(); await wait(3 * 3600);
    app.network = true; screen('visible');
    const end = await cast.status();
    expect(end.idleReason).toBe('CANCELLED'); near(end.currentTime, 600);
  });
});

describe('a long pause of a live conversion', () => {
  beforeEach(async () => { await find(TV); server.canSeek = false; tv.options.length = null; });

  it('goes on with a new stream at the same place, and the player notices nothing', async () => {
    expect(await cast.play('film', 1200)).toMatchObject({ canSeek: false, offset: 1200 });
    await wait(300);
    await cast.control('pause');
    const before = await cast.status();
    await wait(50);
    expect(await cast.control('play')).toEqual({ ok: true });
    expect(server.asked[1]).toMatchObject({ kind: 'video', itemId: 'film' }); near(server.asked[1].positionSec, 1500);
    expect([tv.count('LOAD'), tv.last('LOAD').currentTime, server.ended]).toEqual([2, 0, ['token1']]);
    const after = await cast.status();
    expect([after.playerState, after.controllerGeneration]).toEqual(['PLAYING', A]);
    near(after.currentTime, before.currentTime!); near(before.currentTime, 300);
    expect(after.duration).toBeCloseTo(before.duration!);
    // And a second time, now counted from the second stream.
    await wait(100); await cast.control('pause'); await cast.status(); await wait(60); await cast.control('play');
    near(server.asked[2].positionSec, 1600, 5);
    near((await cast.status()).currentTime, 400, 5);
    tv.playing!.at = 4400; await cast.status(); tv.end('FINISHED'); await wait(1);
    const end = await cast.status();
    expect(end.idleReason).toBe('FINISHED'); near(end.currentTime, 4800);
  });

  it('a short pause, and a file the TV can jump in, just play on', async () => {
    await cast.play('film'); await cast.control('pause'); await cast.status(); await wait(40); await cast.control('play');
    server.canSeek = true;
    await cast.play('file', 0, B); await cast.control('pause', B); await cast.status(B); await wait(600); await cast.control('play', B);
    expect([tv.count('LOAD'), tv.count('PLAY')]).toEqual([2, 2]);
  });

  it('a stream that breaks during the pause is still a paused film', async () => {
    await cast.play('film', 1200); await wait(100);
    await cast.control('pause'); await cast.status();
    await wait(60); tv.end('ERROR'); await wait(20);
    const now = await cast.status();
    expect([now.active, now.playerState, now.idleReason]).toEqual([true, 'PAUSED', undefined]); near(now.currentTime, 100);
    expect(tv.count('LOAD'), 'nothing starts by itself').toBe(1);
    await cast.control('play');
    near(server.asked[1].positionSec, 1300);
    expect((await cast.status()).playerState).toBe('PLAYING');
  });

  it('also when the phone slept while it broke', async () => {
    await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status();
    screen('hidden'); app.network = false; tv.dropConnections(); await wait(120); tv.playing = null;
    app.network = true; screen('visible');
    expect((await cast.status()).playerState).toBe('PAUSED');
    await cast.control('play');
    near(server.asked[1].positionSec, 1300);
  });

  const asleep = async (what: () => Promise<unknown>) => {
    screen('hidden'); app.network = false; tv.dropConnections();
    await what();
    app.network = true; screen('visible');
  };

  it('a pause that began while the phone slept is long too', async () => {
    await cast.play('film', 1200); await wait(100); await cast.status();
    await asleep(async () => { await wait(60); tv.set('PAUSED'); await wait(300); });
    expect((await cast.status()).playerState).toBe('PAUSED');
    await wait(10); tv.end('ERROR'); await wait(1);
    expect((await cast.status()).playerState, 'a broken stream is still a paused film').toBe('PAUSED');
    expect(await cast.control('play')).toEqual({ ok: true });
    expect([tv.count('LOAD'), tv.count('PLAY')]).toEqual([2, 0]);
    near(server.asked[1].positionSec, 1360, 5);
  });

  it('a pause seen at the moment itself is short, however long nobody asked before', async () => {
    await cast.play('film', 1200); await wait(100); tv.set('PAUSED'); await wait(5);
    await cast.control('play');
    expect([tv.count('LOAD'), tv.count('PLAY')]).toEqual([1, 1]);
  });

  it('also plays on when the remote paused and resumed it while the phone slept', async () => {
    await cast.play('film', 1200); await wait(100); await cast.status();
    await asleep(async () => { await wait(60); tv.set('PAUSED'); await wait(300); tv.set('PLAYING'); await wait(10); });
    expect((await cast.status()).playerState).toBe('PLAYING');
    await wait(5); tv.end('ERROR'); await wait(1);
    expect([(await cast.status()).playerState, tv.count('LOAD')]).toEqual(['PLAYING', 2]);
    near(server.asked[1].positionSec, 1370, 8);
  });

  it('the connection drops while the new stream loads: the TV plays it, and it is not ended', async () => {
    await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status(); await wait(60);
    tv.options.loadSec = 5;
    const again = api.cast.control('local:tv1', 'play', undefined, A);
    await wait(2); tv.dropConnections();
    expect(await settle(again)).toEqual({ ok: true });
    await wait(10);
    expect([(await cast.status()).playerState, tv.count('LOAD'), server.ended]).toEqual(['PLAYING', 2, ['token1']]);
  });

  it('a new stream that never arrived is sent again, or leaves the film paused', async () => {
    await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status(); await wait(60);
    const connect = app.bridge.castOpen;
    // The TV cannot be reached for a while: afterwards it still shows the paused film.
    tv.breakOn = 'LOAD'; app.bridge.castOpen = () => -1;
    expect((await failure(api.cast.control('local:tv1', 'play', undefined, A)))?.message).toBe('tv_not_responding');
    expect(server.ended, 'nobody knows yet which one it plays').toEqual([]);
    app.bridge.castOpen = connect;
    const now = await cast.status();
    expect([now.active, now.playerState, now.idleReason]).toEqual([true, 'PAUSED', undefined]); near(now.currentTime, 100);
    tv.breakOn = 'LOAD';
    expect(await cast.control('play')).toEqual({ ok: true });
    expect([(await cast.status()).playerState, server.ended.sort()]).toEqual(['PLAYING', ['token1', 'token2']]);
    near(server.asked.at(-1).positionSec, 1300);
    expect(await cast.control('quit')).toEqual({ ok: true });
    expect([tv.app, server.ended.length]).toEqual([null, 3]);
  });

  it('stopping works when nobody knows which stream the TV has', async () => {
    await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status(); await wait(60);
    const connect = app.bridge.castOpen;
    tv.breakOn = 'LOAD'; app.bridge.castOpen = () => -1;
    await failure(api.cast.control('local:tv1', 'play', undefined, A));
    app.bridge.castOpen = connect;
    expect(await cast.control('quit')).toEqual({ ok: true });
    expect([tv.app, server.ended.sort()]).toEqual([null, ['token1', 'token2']]);
  });

  it('plays on by itself when somebody resumed with the remote and the stream was gone', async () => {
    for (const reason of ['ERROR', 'FINISHED'] as const) {
      const loads = tv.count('LOAD');
      await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status();
      await wait(120); tv.set('PLAYING'); await wait(20); await cast.status(); tv.end(reason); await wait(2);
      const now = await cast.status();
      expect([now.active, now.playerState, tv.count('LOAD') - loads]).toEqual([true, 'PLAYING', 2]);
      near(now.currentTime, 121, 5);
    }
  });

  it('an error without a pause before it is just an error', async () => {
    await cast.play('film', 1200); await wait(100); await cast.status(); tv.end('ERROR'); await wait(1);
    expect((await cast.status()).idleReason).toBe('ERROR');
    expect([tv.count('LOAD'), server.ended]).toEqual([1, ['token1']]);
  });

  it('keeps the paused film when no new stream can be had now', async () => {
    await cast.play('film', 1200); await wait(100); await cast.control('pause'); await cast.status(); await wait(60);
    server.fails = 'server_error';
    expect(await failure(api.cast.control('local:tv1', 'play', undefined, A))).toBeTruthy();
    expect((await cast.status()).playerState).toBe('PAUSED');
    server.fails = '';
    expect(await cast.control('play')).toEqual({ ok: true });
    expect((await cast.status()).playerState).toBe('PLAYING');
  });
});
