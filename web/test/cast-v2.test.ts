// The protocol itself, straight on a pretend device. Same cases as server/test/cast-protocol.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CastClient, decodeMessage, encodeFrame, type CastTransport, type LoadMedia } from '../src/lib/cast-v2';
import { failure, near, OUR_APP, pretendDevice, settle, wait, type PretendDevice } from './pretend-chromecast';

const [A, B] = ['a'.repeat(32), 'b'.repeat(32)];
const film = (generation: string, extra: Partial<LoadMedia> = {}): LoadMedia =>
  ({ url: 'https://aerie.test/api/cast-stream/x.mp4', contentType: 'video/mp4', title: 'Film', canSeek: true, durationSec: 6000, controllerGeneration: generation, ...extra });

function clientOf(tv: PretendDevice) {
  return new CastClient(() => {
    let line: ReturnType<PretendDevice['connect']> | null = null;
    const transport: CastTransport = {
      onData: () => {}, onClose: () => {},
      open: () => new Promise((resolve, reject) => setTimeout(() => {
        if (!tv.reachable) return reject(new Error('timeout'));
        line = tv.connect({ data: bytes => transport.onData(bytes), closed: () => { line = null; transport.onClose(); } });
        resolve();
      }, 20)),
      send: bytes => { if (!line) throw new Error('gone'); const to = line; setTimeout(() => to.write(bytes), 1); },
      close: () => { line?.end(); line = null; },
    };
    return transport;
  });
}
const setup = (options: Parameters<typeof pretendDevice>[0] = {}) => { const tv = pretendDevice(options); return { tv, cast: clientOf(tv) }; };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('frames', () => {
  it('writes the bytes of the protocol and reads them back', () => {
    expect([...encodeFrame('s', 'd', 'n', '{}')]).toEqual([0, 0, 0, 17, 8, 0, 0x12, 1, 115, 0x1a, 1, 100, 0x22, 1, 110, 0x28, 0, 0x32, 2, 123, 125]);
    const payload = JSON.stringify({ title: '千と千尋 🎬', long: 'é'.repeat(40_000) });
    const frame = encodeFrame('sender-aerie', 'receiver-0', 'ns', payload);
    expect(new DataView(frame.buffer).getUint32(0)).toBe(frame.length - 4);
    expect(decodeMessage(frame.subarray(4))).toEqual({ src: 'sender-aerie', dst: 'receiver-0', ns: 'ns', payload });
  });
  it('survives a message that is cut off', () => {
    const frame = encodeFrame('a', 'b', 'c', 'payload').subarray(4);
    for (let size = 0; size < frame.length; size++) expect(() => decodeMessage(frame.subarray(0, size))).not.toThrow();
    expect(() => decodeMessage(Uint8Array.of(0x32, 0xff, 0xff, 0xff))).not.toThrow();
  });
});

