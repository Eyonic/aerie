// A pretend Chromecast behind the connections of the Android app, modelled on the one in
// server/test/cast-protocol.test.ts. Nothing leaves this process; the clock is simulated.
import { expect, vi } from 'vitest';
import { decodeMessage, encodeFrame } from '../src/lib/cast-v2';

const NS = 'urn:x-cast:com.google.cast.';
export const OUR_APP = 'CC1AD845';

/** Runs the clock until the promise is settled. */
export async function settle<T>(promise: Promise<T>, limitSec = 180): Promise<T> {
  let done = false;
  promise.then(() => { done = true; }, () => { done = true; });
  for (const until = Date.now() + limitSec * 1000; ;) {
    await vi.advanceTimersByTimeAsync(0);
    if (done) return promise;
    if (Date.now() >= until) throw new Error(`no answer within ${limitSec} s`);
    await vi.advanceTimersByTimeAsync(50);
  }
}
export const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
export const failure = (promise: Promise<unknown>) => settle(promise.then(() => null, error => error as Error));

type Options = {
  launchSec?: number; loadSec?: number; launchError?: string; loadFails?: boolean; captionsFail?: boolean;
  /** What the player says about the length: null = nothing, 'growing' = only what it has loaded. */
  length?: number | null | 'growing';
  framing?: 'pieces' | 'joined';
};
type Playing = { id: number; state: string; at: number; since: number; media: any };
type Ends = { data(bytes: Uint8Array): void; closed(): void };
type Connection = Ends & { virtual: Set<string>; heard: number; silent: boolean; bytes: number[]; queue: Uint8Array[]; heartbeat: any };

