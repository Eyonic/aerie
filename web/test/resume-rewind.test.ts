import { describe, expect, it } from 'vitest';
import { resumeRewindSec, rewoundPosition } from '../src/lib/resume-rewind';

describe('going back after a pause', () => {
  it('leaves short pauses alone and goes back further after longer ones', () => {
    expect([0, 59_999, 60_000, 599_999, 600_000, 3_599_999, 3_600_000].map(resumeRewindSec)).toEqual([0, 0, 5, 5, 10, 10, 20]);
    expect(resumeRewindSec(Number.NaN)).toBe(0);
    expect(resumeRewindSec(-5)).toBe(0);
  });
  it('never goes before the start', () => {
    expect(rewoundPosition(3, 3_600_000)).toBe(0);
    expect(rewoundPosition(104, 3_600_000, 100)).toBe(100);
    expect(rewoundPosition(500, 3_600_000)).toBe(480);
    expect(rewoundPosition(500, 1_000)).toBe(500);
  });
});
