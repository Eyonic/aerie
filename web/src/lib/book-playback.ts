// Everything about playing an audiobook that is not UI: which files make up the
// book, where to start, and jumping around in it. A book can be one file or
// dozens; listeners think in book time, the <audio> element in file time, and
// this module is the one place that translates between the two.
import { api } from './api';
import { getAudioEngine } from './audio-engine';
import { listeningProgress } from './listening-progress';
import type { Book } from './model';
import { rewoundPosition } from './resume-rewind';
import { PAUSE_MOVED_SEC, usePlayer, toast, type Track } from './store';

type BookFile = { ino: string; title: string; durationSec: number; streamUrl: string };
export type BookTarget = { index: number; localSec: number };

/** Queue ids are "<bookId>:<file>"; this recovers the book. */
export function bookIdOf(trackId?: string): string { return (trackId || '').split(':')[0]; }

/** Every file of the book as a queue, with the start position already applied. */
export function buildBookQueue(book: Book, files: BookFile[], atSec: number): { queue: Track[]; index: number } {
  const totalDurationSec = book.durationSec || files.reduce((sum, file) => sum + (file.durationSec || 0), 0);
  const artUrl = (book.coverUrl && api.books.coverUrl(book.coverUrl)) || undefined;
  let offset = 0;
  const queue: Track[] = files.map(file => {
    const timelineOffsetSec = offset;
    offset += file.durationSec || 0;
    return {
      id: `${book.id}:${file.ino}`,
      title: files.length > 1 ? `${book.title} — ${file.title}` : book.title,
      subtitle: !book.author || book.author.startsWith('_') ? 'Unknown author' : book.author,
      artUrl, streamUrl: api.books.trackUrl(file.streamUrl),
      kind: 'audiobook', durationSec: file.durationSec,
      timelineOffsetSec, totalDurationSec, workTitle: book.title,
      cast: { source: 'audiobookshelf', itemId: book.id, fileId: file.ino },
    };
  });
  const target = locateInBook(queue, 0, atSec) || { index: 0, localSec: 0 };
  if (target.localSec > 0) queue[target.index] = { ...queue[target.index], startAt: target.localSec };
  return { queue, index: target.index };
}

/** Which file holds a whole-book position, and how far into that file it is. */
export function locateInBook(queue: Track[], index: number, bookSec: number): BookTarget | null {
  const current = queue[index];
  if (current?.kind !== 'audiobook' || !Number.isFinite(bookSec)) return null;
  const bookId = bookIdOf(current.id);
  const wanted = Math.max(0, bookSec);
  let found = -1;
  queue.forEach((track, i) => {
    if (track.kind !== 'audiobook' || bookIdOf(track.id) !== bookId) return;
    if (found < 0 || (track.timelineOffsetSec || 0) <= wanted) found = i;
  });
  return { index: found, localSec: Math.max(0, wanted - (queue[found].timelineOffsetSec || 0)) };
}

/** Jump to a whole-book position of the book that is loaded now, changing file when needed. */
export function seekInBook(bookSec: number): boolean {
  const state = usePlayer.getState();
  const audio = getAudioEngine();
  const target = locateInBook(state.queue, state.index, bookSec);
  if (!target || !audio) return false;
  state.forgetPause();
  // Before the file is known a jump on the element would be overwritten by the
  // start position that still waits; hand the new place to the player instead.
  if (target.index === state.index && audio.readyState >= 1) {
    audio.currentTime = target.localSec;
    listeningProgress.moved(state.queue[target.index], target.localSec, audio.duration);
    return true;
  }
  const wasPlaying = state.playing;
  const queue = state.queue.map((track, i) => i === target.index ? { ...track, startAt: target.localSec } : track);
  state.playQueue(queue, target.index);
  if (!wasPlaying) usePlayer.getState().setPlaying(false);
  listeningProgress.moved(queue[target.index], target.localSec, queue[target.index].durationSec);
  return true;
}

