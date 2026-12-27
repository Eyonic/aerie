import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const audio: any = { currentTime: 0, duration: 600, readyState: 4 };
const books: any = { tracks: vi.fn(), item: vi.fn(), progress: vi.fn(async () => ({})), coverUrl: (url: string) => url, trackUrl: (url: string) => url };
vi.mock('../src/lib/audio-engine', async original => ({ ...(await original<any>()), getAudioEngine: () => audio }));
vi.mock('../src/lib/api', async original => { const real = await original<any>(); return { ...real, api: { ...real.api, books } }; });

const entries = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => entries.get(key) ?? null, setItem: (key: string, value: string) => { entries.set(key, value); },
  removeItem: (key: string) => { entries.delete(key); }, clear: () => entries.clear(), key: () => null, length: 0,
});
vi.stubGlobal('location', { origin: 'https://aerie.test' });

const { usePlayer, useAuth, activatePlayerSession, deactivatePlayerSession, flushPlayerSession } = await import('../src/lib/store');
const { playBook, rewindAfterPause, seekInBook, skipSeconds } = await import('../src/lib/book-playback');
const { listeningProgress, ListeningProgress } = await import('../src/lib/listening-progress');

const MIN = 60_000;
const file = (ino: string) => ({ ino, title: `Part ${ino}`, durationSec: 600, streamUrl: `/api/books/file/${ino}` });
const book: any = { id: 'book1', title: 'Long Book', mediaType: 'book', durationSec: 1800, currentTimeSec: 0, progressPct: 3 };
const player = () => usePlayer.getState();
/** What the <audio> element does when the listener stops at this place. */
const pauseAt = (sec: number) => { audio.currentTime = sec; player().setProgress(sec, 600); player().setPlaying(false); player().markPaused(sec); };
const wait = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  deactivatePlayerSession(true);
  entries.clear();
  player().clear();
  useAuth.setState({ user: { id: 7 } as any });
  audio.currentTime = 0;
  books.tracks.mockReset().mockResolvedValue([file('a'), file('b'), file('c')]);
  books.item.mockReset().mockResolvedValue({ ...book });
  books.progress.mockClear();
});
afterEach(() => { vi.useRealTimers(); });

describe('continuing after a pause', () => {
  it('goes back a little after a long pause, and only once', async () => {
    await playBook(book, 700);
    pauseAt(100); wait(11 * MIN);
    expect(rewindAfterPause(100)).toBe(90);
    expect(rewindAfterPause(90)).toBeNull();
    expect(player().pause).toBeNull();
  });

  it('stays in place after a short pause', async () => {
    await playBook(book, 700);
    pauseAt(100); wait(50_000);
    expect(rewindAfterPause(100)).toBeNull();
  });

  it('never goes back past the start of the file', async () => {
    await playBook(book, 603);
    pauseAt(3); wait(5 * 60 * MIN);
    expect(rewindAfterPause(3)).toBe(0);
  });

  it('never touches music', () => {
    player().playQueue([{ id: 'song', title: 'Song', streamUrl: '/s', kind: 'music' }]);
    pauseAt(100); wait(60 * MIN);
    expect(player().pause).toBeNull();
    expect(rewindAfterPause(100)).toBeNull();
  });

  it('respects a place chosen during the pause', async () => {
    await playBook(book, 700);
    pauseAt(100); wait(60 * MIN); skipSeconds(-15);
    expect(rewindAfterPause(audio.currentTime)).toBeNull();
    pauseAt(100); wait(60 * MIN); seekInBook(700); // the very same place, but chosen
    expect(rewindAfterPause(audio.currentTime)).toBeNull();
    pauseAt(100); wait(60 * MIN); player().setProgress(300, 600); // slider or lock screen
    expect(rewindAfterPause(300)).toBeNull();
    pauseAt(100); wait(60 * MIN); // moved on the element, its event is still on the way
    expect(rewindAfterPause(300)).toBeNull();
  });

  it('forgets the pause when something else is loaded', async () => {
    await playBook(book, 700);
    pauseAt(100); wait(60 * MIN);
    await playBook({ ...book, id: 'book2' }, 700);
    expect(rewindAfterPause(100)).toBeNull();
    pauseAt(100); wait(60 * MIN); player().next();
    expect(rewindAfterPause(100)).toBeNull();
  });
});

