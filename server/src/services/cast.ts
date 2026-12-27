// Google Cast (Chromecast / TVs with Chromecast built-in) — server-side casting.
// The browser Remote Playback API only works in Chrome over HTTPS, and never in
// the Android app's WebView, so Aerie speaks the Cast v2 protocol itself:
// TLS to the device on :8009 carrying protobuf-framed CastMessages. Discovery is
// a TCP sweep of the LAN (SSDP/mDNS multicast can't cross the docker bridge;
// unicast mDNS to :5353 is used for friendly names only).
import { describe as describeDlna, DlnaClient, DLNA_PORT, type DlnaDevice, type TvStatus } from './dlna.js';
import tls from 'node:tls';
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import path from 'node:path';
import { config, cfgVal } from '../config.js';

const RECEIVER_NS = 'urn:x-cast:com.google.cast.receiver';
const CONNECTION_NS = 'urn:x-cast:com.google.cast.tp.connection';
const HEARTBEAT_NS = 'urn:x-cast:com.google.cast.tp.heartbeat';
const MEDIA_NS = 'urn:x-cast:com.google.cast.media';
const DEFAULT_RECEIVER = 'CC1AD845'; // Google's Default Media Receiver

export function mediaControllerGeneration(mediaStatus: any): string | null {
  const generation = mediaStatus?.media?.customData?.aerieControllerGeneration;
  return typeof generation === 'string' ? generation : null;
}

// ---- CastMessage protobuf (the only message shape the protocol uses) ----
// 1 protocol_version(enum)=0, 2 source_id, 3 destination_id, 4 namespace,
// 5 payload_type(enum)=0(string), 6 payload_utf8
function encodeFrame(src: string, dst: string, ns: string, payload: string): Buffer {
  const varint = (x: number) => {
    const out: number[] = [];
    do { let b = x & 0x7f; x >>>= 7; if (x) b |= 0x80; out.push(b); } while (x);
    return Buffer.from(out);
  };
  const field = (tag: number, val: string) => {
    const buf = Buffer.from(val);
    return Buffer.concat([Buffer.from([tag]), varint(buf.length), buf]);
  };
  const msg = Buffer.concat([
    Buffer.from([0x08, 0x00]), field(0x12, src), field(0x1a, dst),
    field(0x22, ns), Buffer.from([0x28, 0x00]), field(0x32, payload),
  ]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(msg.length);
  return Buffer.concat([len, msg]);
}

function decodeMessage(buf: Buffer): { src: string; ns: string; payload: string } {
  let i = 0; let src = ''; let ns = ''; let payload = '';
  const varint = () => { let v = 0, sh = 0; for (;;) { const b = buf[i++]; v |= (b & 0x7f) << sh; if (!(b & 0x80)) break; sh += 7; } return v; };
  while (i < buf.length) {
    const tag = buf[i++];
    if (tag === 0x08 || tag === 0x28) { varint(); continue; } // varint fields
    const len = varint(); const val = buf.subarray(i, i + len); i += len;
    if (tag === 0x12) src = val.toString();
    if (tag === 0x22) ns = val.toString();
    if (tag === 0x32) payload = val.toString();
  }
  return { src, ns, payload };
}

type LoadMedia = CastMedia & { controllerGeneration: string };
/** What Aerie started on a device. The device reports the end only once, in a message
 * nobody asked for, and says nothing about it afterwards. So it is kept here. */
interface CastSession extends LoadMedia {
  /** Tells a second try from the first: both carry the same generation. */
  load: number;
  transportId: string; receiverSessionId: string; mediaSessionId: number | null;
  /** This attempt opened the receiver app, so it may also close it again. */
  opened: boolean;
  lastPosition: number; lastDuration: number; lastSeen: number;
  ended?: TvStatus;
}
/** White letters with a dark edge: readable on every picture, without a box over it. */
const CAPTION_STYLE = { foregroundColor: '#FFFFFFFF', backgroundColor: '#00000000', edgeType: 'OUTLINE', edgeColor: '#000000FF', fontScale: 1 };
/** From the choice of a device until it plays. A proxy in front of Aerie gives up after a minute. */
const CAST_START_LIMIT_MS = 52_000;
let loads = 0;
/** The device answers every heartbeat. Silence means the connection is dead, although TCP does not know yet. */
const CAST_SILENCE_MS = 16_000;
const CAST_GONE_MS = 10 * 60_000;
const castError = (message: string, reason?: unknown) => Object.assign(new Error(message), { status: 502, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) });