/** ±seconds from here. In a book of many files this crosses into the previous or next file. */
export function skipSeconds(delta: number): void {
  const audio = getAudioEngine();
  const { current } = usePlayer.getState();
  if (!audio || !current) return;
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : (current.durationSec || 0);
  const loaded = audio.readyState >= 1;
  const wanted = (loaded ? audio.currentTime : current.startAt ?? usePlayer.getState().currentTime) + delta;
  const leavesFile = wanted < 0 || (duration > 0 && wanted >= duration);
  if ((leavesFile || !loaded) && current.kind === 'audiobook') {
    const last = current.totalDurationSec || Infinity;
    if (seekInBook(Math.min(last, (current.timelineOffsetSec || 0) + wanted))) return;
  }
  usePlayer.getState().forgetPause();
  audio.currentTime = Math.max(0, duration > 0 ? Math.min(duration, wanted) : wanted);
  listeningProgress.moved(current, audio.currentTime, duration);
}

/** Local playback is about to continue at `localSec`. After a longer pause this gives
 * the place a little earlier to continue from, once; otherwise null. */
export function rewindAfterPause(localSec: number): number | null {
  const { current, pause, forgetPause } = usePlayer.getState();
  if (!current || !pause) return null;
  forgetPause();
  if (Math.abs(localSec - pause.positionSec) > PAUSE_MOVED_SEC) return null;
  const target = rewoundPosition(localSec, Date.now() - pause.at);
  if (!(target < localSec)) return null;
  listeningProgress.replaying(current, target, localSec);
  return target;
}

let latestStart = 0;

/** The store copies its queue for small updates, so compare what is in it. */
const sameTracks = (a: Track[], b: Track[]) => a.length === b.length && a.every((track, i) => track.id === b[i].id);

/** Play a book: from `seconds` when a chapter was chosen, otherwise from the place
 * the server knows now (the page may have been open for hours). Resolves to false
 * when something newer was started meanwhile or the book could not be opened. */
export async function playBook(book: Book, seconds?: number): Promise<boolean> {
  const request = ++latestStart;
  const before = usePlayer.getState();
  if (before.current?.kind === 'audiobook' && bookIdOf(before.current.id) === book.id && getAudioEngine()) {
    if (seconds != null) seekInBook(seconds);
    usePlayer.getState().setPlaying(true);
    return true;
  }
  let files: BookFile[];
  let latest: Book | null;
  try {
    [files, latest] = await Promise.all([
      api.books.tracks(book.id),
      seconds == null ? api.books.item(book.id).catch(() => null) : Promise.resolve(null),
    ]);
  } catch (error: any) {
    // Never fall back to one file here: playing part 1 against a whole-book
    // position would be saved as the listener's new place.
    if (request === latestStart) toast('Could not open this book', 'error', error?.message || 'Try again in a moment.');
    return false;
  }
  // A later tap on another book or song wins, whichever answer arrives first.
  // The old queue moving on by itself keeps its identity and does not count.
  if (request !== latestStart || !sameTracks(usePlayer.getState().queue, before.queue)) return false;
  if (!files?.length) { toast('Could not open this book', 'error', 'It has no audio files.'); return false; }
  const known = latest || book;
  const at = seconds ?? ((known.progressPct || 0) >= 100 ? 0 : known.currentTimeSec || 0);
  // Opened again at the place this device left it: the same going back as after a pause.
  const last = seconds == null ? listeningProgress.lastHeard(book.id, at) : null;
  const { queue, index } = buildBookQueue(book, files, last?.positionSec ?? at);
  if (last) {
    const start = queue[index], savedLocalSec = at - (start.timelineOffsetSec || 0);
    const from = rewoundPosition(start.startAt || 0, Date.now() - last.at);
    queue[index] = { ...start, startAt: from || undefined };
    if (from < savedLocalSec) listeningProgress.replaying(start, from, savedLocalSec);
  }
  listeningProgress.starting(book.id);
  usePlayer.getState().playQueue(queue, index);
  return true;
}