export function pretendDevice(options: Options = {}) {
  const connections = new Set<Connection>();
  let started = 0;
  const tv = {
    options, app: null as any, playing: null as Playing | null, received: [] as any[],
    connected: 0, pings: 0, pongs: 0, asked: 0, longestSilence: 0, reachable: true,
    /** The next message of this type is carried out, but its answer gets lost or the connection breaks. */
    lose: '', breakOn: '', refuse: '', omitMedia: false,
    get open() { return connections.size; },
    count: (type: string) => tv.received.filter(message => message.type === type).length,
    last: (type: string) => tv.received.filter(message => message.type === type).at(-1),
    position: () => !tv.playing ? 0 : tv.playing.at + (tv.playing.state === 'PLAYING' ? (Date.now() - tv.playing.since) / 1000 : 0),
    set(state: 'PLAYING' | 'PAUSED', at = tv.position()) {
      Object.assign(tv.playing!, { at, since: Date.now(), state });
      broadcast(tv.app.transportId, 'media', { type: 'MEDIA_STATUS', requestId: 0, status: mediaStatus() });
    },
    /** The film ends, breaks off, or is stopped by voice: said once, to everybody. */
    end(idleReason: 'FINISHED' | 'ERROR' | 'CANCELLED') {
      const { media, ...status } = mediaStatus()[0]; tv.playing = null;
      broadcast(tv.app.transportId, 'media', { type: 'MEDIA_STATUS', requestId: 0, status: [{ ...status, playerState: 'IDLE', currentTime: 0, idleReason }] });
    },
    openApp(appId: string, displayName: string) { closeApp(); const id = `${displayName}-${++started}`; tv.app = { appId, displayName, sessionId: id, transportId: id }; },
    /** Home on the remote. */
    home() { closeApp(); broadcast('receiver-0', 'receiver', receiverStatus(0)); },
    otherSenderPlays() { tv.playing = { id: ++started, state: 'PLAYING', at: 0, since: Date.now(), media: { contentId: 'http://phone/holiday.mp4', contentType: 'video/mp4' } }; },
    dropConnections() { for (const connection of [...connections]) hangUp(connection); },
    /** Wi-Fi gone without a goodbye; afterwards only new connections work. */
    goSilent() { for (const connection of connections) connection.silent = true; },
    reboot() { tv.app = null; tv.playing = null; tv.dropConnections(); },
    /** The app drops its senders, for example after a stall, and plays on. */
    dropSenders() { for (const c of connections) if (tv.app && c.virtual.delete(tv.app.transportId)) send(c, tv.app.transportId, 'sender-aerie', 'tp.connection', { type: 'CLOSE' }); },
    /** The other side of one connection. */
    connect(ends: Ends) {
      tv.connected++;
      const connection: Connection = { ...ends, virtual: new Set(), heard: Date.now(), silent: false, bytes: [], queue: [], heartbeat: setInterval(() => {
        if (connection.silent) return;
        if (Date.now() - connection.heard > 10_000) return hangUp(connection); // the documented inactivity limit
        tv.asked++; send(connection, 'receiver-0', 'sender-aerie', 'tp.heartbeat', { type: 'PING' });
      }, 5000) };
      connections.add(connection);
      return {
        write(data: Uint8Array) {
          if (connection.silent) return;
          connection.bytes.push(...data);
          for (;;) {
            const all = Uint8Array.from(connection.bytes);
            const size = all.length < 4 ? Infinity : 4 + new DataView(all.buffer).getUint32(0);
            if (all.length < size) return;
            connection.bytes = connection.bytes.slice(size);
            const { src, dst, ns, payload } = decodeMessage(all.subarray(4, size));
            receive(connection, src, dst, ns, JSON.parse(payload));
          }
        },
        end() { clearInterval(connection.heartbeat); connections.delete(connection); },
      };
    },
  };
  const hangUp = (connection: Connection) => {
    clearInterval(connection.heartbeat);
    if (connections.delete(connection)) setTimeout(() => connection.closed(), 1);
  };
  const flush = (connection: Connection) => {
    const bytes = connection.queue.splice(0).flatMap(part => [...part]);
    if (!connections.has(connection)) return;
    const size = tv.options.framing === 'pieces' ? 5 : bytes.length || 1;
    for (let at = 0; at < bytes.length; at += size) connection.data(Uint8Array.from(bytes.slice(at, at + size)));
  };
  const send = (connection: Connection, src: string, dst: string, ns: string, body: object) => {
    if (connection.silent) return;
    if (!connection.queue.length) setTimeout(() => flush(connection), 1);
    connection.queue.push(encodeFrame(src, dst, NS + ns, JSON.stringify(body)));
  };
  const broadcast = (src: string, ns: string, body: object) => {
    for (const connection of connections) if (connection.virtual.has(src)) send(connection, src, '*', ns, body);
  };
  const closeApp = () => {
    const id = tv.app?.transportId; tv.app = null; tv.playing = null;
    if (id) for (const connection of connections) if (connection.virtual.delete(id)) send(connection, id, 'sender-aerie', 'tp.connection', { type: 'CLOSE' });
  };
  const receiverStatus = (requestId: number) => ({ type: 'RECEIVER_STATUS', requestId, status: { applications: tv.app ? [tv.app] : [], volume: { level: 0.5, muted: false } } });
  let replaced: any = null;
  const mediaStatus = (): any[] => {
    if (!tv.playing) return [];
    const { id, state, media } = tv.playing;
    const length = tv.options.length === 'growing' ? tv.position() + 30 : tv.options.length === undefined ? 6000 : tv.options.length;
    const base = { mediaSessionId: id, playbackRate: 1, currentTime: tv.position(), currentItemId: 1 };
    if (state === 'LOADING') return [{ ...base, playerState: 'IDLE', media, extendedStatus: { playerState: 'LOADING', media, mediaSessionId: id } }];
    // Some devices still describe the old film here.
    if (state === 'REPLACING') return [{ ...base, mediaSessionId: id - 1, playerState: 'IDLE', idleReason: 'INTERRUPTED', media: replaced, extendedStatus: { playerState: 'LOADING', media, mediaSessionId: id } }];
    return [{ ...base, playerState: state, ...(tv.omitMedia ? {} : { media: { ...media, duration: length } }) }];
  };

  function receive(connection: Connection, src: string, dst: string, ns: string, body: any) {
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
    if (tv.breakOn === body.type) { tv.breakOn = ''; hangUp(connection); return; }
    const reply = (kind: string, answer: object) => { if (!lost) send(connection, dst, src, kind, answer); };
    if (dst === 'receiver-0') {
      if (body.type === 'STOP') { if (tv.app?.sessionId !== body.sessionId) return reply('receiver', { type: 'INVALID_REQUEST', requestId: id }); closeApp(); }
      if (body.type !== 'LAUNCH') return reply('receiver', receiverStatus(id));
      if (tv.options.launchError) return reply('receiver', { type: 'LAUNCH_ERROR', reason: tv.options.launchError, requestId: id });
      reply('receiver', { type: 'LAUNCH_STATUS', launchRequestId: id, status: 'USER_ALLOWED' });
      setTimeout(() => { tv.openApp(body.appId, 'Default Media Receiver'); reply('receiver', receiverStatus(id)); }, (tv.options.launchSec ?? 1) * 1000);
      return;
    }
    if (dst !== tv.app?.transportId) return;
    if (body.type === 'LOAD') {
      replaced = tv.playing?.media;
      const mine: Playing = { id: ++started, state: tv.playing ? 'REPLACING' : 'LOADING', at: 0, since: Date.now(), media: body.media };
      tv.playing = mine;
      broadcast(dst, 'media', { type: 'MEDIA_STATUS', requestId: 0, status: mediaStatus() });
      setTimeout(() => {
        if (tv.playing !== mine) return;
        if (tv.options.loadFails || (tv.options.captionsFail && body.media.tracks)) { tv.end('ERROR'); return reply('media', { type: 'LOAD_FAILED', requestId: id }); }
        Object.assign(mine, { state: 'PLAYING', at: body.currentTime || 0, since: Date.now() });
        reply('media', { type: 'MEDIA_STATUS', requestId: id, status: mediaStatus() });
      }, (tv.options.loadSec ?? 1) * 1000);
      return;
    }
    if (body.type !== 'GET_STATUS') {
      if (tv.refuse) return reply('media', { type: tv.refuse, requestId: id });
      if (body.mediaSessionId !== tv.playing?.id) return reply('media', { type: 'INVALID_REQUEST', reason: 'INVALID_MEDIA_SESSION_ID', requestId: id });
      Object.assign(tv.playing!, { at: body.type === 'SEEK' ? body.currentTime : tv.position(), since: Date.now(), state: body.type === 'PAUSE' ? 'PAUSED' : body.type === 'PLAY' ? 'PLAYING' : tv.playing!.state });
    }
    // Joined with an unasked message, as happens when the device has more to say.
    if (tv.options.framing === 'joined') send(connection, 'receiver-0', '*', 'receiver', receiverStatus(0));
    reply('media', { type: 'MEDIA_STATUS', requestId: id, status: mediaStatus() });
  }
  return tv;
}
export type PretendDevice = ReturnType<typeof pretendDevice>;

