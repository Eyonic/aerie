// Aerie Speakers — Sonos-style multi-room audio. Raspberry Pi room speakers run
// snapclient against a private Snapcast server; Aerie owns the whole control
// plane: it decodes the queue with ffmpeg, paces raw PCM into one of the
// server's TCP stream slots and routes rooms (sets of speakers) onto that slot
// as a single, sample-synchronised Snapcast group.
//
// The Snapcast control port is only reachable on the private docker network
// shared with Aerie, so every remote control goes through Aerie's account
// checks (see routes/speakers.ts: one owning account per home).
import net from 'node:net';
import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { config, cfgVal } from '../config.js';
import * as jellyfin from './jellyfin.js';

const RATE = 48_000;
const BYTES_PER_SEC = RATE * 4; // s16le stereo
const FRAME = 4;
const LEAD_SEC = 0.5;           // PCM written ahead of the wall clock
const SNAP_BUFFER_SEC = 1.0;    // snapserver end-to-end buffer (snapserver.conf)
const TICK_MS = 20;
const IDLE_STREAM = 'idle';
const SLOTS = [1, 2, 3, 4].map(n => ({ streamId: `aerie-${n}`, port: 4952 + n }));
const MAX_QUEUE = 2000;

export const speakersSettings = {
  get control() { return cfgVal('SPEAKERS_SNAPSERVER', ''); },         // host:port of JSON-RPC (1705)
  get streamHost() { return cfgVal('SPEAKERS_STREAM_HOST', '') || this.control.split(':')[0]; },
  get owner() { return cfgVal('SPEAKERS_OWNER', ''); },
};

export function isConfigured() { return !!speakersSettings.control; }

// ---------------------------------------------------------------------------
// Snapcast JSON-RPC (newline-delimited JSON over TCP)

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

/** The speaker server is away or refuses; routes answer with this plain code. */
const unavailable = (cause?: Error) => Object.assign(new Error('speaker_server_unavailable', { cause }), { status: 503 });

class SnapRpc {
  private sock: net.Socket | null = null;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private connecting: Promise<void> | null = null;
  onNotify: (method: string) => void = () => {};

  private connect(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return Promise.resolve();
    if (this.connecting) return this.connecting;
    const [host, port] = speakersSettings.control.split(':');
    this.connecting = new Promise<void>((resolve, reject) => {
      const sock = net.connect({ host, port: Number(port) || 1705 });
      const fail = (e?: Error) => { sock.destroy(); this.connecting = null; reject(unavailable(e)); };
      sock.setTimeout(5000, () => fail());
      sock.once('error', fail);
      sock.once('connect', () => {
        sock.setTimeout(0);
        sock.removeListener('error', fail);
        sock.setKeepAlive(true, 10_000);
        sock.setEncoding('utf8');
        sock.on('data', (d: string) => this.onData(d));
        sock.on('error', () => { /* close follows */ });
        sock.on('close', () => {
          if (this.sock === sock) this.sock = null;
          for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(unavailable()); }
          this.pending.clear();
          this.onNotify('disconnected');
        });
        this.buf = '';
        this.sock = sock;
        this.connecting = null;
        resolve();
      });
    });
    return this.connecting;
  }

  private onData(d: string) {
    this.buf += d;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        if (m.id != null && this.pending.has(m.id)) {
          const p = this.pending.get(m.id)!;
          this.pending.delete(m.id);
          clearTimeout(p.timer);
          if (m.error) p.reject(new Error(`snapserver: ${m.error.message || 'error'}`));
          else p.resolve(m.result);
        } else if (m.method) {
          this.onNotify(m.method);
        }
      }
    }
    if (this.buf.length > 8 * 1024 * 1024) this.buf = '';
  }

  async call(method: string, params?: any): Promise<any> {
    await this.connect();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(unavailable()); }, 6000);
      this.pending.set(id, { resolve, reject, timer });
      this.sock!.write(JSON.stringify({ id, jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
    });
  }
}

const rpc = new SnapRpc();

// ---------------------------------------------------------------------------
// Persistent home layout: rooms and which speaker belongs to which room.

export type Room = { id: string; name: string; createdAt: string };
type Store = {
  rooms: Room[];
  assignments: Record<string, string>; // snapcast client id -> room id
  sessions?: PersistedSession[];
};
type PersistedSession = {
  id: string; streamId: string; roomIds: string[]; queue: QueueTrack[]; index: number;
  positionSec: number; repeat: Repeat; userId: number; playing?: boolean;
};