// ---- Persistent per-device connection ----
export class CastClient {
  private sock: tls.TLSSocket | null = null;
  private acc = Buffer.alloc(0);
  private reqId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; timer: NodeJS.Timeout }>();
  private heartbeat: NodeJS.Timeout | null = null;
  private connectedTransports = new Set<string>();
  private connecting: Promise<void> | null = null;
  private lastReceived = 0;
  private session: CastSession | null = null;
  /** Still playing while the next one is being loaded; comes back when that fails. */
  private previous: CastSession | null = null;
  lastUsed = Date.now();

  constructor(public ip: string, private readonly port = 8009) {}
  get inUse(): boolean { return !!this.session; }

  private connect(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    // Memoize the in-flight handshake: the 4s status poll + control clicks are
    // concurrent Express requests — parallel sockets would interleave frames in
    // the shared accumulator and leak heartbeat intervals.
    if (this.connecting) return this.connecting;
    this.connecting = new Promise<void>((resolve, reject) => {
      const sock = tls.connect({ host: this.ip, port: this.port, rejectUnauthorized: false, timeout: 8000 }, () => {
        sock.setTimeout(0); // from here on the heartbeat decides
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.sock = sock;
        this.acc = Buffer.alloc(0);
        this.lastReceived = Date.now();
        this.connectedTransports = new Set();
        this.send('receiver-0', CONNECTION_NS, { type: 'CONNECT' });
        this.connectedTransports.add('receiver-0');
        this.heartbeat = setInterval(() => {
          if (Date.now() - this.lastReceived > CAST_SILENCE_MS) { this.teardown(); return; }
          try { this.send('receiver-0', HEARTBEAT_NS, { type: 'PING' }); } catch { this.teardown(); }
        }, 5000);
        this.heartbeat.unref();
        resolve();
      });
      // Scope every handler to its own socket so a stale socket's late close/error
      // can never tear down a newer healthy connection.
      sock.on('data', (d) => { if (this.sock === sock) this.onData(d); });
      sock.on('error', (e) => { if (this.sock === sock) this.teardown(); else sock.destroy(); reject(castError('tv_not_responding', e.message)); });
      sock.on('close', () => { if (this.sock === sock) this.teardown(); reject(castError('tv_not_responding')); });
      sock.on('timeout', () => { sock.destroy(); if (this.sock === sock) this.teardown(); reject(castError('tv_not_responding')); });
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private teardown() {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    const sock = this.sock;
    this.sock = null;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.resolve(null); }
    this.pending.clear();
    try { sock?.destroy(); } catch { /* */ }
  }

  close() { this.teardown(); }

  private onData(d: Buffer) {
    this.lastReceived = Date.now();
    this.acc = Buffer.concat([this.acc, d]);
    while (this.acc.length >= 4) {
      const len = this.acc.readUInt32BE(0);
      if (len > 1 << 20) { this.teardown(); return; } // garbage frame — bail out
      if (this.acc.length < 4 + len) break;
      const { src, ns, payload } = decodeMessage(this.acc.subarray(4, 4 + len));
      this.acc = this.acc.subarray(4 + len);
      let msg: any = {};
      try { msg = JSON.parse(payload); } catch { continue; }
      if (!msg || typeof msg !== 'object') continue;
      if (ns === HEARTBEAT_NS && msg.type === 'PING') { try { this.send(src || 'receiver-0', HEARTBEAT_NS, { type: 'PONG' }); } catch { /* */ } continue; }
      if (ns === CONNECTION_NS && msg.type === 'CLOSE') {
        // The device ended this conversation; the next message has to say CONNECT again.
        if (src === 'receiver-0') { this.teardown(); return; }
        this.connectedTransports.delete(src);
        continue;
      }
      if (ns === MEDIA_NS && msg.type === 'MEDIA_STATUS') this.observe(msg);
      const waiter = msg.requestId ? this.pending.get(msg.requestId) : undefined;
      if (waiter) { clearTimeout(waiter.timer); this.pending.delete(msg.requestId); waiter.resolve(msg); }
    }
  }

  private send(dst: string, ns: string, payload: any) {
    if (!this.sock || this.sock.destroyed) throw new Error('cast connection lost');
    this.sock.write(encodeFrame('sender-aerie', dst, ns, JSON.stringify(payload)));
  }

  /** The answer, or null when there is none in time. */
  private request(dst: string, ns: string, payload: any, timeoutMs = 10000): Promise<any> {
    const requestId = ++this.reqId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); resolve(null); }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      try { this.send(dst, ns, { ...payload, requestId }); }
      catch (e) { clearTimeout(timer); this.pending.delete(requestId); resolve(null); }
    });
  }

  private connectTransport(transportId: string) {
    if (this.connectedTransports.has(transportId)) return;
    this.send(transportId, CONNECTION_NS, { type: 'CONNECT' });
    this.connectedTransports.add(transportId);
  }

  /** Our running Default-Media-Receiver session, if any. Only matches OUR app id —
   *  matching any media-capable app would hijack (and let 'quit' kill) whatever
   *  the person in the living room is watching (YouTube, Netflix, ...). */
  private async mediaApp(): Promise<{ transportId: string; sessionId: string } | null> {
    for (let attempt = 0; ; attempt++) {
      await this.connect();
      const st = await this.request('receiver-0', RECEIVER_NS, { type: 'GET_STATUS' }, 6000);
      if (st) return this.appIn(st);
      // A connection from before the device restarted: try once on a new one.
      this.teardown();
      if (attempt >= 1) throw castError('tv_not_responding');
    }
  }
  private appIn(receiverStatus: any): { transportId: string; sessionId: string } | null {
    const app = (receiverStatus?.status?.applications || []).find((a: any) => a.appId === DEFAULT_RECEIVER && a.transportId);
    return app ? { transportId: app.transportId, sessionId: app.sessionId } : null;
  }
  private async mediaStatus(transportId: string): Promise<any[]> {
    this.connectTransport(transportId);
    const st = await this.request(transportId, MEDIA_NS, { type: 'GET_STATUS' }, 6000);
    if (!st) { this.connectedTransports.delete(transportId); throw castError('tv_not_responding'); }
    return Array.isArray(st.status) ? st.status : [];
  }

  /** The part of a status entry that is about this session. While a new film loads, the
   * device describes the old one and puts the new one in "extendedStatus". */
  private partOf(session: CastSession, entry: any): any | null {
    for (const part of [entry, entry?.extendedStatus]) {
      if (!part) continue;
      const generation = mediaControllerGeneration(part), load = part.media?.customData?.aerieLoad;
      // "media" may be left out; the number of the media session still tells whose it is.
      if (generation ? generation === session.controllerGeneration && (load == null || load === session.load) : session.mediaSessionId != null && part.mediaSessionId === session.mediaSessionId) return part;
    }
    return null;
  }

  /** Every status the device sends, asked for or not. */
  private observe(message: any): void {
    for (const entry of Array.isArray(message.status) ? message.status : []) {
      for (const session of [this.session, this.previous]) {
        const part = session && !session.ended ? this.partOf(session, entry) : null;
        if (!session || !part) continue;
        if (Number.isInteger(part.mediaSessionId)) session.mediaSessionId = part.mediaSessionId;
        session.lastSeen = Date.now();
        if (part.playerState !== 'IDLE' && Number(part.currentTime) > 0) session.lastPosition = Number(part.currentTime);
        const duration = Number(part.media?.duration);
        // The length of a live conversion grows while it is being made: not the length of the film.
        if (session.canSeek !== false && Number.isFinite(duration) && duration > 0) session.lastDuration = duration;
        if (part.playerState === 'IDLE' && part.idleReason) session.ended = this.ending(session, part.idleReason);
      }
    }
  }
  private ending(session: CastSession, reason?: string): TvStatus {
    const atEnd = session.lastDuration > 0 && session.lastPosition >= session.lastDuration - 20;
    const idleReason = reason || (atEnd ? 'FINISHED' : 'CANCELLED');
    return { active: true, playerState: 'IDLE', idleReason, title: session.title, controllerGeneration: session.controllerGeneration,
      currentTime: idleReason === 'FINISHED' && session.lastDuration > 0 ? session.lastDuration : session.lastPosition, duration: session.lastDuration || undefined };
  }

  async play(media: LoadMedia, until = Date.now() + CAST_START_LIMIT_MS): Promise<void> {
    this.lastUsed = Date.now();
    const left = () => Math.max(3000, until - Date.now());
    // Reuse a running media app or launch the Default Media Receiver.
    let app = await this.mediaApp();
    let opened = false;
    const start = (at: { transportId: string; sessionId: string }) => {
      this.previous = this.session?.ended ? null : this.session;
      this.session = { ...media, load: ++loads, transportId: at.transportId, receiverSessionId: at.sessionId, mediaSessionId: null, opened,
        lastPosition: media.startTime || 0, lastDuration: media.durationSec || 0, lastSeen: Date.now() };
      return this.session;
    };
    if (!app) {
      opened = true;
      let launched: any = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        // A TV in standby, or one that asks for permission on its screen, needs a while.
        launched = await this.request('receiver-0', RECEIVER_NS, { type: 'LAUNCH', appId: DEFAULT_RECEIVER }, Math.min(35_000, left()));
        app = this.appIn(launched);
        if (app || launched?.reason !== 'CANCELLED') break;
      }
      if (!app && !launched) app = await this.mediaApp(); // the answer was lost, but did it start?
      if (!app) {
        // Without an answer it may still open. Remember the attempt, so 'quit' can close an app that comes too late.
        if (!launched) start({ transportId: '', sessionId: '' });
        throw castError('tv_did_not_start', launched?.reason || launched?.type || 'no answer');
      }
    }
    const session = start(app);
    this.connectTransport(app.transportId);
    const load = await this.request(app.transportId, MEDIA_NS, {
      type: 'LOAD',
      autoplay: true,
      ...(media.captions ? { activeTrackIds: [1] } : {}),
      currentTime: media.startTime || 0,
      media: {
        contentId: media.url,
        contentType: media.contentType,
        streamType: 'BUFFERED',
        ...(media.durationSec ? { duration: media.durationSec } : {}),
        ...(media.captions ? { tracks: [{ trackId: 1, type: 'TEXT', subtype: 'SUBTITLES', trackContentId: media.captions.url, trackContentType: 'text/vtt',
          name: media.captions.name, ...(media.captions.lang ? { language: media.captions.lang } : {}) }], textTrackStyle: CAPTION_STYLE } : {}),
        customData: { aerieControllerGeneration: media.controllerGeneration, aerieLoad: session.load },
        metadata: {
          metadataType: 0,
          title: media.title,
          subtitle: media.subtitle || '',
          images: media.imageUrl ? [{ url: media.imageUrl }] : [],
        },
      },
    }, left());
    // Whitelist: anything but MEDIA_STATUS (LOAD_FAILED, LOAD_CANCELLED,
    // INVALID_REQUEST, silence) is a failure.
    if (load?.type !== 'MEDIA_STATUS') {
      // Better the film without subtitles than no film.
      if (['LOAD_FAILED', 'INVALID_REQUEST'].includes(load?.type) && media.captions) return this.play({ ...media, captions: undefined }, until);
      throw castError(load ? 'tv_cannot_play_this' : 'tv_not_responding', [load?.type, load?.reason, load?.detailedErrorCode].filter(Boolean).join(' '));
    }
    if (session.ended && session.ended.idleReason !== 'FINISHED') throw castError('tv_cannot_play_this', session.ended.idleReason);
    // Some receivers leave our own data out of the answer; it still names the media session.
    if (session.mediaSessionId == null && Number.isInteger(load.status?.[0]?.mediaSessionId)) session.mediaSessionId = load.status[0].mediaSessionId;
    this.previous = null;
  }

  private forget(session: CastSession): void {
    if (this.session === session) { this.session = this.previous; this.previous = null; }
    else if (this.previous === session) this.previous = null;
  }

  async control(action: 'play' | 'pause' | 'stop' | 'seek' | 'quit', value?: number,
    expectedGeneration?: string): Promise<boolean> {
    this.lastUsed = Date.now();
    // Rolling-upgrade compatibility: sessions created by an older Aerie client
    // do not know their receiver generation. Its explicit Quit still owns the
    // registered Default Media Receiver app and must work while it is idle.
    if (action === 'quit' && !expectedGeneration) {
      const app = await this.mediaApp();
      if (app) await this.stopApp(app.sessionId);
      this.session = this.previous = null;
      return !!app;
    }
    const session = [this.session, this.previous].find(s => s && (!expectedGeneration || s.controllerGeneration === expectedGeneration));
    if (!session) return false;
    if (action === 'quit' || action === 'stop') return this.quit(session);
    const current = await this.look(session);
    if (!current.active) return false;
    if (session.ended) return true; // it just ended: the next status says how
    const type = action === 'play' ? 'PLAY' : action === 'pause' ? 'PAUSE' : 'SEEK';
    const payload: any = { type, mediaSessionId: session.mediaSessionId };
    if (action === 'seek' && value != null) payload.currentTime = value;
    const answer = await this.request(session.transportId, MEDIA_NS, payload);
    if (!answer) throw castError('tv_not_responding');
    if (answer.type !== 'MEDIA_STATUS') throw castError(`tv_refused_${type}`, answer.reason || answer.type);
    if (action === 'seek' && value != null) session.lastPosition = value;
    return true;
  }

  private async stopApp(sessionId: string): Promise<void> {
    const stopped = await this.request('receiver-0', RECEIVER_NS, { type: 'STOP', sessionId });
    if (!stopped) throw castError('tv_not_responding');
    if (stopped.type !== 'RECEIVER_STATUS' || this.appIn(stopped)?.sessionId === sessionId) throw castError('tv_refused_STOP', stopped.reason || stopped.type);
  }

  private async quit(session: CastSession): Promise<boolean> {
    const app = await this.mediaApp();
    // It never opened in time, but may still do so: the caller tries this again later.
    if (!app && !session.receiverSessionId) throw castError('tv_did_not_start');
    // Closed, or closed and opened again by somebody else.
    if (!app || (session.receiverSessionId ? app.sessionId !== session.receiverSessionId : !session.opened)) { this.forget(session); return false; }
    const entries = await this.mediaStatus(app.transportId);
    const live = entries.filter(entry => entry.playerState !== 'IDLE' || entry.extendedStatus);
    // Somebody else's film, or our own earlier one that never stopped: leave it.
    if (live.length && !live.some(entry => this.partOf(session, entry))) { this.forget(session); return false; }
    // An empty receiver after the end is closed too, instead of leaving its logo on the TV.
    await this.stopApp(app.sessionId);
    this.session = this.previous = null;
    return true;
  }

  async status(): Promise<TvStatus> {
    this.lastUsed = Date.now();
    const session = this.session;
    if (!session) return { active: false };
    const current = await this.look(session);
    if (!current.active) this.forget(session);
    // How it ended is reported once.
    else if (session.ended && this.session === session) this.session = this.previous = null;
    return current;
  }

  /** Keeps the last position fresh while the phone that started it sleeps. */
  async watch(): Promise<void> {
    const session = this.session;
    if (session?.ended && Date.now() - this.lastUsed > CAST_GONE_MS) this.teardown(); // nobody asked yet, but the line can be closed
    if (!session || session.ended || Date.now() - session.lastSeen < 25_000) return;
    try { await this.look(session); }
    catch { if (Date.now() - session.lastSeen > CAST_GONE_MS) session.ended = this.ending(session); }
  }

  private async look(session: CastSession): Promise<TvStatus> {
    if (session.ended) return session.ended;
    const app = await this.mediaApp();
    if (session.ended) return session.ended;
    // The app was closed: with the remote, by voice, or because another one was opened.
    if (!app || app.sessionId !== session.receiverSessionId) return session.ended = this.ending(session);
    session.transportId = app.transportId;
    const entries = await this.mediaStatus(app.transportId);
    if (session.ended) return session.ended;
    const entry = entries.map(candidate => this.partOf(session, candidate)).find(Boolean);
    // After the end the list is empty. The message that said why may have been missed.
    if (!entry) return session.ended = this.ending(session);
    session.lastSeen = Date.now();
    return {
      active: true,
      playerState: ['PLAYING', 'PAUSED'].includes(entry.playerState) ? entry.playerState : 'BUFFERING',
      currentTime: Number(entry.currentTime) > 0 ? Number(entry.currentTime) : session.lastPosition,
      duration: session.lastDuration || undefined,
      title: entry.media?.metadata?.title || session.title,
      controllerGeneration: session.controllerGeneration,
    };
  }
}

