// The persistent now-playing bar + <audio> engine. Mounted once in Layout so
// music/audiobooks/podcasts keep playing while the user browses.
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router-dom';
import { usePlayer, useAuth, toast, type Track } from '../lib/store';
import { Icon } from '../lib/icons';
import { formatDuration, cx } from '../lib/utils';
import { api } from '../lib/api';
import { downloads } from '../lib/downloads';
import {
  canAdvanceQueue, nextQueueIndex, resolveLoudnessNormalization, shouldLoopCurrentTrack, shouldRestartCurrentTrack,
} from '../lib/audio-engine';
import { usePlayerDialog } from '../lib/player-dialog';
import { onBackLayerEntry, useBackToClose } from '../lib/back-close';
import { Menu, railStyle } from './ui';
import { SLEEP_MINUTES, chapterAt, setSleepRemoteStop, sleepTimer, useSleepTimer } from '../lib/sleep-timer';
import { bookIdOf, rewindAfterPause, seekInBook, skipSeconds } from '../lib/book-playback';
import { listeningProgress } from '../lib/listening-progress';
import { castTotalSeconds } from '../lib/cast-episode';
import { CAST_DEVICES_CHANGED, castErrorText, noCastDeviceText } from '../lib/castError';
import { beginCastLoad, ownsCastLoad, releaseCastLoad } from '../lib/cast-load-lease';
import { speakerErrorText, speakersApi, speakerTrack, useSpeakers, type SpeakerTrack } from '../lib/speakers';

// Skip-back-15 / skip-forward-30 glyphs (audiobooks/podcasts) — the shared icon
// set ships no seek icons, so keep them local like the video player's controls.
const Skip = ({ dir, secs, size = 28 }: { dir: -1 | 1; secs: number; size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <g transform={dir === 1 ? 'translate(24 0) scale(-1 1)' : undefined}>
      <path d="M12 3.6A9.4 9.4 0 1 1 3.5 9" />
      <path d="M14.4 .9 11.6 3.6l2.8 2.7" />
    </g>
    <text x="12" y="16.3" textAnchor="middle" fontSize="9.2" fontWeight="700" fill="currentColor" stroke="none">{secs}</text>
  </svg>
);

const CastIcon = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M4 8V7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6" />
    <path d="M4 12a8 8 0 0 1 8 8" /><path d="M4 16a4 4 0 0 1 4 4" /><path d="M4 20h.01" />
  </svg>
);

type CastDevice = { ip: string; name: string; kind?: 'tv' | 'speaker' };
type CastState = { active: boolean; playerState?: string; idleReason?: string; currentTime?: number; duration?: number };
type PlaybackPhase = 'loading' | 'buffering' | 'playing' | 'paused' | 'error';
// Long enough to outlast an Aerie restart or a phone changing networks.
const RETRY_DELAYS_MS = [1200, 3000, 6000, 12_000, 20_000];
const LONGFORM_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

const MutedIcon = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d="M11 5 6 9H2v6h4l5 4zM16 9l5 6M21 9l-5 6" />
  </svg>
);

const NO_INTERNET = 'No internet. Continues when you are back online.';
// Sound that starts by itself long after the connection broke is a surprise, not a service.
const AUTO_CONTINUE_MS = 15 * 60_000;

function mediaErrorText(error: MediaError | null): string {
  if (!error) return 'Playback stopped unexpectedly.';
  if (error.code === 1) return 'Playback was interrupted.';
  if (error.code !== 3 && navigator.onLine === false) return NO_INTERNET;
  if (error.code === 2) return 'The connection was lost. Try again.';
  if (error.code === 3) return 'This audio file is damaged.';
  if (error.code === 4) return 'This audio file is missing or cannot be played.';
  return 'This track could not be played.';
}

function workPosition(track: Track, localPosition: number): number {
  return Math.max(0, (track.timelineOffsetSec || 0) + (localPosition || 0));
}

function workDuration(track: Track, localDuration: number): number {
  return track.totalDurationSec || localDuration || track.durationSec || 0;
}

