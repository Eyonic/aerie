import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chapterAt, fadedVolume, sleepRemainingSec, sleepTimer, SLEEP_FADE_SEC, SLEEP_MINUTES } from '../src/lib/sleep-timer';
import { usePlayer } from '../src/lib/store';

const snap = (over: Partial<Parameters<typeof sleepRemainingSec>[1]> = {}) => ({
  currentId: 't1', bookId: 'b1', currentTime: 100, duration: 600, timelineOffsetSec: 1000, playbackRate: 1, ...over,
});

describe('sleep timer maths', () => {
  it('counts minutes on the wall clock', () => {
    expect(sleepRemainingSec({ kind: 'minutes', until: 70_000, minutes: 1 }, snap(), 10_000)).toBe(60);
    expect(sleepRemainingSec({ kind: 'minutes', until: 5_000, minutes: 1 }, snap(), 10_000)).toBe(0);
  });
  it('counts chapters on the book timeline, at the playback speed', () => {
    const mode = { kind: 'chapter' as const, bookId: 'b1', endBookSec: 1300, title: 'Ch 2' };
    expect(sleepRemainingSec(mode, snap())).toBe(200);
    expect(sleepRemainingSec(mode, snap({ playbackRate: 2 }))).toBe(100);
    expect(sleepRemainingSec(mode, snap({ bookId: 'other' }))).toBeNull();
  });
  it('counts the current track and lets go when it changes', () => {
    expect(sleepRemainingSec({ kind: 'track', trackId: 't1' }, snap())).toBe(500);
    expect(sleepRemainingSec({ kind: 'track', trackId: 't1' }, snap({ currentId: 't2' }))).toBeNull();
  });
  it('fades linearly over the last seconds', () => {
    expect(fadedVolume(0.8, 30)).toBe(0.8);
    expect(fadedVolume(0.8, SLEEP_FADE_SEC / 2)).toBeCloseTo(0.4);
    expect(fadedVolume(0.8, 0)).toBe(0);
  });
  it('finds the chapter under the playhead', () => {
    const chapters = [{ start: 0, end: 600 }, { start: 600, end: 1300 }, { start: 1300, end: 0 }];
    expect(chapterAt(chapters, 1100)).toBe(chapters[1]);
    expect(chapterAt(chapters, 5000)).toBe(chapters[2]);
  });
});

describe('sleep timer run', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    usePlayer.setState({
      current: { id: 't1', title: 'x', streamUrl: '/s', kind: 'podcast' }, playing: true, volume: 0.8, muted: false,
      currentTime: 0, duration: 3600,
    } as any);
  });
  afterEach(() => { sleepTimer.stop(); vi.useRealTimers(); });

  it('fades out, pauses, then restores the volume', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(55_000);
    expect(usePlayer.getState().volume).toBeLessThan(0.8);
    expect(usePlayer.getState().volume).toBeGreaterThan(0);
    vi.advanceTimersByTime(5_000);
    expect(usePlayer.getState().playing).toBe(false);
    vi.advanceTimersByTime(500);
    expect(usePlayer.getState().volume).toBe(0.8);
    expect(sleepTimer.mode()).toBeNull();
  });

  it('stands down when the listener changes the volume mid-fade', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(55_000);
    usePlayer.getState().setVolume(0.6);
    vi.advanceTimersByTime(10_000);
    expect(usePlayer.getState().playing).toBe(true);
    expect(usePlayer.getState().volume).toBe(0.6);
    expect(sleepTimer.mode()).toBeNull();
  });

  it('gives the volume back when the listener pauses mid-fade', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(56_000);
    usePlayer.getState().setPlaying(false);
    const faded = usePlayer.getState().volume;
    vi.advanceTimersByTime(300);
    expect(sleepTimer.mode()).toBeNull();
    expect(usePlayer.getState().volume).toBe(faded); // not before the sound has really stopped
    vi.advanceTimersByTime(400);
    expect(usePlayer.getState()).toMatchObject({ playing: false, volume: 0.8 });
  });

  it('keeps a volume chosen mid-fade, also when paused right after', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(56_000);
    usePlayer.getState().setVolume(0.6);
    usePlayer.getState().setPlaying(false);
    vi.advanceTimersByTime(2_000);
    expect(usePlayer.getState().volume).toBe(0.6);
  });

  it('cancel restores a partly faded volume', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(56_000);
    sleepTimer.stop();
    expect(usePlayer.getState().volume).toBe(0.8);
    expect(usePlayer.getState().playing).toBe(true);
  });

  it('offers four lengths', () => { expect([...SLEEP_MINUTES]).toEqual([15, 30, 45, 60]); });

  it('adds to the time that is left', () => {
    sleepTimer.setMinutes(30);
    vi.advanceTimersByTime(20 * 60_000);
    sleepTimer.addMinutes(15);
    expect(sleepTimer.remainingSec()).toBe(25 * 60);
    vi.advanceTimersByTime(24 * 60_000);
    expect(usePlayer.getState()).toMatchObject({ playing: true, volume: 0.8 });
    vi.advanceTimersByTime(60_000);
    expect(usePlayer.getState().playing).toBe(false);
  });

  it('brings the volume back when time is added during the fade, and fades again later', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(56_000);
    expect(usePlayer.getState().volume).toBeLessThan(0.5);
    sleepTimer.addMinutes(15);
    expect(usePlayer.getState().volume).toBe(0.8);
    vi.advanceTimersByTime(60_000);
    expect(usePlayer.getState()).toMatchObject({ playing: true, volume: 0.8 });
    vi.advanceTimersByTime(14 * 60_000 + 5_000);
    expect(usePlayer.getState()).toMatchObject({ playing: false, volume: 0.8 });
  });

  it('stays muted when time is added after muting during the fade', () => {
    sleepTimer.setMinutes(1);
    vi.advanceTimersByTime(56_000);
    usePlayer.getState().setMuted(true);
    sleepTimer.addMinutes(15);
    expect(usePlayer.getState()).toMatchObject({ muted: true, volume: 0.8 });
  });

  it('adds nothing without a running countdown', () => {
    sleepTimer.addMinutes(15);
    expect(sleepTimer.mode()).toBeNull();
    sleepTimer.setEndOfTrack();
    sleepTimer.addMinutes(15);
    expect(sleepTimer.mode()).toEqual({ kind: 'track', trackId: 't1' });
  });
});