/** The part of window.CloudBoxNative that casts. `network` false = the phone has no Wi-Fi. */
export function pretendApp(devices: Record<string, PretendDevice>) {
  let last = 0;
  const lines = new Map<number, ReturnType<PretendDevice['connect']>>();
  const tell = (conn: number, event: 'open' | 'data' | 'close', detail?: string) => (window as any).__aerieCastSocket?.(conn, event, detail);
  const app = {
    network: true, searches: 0, opened: [] as string[], closed: 0,
    report(list: object[], done: boolean) { (window as any).__aerieCastDevices?.({ done, devices: list }); },
    bridge: {
      castDiscover: vi.fn(() => { app.searches++; }),
      castOpen(id: string) {
        const tv = devices[id];
        if (!tv || !app.network) return -1;
        const conn = ++last; app.opened.push(id);
        if (!tv.reachable) { setTimeout(() => tell(conn, 'close', 'timeout'), 8000); return conn; }
        setTimeout(() => {
          lines.set(conn, tv.connect({
            data: bytes => tell(conn, 'data', btoa(String.fromCharCode(...bytes))),
            closed: () => { lines.delete(conn); tell(conn, 'close', 'closed'); },
          }));
          tell(conn, 'open');
        }, 20);
        return conn;
      },
      castSend(conn: number, base64: string) {
        const line = lines.get(conn);
        if (!line) return false;
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        setTimeout(() => line.write(bytes), 1);
        return true;
      },
      castClose(conn: number) { app.closed++; lines.get(conn)?.end(); lines.delete(conn); },
    },
  };
  return app;
}
export const near = (actual: number | undefined, wanted: number, margin = 3) => expect(Math.abs(Number(actual) - wanted), `${actual} is not about ${wanted}`).toBeLessThanOrEqual(margin);