export function GlobalAudioPlayer() {
  const p = usePlayer();
  const userId = useAuth(state => state.user?.id);
  const navigate = useNavigate();
  const audioRef = useRef<HTMLAudioElement>(null);
  // Listening clock for history beats: `ms` = audible time not yet reported, `since` = performance.now() while
  // sound is actually coming out (0 while loading, buffering, seeking or paused), `open` = a beat awaits its flush.
  const listenRef = useRef({ ms: 0, since: 0, open: false });
  const audioDeckARef = useRef<HTMLAudioElement>(null);
  const audioDeckBRef = useRef<HTMLAudioElement>(null);
  const activeDeckRef = useRef<0 | 1>(0);
  const [activeDeck, setActiveDeck] = useState<0 | 1>(0);
  const preloadedTrackRef = useRef<{ deck: 0 | 1; index: number; src: string; track: Track } | null>(null);
  const audioGraphRef = useRef<{ context: AudioContext; gains: Map<HTMLAudioElement, GainNode> } | null>(null);
  const normalizationPreferenceRevision = useRef(0);
  const [webAudioFailed, setWebAudioFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [castDevices, setCastDevices] = useState<CastDevice[]>([]);
  const [castOpen, setCastOpen] = useState(false);
  const [castBusy, setCastBusy] = useState(false);
  const [castSearching, setCastSearching] = useState(false);
  const [tvCast, setTvCast] = useState<CastDevice | null>(null);
  const [tvState, setTvState] = useState<CastState | null>(null);
  const [tvCanSeek, setTvCanSeek] = useState(true);
  const [downloadPct, setDownloadPct] = useState<number | null>(null);
  const bookLinkBusy = useRef(false);
  const [phase, setPhase] = useState<PlaybackPhase>('loading');
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  const [bufferedFraction, setBufferedFraction] = useState(0);
  const tvOffset = useRef(0);
  const tvGone = useRef(0);
  const lastTvPosition = useRef(0);
  const lastSelection = useRef(-1);
  const pendingSeek = useRef<number | null>(null);
  const retryCount = useRef(0);
  const interrupted = useRef(0); // when a failure, not the listener, stopped the sound; 0 = it did not
  const sounded = useRef(false); // heard since the last pause, track change or failure
  const downloadStalled = useRef(false); // no data has come in lately
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastErrorSelection = useRef(-1);
  const castDialogRef = useRef<HTMLDivElement>(null);
  const activeCastRef = useRef<CastDevice | null>(null);
  const activeCastGenerationRef = useRef<string | null>(null);
  const castLoadTokenRef = useRef(0);
  activeCastRef.current = tvCast;
  const controlActiveCast = (device: CastDevice, action: 'play' | 'pause' | 'stop' | 'seek' | 'quit', value?: number) => {
    const controllerGeneration = activeCastGenerationRef.current;
    return controllerGeneration
      ? api.cast.control(device.ip, action, value, controllerGeneration)
      : Promise.resolve({ ok: false });
  };

  const deck = (index: 0 | 1) => index === 0 ? audioDeckARef.current : audioDeckBRef.current;
  const webAudioDeclared = typeof window !== 'undefined'
    && !!(window.AudioContext || (window as any).webkitAudioContext)
    && !webAudioFailed;

  const ensureAudioGraph = () => {
    if (audioGraphRef.current) return audioGraphRef.current;
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext as typeof AudioContext | undefined;
    const elements = [audioDeckARef.current, audioDeckBRef.current].filter((value): value is HTMLAudioElement => !!value);
    if (!AudioContextClass || elements.length !== 2) return null;
    let context: AudioContext | null = null;
    try {
      context = new AudioContextClass();
      const graph = { context, gains: new Map<HTMLAudioElement, GainNode>() };
      for (const element of elements) {
        const source = context.createMediaElementSource(element);
        const gain = context.createGain();
        source.connect(gain).connect(context.destination);
        graph.gains.set(element, gain);
      }
      audioGraphRef.current = graph;
      return graph;
    } catch {
      void context?.close().catch(() => {});
      setWebAudioFailed(true);
      return null;
    }
  };

  const applyAudioOutput = (audio: HTMLAudioElement, track: Track | null | undefined) => {
    const state = usePlayer.getState();
    const preliminary = resolveLoudnessNormalization(track, state.normalizationEnabled, state.shuffle, webAudioDeclared);
    // HTMLMediaElement.volume handles attenuation exactly. Only create a Web
    // Audio graph when ReplayGain genuinely needs a protected boost above 1.0.
    const graph = audioGraphRef.current || (audio === audioRef.current && preliminary.enabled && preliminary.available
      && preliminary.multiplier > 1 && state.volume * preliminary.multiplier > 1 && webAudioDeclared ? ensureAudioGraph() : null);
    const gainNode = graph?.gains.get(audio);
    const elementHasHeadroom = preliminary.multiplier <= 1 || state.volume * preliminary.multiplier <= 1;
    const result = resolveLoudnessNormalization(track, state.normalizationEnabled, state.shuffle, !!gainNode || elementHasHeadroom);
    if (gainNode && graph) {
      audio.volume = 1;
      audio.muted = false;
      const output = (state.muted ? 0 : state.volume) * result.multiplier;
      gainNode.gain.setValueAtTime(output, graph.context.currentTime);
    } else {
      audio.volume = Math.max(0, Math.min(1, state.volume * result.multiplier));
      audio.muted = state.muted;
    }
    return result;
  };

  const clearRetryTimer = () => {
    if (retryTimer.current) clearTimeout(retryTimer.current);
    retryTimer.current = null;
  };

  const effectiveDuration = (audio = audioRef.current) => {
    const d = audio?.duration;
    return d && Number.isFinite(d) && d > 0 ? d : (usePlayer.getState().current?.durationSec || 0);
  };

  const goBackAfterPause = (audio: HTMLAudioElement) => {
    const waiting = pendingSeek.current;
    const target = rewindAfterPause(waiting ?? audio.currentTime);
    if (target == null) return;
    if (waiting != null) pendingSeek.current = target;
    else try { audio.currentTime = target; } catch { return; }
    usePlayer.getState().setProgress(target, effectiveDuration(audio));
  };

  const requestPlay = (audio: HTMLAudioElement) => {
    if (audio === audioRef.current) goBackAfterPause(audio);
    const track = audio === audioRef.current
      ? usePlayer.getState().current
      : preloadedTrackRef.current?.track;
    applyAudioOutput(audio, track);
    const graph = audioGraphRef.current;
    if (graph?.context.state === 'suspended') void graph.context.resume().catch(() => {});
    let attempt: Promise<void> | undefined;
    try { attempt = audio.play(); }
    catch (error: any) {
      const state = usePlayer.getState();
      state.setPlaying(false);
      const message = String(error?.message || 'The browser could not start this audio stream.');
      setPlaybackError(message);
      setPhase('error');
      if (lastErrorSelection.current !== state.selectionId) {
        lastErrorSelection.current = state.selectionId;
        toast('Could not start playback', 'error', message);
      }
      return;
    }
    if (!attempt) return;
    attempt.catch((error: any) => {
      if (error?.name === 'AbortError' || retryTimer.current) return; // failPlayback already plans the next attempt
      const state = usePlayer.getState();
      sounded.current = false;
      state.setPlaying(false);
      if (error?.name === 'NotAllowedError') {
        setPhase('paused');
        return;
      }
      if (state.playing) interrupted.current = Date.now(); // the error event may come after this
      // A missing upstream file (404) rejects play() with the browser's raw
      // "no supported source" text; say what actually happened instead.
      const message = error?.name === 'NotSupportedError' ? mediaErrorText(audio.error || ({ code: 4 } as MediaError))
        : String(error?.message || 'The browser could not start this audio stream.');
      setPlaybackError(message);
      setPhase('error');
      if (lastErrorSelection.current !== state.selectionId) {
        lastErrorSelection.current = state.selectionId;
        toast('Could not start playback', 'error', message);
      }
    });
  };

  const localPrevious = () => {
    const state = usePlayer.getState();
    const audio = audioRef.current;
    const position = audio?.currentTime || state.currentTime || 0;
    if (audio && shouldRestartCurrentTrack(position)) {
      audio.currentTime = 0;
      state.setProgress(0, effectiveDuration(audio));
      return;
    }
    state.prev();
  };

  const promotePreloadedNext = () => {
    const state = usePlayer.getState();
    const nextIndex = nextQueueIndex(
      state.queue.length,
      state.index,
      state.shuffle && state.current?.kind === 'music',
      state.shuffleRemaining,
      state.current?.kind === 'music' ? state.repeat : 'off',
    );
    const preload = preloadedTrackRef.current;
    if (nextIndex == null || !preload || preload.index !== nextIndex || preload.deck === activeDeckRef.current) return false;
    const target = state.queue[nextIndex];
    const standby = deck(preload.deck);
    const expectedSrc = target ? new URL(target.streamUrl, location.origin).href : '';
    if (!target || target.kind !== 'music' || preload.src !== expectedSrc || standby?.src !== expectedSrc
      || standby.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return false;

    const previousSelection = state.selectionId;
    state.next();
    const selected = usePlayer.getState();
    // Queue edits cannot interleave within this synchronous transition, but
    // still fail safe if a future store implementation changes that contract.
    if (selected.selectionId === previousSelection || selected.current?.streamUrl !== target.streamUrl) return true;
    const oldAudio = audioRef.current;
    activeDeckRef.current = preload.deck;
    audioRef.current = standby;
    preloadedTrackRef.current = null;
    setActiveDeck(preload.deck);
    oldAudio?.pause();
    applyAudioOutput(standby, selected.current);
    if (selected.playing) requestPlay(standby);
    return true;
  };

  const localNext = () => {
    if (!promotePreloadedNext()) usePlayer.getState().next();
  };

  // load() puts the element (and its timeupdate events) back at 0 until the new
  // source is ready. A position still waiting to be applied is the real one, so
  // repeated failures never move the listener to the start.
  const recoveryPosition = (audio: HTMLAudioElement): number => {
    if (pendingSeek.current != null) return pendingSeek.current;
    const state = usePlayer.getState();
    return Math.max(0, audio.currentTime || state.currentTime || state.current?.startAt || 0);
  };

  /** Put the silent local player where the TV was, so continuing here is seamless. */
  const moveLocalTo = (seconds: number) => {
    const audio = audioRef.current;
    if (!audio || !(seconds > 0)) return;
    if (audio.readyState >= HTMLMediaElement.HAVE_METADATA) { try { audio.currentTime = seconds; } catch { pendingSeek.current = seconds; } }
    else pendingSeek.current = seconds;
    usePlayer.getState().setProgress(seconds, effectiveDuration(audio));
  };

  /** The listener chose a place in this file: on the bar, the lock screen or a headset. */
  const seekLocal = (seconds: number, fast = false) => {
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(seconds)) return;
    const duration = effectiveDuration(audio);
    const position = Math.max(0, duration > 0 ? Math.min(duration, seconds) : seconds);
    usePlayer.getState().forgetPause();
    // A file that is still loading gets the place that waits for it; the element would lose this one.
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      pendingSeek.current = position;
      usePlayer.getState().setProgress(position, duration);
      usePlayer.getState().consumeStartAt();
    } else if (fast && typeof audio.fastSeek === 'function') audio.fastSeek(position);
    else audio.currentTime = position;
    listeningProgress.moved(usePlayer.getState().current, position, duration);
  };

  // Everything that means "jump a bit" for a book and "other track" for music.
  const skip = (secs: number) => {
    if (!tvCast) { skipSeconds(secs); return; }
    if (!tvCanSeek) return;
    const next = Math.max(0, Math.min(castDuration() || Infinity, castPosition() + secs));
    setTvState(s => s ? { ...s, currentTime: next } : s);
    controlActiveCast(tvCast, 'seek', next).catch(() => {});
  };
  const isLongform = () => { const kind = usePlayer.getState().current?.kind; return kind === 'audiobook' || kind === 'podcast'; };
  const headsetNext = () => { if (isLongform()) skip(30); else nextTrack(); };
  const headsetPrevious = () => { if (isLongform()) skip(-15); else previousTrack(); };

  const retryLocalPlayback = () => {
    const audio = audioRef.current;
    const state = usePlayer.getState();
    if (!audio || !state.current) return;
    clearRetryTimer();
    retryCount.current = 0;
    interrupted.current = 0;
    downloadStalled.current = false;
    pendingSeek.current = recoveryPosition(audio);
    setPlaybackError(null);
    setPhase('loading');
    state.setPlaying(true);
    audio.load();
    requestPlay(audio);
  };

  // Playback that broke off with the connection continues when it returns.
  useEffect(() => {
    const online = () => { if (interrupted.current && Date.now() - interrupted.current < AUTO_CONTINUE_MS && !activeCastRef.current) retryLocalPlayback(); };
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, []);

  // The sleep timer pauses local audio itself; a TV has to be told.
  useEffect(() => {
    if (!tvCast) return;
    setSleepRemoteStop(() => { controlActiveCast(tvCast, 'pause').catch(() => {}); });
    return () => setSleepRemoteStop(null);
  }, [tvCast]);

  useEffect(() => {
    activeDeckRef.current = activeDeck;
    audioRef.current = deck(activeDeck);
  }, [activeDeck]);

  // The server preference follows the signed-in account. The persisted player
  // session remains an account-scoped offline fallback until this request
  // returns, so a network outage does not silently reset the choice.
  useEffect(() => {
    if (!userId) return;
    let alive = true;
    const revision = normalizationPreferenceRevision.current;
    api.settings.get().then(settings => {
      if (!alive || useAuth.getState().user?.id !== userId || normalizationPreferenceRevision.current !== revision) return;
      usePlayer.getState().setNormalizationEnabled(settings?.preferences?.musicLoudnessNormalization === true);
    }).catch(() => {});
    return () => { alive = false; };
  }, [userId]);

  useEffect(() => {
    const a = audioRef.current; if (!a || !p.current) return;
    // Compare resolved URLs: a.src reflects the ABSOLUTE url while streamUrl is
    // relative, so a raw comparison mismatches every run and the re-set src +
    // load() resets playback to 0:00 on every pause/resume.
    const src = new URL(p.current.streamUrl, location.origin).href;
    const selectionChanged = lastSelection.current !== p.selectionId;
    if (selectionChanged) {
      lastSelection.current = p.selectionId;
      pendingSeek.current = Math.max(0, p.current.startAt || 0);
      retryCount.current = 0;
      interrupted.current = 0;
      downloadStalled.current = false;
      sounded.current = false;
      lastErrorSelection.current = -1;
      setPlaybackError(null);
      setPhase('loading');
      setBufferedFraction(0);
    }
    if (a.src !== src) {
      a.src = src;
      a.load();
    } else if (selectionChanged && a.readyState >= HTMLMediaElement.HAVE_METADATA) {
      try { a.currentTime = Math.min(pendingSeek.current || 0, effectiveDuration(a) || Number.MAX_SAFE_INTEGER); } catch { /* seek waits for metadata */ }
      pendingSeek.current = null;
      usePlayer.getState().consumeStartAt();
    }
    // The TV keeps its own place, so its time does not count as a pause here.
    if (tvCast || castBusy) { a.pause(); usePlayer.getState().forgetPause(); return; }
    if (p.playing) requestPlay(a);
    else {
      a.pause();
      if (!playbackError && a.readyState >= HTMLMediaElement.HAVE_METADATA) setPhase('paused');
    }
  }, [p.current?.streamUrl, p.selectionId, p.playing, tvCast, castBusy, activeDeck]);

  // Keep one inactive deck buffered with the exact item next() will consume.
  // It is promoted only after HAVE_FUTURE_DATA and an index/URL recheck; all
  // other cases retain the existing single-deck load path.
  useEffect(() => {
    const state = usePlayer.getState();
    const standbyDeck: 0 | 1 = activeDeck === 0 ? 1 : 0;
    const standby = deck(standbyDeck);
    if (!standby) return;
    const nextIndex = nextQueueIndex(
      state.queue.length,
      state.index,
      state.shuffle && state.current?.kind === 'music',
      state.shuffleRemaining,
      state.current?.kind === 'music' ? state.repeat : 'off',
    );
    const target = nextIndex == null ? null : state.queue[nextIndex];
    const src = target?.kind === 'music' ? new URL(target.streamUrl, location.origin).href : '';
    const existing = preloadedTrackRef.current;
    const connection = (navigator as any).connection;
    const constrainedNetwork = navigator.onLine === false || connection?.saveData === true
      || connection?.effectiveType === 'slow-2g' || connection?.effectiveType === '2g';

    if (tvCast || castBusy || constrainedNetwork || !target || !src || !state.playing) {
      if (!state.playing && existing?.deck === standbyDeck && existing.src === src) return;
      if (standby.src) {
        standby.pause();
        standby.removeAttribute('src');
        standby.load();
      }
      preloadedTrackRef.current = null;
      return;
    }
    if (standby.src !== src) {
      standby.pause();
      standby.src = src;
      standby.preload = 'auto';
      standby.load();
    }
    preloadedTrackRef.current = { deck: standbyDeck, index: nextIndex!, src, track: target };
    applyAudioOutput(standby, target);
  }, [activeDeck, p.current?.streamUrl, p.index, p.queue, p.shuffle, p.shuffleRemaining, p.repeat, p.playing, tvCast, castBusy]);

  useEffect(() => {
    for (const [audio, track] of [[audioRef.current, p.current], [deck(activeDeck === 0 ? 1 : 0), preloadedTrackRef.current?.track]] as const) {
      if (audio) {
        applyAudioOutput(audio, track);
        const rate = p.current?.kind === 'music' ? 1 : p.playbackRate;
        audio.defaultPlaybackRate = rate;
        audio.playbackRate = rate;
        if ('preservesPitch' in audio) audio.preservesPitch = true;
        if ('mozPreservesPitch' in audio) (audio as any).mozPreservesPitch = true;
        if ('webkitPreservesPitch' in audio) (audio as any).webkitPreservesPitch = true;
      }
    }
  }, [p.volume, p.muted, p.playbackRate, p.normalizationEnabled, p.shuffle, p.current?.kind, p.selectionId, activeDeck, webAudioFailed]);

  useEffect(() => () => {
    clearRetryTimer();
    for (const audio of [audioDeckARef.current, audioDeckBRef.current]) audio?.pause();
    const graph = audioGraphRef.current;
    audioGraphRef.current = null;
    if (graph) void graph.context.close().catch(() => {});
  }, []);
  useEffect(() => () => {
    castLoadTokenRef.current += 1;
    const device = activeCastRef.current;
    const controllerGeneration = activeCastGenerationRef.current;
    activeCastGenerationRef.current = null;
    if (device && controllerGeneration) api.cast.control(device.ip, 'quit', undefined, controllerGeneration).catch(() => {});
  }, []);
  useEffect(() => {
    const stopPrivateMedia = () => {
      audioDeckARef.current?.pause();
      audioDeckBRef.current?.pause();
      castLoadTokenRef.current += 1;
      const device = activeCastRef.current;
      const controllerGeneration = activeCastGenerationRef.current;
      activeCastGenerationRef.current = null;
      if (device && controllerGeneration) api.cast.control(device.ip, 'quit', undefined, controllerGeneration).catch(() => {});
    };
    window.addEventListener('aerie:stop-private-media', stopPrivateMedia);
    return () => window.removeEventListener('aerie:stop-private-media', stopPrivateMedia);
  }, []);

  const speakersAllowed = useSpeakers(state => state.allowed);
  const speakerRooms = useSpeakers(state => state.state?.rooms) || [];
  const [speakerBusy, setSpeakerBusy] = useState(false);
  // Back closes this list first, not the full screen player under it.
  useBackToClose(castOpen, () => setCastOpen(false));
  useEffect(() => { if (castOpen) void useSpeakers.getState().refresh(); }, [castOpen]);

  // Hands the whole queue to the room speakers: the server plays it from here
  // on (also with this app closed) and the speaker bar takes over the controls.
  const sendToRooms = async (roomIds: string[]) => {
    const state = usePlayer.getState();
    const current = state.current;
    if (!current || !roomIds.length) return;
    const order = state.shuffle && current.kind === 'music' ? [state.index, ...state.shuffleRemaining] : state.queue.map((_, i) => i);
    const start = state.shuffle && current.kind === 'music' ? 0 : state.index;
    const tracks: SpeakerTrack[] = [];
    let index = 0;
    order.forEach((queueIndex, position) => {
      const track = state.queue[queueIndex] && speakerTrack(state.queue[queueIndex]);
      if (!track) return;
      if (position === start) index = tracks.length;
      tracks.push(track);
    });
    if (!speakerTrack(current) || !tracks.length) { toast('Not available on speakers', 'error', 'Only library music can play on the room speakers.'); return; }
    setSpeakerBusy(true);
    try {
      const position = tvCast ? castPosition() : (audioRef.current?.currentTime || state.currentTime || 0);
      await speakersApi.play(roomIds, tracks, index, position, current.kind === 'music' ? state.repeat : 'off');
      setCastOpen(false);
      if (tvCast) stopCasting(false);
      audioRef.current?.pause();
      state.clear();
      await useSpeakers.getState().refresh();
      const names = speakerRooms.filter(room => roomIds.includes(room.id)).map(room => room.name).join(' + ');
      toast(`Playing in ${names || 'your rooms'}`, 'success', current.title);
    } catch (e: any) {
      toast('Speakers could not start', 'error', speakerErrorText(e));
    } finally { setSpeakerBusy(false); }
  };

  useEffect(() => {
    if (!castOpen) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    castDialogRef.current?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); setCastOpen(false); return; }
      if (event.key !== 'Tab' || !castDialogRef.current) return;
      const focusable = Array.from(castDialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'));
      if (!focusable.length) return;
      const first = focusable[0], last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === castDialogRef.current || !castDialogRef.current.contains(active))) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && (active === last || !castDialogRef.current.contains(active))) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener('keydown', keydown);
    return () => { window.removeEventListener('keydown', keydown); previousFocus?.focus(); };
  }, [castOpen]);

  // Send the place in a book every 15 s, when the tab is hidden and when the
  // player closes (pausing flushes too). What counts as a place is decided by
  // lib/listening-progress: only what was really heard, here or on the TV.
  useEffect(() => {
    const flush = () => { void listeningProgress.flush(); };
    const hidden = () => { if (document.visibilityState === 'hidden') flush(); };
    const timer = setInterval(flush, 15000);
    document.addEventListener('visibilitychange', hidden);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', hidden); flush(); };
  }, []);

  // Continuing after a break: another device may have moved on in this book.
  useEffect(() => {
    const track = usePlayer.getState().current;
    if (!p.playing || tvCast || track?.kind !== 'audiobook' || !listeningProgress.shouldCheck(track)) return;
    const selection = p.selectionId;
    let alive = true;
    api.books.item(bookIdOf(track.id)).then(book => {
      const now = usePlayer.getState();
      if (!alive || now.selectionId !== selection || !now.current) return;
      const local = pendingSeek.current ?? audioRef.current?.currentTime ?? now.currentTime;
      const latest = book.currentTimeSec || 0;
      if (!listeningProgress.movedElsewhere(now.current, local, latest)) return;
      pendingSeek.current = null;
      if (seekInBook(latest)) toast('Continuing where you were', 'info', 'You listened further on another device.');
    }).catch(() => { /* offline: the place on this device is the best we have */ });
    return () => { alive = false; };
  }, [p.playing, p.selectionId, tvCast]);

  // Listening history. Each beat carries the seconds actually played since the
  // previous one (`playedSec`), so paused time is never credited as listening —
  // and neither is load/buffer/seek time, which over-credited short tracks when
  // this was wall-clock time since play was pressed.
  useEffect(() => {
    const cur = p.current;
    const a = audioRef.current;
    if (!cur || !a) return;
    const longform = cur.kind === 'audiobook' || cur.kind === 'podcast';
    let lastPosition = workPosition(cur, a.currentTime || 0);
    const clock = listenRef.current;
    const hold = () => { if (clock.since) { clock.ms += performance.now() - clock.since; clock.since = 0; } };
    const run = () => { if (!clock.since && !a.paused && !a.ended && !a.seeking && a.readyState >= 3) clock.since = performance.now(); };
    const send = (flush = false) => {
      const st = usePlayer.getState();
      if (flush) { hold(); if (!clock.open) return; clock.open = false; }
      else {
        if (!st.playing || a.paused) return;
        clock.open = true;
        if (clock.since) { const now = performance.now(); clock.ms += now - clock.since; clock.since = now; }
      }
      // Whole seconds only; the remainder rides along to the next beat so nothing is rounded up.
      const heard = Math.floor(clock.ms / 1000);
      clock.ms -= heard * 1000;
      const playedSec = Math.min(60, heard);
      const d = a.duration && isFinite(a.duration) && a.duration > 0 ? a.duration : (cur.durationSec || st.duration || 0);
      // After a track change the element already belongs to the next track.
      const same = usePlayer.getState().current === cur;
      if (same) lastPosition = workPosition(cur, a.currentTime || st.currentTime || 0);
      else lastPosition += playedSec;
      api.history.beat({
        kind: longform ? cur.kind : 'music',
        itemId: longform ? (cur.cast?.itemId || cur.id.split(':')[0]) : cur.id,
        title: (longform && cur.workTitle) || cur.title, subtitle: cur.subtitle, imageUrl: cur.artUrl,
        positionSec: lastPosition, durationSec: workDuration(cur, same ? d : (cur.durationSec || 0)),
        playedSec,
      }).catch(() => {});
    };
    const beat = () => send();
    const flush = () => send(true);
    a.addEventListener('play', beat);
    a.addEventListener('pause', flush);
    const holds = ['waiting', 'seeking', 'ended', 'emptied'], runs = ['playing', 'seeked'];
    for (const name of holds) a.addEventListener(name, hold);
    for (const name of runs) a.addEventListener(name, run);
    run(); // already audible when this effect (re)attaches
    const t = p.playing ? setInterval(beat, 20000) : null;
    if (p.playing) beat();
    return () => {
      if (t) clearInterval(t);
      a.removeEventListener('play', beat); a.removeEventListener('pause', flush);
      for (const name of holds) a.removeEventListener(name, hold);
      for (const name of runs) a.removeEventListener(name, run);
      flush();
    };
  }, [p.current, p.playing]);

  // OS media controls (lock screen / notification badge on phones).
  useEffect(() => {
    if (!('mediaSession' in navigator) || !p.current) return;
    const abs = (u?: string) => u ? new URL(u, location.origin).href : undefined;
    const art = abs(p.current.artUrl);
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: p.current.title,
        artist: p.current.subtitle || '',
        album: p.current.kind === 'audiobook' ? 'Audiobook' : p.current.kind === 'podcast' ? 'Podcast' : 'Aerie',
        artwork: art ? [96, 192, 256, 384, 512].map(s => ({ src: art, sizes: `${s}x${s}` })) : [],
      });
    }
    const setAction = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported by this browser */ }
    };
    setAction('play', () => {
      if (tvCast) {
        setTvState(state => state ? { ...state, playerState: 'PLAYING' } : state);
        controlActiveCast(tvCast, 'play').catch(() => {});
        return;
      }
      const audio = audioRef.current;
      if (audio?.error || interrupted.current) { retryLocalPlayback(); return; } // a broken stream needs a reload, play() alone cannot revive it
      usePlayer.getState().setPlaying(true);
      if (audio) requestPlay(audio);
    });
    setAction('pause', () => {
      if (tvCast) {
        setTvState(state => state ? { ...state, playerState: 'PAUSED' } : state);
        controlActiveCast(tvCast, 'pause').catch(() => {});
        return;
      }
      usePlayer.getState().setPlaying(false); audioRef.current?.pause();
    });
    const state = usePlayer.getState();
    const canAdvance = canAdvanceQueue(state.queue.length, state.index, state.shuffle && state.current?.kind === 'music', state.shuffleRemaining.length, state.current?.kind === 'music' ? state.repeat : 'off');
    setAction('nexttrack', canAdvance || isLongform() ? headsetNext : null);
    setAction('previoustrack', headsetPrevious);
    // Audiobooks/podcasts: skip 15s/30s instead of track change.
    const skippable = p.current.kind !== 'music';
    setAction('seekbackward', skippable ? (d) => {
      skip(-(d.seekOffset || 15));
    } : null);
    setAction('seekforward', skippable ? (d) => {
      skip(d.seekOffset || 30);
    } : null);
    setAction('seekto', (d) => {
      if (tvCast) {
        if (!tvCanSeek || d.seekTime == null) return;
        const position = Math.max(0, Math.min(castDuration() || d.seekTime, d.seekTime));
        setTvState(state => state ? { ...state, currentTime: position } : state);
        controlActiveCast(tvCast, 'seek', position).catch(() => {});
        return;
      }
      if (d.seekTime != null) seekLocal(d.seekTime, d.fastSeek);
    });
    return () => {
      for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekbackward', 'seekforward', 'seekto'] as MediaSessionAction[]) setAction(action, null);
      try { navigator.mediaSession.metadata = null; } catch { /* */ }
    };
  }, [p.current?.id, p.current?.streamUrl, p.queue.length, p.index, p.shuffle, p.shuffleRemaining.length, p.repeat, p.selectionId, tvCast?.ip, tvCanSeek, tvState?.currentTime, tvState?.duration]);

  // ---- Native Android app bridge (Aerie Android WebView wrapper) ----
  // A WebView never surfaces web audio to the OS, so the wrapper injects
  // window.CloudBoxNative (legacy bridge name — never rename; installed apps
  // inject it under exactly that name): we report now-playing state to it (it runs a real
  // MediaSession + notification) and it calls window.__cbMediaControl back for
  // notification / lock-screen / headset taps.
  const native = (window as any).CloudBoxNative;
  useEffect(() => {
    if (!native) return;
    (window as any).__cbMediaControl = (action: string, value?: number) => {
      const st = usePlayer.getState();
      const a = audioRef.current;
      if (action === 'play' && tvCast) { setTvState(state => state ? { ...state, playerState: 'PLAYING' } : state); controlActiveCast(tvCast, 'play').catch(() => {}); }
      else if (action === 'pause' && tvCast) { setTvState(state => state ? { ...state, playerState: 'PAUSED' } : state); controlActiveCast(tvCast, 'pause').catch(() => {}); }
      else if (action === 'play' && (a?.error || interrupted.current)) retryLocalPlayback();
      else if (action === 'play') { st.setPlaying(true); if (a) requestPlay(a); }
      else if (action === 'pause') { st.setPlaying(false); a?.pause(); }
      else if (action === 'next') headsetNext();
      else if (action === 'prev') headsetPrevious();
      else if (action === 'seek' && tvCast && tvCanSeek && value != null && isFinite(value)) controlActiveCast(tvCast, 'seek', value).catch(() => {});
      else if (action === 'seek' && !tvCast && value != null) seekLocal(value);
      // Android home-screen widget: tapping its artwork/title opens Now Playing.
      else if (action === 'expand') setExpanded(true);
    };
    return () => { delete (window as any).__cbMediaControl; };
  }, [tvCast?.ip, tvCanSeek, tvState?.currentTime]);

  // Layout unmounts this component the moment the queue is cleared, so the
  // mediaState effect never re-runs with cur=null — stop the native session on
  // unmount, and on page unload (reload/navigation kills the audio engine).
  useEffect(() => {
    if (!native?.mediaStop) return;
    const stop = () => { try { native.mediaStop(); } catch { /* */ } };
    window.addEventListener('pagehide', stop);
    return () => { window.removeEventListener('pagehide', stop); stop(); };
  }, []);

  useEffect(() => {
    if (!native?.mediaState) return;
    const cur = p.current;
    if (!cur) { try { native.mediaStop(); } catch { /* */ } return; }
    const abs = (u?: string) => u ? new URL(u, location.origin).href : '';
    const a = audioRef.current;
    // Element duration, not p.duration — the store still holds the previous
    // track's duration when the current track just changed.
    const durSec = a && isFinite(a.duration) && a.duration > 0 ? a.duration : (cur.durationSec || 0);
    try {
      native.mediaState(JSON.stringify({
        title: cur.title,
        artist: cur.subtitle || (cur.kind === 'audiobook' ? 'Audiobook' : cur.kind === 'podcast' ? 'Podcast' : 'Aerie'),
        artUrl: abs(cur.artUrl),
        playing: tvCast ? tvState?.playerState !== 'PAUSED' && tvState?.playerState !== 'IDLE' : p.playing,
        position: Math.round((tvCast ? castPosition() : (a?.currentTime || 0)) * 1000),
        duration: Math.round((tvCast ? castDuration() : durSec) * 1000),
        hasQueue: p.queue.length > 1,
        // Lets the native widget pick 15/30 s skip (audiobook/podcast) vs prev/next.
        kind: cur.kind,
      }));
    } catch { /* bridge call failed — native side gone */ }
  }, [p.current, p.playing, p.queue.length, tvCast?.ip, tvState?.playerState, tvState?.currentTime, tvState?.duration]);

  // Periodic position sync so the notification seek bar stays honest.
  useEffect(() => {
    if (!native?.mediaPosition || (!p.playing && !tvCast)) return;
    const t = setInterval(() => {
      const a = audioRef.current; const cur = usePlayer.getState().current;
      if (!a || !cur) return;
      const dur = a.duration && isFinite(a.duration) ? a.duration : (cur.durationSec || 0);
      try {
        native.mediaPosition(
          Math.round((tvCast ? castPosition() : a.currentTime) * 1000),
          Math.round((tvCast ? castDuration() : dur) * 1000),
        );
      } catch { /* */ }
    }, 5000);
    return () => clearInterval(t);
  }, [p.playing, tvCast?.ip, tvState?.currentTime, tvState?.duration]);

  // Keep OS play/pause state + scrubber position in sync (the media badge).
  useEffect(() => {
    if ('mediaSession' in navigator) {
      const remotePlaying = !!tvCast && tvState?.playerState !== 'PAUSED' && tvState?.playerState !== 'IDLE';
      navigator.mediaSession.playbackState = p.playing || remotePlaying ? 'playing' : 'paused';
    }
    return () => { if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'none'; };
  }, [p.playing, tvCast?.ip, tvState?.playerState]);
  useEffect(() => {
    if (!('mediaSession' in navigator) || !('setPositionState' in navigator.mediaSession)) return;
    const duration = tvCast ? castDuration() : p.duration;
    const currentTime = tvCast ? castPosition() : p.currentTime;
    if (duration > 0 && isFinite(duration)) {
      try {
        navigator.mediaSession.setPositionState({
          duration,
          position: Math.max(0, Math.min(currentTime, duration)),
          playbackRate: tvCast ? 1 : (audioRef.current?.playbackRate || 1),
        });
      } catch { /* */ }
    }
  }, [p.currentTime, p.duration, tvCast?.ip, tvState?.currentTime, tvState?.duration]);

  // Device discovery is done by the server and the native app, never by the
  // browser, so it also works in plain HTTP LAN sessions. Only tracks carrying
  // trusted backend identifiers expose Cast; downloaded/generated/local-file
  // audio deliberately does not.
  useEffect(() => {
    if (!p.current?.cast) { setCastDevices([]); return; }
    const find = () => { api.cast.devices().then(d => setCastDevices(d || [])).catch(() => {}); };
    find();
    window.addEventListener(CAST_DEVICES_CHANGED, find);
    return () => window.removeEventListener(CAST_DEVICES_CHANGED, find);
  }, [p.current?.cast?.source]);

  const refreshCastDevices = () => {
    setCastSearching(true);
    api.cast.devices(true).then(d => setCastDevices(d || []))
      .catch(() => toast('Could not look for devices', 'error', 'Try again in a moment.'))
      .finally(() => setCastSearching(false));
  };

  const castPosition = () => (tvState?.currentTime || 0) + tvOffset.current;
  const castDuration = () => {
    const d = tvState?.duration || 0;
    return d > 0 ? d + tvOffset.current : (usePlayer.getState().current?.durationSec || 0);
  };

  const beginCast = async (device: CastDevice, track: Track, positionSec: number) => {
    if (!track.cast) return;
    const requestToken = ++castLoadTokenRef.current;
    const loadLease = beginCastLoad(device.ip);
    setCastOpen(false);
    setCastBusy(true);
    const previous = tvCast;
    const previousControllerGeneration = activeCastGenerationRef.current;
    audioRef.current?.pause();
    usePlayer.getState().setPlaying(false);
    try {
      const result = await api.cast.playAudio(device.ip, track.cast, Math.max(0, positionSec || 0), loadLease.controllerGeneration);
      if (result.controllerGeneration !== loadLease.controllerGeneration) throw new Error('cast_generation_mismatch');
      if (requestToken !== castLoadTokenRef.current || !ownsCastLoad(loadLease)) {
        releaseCastLoad(loadLease);
        api.cast.control(device.ip, 'quit', undefined, loadLease.controllerGeneration).catch(() => {});
        return;
      }
      releaseCastLoad(loadLease);
      if (previous && previous.ip !== device.ip && previousControllerGeneration) {
        api.cast.control(previous.ip, 'quit', undefined, previousControllerGeneration).catch(() => {});
      }
      activeCastGenerationRef.current = result.controllerGeneration;
      tvOffset.current = result.offset || 0;
      setTvCanSeek(result.canSeek !== false);
      setTvState({ active: true, playerState: 'BUFFERING', currentTime: Math.max(0, positionSec - (result.offset || 0)), duration: track.durationSec });
      setTvCast(device);
      lastTvPosition.current = Math.max(0, positionSec || 0);
      tvGone.current = 0;
      toast(`Casting to ${device.name}`, 'success', track.title);
    } catch (e: any) {
      const owned = releaseCastLoad(loadLease);
      api.cast.control(device.ip, 'quit', undefined, loadLease.controllerGeneration).catch(() => {});
      if (requestToken !== castLoadTokenRef.current || !owned) return;
      // Never leave the UI claiming that the newly selected queue item is on a
      // receiver that is actually still playing the old item. Fall back to the
      // requested track locally and close any previous Aerie Cast session.
      if (previous && previousControllerGeneration) {
        api.cast.control(previous.ip, 'quit', undefined, previousControllerGeneration).catch(() => {});
      }
      activeCastGenerationRef.current = null;
      setTvCast(null); setTvState(null);
      tvOffset.current = 0;
      const audio = audioRef.current;
      const requestedUrl = new URL(track.streamUrl, location.origin).href;
      if (audio?.src === requestedUrl && positionSec > 0) {
        try { audio.currentTime = positionSec; } catch { /* metadata may still be loading */ }
      }
      const state = usePlayer.getState();
      state.setProgress(positionSec, track.durationSec || effectiveDuration(audio));
      state.setPlaying(true);
      toast('Cast failed', 'error', castErrorText(e, device.name));
    } finally {
      releaseCastLoad(loadLease);
      if (requestToken === castLoadTokenRef.current) setCastBusy(false);
    }
  };

  const castQueueTrack = (device: CastDevice, index: number) => {
    const st = usePlayer.getState();
    const track = st.queue[index];
    if (!track?.cast) return false;
    st.playAt(index);
    void beginCast(device, track, 0);
    return true;
  };

  const nextTrack = (finished = false) => {
    if (!tvCast) { localNext(); return; }
    const st = usePlayer.getState();
    if (finished && st.current?.kind === 'music' && st.repeat === 'one') {
      void beginCast(tvCast, st.current, 0);
      return;
    }
    const previousSelection = st.selectionId;
    st.next();
    const next = usePlayer.getState();
    if (next.selectionId !== previousSelection && next.current?.cast) {
      void beginCast(tvCast, next.current, 0);
      return;
    }
    controlActiveCast(tvCast, 'quit').catch(() => {});
    activeCastGenerationRef.current = null;
    setTvCast(null); setTvState(null);
  };

  const previousTrack = () => {
    if (!tvCast) { localPrevious(); return; }
    if (castPosition() > 3 && tvCanSeek) {
      setTvState(s => s ? { ...s, currentTime: 0 } : s);
      controlActiveCast(tvCast, 'seek', 0).catch(() => {});
      return;
    }
    const state = usePlayer.getState();
    const previousSelection = state.selectionId;
    state.prev();
    const previous = usePlayer.getState();
    if (previous.selectionId !== previousSelection && previous.current?.cast) {
      void beginCast(tvCast, previous.current, 0);
      return;
    }
    if (previous.current?.cast) void beginCast(tvCast, previous.current, 0);
  };

  const togglePlayback = () => {
    if (!tvCast) { p.toggle(); return; }
    const paused = tvState?.playerState === 'PAUSED';
    const action = paused ? 'play' : 'pause';
    setTvState(s => s ? { ...s, playerState: paused ? 'PLAYING' : 'PAUSED' } : s);
    controlActiveCast(tvCast, action).catch(() => {});
  };

  const stopCasting = (resumeLocally = true) => {
    if (!tvCast) return;
    castLoadTokenRef.current += 1;
    const resumeAt = castPosition();
    controlActiveCast(tvCast, 'quit').catch(() => {});
    activeCastGenerationRef.current = null;
    setTvCast(null); setTvState(null);
    tvOffset.current = 0;
    if (resumeLocally) setTimeout(() => {
      const a = audioRef.current;
      if (a && resumeAt > 0) { try { a.currentTime = resumeAt; } catch { /* metadata may still be loading */ } }
      usePlayer.getState().setPlaying(true);
    }, 0);
  };
  // Audiobooks are saved as a real file by the device's download manager: it
  // shows progress, survives a locked screen and resumes, which a browser-cache
  // copy of a several-hundred-MB book cannot. Inside the Android app the
  // navigation is handed to the system browser, which performs the download.
  const saveBookFile = async (bookId: string) => {
    if (bookLinkBusy.current) return;
    bookLinkBusy.current = true;
    try {
      const link = await api.books.downloadLink(bookId);
      const url = new URL(link.url, window.location.origin).toString();
      if ((window as any).CloudBoxNative) window.location.assign(url);
      else {
        const anchor = document.createElement('a');
        anchor.href = url; anchor.download = link.filename; anchor.rel = 'noopener';
        document.body.appendChild(anchor); anchor.click(); anchor.remove();
      }
      const size = link.sizeBytes > 0 ? `${link.combined ? 'about ' : ''}${Math.max(1, Math.round(link.sizeBytes / 1048576))} MB` : '';
      toast('Download started', 'success', [link.combined ? `${link.files} files joined into one MP3` : '', size, 'see your downloads'].filter(Boolean).join(' · '));
    } catch (e: any) {
      if (e?.message === 'book_too_big') toast('Too big to download', 'error', 'This book is larger than 4 GB. You can still listen to it here.');
      else toast('Download failed', 'error', e?.message);
    }
    finally { bookLinkBusy.current = false; }
  };
  const savingTrack = useRef<Track | null>(null);
  const saveCurrent = async () => {
    const cur = p.current; if (!cur) return;
    const bookId = bookFileId(cur);
    if (bookId) { await saveBookFile(bookId); return; }
    if (savingTrack.current) {
      const same = savingTrack.current.id === cur.id;
      toast(same ? `Downloading, ${downloadPct || 0}% done` : 'Another download is still running', 'info', same ? cur.title : `${savingTrack.current.title}, ${downloadPct || 0}% done. Try again when it is finished.`);
      return;
    }
    if (downloads.has(cur.id)) { toast('Already downloaded', 'info', cur.title); return; }
    savingTrack.current = cur;
    setDownloadPct(0);
    toast('Downloading for offline', 'info', cur.title);
    try {
      await downloads.save({ id: cur.id, url: cur.streamUrl, title: cur.title, subtitle: cur.subtitle, artUrl: cur.artUrl, kind: cur.kind }, n => setDownloadPct(n < 0 ? 0 : Math.round(n * 100)));
      toast('Saved for offline', 'success', cur.title);
    } catch (e: any) { toast('Download failed', 'error', e?.message); } finally { savingTrack.current = null; setDownloadPct(null); }
  };

  // Keep the player bar in sync with the receiver, persist audiobook progress,
  // and advance album/book queues when the TV finishes the current file.
  useEffect(() => {
    if (!tvCast || castBusy) return;
    const deviceIp = tvCast.ip;
    const controllerGeneration = activeCastGenerationRef.current;
    if (!controllerGeneration) return;
    let lastReport = 0;
    let cancelled = false;
    let inFlight = false;
    const isCurrentSession = () => !cancelled
      && activeCastRef.current?.ip === deviceIp
      && activeCastGenerationRef.current === controllerGeneration;
    const persistProgress = (s: CastState, completed = false) => {
      const cur = usePlayer.getState().current;
      if (!cur) return;
      const localDurationSec = castTotalSeconds(s.duration, tvOffset.current, (cur.durationSec || 0) * 1e7);
      const reportedPosition = (s.currentTime || 0) + tvOffset.current;
      const localPositionSec = completed && localDurationSec > 0 ? localDurationSec : reportedPosition;
      // Keep account-scoped resume state current while playback is remote. If
      // the tab reloads or Cast drops, the local player resumes where the TV was.
      usePlayer.getState().setProgress(localPositionSec, localDurationSec);
      const positionSec = workPosition(cur, localPositionSec);
      const durationSec = workDuration(cur, localDurationSec);
      listeningProgress.heard(cur, localPositionSec, localDurationSec);
      void listeningProgress.flush();
      // Same identity as local playback: one History row per book, under its own title.
      const longform = cur.kind === 'audiobook' || cur.kind === 'podcast';
      api.history.beat({
        kind: cur.kind, itemId: longform ? (cur.cast?.itemId || cur.id.split(':')[0]) : cur.id,
        title: (longform && cur.workTitle) || cur.title, subtitle: cur.subtitle,
        imageUrl: cur.artUrl, positionSec, durationSec,
      }).catch(() => {});
    };
    const poll = () => {
      if (inFlight || !isCurrentSession()) return;
      inFlight = true;
      api.cast.status(deviceIp, controllerGeneration).then(s => {
        // Status requests can take longer than the polling interval. A response
        // from track A must never clear or overwrite a newer track B session.
        if (!isCurrentSession()) return;
        if (s?.active && s.playerState === 'IDLE' && s.idleReason === 'FINISHED') {
          persistProgress(s, true);
          activeCastGenerationRef.current = null;
          nextTrack(true);
          return;
        }
        if (s?.active && s.playerState === 'IDLE' && s.idleReason) {
          // Stopped with the remote, by voice, or by somebody else.
          if (s.currentTime) { lastTvPosition.current = s.currentTime + tvOffset.current; persistProgress(s); }
          activeCastGenerationRef.current = null;
          setTvCast(null); setTvState(null);
          moveLocalTo(lastTvPosition.current);
          toast('Casting ended', 'info');
          return;
        }
        if (!s?.active) {
          if (++tvGone.current >= 3) {
            setTvCast(null); setTvState(null);
            activeCastGenerationRef.current = null;
            moveLocalTo(lastTvPosition.current);
            toast('Casting ended', 'info');
          }
          return;
        }
        tvGone.current = 0;
        setTvState(s);
        lastTvPosition.current = (s.currentTime || 0) + tvOffset.current;
        if (s.playerState === 'PLAYING') listeningProgress.heard(usePlayer.getState().current, lastTvPosition.current, castTotalSeconds(s.duration, tvOffset.current, (usePlayer.getState().current?.durationSec || 0) * 1e7));
        if (Date.now() - lastReport < 15000) return;
        lastReport = Date.now();
        persistProgress(s);
      }).catch((error: any) => {
        if (!isCurrentSession()) return;
        if (++tvGone.current >= 3) {
          activeCastGenerationRef.current = null;
          setTvCast(null); setTvState(null);
          moveLocalTo(lastTvPosition.current);
          // Not always the device: Aerie itself may be out of reach, or somebody else took over.
          toast('Casting ended', 'error', String(error?.message).startsWith('cast_session_forbidden')
            ? castErrorText(error, tvCast.name) : `Aerie lost contact with ${tvCast.name}. Press Play to listen here.`);
        }
      }).finally(() => { inFlight = false; });
    };
    poll();
    const timer = setInterval(poll, 4000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [tvCast, castBusy, p.current?.id]);

  if (!p.current) return <audio ref={audioRef} data-aerie-player-engine="true" preload="none" />;

  // Streaming media often reports duration = Infinity (no Content-Length). Fall back
  // to the track's known durationSec so the scrubber + time display work.
  const effDur = () => effectiveDuration();
  const seek = (e: React.ChangeEvent<HTMLInputElement>) => {
    const dur = tvCast ? castDuration() : effDur(); if (!dur) return;
    const next = (Number(e.target.value) / 100) * dur;
    if (tvCast) {
      if (!tvCanSeek) return;
      setTvState(s => s ? { ...s, currentTime: next } : s);
      controlActiveCast(tvCast, 'seek', next).catch(() => {});
      return;
    }
    seekLocal(next);
  };
  const isBook = p.current.kind === 'audiobook' || p.current.kind === 'podcast';
  const shownTime = tvCast ? castPosition() : p.currentTime;
  const shownDuration = tvCast ? castDuration() : p.duration;
  const shownProgress = shownDuration > 0 ? Math.max(0, Math.min(1, shownTime / shownDuration)) : 0;
  const shownBuffered = tvCast ? shownProgress : Math.max(shownProgress, bufferedFraction);
  const rangeFill = railStyle(shownProgress * 100, shownBuffered * 100);
  const shownPlaying = tvCast ? tvState?.playerState !== 'PAUSED' && tvState?.playerState !== 'IDLE' : p.playing;
  const closePlayer = () => {
    if (tvCast) { listeningProgress.heard(p.current, castPosition(), castDuration()); stopCasting(false); }
    p.clear();
  };
  const statusText = tvCast
    ? `Casting to ${tvCast.name}`
    : playbackError
      ? playbackError
      : phase === 'buffering'
        ? 'Buffering…'
        : phase === 'loading'
          ? 'Loading…'
          : p.current.subtitle || (p.current.kind === 'music' ? 'Music' : p.current.kind === 'audiobook' ? 'Audiobook' : 'Podcast');
  const canNext = canAdvanceQueue(p.queue.length, p.index, p.shuffle && p.current.kind === 'music', p.shuffleRemaining.length, p.current.kind === 'music' ? p.repeat : 'off');
  const repeatLabel = p.repeat === 'off' ? 'Repeat off' : p.repeat === 'all' ? 'Repeat queue' : 'Repeat current track';
  const tentativeNormalization = resolveLoudnessNormalization(p.current, p.normalizationEnabled, p.shuffle, true);
  const normalization = resolveLoudnessNormalization(p.current, p.normalizationEnabled, p.shuffle,
    webAudioDeclared || tentativeNormalization.multiplier <= 1 || p.volume * tentativeNormalization.multiplier <= 1);
  const normalizationStatus = tvCast && p.normalizationEnabled
    ? 'Enabled for local playback; Cast receiver volume is unchanged.'
    : normalization.message;
  const toggleNormalization = () => {
    const state = usePlayer.getState();
    const previous = state.normalizationEnabled;
    const next = !previous;
    const accountId = useAuth.getState().user?.id;
    normalizationPreferenceRevision.current += 1;
    state.setNormalizationEnabled(next);
    const audio = audioRef.current;
    if (audio) {
      applyAudioOutput(audio, state.current);
      const graph = audioGraphRef.current;
      if (graph?.context.state === 'suspended') void graph.context.resume().catch(() => {});
    }
    api.settings.preferences({ musicLoudnessNormalization: next }).catch(() => {
      if (useAuth.getState().user?.id === accountId && usePlayer.getState().normalizationEnabled === next) {
        usePlayer.getState().setNormalizationEnabled(previous);
      }
      toast('Could not save loudness setting', 'error');
    });
  };

  const finishLocalTrack = (audio: HTMLAudioElement) => {
    const state = usePlayer.getState();
    if (sleepTimer.endsWith(state.current?.id)) {
      if (state.repeat !== 'one' || state.current?.kind !== 'music') state.next();
      else { audio.currentTime = 0; state.setProgress(0, effectiveDuration(audio)); }
      sleepTimer.finish();
      setPhase('paused');
      return;
    }
    if (shouldLoopCurrentTrack(state.current?.kind || '', state.repeat, state.queue.length)) {
      audio.currentTime = 0;
      state.setProgress(0, effectiveDuration(audio));
      state.setPlaying(true);
      requestPlay(audio);
      return;
    }
    if (promotePreloadedNext()) return;
    const selection = state.selectionId;
    state.next();
    if (usePlayer.getState().selectionId === selection) setPhase('paused');
  };

  const failPlayback = (audio: HTMLAudioElement) => {
    clearRetryTimer();
    const state = usePlayer.getState();
    const error = audio.error;
    // A lost connection is code 2; reloading while the server is still away reports code 4.
    if ((error?.code === 2 || retryCount.current > 0) && retryCount.current < RETRY_DELAYS_MS.length && state.playing && navigator.onLine !== false) {
      const delay = RETRY_DELAYS_MS[retryCount.current];
      retryCount.current += 1;
      pendingSeek.current = recoveryPosition(audio);
      setPhase('loading');
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        const now = usePlayer.getState();
        if (now.selectionId !== state.selectionId || !now.playing) return;
        audio.load();
        requestPlay(audio);
      }, delay);
      return;
    }
    const message = mediaErrorText(error);
    if (state.playing) interrupted.current = Date.now();
    sounded.current = false;
    state.setPlaying(false);
    setPlaybackError(message);
    setPhase('error');
    if (lastErrorSelection.current !== state.selectionId) {
      lastErrorSelection.current = state.selectionId;
      toast('Playback failed', 'error', message);
    }
  };

  /** Nothing to play and nothing coming in: load again at this place, and say so when that does not help either. */
  const recoverStall = (audio: HTMLAudioElement) => {
    setPhase('buffering');
    clearRetryTimer();
    const selection = usePlayer.getState().selectionId;
    retryTimer.current = setTimeout(() => {
      retryTimer.current = null;
      if (audioRef.current !== audio || usePlayer.getState().selectionId !== selection
        || !usePlayer.getState().playing || audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      if (!downloadStalled.current) return; // slow, but coming in again: loading anew would throw that away
      if (retryCount.current >= 1) {
        const message = navigator.onLine === false ? NO_INTERNET : 'The connection is too slow. Try again.';
        interrupted.current = Date.now();
        sounded.current = false;
        usePlayer.getState().setPlaying(false);
        setPlaybackError(message);
        setPhase('error');
        if (lastErrorSelection.current !== selection) {
          lastErrorSelection.current = selection;
          toast('Playback stalled', 'error', message);
        }
        return;
      }
      retryCount.current += 1;
      pendingSeek.current = recoveryPosition(audio);
      audio.load();
      requestPlay(audio);
    }, 10000);
  };

  const applyPendingPosition = (audio: HTMLAudioElement) => {
    const state = usePlayer.getState();
    const requested = pendingSeek.current ?? state.current?.startAt ?? 0;
    const duration = effectiveDuration(audio);
    if (requested > 0) {
      const target = duration > 0 ? Math.min(requested, Math.max(0, duration - 0.1)) : requested;
      try { audio.currentTime = target; } catch { /* seek waits for a playable range */ }
    }
    pendingSeek.current = null;
    state.setProgress(audio.currentTime || requested || 0, duration);
    state.consumeStartAt();
  };

  const renderAudioDeck = (deckIndex: 0 | 1) => (
    <audio ref={deckIndex === 0 ? audioDeckARef : audioDeckBRef}
      data-aerie-player-engine={activeDeck === deckIndex ? 'true' : undefined}
      data-aerie-player-preload={activeDeck !== deckIndex ? 'true' : undefined}
      preload={activeDeck === deckIndex ? 'metadata' : 'auto'}
      onTimeUpdate={(e) => {
        const el = e.currentTarget;
        // While a position waits to be applied the element is at 0: not a place, just a reload.
        if (audioRef.current !== el || pendingSeek.current != null) return;
        p.setProgress(el.currentTime, effectiveDuration(el));
        if (!el.paused && !el.seeking && !tvCast) listeningProgress.heard(usePlayer.getState().current, el.currentTime, effectiveDuration(el));
      }}
      onDurationChange={(e) => {
        if (audioRef.current === e.currentTarget && pendingSeek.current == null) p.setProgress(e.currentTarget.currentTime, effectiveDuration(e.currentTarget));
      }}
      onProgress={(e) => {
        if (audioRef.current !== e.currentTarget) return;
        downloadStalled.current = false;
        const audio = e.currentTarget;
        const duration = effectiveDuration(audio);
        if (!duration || !audio.buffered.length) return setBufferedFraction(0);
        let end = 0;
        for (let i = 0; i < audio.buffered.length; i += 1) end = Math.max(end, audio.buffered.end(i));
        setBufferedFraction(Math.max(0, Math.min(1, end / duration)));
      }}
      onEnded={(e) => { if (audioRef.current === e.currentTarget) finishLocalTrack(e.currentTarget); }}
      onLoadStart={(e) => { if (audioRef.current === e.currentTarget) { setPlaybackError(null); setPhase('loading'); } }}
      onLoadedMetadata={(e) => { if (audioRef.current !== e.currentTarget) return; applyPendingPosition(e.currentTarget); if (!usePlayer.getState().playing) setPhase('paused'); }}
      onPlay={(e) => {
        if (audioRef.current !== e.currentTarget) return;
        if (!e.currentTarget.paused) p.setPlaying(true);
        if (e.currentTarget.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) setPhase('loading');
      }}
      // Standby-deck events are ignored. In particular, pausing the old deck
      // during promotion must never flip the newly active track to paused.
      // These events arrive late: after a quick pause and play again, following an
      // old one keeps the player flipping between the two for ever.
      onPause={(e) => {
        if (audioRef.current !== e.currentTarget || !e.currentTarget.paused) return;
        const el = e.currentTarget;
        void listeningProgress.flush(); // pausing is when people close the tab
        if (!el.ended && !el.seeking && el.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA && usePlayer.getState().playing) p.setPlaying(false);
        // Only a stop somebody meant is a pause: not a failure, the end, a new track or the TV.
        if (sounded.current && !usePlayer.getState().playing && !el.ended && !tvCast && !castBusy) {
          sounded.current = false;
          usePlayer.getState().markPaused(pendingSeek.current ?? el.currentTime);
        }
        if (!playbackError && !el.ended) setPhase(usePlayer.getState().playing && el.readyState < HTMLMediaElement.HAVE_FUTURE_DATA ? 'buffering' : 'paused');
      }}
      onCanPlay={(e) => {
        if (audioRef.current !== e.currentTarget) return;
        clearRetryTimer();
        if (usePlayer.getState().playing && e.currentTarget.paused) requestPlay(e.currentTarget);
        else if (!usePlayer.getState().playing) setPhase('paused');
      }}
      onPlaying={(e) => {
        if (audioRef.current !== e.currentTarget) return;
        clearRetryTimer(); retryCount.current = 0; interrupted.current = 0; sounded.current = true; setPlaybackError(null); setPhase('playing'); if (!e.currentTarget.paused) p.setPlaying(true);
      }}
      onWaiting={(e) => {
        if (audioRef.current !== e.currentTarget || !usePlayer.getState().playing) return;
        if (downloadStalled.current) recoverStall(e.currentTarget);
        else setPhase('buffering');
      }}
      onStalled={(e) => {
        if (audioRef.current !== e.currentTarget || !usePlayer.getState().playing) return;
        downloadStalled.current = true;
        // Sound that is already here keeps playing; onWaiting takes over when it runs out.
        if (e.currentTarget.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) recoverStall(e.currentTarget);
      }}
      onError={(e) => { if (audioRef.current === e.currentTarget) failPlayback(e.currentTarget); }}
      onSeeked={(e) => {
        if (audioRef.current !== e.currentTarget) return;
        const nat = (window as any).CloudBoxNative;
        const d = e.currentTarget.duration;
        const dur = d && isFinite(d) && d > 0 ? d : (usePlayer.getState().current?.durationSec || 0);
        usePlayer.getState().setProgress(e.currentTarget.currentTime, dur);
        if (!nat?.mediaPosition) return;
        try { nat.mediaPosition(Math.round(e.currentTarget.currentTime * 1000), Math.round(dur * 1000)); } catch { /* */ }
      }} />
  );

  return (
    <div className="shrink-0 h-24 sm:h-20 bg-ink-850 border-t border-ink-600 px-3 sm:px-4 grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(150px,220px)_minmax(300px,1fr)] lg:grid-cols-[minmax(180px,240px)_minmax(300px,1fr)_minmax(210px,240px)] xl:grid-cols-[minmax(180px,260px)_minmax(300px,1fr)_minmax(290px,320px)] items-center gap-2 sm:gap-4 z-40 relative" role="region" aria-label="Audio player">
      {renderAudioDeck(0)}
      {renderAudioDeck(1)}

      <p className="sr-only" aria-live="polite">{phase === 'error' ? `Playback error: ${statusText}` : phase === 'buffering' ? 'Audio buffering' : ''}</p>

      {/* Track identity stays readable at phone widths; secondary actions move
          into Now Playing instead of competing with transport controls. */}
      <div className="flex items-center gap-2.5 min-w-0 pr-1">
        <button
          onClick={() => setExpanded(true)}
          title="Open now playing"
          aria-label={`Open Now Playing for ${p.current.title}`}
          className="group relative w-12 h-12 sm:w-14 sm:h-14 rounded-lg bg-ink-700 overflow-hidden shrink-0"
        >
          {p.current.artUrl ? <img src={p.current.artUrl} alt="" className="w-full h-full object-cover" /> :
            <div className="w-full h-full grid place-items-center text-slate-600"><Icon.Music size={22} /></div>}
          <span className="absolute inset-0 grid place-items-center bg-ink-950/60 opacity-0 group-hover:opacity-100 transition-opacity text-white">
            <Icon.ChevronDown size={20} className="rotate-180" />
          </span>
        </button>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-white truncate">{p.current.title}</p>
          <p className={cx('text-xs truncate', playbackError ? 'text-accent-red' : tvCast ? 'text-brand-400' : 'muted')}>{statusText}<SleepStatus kind={p.current.kind} /></p>
        </div>
      </div>

      {/* Mobile keeps the three primary controls large and obvious. */}
      <div className="sm:hidden flex items-center justify-end gap-0.5">
        <button type="button" className="icon-btn !w-11 !h-11" onClick={isBook ? () => skip(-15) : previousTrack}
          aria-label={isBook ? 'Back 15 seconds' : 'Previous track'} title={isBook ? 'Back 15 seconds' : 'Previous track'}>
          {isBook ? <Skip dir={-1} secs={15} /> : <Icon.Prev size={20} />}
        </button>
        <button type="button" className="play-btn w-11 h-11"
          onClick={playbackError ? retryLocalPlayback : togglePlayback}
          aria-label={playbackError ? 'Retry playback' : shownPlaying ? 'Pause' : 'Play'} title={playbackError ? 'Retry playback' : shownPlaying ? 'Pause' : 'Play'}>
          {playbackError ? <Icon.Refresh size={19} /> : shownPlaying ? <Icon.Pause size={20} /> : <Icon.Play size={20} />}
        </button>
        <button type="button" className="icon-btn !w-11 !h-11" onClick={isBook ? () => skip(30) : () => nextTrack()}
          disabled={!isBook && !canNext} aria-label={isBook ? 'Forward 30 seconds' : 'Next track'} title={isBook ? 'Forward 30 seconds' : 'Next track'}>
          {isBook ? <Skip dir={1} secs={30} /> : <Icon.Next size={20} />}
        </button>
      </div>

      {/* Desktop/tablet transport + scrubber. Secondary controls appear only
          when there is enough room, never squeezing title or timeline. */}
      <div className="hidden sm:flex min-w-0 flex-col items-center gap-1 max-w-2xl w-full mx-auto">
        <div className="flex items-center gap-1">
          {!isBook && <button type="button" className={cx('icon-btn !w-11 !h-11 hidden md:grid', p.shuffle && 'control-on')} onClick={p.toggleShuffle}
            aria-label={p.shuffle ? 'Turn shuffle off' : 'Turn shuffle on'} aria-pressed={p.shuffle} title={p.shuffle ? 'Shuffle on' : 'Shuffle off'}><Icon.Shuffle size={17} /></button>}
          <button type="button" className="icon-btn !w-11 !h-11" onClick={isBook ? () => skip(-15) : previousTrack}
            aria-label={isBook ? 'Back 15 seconds' : 'Previous track'} title={isBook ? 'Back 15 seconds' : 'Previous track'}>
            {isBook ? <Skip dir={-1} secs={15} /> : <Icon.Prev size={19} />}
          </button>
          <button type="button" className="play-btn w-11 h-11"
            onClick={playbackError ? retryLocalPlayback : togglePlayback}
            aria-label={playbackError ? 'Retry playback' : shownPlaying ? 'Pause' : 'Play'} title={playbackError ? 'Retry playback' : shownPlaying ? 'Pause' : 'Play'}>
            {playbackError ? <Icon.Refresh size={19} /> : shownPlaying ? <Icon.Pause size={20} /> : <Icon.Play size={20} />}
          </button>
          <button type="button" className="icon-btn !w-11 !h-11" onClick={isBook ? () => skip(30) : () => nextTrack()}
            disabled={!isBook && !canNext} aria-label={isBook ? 'Forward 30 seconds' : 'Next track'} title={isBook ? 'Forward 30 seconds' : 'Next track'}>
            {isBook ? <Skip dir={1} secs={30} /> : <Icon.Next size={19} />}
          </button>
          {!isBook && <button type="button" className={cx('icon-btn !w-11 !h-11 hidden md:grid relative', p.repeat !== 'off' && 'control-on')} onClick={p.cycleRepeat}
            aria-label={repeatLabel} title={repeatLabel} aria-pressed={p.repeat !== 'off'}>
            <Icon.Repeat size={17} />{p.repeat === 'one' && <span className="absolute text-[9px] font-bold">1</span>}
          </button>}
        </div>
        <div className="flex items-center gap-2 w-full">
          <span className="text-xs tabular-nums muted min-w-10 text-right">{formatDuration(shownTime)}</span>
          <input type="range" min={0} max={100} step={0.1} value={shownProgress * 100 || 0} onChange={seek}
            disabled={shownDuration <= 0 || (!!tvCast && !tvCanSeek)} className="cb-range aerie-player-seek flex-1 disabled:opacity-40"
            style={rangeFill}
            aria-label="Playback position" aria-valuetext={`${formatDuration(shownTime)} of ${shownDuration > 0 ? formatDuration(shownDuration) : 'unknown'}`} />
          <span className="text-xs tabular-nums muted min-w-10">{shownDuration > 0 ? formatDuration(shownDuration) : '--:--'}</span>
        </div>
      </div>

      {/* Desktop volume and lifecycle actions. Cast/download remain available in
          Now Playing at every width, and appear here only on wide screens. */}
      <div className="hidden lg:flex items-center justify-end gap-0.5 min-w-0">
        {p.current.cast && <button type="button" className={cx('icon-btn !w-10 !h-10 hidden xl:grid', (tvCast || castBusy) && 'control-on')} onClick={() => setCastOpen(true)}
          aria-label="Cast audio" title="Cast audio"><CastIcon /></button>}
        {(downloads.supported() || bookFileId(p.current)) && <button type="button" className={cx('icon-btn !w-10 !h-10 hidden xl:grid', downloads.has(p.current.id) && 'control-on')} onClick={saveCurrent}
          aria-label={bookFileId(p.current) ? 'Download book to this device' : downloadPct == null ? 'Download for offline' : `Downloading ${downloadPct}%`} title={bookFileId(p.current) ? 'Download book to this device' : downloadPct == null ? 'Download for offline' : `Downloading ${downloadPct}%`}><Icon.Download size={18} /></button>}
        <SleepTimerButton kind={p.current.kind} className="!w-10 !h-10" />
        <button type="button" className="icon-btn !w-10 !h-10" onClick={() => p.setMuted(!p.muted)}
          aria-label={p.muted ? 'Unmute' : 'Mute'} aria-pressed={p.muted} title={p.muted ? 'Unmute (M)' : 'Mute (M)'}>
          {p.muted ? <MutedIcon size={18} /> : <Icon.Volume size={18} />}
        </button>
        <input type="range" min={0} max={1} step={0.01} value={p.volume} onChange={(e) => p.setVolume(Number(e.target.value))}
          className="cb-range cb-volume flex-1 min-w-16 max-w-24" style={railStyle(p.volume * 100)} aria-label="Volume" aria-valuetext={`${Math.round(p.volume * 100)} percent`} />
        <button type="button" className="icon-btn !w-10 !h-10" onClick={closePlayer} aria-label="Stop playback and clear queue" title="Stop playback and clear queue"><Icon.Close size={16} /></button>
      </div>

      {/* Phone timeline gets its own row and hit area instead of being wedged
          between eight controls. */}
      <label className="sm:hidden absolute inset-x-3 bottom-0 h-6 flex items-center" title="Playback position">
        <span className="sr-only">Playback position</span>
        <input type="range" min={0} max={100} step={0.1} value={shownProgress * 100 || 0} onChange={seek}
          disabled={shownDuration <= 0 || (!!tvCast && !tvCanSeek)} className="cb-range aerie-player-seek w-full disabled:opacity-40"
          style={rangeFill}
          aria-label="Playback position" aria-valuetext={`${formatDuration(shownTime)} of ${shownDuration > 0 ? formatDuration(shownDuration) : 'unknown'}`} />
      </label>

      {expanded && <NowPlayingCard p={p} isBook={isBook} seek={seek} skip={skip} onClose={() => setExpanded(false)}
        currentTime={shownTime} duration={shownDuration} progress={shownProgress} playing={shownPlaying} seekDisabled={shownDuration <= 0 || (!!tvCast && !tvCanSeek)}
        onToggle={playbackError ? retryLocalPlayback : togglePlayback} onNext={() => nextTrack()} onPrev={previousTrack} onPlayAt={(i) => tvCast ? castQueueTrack(tvCast, i) : p.playAt(i)}
        onCast={p.current.cast ? () => setCastOpen(true) : undefined} onDownload={downloads.supported() || bookFileId(p.current) ? saveCurrent : undefined}
        downloadLabel={bookFileId(p.current) ? 'Download book to this device' : downloadPct == null ? (downloads.has(p.current.id) ? 'Saved offline' : 'Download for offline') : `Downloading ${downloadPct}%`}
        castingName={tvCast?.name} onClear={closePlayer} phase={phase} playbackError={playbackError}
        muted={p.muted} volume={p.volume} onMute={() => p.setMuted(!p.muted)} onVolume={p.setVolume}
        playbackRate={p.playbackRate} onPlaybackRate={p.setPlaybackRate} shortcutsDisabled={castOpen}
        normalizationEnabled={p.normalizationEnabled} normalizationStatus={normalizationStatus} onNormalization={toggleNormalization} />}

      {castOpen && createPortal(
        <div className="fixed inset-0 z-[220] bg-ink-950/80 flex items-end sm:items-center justify-center p-4" onClick={() => setCastOpen(false)}>
          <div ref={castDialogRef} className="glass-strong rounded-2xl shadow-float w-full max-w-sm overflow-hidden" onClick={e => e.stopPropagation()}
            role="dialog" aria-modal="true" aria-label="Cast audio" tabIndex={-1}>
            <div className="px-4 py-3 border-b border-white/10 flex items-center gap-3">
              <CastIcon size={22} /><div className="min-w-0 flex-1"><p className="font-title text-lg font-bold text-white">Cast audio</p><p className="text-xs muted truncate">{p.current.title}</p></div>
              <button className="icon-btn !w-11 !h-11" onClick={() => setCastOpen(false)} aria-label="Close Cast devices" title="Close"><Icon.Close size={17} /></button>
            </div>
            {speakersAllowed && speakerTrack(p.current) && (
              <div className="py-1 border-b border-white/10">
                <div className="px-4 pt-2 pb-1 flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold muted">Room speakers</p>
                  {speakerRooms.filter(room => room.online).length > 1 && (
                    <button className="text-xs text-brand-300 hover:underline disabled:opacity-50" disabled={speakerBusy}
                      onClick={() => void sendToRooms(speakerRooms.filter(room => room.online).map(room => room.id))}>Everywhere</button>
                  )}
                </div>
                {speakerRooms.map(room => (
                  <button key={room.id} disabled={speakerBusy || !room.online} onClick={() => void sendToRooms([room.id])}
                    className="w-full px-4 py-3 text-left flex items-center gap-3 hover:bg-white/10 disabled:opacity-50 text-white">
                    <span className="w-5"><Icon.Volume size={17} /></span>
                    <span className="truncate flex-1">{room.name}</span>
                    <span className="text-xs muted">{!room.online ? 'offline' : room.sessionId ? 'playing' : ''}</span>
                  </button>
                ))}
                {!speakerRooms.length && <button type="button" className="block w-full text-left px-4 py-3 text-sm text-brand-300 hover:underline"
                  onClick={() => { const replace = onBackLayerEntry(); setCastOpen(false); setExpanded(false); navigate('/speakers', { replace }); }}>Set up rooms for your speakers</button>}
              </div>
            )}
            <div className="max-h-72 overflow-y-auto py-1">
              {castDevices.map(d => (
                <button key={d.ip} disabled={castBusy} onClick={() => void beginCast(d, p.current!, tvCast ? castPosition() : (audioRef.current?.currentTime || p.currentTime || p.current.startAt || 0))}
                  className={cx('w-full px-4 py-3 text-left flex items-center gap-3 hover:bg-white/10 disabled:opacity-50', tvCast?.ip === d.ip ? 'text-brand-300' : 'text-white')}>
                  <span className="w-5">{tvCast?.ip === d.ip && <Icon.Check size={17} />}</span>{d.kind === 'speaker' ? <Icon.Volume size={16} className="shrink-0 text-slate-400" /> : <Icon.TV size={16} className="shrink-0 text-slate-400" />}<span className="truncate">{d.name}</span>
                </button>
              ))}
              {!castDevices.length && <p className="px-4 py-5 text-sm muted text-center">{castSearching ? 'Looking for TVs and speakers…' : noCastDeviceText('No TV or speaker found. Is it switched on and on the same network?')}</p>}
            </div>
            <div className="px-3 py-2 border-t border-white/10 flex gap-2">
              {tvCast && <button className="btn-secondary !min-h-11 flex-1 justify-center" onClick={() => { setCastOpen(false); stopCasting(true); }}>Stop casting</button>}
              <button className="btn-secondary !min-h-11 flex-1 justify-center" disabled={castBusy || castSearching} onClick={refreshCastDevices}>{castBusy ? 'Connecting…' : castSearching ? 'Searching…' : 'Refresh'}</button>
            </div>
          </div>
        </div>, document.body,
      )}
    </div>
  );
}