type Renderer = Pick<CastClient, 'ip' | 'lastUsed' | 'inUse' | 'close' | 'play' | 'control' | 'status' | 'watch'>;
const clients = new Map<string, Renderer>();
/** Samsung TVs found by the last sweeps: where their playback controls live. */
const dlnaControls = new Map<string, string>();
function client(ip: string): Renderer {
  let c = clients.get(ip);
  if (!c) { const control = dlnaControls.get(ip); c = control ? new DlnaClient(ip, control) : new CastClient(ip); clients.set(ip, c); }
  return c;
}
// Drop idle connections so we don't hold sockets to sleeping TVs forever.
setInterval(() => {
  for (const [ip, c] of clients) {
    if (!c.inUse && Date.now() - c.lastUsed > 10 * 60_000) { c.close(); clients.delete(ip); }
  }
}, 60_000).unref();
// Follow what plays from here too, so a film that ends while the phone sleeps still
// counts as watched and the place is right when somebody switched the TV off.
let watching = false;
setInterval(() => {
  const tvs = [...clients.values()].filter(c => c.inUse);
  if (watching || !tvs.length) return;
  watching = true;
  void Promise.all(tvs.map(tv => withCastDevice(tv.ip, () => tv.watch()).catch(() => {}))).finally(() => { watching = false; });
}, 8_000).unref();

