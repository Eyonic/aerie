// Global sleep timer for the persistent audio player (audiobooks, podcasts and
// music). One timer per tab, independent of any page or dialog: after N minutes,
// or at the end of the current chapter/track, the volume fades out over ~10 s,
// playback pauses, and the volume the listener had is put back.
import { useEffect, useState } from 'react';
import { usePlayer } from './store';
import { api } from './api';

export const SLEEP_MINUTES = [15, 30, 45, 60] as const;
export const SLEEP_FADE_SEC = 10;

export type SleepMode =
  | { kind: 'minutes'; until: number; minutes: number }
  /** Whole-book seconds (timelineOffsetSec + local time) where the chapter ends. */
  | { kind: 'chapter'; bookId: string; endBookSec: number; title: string }
  /** End of the track (or audiobook part) that is playing now. */
  | { kind: 'track'; trackId: string };

export interface SleepPlayerSnapshot {
  currentId: string | null;
  bookId: string | null;
  currentTime: number;
  duration: number;
  timelineOffsetSec: number;
  playbackRate: number;
}

/** Real (wall-clock) seconds until the timer fires; null once its target is gone. */
export function sleepRemainingSec(mode: SleepMode, player: SleepPlayerSnapshot, now = Date.now()): number | null {
  if (mode.kind === 'minutes') return Math.max(0, (mode.until - now) / 1000);
  const rate = player.playbackRate > 0 ? player.playbackRate : 1;
  if (mode.kind === 'chapter') {
    if (!player.bookId || player.bookId !== mode.bookId) return null;
    return Math.max(0, (mode.endBookSec - (player.timelineOffsetSec + player.currentTime)) / rate);
  }
  if (player.currentId !== mode.trackId || !(player.duration > 0)) return null;
  return Math.max(0, (player.duration - player.currentTime) / rate);
}

/** Linear fade from the saved volume to silence over the last `fade` seconds. */
export function fadedVolume(saved: number, remainingSec: number, fade = SLEEP_FADE_SEC): number {
  if (remainingSec >= fade) return saved;
  return Math.max(0, Math.min(saved, saved * (remainingSec / fade)));
}

/** The chapter containing a whole-book position (ABS chapters are book-timeline seconds). */
export function chapterAt<T extends { start: number; end: number }>(chapters: T[], bookSec: number): T | null {
  return chapters.find(chapter => bookSec >= chapter.start && bookSec < (chapter.end || Infinity)) || null;
}

function snapshot(): SleepPlayerSnapshot {
  const s = usePlayer.getState();
  const current = s.current;
  return {
    currentId: current?.id || null,
    bookId: current?.kind === 'audiobook' && current.cast?.source === 'audiobookshelf' ? current.cast.itemId : null,
    currentTime: s.currentTime || 0,
    duration: s.duration || current?.durationSec || 0,
    timelineOffsetSec: current?.timelineOffsetSec || 0,
    playbackRate: current?.kind === 'music' ? 1 : s.playbackRate || 1,
  };
}

const subs = new Set<() => void>();
let mode: SleepMode | null = null;
let ticker: ReturnType<typeof setInterval> | null = null;
let fade: { saved: number; last: number } | null = null;
const emit = () => subs.forEach(fn => fn());

function restoreVolume(delayMs = 0) {
  const pending = fade;
  fade = null;
  if (!pending) return;
  // After a pause the volume goes back once the element has actually stopped,
  // so the restored level never leaks out as a blip.
  const put = () => {
    const { muted, setVolume, setMuted } = usePlayer.getState();
    setVolume(pending.saved); // also unmutes
    if (muted) setMuted(true);
  };
  if (delayMs) setTimeout(put, delayMs); else put();
}

/** The player registers this while audio runs on a TV, where pausing the local element does nothing. */
let stopRemote: (() => void) | null = null;
export function setSleepRemoteStop(stop: (() => void) | null) { stopRemote = stop; }

function finish() {
  usePlayer.getState().setPlaying(false);
  stopRemote?.();
  restoreVolume(400);
  clear();
}

function clear() {
  mode = null;
  if (ticker) clearInterval(ticker);
  ticker = null;
  emit();
}