const GUID = /^[a-f0-9]{32}$/i;

function SleepStatus({ kind }: { kind: Track['kind'] }) {
  const sleep = useSleepTimer();
  if (!sleep.active) return null;
  return <span className="text-brand-400"> · <MoonIcon size={10} className="inline align-[-1px]" /> {sleep.mode?.kind === 'minutes' ? sleepLeft(sleep.remainingSec) : sleep.mode?.kind === 'chapter' ? 'end of chapter' : endOfItem(kind)}</span>;
}

const endOfItem = (kind: Track['kind']) => kind === 'podcast' ? 'end of episode' : 'end of track';

function MoonIcon({ size = 18, className }: { size?: number; className?: string }) {
  return <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" /></svg>;
}

const sleepLeft = (sec: number | null) => sec == null ? '' : formatDuration(Math.ceil(sec));

// Sleep timer: fixed lengths or "end of chapter" (audiobooks; end of the current
// part/track otherwise). Lives in lib/sleep-timer so it outlasts this bar.
function SleepTimerButton({ kind, className, iconSize = 18, openUp }: { kind: Track['kind']; className?: string; iconSize?: number; openUp?: boolean }) {
  const sleep = useSleepTimer();
  const label = sleep.active ? `Sleep timer: ${sleep.mode?.kind === 'minutes' ? `${sleepLeft(sleep.remainingSec)} left` : sleep.mode?.kind === 'chapter' ? 'end of chapter' : endOfItem(kind)}` : 'Sleep timer';
  return (
    <Menu openUp={openUp}
      trigger={<button type="button" className={cx('icon-btn relative', sleep.active && '!text-brand-400', className)} aria-label={label} title={label}>
        <MoonIcon size={iconSize} />
        {sleep.active && sleep.remainingSec != null && sleep.remainingSec < 3600 && (
          <span className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 text-[9px] font-semibold tabular-nums leading-none px-1 rounded bg-ink-900/90">{Math.ceil(sleep.remainingSec / 60)}m</span>
        )}
      </button>}
      items={[
        ...(sleep.mode?.kind === 'minutes' ? [{ label: 'Add 15 minutes', onClick: () => { sleep.add(15); toast('15 minutes added', 'info'); } }] : []),
        ...(sleep.active ? [{ label: `Turn off${sleep.remainingSec != null ? ` (${sleepLeft(sleep.remainingSec)} left)` : ''}`, onClick: () => { sleep.stop(); toast('Sleep timer off', 'info'); } }] : []),
        ...SLEEP_MINUTES.map((minutes, i) => ({ label: `${minutes} minutes`, divider: sleep.active && i === 0, onClick: () => { sleep.set(minutes); toast(`Sleeping in ${minutes} min`, 'info'); } })),
        kind === 'audiobook'
          ? { label: 'End of chapter', onClick: () => { void sleep.setEndOfChapter().then(set => toast(set === 'chapter' ? 'Pausing at the end of this chapter' : 'Pausing at the end of this part', 'info')); } }
          : { label: kind === 'podcast' ? 'End of episode' : 'End of track', onClick: () => { sleep.setEndOfTrack(); toast(kind === 'podcast' ? 'Pausing at the end of this episode' : 'Pausing at the end of this track', 'info'); } },
      ]}
    />
  );
}

