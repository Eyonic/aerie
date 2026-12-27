// The only writer of audiobook and podcast positions. The server keeps whatever
// arrives last, so a device may only report what somebody actually heard on it
// (or a jump they made). A paused tab, a page load or a silent local player
// behind a TV has nothing to say and must never overwrite a newer place.
import { accountScopedStorageKey } from './account-storage';
import { api } from './api';
import { isLongform, useAuth, type Track } from './store';

type Sample = { bookId: string; positionSec: number; durationSec: number; at: number; owner: unknown; heardAt?: number; heardSec?: number };
/** `heardAt` is missing when the place was chosen, not listened to. `heardSec` is there
 * while a bit is heard again: the real place, earlier than the one that is saved. */
type Sent = { bookId: string; positionSec: number; heardAt?: number; heardSec?: number };

/** An unsent place older than this may be behind another device by now. */
const MAX_UNSENT_AGE_MS = 10 * 60_000;
/** Pausing for less than this is one listening session: no need to ask the server. */
const SAME_SESSION_MS = 30_000;
/** Reports are up to 15 s apart; only a clearly different place means another device. */
const OTHER_DEVICE_SEC = 60;

export class ListeningProgress {
  private pending: Sample | null = null;
  private lastActive: { bookId: string; at: number } | null = null;
  private replay: { bookId: string; fromSec: number; toSec: number } | null = null;

  constructor(
    private readonly send: (bookId: string, positionSec: number, durationSec: number) => Promise<unknown>,
    private readonly memory: { read: () => Sent | null; write: (sent: Sent) => void },
    private readonly now: () => number = Date.now,
    /** Who is signed in. A place that could not be sent before signing out dies with that session. */
    private readonly owner: () => unknown = () => null,
  ) {}

  /** Sound came out at this place (locally or on the TV). Sent with the next flush. */
  heard(track: Track | null | undefined, localSec: number, localDurationSec?: number): void {
    this.note(track, localSec, localDurationSec, true);
  }

  private note(track: Track | null | undefined, localSec: number, localDurationSec: number | undefined, heard: boolean): void {
    if (!isLongform(track) || !(localSec > 1)) return;
    const bookId = track.id.split(':')[0];
    // A loose part of a book (an old download) does not know where it sits in the
    // book; its own clock would be saved as a wrong place.
    if (track.kind === 'audiobook' && track.id.includes(':') && track.timelineOffsetSec == null) return;
    if (this.pending && this.pending.bookId !== bookId) void this.flush();
    const localDuration = localDurationSec && Number.isFinite(localDurationSec) ? localDurationSec : (track.durationSec || 0);
    const at = this.now();
    let positionSec = Math.max(0, (track.timelineOffsetSec || 0) + localSec), heardSec: number | undefined;
    if (heard && this.isReplay(bookId, positionSec)) { heardSec = positionSec; positionSec = this.replay!.toSec; }
    else this.replay = null;
    this.pending = {
      bookId, at, owner: this.owner(), heardAt: heard ? at : undefined, heardSec,
      positionSec,
      durationSec: track.totalDurationSec || localDuration,
    };
    this.lastActive = { bookId, at };
  }

  /** The listener jumped, possibly while paused: that is a choice, so keep it. */
  moved(track: Track | null | undefined, localSec: number, localDurationSec?: number): void {
    this.note(track, localSec, localDurationSec, false);
  }

  /** The player went back a little by itself (local seconds). What is heard again
   * keeps the old place, so a book that was finished does not become unfinished. */
  replaying(track: Track, fromLocalSec: number, toLocalSec: number): void {
    const bookId = track.id.split(':')[0], offset = track.timelineOffsetSec || 0;
    const fromSec = offset + fromLocalSec, toSec = offset + toLocalSec;
    this.replay = { bookId, fromSec, toSec: this.isReplay(bookId, toSec) ? this.replay!.toSec : toSec };
  }

  private isReplay(bookId: string, positionSec: number): boolean {
    return this.replay?.bookId === bookId && positionSec >= this.replay.fromSec - 1 && positionSec < this.replay.toSec;
  }

  /** When and where this device last played the book, if the saved place is still the one it left. */
  lastHeard(bookId: string, savedSec: number): { at: number; positionSec: number } | null {
    const sent = this.memory.read();
    if (sent?.bookId !== bookId || !sent.heardAt || Math.abs(sent.positionSec - savedSec) >= 5) return null;
    return { at: sent.heardAt, positionSec: sent.heardSec ?? savedSec };
  }

  /** A book is being opened at a place chosen just now. */
  starting(bookId: string): void { this.lastActive = { bookId, at: this.now() }; }

  async flush(): Promise<void> {
    const sample = this.pending;
    if (!sample) return;
    this.pending = null;
    if (sample.owner !== this.owner() || this.now() - sample.at > MAX_UNSENT_AGE_MS) return;
    try {
      await this.send(sample.bookId, sample.positionSec, sample.durationSec);
      this.memory.write({ bookId: sample.bookId, positionSec: sample.positionSec, heardAt: sample.heardAt, heardSec: sample.heardSec });
    } catch {
      this.pending ??= sample; // offline: try again with the next flush
    }
  }

  /** Is it worth asking the server for a newer place before continuing this book? */
  shouldCheck(track: Track | null | undefined): boolean {
    if (!isLongform(track) || track.timelineOffsetSec == null || this.pending) return false;
    const bookId = track.id.split(':')[0];
    return !(this.lastActive?.bookId === bookId && this.now() - this.lastActive.at < SAME_SESSION_MS);
  }

  /** True when the server's place was not written by this device, so another one moved on. */
  movedElsewhere(track: Track, localSec: number, serverSec: number): boolean {
    if (!(serverSec > 5)) return false;
    const sent = this.memory.read();
    if (sent?.bookId === track.id.split(':')[0] && Math.abs(sent.positionSec - serverSec) < 5) return false;
    return Math.abs((track.timelineOffsetSec || 0) + localSec - serverSec) > OTHER_DEVICE_SEC;
  }
}

function memoryKey(): string | null {
  const id = useAuth.getState().user?.id;
  return id == null ? null : accountScopedStorageKey('aerie-listened-v1', id);
}

export const listeningProgress = new ListeningProgress(
  (bookId, positionSec, durationSec) => api.books.progress(bookId, positionSec, durationSec),
  {
    read: () => {
      try {
        const value = JSON.parse(localStorage.getItem(memoryKey() || '') || 'null');
        return typeof value?.bookId === 'string' && Number.isFinite(value.positionSec) ? value : null;
      } catch { return null; }
    },
    write: sent => {
      const key = memoryKey();
      try { if (key) localStorage.setItem(key, JSON.stringify(sent)); } catch { /* private mode: only costs one extra check */ }
    },
  },
  () => Date.now(),
  () => useAuth.getState().user?.id ?? null,
);
