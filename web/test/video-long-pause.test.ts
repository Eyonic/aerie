import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { continuePosition, watchLongPauses } from '../src/components/media';
import { ownVideoStart } from '../src/pages/Videos';

const MINUTE = 60_000;

class FakeVideo extends EventTarget {
  paused = false; ended = false; readyState = 4; duration = 6000; seeks: number[] = [];
  private time = 1000;
  get currentTime() { return this.time; }
  set currentTime(value: number) { this.time = value; this.seeks.push(value); this.dispatchEvent(new Event('seeking')); }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  play() { this.paused = false; this.dispatchEvent(new Event('play')); }
  /** What replacing the source does: the clock says zero and there is no pause event. */
  replaced() { this.time = 0; this.paused = true; }
}

let video: FakeVideo, counts: boolean, watcher: ReturnType<typeof watchLongPauses>;
beforeEach(() => {
  vi.useFakeTimers();
  video = new FakeVideo(); counts = true;
  watcher = watchLongPauses(video as unknown as HTMLVideoElement, () => counts);
});
afterEach(() => { watcher.detach(); vi.useRealTimers(); });
const away = (ms: number) => { vi.setSystemTime(Date.now() + ms); };

describe('continuing a film after a long pause', () => {
  it.each([[59_000, 1000], [MINUTE, 995], [10 * MINUTE, 990], [8 * 60 * MINUTE, 980]])('after %i ms it goes on at %i', (ms, at) => {
    video.pause(); away(ms); video.play();
    expect(video.currentTime).toBe(at);
  });

  it('goes back once for each pause', () => {
    video.pause(); away(2 * MINUTE); video.play(); video.play();
    expect(video.seeks).toEqual([995]);
    video.pause(); away(1000); video.play();
    expect(video.seeks).toEqual([995]);
    video.pause(); away(2 * MINUTE); video.play();
    expect(video.seeks).toEqual([995, 990]);
  });

  it('stays where the viewer moved it during the pause, even when that was back and forth', () => {
    video.pause(); away(2 * MINUTE); video.currentTime = 2000; video.play();
    expect(video.currentTime).toBe(2000);
    video.pause(); video.currentTime = 2005; video.currentTime = 2000; away(2 * MINUTE); video.play();
    expect(video.currentTime).toBe(2000);
  });

  it('leaves it alone after another choice, on a TV, and at the end', () => {
    video.pause(); away(2 * MINUTE); watcher.forget(); video.play();
    counts = false; video.pause(); away(2 * MINUTE); counts = true; video.play();
    video.pause(); away(2 * MINUTE); counts = false; video.play(); counts = true;
    video.ended = true; video.pause(); away(2 * MINUTE); video.ended = false; video.play();
    expect(video.seeks).toEqual([]);
  });

  it('does not take a broken or replaced stream for a pause', () => {
    video.replaced(); away(2 * MINUTE); video.currentTime = 1000; video.play();
    expect(video.currentTime).toBe(1000);
    video.readyState = 0; video.pause(); video.readyState = 4; away(2 * MINUTE); video.play();
    expect(video.currentTime).toBe(1000);
  });

  it('still counts a pause in which the stream was replaced at the same second', () => {
    video.pause(); away(MINUTE); video.replaced(); video.currentTime = 1000; away(MINUTE); video.play();
    expect(video.currentTime).toBe(995);
  });

  it('starts at zero when there is not enough film before it', () => {
    video.currentTime = 3; video.pause(); away(2 * MINUTE); video.play();
    expect(video.currentTime).toBe(0);
  });
});

describe('the watched mark', () => {
  it('is not lost by going back', () => {
    expect(continuePosition(5702, 60 * MINUTE, 6000)).toBeCloseTo(5700.1); // 95% is watched
    expect(continuePosition(5995, 60 * MINUTE, 6000)).toBeCloseTo(5988.1); // own videos finish 12 s before the end
    expect(continuePosition(5699, 60 * MINUTE, 6000)).toBe(5679);
  });
  it('does not need a known length', () => {
    expect(continuePosition(500, 60 * MINUTE, Number.NaN)).toBe(480);
    expect(continuePosition(500, 60 * MINUTE, Infinity)).toBe(480);
  });
});

describe('opening an own video again', () => {
  it('goes back by the time since it was last watched', () => {
    const now = 1_800_000_000_000;
    expect(ownVideoStart(undefined, now)).toBe(0);
    expect(ownVideoStart({ pos: 300, dur: 900, at: now - 1000 }, now)).toBe(300);
    expect(ownVideoStart({ pos: 300, dur: 900, at: now - 24 * 60 * MINUTE }, now)).toBe(280);
    expect(ownVideoStart({ pos: 300, dur: 900, at: now + MINUTE }, now)).toBe(300);
  });
});