// Full-screen "Now Playing" card (opens when the bar artwork is tapped). Reuses
// the same <audio> engine + store; it only renders a bigger surface.
/** The Audiobookshelf item behind an audiobook track, when it can be saved as a file. */
function bookFileId(track: Track | null | undefined): string | null {
  return track?.kind === 'audiobook' && track.cast?.source === 'audiobookshelf' && track.cast.itemId ? String(track.cast.itemId) : null;
}

/** Name of the chapter that is playing, for a library book that has chapters. */
function useCurrentChapter(track: Track, localSec: number): string | null {
  const bookId = bookFileId(track);
  const [chapters, setChapters] = useState<{ start: number; end: number; title: string }[]>([]);
  useEffect(() => {
    let alive = true;
    setChapters([]);
    if (bookId) api.books.item(bookId).then(book => { if (alive) setChapters(book.chapters || []); }).catch(() => { /* offline: the plain word stays */ });
    return () => { alive = false; };
  }, [bookId]);
  return chapterAt(chapters, workPosition(track, localSec))?.title || null;
}

function NowPlayingCard({ p, isBook, seek, skip, onClose, currentTime, duration, progress, playing, seekDisabled, onToggle, onNext, onPrev, onPlayAt, onCast, onDownload, downloadLabel, castingName, onClear, phase, playbackError, muted, volume, onMute, onVolume, playbackRate, onPlaybackRate, shortcutsDisabled, normalizationEnabled, normalizationStatus, onNormalization }: {
  p: ReturnType<typeof usePlayer.getState>; isBook: boolean;
  seek: (e: React.ChangeEvent<HTMLInputElement>) => void; skip: (secs: number) => void; onClose: () => void;
  currentTime: number; duration: number; progress: number; playing: boolean; seekDisabled: boolean;
  onToggle: () => void; onNext: () => void; onPrev: () => void; onPlayAt: (i: number) => void | boolean;
  onCast?: () => void; onDownload?: () => void; downloadLabel: string; castingName?: string; onClear: () => void;
  phase: PlaybackPhase; playbackError: string | null; muted: boolean; volume: number; onMute: () => void; onVolume: (volume: number) => void;
  playbackRate: number; onPlaybackRate: (rate: number) => void; shortcutsDisabled: boolean;
  normalizationEnabled: boolean; normalizationStatus: string; onNormalization: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const shortcutActions = useRef({ onClose, onToggle, onMute, skip, isBook, shortcutsDisabled });
  shortcutActions.current = { onClose, onToggle, onMute, skip, isBook, shortcutsDisabled };
  usePlayerDialog(dialogRef, shortcutsDisabled);
  // Phone/browser Back collapses the card instead of leaving the page underneath.
  useBackToClose(true, () => { shortcutActions.current.onClose(); });
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const actions = shortcutActions.current;
      if (actions.shortcutsDisabled) return;
      if (e.key === 'Escape') { e.preventDefault(); actions.onClose(); return; }
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
      const key = e.key.toLowerCase();
      if (e.code === 'Space' || key === 'k') { e.preventDefault(); actions.onToggle(); }
      else if (key === 'm') { e.preventDefault(); actions.onMute(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); actions.skip(actions.isBook ? -15 : -5); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); actions.skip(actions.isBook ? 30 : 5); }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
  const cur = p.current!;
  const chapter = useCurrentChapter(cur, currentTime);
  // A long queue opens at the track that plays, not at its first one.
  const currentRow = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = currentRow.current, list = row?.parentElement;
    if (!row || !list) return;
    const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (top < 0 || top + row.offsetHeight > list.clientHeight) list.scrollTop += top - (list.clientHeight - row.offsetHeight) / 2;
  }, [p.selectionId]);
  // Music with a real queue (an album/playlist) shows the tracklist, like any
  // proper player. A single track or an audiobook keeps the big-artwork layout.
  const showList = !isBook && p.queue.length > 1;
  const canNext = canAdvanceQueue(p.queue.length, p.index, p.shuffle && p.current?.kind === 'music', p.shuffleRemaining.length, p.current?.kind === 'music' ? p.repeat : 'off');
  const upcomingCount = p.shuffle && p.current?.kind === 'music' ? p.shuffleRemaining.length : Math.max(0, p.queue.length - p.index - 1);
  // Portal to <body>: the audio bar is its own small layer inside the app shell;
  // the card has to cover the whole viewport and lie above every page dialog.
  return createPortal(
    <div
      ref={dialogRef}
      data-full-player=""
      className="fixed inset-0 z-[130] flex flex-col items-center animate-fade-in overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-label={`Now playing: ${cur.title}`}
      aria-hidden={shortcutsDisabled ? true : undefined}
      tabIndex={-1}
      // 100dvh + safe-area padding: on mobile, inset-0 spills behind the browser
      // chrome / system bars, which would hide the transport controls. dvh tracks
      // the *visible* height so the controls always sit on-screen.
      style={{ height: '100dvh', paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
    >
      {/* blurred artwork backdrop */}
      <div className="absolute inset-0 bg-ink-950" />
      {cur.artUrl && <img src={cur.artUrl} aria-hidden className="absolute inset-0 w-full h-full object-cover scale-110 blur-3xl opacity-30" />}
      <div className="absolute inset-0 bg-gradient-to-b from-ink-950/40 via-ink-950/80 to-ink-950" />

      <div className="relative w-full max-w-md flex flex-col items-center flex-1 min-h-0 px-6 pt-3 pb-5">
        <div className="w-full flex items-center justify-between shrink-0">
          <button className="icon-btn !h-11 !w-11 text-white hover:bg-white/10" onClick={onClose} title="Collapse Now Playing (Escape)" aria-label="Collapse Now Playing"><Icon.ChevronDown size={24} /></button>
          <span className="flex-1 text-center text-sm leading-tight font-semibold text-slate-300 min-w-0 line-clamp-2 px-1">
            {castingName ? `Casting to ${castingName}` : cur.kind === 'audiobook' ? (chapter || 'Audiobook') : cur.kind === 'podcast' ? 'Podcast' : 'Now Playing'}
          </span>
          <div className="flex items-center">
            {onDownload && <button className="icon-btn !h-11 !w-11 text-white hover:bg-white/10" onClick={onDownload} title={downloadLabel} aria-label={downloadLabel}><Icon.Download size={19} /></button>}
            {onCast && <button className={cx('icon-btn !h-11 !w-11 hover:bg-white/10', castingName ? 'control-on' : 'text-white')} onClick={onCast} title="Cast audio" aria-label="Cast audio"><CastIcon /></button>}
            <button className="icon-btn !h-11 !w-11 text-white hover:bg-white/10" onClick={() => { onClear(); onClose(); }} title="Stop playback and clear queue" aria-label="Stop playback and clear queue"><Icon.Close size={20} /></button>
          </div>
        </div>

        {/* Artwork. Without a tracklist it fills the free height (object-contain so
            it never pushes controls off a short screen); with a tracklist it's a
            fixed medium size to leave room for the list. */}
        <div className={cx('flex items-center justify-center w-full', showList ? 'shrink-0 py-4 [@media(max-height:720px)]:py-2' : 'py-4 flex-1 min-h-0', !showList && !cur.artUrl && '[container-type:size]')}>
          {cur.artUrl
            ? <img src={cur.artUrl} alt="" className={cx('object-cover rounded-xl aspect-square', showList ? 'w-36 h-36 sm:w-44 sm:h-44 [@media(max-height:720px)]:!w-20 [@media(max-height:720px)]:!h-20' : 'max-h-full max-w-full w-auto object-contain')} />
            : <div className={cx('rounded-xl bg-ink-700 grid place-items-center text-slate-500 aspect-square', showList ? 'w-40 h-40 [@media(max-height:720px)]:!w-20 [@media(max-height:720px)]:!h-20' : 'w-[min(100cqw,100cqh)]')}>{cur.kind === 'podcast' ? <Icon.Podcast size={64} /> : isBook ? <Icon.Book size={64} /> : <Icon.Music size={64} />}</div>}
        </div>

        <div className="w-full text-center mb-4 shrink-0">
          <p className="font-title text-2xl font-bold text-white truncate">{cur.title}</p>
          {cur.subtitle && <p className="text-base text-slate-400 truncate mt-0.5">{cur.subtitle}</p>}
          {/* Click-throughs into the library. The ids are Jellyfin GUIDs from our own
              API; the /music ?item= deep link opens the album or artist dialog. */}
          {cur.kind === 'music' && (GUID.test(cur.albumId || '') || GUID.test(cur.artistId || '')) && (
            <div className="flex items-center justify-center gap-2 mt-2">
              {GUID.test(cur.albumId || '') && <button type="button" className="chip !py-1" onClick={() => { const replace = onBackLayerEntry(); onClose(); navigate(`/music?item=${cur.albumId}`, { replace }); }}>Go to album</button>}
              {GUID.test(cur.artistId || '') && <button type="button" className="chip !py-1" onClick={() => { const replace = onBackLayerEntry(); onClose(); navigate(`/music?item=${cur.artistId}`, { replace }); }}>Go to artist</button>}
            </div>
          )}
          {(playbackError || phase === 'buffering' || phase === 'loading') && (
            <p className={cx('text-xs truncate mt-1', playbackError ? 'text-accent-red' : 'text-brand-300')} aria-live="polite">
              {playbackError || (phase === 'buffering' ? 'Buffering…' : 'Loading…')}
            </p>
          )}
        </div>

        <div className="w-full flex items-center gap-2 mb-5 shrink-0">
          <span className="text-xs tabular-nums text-slate-300 min-w-10 text-right">{formatDuration(currentTime)}</span>
          <input type="range" min={0} max={100} step={0.1} value={progress * 100 || 0} onChange={seek} disabled={seekDisabled}
            className="cb-range aerie-player-seek aerie-player-hit flex-1 disabled:opacity-40" aria-label="Playback position"
            style={railStyle(Math.max(0, Math.min(1, progress)) * 100)}
            aria-valuetext={`${formatDuration(currentTime)} of ${duration > 0 ? formatDuration(duration) : 'unknown'}`} />
          <span className="text-xs tabular-nums text-slate-300 min-w-10">{duration > 0 ? formatDuration(duration) : '--:--'}</span>
        </div>

        <div className="w-full flex items-center justify-center gap-2 sm:gap-4 shrink-0">
          {isBook ? (
            <>
              <button className="icon-btn !h-12 !w-12 text-white hover:bg-white/10" onClick={() => skip(-15)} title="Back 15 seconds (Left arrow)" aria-label="Back 15 seconds"><Skip dir={-1} secs={15} size={38} /></button>
              <button className="play-btn w-16 h-16 sm:w-[4.5rem] sm:h-[4.5rem]" onClick={onToggle}
                title={playbackError ? 'Retry playback' : playing ? 'Pause (Space or K)' : 'Play (Space or K)'} aria-label={playbackError ? 'Retry playback' : playing ? 'Pause' : 'Play'}>
                {playbackError ? <Icon.Refresh size={26} /> : playing ? <Icon.Pause size={28} /> : <Icon.Play size={28} />}
              </button>
              <button className="icon-btn !h-12 !w-12 text-white hover:bg-white/10" onClick={() => skip(30)} title="Forward 30 seconds (Right arrow)" aria-label="Forward 30 seconds"><Skip dir={1} secs={30} size={38} /></button>
            </>
          ) : (
            <>
              <button className={cx('icon-btn !h-11 !w-11', p.shuffle ? 'control-on' : 'text-white')} onClick={p.toggleShuffle}
                aria-label={p.shuffle ? 'Turn shuffle off' : 'Turn shuffle on'} aria-pressed={p.shuffle} title={p.shuffle ? 'Shuffle on' : 'Shuffle off'}><Icon.Shuffle size={19} /></button>
              <button className="icon-btn !h-12 !w-12 text-white hover:bg-white/10" onClick={onPrev} title="Previous track" aria-label="Previous track"><Icon.Prev size={24} /></button>
              <button className="play-btn w-16 h-16 sm:w-[4.5rem] sm:h-[4.5rem]" onClick={onToggle}
                title={playbackError ? 'Retry playback' : playing ? 'Pause (Space or K)' : 'Play (Space or K)'} aria-label={playbackError ? 'Retry playback' : playing ? 'Pause' : 'Play'}>
                {playbackError ? <Icon.Refresh size={26} /> : playing ? <Icon.Pause size={28} /> : <Icon.Play size={28} />}
              </button>
              <button className="icon-btn !h-12 !w-12 text-white hover:bg-white/10" onClick={onNext} disabled={!canNext} title="Next track" aria-label="Next track"><Icon.Next size={24} /></button>
              <button className={cx('icon-btn !h-11 !w-11 relative', p.repeat !== 'off' ? 'control-on' : 'text-white')} onClick={p.cycleRepeat}
                aria-label={p.repeat === 'off' ? 'Repeat off' : p.repeat === 'all' ? 'Repeat queue' : 'Repeat current track'} aria-pressed={p.repeat !== 'off'}
                title={p.repeat === 'off' ? 'Repeat off' : p.repeat === 'all' ? 'Repeat queue' : 'Repeat current track'}>
                <Icon.Repeat size={19} />{p.repeat === 'one' && <span className="absolute text-[9px] font-bold">1</span>}
              </button>
            </>
          )}
        </div>

        <div className="w-full max-w-xs flex items-center gap-2 mt-3 shrink-0">
          {isBook && !castingName && <button className="h-11 min-w-11 px-2 rounded-lg text-[0.9375rem] font-bold text-white hover:bg-white/10"
            onClick={() => {
              onPlaybackRate(LONGFORM_SPEEDS.find(speed => speed > playbackRate + 0.001) ?? LONGFORM_SPEEDS[0]);
            }} aria-label={`Playback speed ${playbackRate} times`} title="Change playback speed">
            {playbackRate}×
          </button>}
          <button className="icon-btn !h-11 !w-11 text-white" onClick={onMute} aria-label={muted ? 'Unmute' : 'Mute'} aria-pressed={muted} title={muted ? 'Unmute (M)' : 'Mute (M)'}>
            {muted ? <MutedIcon size={19} /> : <Icon.Volume size={19} />}
          </button>
          <input type="range" min={0} max={1} step={0.01} value={volume} onChange={e => onVolume(Number(e.target.value))}
            className="cb-range cb-volume aerie-player-hit flex-1" style={railStyle(volume * 100)} aria-label="Volume" aria-valuetext={`${Math.round(volume * 100)} percent`} />
          {/* Last in the row: the inline menu opens up and leftwards from here. */}
          <SleepTimerButton kind={cur.kind} className="!h-11 !w-11 text-white" iconSize={19} openUp />
        </div>

        {!isBook && (
          <div className={cx('w-full mt-2 shrink-0 flex items-center gap-3 rounded-xl border border-ink-600 px-3 py-2',
            // On short phones the queue was left ~68px tall; it matters more than this row.
            showList && '[@media(max-height:720px)]:hidden')}>
            <button type="button" role="switch" aria-checked={normalizationEnabled} onClick={onNormalization}
              className={cx('h-9 shrink-0 rounded-lg border px-3 text-xs font-semibold transition-colors',
                normalizationEnabled ? 'border-brand-500 text-brand-400' : 'border-edge text-white hover:bg-white/10')}
              title="Use exact library loudness metadata when available">
              Normalize {normalizationEnabled ? 'on' : 'off'}
            </button>
            <p className="min-w-0 text-[11px] leading-4 text-slate-400" aria-live="polite">{normalizationStatus}</p>
          </div>
        )}

        {showList && (
          <div className="w-full flex-1 min-h-0 overflow-y-auto mt-4 pt-2 -mx-1 px-1 border-t border-ink-600" role="list" aria-label="Playback queue">
            <div className="flex items-center justify-between gap-2 mb-2 px-2">
              <p className="font-title text-base font-bold text-white">Queue · track {p.index + 1} of {p.queue.length}</p>
              <button type="button" onClick={p.clearUpcoming} disabled={upcomingCount === 0}
                className="min-h-9 px-2 rounded-lg text-[11px] text-slate-400 hover:text-white hover:bg-white/[0.06] disabled:opacity-40 disabled:pointer-events-none">
                Clear upcoming
              </button>
            </div>
            {p.queue.map((t, i) => (
              <div
                key={`${t.id}-${i}`}
                ref={i === p.index ? currentRow : undefined}
                aria-current={i === p.index ? 'true' : undefined}
                role="listitem"
                className={cx('group w-full flex items-center rounded-lg px-1 py-1 transition',
                  i === p.index ? 'bg-white/[0.08]' : 'hover:bg-white/[0.05]')}
              >
                <button onClick={() => onPlayAt(i)} disabled={!!castingName && !t.cast}
                  title={castingName && !t.cast
                    ? `${t.title} cannot be cast from this source`
                    : i === p.index ? `Currently playing ${t.title}` : `Play ${t.title}`}
                  className="min-w-0 flex-1 flex items-center gap-2 px-1 py-1.5 text-left rounded-md disabled:opacity-50 disabled:cursor-not-allowed">
                  <span className="w-6 shrink-0 text-center text-xs tabular-nums">
                    {i === p.index
                      ? <Icon.Volume size={15} className="mx-auto text-brand-500" />
                      : <span className="text-slate-500">{i + 1}</span>}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cx('block truncate text-sm', i === p.index ? 'text-brand-400 font-bold' : 'text-white')}>{t.title}</span>
                    {t.subtitle && <span className="block truncate text-xs text-slate-500">{t.subtitle}</span>}
                  </span>
                  {t.durationSec ? <span className="hidden sm:inline shrink-0 text-[11px] tabular-nums text-slate-500">{formatDuration(t.durationSec)}</span> : null}
                </button>
                <div className="shrink-0 flex items-center sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100 transition-opacity">
                  <button className="icon-btn !w-10 !h-10" disabled={i === 0} onClick={() => p.moveTrack(i, i - 1)}
                    aria-label={`Move ${t.title} up`} title="Move up"><Icon.ChevronDown size={16} className="rotate-180" /></button>
                  <button className="icon-btn !w-10 !h-10" disabled={i === p.queue.length - 1} onClick={() => p.moveTrack(i, i + 1)}
                    aria-label={`Move ${t.title} down`} title="Move down"><Icon.ChevronDown size={16} /></button>
                  <button className="icon-btn !w-10 !h-10 hover:text-accent-red" disabled={!!castingName && i === p.index} onClick={() => p.removeAt(i)}
                    aria-label={`Remove ${t.title} from queue`} title={castingName && i === p.index ? 'Stop casting before removing the current track' : 'Remove from queue'}><Icon.Close size={15} /></button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
