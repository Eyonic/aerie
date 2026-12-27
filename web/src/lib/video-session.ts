// One running video stream: from "play this item at this second" to a <video>
// that plays, and back to life after a hiccup. The player component decides WHAT
// to play and draws the controls; this owns HOW: the playback plan, hls.js, the
// position that must survive every reload, recovery, and stopping the server's
// encoder exactly once. No React in here, so all of it can be tested.
import { resolveStreamReloadIntent, whenMediaMetadataReady, type StreamReloadIntent } from './media-lifecycle';
import { parseVideoPlaybackPlan, playbackVariantForHlsLevel, type PlaybackQuality, type PlaybackVariant, type VideoPlaybackPlan } from './video-playback-plan';

export type AudioOutput = 'auto' | 'stereo' | 'surround';

/** What the viewer has selected. Read again at every (re)load, never passed around. */
export interface StreamChoices {
  audioStream: number | null;
  burnSubtitle: number | null;
  stereoId: string | null;
  quality: PlaybackQuality;
  audioOutput: AudioOutput;
}

type HlsInstance = {
  levels?: any[];
  loadSource(url: string): void;
  attachMedia(video: HTMLVideoElement): void;
  on(event: string, listener: (event: unknown, data: any) => void): void;
  startLoad(): void;
  recoverMediaError(): void;
  destroy(): void;
};
export type HlsClass = {
  new (config: Record<string, unknown>): HlsInstance;
  isSupported(): boolean;
  Events: Record<string, string>;
  ErrorTypes: Record<string, string>;
};

export interface VideoSessionHost {
  video(): HTMLVideoElement | null;
  /** The item is plain audio: one direct stream, no plan. */
  audioOnly: boolean;
  choices(): StreamChoices;
  /** Playback runs on a TV. Nothing may start on this device then. */
  casting(): boolean;
  nativeHls(video: HTMLVideoElement): boolean;
  capabilities(video: HTMLVideoElement, nativeHls: boolean, output: AudioOutput): Promise<Record<string, any>>;
  requestPlan(itemId: string, query: Record<string, any>): Promise<unknown>;
  stopStream(itemId: string, playSessionId: string): Promise<unknown>;
  directUrl(itemId: string): string;
  stereoUrl(stereoId: string): string;
  loadHls(): Promise<HlsClass>;
  onStatus(status: { loading?: boolean; buffering?: boolean; error?: string | null }): void;
  onPlan(plan: VideoPlaybackPlan | null, itemId: string, output: AudioOutput | null): void;
  onVariant(variant: PlaybackVariant | null): void;
  /** The new stream is in place at the right second (subtitles must be put back). */
  onReady(): void;
  /** Proven: this device said it can decode the codec but showed no picture, while the
   * same video converted to H.264 does play. `capabilities` may leave it out from now on. */
  onDecoderTrouble?(codec: string): void;
}

/** Waits before each new attempt. Together they outlast a restart of Aerie. */
const REOPEN_DELAYS_MS = [0, 2000, 5000, 10_000, 20_000, 30_000];
/** A film that never started gets fewer attempts, so a real problem shows soon. */
const FIRST_START_ATTEMPTS = 3;
/** After this much good playback an old hiccup no longer counts against a new one. */
const HEALTHY_MS = 60_000;

/** The decoder check: how often it looks, and how long a device may show nothing
 * while seconds of video are ready for it, before the server has to convert. */
const DECODER_LOOK_MS = 500;
const DECODER_STUCK_MS = 4000;
const DECODER_READY_AHEAD_SEC = 4;
/** The sound goes on without one new picture. Longer, because a slide show has few pictures too. */
const DECODER_NO_PICTURE_MS = 8000;
/** No look for this long: the computer slept, so the time in between says nothing. */
const DECODER_GAP_MS = 1500;

const INTERRUPTED = 'The connection to the video was interrupted.';

