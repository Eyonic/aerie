import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VideoSession, type StreamChoices, type VideoSessionHost } from '../src/lib/video-session';

class FakeVideo extends EventTarget {
  duration = 7000; ended = false; playbackRate = 1; ahead = 0; frames = 0;
  get buffered() { const at = this.currentTime, end = at + this.ahead; return { length: this.ahead ? 1 : 0, start: () => 0, end: () => end }; }
  getVideoPlaybackQuality() { return { totalVideoFrames: this.frames, droppedVideoFrames: 0 }; }
  currentTime = 0; paused = true; readyState = 0; src = ''; error: { code: number } | null = null;
  play = vi.fn(async () => { this.paused = false; });
  pause = vi.fn(() => { this.paused = true; });
  removeAttribute = vi.fn(() => { this.src = ''; });
  load = vi.fn(() => { this.reset(); });
  reset() { this.currentTime = 0; this.readyState = 0; }
  metadata() { this.readyState = 1; this.dispatchEvent(new Event('loadedmetadata')); }
}

class FakeHls {
  static all: FakeHls[] = [];
  static isSupported = () => true;
  static Events = { MANIFEST_PARSED: 'manifest', LEVEL_SWITCHED: 'level', ERROR: 'error' };
  static ErrorTypes = { NETWORK_ERROR: 'network', MEDIA_ERROR: 'media' };
  static video: FakeVideo;
  levels: any[] = [];
  listeners: Record<string, (event: unknown, data: any) => void> = {};
  startLoad = vi.fn(); recoverMediaError = vi.fn(); loadSource = vi.fn(); attachMedia = vi.fn();
  destroy = vi.fn(() => { FakeHls.video.reset(); }); // what detaching media does to the element
  constructor(readonly config: any) { FakeHls.all.push(this); }
  on(event: string, listener: any) { this.listeners[event] = listener; }
  ready() { this.levels = [{}]; this.listeners.manifest?.(null, {}); FakeHls.video.metadata(); }
  fatal(type: string, code?: number) { this.listeners.error(null, { fatal: true, type, response: code ? { code } : undefined }); }
}

let video: FakeVideo, plans: any[], stopped: string[], status: any, casting: boolean, choices: StreamChoices, planFails: any, ready: number, sent: any, trouble: string[], stubborn: boolean, session: VideoSession;
let sessions = 0;
const plan = (over: any = {}) => ({
  streamUrl: '/api/media/stream/film?quality=auto', playSessionId: (++sessions).toString(16).padStart(32, '0'), hls: true,
  mime: 'application/vnd.apple.mpegurl', delivery: 'transcode', adaptive: false, quality: 'auto',
  source: { id: 'src-1', name: null, container: 'mkv', width: 1920, height: 1080, bitrate: 1, videoCodec: 'hevc', audioCodec: 'aac', audioChannels: 2 },
  output: { width: 1920, height: 1080, bitrate: 1, videoCodec: 'h264', audioCodec: 'aac', audioChannels: 2 },
  audio: { selectedStreamIndex: 1, surroundAvailable: false, stereoFallback: false }, reasons: [], variants: [], qualityOptions: [], ...over,
});
const settle = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };
const last = () => FakeHls.all[FakeHls.all.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { onLine: true });
  video = new FakeVideo(); FakeHls.video = video; FakeHls.all = [];
  plans = []; stopped = []; status = {}; casting = false; planFails = null; ready = 0; sent = {}; trouble = []; stubborn = false;
  choices = { audioStream: null, burnSubtitle: null, stereoId: null, quality: 'auto', audioOutput: 'auto' };
  const host: VideoSessionHost = {
    video: () => video as any, audioOnly: false, choices: () => choices, casting: () => casting, nativeHls: () => false,
    capabilities: async () => ({ videoCodecs: 'h264,av1', maxHeight: 1080 }),
    requestPlan: async (itemId, query) => { plans.push({ itemId, ...query }); if (planFails) throw planFails; return plan(plans.length > 1 && !stubborn ? {} : sent); },
    stopStream: async (_id, playSession) => { stopped.push(playSession); },
    directUrl: id => `/direct/${id}`, stereoUrl: id => `/stereo/${id}`, loadHls: async () => FakeHls as any,
    onStatus: patch => { Object.assign(status, patch); }, onPlan: () => {}, onVariant: () => {}, onReady: () => { ready++; }, onDecoderTrouble: codec => { trouble.push(codec); },
  };
  session = new VideoSession(() => host);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function playing(at = 3000) {
  session.prepare('film');
  void session.open('film', at);
  await settle();
  last().ready();
}

