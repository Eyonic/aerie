import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DOUBLE_TAP_MS, tapSide, TouchTaps } from '../src/lib/touch-taps';

const toggle = vi.fn(), jump = vi.fn();
let taps: TouchTaps;
beforeEach(() => { vi.useFakeTimers(); toggle.mockClear(); jump.mockClear(); taps = new TouchTaps({ toggle, jump }); });
afterEach(() => vi.useRealTimers());

it('splits the picture in left, middle and right', () => {
  expect([10, 195, 380].map(x => tapSide(x, 0, 390))).toEqual([-1, 0, 1]);
  expect(tapSide(10, 0, 0)).toBe(0);
});

it('jumps on a double tap at the side, again on every next tap, and never pauses', () => {
  taps.tap(1, 0, false); taps.tap(1, 150, false); taps.tap(1, 300, false);
  taps.tap(-1, 2000, true); taps.tap(-1, 2150, true); // the first tap only showed the controls
  vi.runAllTimers();
  expect(jump.mock.calls).toEqual([[1], [1], [-1]]);
  expect(toggle).not.toHaveBeenCalled();
});

it('pauses on one tap: at once in the middle, after a moment at the side', () => {
  taps.tap(0, 0, false);
  expect(toggle).toHaveBeenCalledTimes(1);
  taps.tap(1, 1000, false);
  expect(toggle).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(DOUBLE_TAP_MS);
  expect(toggle).toHaveBeenCalledTimes(2);
  expect(jump).not.toHaveBeenCalled();
});

it('a tap that only brings the controls back does nothing else, and a closed player ignores a waiting tap', () => {
  taps.tap(1, 0, true);
  taps.tap(-1, 1000, false); taps.cancel();
  vi.runAllTimers();
  expect(toggle).not.toHaveBeenCalled();
  expect(jump).not.toHaveBeenCalled();
});