function tick() {
  if (!mode) return;
  const state = usePlayer.getState();
  // A plain countdown may be set before pressing play; the others need a target.
  if (!state.current && mode.kind !== 'minutes') { restoreVolume(); clear(); return; }
  const remaining = sleepRemainingSec(mode, snapshot());
  if (remaining == null) {
    // The chapter's book or the timed track is no longer playing: for a track that
    // just ended (the queue moved on), stop now; otherwise the target is gone.
    if (mode.kind === 'track' && state.playing) finish(); else { restoreVolume(); clear(); }
    return;
  }
  if (fade) {
    // The listener touched the volume or paused: they are awake, stand down.
    // A volume they chose stays; after a pause the old one comes back.
    if (Math.abs(state.volume - fade.last) > 0.02) { fade = null; clear(); return; }
    if (!state.playing) { restoreVolume(400); clear(); return; }
  }
  if (remaining <= 0.35) { finish(); return; }
  if (remaining <= SLEEP_FADE_SEC && state.playing && !state.muted) {
    if (!fade) fade = { saved: state.volume, last: state.volume };
    const next = fadedVolume(fade.saved, remaining);
    if (Math.abs(next - fade.last) >= 0.005) { fade.last = next; state.setVolume(next); }
  }
  emit();
}

function start(next: SleepMode) {
  restoreVolume();
  mode = next;
  if (!ticker) ticker = setInterval(tick, 250);
  emit();
}

export const sleepTimer = {
  setMinutes(minutes: number) { start({ kind: 'minutes', until: Date.now() + minutes * 60_000, minutes }); },
  /** More time on a running countdown; a fade that already began is undone. */
  addMinutes(minutes: number) {
    if (mode?.kind !== 'minutes') return;
    start({ kind: 'minutes', until: Math.max(Date.now(), mode.until) + minutes * 60_000, minutes: mode.minutes + minutes });
  },
  setEndOfTrack() {
    const current = usePlayer.getState().current;
    if (current) start({ kind: 'track', trackId: current.id });
  },
  /** End of the ABS chapter; falls back to the end of the current file/part. Resolves to what was set. */
  async setEndOfChapter(): Promise<'chapter' | 'track' | null> {
    const current = usePlayer.getState().current;
    if (!current) return null;
    const bookId = current.kind === 'audiobook' && current.cast?.source === 'audiobookshelf' ? current.cast.itemId : null;
    if (bookId) {
      try {
        const book = await api.books.item(bookId);
        const snap = snapshot();
        const chapter = chapterAt(book.chapters || [], snap.timelineOffsetSec + snap.currentTime);
        if (chapter && chapter.end > 0 && usePlayer.getState().current?.cast?.itemId === bookId) {
          start({ kind: 'chapter', bookId, endBookSec: chapter.end, title: chapter.title });
          return 'chapter';
        }
      } catch { /* fall back to the part */ }
    }
    sleepTimer.setEndOfTrack();
    return 'track';
  },
  /** True when the timer waits for the end of this track. The player asks when a track
   * ends: with repeat on it starts over under the same id and the ticker can miss the end. */
  endsWith(trackId: string | undefined): boolean { return mode?.kind === 'track' && mode.trackId === trackId; },
  finish() { if (mode) finish(); },
  stop() { restoreVolume(); clear(); },
  mode: () => mode,
  remainingSec: () => (mode ? sleepRemainingSec(mode, snapshot()) : null),
  subscribe(fn: () => void) { subs.add(fn); return () => { subs.delete(fn); }; },
};

/** Re-renders about once a second while a timer runs. Same shape as the old book-modal hook. */
export function useSleepTimer() {
  const [, force] = useState(0);
  useEffect(() => {
    const bump = () => force(x => x + 1);
    // The 250 ms ticker emits while a timer runs, so no interval of our own.
    return sleepTimer.subscribe(bump);
  }, []);
  const remaining = sleepTimer.remainingSec();
  return {
    mode: sleepTimer.mode(),
    active: !!mode,
    /** Milliseconds left (0 when off), for the book modal's existing display. */
    remaining: remaining == null ? 0 : Math.round(remaining * 1000),
    remainingSec: remaining,
    set: (minutes: number) => sleepTimer.setMinutes(minutes),
    add: (minutes: number) => sleepTimer.addMinutes(minutes),
    setEndOfChapter: () => sleepTimer.setEndOfChapter(),
    setEndOfTrack: () => sleepTimer.setEndOfTrack(),
    stop: () => sleepTimer.stop(),
  };
}