describe('video session', () => {
  it('starts at the saved second and tells hls.js, so the beginning is never fetched', async () => {
    await playing(3000);
    expect(last().config.startPosition).toBe(3000);
    expect(video.currentTime).toBe(3000);
    expect(session.owns('film')).toBe(true);
    expect(video.paused).toBe(false);
    expect(status).toMatchObject({ loading: false, error: null });
    expect(ready).toBe(1);
  });

  it('keeps the place however often "Try again" fails', async () => {
    await playing(100);
    video.currentTime = 3725;
    planFails = Object.assign(new Error('down'), { status: 503 });
    last().fatal('network'); last().fatal('network');
    await settle(120_000);
    expect(status.error).toContain('interrupted');
    for (let i = 0; i < 3; i++) { void session.retry(); await settle(120_000); expect(status.error).toBeTruthy(); }
    planFails = null;
    void session.retry(); await settle(); last().ready();
    expect(video.currentTime).toBe(3725);
    expect(session.owns('film')).toBe(true);
  });

  it('asks for a new stream when the old addresses are dead (Aerie restarted)', async () => {
    await playing(10);
    video.currentTime = 500;
    const old = last();
    old.fatal('network', 403);
    await settle();
    expect(old.startLoad).not.toHaveBeenCalled();
    expect(plans).toHaveLength(2);
    expect(plans[1].source).toBe('src-1');
    last().ready();
    expect(video.currentTime).toBe(500);
    expect(status.error).toBeNull();
  });

  it('survives a restart of about half a minute without an error', async () => {
    await playing(10);
    video.currentTime = 500;
    planFails = new Error('connection refused');
    last().fatal('network', 502); last().fatal('network', 502);
    await settle(30_000);
    expect(status.error).toBeNull();
    planFails = null;
    await settle(30_000);
    last().ready();
    expect(video.currentTime).toBe(500);
  });

  it('forgives an old hiccup after a minute of good playback', async () => {
    await playing(10);
    for (let i = 0; i < 4; i++) { await settle(61_000); last().fatal('network'); expect(last().startLoad).toHaveBeenCalledTimes(i + 1); }
    expect(plans).toHaveLength(1);
  });

  it('never starts on this device while a TV plays', async () => {
    await playing(10);
    casting = true;
    session.release();
    choices = { ...choices, quality: '720p' };
    void session.reload(); void session.retry(); session.networkReturned();
    await settle(60_000);
    expect(plans).toHaveLength(1);
    expect(video.src).toBe('');
  });

  it('lets only the last of several quick changes win, and stops every stream once', async () => {
    await playing(10);
    video.currentTime = 40;
    choices = { ...choices, audioStream: 2 }; void session.reload();
    choices = { ...choices, quality: '720p' }; void session.reload();
    choices = { ...choices, burnSubtitle: 5 }; void session.reload();
    await settle();
    expect(FakeHls.all).toHaveLength(2);
    expect(plans.at(-1)).toMatchObject({ audioStream: 2, quality: '720p', burnSubtitle: 5 });
    expect(plans.at(-1).maxHeight).toBeUndefined();
    last().ready();
    expect(video.currentTime).toBe(40);
    session.suspend(); session.suspend();
    expect(new Set(stopped).size).toBe(stopped.length);
    expect(stopped).toHaveLength(plans.length);
  });

  it('does not carry a place over to the next episode', async () => {
    await playing(900);
    session.prepare('next');
    void session.reload(); // an effect of the old episode firing late
    await settle();
    expect(plans).toHaveLength(1);
    void session.open('next', 0); await settle(); last().ready();
    expect(video.currentTime).toBe(0);
    expect(session.owns('film')).toBe(false);
    expect(plans.at(-1).itemId).toBe('next');
    expect(plans.at(-1).source).toBeUndefined();
  });

  it('honours Pause pressed while loading', async () => {
    session.prepare('film');
    session.toggle();
    void session.open('film', 5); await settle(); last().ready();
    expect(video.paused).toBe(true);
  });

  it('continues by itself when the network returns, but not after a real refusal', async () => {
    await playing(10);
    video.currentTime = 77;
    (navigator as any).onLine = false;
    last().fatal('network'); last().fatal('network');
    await settle();
    expect(status.error).toBeTruthy();
    (navigator as any).onLine = true;
    session.networkReturned(); await settle(); last().ready();
    expect(video.currentTime).toBe(77);
    planFails = Object.assign(new Error('no'), { status: 403 });
    void session.reload(); await settle();
    const count = plans.length;
    session.networkReturned(); await settle(60_000);
    expect(plans).toHaveLength(count);
  });

  it('leaves a paused film paused when the network returns', async () => {
    await playing(3000);
    session.toggle();
    expect(video.paused).toBe(true);
    (navigator as any).onLine = false;
    last().fatal('network', 502); last().fatal('network', 502);
    expect(status.error).toBeTruthy();
    (navigator as any).onLine = true;
    session.networkReturned(); await settle(); last().ready();
    expect(video.paused).toBe(true);
    expect(video.currentTime).toBe(3000);
  });

  it('honours Pause pressed while it reconnects', async () => {
    await playing(3000);
    last().fatal('network', 403); await settle();
    last().fatal('network', 403); // the second attempt waits two seconds
    session.toggle();
    await settle(2000); last().ready();
    expect(video.paused).toBe(true);
  });

  it('asks again when the very first playlist fails, instead of loading forever', async () => {
    session.prepare('film'); void session.open('film', 100); await settle();
    const first = last();
    first.fatal('network', 503); await settle();
    expect(first.startLoad).not.toHaveBeenCalled();
    expect(plans).toHaveLength(2);
    last().fatal('network', 503); await settle(2000);
    last().fatal('network', 503); await settle(5000);
    last().fatal('network', 503); await settle();
    expect(status.error).toBeTruthy();
    void session.retry(); await settle(); last().ready();
    expect(video.currentTime).toBe(100);
  });

  it('takes the new file when the one that played was replaced', async () => {
    await playing(3000);
    planFails = { status: 400 };
    last().fatal('network', 404); await settle();
    expect(plans.map(p => p.source)).toEqual([undefined, 'src-1', undefined]);
    planFails = null;
    void session.retry(); await settle(); last().ready();
    expect(video.currentTime).toBe(3000);
  });

  it('falls back to the default audio when the wanted track is not in the chosen version', async () => {
    choices = { ...choices, audioStream: 9 };
    session.prepare('film');
    planFails = Object.assign(new Error('invalid_playback_options'), { status: 400 });
    const open = session.open('film', 0);
    await settle(); await open;
    expect(plans.map(entry => entry.audioStream)).toEqual([9, undefined]);
  });
});

