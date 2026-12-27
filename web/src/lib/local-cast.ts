// Casting to a device on the network of this phone. The Android app finds the devices and
// opens the connections (CastBridge.java); the protocol runs here, so a repair of it does not
// need a new app. Has the same answers as the server's side in api.cast, which loads this
// file only inside an app that can do it.
import { api, type CastSource, type CastSourceRequest, type CastSubtitle } from './api';
import { CAST_DEVICES_CHANGED } from './castError';
import { CAST_START_LIMIT_MS, CastClient, castError, type CastStatus, type CastTransport, type LoadMedia } from './cast-v2';

type FoundDevice = { id: string; name?: string; model?: string; screen?: boolean | null };
type CastDevice = { ip: string; name: string; kind: 'tv' | 'speaker' };
type Playback = { ok: boolean; canSeek: boolean; offset: number; controllerGeneration: string };
type Action = 'play' | 'pause' | 'stop' | 'seek' | 'quit';

export const LOCAL_PREFIX = 'local:';
const bridge = () => window.CloudBoxNative;
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

// ---- Connections through the app ----
type Socket = { opened(): void; data(bytes: Uint8Array): void; closed(reason: string): void };
const sockets = new Map<number, Socket>();

window.__aerieCastSocket = (conn, event, detail) => {
  const socket = sockets.get(conn);
  if (!socket) return;
  if (event === 'open') socket.opened();
  else if (event === 'data') socket.data(Uint8Array.from(atob(detail || ''), char => char.charCodeAt(0)));
  else if (event === 'close') socket.closed(detail || '');
};

function nativeTransport(deviceId: string): CastTransport {
  let conn = 0;
  const transport: CastTransport = {
    onData: () => {}, onClose: () => {},
    open: () => new Promise((resolve, reject) => {
      conn = Number(bridge()?.castOpen?.(deviceId)) || 0;
      if (conn <= 0) { reject(new Error('no connection')); return; }
      // The app gives up after 8 seconds; this is for an app that never answers.
      const timer = setTimeout(() => { transport.close(); reject(new Error('no answer')); }, 12_000);
      sockets.set(conn, {
        opened: () => { clearTimeout(timer); resolve(); },
        data: bytes => transport.onData(bytes),
        closed: reason => { clearTimeout(timer); sockets.delete(conn); reject(new Error(reason || 'closed')); transport.onClose(); },
      });
    }),
    send: bytes => {
      let text = '';
      for (const byte of bytes) text += String.fromCharCode(byte);
      if (!sockets.has(conn) || !bridge()?.castSend?.(conn, btoa(text))) throw new Error('cast connection lost');
    },
    close: () => { if (sockets.delete(conn)) bridge()?.castClose?.(conn); },
  };
  return transport;
}

// ---- Devices ----
/** One device and what Aerie plays on it. */
interface Target extends CastDevice {
  client: CastClient;
  /** The stream it plays now; the server ends it when this playback ends. More than one
   * only while it is not known which of them the device has. */
  streams: { token: string; generation: string }[];
  /** What was asked for, and the offset the player was told: a long pause needs a second stream of it. */
  asked?: { generation: string; request: CastSourceRequest; offset: number };
  queue: Promise<unknown>;
  rest?: ReturnType<typeof setTimeout>;
}
const targets = new Map<string, Target>();
let found: { at: number; devices: Target[] } = { at: 0, devices: [] };
type Search = { report(devices: FoundDevice[], done: boolean): void; result: Promise<void> };
let searching: Search | null = null;

window.__aerieCastDevices = report => {
  let message: any = report;
  try { if (typeof report === 'string') message = JSON.parse(report); } catch { return; }
  const devices = Array.isArray(message?.devices) ? message.devices.filter((d: any) => d?.id != null) : [];
  const before = listed();
  found = { at: Date.now(), devices: devices.map(remember).sort((a: Target, b: Target) =>
    Number(a.kind === 'speaker') - Number(b.kind === 'speaker') || a.name.localeCompare(b.name)) };
  if (searching) searching.report(devices, !!message?.done);
  // Whoever asked has an answer already. A Chromecast that is slower than another TV
  // still has to appear in a menu that is open.
  else if (listed() !== before) window.dispatchEvent(new Event(CAST_DEVICES_CHANGED));
};
const listed = () => found.devices.map(device => `${device.ip} ${device.kind} ${device.name}`).join('\n');