describe('starting', () => {
  it.each([false, true])('sends the subtitles along, and plays without them when the TV refuses (%s)', async captionsFail => {
    const { tv, cast } = setup({ captionsFail });
    await settle(cast.play(film(A, { captions: { url: 'https://aerie.test/vtt', name: 'Dutch', lang: 'dut' } })));
    const first = tv.received.find(message => message.type === 'LOAD');
    expect([first.activeTrackIds, first.media.tracks[0].trackContentId, first.media.tracks[0].language]).toEqual([[1], 'https://aerie.test/vtt', 'dut']);
    expect(tv.count('LOAD')).toBe(captionsFail ? 2 : 1);
    if (captionsFail) expect(tv.last('LOAD').media.tracks).toBeUndefined();
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
  });

  it('does not get a second full waiting time for the try without subtitles', async () => {
    const { tv, cast } = setup({ captionsFail: true, loadSec: 30 });
    const began = Date.now();
    expect((await failure(cast.play(film(A, { captions: { url: 'https://aerie.test/vtt', name: 'Dutch' } }))))?.message).toBe('tv_not_responding');
    expect(tv.count('LOAD')).toBe(2);
    expect(Date.now() - began).toBeLessThan(55_000);
  });

  it('starts the receiver, plays from the wanted place and controls it', async () => {
    const { tv, cast } = setup();
    const title = 'Amélie – 千と千尋の神隠し 🎬 ' + 'é'.repeat(80);
    await settle(cast.play(film(A, { title, subtitle: '2001', imageUrl: 'https://aerie.test/art', startTime: 1800 })));
    expect(tv.received.map(message => message.type)).toEqual(['GET_STATUS', 'LAUNCH', 'LOAD']);
    expect(tv.last('LAUNCH').appId).toBe(OUR_APP);
    const load = tv.last('LOAD');
    expect([load.currentTime, load.autoplay, load.media.contentType, load.media.streamType]).toEqual([1800, true, 'video/mp4', 'BUFFERED']);
    expect(load.media.metadata).toEqual({ metadataType: 0, title, subtitle: '2001', images: [{ url: 'https://aerie.test/art' }] });
    const now = await settle(cast.status(A));
    expect(now).toMatchObject({ active: true, playerState: 'PLAYING', title, duration: 6000, controllerGeneration: A });
    near(now.currentTime, 1800);

    expect(await settle(cast.control('pause', undefined, A))).toBe(true);
    await wait(30);
    expect((await settle(cast.status(A))).playerState).toBe('PAUSED');
    expect(await settle(cast.control('play', undefined, A))).toBe(true);
    expect(await settle(cast.control('seek', 60, A))).toBe(true);
    const later = await settle(cast.status(A));
    expect(later.playerState).toBe('PLAYING'); near(later.currentTime, 60);
    expect(await settle(cast.control('pause', undefined, B)), 'an old player cannot control a newer one').toBe(false);
    expect(await settle(cast.control('quit', undefined, A))).toBe(true);
    expect(tv.app).toBeNull();
    expect((await settle(cast.status(A))).active).toBe(false);
  });

  for (const framing of ['pieces', 'joined'] as const) it(`reads messages that arrive ${framing}`, async () => {
    const { cast } = setup({ framing });
    await settle(cast.play(film(A, { title: 'Ōkami 狼 🐺' })));
    expect((await settle(cast.status(A))).title).toBe('Ōkami 狼 🐺');
    expect(await settle(cast.control('pause', undefined, A))).toBe(true);
    expect((await settle(cast.status(A))).playerState).toBe('PAUSED');
  });

  it('waits for a TV that needs 20 seconds to wake up', async () => {
    const { cast } = setup({ launchSec: 20 });
    await settle(cast.play(film(A)));
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
  });

  it('reports a refused start quickly, with the reason', async () => {
    const started = Date.now();
    expect((await failure(setup({ launchError: 'NOT_FOUND' }).cast.play(film(A))))?.message).toBe('tv_did_not_start');
    expect((await failure(setup({ loadFails: true }).cast.play(film(A))))?.message).toBe('tv_cannot_play_this');
    const off = setup(); off.tv.reachable = false;
    expect((await failure(off.cast.play(film(A))))?.message).toBe('tv_not_responding');
    expect(Date.now() - started).toBeLessThan(8000);
  });
});

describe('ending', () => {
  it('tells once how it ended', async () => {
    for (const reason of ['FINISHED', 'ERROR', 'CANCELLED'] as const) {
      const { tv, cast } = setup();
      await settle(cast.play(film(A, { startTime: 5000 })));
      await settle(cast.status(A));
      tv.end(reason);
      await wait(4);
      expect(await settle(cast.status(A))).toMatchObject({ active: true, playerState: 'IDLE', idleReason: reason });
      expect(await settle(cast.status(A))).toEqual({ active: false });
    }
  });

  it('a stop with the remote is not the end of the film', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A, { startTime: 900 })));
    tv.home();
    await wait(4);
    const end = await settle(cast.status(A));
    expect(end.idleReason).toBe('CANCELLED'); near(end.currentTime, 900, 6);
  });

  it('the next episode uses the open receiver, during and after the previous one', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    await settle(cast.play(film(B)));
    expect(tv.count('LAUNCH')).toBe(1);
    expect((await settle(cast.status(A))).active).toBe(false);
    expect(await settle(cast.control('quit', undefined, A)), 'the previous player cannot stop the new episode').toBe(false);
    expect((await settle(cast.status(B))).playerState).toBe('PLAYING');
    tv.end('FINISHED');
    await settle(cast.play(film(A)));
    expect(tv.count('LAUNCH')).toBe(1);
  });
});