/** Account ownership for active receiver sessions. The Cast protocol itself has
 * no Aerie account concept, so without this registry any signed-in member can
 * inspect or control another member's TV session by IP address. */
export class CastSessionRegistry {
  private owners = new Map<string, { userId: number; generation: string; requiresGeneration: boolean }>();
  private attempts = new Map<string, Map<string, {
    userId: number;
    generation: string;
    requiresGeneration: boolean;
    createdAt: number;
  }>>();

  private pruneAttempts(ip: string) {
    const attempts = this.attempts.get(ip);
    if (!attempts) return;
    const cutoff = Date.now() - 12 * 60 * 60_000;
    for (const [generation, attempt] of attempts) {
      if (attempt.createdAt < cutoff) attempts.delete(generation);
    }
    while (attempts.size > 8) attempts.delete(attempts.keys().next().value!);
    if (!attempts.size) this.attempts.delete(ip);
  }

  private pendingOwner(ip: string): number | null {
    this.pruneAttempts(ip);
    const attempts = this.attempts.get(ip);
    if (!attempts?.size) return null;
    return Array.from(attempts.values()).at(-1)?.userId ?? null;
  }

  owner(ip: string): number | null { return this.owners.get(ip)?.userId ?? this.pendingOwner(ip); }

  claim(ip: string, userId: number, generation = crypto.randomBytes(16).toString('hex'), requiresGeneration = true): string {
    this.releaseAttempt(ip, generation);
    this.owners.set(ip, { userId, generation, requiresGeneration });
    return generation;
  }