function remember(device: FoundDevice): Target {
  const ip = LOCAL_PREFIX + device.id;
  let target = targets.get(ip);
  if (!target) {
    const created: Target = { ip, name: '', kind: 'tv', streams: [], queue: Promise.resolve(),
      client: new CastClient(() => nativeTransport(String(device.id)), (generation, position) => renew(created, generation, position)) };
    targets.set(ip, target = created);
  }
  target.name = String(device.name || target.name || 'Cast device').slice(0, 80);
  // No answer about the screen this time: it is still the device it was a moment ago.
  if (device.screen != null) target.kind = device.screen ? 'tv' : 'speaker';
  return target;
}

/** Resolves when a TV is found and nothing new came for a second, else when the search is over.
 * A speaker often answers first, and the film player would then say that there is no TV. */
function search(): Promise<void> {
  if (searching) return searching.result;
  let finish!: () => void;
  let known = '';
  let settled: ReturnType<typeof setTimeout> | undefined;
  const result = new Promise<void>(resolve => { finish = resolve; });
  const current: Search = {
    result,
    report(devices, done) {
      const now = JSON.stringify(devices);
      if (done) finish();
      else if (now !== known && found.devices.some(device => device.kind === 'tv')) { clearTimeout(settled); settled = setTimeout(finish, 1000); }
      known = now;
    },
  };
  searching = current;
  const limit = setTimeout(finish, 12_000);
  void result.then(() => { clearTimeout(limit); clearTimeout(settled); if (searching === current) searching = null; });
  try { bridge()!.castDiscover!(); } catch { finish(); }
  return result;
}

async function devices(refresh = false): Promise<CastDevice[]> {
  // As on the server: a found TV is remembered for a while, "nothing" only shortly.
  const fresh = found.devices.some(device => device.kind === 'tv') ? 5 * 60_000 : 15_000;
  // While a search runs, the list is not complete yet.
  if (refresh || searching || Date.now() - found.at > fresh) await search();
  return found.devices.map(({ ip, name, kind }) => ({ ip, name, kind }));
}

// ---- Playing ----
/** One operation at a time per device. */
function exclusive<T>(target: Target, operation: () => Promise<T>): Promise<T> {
  const result = target.queue.then(operation);
  target.queue = result.catch(() => {}).then(() => {
    // The app keeps only a few connections. Closing one does not stop the film.
    clearTimeout(target.rest);
    target.rest = setTimeout(() => target.client.close(), target.client.inUse ? 10 * 60_000 : 30_000);
  });
  return result;
}

function endStreams(target: Target, which: (stream: Target['streams'][number]) => boolean = () => true): void {
  const over = target.streams.filter(which);
  target.streams = target.streams.filter(stream => !over.includes(stream));
  for (const { token } of over) api.cast.endSource(token).catch(() => { /* it expires by itself */ });
}

const lost = (error: unknown) => (error as Error | null)?.message === 'tv_not_responding';
/** A receiver that waited longer than this for its film does not suddenly get it when the phone wakes up. */
const LATE_START_MS = 5 * 60_000;

/** A lost connection does not mean a failed start: a locked phone loses it while the TV still
 * opens or loads. So look at the device first, as soon as the phone can. */
async function playSurely(target: Target, media: LoadMedia): Promise<void> {
  const { client } = target;
  const began = Date.now();
  for (let sent = 1; ; sent++) {
    try { return await client.play(media); }
    catch (error) {
      if (!lost(error) || (!client.unsureAbout(media.url) && awake())) throw error;
      const since = client.unsureAbout(media.url) ? Date.now() : -Infinity;
      let there: Awaited<ReturnType<CastClient['arrival']>> | undefined;
      for (let tries = 1; !there; tries++) {
        try { there = await client.arrival(media.url); }
        catch (problem) { if (!lost(problem) || !(await napped(tries, since))) throw error; }
      }
      if (there === 'here') return;
      if (there === 'failed') throw castError('tv_cannot_play_this');
      const slept = hidden() || awakeSince > began;
      if (there === 'gone' || sent >= 3 || Date.now() - began >= (slept ? LATE_START_MS : CAST_START_LIMIT_MS)) throw error;
    }
  }
}

async function load(target: Target, request: CastSourceRequest, generation: string, reportedOffset?: number): Promise<CastSource> {
  const { token, ...media } = await api.cast.source(request);
  const stream = { token, generation };
  target.streams.push(stream);
  try { await playSurely(target, { ...media, controllerGeneration: generation, reportedOffset: reportedOffset ?? media.offset }); }
  catch (error) {
    // Still not known: the TV may play this one, so it has to go on for now.
    if (!target.client.unsureAbout(media.url)) endStreams(target, one => one === stream);
    throw error;
  }
  endStreams(target, one => one !== stream); // the one before it, only now that the new one plays
  return { token, ...media };
}

async function renew(target: Target, generation: string, filmPosition: number): Promise<void> {
  const asked = target.asked;
  if (asked?.generation !== generation) throw castError('tv_not_responding');
  await load(target, { ...asked.request, positionSec: Math.max(0, Math.floor(filmPosition)) }, generation, asked.offset);
}