export class VideoSession {
  private hls: HlsInstance | null = null;
  private token = 0;
  private pending: StreamReloadIntent = { itemId: '', startAt: 0, autoplay: true };
  private timelineItemId: string | null = null;
  private current: { itemId: string; plan: VideoPlaybackPlan } | null = null;
  private stopped = new Set<string>();
  private attempts = { startLoad: 0, media: 0, reopen: 0 };
  private healthySince = 0;
  private everReady = false;
  private failedOnNetwork = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private detach: (() => void) | null = null;
  private decoderCheck: ReturnType<typeof setInterval> | null = null;
  /** Codecs this session already gave up on, so a wrong guess can never loop. */
  private givenUp = new Set<string>();
  /** The codec to report once the converted stream has really played. */
  private suspect: string | null = null;
  /** Picture subtitle inside the running stream; changing it needs a new stream. */
  burnedSubtitle: number | null = null;

  private opened = false;
  /** The exact version of the item that plays, so a reload stays on it. */
  private sourceId: string | null = null;

  /** The host is asked for on every use, so a component may refresh it each render. */
  constructor(private readonly currentHost: () => VideoSessionHost) {}
  private get host(): VideoSessionHost { return this.currentHost(); }

  /** True once the element really is at the wanted place in this item. Before that
   * its clock is a placeholder and must not be saved or shown. */
  owns(itemId: string): boolean { return this.timelineItemId === itemId; }

  /** Another item is coming: end the old one while its start position is looked up. */
  prepare(itemId: string): void {
    this.suspend();
    this.opened = false;
    this.sourceId = null;
    this.pending = { itemId, startAt: 0, autoplay: true };
  }

  /** Start an item, or start it again from an explicit second. */
  open(itemId: string, startAt: number, autoplay = true): Promise<void> {
    this.forgetTrouble();
    this.everReady = false;
    // Pause pressed while the item was still being prepared counts.
    const wanted = !this.opened && this.pending.itemId === itemId ? this.pending.autoplay : true;
    if (this.pending.itemId !== itemId) this.sourceId = null;
    this.opened = true;
    return this.load({ itemId, startAt: Number.isFinite(startAt) && startAt > 0 ? startAt : 0, autoplay: autoplay && wanted });
  }

  /** Same item, same second, new choices (quality, audio, picture subtitle, 3D). */
  async reload(startAt?: number): Promise<void> {
    if (!this.opened) return; // open() will read the new choices itself
    const intent = this.where();
    return this.load(startAt == null ? intent : { ...intent, startAt });
  }

  /** The viewer (or a returning network) asks to go on after an error. */
  async retry(): Promise<void> {
    if (!this.opened) return;
    this.forgetTrouble();
    return this.load({ ...this.where(), autoplay: true });
  }

  /** Play/pause that also works while the stream is still loading. */
  toggle(): void {
    const video = this.host.video();
    if (!video) return;
    const ready = this.timelineItemId === this.pending.itemId && video.readyState >= 1;
    const autoplay = ready ? video.paused : !this.pending.autoplay;
    this.pending = { ...this.pending, autoplay };
    if (autoplay) video.play().catch(() => {}); else video.pause();
  }

  /** Let go of the stream: the server stops encoding, pending work is void. */
  suspend(): void {
    this.token++;
    this.drop();
    this.timelineItemId = null;
  }

  /** Also empty the element, so nothing can sound underneath a TV. */
  release(): void {
    this.suspend();
    const video = this.host.video();
    if (video) { video.pause(); video.removeAttribute('src'); video.load(); }
    this.host.onStatus({ loading: false, buffering: false, error: null });
  }

  /** The network is back: continue what it broke off. */
  networkReturned(): void {
    if (!this.failedOnNetwork || this.host.casting()) return;
    this.forgetTrouble();
    void this.load(this.where()); // a film that was paused stays paused
  }

  private where(): StreamReloadIntent {
    return resolveStreamReloadIntent(this.host.video(), this.timelineItemId, this.pending.itemId, this.pending);
  }

  private forgetTrouble(): void {
    this.attempts = { startLoad: 0, media: 0, reopen: 0 };
    this.failedOnNetwork = false;
  }