  beginAttempt(ip: string, userId: number, generation: string, requiresGeneration = true): void {
    this.pruneAttempts(ip);
    let attempts = this.attempts.get(ip);
    if (!attempts) { attempts = new Map(); this.attempts.set(ip, attempts); }
    attempts.set(generation, { userId, generation, requiresGeneration, createdAt: Date.now() });
    this.pruneAttempts(ip);
  }

  hasAttempt(ip: string, generation: string): boolean {
    this.pruneAttempts(ip);
    return this.attempts.get(ip)?.has(generation) === true;
  }

  releaseAttempt(ip: string, generation: string): boolean {
    const attempts = this.attempts.get(ip);
    const released = attempts?.delete(generation) === true;
    if (attempts && !attempts.size) this.attempts.delete(ip);
    return released;
  }

  generation(ip: string): string | null { return this.owners.get(ip)?.generation ?? null; }

  authorize(ip: string, userId: number, administrator = false): boolean {
    if (administrator) return true;
    const owner = this.owners.get(ip)?.userId;
    const pendingOwner = owner == null ? this.pendingOwner(ip) : null;
    if (owner == null && pendingOwner != null && pendingOwner !== userId) {
      throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
    }
    if (owner == null) return false;
    if (owner !== userId) throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
    return true;
  }

  matches(ip: string, userId: number, generation: string, administrator = false): boolean {
    if (!this.authorize(ip, userId, administrator)) return false;
    return this.owners.get(ip)?.generation === generation;
  }

  generationAccess(ip: string, userId: number, generation: string, administrator = false): 'active' | 'attempt' | null {
    const owner = this.owners.get(ip);
    if (owner?.generation === generation) {
      if (!administrator && owner.userId !== userId) throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
      return 'active';
    }
    this.pruneAttempts(ip);
    const attempt = this.attempts.get(ip)?.get(generation);
    if (attempt) {
      if (!administrator && attempt.userId !== userId) throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
      return 'attempt';
    }
    const claimedOwner = owner?.userId ?? this.pendingOwner(ip);
    if (!administrator && claimedOwner != null && claimedOwner !== userId) {
      throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
    }
    return null;
  }

  promoteAttempt(ip: string, userId: number, generation: string): boolean {
    const attempt = this.attempts.get(ip)?.get(generation);
    if (!attempt || attempt.userId !== userId) return false;
    this.claim(ip, userId, generation, attempt.requiresGeneration);
    return true;
  }

  allowsUnscoped(ip: string): boolean {
    return this.owners.get(ip)?.requiresGeneration === false;
  }

  release(ip: string, expectedGeneration?: string): boolean {
    if (expectedGeneration && this.owners.get(ip)?.generation !== expectedGeneration) return false;
    return this.owners.delete(ip);
  }

  revokeUser(userId: number): number {
    const revokedIps = new Set<string>();
    for (const [ip, owner] of this.owners) if (owner.userId === userId) {
      this.owners.delete(ip);
      revokedIps.add(ip);
    }
    for (const [ip, attempts] of this.attempts) {
      for (const [generation, attempt] of attempts) if (attempt.userId === userId) {
        attempts.delete(generation);
        revokedIps.add(ip);
      }
      if (!attempts.size) this.attempts.delete(ip);
    }
    return revokedIps.size;
  }
}

const castSessions = new CastSessionRegistry();
const castDeviceOperations = new Map<string, Promise<void>>();

async function withCastDevice<T>(ip: string, operation: () => Promise<T>): Promise<T> {
  const previous = castDeviceOperations.get(ip) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  const chain = previous.then(() => current);
  castDeviceOperations.set(ip, chain);
  await previous;
  try { return await operation(); }
  finally {
    release();
    if (castDeviceOperations.get(ip) === chain) castDeviceOperations.delete(ip);
  }
}

// ---- Discovery ----
export interface CastMedia {
  url: string; contentType: string; title: string; subtitle?: string; imageUrl?: string; startTime?: number;
  /** Known length and whether the TV may jump by itself (not in a live conversion). */
  durationSec?: number; canSeek?: boolean;
  /** Subtitles the device shows over the picture (WebVTT, on the clock of the device). */
  captions?: { url: string; name: string; lang?: string };
  /** The token in `url`: it stops working when this playback ends. */
  streamToken?: string;
}
export interface CastDevice {
  ip: string; name: string;
  /** A speaker (Google Home, Nest Audio) takes music and books but has no screen. */
  kind: 'tv' | 'speaker';
  via: 'cast' | 'dlna';
}
let deviceCache: { at: number; devices: CastDevice[] } | null = null;

function subnetIps(): string[] {
  // Derive the /24 to scan from configured host addresses (Cast devices live
  // on the same LAN as the media services). Nothing configured → no scan.
  const candidates = [cfgVal('CAST_SUBNET'), config.jellyfin.url, config.server.host];
  for (const c of candidates) {
    if (!c) continue;
    let host = c;
    try { if (c.includes('://')) host = new URL(c).hostname; } catch { continue; }
    const m = /^(\d+\.\d+\.\d+)(\.\d+)?$/.exec(host);
    if (m) return Array.from({ length: 254 }, (_, i) => `${m[1]}.${i + 1}`);
  }
  return [];
}

/** At home is the network that is searched for devices. Everybody else is outside. */
export function isHomeAddress(address: string | undefined): boolean {
  const ip = String(address || '').replace(/^::ffff:/i, '');
  return ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.')) || subnetIps().includes(ip);
}

function probePort(ip: string, port: number, timeoutMs = 700): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port, timeout: timeoutMs });
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('timeout', () => { s.destroy(); resolve(false); });
    s.on('error', () => resolve(false));
  });
}

