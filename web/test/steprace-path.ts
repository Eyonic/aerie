import type { Point } from '../src/lib/steprace';

// Independent numerical SVG M/C sampler for the authored cubic routes. JSDOM
// doesn't implement SVG geometry. Dense subdivision approximates arc length.
export function sampleRoad(d: string) {
  const tokens = d.match(/[MC]|-?\d+(?:\.\d+)?/g)!;
  let cursor = 0;
  const number = () => Number(tokens[cursor++]);
  if (tokens[cursor++] !== 'M') throw new Error('Expected initial move');
  let from = { x: number(), y: number() };
  const points: { point: Point; length: number }[] = [{ point: from, length: 0 }];
  while (cursor < tokens.length) {
    if (tokens[cursor++] !== 'C') throw new Error('Expected cubic');
    const a = { x: number(), y: number() }, b = { x: number(), y: number() }, to = { x: number(), y: number() };
    for (let step = 1; step <= 300; step++) {
      const t = step / 300, u = 1 - t;
      const point = { x: u ** 3 * from.x + 3 * u ** 2 * t * a.x + 3 * u * t ** 2 * b.x + t ** 3 * to.x,
        y: u ** 3 * from.y + 3 * u ** 2 * t * a.y + 3 * u * t ** 2 * b.y + t ** 3 * to.y };
      const last = points.at(-1)!;
      points.push({ point, length: last.length + Math.hypot(point.x - last.point.x, point.y - last.point.y) });
    }
    from = to;
  }
  const length = points.at(-1)!.length;
  const pointAt = (at: number): Point => {
    if (at <= 0) return points[0].point;
    if (at >= length) return points.at(-1)!.point;
    let lo = 1, hi = points.length - 1;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (points[mid].length < at) lo = mid + 1; else hi = mid; }
    const before = points[lo - 1], after = points[lo];
    const t = (at - before.length) / (after.length - before.length);
    return { x: before.point.x + (after.point.x - before.point.x) * t, y: before.point.y + (after.point.y - before.point.y) * t };
  };
  return { length, pointAt, points };
}
