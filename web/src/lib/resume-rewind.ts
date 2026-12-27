// After a longer pause people have lost the thread: go back a little by itself, so
// nobody needs a button for it. Music is never touched.
const MINUTE = 60_000;

/** Seconds to go back when playback continues after `pausedMs` of wall-clock pause. */
export function resumeRewindSec(pausedMs: number): number {
  if (!Number.isFinite(pausedMs) || pausedMs < MINUTE) return 0;
  if (pausedMs < 10 * MINUTE) return 5;
  if (pausedMs < 60 * MINUTE) return 10;
  return 20;
}

/** The new position; never before `floorSec` (start of the film, or of the loaded audiobook part). */
export function rewoundPosition(positionSec: number, pausedMs: number, floorSec = 0): number {
  return Math.max(floorSec, positionSec - resumeRewindSec(pausedMs));
}
