export type TapSide = -1 | 0 | 1;

/** Left third, middle or right third of the picture. */
export function tapSide(x: number, left: number, width: number): TapSide {
  if (!(width > 0)) return 0;
  const place = (x - left) / width;
  return place < 1 / 3 ? -1 : place > 2 / 3 ? 1 : 0;
}

/** Two taps this close together on the same side are a jump. */
export const DOUBLE_TAP_MS = 300;

/**
 * Finger taps on the film. A second tap on the same side jumps back or forward,
 * and so does every next one. A single tap at the side therefore waits a moment
 * before it counts as play/pause; a tap in the middle never waits.
 */
export class TouchTaps {
  private last: { at: number; side: TapSide } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly on: { toggle: () => void; jump: (side: -1 | 1) => void }) {}

  /** `onlyReveals`: this tap just brought the hidden controls back. */
  tap(side: TapSide, now: number, onlyReveals: boolean): void {
    const again = side !== 0 && this.last?.side === side && now - this.last.at <= DOUBLE_TAP_MS;
    this.cancel();
    this.last = { at: now, side };
    if (again) this.on.jump(side as -1 | 1);
    else if (onlyReveals) return;
    else if (side === 0) this.on.toggle();
    else this.timer = setTimeout(() => { this.timer = null; this.on.toggle(); }, DOUBLE_TAP_MS);
  }

  cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.last = null;
  }
}