describe('starting again later', () => {
  it('remembers over a closed app when the book was last playing', async () => {
    activatePlayerSession(7);
    await playBook(book, 700);
    pauseAt(100); flushPlayerSession();
    wait(20 * MIN); flushPlayerSession(); // the paused page is closed later
    deactivatePlayerSession(false); player().clear();
    wait(20 * MIN); activatePlayerSession(7);
    expect(player()).toMatchObject({ playing: false, currentTime: 100 });
    expect(rewindAfterPause(100)).toBe(90); // 40 minutes, not 20
  });

  it('also when it was still playing when the app closed', async () => {
    activatePlayerSession(7);
    await playBook(book, 700);
    player().setProgress(100, 600);
    deactivatePlayerSession(false); player().clear();
    wait(120 * MIN); activatePlayerSession(7);
    expect(rewindAfterPause(100)).toBe(80);
  });

  it('starts a book a little earlier when this device left it there', async () => {
    await playBook(book, 650);
    listeningProgress.heard(player().current, 100, 600); await listeningProgress.flush();
    player().clear(); wait(120 * MIN);
    books.item.mockResolvedValue({ ...book, currentTimeSec: 700 });
    await playBook(book);
    expect(player()).toMatchObject({ index: 1, currentTime: 80 });
    expect(player().current?.startAt).toBe(80);
  });

  it('starts exactly at the place another device or a chapter choice left', async () => {
    await playBook(book, 650);
    listeningProgress.heard(player().current, 100, 600); await listeningProgress.flush();
    player().clear(); wait(120 * MIN);
    books.item.mockResolvedValue({ ...book, currentTimeSec: 900 });
    await playBook(book);
    expect(player().current?.startAt).toBe(300);
    listeningProgress.moved(player().current, 400, 600); await listeningProgress.flush();
    player().clear(); wait(120 * MIN);
    books.item.mockResolvedValue({ ...book, currentTimeSec: 1000 });
    await playBook(book);
    expect(player().current?.startAt).toBe(400);
  });
});

describe('closed while hearing a bit again', () => {
  /** Heard up to 700 in the book, back to 680 after two hours, closed again at 683. */
  const closeHalfway = async () => {
    await playBook(book, 650);
    listeningProgress.heard(player().current, 100, 600); await listeningProgress.flush();
    player().clear(); wait(120 * MIN);
    books.item.mockResolvedValue({ ...book, currentTimeSec: 700 });
    await playBook(book);
    listeningProgress.heard(player().current, 83, 600); await listeningProgress.flush();
    expect(books.progress).toHaveBeenLastCalledWith('book1', 700, 1800); // the server keeps the furthest place
    player().clear();
  };

  it('goes on where it was closed when opened at once', async () => {
    await closeHalfway();
    await playBook(book);
    expect(player().current?.startAt).toBe(83);
    listeningProgress.heard(player().current, 90, 600); await listeningProgress.flush();
    expect(books.progress).toHaveBeenLastCalledWith('book1', 700, 1800);
    listeningProgress.heard(player().current, 101, 600); await listeningProgress.flush();
    expect(books.progress).toHaveBeenLastCalledWith('book1', 701, 1800);
  });

  it('goes back from there after a long time, and never lowers the saved place', async () => {
    await closeHalfway(); wait(120 * MIN);
    await playBook(book);
    expect(player().current?.startAt).toBe(63);
    listeningProgress.heard(player().current, 64, 600); await listeningProgress.flush();
    expect(books.progress).toHaveBeenLastCalledWith('book1', 700, 1800);
  });

  it('knows the place after a reload, but another device wins', async () => {
    await closeHalfway();
    const sent = JSON.parse([...entries.values()].find(value => value.includes('heardAt'))!);
    const reloaded = new ListeningProgress(async () => {}, { read: () => sent, write: () => {} });
    expect(reloaded.lastHeard('book1', 700)).toEqual({ at: Date.now(), positionSec: 683 });
    expect(reloaded.lastHeard('book1', 900)).toBeNull();
    books.item.mockResolvedValue({ ...book, currentTimeSec: 900 });
    await playBook(book);
    expect(player().current?.startAt).toBe(300);
  });
});

describe('saved place while hearing a bit again', () => {
  const track: any = { id: 'book1:c', title: 't', streamUrl: '/x', kind: 'audiobook', durationSec: 600, timelineOffsetSec: 1200, totalDurationSec: 1800 };
  const setup = () => { const sent: number[] = []; return { sent, progress: new ListeningProgress(async (_id, sec) => { sent.push(sec); }, { read: () => null, write: () => {} }) }; };

  it('does not run backwards', async () => {
    const { sent, progress } = setup();
    for (const sec of [595]) { progress.heard(track, sec); await progress.flush(); }
    progress.replaying(track, 575, 595);
    for (const sec of [575, 580, 594, 596]) { progress.heard(track, sec); await progress.flush(); }
    expect(sent).toEqual([1795, 1795, 1795, 1795, 1796]);
  });

  it('keeps the furthest place when paused again halfway', async () => {
    const { sent, progress } = setup();
    progress.replaying(track, 575, 595); progress.heard(track, 577);
    progress.replaying(track, 557, 577); progress.heard(track, 560); await progress.flush();
    expect(sent).toEqual([1795]);
  });

  it('follows the listener who goes back on purpose', async () => {
    const { sent, progress } = setup();
    progress.replaying(track, 575, 595);
    progress.moved(track, 580); await progress.flush();
    progress.heard(track, 581); await progress.flush();
    expect(sent).toEqual([1780, 1781]);
  });
});
