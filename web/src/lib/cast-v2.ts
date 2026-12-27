// The Cast v2 protocol in the browser: a port of CastClient in server/src/services/cast.ts,
// for devices on the network of the phone. The connection itself is made by the Android app
// (local-cast.ts); this file knows nothing about it. Fix a protocol trap here AND on the server.

const RECEIVER_NS = 'urn:x-cast:com.google.cast.receiver';
const CONNECTION_NS = 'urn:x-cast:com.google.cast.tp.connection';
const HEARTBEAT_NS = 'urn:x-cast:com.google.cast.tp.heartbeat';
const MEDIA_NS = 'urn:x-cast:com.google.cast.media';
const DEFAULT_RECEIVER = 'CC1AD845'; // Google's Default Media Receiver

/** One connection. After it closed, a new one is made. */
export interface CastTransport {
  open(): Promise<void>;
  /** Throws when the connection is gone. */
  send(bytes: Uint8Array): void;
  close(): void;
  onData: (bytes: Uint8Array) => void;
  onClose: () => void;
}

export interface CastStatus {
  active: boolean;
  playerState?: string;
  idleReason?: string;
  currentTime?: number;
  duration?: number;
  title?: string;
  controllerGeneration?: string;
}

export interface LoadMedia {
  url: string; contentType: string; title: string; subtitle?: string; imageUrl?: string;
  startTime?: number; durationSec?: number; canSeek?: boolean;
  /** Subtitles the device shows over the picture (WebVTT, on the clock of the device). */
  captions?: { url: string; name: string; lang?: string };
  controllerGeneration: string;
  /** Where in the film the clock of the device starts (not 0 in a live conversion). */
  offset?: number;
  /** The offset the player on the phone was told. A stream that was renewed halfway starts
   * later in the film; reported times stay relative to this one. */
  reportedOffset?: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

// ---- CastMessage protobuf (the only message shape the protocol uses) ----
// 1 protocol_version(enum)=0, 2 source_id, 3 destination_id, 4 namespace,
// 5 payload_type(enum)=0(string), 6 payload_utf8
export function encodeFrame(src: string, dst: string, ns: string, payload: string): Uint8Array {
  const field = (tag: number, text: string) => {
    const value = encoder.encode(text);
    const head = [tag];
    let size = value.length;
    do { let b = size & 0x7f; size >>>= 7; if (size) b |= 0x80; head.push(b); } while (size);
    return joined([Uint8Array.from(head), value]);
  };
  const message = joined([
    Uint8Array.of(0x08, 0x00), field(0x12, src), field(0x1a, dst),
    field(0x22, ns), Uint8Array.of(0x28, 0x00), field(0x32, payload),
  ]);
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, message.length);
  return joined([length, message]);
}

export function decodeMessage(buf: Uint8Array): { src: string; dst: string; ns: string; payload: string } {
  let i = 0; let src = ''; let dst = ''; let ns = ''; let payload = '';
  const varint = () => { let v = 0, sh = 0; while (i < buf.length) { const b = buf[i++]; v |= (b & 0x7f) << sh; if (!(b & 0x80)) break; sh += 7; } return v >>> 0; };
  while (i < buf.length) {
    const tag = buf[i++];
    if (tag === 0x08 || tag === 0x28) { varint(); continue; } // varint fields
    const len = varint(); const val = buf.subarray(i, i + len); i += len;
    if (tag === 0x12) src = decoder.decode(val);
    if (tag === 0x1a) dst = decoder.decode(val);
    if (tag === 0x22) ns = decoder.decode(val);
    if (tag === 0x32) payload = decoder.decode(val);
  }
  return { src, dst, ns, payload };
}

/** What Aerie started on a device. The device reports the end only once, in a message
 * nobody asked for, and says nothing about it afterwards. So it is kept here. */
interface CastSession extends LoadMedia {
  /** Tells a renewed stream from the one before it: both carry the same generation. */
  load: number;
  transportId: string; receiverSessionId: string; mediaSessionId: number | null;
  /** This attempt opened the receiver app, so it may also close it again. */
  opened: boolean;
  lastPosition: number; lastDuration: number; lastSeen: number;
  /** The device was playing when it was last heard. */
  moving: boolean;
  /** Since when it stands still, and when it went on after standing still for long. */
  pausedSince: number; resumedAt: number;
  /** The device has not answered the LOAD (yet), so it may play this or still the one before. */
  unsure: boolean;
  /** The stream broke because of a long pause. "paused": wait for Play; "playing": renew it now. */
  cut?: 'paused' | 'playing';
  ended?: CastStatus;
}

