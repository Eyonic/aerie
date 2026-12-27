import { beforeEach, describe, expect, it, vi } from 'vitest';

const audio: any = { currentTime: 0, duration: 600, readyState: 4 };
const books: any = { tracks: vi.fn(), item: vi.fn(), progress: vi.fn(async () => ({})), coverUrl: (url: string) => url, trackUrl: (url: string) => url };
vi.mock('../src/lib/audio-engine', async original => ({ ...(await original<any>()), getAudioEngine: () => audio }));
vi.mock('../src/lib/api', async original => { const real = await original<any>(); return { ...real, api: { ...real.api, books } }; });

const { usePlayer } = await import('../src/lib/store');
const { buildBookQueue, locateInBook, playBook, skipSeconds } = await import('../src/lib/book-playback');
const { ListeningProgress } = await import('../src/lib/listening-progress');

const file = (ino: string, durationSec = 600) => ({ ino, title: `Part ${ino}`, durationSec, streamUrl: `/api/books/file/${ino}` });
const files = [file('a'), file('b'), file('c')];
const book: any = { id: 'book1', libraryItemId: 'book1', title: 'Long Book', mediaType: 'book', durationSec: 1800, currentTimeSec: 60, progressPct: 3 };
const player = () => usePlayer.getState();

beforeEach(() => {
  player().clear();
  audio.currentTime = 0; audio.duration = 600; audio.readyState = 4;
  books.tracks.mockReset().mockResolvedValue(files);
  books.item.mockReset().mockResolvedValue({ ...book });
});

describe('book timeline', () => {
  it('finds the file for a place in the book', () => {
    const { queue, index } = buildBookQueue(book, files, 1250);
    expect(index).toBe(2);
    expect(queue[2]).toMatchObject({ startAt: 50, timelineOffsetSec: 1200, totalDurationSec: 1800, workTitle: 'Long Book' });
    expect(locateInBook(queue, 0, 600)).toEqual({ index: 1, localSec: 0 });
    expect(locateInBook(queue, 0, 99_999)?.index).toBe(2);
  });

  it('skips back into the previous file and forward into the next one', async () => {
    await playBook(book, 610);
    expect(player().index).toBe(1);
    audio.currentTime = 10;
    skipSeconds(-15);
    expect(player().index).toBe(0);
    expect(player().current?.startAt).toBe(595);
    audio.currentTime = 590;
    skipSeconds(30);
    expect(player().index).toBe(1);
    expect(player().current?.startAt).toBe(20);
  });

  it('jumps from the waiting start position while the file still loads', async () => {
    await playBook(book, 100);
    audio.readyState = 0; audio.currentTime = 0;
    skipSeconds(30);
    expect(player().index).toBe(0);
    expect(player().current?.startAt).toBe(130);
    expect(audio.currentTime).toBe(0);
  });

  it('stays paused when skipping over a file border while paused', async () => {
    await playBook(book, 610);
    player().setPlaying(false);
    audio.currentTime = 5;
    skipSeconds(-15);
    expect(player()).toMatchObject({ index: 0, playing: false });
  });
});

describe('starting a book', () => {
  it('starts where the server is now, not where the page was loaded', async () => {
    books.item.mockResolvedValue({ ...book, currentTimeSec: 1300, progressPct: 72 });
    expect(await playBook(book)).toBe(true);
    expect(player().index).toBe(2);
    expect(player().current?.startAt).toBe(100);
  });

  it('starts a finished book at the beginning', async () => {
    books.item.mockResolvedValue({ ...book, currentTimeSec: 1799, progressPct: 100 });
    await playBook(book);
    expect(player().index).toBe(0);
    expect(player().current?.startAt).toBeUndefined();
  });

  it('plays the book tapped last, whichever answer comes first', async () => {
    let slow: (value: any) => void = () => {};
    books.tracks.mockImplementationOnce(() => new Promise(resolve => { slow = resolve; }));
    const first = playBook(book);
    const second = playBook({ ...book, id: 'book2' });
    await second; slow(files);
    expect(await first).toBe(false);
    expect(player().current?.id).toBe('book2:a');
  });

  it('still plays the tapped book when the previous one only finished loading', async () => {
    await playBook(book, 100);
    const second = playBook({ ...book, id: 'book2' });
    player().consumeStartAt(); // copies the queue
    expect(await second).toBe(true);
    expect(player().current?.id).toBe('book2:a');
  });

  it('does not take over a song started meanwhile', async () => {
    const start = playBook(book);
    player().playQueue([{ id: 'song', title: 'Song', streamUrl: '/api/media/stream/song', kind: 'music' }], 0);
    expect(await start).toBe(false);
    expect(player().current?.id).toBe('song');
  });

  it('changes nothing when the file list cannot be loaded', async () => {
    books.tracks.mockRejectedValue(new Error('offline'));
    expect(await playBook(book)).toBe(false);
    expect(player().current).toBeNull();
  });
});