describe('other people', () => {
  it('leaves YouTube and films from another app alone', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.otherSenderPlays();
    expect(await settle(cast.status(A))).toMatchObject({ playerState: 'IDLE', idleReason: 'CANCELLED' });
    expect(await settle(cast.control('quit', undefined, A))).toBe(false);
    await settle(cast.play(film(B)));
    tv.otherSenderPlays();
    expect(await settle(cast.control('quit', undefined, B)), 'in the same receiver').toBe(false);
    expect(tv.playing?.media.contentId).toContain('holiday');
    await settle(cast.play(film(B)));
    tv.openApp('233637DE', 'YouTube'); tv.otherSenderPlays();
    expect(await settle(cast.control('quit', undefined, B))).toBe(false);
    expect([tv.app.displayName, tv.count('STOP')]).toEqual(['YouTube', 0]);
  });
});

describe('trouble', () => {
  it('one connection stays alive for a minute without anybody asking', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    await wait(60);
    expect(tv.connected).toBe(1);
    expect(tv.pings).toBeGreaterThanOrEqual(11);
    expect(tv.longestSilence).toBeLessThanOrEqual(10_000);
    expect(tv.asked).toBeGreaterThanOrEqual(11);
    expect(tv.pongs).toBe(tv.asked);
    near((await settle(cast.status(A))).currentTime, 60);
  });

  it('a lost answer or a broken connection costs one call, not the film', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.lose = 'PAUSE';
    expect((await failure(cast.control('pause', undefined, A)))?.message).toBe('tv_not_responding');
    expect((await settle(cast.status(A))).playerState).toBe('PAUSED');
    tv.dropConnections(); await wait(1);
    expect((await settle(cast.status(A))).playerState).toBe('PAUSED');
    tv.breakOn = 'PLAY';
    const began = Date.now();
    expect(await failure(cast.control('play', undefined, A))).toBeTruthy();
    expect(Date.now() - began, 'a broken connection is noticed at once').toBeLessThan(2000);
    expect(await settle(cast.control('play', undefined, A))).toBe(true);
    expect([tv.connected, tv.count('LOAD')]).toEqual([3, 1]);
  });

  it('notices that a connection is dead and makes a new one', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.goSilent();
    await wait(30);
    const began = Date.now();
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
    expect(Date.now() - began, 'the dead one was already gone').toBeLessThan(1000);
    tv.goSilent();
    expect((await settle(cast.status(A))).playerState, 'one question survives a dead connection').toBe('PLAYING');
    expect(tv.connected).toBe(3);
  });

  it('a TV that was restarted plays again with its new address inside', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    const before = tv.last('LOAD').dst;
    tv.reboot(); await wait(1);
    expect((await settle(cast.status(A))).idleReason).toBe('CANCELLED');
    await settle(cast.play(film(B)));
    expect(tv.last('LOAD').dst).not.toBe(before);
    expect((await settle(cast.status(B))).playerState).toBe('PLAYING');
  });

  it('connects again after the receiver dropped its senders', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.dropSenders(); await wait(1);
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
  });

  it('a refused command is not reported as done, and the film stays ours', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.refuse = 'INVALID_PLAYER_STATE';
    expect((await failure(cast.control('pause', undefined, A)))?.message).toBe('tv_refused_PAUSE');
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
  });

  it('keeps the film when a status leaves out the media, which Google allows', async () => {
    const { tv, cast } = setup();
    await settle(cast.play(film(A)));
    tv.omitMedia = true;
    expect((await settle(cast.status(A))).playerState).toBe('PLAYING');
    expect(await settle(cast.control('pause', undefined, A))).toBe(true);
  });

  for (const length of [null, 'growing'] as const) it(`a live conversion keeps its real length when the TV says ${length || 'nothing'}`, async () => {
    const { cast } = setup({ length });
    await settle(cast.play(film(A, { canSeek: false, durationSec: 4800 })));
    expect((await settle(cast.status(A))).duration).toBe(4800);
  });
});