/** White letters with a dark edge: readable on every picture, without a box over it. */
const CAPTION_STYLE = { foregroundColor: '#FFFFFFFF', backgroundColor: '#00000000', edgeType: 'OUTLINE', edgeColor: '#000000FF', fontScale: 1 };
export const CAST_START_LIMIT_MS = 52_000;
/** The device answers every heartbeat. Silence means the connection is dead, although nobody noticed yet. */
const CAST_SILENCE_MS = 16_000;
/** A proxy cuts a stream that stands still for a minute. A live conversion cannot be picked up again. */
const LONG_PAUSE_MS = 45_000;
/** After such a pause the device first plays what it had loaded, and only then notices. */
const CUT_NOTICED_MS = 5 * 60_000;
/** How long after its expected end a film that is gone still counts as finished. */
const MISSED_END_MS = 15 * 60_000;
export const castError = (message: string, reason?: unknown) => Object.assign(new Error(message), { status: 502, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) });

let loads = 0;

// ---- Persistent per-device connection ----
export class CastClient {
  private sock: CastTransport | null = null;
  private acc: Uint8Array = new Uint8Array(0);
  private reqId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; timer: ReturnType<typeof setTimeout> }>();
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private connectedTransports = new Set<string>();
  private connecting: Promise<void> | null = null;
  private lastReceived = 0;
  private session: CastSession | null = null;
  /** Still playing while the next one is being loaded; comes back when that fails. */
  private previous: CastSession | null = null;

  /** `renew` has to play() the same film again, under the same generation, from this place in the film. */
  constructor(private readonly transport: () => CastTransport,
    private readonly renew?: (generation: string, filmPosition: number) => Promise<void>) {}
  get inUse(): boolean { return !!this.session; }
  knows(generation: string): boolean { return !!this.sessionOf(generation); }

  private connect(): Promise<void> {
    if (this.sock) return Promise.resolve();
    // Memoize the attempt: parallel connections would mix their frames.
    if (this.connecting) return this.connecting;
    const sock = this.transport();
    // Every handler belongs to its own connection, so a late close of an old one
    // can never tear down a newer healthy connection.
    sock.onData = bytes => { if (this.sock === sock) this.onData(bytes); };
    sock.onClose = () => { if (this.sock === sock) this.teardown(); };
    this.connecting = sock.open().then(() => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      this.sock = sock;
      this.acc = new Uint8Array(0);
      this.lastReceived = Date.now();
      this.connectedTransports = new Set();
      this.send('receiver-0', CONNECTION_NS, { type: 'CONNECT' });
      this.connectedTransports.add('receiver-0');
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastReceived > CAST_SILENCE_MS) { this.teardown(); return; }
        try { this.send('receiver-0', HEARTBEAT_NS, { type: 'PING' }); } catch { this.teardown(); }
      }, 5000);
    }).catch(error => {
      if (this.sock === sock) this.teardown(); else sock.close();
      throw castError('tv_not_responding', error?.message);
    }).finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private teardown() {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; }
    const sock = this.sock;
    this.sock = null;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.resolve(null); }
    this.pending.clear();
    try { sock?.close(); } catch { /* */ }
  }

  /** Only the connection. What plays goes on, and the next question connects again. */
  close() { this.teardown(); }

  /** The phone was asleep: do not wait for answers on a connection that died meanwhile. */
  wake(): void {
    if (!this.session || this.session.ended || this.connecting) return;
    if (this.sock && Date.now() - this.lastReceived < 8000) return;
    this.teardown();
    this.connect().catch(() => { /* the next question tries again */ });
  }

  private onData(d: Uint8Array) {
    this.lastReceived = Date.now();
    this.acc = joined([this.acc, d]);
    while (this.acc.length >= 4) {
      const len = new DataView(this.acc.buffer, this.acc.byteOffset).getUint32(0);
      if (len > 1 << 20) { this.teardown(); return; } // garbage frame: bail out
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
    if (!this.sock) throw new Error('cast connection lost');
    this.sock.send(encodeFrame('sender-aerie', dst, ns, JSON.stringify(payload)));
  }

  /** The answer, or null when there is none in time. */
  private request(dst: string, ns: string, payload: any, timeoutMs = 10000): Promise<any> {
    const requestId = ++this.reqId;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.pending.delete(requestId); resolve(null); }, timeoutMs);
      this.pending.set(requestId, { resolve, timer });
      try { this.send(dst, ns, { ...payload, requestId }); }
      catch { clearTimeout(timer); this.pending.delete(requestId); resolve(null); }
    });
  }

  private connectTransport(transportId: string) {
    if (this.connectedTransports.has(transportId)) return;
    try { this.send(transportId, CONNECTION_NS, { type: 'CONNECT' }); }
    catch (error: any) { throw castError('tv_not_responding', error?.message); }
    this.connectedTransports.add(transportId);
  }

  /** Our running Default-Media-Receiver session, if any. Only matches OUR app id:
   *  matching any media-capable app would hijack (and let 'quit' kill) whatever
   *  the person in the living room is watching (YouTube, Netflix, ...). */
  private async mediaApp(): Promise<{ transportId: string; sessionId: string } | null> {
    for (let attempt = 0; ; attempt++) {
      await this.connect();
      const st = await this.request('receiver-0', RECEIVER_NS, { type: 'GET_STATUS' }, 6000);
      if (st) return this.appIn(st);
      // A connection from before the device restarted or the phone slept: try once on a new one.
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
      const { aerieControllerGeneration: generation, aerieLoad: load } = part.media?.customData || {};
      // "media" may be left out; the number of the media session still tells whose it is.
      if (typeof generation === 'string'
        ? generation === session.controllerGeneration && (load == null || load === session.load)
        : session.mediaSessionId != null && part.mediaSessionId === session.mediaSessionId) return part;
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
        const before = session.lastSeen;
        session.lastSeen = Date.now();
        if (part.playerState !== 'IDLE') {
          // Far behind after a silence: somebody paused it meanwhile and pressed Play on the remote.
          const behind = session.moving && Number(part.currentTime) > 0 ? session.lastPosition + (Date.now() - before) / 1000 - Number(part.currentTime) : 0;
          if (this.renew && session.canSeek === false && behind * 1000 > LONG_PAUSE_MS) session.resumedAt = Date.now();
          if (Number(part.currentTime) > 0) session.lastPosition = Number(part.currentTime);
          session.cut = undefined;
          session.moving = part.playerState === 'PLAYING';
          // An answer after a silence (the phone slept) does not tell when the pause began, so count
          // from when it last played. A message nobody asked for comes at the moment itself.
          if (part.playerState === 'PAUSED') session.pausedSince ||= message.requestId ? before : Date.now();
          else { if (this.pausedLong(session)) session.resumedAt = Date.now(); session.pausedSince = 0; }
        }
        const duration = Number(part.media?.duration);
        // The length of a live conversion grows while it is being made: not the length of the film.
        if (session.canSeek !== false && Number.isFinite(duration) && duration > 0) session.lastDuration = duration;
        if (part.playerState === 'IDLE' && part.idleReason) {
          if (this.brokenByPause(session, part.idleReason)) session.cut ||= session.pausedSince ? 'paused' : 'playing';
          else session.ended = this.ending(session, part.idleReason);
        }
      }
    }
  }
  private pausedLong(session: CastSession): boolean {
    return !!this.renew && session.canSeek === false && session.pausedSince > 0 && Date.now() - session.pausedSince > LONG_PAUSE_MS;
  }
  private brokenByPause(session: CastSession, idleReason: string): boolean {
    if (session.cut) return true;
    if (!this.pausedLong(session) && !(session.resumedAt && Date.now() - session.resumedAt < CUT_NOTICED_MS)) return false;
    // A stream that stops halfway can also look like the end of the film.
    return idleReason === 'ERROR' || (idleReason === 'FINISHED' && session.lastDuration > 0 && session.lastPosition < session.lastDuration - 120);
  }
  private ending(session: CastSession, reason?: string): CastStatus {
    // Without a reason the end was missed, because the phone slept. The film went on meanwhile,
    // or somebody stopped it early: the device cannot tell which. Long after the expected end
    // the last known place is the safer guess: wrongly "finished" would lose that place and
    // could start the next episode. The price: a film that did end then is not marked as watched.
    const position = session.lastPosition + (session.moving ? (Date.now() - session.lastSeen) / 1000 : 0);
    const late = (position - session.lastDuration) * 1000 > MISSED_END_MS;
    const atEnd = session.lastDuration > 0 && position >= session.lastDuration - 20 && !late;
    const idleReason = reason || (atEnd ? 'FINISHED' : 'CANCELLED');
    return { active: true, playerState: 'IDLE', idleReason, title: session.title, controllerGeneration: session.controllerGeneration,
      ...this.times(session, idleReason === 'FINISHED' && session.lastDuration > 0 ? session.lastDuration : session.lastPosition) };
  }
  /** From the clock of the device to the clock the player on the phone knows. */
  private times(session: CastSession, position: number): { currentTime: number; duration?: number } {
    const later = this.renewedLater(session);
    return { currentTime: position + later, duration: session.lastDuration ? session.lastDuration + later : undefined };
  }
  private renewedLater(session: CastSession): number {
    return (session.offset || 0) - (session.reportedOffset ?? session.offset ?? 0);
  }

  async play(media: LoadMedia, until = Date.now() + CAST_START_LIMIT_MS): Promise<void> {
    const left = () => Math.max(3000, until - Date.now());
    // Reuse a running media app or launch the Default Media Receiver.
    let app = await this.mediaApp();
    let opened = false;
    const start = (at: { transportId: string; sessionId: string }) => {
      // A second try of the same LOAD takes the place of the first.
      if (this.session?.url !== media.url) this.previous = this.session?.ended ? null : this.session;
      this.session = { ...media, load: ++loads, transportId: at.transportId, receiverSessionId: at.sessionId, mediaSessionId: null, opened,
        lastPosition: media.startTime || 0, lastDuration: media.durationSec || 0, lastSeen: Date.now(), moving: false, pausedSince: 0, resumedAt: 0, unsure: true };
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
      if (!app && !launched) {
        const dropped = !this.sock;
        // Without an answer it may still open. Remember the attempt, so 'quit' can close an app that comes too late.
        start({ transportId: '', sessionId: '' });
        app = await this.mediaApp(); // the answer was lost, but did it start?
        if (!app && dropped) throw castError('tv_not_responding', 'connection lost');
      }
      if (!app) throw castError('tv_did_not_start', launched?.reason || launched?.type || 'no answer');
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
    if (load) session.unsure = false;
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

  /** The answer to the LOAD of this address is still missing. */
  unsureAbout(url: string): boolean { return this.session?.url === url && this.session.unsure; }

  /** What became of a play() whose answer got lost: the device has it ("here"), can still get it
   * ("open"), refused it ("failed"), or shows something else ("gone"). Throws while it does not answer. */
  async arrival(url: string): Promise<'here' | 'open' | 'failed' | 'gone'> {
    const session = this.session?.url === url ? this.session : null;
    const ending = () => {
      if (!session?.ended) return null;
      session.unsure = false;
      return session.ended.idleReason === 'FINISHED' ? 'here' as const : 'failed' as const;
    };
    if (session?.ended) return ending()!;
    const app = await this.mediaApp();
    if (!session) return 'open'; // it was never sent
    if (session.ended) return ending()!;
    if (!app && !session.receiverSessionId) { session.unsure = false; return 'open'; }
    if (!app || (session.receiverSessionId && app.sessionId !== session.receiverSessionId)) { session.unsure = false; return 'gone'; }
    const entries = await this.mediaStatus(app.transportId);
    if (session.ended) return ending()!;
    session.unsure = false;
    if (entries.some(entry => this.partOf(session, entry))) { this.previous = null; return 'here'; }
    const previous = this.previous;
    const othersFilm = entries.some(entry => (entry.playerState !== 'IDLE' || entry.extendedStatus) && !(previous && this.partOf(previous, entry)));
    if (othersFilm) return 'gone';
    // The stream that was to follow a long pause never came: the paused one is still the film.
    if (previous && !previous.ended && previous.controllerGeneration === session.controllerGeneration) this.forget(session);
    return 'open';
  }
  private async sessionNow(generation: string): Promise<CastSession | undefined> {
    const session = this.sessionOf(generation);
    if (session?.unsure) await this.arrival(session.url);
    return this.sessionOf(generation);
  }

  private sessionOf(generation: string): CastSession | undefined {
    return [this.session, this.previous].find((s): s is CastSession => s?.controllerGeneration === generation);
  }
  private forget(session: CastSession): void {
    if (this.session === session) { this.session = this.previous; this.previous = null; }
    else if (this.previous === session) this.previous = null;
  }
  /** Gives up on a start that could not be cleaned up: the device is most likely switched off. */
  abandon(generation: string): void {
    const session = this.sessionOf(generation);
    if (session) this.forget(session);
  }

  async control(action: 'play' | 'pause' | 'stop' | 'seek' | 'quit', value: number | undefined, generation: string): Promise<boolean> {
    const session = await this.sessionNow(generation);
    if (!session) return false;
    if (action === 'quit' || action === 'stop') return this.quit(session);
    const current = await this.look(session);
    if (!current.active) return false;
    if (session.ended) return true; // it just ended: the next status says how
    if (action === 'play' && (session.cut || this.pausedLong(session))) { await this.playOn(session); return true; }
    if (session.cut) { if (action === 'pause') session.cut = 'paused'; return true; } // nothing plays that could obey
    const type = action === 'play' ? 'PLAY' : action === 'pause' ? 'PAUSE' : 'SEEK';
    const payload: any = { type, mediaSessionId: session.mediaSessionId };
    const target = action === 'seek' && value != null ? Math.max(0, value - this.renewedLater(session)) : null;
    if (target != null) payload.currentTime = target;
    const answer = await this.request(session.transportId, MEDIA_NS, payload);
    if (!answer) throw castError('tv_not_responding');
    if (answer.type !== 'MEDIA_STATUS') throw castError(`tv_refused_${type}`, answer.reason || answer.type);
    if (target != null) session.lastPosition = target;
    return true;
  }

  /** The stream did not survive the pause: go on with a new one. */
  private playOn(session: CastSession): Promise<void> {
    return this.renew!(session.controllerGeneration, (session.offset || 0) + session.lastPosition);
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

  async status(generation: string): Promise<CastStatus> {
    let session = await this.sessionNow(generation);
    if (!session) return { active: false };
    let current = await this.look(session);
    if (session.cut === 'playing') {
      await this.playOn(session);
      session = this.sessionOf(generation);
      if (!session) return { active: false };
      current = await this.look(session);
    }
    // How it ended is reported once.
    if (session.ended) {
      if (this.session === session) this.session = this.previous = null;
      else this.forget(session);
    }
    return current;
  }

  private async look(session: CastSession): Promise<CastStatus> {
    if (session.ended) return session.ended;
    const app = await this.mediaApp();
    if (session.ended) return session.ended;
    // The app was closed: with the remote, by voice, or because another one was opened.
    if (!app || app.sessionId !== session.receiverSessionId) return session.ended = this.ending(session);
    session.transportId = app.transportId;
    const entries = await this.mediaStatus(app.transportId);
    if (session.ended) return session.ended;
    const entry = entries.map(candidate => this.partOf(session, candidate)).find(Boolean);
    if (!entry) {
      // Paused for so long that the stream broke while nobody listened: still a paused film.
      const othersFilm = entries.some(candidate => candidate.playerState !== 'IDLE' || candidate.extendedStatus);
      if (!othersFilm && this.pausedLong(session)) session.cut ||= 'paused';
      // After the end the list is empty. The message that said why may have been missed.
      if (othersFilm || !session.cut) return session.ended = this.ending(session);
    }
    const base = { active: true, title: entry?.media?.metadata?.title || session.title, controllerGeneration: session.controllerGeneration };
    if (session.cut) return { ...base, playerState: session.cut === 'paused' ? 'PAUSED' : 'BUFFERING', ...this.times(session, session.lastPosition) };
    session.lastSeen = Date.now();
    return {
      ...base,
      playerState: ['PLAYING', 'PAUSED'].includes(entry.playerState) ? entry.playerState : 'BUFFERING',
      ...this.times(session, Number(entry.currentTime) > 0 ? Number(entry.currentTime) : session.lastPosition),
    };
  }
}