describe('a device that promises a codec and then freezes', () => {
  const av1 = { delivery: 'remux', source: { ...plan().source, videoCodec: 'av1' } };
  const run = async (seconds: number, clock: number, fps: number) => {
    for (let i = 0; i < seconds * 4; i++) { video.currentTime += clock / 4; video.frames += fps / 4; await settle(250); }
  };

  it('lets the server convert the video, at the same second, and remembers the codec once that plays', async () => {
    sent = av1; await playing(88); video.ahead = 200;
    await run(6, 0, 0);
    expect(plans).toHaveLength(2);
    expect(plans[1].videoCodecs).toBe('h264');
    expect(trouble).toEqual([]);
    last().ready();
    expect(video.currentTime).toBe(88);
    expect(video.paused).toBe(false);
    expect(status.error).toBeNull();
    await run(6, 1, 24);
    expect(trouble).toEqual(['av1']);
  });

  it('does not blame the codec when the converted video stands still as well', async () => {
    sent = av1; await playing(0); video.ahead = 100;
    await run(6, 0, 0); last().ready();
    await run(60, 0, 0);
    expect(plans).toHaveLength(2);
    expect(trouble).toEqual([]);
  });

  it('also notices a frozen picture while the sound goes on', async () => {
    sent = av1; await playing(0); video.ahead = 100; video.frames = 5;
    await run(10, 1, 0);
    expect(plans).toHaveLength(2);
  });

  it('leaves healthy, slow, paused, hidden and really buffering video alone', async () => {
    sent = av1; await playing(0); video.ahead = 100;
    await run(20, 1, 24);
    await run(20, 1, 1); // a slide show
    video.playbackRate = 0.5; await run(20, 0.5, 12); video.playbackRate = 1;
    video.paused = true; await run(20, 0, 0); video.paused = false;
    video.ahead = 1; await run(20, 0, 0);
    video.ahead = 100; vi.stubGlobal('document', { hidden: true }); await run(20, 1, 0);
    expect(plans).toHaveLength(1);
  });

  it('trusts the clock in a browser that does not count pictures', async () => {
    sent = av1; await playing(0); video.ahead = 100;
    await run(30, 1, 0);
    expect(plans).toHaveLength(1);
  });

  it('is not fooled by a computer that slept', async () => {
    sent = av1; await playing(0); video.ahead = 100;
    await run(3, 1, 24);
    vi.setSystemTime(Date.now() + 3600_000);
    await run(1, 0, 0); await run(6, 1, 24);
    expect(plans).toHaveLength(1);
  });

  it('never blames the decoder for a video the server already converts', async () => {
    await playing(0); video.ahead = 100;
    await run(30, 0, 0);
    expect(plans).toHaveLength(1);
  });

  it('does not loop when the server keeps sending the same codec', async () => {
    sent = av1; stubborn = true; await playing(0); video.ahead = 100;
    await run(6, 0, 0); last().ready();
    await run(30, 0, 0);
    expect(plans).toHaveLength(2);
  });

  it('converts instead of giving up when the decoder reports an error, and can still recover after that', async () => {
    sent = av1; await playing(40);
    last().fatal('media'); last().fatal('media');
    await settle();
    expect(status.error).toBeNull();
    expect(plans).toHaveLength(2);
    last().ready(); last().fatal('media');
    expect(last().recoverMediaError).toHaveBeenCalledTimes(1);
  });

  it('does not blame the codec for a file address that refuses, or for another kind of error', async () => {
    sent = { ...av1, delivery: 'direct_play', hls: false, playSessionId: null };
    session.prepare('film'); void session.open('film', 0); await settle();
    video.metadata(); video.ahead = 100; video.error = { code: 4 }; video.dispatchEvent(new Event('error'));
    await settle(3000);
    expect(plans[1].videoCodecs).toBe('h264,av1');
    expect(trouble).toEqual([]);
  });
});