describe('listening progress', () => {
  const track: any = { id: 'book1:c', title: 't', streamUrl: '/x', kind: 'audiobook', durationSec: 600, timelineOffsetSec: 1200, totalDurationSec: 1800 };
  let now = 1_000_000, sent: any[], stored: any, down: boolean;
  const make = () => new ListeningProgress(async (id, position, duration) => { if (down) throw new Error('offline'); sent.push([id, position, duration]); },
    { read: () => stored, write: value => { stored = value; } }, () => now);
  beforeEach(() => { sent = []; stored = null; down = false; now = 1_000_000; });

  it('sends nothing when nothing was heard, so a paused tab never overwrites another device', async () => {
    const progress = make();
    await progress.flush();
    progress.heard(track, 50, 600); await progress.flush();
    await progress.flush(); await progress.flush();
    expect(sent).toEqual([['book1', 1250, 1800]]);
  });

  it('keeps the place through a short outage but not through a long one', async () => {
    const progress = make();
    down = true;
    progress.heard(track, 50, 600); await progress.flush();
    down = false; await progress.flush();
    expect(sent).toHaveLength(1);
    down = true;
    progress.heard(track, 90, 600); await progress.flush();
    down = false; now += 11 * 60_000; await progress.flush();
    expect(sent).toHaveLength(1);
  });

  it('never saves the place of one person for the next one who signs in', async () => {
    let user = 1;
    const progress = new ListeningProgress(async (id, position) => { if (down) throw new Error('signed out'); sent.push([id, position]); },
      { read: () => stored, write: value => { stored = value; } }, () => now, () => user);
    down = true; progress.heard(track, 50, 600); await progress.flush();
    down = false; user = 2; await progress.flush();
    expect(sent).toEqual([]);
  });

  it('does not save or compare the clock of a loose downloaded part', async () => {
    const progress = make(), part = { ...track, timelineOffsetSec: undefined };
    progress.heard(part, 50, 600); await progress.flush();
    expect(sent).toEqual([]);
    expect(progress.shouldCheck(part)).toBe(false);
  });

  it('saves the old book before the new one', async () => {
    const progress = make();
    progress.heard(track, 50, 600);
    progress.heard({ ...track, id: 'book2:a', timelineOffsetSec: 0 }, 5, 600);
    await progress.flush();
    expect(sent.map(entry => entry[0])).toEqual(['book1', 'book2']);
  });

  it('recognises that another device moved on', async () => {
    const progress = make();
    progress.heard(track, 50, 600); await progress.flush();
    expect(progress.shouldCheck(track)).toBe(false);
    now += 60_000;
    expect(progress.shouldCheck(track)).toBe(true);
    expect(progress.movedElsewhere(track, 50, 1250)).toBe(false); // our own report
    expect(progress.movedElsewhere(track, 50, 1700)).toBe(true);
    expect(progress.movedElsewhere(track, 50, 0)).toBe(false);
  });

  it('ignores music', async () => {
    const progress = make();
    progress.heard({ ...track, kind: 'music' }, 50, 600); await progress.flush();
    expect(sent).toEqual([]);
  });
});