/** Stops only what this generation started. True when the device is free afterwards. */
async function quit(target: Target, generation: string): Promise<boolean> {
  try {
    const stopped = await target.client.control('quit', undefined, generation);
    if (stopped) endStreams(target); // the receiver is closed, so whatever it played is over
    return stopped;
  } finally { endStreams(target, stream => stream.generation === generation); }
}

const CLEANUP_DELAYS = [1_500, 5_000, 15_000, 60_000];
/** The device may have started although its answer never came. */
async function cleanUpLater(target: Target, generation: string): Promise<void> {
  for (const delay of CLEANUP_DELAYS) {
    await pause(delay);
    for (let tries = 1; ; tries++) {
      const problem = await exclusive(target, () => quit(target, generation)).then(() => null, error => error);
      if (!problem) return;
      // A sleeping phone cannot reach the TV: that is no try.
      if (!lost(problem) || !(await napped(tries))) break;
    }
  }
  target.client.abandon(generation);
}

function newGeneration(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
}

async function start(ip: string, request: CastSourceRequest, requestedGeneration?: string): Promise<Playback> {
  if (!targets.has(ip)) await search();
  const target = targets.get(ip);
  if (!target) throw castError('unknown_device');
  if (request.kind === 'video' && target.kind === 'speaker') throw castError('device_has_no_screen');
  const generation = requestedGeneration || newGeneration();
  return exclusive(target, async () => {
    try {
      const { canSeek, offset } = await load(target, request, generation);
      target.asked = { generation, request, offset };
      return { ok: true, canSeek, offset, controllerGeneration: generation };
    } catch (error) {
      await quit(target, generation).catch(() => { void cleanUpLater(target, generation); });
      throw error;
    }
  });
}

async function control(ip: string, action: Action, value?: number, generation?: string): Promise<{ ok: boolean }> {
  const target = targets.get(ip);
  if (!target || !generation) return { ok: false };
  return exclusive(target, async () => {
    if (action !== 'quit' && action !== 'stop') return { ok: await target.client.control(action, value, generation) };
    try { return { ok: await quit(target, generation) }; }
    // The viewer is done with it and nobody asks again, so keep trying for a moment.
    catch (error) { void cleanUpLater(target, generation); throw error; }
  });
}

// ---- A phone that sleeps ----
/** Its network needs a few seconds after waking up. */
const WAKE_UP_MS = 12_000;
let awakeSince = -Infinity;
let wakeUp: (() => void)[] = [];
const hidden = () => document.visibilityState === 'hidden';
const awake = (since = -Infinity) => !hidden() && Date.now() - Math.max(awakeSince, since) > WAKE_UP_MS;
/** Waits for a better moment to try again. False when there is none: the phone is awake
 * (and the trouble began longer ago than waking up takes), so the device really does not answer. */
async function napped(tries: number, since?: number): Promise<boolean> {
  if (awake(since)) return false;
  const nap = hidden() ? Math.min(60_000, 10_000 * tries) : 1000;
  await Promise.race([pause(nap), new Promise<void>(resolve => { wakeUp.push(resolve); })]);
  return true;
}
document.addEventListener('visibilitychange', () => {
  if (hidden()) return;
  awakeSince = Date.now();
  for (const target of targets.values()) target.client.wake();
  for (const wake of wakeUp.splice(0)) wake();
});

async function status(ip: string, generation?: string): Promise<CastStatus> {
  const target = targets.get(ip);
  for (let tries = 1; ; tries++) {
    if (!target || !generation || !target.client.knows(generation)) return { active: false };
    try {
      const current = await exclusive(target, () => target.client.status(generation));
      if (!current.active || current.idleReason) endStreams(target, stream => stream.generation === generation);
      return current;
    } catch (error) {
      // A phone in a pocket has no network now and then, while the film goes on. The players
      // give up after three errors, so they hear nothing until the phone is really awake.
      if (!(await napped(tries))) throw error;
    }
  }
}

export const localCast = {
  devices,
  play: (ip: string, itemId: string, positionSec = 0, controllerGeneration?: string, stereoId?: string, subtitle?: CastSubtitle) =>
    start(ip, { kind: 'video', itemId, positionSec, ...(stereoId ? { stereoId } : {}), ...(subtitle ? { subtitle } : {}) }, controllerGeneration),
  playAudio: (ip: string, track: { source: 'jellyfin' | 'audiobookshelf'; itemId: string; fileId?: string }, positionSec = 0, controllerGeneration?: string) =>
    start(ip, { kind: 'audio', ...track, positionSec }, controllerGeneration),
  control,
  status,
};