type CastTxt = { name: string | null; screen: boolean | null };
const CAPABILITY_SCREEN = 1, CAPABILITY_GROUP = 32;
/** The TXT records in a DNS answer, each as its key=value pairs. */
function txtRecords(message: Buffer): Map<string, string>[] {
  const found: Map<string, string>[] = [];
  const skipName = (at: number) => { while (message[at]) { if ((message[at] & 0xc0) === 0xc0) return at + 2; at += message[at] + 1; } return at + 1; };
  try {
    let at = 12;
    for (let i = message.readUInt16BE(4); i > 0; i--) at = skipName(at) + 4;
    for (let i = message.readUInt16BE(6) + message.readUInt16BE(8) + message.readUInt16BE(10); i > 0; i--) {
      at = skipName(at);
      const type = message.readUInt16BE(at), end = at + 10 + message.readUInt16BE(at + 8);
      if (type === 16 && end <= message.length) {
        const pairs = new Map<string, string>();
        for (let p = at + 10; p < end; p += message[p] + 1) {
          const [key, ...value] = message.subarray(p + 1, Math.min(end, p + 1 + message[p])).toString('utf8').split('=');
          if (value.length) pairs.set(key.toLowerCase(), value.join('=').trim());
        }
        found.push(pairs);
      }
      at = end;
    }
  } catch { /* cut off or not DNS: use what was readable */ }
  return found;
}
/** What a Cast device says about itself. "ca" is a bit field; bit 0 means it has a screen.
 * A device that leads a group of speakers also announces that group; that is not itself. */
export function parseCastTxt(message: Buffer): CastTxt {
  for (const pairs of txtRecords(message)) {
    const capabilities = pairs.has('ca') ? Number(pairs.get('ca')) : NaN;
    const known = Number.isInteger(capabilities);
    if (pairs.get('md') === 'Google Cast Group' || (known && capabilities & CAPABILITY_GROUP)) continue;
    if (pairs.has('fn') || known) return { name: pairs.get('fn') || null, screen: known ? (capabilities & CAPABILITY_SCREEN) !== 0 : null };
  }
  return { name: null, screen: null };
}

// Friendly name via unicast mDNS (multicast can't cross the docker bridge; cast
// devices answer direct queries). Wi-Fi loses such packets now and then, so ask
// more than once: a speaker without an answer would be offered as a TV.
function mdnsInfo(ip: string): Promise<CastTxt> {
  return new Promise((resolve) => {
    const q = Buffer.concat([
      Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
      Buffer.from('\x0b_googlecast\x04_tcp\x05local\x00', 'latin1'),
      Buffer.from([0, 12, 0x80, 1]), // PTR, unicast-response + IN
    ]);
    const sock = dgram.createSocket('udp4');
    let best: CastTxt = { name: null, screen: null };
    const timers: NodeJS.Timeout[] = [];
    const done = () => { timers.forEach(clearTimeout); try { sock.close(); } catch { /* */ } resolve(best); };
    timers.push(setTimeout(done, 1800));
    sock.on('message', (msg) => {
      const info = parseCastTxt(msg);
      best = { name: info.name || best.name, screen: info.screen ?? best.screen };
      if (best.name && best.screen != null) done();
    });
    sock.on('error', done);
    for (const delay of [0, 400, 900]) timers.push(setTimeout(() => sock.send(q, 5353, ip, () => { /* the timeout decides */ }), delay));
  });
}