  private drop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.decoderCheck) clearInterval(this.decoderCheck);
    this.decoderCheck = null;
    this.detach?.();
    this.detach = null;
    try { this.hls?.destroy(); } catch { /* already gone */ }
    this.hls = null;
    const record = this.current;
    this.current = null;
    const session = record?.plan.hls ? record.plan.playSessionId : null;
    if (!record || !session || this.stopped.has(session)) return;
    this.stopped.add(session);
    this.host.stopStream(record.itemId, session).catch(() => { /* the server also retires idle encoders */ });
  }

  private async load(intent: StreamReloadIntent, anyAudio = false): Promise<void> {
    const video = this.host.video();
    if (!video || !intent.itemId || this.host.casting()) return;
    this.suspend();
    const token = this.token;
    const alive = () => token === this.token;
    this.pending = intent;
    const choices = this.host.choices();
    const plain = this.host.audioOnly || choices.stereoId != null;
    this.burnedSubtitle = plain ? null : choices.burnSubtitle;
    this.host.onVariant(null);
    this.host.onStatus({ loading: true, buffering: false, error: null });

    if (plain) {
      this.host.onPlan(null, intent.itemId, null);
      this.playUrl(video, choices.stereoId ? this.host.stereoUrl(choices.stereoId) : this.host.directUrl(intent.itemId), alive,
        'This video could not be loaded.');
      return;
    }

    const native = this.host.nativeHls(video);
    let plan: VideoPlaybackPlan | null;
    try {
      const query = await this.host.capabilities(video, native, choices.audioOutput);
      if (!alive()) return;
      // Auto uses the display as a sensible ceiling; a quality somebody picked is explicit.
      if (this.givenUp.size && typeof query.videoCodecs === 'string') {
        query.videoCodecs = query.videoCodecs.split(',').filter(codec => !this.givenUp.has(codec)).join(',') || 'h264';
      }
      if (choices.quality !== 'auto') { delete query.maxWidth; delete query.maxHeight; delete query.maxBitrate; }
      const raw = await this.host.requestPlan(intent.itemId, {
        ...query,
        quality: choices.quality,
        ...(choices.audioStream != null && !anyAudio ? { audioStream: choices.audioStream } : {}),
        ...(choices.burnSubtitle != null ? { burnSubtitle: choices.burnSubtitle } : {}),
        ...(this.sourceId ? { source: this.sourceId } : {}),
      });
      plan = parseVideoPlaybackPlan(raw);
      if (!alive()) {
        // Too late, but the server already reserved a stream for it.
        if (plan) this.stopLate(intent.itemId, plan);
        return;
      }
    } catch (error: any) {
      if (!alive()) return;
      const status = Number(error?.status) || 0;
      // The track list described another version of this item than the server picked:
      // start with its own audio, the player then selects again from the right list.
      if (status === 400 && choices.audioStream != null && !this.sourceId && !anyAudio) { await this.load(this.pending, true); return; }
      // The file was replaced while it was open (a better version came in): take the new one.
      if ((status === 400 || status === 404) && this.sourceId) { this.sourceId = null; await this.load(this.pending); return; }
      if (status >= 400 && status < 500) this.fail(status === 404 ? 'This video is no longer in the library.' : 'Aerie could not prepare this video for your device.');
      else this.reopen(this.everReady ? INTERRUPTED : 'Aerie could not prepare this video for your device.');
      return;
    }
    if (!plan) { this.fail('The server returned an invalid playback plan.'); return; }
    this.current = { itemId: intent.itemId, plan };
    this.sourceId = plan.source.id;
    this.host.onPlan(plan, intent.itemId, choices.audioOutput);

    if (!plan.hls || native) { this.playUrl(video, plan.streamUrl, alive, 'This video could not be loaded.'); return; }
    let Hls: HlsClass;
    try { Hls = await this.host.loadHls(); }
    catch { if (alive()) this.reopen(INTERRUPTED); return; }
    if (!alive()) return;
    if (!Hls.isSupported()) { this.playUrl(video, plan.streamUrl, alive, 'This browser could not play the video stream.'); return; }
    this.playHls(Hls, video, plan, intent.startAt, alive);
  }

  private stopLate(itemId: string, plan: VideoPlaybackPlan): void {
    if (!plan.hls || !plan.playSessionId || this.stopped.has(plan.playSessionId)) return;
    this.stopped.add(plan.playSessionId);
    this.host.stopStream(itemId, plan.playSessionId).catch(() => {});
  }

  /** The browser plays the address itself: a file, or HLS on Apple devices. */
  private playUrl(video: HTMLVideoElement, url: string, alive: () => boolean, message: string): void {
    const loaded = () => this.place(video, alive);
    const failed = () => {
      if (!alive()) return;
      if (video.error?.code === 3 && this.convertInstead(true)) return;
      // Once it played, the file is fine and the connection is not.
      if (this.everReady && video.error?.code !== 3) this.reopen(INTERRUPTED); else this.fail(message);
    };
    video.addEventListener('loadedmetadata', loaded, { once: true });
    video.addEventListener('error', failed);
    this.detach = () => { video.removeEventListener('loadedmetadata', loaded); video.removeEventListener('error', failed); };
    video.src = url;
  }

  private playHls(Hls: HlsClass, video: HTMLVideoElement, plan: VideoPlaybackPlan, startAt: number, alive: () => boolean): void {
    // hls.js starts from a 500 kbps guess, i.e. the bottom rung. Start optimistic
    // and let it step down on a slow link; Data Saver keeps the cautious default.
    const saveData = typeof navigator !== 'undefined' && (navigator as any).connection?.saveData === true;
    const hls = new Hls({
      maxBufferLength: 30,
      // Without this it fetches the first seconds of the film before jumping, and
      // the server starts encoding twice.
      ...(startAt > 0 ? { startPosition: startAt } : {}),
      ...(saveData ? {} : { abrEwmaDefaultEstimate: 20_000_000 }),
    });
    this.hls = hls;
    hls.loadSource(plan.streamUrl);
    hls.attachMedia(video);
    hls.on(Hls.Events.MANIFEST_PARSED, () => this.place(video, alive));
    hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
      if (!alive() || !plan.adaptive || !Number.isInteger(data?.level)) return;
      this.host.onVariant(playbackVariantForHlsLevel(plan.variants, hls.levels?.[data.level], data.level));
    });
    hls.on(Hls.Events.ERROR, (_event, data) => {
      if (!data?.fatal || !alive()) return;
      this.noteTrouble();
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        // 4xx means these addresses are dead (Aerie restarted, or they expired):
        // asking for them again is pointless, a new plan is not.
        const status = Number(data.response?.code) || 0;
        // Without a playlist there is nothing to resume: startLoad() would wait forever.
        if (hls.levels?.length && (status < 400 || status >= 500) && this.attempts.startLoad < 1) {
          this.attempts.startLoad++;
          this.healthySince = Date.now();
          this.host.onStatus({ buffering: true });
          hls.startLoad();
        } else this.reopen(INTERRUPTED);
        return;
      }
      if (data.type === Hls.ErrorTypes.MEDIA_ERROR && this.attempts.media < 1) {
        this.attempts.media++;
        this.healthySince = Date.now();
        this.host.onStatus({ buffering: true });
        hls.recoverMediaError();
        return;
      }
      if (this.convertInstead(data.type === Hls.ErrorTypes.MEDIA_ERROR)) return;
      this.fail('The video decoder could not continue playback.');
    });
  }

  /** Go to the wanted second as soon as the element has a timeline, then play. */
  private place(video: HTMLVideoElement, alive: () => boolean): void {
    let placed = false;
    whenMediaMetadataReady(video, () => {
      if (!alive() || placed) return;
      placed = true;
      const { itemId, startAt } = this.pending;
      const confirm = () => { if (alive()) this.timelineItemId = itemId; };
      if (startAt > 0) {
        try { video.currentTime = startAt; } catch { /* confirmed by "seeked" below */ }
        // Most engines show the jump at once. When one still says zero, wait for
        // its confirmation before trusting (and saving) its clock.
        if (Math.abs((video.currentTime || 0) - startAt) < 0.5) confirm();
        else video.addEventListener('seeked', confirm, { once: true });
      } else confirm();
      this.everReady = true;
      this.healthySince = Date.now();
      this.failedOnNetwork = false;
      this.host.onStatus({ loading: false, buffering: false });
      this.host.onReady();
      if (this.pending.autoplay) video.play().catch(() => {});
      this.watchDecoder(video, alive);
    });
  }

  /** The codec that is sent as it is, or null when the server already converts to H.264. */
  private copiedCodec(): string | null {
    const plan = this.current?.plan;
    const codec = plan?.source.videoCodec?.toLowerCase();
    return plan && codec && plan.delivery !== 'transcode' && codec !== 'h264' ? codec : null;
  }

  /** A device can promise AV1 or HEVC and then freeze: seconds of video are ready,
   * but no picture comes, and the viewer sees endless buffering. Notice that. */
  private watchDecoder(video: HTMLVideoElement, alive: () => boolean): void {
    if (this.decoderCheck) clearInterval(this.decoderCheck);
    this.decoderCheck = null;
    const codec = this.copiedCodec();
    const proving = !codec && this.suspect != null;
    if (!proving && (!codec || this.givenUp.has(codec))) return;
    // Some browsers keep this counter at zero; then only the clock can tell.
    const shown = () => {
      const quality = video.getVideoPlaybackQuality?.();
      return quality?.totalVideoFrames ? quality.totalVideoFrames - quality.droppedVideoFrames : null;
    };
    let since = 0, looked = 0, frames: number | null = null, clock = 0;
    this.decoderCheck = setInterval(() => {
      if (!alive()) return;
      const at = video.currentTime, now = Date.now(), gap = now - looked;
      looked = now;
      // A hidden page draws nothing, and a paused or waiting video has no pictures to show.
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (video.paused || video.ended || hidden || !readyAhead(video, at)) { since = 0; return; }
      const passed = now - since;
      const start = () => { since = now; frames = shown(); clock = at; };
      // The first look, a sleep, or a jump by the viewer: start measuring here.
      if (!since || gap > DECODER_GAP_MS || at < clock || at - clock > passed / 1000 * (video.playbackRate || 1) + 2) { start(); return; }
      if (passed < DECODER_STUCK_MS) return;
      const count = shown();
      if (count != null && frames != null && count < frames) { start(); return; } // the counter began again
      const stands = at - clock < 0.5;
      const noPicture = count != null && frames != null && count <= frames;
      if (stands) { if (proving) start(); else this.convertInstead(true); return; }
      if (noPicture) { if (passed >= DECODER_NO_PICTURE_MS) { if (proving) start(); else this.convertInstead(true); } return; }
      if (proving) {
        const blamed = this.suspect;
        this.suspect = null;
        if (this.decoderCheck) clearInterval(this.decoderCheck);
        this.decoderCheck = null;
        if (blamed) this.host.onDecoderTrouble?.(blamed);
        return;
      }
      start();
    }, DECODER_LOOK_MS);
  }

  /** Go on at the same second with a stream the server converts. False: nothing to win. */
  private convertInstead(decoder: boolean): boolean {
    const codec = this.copiedCodec();
    if (!codec || this.givenUp.has(codec) ) return false;
    this.givenUp.add(codec);
    if (decoder) this.suspect = codec;
    this.attempts.media = 0; // the new stream gets its own chance to recover
    void this.load(this.where());
    return true;
  }

  private noteTrouble(): void {
    if (this.everReady && this.healthySince && Date.now() - this.healthySince > HEALTHY_MS) this.forgetTrouble();
  }

  /** Get a fresh stream at the same second, a few times with growing pauses. */
  private reopen(message: string): void {
    this.noteTrouble();
    const attempt = this.attempts.reopen;
    const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (offline || attempt >= (this.everReady ? REOPEN_DELAYS_MS.length : FIRST_START_ATTEMPTS)) { this.fail(message, true); return; }
    this.attempts.reopen++;
    const intent = this.where();
    this.suspend();
    this.pending = intent;
    const token = this.token;
    this.healthySince = 0;
    this.host.onStatus(this.everReady ? { buffering: true } : { loading: true });
    this.timer = setTimeout(() => { if (token === this.token) void this.load(this.pending); /* Pause may have been pressed meanwhile */ }, REOPEN_DELAYS_MS[attempt]);
  }

  private fail(message: string, network = false): void {
    const intent = this.where();
    this.suspend();
    this.pending = intent; // "Try again" continues here, however often it takes
    this.failedOnNetwork = network;
    this.host.onStatus({ loading: false, buffering: false, error: message });
  }
}

/** Enough video is loaded after this second, so a missing picture is not the network's fault. */
function readyAhead(video: HTMLVideoElement, at: number): boolean {
  const ranges = video.buffered;
  const left = Number.isFinite(video.duration) ? video.duration - at : Infinity;
  if (!ranges || left < DECODER_READY_AHEAD_SEC) return false;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= at + 0.1 && ranges.end(i) - at >= DECODER_READY_AHEAD_SEC) return true;
  }
  return false;
}