const storeFile = () => path.join(config.dataDir, 'speakers.json');
let store: Store = { rooms: [], assignments: {} };
let storeLoaded = false;

function loadStore() {
  if (storeLoaded) return;
  storeLoaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    store = {
      rooms: Array.isArray(raw.rooms) ? raw.rooms.filter((r: any) => r?.id && r?.name) : [],
      assignments: raw.assignments && typeof raw.assignments === 'object' ? raw.assignments : {},
      sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
    };
  } catch { /* first run */ }
}

let saveTimer: NodeJS.Timeout | null = null;
function saveStore(now = false) {
  // Never write state that was not loaded from disk first (e.g. the private
  // deploy canary, which shares the data dir but never starts speakers).
  if (!storeLoaded) return;
  const write = () => {
    saveTimer = null;
    store.sessions = [...sessions.values()].filter(s => s.queue.length).map(s => ({
      id: s.id, streamId: s.streamId, roomIds: [...s.roomIds], queue: s.queue, index: s.index,
      positionSec: Math.floor(s.position()), repeat: s.repeat, userId: s.userId,
      playing: s.state === 'playing' || s.autoResume,
    }));
    const tmp = `${storeFile()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(store, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, storeFile());
    } catch (error) { console.error('[speakers] could not save state', error); }
  };
  if (now) { if (saveTimer) clearTimeout(saveTimer); write(); return; }
  if (!saveTimer) saveTimer = setTimeout(write, 2000);
}

// ---------------------------------------------------------------------------
// Snapcast status cache

type SnapClient = {
  id: string; connected: boolean; host: { ip?: string; name?: string; mac?: string };
  config: { name?: string; latency?: number; volume: { percent: number; muted: boolean } };
  snapclient?: { version?: string }; lastSeen?: { sec?: number };
};
type SnapGroup = { id: string; stream_id: string; muted: boolean; clients: SnapClient[] };
let status: { groups: SnapGroup[]; streams: { id: string; status: string }[] } | null = null;
let statusAt = 0;
let statusError: string | null = null;
let refreshing: Promise<void> | null = null;

async function refreshStatus(): Promise<void> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const result = await rpc.call('Server.GetStatus');
      status = { groups: result?.server?.groups || [], streams: result?.server?.streams || [] };
      statusAt = Date.now();
      statusError = null;
    } catch (error: any) {
      if (!statusError) console.error('[speakers] speaker server away:', error?.cause?.message || error?.message);
      statusError = String(error?.message || error);
    } finally { refreshing = null; }
  })();
  return refreshing;
}

let notifyTimer: NodeJS.Timeout | null = null;
rpc.onNotify = (method) => {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    void refreshStatus().then(() => {
      // A speaker that (re)connects lands on the default idle stream — put it
      // back into the room's active group.
      if (/Client\.OnConnect|Server\.OnUpdate|disconnected/.test(method)) void applyRouting().catch(() => {});
    });
  }, method === 'disconnected' ? 3000 : 250);
};

function allClients(): SnapClient[] {
  return (status?.groups || []).flatMap(g => g.clients);
}
function groupOf(clientId: string): SnapGroup | undefined {
  return status?.groups.find(g => g.clients.some(c => c.id === clientId));
}
function clientsInRooms(roomIds: Iterable<string>): string[] {
  const wanted = new Set(roomIds);
  return allClients().filter(c => wanted.has(store.assignments[c.id])).map(c => c.id);
}

// ---------------------------------------------------------------------------
// PCM slots. Snapserver's TCP sources run in client mode and connect to Aerie,
// which keeps only the newest connection from the speaker server: a writer that
// vanished without closing its socket can never hold a stream hostage, and no
// other host on the docker networks can attach to a slot.

const slotConns = new Map<number, net.Socket>();
const slotServers = new Map<number, net.Server>();
let streamPeer: { ip: string; at: number } | null = null;

async function streamServerIp(fresh = false): Promise<string> {
  if (!fresh && streamPeer && Date.now() - streamPeer.at < 60_000) return streamPeer.ip;
  const { address } = await dns.promises.lookup(speakersSettings.streamHost, { family: 4 });
  streamPeer = { ip: address, at: Date.now() };
  return address;
}

function listenSlots() {
  for (const port of [4952, ...SLOTS.map(slot => slot.port)]) {
    if (slotServers.has(port)) continue;
    const server = net.createServer(sock => {
      sock.on('error', () => {});
      void (async () => {
        const peer = String(sock.remoteAddress || '').replace(/^::ffff:/, '');
        let allowed = false;
        try { allowed = peer === await streamServerIp() || peer === await streamServerIp(true); } catch { /* DNS down */ }
        if (!allowed) { sock.destroy(); return; }
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 5000);
        sock.resume(); // snapserver sends nothing; never let input back up
        const previous = slotConns.get(port);
        slotConns.set(port, sock);
        if (previous && previous !== sock) previous.destroy();
        sock.on('close', () => { if (slotConns.get(port) === sock) slotConns.delete(port); });
      })();
    });
    server.on('error', error => console.error(`[speakers] PCM slot ${port}: ${error.message}`));
    server.listen(port, '0.0.0.0');
    slotServers.set(port, server);
  }
}

// ---------------------------------------------------------------------------
// Playback sessions: one queue playing to one or more rooms.

export type QueueTrack = { itemId: string; title: string; subtitle?: string; artUrl?: string; durationSec?: number };
type Repeat = 'off' | 'all' | 'one';
type SessionState = 'playing' | 'paused' | 'stopped';

class Session {
  id: string = crypto.randomUUID();
  roomIds = new Set<string>();
  queue: QueueTrack[] = [];
  index = 0;
  repeat: Repeat = 'off';
  state: SessionState = 'stopped';
  error: string | null = null;
  // Feed
  /** Paused only because the speaker server was unreachable; resumes itself. */
  autoResume = false;
  private proc: ChildProcess | null = null;
  private chunks: Buffer[] = [];
  private queued = 0;
  private procDone = true;
  private ticker: NodeJS.Timeout | null = null;
  private clockT0 = 0;        // ms; wall time at which totalWritten==0 would play
  private totalWritten = 0;   // bytes since feed start
  private trackStartBytes = 0;
  private trackStartPos = 0;  // seconds into the track where the feed started
  pausedPos = 0;
  private generation = 0;
  private procFailed = false;
  private failures = 0;       // tracks in a row that could not play
  private failedFrom = 0;     // queue place of the first of them
  private advancing = false;

  constructor(public streamId: string, public port: number, public userId: number) {}

  get current(): QueueTrack | undefined { return this.queue[this.index]; }

  position(): number {
    if (this.state !== 'playing' || !this.clockT0) return this.pausedPos;
    const fed = (this.totalWritten - this.trackStartBytes) / BYTES_PER_SEC;
    const ahead = Math.max(0, (this.clockT0 + this.totalWritten / BYTES_PER_SEC * 1000 - Date.now()) / 1000);
    return Math.max(0, this.trackStartPos + fed - ahead - SNAP_BUFFER_SEC);
  }

  private get sock(): net.Socket | undefined {
    const sock = slotConns.get(this.port);
    return sock && !sock.destroyed ? sock : undefined;
  }

  /** Waits briefly for the speaker server to (re)connect to this slot. */
  private async ensureSocket(): Promise<net.Socket> {
    listenSlots();
    for (let waited = 0; waited < 8000; waited += 200) {
      const sock = this.sock;
      if (sock) return sock;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error('speaker_server_unavailable');
  }

  private killProc() {
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode == null) { try { proc.kill('SIGKILL'); } catch { /* gone */ } }
    this.chunks = [];
    this.queued = 0;
    this.procDone = true;
  }

  private stopTicker() {
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
  }

  /** Starts feeding the current track from `fromSec`. */
  async startTrack(fromSec = 0): Promise<void> {
    const gen = ++this.generation;
    this.killProc();
    const track = this.current;
    if (!track) { this.halt('stopped'); return; }
    this.state = 'playing';
    this.error = null;
    let url: string;
    try {
      const item = await jellyfin.itemDetail(track.itemId);
      if (item.type !== 'Audio') throw new Error('item_is_not_audio');
      if (!track.durationSec && item.runtimeTicks) track.durationSec = Math.round(item.runtimeTicks / 1e7);
      url = (await jellyfin.castAudioSource(track.itemId, 0)).url;
    } catch (error: any) {
      if (gen !== this.generation) return;
      console.error(`[speakers] ${this.streamId} cannot start ${track.itemId}: ${String(error?.message || error)}`);
      return this.trackFailed();
    }
    if (gen !== this.generation) return;
    try { await this.ensureSocket(); }
    catch (error: any) {
      if (gen !== this.generation) return;
      // The speaker server is away (restart, upgrade): keep the place in the
      // queue and pick up again once it reconnects, instead of skipping tracks.
      this.pausedPos = fromSec;
      this.halt('paused');
      this.pausedPos = fromSec;
      this.error = String(error?.message || error);
      this.autoResume = true;
      return;
    }
    if (gen !== this.generation) return;
    this.autoResume = false;

    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    if (/^https?:/i.test(url)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    if (fromSec > 0) args.push('-ss', fromSec.toFixed(2));
    args.push('-i', url, '-vn', '-sn', '-dn', '-ac', '2', '-ar', String(RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1');
    const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    this.procDone = false;
    this.procFailed = false;
    let stderr = '';
    proc.stderr!.on('data', (d: Buffer) => { if (stderr.length < 2000) stderr += d.toString(); });
    proc.stdout!.on('data', (chunk: Buffer) => {
      if (this.proc !== proc) return;
      this.failures = 0;
      this.chunks.push(chunk);
      this.queued += chunk.length;
      if (this.queued > BYTES_PER_SEC * 4) proc.stdout!.pause();
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.procDone = true;
      this.procFailed = !!code;
      if (code && stderr) console.error(`[speakers] ffmpeg ${track.itemId} exit ${code}: ${stderr.trim().slice(0, 400)}`);
    });
    proc.on('error', (error) => {
      if (this.proc !== proc) return;
      this.procDone = true;
      this.procFailed = true;
      console.error(`[speakers] ffmpeg: ${error.message}`);
    });

    this.trackStartBytes = this.totalWritten;
    this.trackStartPos = fromSec;
    if (!this.ticker) {
      this.clockT0 = Date.now();
      this.totalWritten = 0;
      this.trackStartBytes = 0;
      this.ticker = setInterval(() => this.tick(), TICK_MS);
    }
    saveStore();
  }

  private tick() {
    const sock = this.sock;
    if (!sock) {
      // Snapserver restarted: wait for it to reconnect and continue from here.
      if (this.state === 'playing' && !this.advancing) {
        const pos = this.position();
        this.stopTicker();
        this.clockT0 = 0;
        this.advancing = true;
        void this.startTrack(pos).finally(() => { this.advancing = false; });
      }
      return;
    }
    const now = Date.now();
    const due = Math.floor(((now - this.clockT0) / 1000 + LEAD_SEC) * BYTES_PER_SEC);
    // Underrun (slow network start): re-base the clock instead of bursting.
    if (this.totalWritten < due - BYTES_PER_SEC * LEAD_SEC * 2 && this.queued === 0) {
      this.clockT0 = now - (this.totalWritten / BYTES_PER_SEC) * 1000;
    }
    let budget = Math.floor(((now - this.clockT0) / 1000 + LEAD_SEC) * BYTES_PER_SEC) - this.totalWritten;
    budget -= budget % FRAME;
    while (budget > 0 && this.chunks.length) {
      const head = this.chunks[0];
      let take = Math.min(budget, head.length);
      if (take < head.length) take -= take % FRAME;
      if (take <= 0) break;
      sock.write(take === head.length ? head : head.subarray(0, take));
      if (take === head.length) this.chunks.shift(); else this.chunks[0] = head.subarray(take);
      this.queued -= take;
      this.totalWritten += take;
      budget -= take;
    }
    if (this.proc && this.queued < BYTES_PER_SEC * 2) this.proc.stdout?.resume();
    if (this.procDone && this.queued === 0 && this.state === 'playing' && !this.advancing) {
      void this.trackEnded();
    }
  }

  private async trackEnded() {
    this.advancing = true;
    try {
      if (this.procFailed && this.totalWritten === this.trackStartBytes) { await this.trackFailed(); return; }
      if (this.repeat === 'one') { await this.startTrack(0); return; }
      if (this.index < this.queue.length - 1) { this.index += 1; await this.startTrack(0); return; }
      if (this.repeat === 'all' && this.queue.length) { this.index = 0; await this.startTrack(0); return; }
      this.halt('stopped');
      this.pausedPos = 0;
    } finally { this.advancing = false; }
  }

  /** One broken track is skipped; several in a row mean the library is away, so
   *  stop at the first of them instead of running through the whole queue. */
  private async trackFailed(): Promise<void> {
    if (!this.failures) this.failedFrom = this.index;
    this.failures += 1;
    const last = this.index >= this.queue.length - 1;
    if (this.failures < Math.min(3, this.queue.length) && this.repeat !== 'one' && (!last || this.repeat === 'all')) {
      this.index = last ? 0 : this.index + 1;
      return this.startTrack(0);
    }
    this.failures = 0;
    this.halt('stopped');
    this.index = this.failedFrom;
    this.pausedPos = 0;
    this.error = 'track_unavailable';
    saveStore();
  }

  /** Stops the feed; keeps the queue. */
  halt(next: SessionState) {
    if (this.state === 'playing') this.pausedPos = this.position();
    ++this.generation;
    this.killProc();
    this.stopTicker();
    this.clockT0 = 0;
    this.state = next;
    saveStore();
  }

  close() {
    this.autoResume = false;
    this.halt('stopped');
  }

  async pause() { if (this.state === 'playing') { await muteGroup(this, true); this.halt('paused'); } }
  async play() {
    if (this.state === 'playing') return;
    await this.restartAt(this.state === 'stopped' && !this.pausedPos ? 0 : this.pausedPos);
  }
  /** Restart with the group muted so stale buffered audio is never heard. */
  async restartAt(sec: number) {
    this.failures = 0;
    await muteGroup(this, true);
    this.halt(this.state === 'playing' ? 'playing' : 'paused');
    this.pausedPos = sec;
    await this.startTrack(sec);
    setTimeout(() => void muteGroup(this, false), (SNAP_BUFFER_SEC + 0.15) * 1000);
  }
  async jump(index: number) {
    if (!Number.isInteger(index) || index < 0 || index >= this.queue.length) return;
    this.index = index;
    this.pausedPos = 0;
    await this.restartAt(0);
  }
  async next() {
    if (this.index < this.queue.length - 1) await this.jump(this.index + 1);
    else if (this.repeat === 'all' && this.queue.length) await this.jump(0);
  }
  async prev() {
    if (this.position() > 4 || this.index === 0) await this.restartAt(0);
    else await this.jump(this.index - 1);
  }

  view() {
    const t = this.current;
    return {
      id: this.id, streamId: this.streamId, roomIds: [...this.roomIds], state: this.state, error: this.error,
      index: this.index, repeat: this.repeat, positionSec: Math.round(this.position() * 10) / 10,
      track: t || null, durationSec: t?.durationSec || 0, queue: this.queue,
    };
  }
}

const sessions = new Map<string, Session>();

async function muteGroup(session: Session, muted: boolean) {
  const clients = clientsInRooms(session.roomIds);
  const group = clients.length ? groupOf(clients[0]) : undefined;
  if (!group || group.muted === muted) return;
  try { await rpc.call('Group.SetMute', { id: group.id, mute: muted }); group.muted = muted; }
  catch { /* speaker offline: nothing to silence */ }
}

/** Puts every room's speakers into its session group (or the idle stream). */
let routing: Promise<void> | null = null;
let routeAgain = false;
export async function applyRouting(): Promise<void> {
  if (routing) { routeAgain = true; return routing; }
  routing = (async () => {
    do {
      routeAgain = false;
      await refreshStatus();
      if (!status) return;
      const busy = new Set<string>();
      for (const session of sessions.values()) {
        const ids = clientsInRooms(session.roomIds);
        if (!ids.length) continue;
        ids.forEach(id => busy.add(id));
        const target = status.groups.find(g => g.stream_id === session.streamId && g.clients.some(c => ids.includes(c.id)))
          || groupOf(ids[0])!;
        const current = target.clients.map(c => c.id).sort().join(',');
        if (current !== [...ids].sort().join(',')) {
          await rpc.call('Group.SetClients', { id: target.id, clients: ids });
          await refreshStatus();
        }
        const group = groupOf(ids[0]);
        if (group && group.stream_id !== session.streamId) await rpc.call('Group.SetStream', { id: group.id, stream_id: session.streamId });
        if (group && group.muted && session.state === 'playing') await rpc.call('Group.SetMute', { id: group.id, mute: false });
      }
      await refreshStatus();
      // Everything not playing a session listens to silence, one group each.
      for (const group of status?.groups || []) {
        const idle = group.clients.filter(c => !busy.has(c.id));
        if (!idle.length) continue;
        if (idle.length !== group.clients.length) continue; // fixed up by SetClients above
        if (group.stream_id !== IDLE_STREAM) await rpc.call('Group.SetStream', { id: group.id, stream_id: IDLE_STREAM });
      }
      await refreshStatus();
    } while (routeAgain);
  })().finally(() => { routing = null; });
  return routing;
}

// ---------------------------------------------------------------------------
// Public API used by routes/speakers.ts

function cleanName(value: unknown, max = 60): string {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

export async function state() {
  loadStore();
  if (!isConfigured()) return { configured: false, online: false };
  if (Date.now() - statusAt > 3000) await refreshStatus();
  const roomOfSession = new Map<string, string>();
  for (const s of sessions.values()) for (const r of s.roomIds) roomOfSession.set(r, s.id);
  const speakers = allClients().map(c => ({
    id: c.id,
    name: c.config?.name || c.host?.name || c.id,
    hostname: c.host?.name || '',
    ip: c.host?.ip || '',
    connected: !!c.connected,
    volume: c.config?.volume?.percent ?? 100,
    muted: !!c.config?.volume?.muted,
    latency: c.config?.latency ?? 0,
    version: c.snapclient?.version || '',
    lastSeen: c.lastSeen?.sec || 0,
    roomId: store.rooms.some(r => r.id === store.assignments[c.id]) ? store.assignments[c.id] : null,
  }));
  return {
    configured: true,
    online: !!status && !statusError,
    error: statusError,
    rooms: store.rooms.map(room => {
      const members = speakers.filter(s => s.roomId === room.id);
      const live = members.filter(s => s.connected);
      return {
        ...room,
        speakerIds: members.map(s => s.id),
        online: live.length > 0,
        volume: live.length ? Math.round(live.reduce((a, s) => a + s.volume, 0) / live.length) : 0,
        muted: live.length > 0 && live.every(s => s.muted),
        sessionId: roomOfSession.get(room.id) || null,
      };
    }),
    speakers,
    sessions: [...sessions.values()].map(s => s.view()),
  };
}

export function createRoom(name: string): Room {
  loadStore();
  const clean = cleanName(name);
  if (!clean) throw Object.assign(new Error('room_name_required'), { status: 400 });
  if (store.rooms.length >= 32) throw Object.assign(new Error('too_many_rooms'), { status: 400 });
  const room = { id: crypto.randomUUID(), name: clean, createdAt: new Date().toISOString() };
  store.rooms.push(room);
  saveStore(true);
  return room;
}

export function renameRoom(id: string, name: string) {
  loadStore();
  const room = store.rooms.find(r => r.id === id);
  const clean = cleanName(name);
  if (!room) throw Object.assign(new Error('room_not_found'), { status: 404 });
  if (!clean) throw Object.assign(new Error('room_name_required'), { status: 400 });
  room.name = clean;
  saveStore(true);
}

export async function deleteRoom(id: string) {
  loadStore();
  if (!store.rooms.some(r => r.id === id)) throw Object.assign(new Error('room_not_found'), { status: 404 });
  store.rooms = store.rooms.filter(r => r.id !== id);
  for (const [client, room] of Object.entries(store.assignments)) if (room === id) delete store.assignments[client];
  for (const session of sessions.values()) if (session.roomIds.delete(id) && !session.roomIds.size) endSession(session);
  saveStore(true);
  await applyRouting().catch(() => {}); // the room is gone either way
}

export async function updateSpeaker(id: string, patch: { name?: unknown; roomId?: unknown; latency?: unknown; volume?: unknown; muted?: unknown }) {
  loadStore();
  await refreshStatus();
  const client = allClients().find(c => c.id === id);
  if (!client) throw Object.assign(new Error('speaker_not_found'), { status: 404 });
  if (patch.name !== undefined) {
    const name = cleanName(patch.name);
    if (name) await rpc.call('Client.SetName', { id, name });
  }
  if (patch.latency !== undefined) {
    const latency = Math.round(Number(patch.latency));
    if (!Number.isFinite(latency) || latency < -1000 || latency > 2000) throw Object.assign(new Error('bad_latency'), { status: 400 });
    await rpc.call('Client.SetLatency', { id, latency });
  }
  if (patch.volume !== undefined || patch.muted !== undefined) {
    const percent = patch.volume === undefined ? client.config.volume.percent : Math.round(Number(patch.volume));
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) throw Object.assign(new Error('bad_volume'), { status: 400 });
    const muted = patch.muted === undefined ? client.config.volume.muted : !!patch.muted;
    await rpc.call('Client.SetVolume', { id, volume: { percent, muted } });
  }
  if (patch.roomId !== undefined) {
    if (patch.roomId === null || patch.roomId === '') delete store.assignments[id];
    else {
      const roomId = String(patch.roomId);
      if (!store.rooms.some(r => r.id === roomId)) throw Object.assign(new Error('room_not_found'), { status: 404 });
      store.assignments[id] = roomId;
    }
    saveStore(true);
    await applyRouting();
  }
  await refreshStatus();
}

export async function forgetSpeaker(id: string) {
  loadStore();
  await refreshStatus();
  const client = allClients().find(c => c.id === id);
  if (!client) throw Object.assign(new Error('speaker_not_found'), { status: 404 });
  if (client.connected) throw Object.assign(new Error('speaker_is_online'), { status: 409 });
  await rpc.call('Server.DeleteClient', { id });
  delete store.assignments[id];
  saveStore(true);
  await refreshStatus();
}

export async function setRoomVolume(roomId: string, volume?: unknown, muted?: unknown) {
  loadStore();
  await refreshStatus();
  const ids = clientsInRooms([roomId]);
  for (const id of ids) await updateSpeaker(id, { volume, muted });
}

function endSession(session: Session) {
  session.close();
  sessions.delete(session.id);
  saveStore();
}

function freeSlot() {
  const used = new Set([...sessions.values()].map(s => s.streamId));
  return SLOTS.find(s => !used.has(s.streamId));
}

function cleanTracks(raw: unknown): QueueTrack[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_QUEUE).flatMap((t: any) => {
    const itemId = String(t?.itemId || '');
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(itemId)) return [];
    const art = String(t?.artUrl || '');
    return [{
      itemId,
      title: cleanName(t?.title, 300) || 'Track',
      subtitle: cleanName(t?.subtitle, 300) || undefined,
      artUrl: art.startsWith('/') && !art.startsWith('//') ? art.slice(0, 1000) : undefined,
      durationSec: Number(t?.durationSec) > 0 ? Math.round(Number(t.durationSec)) : undefined,
    }];
  });
}

/** Detach rooms from whatever they were playing; empty sessions end. */
function releaseRooms(roomIds: string[], except?: Session) {
  for (const session of [...sessions.values()]) {
    if (session === except) continue;
    for (const id of roomIds) session.roomIds.delete(id);
    if (!session.roomIds.size) endSession(session);
  }
}

function checkRooms(roomIds: unknown): string[] {
  loadStore();
  const ids = Array.isArray(roomIds) ? [...new Set(roomIds.map(String))] : [];
  if (!ids.length) throw Object.assign(new Error('rooms_required'), { status: 400 });
  for (const id of ids) if (!store.rooms.some(r => r.id === id)) throw Object.assign(new Error('room_not_found'), { status: 404 });
  return ids;
}

export async function play(userId: number, body: any) {
  const roomIds = checkRooms(body?.roomIds);
  const queue = cleanTracks(body?.tracks);
  if (!queue.length) throw Object.assign(new Error('tracks_required'), { status: 400 });
  const index = Math.min(Math.max(0, Math.floor(Number(body?.index) || 0)), queue.length - 1);
  const start = Math.max(0, Number(body?.positionSec) || 0);
  releaseRooms(roomIds);
  const slot = freeSlot();
  if (!slot) throw Object.assign(new Error('too_many_sessions'), { status: 409 });
  const session = new Session(slot.streamId, slot.port, userId);
  roomIds.forEach(id => session.roomIds.add(id));
  session.queue = queue;
  session.index = index;
  session.repeat = ['all', 'one'].includes(body?.repeat) ? body.repeat : 'off';
  sessions.set(session.id, session);
  try { await applyRouting(); }
  catch (error) { endSession(session); throw error; }
  await muteGroup(session, true);
  await session.startTrack(start);
  if (session.state === 'stopped' && session.error) {
    const code = session.error;
    endSession(session);
    await applyRouting().catch(() => {});
    throw Object.assign(new Error(code), { status: 502 });
  }
  setTimeout(() => void muteGroup(session, false), (SNAP_BUFFER_SEC + 0.15) * 1000);
  return session.view();
}

function getSession(id: string): Session {
  const session = sessions.get(id);
  if (!session) throw Object.assign(new Error('session_not_found'), { status: 404 });
  return session;
}

export async function control(id: string, action: string, value?: unknown) {
  const session = getSession(id);
  switch (action) {
    case 'play': await session.play(); break;
    case 'pause': await session.pause(); break;
    case 'toggle': await (session.state === 'playing' ? session.pause() : session.play()); break;
    case 'next': await session.next(); break;
    case 'prev': await session.prev(); break;
    case 'jump': await session.jump(Math.floor(Number(value))); break;
    case 'seek': {
      const sec = Number(value);
      if (!Number.isFinite(sec) || sec < 0) throw Object.assign(new Error('bad_value'), { status: 400 });
      if (session.state === 'playing') await session.restartAt(sec);
      else { session.halt('paused'); session.pausedPos = sec; }
      break;
    }
    case 'repeat': session.repeat = ['all', 'one'].includes(String(value)) ? value as Repeat : 'off'; saveStore(); break;
    case 'stop': endSession(session); await applyRouting().catch(() => {}); return null;
    default: throw Object.assign(new Error('bad_action'), { status: 400 });
  }
  return session.view();
}

export async function setSessionRooms(id: string, roomIds: unknown) {
  const session = getSession(id);
  const ids = checkRooms(roomIds);
  releaseRooms(ids, session);
  session.roomIds = new Set(ids);
  await applyRouting();
  return session.view();
}

export async function appendTracks(id: string, tracks: unknown, playNext = false) {
  const session = getSession(id);
  const add = cleanTracks(tracks);
  if (!add.length) throw Object.assign(new Error('tracks_required'), { status: 400 });
  if (playNext) session.queue.splice(session.index + 1, 0, ...add);
  else session.queue.push(...add);
  session.queue = session.queue.slice(0, MAX_QUEUE);
  saveStore();
  return session.view();
}

/** Restores the previous queues (paused) after an Aerie restart. */
export function init() {
  loadStore();
  if (!isConfigured()) return;
  for (const saved of store.sessions || []) {
    const slot = SLOTS.find(s => s.streamId === saved.streamId);
    if (!slot || sessions.size >= SLOTS.length || [...sessions.values()].some(s => s.streamId === slot.streamId)) continue;
    const session = new Session(slot.streamId, slot.port, Number(saved.userId) || 0);
    session.id = String(saved.id || session.id);
    (saved.roomIds || []).forEach(id => { if (store.rooms.some(r => r.id === id)) session.roomIds.add(id); });
    session.queue = cleanTracks(saved.queue);
    session.index = Math.min(Math.max(0, Number(saved.index) || 0), Math.max(0, session.queue.length - 1));
    session.repeat = ['all', 'one'].includes(saved.repeat) ? saved.repeat : 'off';
    session.halt('paused');
    session.pausedPos = Math.max(0, Number(saved.positionSec) || 0);
    // Music that was playing when Aerie restarted (upgrade) carries on by itself.
    session.autoResume = saved.playing === true;
    if (session.roomIds.size && session.queue.length) sessions.set(session.id, session);
  }
  void applyRouting().catch(() => {});
  listenSlots();
  // Keep the status cache warm so speakers coming online are routed quickly,
  // and resume queues that paused only because the speaker server was away.
  setInterval(() => {
    void refreshStatus();
    for (const session of sessions.values()) {
      if (session.autoResume && session.state === 'paused' && slotConns.has(session.port)) {
        session.autoResume = false;
        void session.play().catch(() => {});
      }
    }
  }, 5_000).unref();
}

export function shutdown() {
  if (storeLoaded) saveStore(true);
  for (const session of sessions.values()) session.close();
  for (const server of slotServers.values()) server.close();
  for (const sock of slotConns.values()) sock.destroy();
}