/** The same facts over HTTP, for a device that does not answer the question above. */
async function castSetupInfo(ip: string): Promise<CastTxt> {
  try {
    const response = await fetch(`http://${ip}:8008/setup/eureka_info?params=name,device_info`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    const info: any = response.ok ? await response.json() : null;
    const screen = info?.device_info?.capabilities?.display_supported;
    return { name: typeof info?.name === 'string' && info.name ? info.name.slice(0, 80) : null, screen: typeof screen === 'boolean' ? screen : null };
  } catch { return { name: null, screen: null }; }
}

let discovering: Promise<CastDevice[]> | null = null;

export async function discover(refresh = false): Promise<CastDevice[]> {
  // Without a TV the result gets a short TTL, so one switched on a moment later shows up
  // on the next player mount instead of hiding behind the 5-minute cache.
  const ttl = deviceCache?.devices.some(device => device.kind === 'tv') ? 5 * 60_000 : 15_000;
  if (!refresh && deviceCache && Date.now() - deviceCache.at < ttl) return deviceCache.devices;
  if (discovering) return discovering; // one sweep at a time — players mount often
  discovering = doDiscover().finally(() => { discovering = null; });
  return discovering;
}

/** True only for devices the last sweep actually found — /play may not aim the
 *  server's cast machinery (and stream tokens) at arbitrary caller-named hosts. */
export async function knownDevice(ip: string): Promise<CastDevice | null> {
  const find = (devices: CastDevice[]) => devices.find(d => d.ip === ip) || null;
  // Every song asks this. The short cache life is for the menu; searching the network
  // again here would put seconds of silence between songs. An album takes longer than the
  // cache lives, but a device that just played for us needs no search.
  const used = clients.get(ip);
  const playing = used && (used.inUse || Date.now() - used.lastUsed < 5 * 60_000);
  const recent = deviceCache && (playing || Date.now() - deviceCache.at < 5 * 60_000) ? find(deviceCache.devices) : null;
  return recent || find(await discover(false)) || find(await discover(true));
}

async function openOn(ips: string[], port: number): Promise<string[]> {
  const open: string[] = [];
  // Sweep in chunks so we don't open 254 sockets at once.
  for (let i = 0; i < ips.length; i += 64) {
    const hits = await Promise.all(ips.slice(i, i + 64).map(async ip => (await probePort(ip, port)) ? ip : null));
    open.push(...hits.filter((x): x is string => !!x));
  }
  return open;
}

const castIdentity = new Map<string, CastTxt>();
async function doDiscover(): Promise<CastDevice[]> {
  const ips = subnetIps();
  const [castIps, dlnaIps] = await Promise.all([openOn(ips, 8009), openOn(ips, DLNA_PORT)]);
  const [castDevices, dlnaDevices] = await Promise.all([
    Promise.all(castIps.map(async (ip): Promise<CastDevice> => {
      let { name, screen } = await mdnsInfo(ip);
      if (!name || screen == null) { const more = await castSetupInfo(ip); name ||= more.name; screen ??= more.screen; }
      // No answer at all this time: it is still the device it was a moment ago.
      const before = castIdentity.get(ip);
      name ||= before?.name || null; screen ??= before?.screen ?? null;
      castIdentity.set(ip, { name, screen });
      return { ip, name: name || `Cast device (${ip})`, kind: screen === false ? 'speaker' : 'tv', via: 'cast' };
    })),
    Promise.all(dlnaIps.filter(ip => !castIps.includes(ip)).map(ip => describeDlna(ip))),
  ]);
  const tvs = dlnaDevices.filter((device): device is DlnaDevice => !!device);
  for (const tv of tvs) {
    if (dlnaControls.get(tv.ip) !== tv.controlPath) { clients.get(tv.ip)?.close(); clients.delete(tv.ip); }
    dlnaControls.set(tv.ip, tv.controlPath);
  }
  // An address can be handed to another device (DHCP): do not talk DLNA to a Chromecast.
  for (const ip of castIps) if (dlnaControls.delete(ip)) { clients.get(ip)?.close(); clients.delete(ip); }
  const devices: CastDevice[] = [...tvs.map(tv => ({ ip: tv.ip, name: tv.name, kind: 'tv' as const, via: 'dlna' as const })), ...castDevices]
    .sort((a, b) => Number(a.kind === 'speaker') - Number(b.kind === 'speaker') || a.name.localeCompare(b.name));
  deviceCache = { at: Date.now(), devices };
  return devices;
}

// ---- Short-lived stream tokens ----
// The TV must never see the Jellyfin api_key (Cast broadcasts contentId to every
// paired sender), so casts go through /api/cast-stream/<random token> on Aerie,
// which proxies the real Jellyfin URL server-side.
export type CastStreamToken = {
  url: string;
  localPath?: string;
  contentType: string;
  userId: number;
  feature: 'videos' | 'movies' | 'tv' | 'music' | 'audiobooks';
  expires: number;
  /** For a DLNA TV: the answers must carry its extra headers. */
  dlna?: { canSeek: boolean };
  /** Given to a phone that casts by itself: the token of the picture that goes with it. */
  phonePicture?: string;
  /** And of its subtitles. */
  phoneCaptions?: string;
};
const streamTokens = new Map<string, CastStreamToken>();

export function mintStreamToken(url: string, contentType: string, userId: number, feature: CastStreamToken['feature'], dlna?: { canSeek: boolean }): string {
  for (const [t, v] of streamTokens) if (v.expires < Date.now()) streamTokens.delete(t);
  while (streamTokens.size >= 10_000) streamTokens.delete(streamTokens.keys().next().value!);
  const token = crypto.randomBytes(16).toString('hex');
  streamTokens.set(token, { url, contentType, userId, feature, ...(dlna ? { dlna } : {}), expires: Date.now() + 12 * 3600_000 });
  return token;
}

export function mintLocalStreamToken(file: string, contentType: string, userId: number, feature: CastStreamToken['feature'], dlna?: { canSeek: boolean }): string {
  const root = path.resolve(config.stereoDir);
  const target = path.resolve(file);
  const relative = path.relative(root, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('invalid_local_cast_path');
  }
  for (const [token, value] of streamTokens) if (value.expires < Date.now()) streamTokens.delete(token);
  while (streamTokens.size >= 10_000) streamTokens.delete(streamTokens.keys().next().value!);
  const token = crypto.randomBytes(16).toString('hex');
  streamTokens.set(token, { url: '', localPath: target, contentType, userId, feature, ...(dlna ? { dlna } : {}), expires: Date.now() + 12 * 3600_000 });
  return token;
}

export function resolveStreamToken(token: string): CastStreamToken | null {
  const v = streamTokens.get(token);
  if (!v || v.expires <= Date.now()) {
    if (v) streamTokens.delete(token);
    return null;
  }
  return v;
}

/** Which stream each device plays now, and how to cut a stream that is still open. */
const deviceStreams = new Map<string, string>();
const openStreams = new Map<string, Set<() => void>>();
export function trackOpenStream(token: string, cut: () => void): () => void {
  const cuts = openStreams.get(token) || new Set();
  cuts.add(cut); openStreams.set(token, cuts);
  return () => { cuts.delete(cut); if (!cuts.size && openStreams.get(token) === cuts) openStreams.delete(token); };
}
/** Without this a device that keeps its connection open would keep a converter running. */
function endStream(token: string | undefined): void {
  if (!token) return;
  streamTokens.delete(token);
  for (const cut of [...openStreams.get(token) || []]) cut();
}
const MAX_PHONE_STREAMS = 20;
/** A phone that casts by itself may disappear without a word, so these are counted. */
export function keepPhoneStream(token: string, picture: string, captions?: string): void {
  const stream = resolveStreamToken(token);
  if (!stream) return;
  stream.phonePicture = picture;
  stream.phoneCaptions = captions;
  const mine = [...streamTokens].filter(([, value]) => value.phonePicture && value.userId === stream.userId);
  for (const [oldest] of mine.slice(0, -MAX_PHONE_STREAMS)) endPhoneStream(oldest, stream.userId);
}
export function endPhoneStream(token: string, userId: number): void {
  const stream = resolveStreamToken(token);
  if (!stream?.phonePicture || stream.userId !== userId) return;
  streamTokens.delete(stream.phonePicture);
  if (stream.phoneCaptions) streamTokens.delete(stream.phoneCaptions);
  endStream(token);
}
function endDeviceStream(ip: string): void { endStream(deviceStreams.get(ip)); deviceStreams.delete(ip); }

export function revokeStreamTokensForUser(userId: number): number {
  let revoked = 0;
  for (const [token, value] of streamTokens) {
    if (value.userId !== userId) continue;
    streamTokens.delete(token);
    revoked++;
  }
  return revoked;
}

export function revokeCastSessionsForUser(userId: number): number {
  return castSessions.revokeUser(userId);
}

function castSessionEnded(current: TvStatus): boolean {
  return !current.active || (current.playerState === 'IDLE'
    && ['FINISHED', 'CANCELLED', 'ERROR', 'INTERRUPTED'].includes(String(current.idleReason || '')));
}

export function receiverGenerationMatches(
  current: TvStatus,
  expectedGeneration: string,
): boolean {
  if (current.controllerGeneration === expectedGeneration) return true;
  // Google Cast permits MediaStatus.media to be omitted. Terminal IDLE status
  // can therefore lose the customData that carried our generation even though
  // it is the final status of the owner-bound session we confirmed at LOAD.
  // A present-but-different generation is never accepted.
  return current.controllerGeneration == null && current.playerState === 'IDLE'
    && ['FINISHED', 'CANCELLED', 'ERROR', 'INTERRUPTED'].includes(String(current.idleReason || ''));
}

export async function play(ip: string, media: CastMedia,
  userId: number, administrator = false, requestedGeneration?: string): Promise<string> {
  return withCastDevice(ip, async () => {
    const owner = castSessions.owner(ip);
    if (!administrator && owner != null && owner !== userId) {
      // Clear stale ownership only after the receiver confirms that no media
      // session remains. Network failures fail closed and preserve the owner.
      const current = await client(ip).status().catch(() => null);
      if (!current || !castSessionEnded(current)) throw Object.assign(new Error('cast_session_forbidden'), { status: 403 });
      castSessions.release(ip);
    }
    const generation = requestedGeneration || crypto.randomBytes(16).toString('hex');
    castSessions.beginAttempt(ip, userId, generation, requestedGeneration != null);
    try {
      await client(ip).play({ ...media, controllerGeneration: generation });
      endDeviceStream(ip);
      if (media.streamToken) deviceStreams.set(ip, media.streamToken);
      return castSessions.claim(ip, userId, generation, requestedGeneration != null);
    } catch (error) {
      endStream(media.streamToken);
      // A receiver may accept LOAD while its MEDIA_STATUS reply is lost. Probe
      // the receiver generation directly while this device lock is held; never
      // rely on an active-session claim that confirmation never reached.
      try {
        const stopped = await client(ip).control('quit', undefined, generation);
        if (stopped) { castSessions.release(ip); endDeviceStream(ip); }
        castSessions.releaseAttempt(ip, generation);
      } catch {
        scheduleFailedLoadCleanup(ip, generation);
      }
      if (!(Number((error as any)?.status) >= 400)) throw Object.assign(new Error('tv_not_responding'), { status: 502, cause: error });
      throw error;
    }
  });
}
/** Whether this account started what plays there (or is starting it). */
export function ownsSession(ip: string, userId: number, generation?: string): boolean {
  if (castSessions.owner(ip) === userId) return true;
  try { return !!generation && castSessions.generationAccess(ip, userId, generation) != null; }
  catch { return false; }
}
export async function control(ip: string, action: 'play' | 'pause' | 'stop' | 'seek' | 'quit', value: number | undefined,
  userId: number, administrator = false, expectedGeneration?: string) {
  return withCastDevice(ip, async () => {
    const access = expectedGeneration
      ? castSessions.generationAccess(ip, userId, expectedGeneration, administrator)
      : null;
    if (expectedGeneration) {
      if (!access || (access === 'attempt' && action !== 'quit')) return false;
    } else {
      if (!castSessions.authorize(ip, userId, administrator) || !castSessions.allowsUnscoped(ip)) return false;
    }
    const controlled = await client(ip).control(action, value, expectedGeneration);
    if (!controlled) {
      if (access === 'attempt') castSessions.releaseAttempt(ip, expectedGeneration!);
      else castSessions.release(ip, expectedGeneration);
    } else if (action === 'quit') {
      endDeviceStream(ip);
      castSessions.release(ip);
      if (expectedGeneration) castSessions.releaseAttempt(ip, expectedGeneration);
    }
    return controlled;
  });
}
export async function status(ip: string, userId: number, administrator = false, expectedGeneration?: string) {
  return withCastDevice(ip, async () => {
    const access = expectedGeneration
      ? castSessions.generationAccess(ip, userId, expectedGeneration, administrator)
      : null;
    if (expectedGeneration) {
      if (!access) return { active: false };
    } else if (!castSessions.authorize(ip, userId, administrator) || !castSessions.allowsUnscoped(ip)) {
      return { active: false };
    }
    const current = await client(ip).status();
    if (expectedGeneration && current.active && !receiverGenerationMatches(current, expectedGeneration)) {
      if (access === 'attempt') castSessions.releaseAttempt(ip, expectedGeneration);
      else castSessions.release(ip, expectedGeneration);
      return { active: false };
    }
    if (access === 'attempt' && expectedGeneration && current.active) {
      castSessions.promoteAttempt(ip, userId, expectedGeneration);
    }
    if (castSessionEnded(current)) {
      // Only when the device says it about this playback, not about the one before it.
      if (current.active && current.controllerGeneration && current.controllerGeneration === castSessions.generation(ip)) endDeviceStream(ip);
      castSessions.release(ip, expectedGeneration);
      if (expectedGeneration) castSessions.releaseAttempt(ip, expectedGeneration);
    }
    return current;
  });
}

function scheduleFailedLoadCleanup(ip: string, generation: string, retry = 0): void {
  const delays = [1_500, 5_000, 15_000, 60_000];
  if (!castSessions.hasAttempt(ip, generation)) return;
  // Switched off, most likely. Do not keep it "in use" for everybody else.
  if (retry >= delays.length) { castSessions.releaseAttempt(ip, generation); return; }
  const timer = setTimeout(() => {
    void withCastDevice(ip, async () => {
      if (!castSessions.hasAttempt(ip, generation)) return true;
      try {
        const stopped = await client(ip).control('quit', undefined, generation);
        if (stopped) castSessions.release(ip);
        castSessions.releaseAttempt(ip, generation);
        return true;
      } catch {
        return false;
      }
    }).then(done => { if (!done) scheduleFailedLoadCleanup(ip, generation, retry + 1); });
  }, delays[retry]);
  timer.unref();
}
