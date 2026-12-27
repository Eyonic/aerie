// Pure geometry + formatting for the StepRace page. Kept free of React and the
// DOM (the path sampler is injected) so placement and clustering are testable.

export const DAILY_GOAL = 10_000;

/** Keep only participants with steps in the chosen period, preserving their order. */
export function racing<T>(users: readonly T[], value: (user: T) => number): T[] {
  return users.filter(user => value(user) > 0);
}

export interface Point { x: number; y: number }
export interface Road {
  width: number; height: number; d: string; start: Point; finish: Point;
  finishLabelSide: 'left' | 'right';
  replayCorner: 'bottom-left' | 'bottom-right' | 'top-left';
}

// Authored together with map-*.webp; coordinates are in the 380 × 560 viewBox.
const roads: Record<string, Road> = {
  theme_night: {
    finishLabelSide: 'right',
    width: 380, height: 560,
    d: 'M62 500 C76.7 496.3 118.7 478.3 150 478 C181.3 477.7 220.8 504.3 250 498 C279.2 491.7 321.7 461.0 325 440 C328.3 419.0 297.5 381.2 270 372 C242.5 362.8 193.3 389.5 160 385 C126.7 380.5 82.5 365.0 70 345 C57.5 325.0 66.7 280.8 85 265 C103.3 249.2 145.8 248.3 180 250 C214.2 251.7 265.8 282.5 290 275 C314.2 267.5 331.7 225.8 325 205 C318.3 184.2 279.2 155.0 250 150 C220.8 145.0 179.2 178.3 150 175 C120.8 171.7 76.7 145.8 75 130 C73.3 114.2 104.2 87.3 140 80 C175.8 72.7 265.0 85.0 290 86',
    start: { x: 62, y: 500 }, finish: { x: 290, y: 86 },
    replayCorner: 'bottom-right',
  },
  theme_forest: {
    finishLabelSide: 'left',
    width: 380, height: 560,
    d: 'M320 505 C303.3 502.2 255.0 487.5 220 488 C185.0 488.5 137.5 516.0 110 508 C82.5 500.0 53.3 460.5 55 440 C56.7 419.5 90.8 391.3 120 385 C149.2 378.7 196.7 407.0 230 402 C263.3 397.0 308.3 375.7 320 355 C331.7 334.3 320.0 288.5 300 278 C280.0 267.5 234.2 290.8 200 292 C165.8 293.2 119.2 299.5 95 285 C70.8 270.5 49.2 225.0 55 205 C60.8 185.0 100.8 167.2 130 165 C159.2 162.8 197.5 193.7 230 192 C262.5 190.3 314.2 172.3 325 155 C335.8 137.7 319.2 98.5 295 88 C270.8 77.5 199.2 91.3 180 92',
    start: { x: 320, y: 505 }, finish: { x: 180, y: 92 },
    replayCorner: 'bottom-left',
  },
  theme_beach: {
    finishLabelSide: 'right',
    width: 380, height: 560,
    d: 'M60 500 C78.3 502.0 131.7 513.7 170 512 C208.3 510.3 263.3 506.2 290 490 C316.7 473.8 336.7 434.2 330 415 C323.3 395.8 280.0 376.2 250 375 C220.0 373.8 181.7 408.8 150 408 C118.3 407.2 72.5 389.7 60 370 C47.5 350.3 56.7 304.5 75 290 C93.3 275.5 139.2 281.3 170 283 C200.8 284.7 233.3 305.5 260 300 C286.7 294.5 325.0 270.0 330 250 C335.0 230.0 313.3 188.3 290 180 C266.7 171.7 223.3 198.3 190 200 C156.7 201.7 110.0 205.0 90 190 C70.0 175.0 56.7 127.5 70 110 C83.3 92.5 133.3 88.0 170 85 C206.7 82.0 270.0 90.8 290 92',
    start: { x: 60, y: 500 }, finish: { x: 290, y: 92 },
    replayCorner: 'bottom-right',
  },
  theme_neon: {
    finishLabelSide: 'right',
    width: 380, height: 560,
    d: 'M55 500 C77.5 498.7 145.0 502.0 190 492 C235.0 482.0 306.7 457.8 325 440 C343.3 422.2 324.2 395.3 300 385 C275.8 374.7 220.0 387.2 180 378 C140.0 368.8 76.7 348.8 60 330 C43.3 311.2 56.7 274.7 80 265 C103.3 255.3 159.2 278.7 200 272 C240.8 265.3 309.2 242.8 325 225 C340.8 207.2 319.2 172.8 295 165 C270.8 157.2 219.2 183.8 180 178 C140.8 172.2 72.5 146.7 60 130 C47.5 113.3 81.7 84.3 105 78 C128.3 71.7 165.8 91.7 200 92 C234.2 92.3 291.7 82.0 310 80',
    start: { x: 55, y: 500 }, finish: { x: 310, y: 80 },
    replayCorner: 'bottom-right',
  },
  theme_snow: {
    finishLabelSide: 'left',
    width: 380, height: 560,
    d: 'M50 505 C73.3 501.7 145.0 485.0 190 485 C235.0 485.0 295.8 515.8 320 505 C344.2 494.2 353.3 437.8 335 420 C316.7 402.2 254.2 398.3 210 398 C165.8 397.7 95.8 428.0 70 418 C44.2 408.0 36.7 355.2 55 338 C73.3 320.8 138.3 315.5 180 315 C221.7 314.5 283.0 344.5 305 335 C327.0 325.5 331.2 274.5 312 258 C292.8 241.5 227.8 236.5 190 236 C152.2 235.5 102.5 265.2 85 255 C67.5 244.8 67.5 191.5 85 175 C102.5 158.5 158.3 156.8 190 156 C221.7 155.2 261.7 179.7 275 170 C288.3 160.3 285.0 112.7 270 98 C255.0 83.3 199.2 84.7 185 82',
    start: { x: 50, y: 505 }, finish: { x: 185, y: 82 },
    replayCorner: 'top-left',
  },
};

export function roadFor(themeCode: string): Road {
  return Object.hasOwn(roads, themeCode) ? roads[themeCode] : roads.theme_night;
}

export interface MapLabelBox { x: number; y: number; width: number; height: number }
export function endpointLabel(road: Road, finish: boolean): MapLabelBox {
  const point = finish ? road.finish : road.start;
  const width = 46, height = 16;
  const x = finish ? point.x + (road.finishLabelSide === 'right' ? 28 : -28 - width) : point.x - width / 2;
  return { x: Math.max(2, Math.min(road.width - width - 2, x)), y: point.y + (finish ? -8 : 30), width, height };
}

/** Minimise covered area across faces, crowns, endpoint text and map obstacles. */
export function racerLabel(place: Placement, others: Placement[], road: Road, leaderId: number | null, width: number, obstacles: MapLabelBox[] = []) {
  const height = 18, gap = 4;
  const blocked = [endpointLabel(road, false), endpointLabel(road, true), ...obstacles];
  for (const other of others) {
    blocked.push({ x: other.x - 24, y: other.y - 24, width: 48, height: 48 });
    if (other.id === leaderId) blocked.push({ x: other.x - 14, y: other.y - 34, width: 28, height: 14 });
  }
  const candidates = (['above', 'below', 'left', 'right'] as const).map(side => {
    const x = side === 'left' ? place.x - 22 - gap - width : side === 'right' ? place.x + 22 + gap : place.x - width / 2;
    const y = side === 'above' ? place.y - 22 - gap - height - (place.id === leaderId ? 12 : 0) : side === 'below' ? place.y + 22 + gap : place.y - height / 2;
    const box = { x: Math.max(2, Math.min(road.width - width - 2, x)), y: Math.max(2, Math.min(road.height - height - 2, y)), width, height, side };
    const overlap = blocked.reduce((sum, obstacle) => sum
      + Math.max(0, Math.min(box.x + width, obstacle.x + obstacle.width + 2) - Math.max(box.x, obstacle.x - 2))
      * Math.max(0, Math.min(box.y + height, obstacle.y + obstacle.height + 2) - Math.max(box.y, obstacle.y - 2)), 0);
    return { ...box, overlap };
  });
  return candidates.reduce((best, candidate) => candidate.overlap < best.overlap ? candidate : best);
}

const round = (value: number) => Math.round(value * 100) / 100;
export const clamp01 = (value: number) => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);
export const raceFraction = (total: number, goal: number) => (goal > 0 ? clamp01(total / goal) : 0);

export interface Racer { id: number; total: number }
export interface Placement {
  id: number; rank: number; fraction: number;
  /** Where the marker is drawn along the road (spread inside a cluster). */
  length: number; x: number; y: number;
  cluster: number; clusterSize: number;
}

/**
 * Places racers along the road. People within one marker-width of each other
 * would hide each other's photos, so each such cluster is re-spaced along the
 * road behind their true positions (order preserved, leader in front) and zig-zagged
 * across it, giving an overlapping "pack" that still reads as one position.
 */
export function placeRacers(
  racers: Racer[], goal: number, pathLength: number, pointAt: (length: number) => Point,
  options: { marker?: number; spacing?: number; lift?: number; bounds?: { width: number; height: number } } = {},
): Placement[] {
  const marker = options.marker ?? 44;
  const spacing = options.spacing ?? marker * 0.62;
  const lift = options.lift ?? marker * 0.34;
  const ranked = racing(racers, racer => racer.total).map((racer, index) => ({ racer, index }))
    .sort((a, b) => b.racer.total - a.racer.total || a.index - b.index)
    .map(({ racer }, index) => ({ id: racer.id, rank: index + 1, fraction: raceFraction(racer.total, goal) }));

  const clusters: typeof ranked[] = [];
  for (const entry of ranked) {
    const current = clusters.at(-1);
    const previous = current?.at(-1);
    if (current && previous && (previous.fraction - entry.fraction) * pathLength < marker) current.push(entry);
    else clusters.push([entry]);
  }

  const placements: Placement[] = [];
  clusters.forEach((members, cluster) => {
    const size = members.length;
    // The pack is anchored at its LEADER's true position and trails backwards:
    // nobody is ever drawn further along the road than they really are (a
    // centred pack used to fan people with zero steps out ahead of the start).
    const front = Math.min(pathLength, members[0].fraction * pathLength);
    members.forEach((member, index) => {
      let length = size === 1 ? member.fraction * pathLength : Math.max(0, Math.min(member.fraction * pathLength, front - index * spacing));
      // Earlier clusters may also have trailed backwards into this pack.
      length = Math.min(length, placements.at(-1)?.length ?? pathLength);
      const position = (at: number, offset: number) => {
        const point = pointAt(at);
        const before = pointAt(Math.max(0, at - 1)), after = pointAt(Math.min(pathLength, at + 1));
        const dx = after.x - before.x, dy = after.y - before.y;
        const norm = Math.hypot(dx, dy) || 1;
        return { x: round(point.x - dy / norm * offset), y: round(point.y + dx / norm * offset) };
      };
      const inside = (point: Point) => !options.bounds || (
        point.x >= marker / 2 && point.x <= options.bounds.width - marker / 2 &&
        point.y >= marker / 2 && point.y <= options.bounds.height - marker / 2
      );
      const clear = (point: Point) => placements.every(other => Math.hypot(point.x - other.x, point.y - other.y) >= marker * 0.4 + 0.02);
      let point = pointAt(length);
      if (member.fraction > 0) {
        const offset = size > 1 ? lift * (index % 2 === 0 ? -1 : 1) : 0;
        // On tight bends try the opposite shoulder or centre, then retreat. Never
        // clamp screen coordinates: that could push a marker forward on a bend.
        search: for (let at = length; at >= 0; at = Math.max(0, at - 2)) {
          for (const side of [offset, -offset, 0]) {
            const candidate = position(at, side);
            if (inside(candidate) && clear(candidate)) { length = at; point = candidate; break search; }
          }
          if (at === 0) { length = 0; point = pointAt(0); break; }
        }
      }
      // Very early packs can exhaust the road behind them.
      placements.push({ id: member.id, rank: member.rank, fraction: member.fraction, length, x: round(point.x), y: round(point.y), cluster, clusterSize: size });
    });
  });
  return placements;
}

// ---- formatting ----

export const formatSteps = (value: number) => Math.round(value || 0).toLocaleString('en-US');
export function compactSteps(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(Math.round(value));
}

export function monthLabel(month: string, locale = 'en-GB'): string {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year, index - 1, 1)).toLocaleDateString(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}
export function dayLabel(day: string, locale = 'en-GB'): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
export function shiftMonth(month: string, delta: number): string {
  const [year, index] = month.split('-').map(Number);
  const date = new Date(Date.UTC(year, index - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function daysLeftLabel(daysInMonth: number, dayOfMonth: number | null): string {
  if (dayOfMonth === null) return 'Final result';
  const left = daysInMonth - dayOfMonth;
  if (left <= 0) return 'Last day — resets tomorrow';
  return `${left} day${left === 1 ? '' : 's'} left — resets on the 1st`;
}

export function syncedAgo(value: string | number | null | undefined, now = Date.now()): string {
  if (value === null || value === undefined || value === '') return 'never synced';
  const at = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(at)) return 'never synced';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 2) return 'synced just now';
  if (minutes < 60) return `synced ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `synced ${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? 'synced yesterday' : `synced ${days} days ago`;
}

// Replay dates are calendar dates from the server, never the device's timezone.
export function monthDays(month: string, through?: number | null): string[] {
  const [year, index] = month.split('-').map(Number);
  const count = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return Array.from({ length: Math.max(0, Math.min(count, through ?? count)) }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}
type DailySteps = readonly { day: string; steps: number }[];
export function totalThroughDay(daily: DailySteps, month: string, day: string | null): number {
  if (!day) return 0;
  return daily.reduce((sum, row) => sum + (row.day.startsWith(`${month}-`) && row.day <= day && Number.isFinite(row.steps) ? Math.max(0, row.steps) : 0), 0);
}
export function passedOnDay(daily: DailySteps, month: string, target: number, through?: string): string | null {
  if (!(target > 0)) return null;
  let total = 0;
  for (const row of [...daily].sort((a, b) => a.day.localeCompare(b.day))) {
    if (!row.day.startsWith(`${month}-`) || (through && row.day > through)) continue;
    total += Number.isFinite(row.steps) ? Math.max(0, row.steps) : 0;
    if (total >= target) return row.day;
  }
  return null;
}
export function replayStandings<T extends Racer & { daily: DailySteps; reachedGoalAt: string | null }>(users: readonly T[], month: string, day: string | null, goal: number): T[] {
  return racing(users.map(user => ({ ...user, total: totalThroughDay(user.daily, month, day), reachedGoalAt: day ? passedOnDay(user.daily, month, goal, day) : null })), user => user.total)
    .sort((a, b) => b.total - a.total); // stable ties preserve the server's order
}
/** Sample the actual road by interpolating totals, never screen coordinates across a bend. */
export function replayFrame<T extends Racer & { daily: DailySteps; reachedGoalAt: string | null }>(users: readonly T[], month: string, cursor: number, goal: number): T[] {
  const days = monthDays(month), at = Math.max(0, Math.min(days.length, cursor));
  const complete = Math.floor(at), fraction = at - complete;
  return racing(users.map(user => {
    const before = totalThroughDay(user.daily, month, days[complete - 1] || null);
    const after = totalThroughDay(user.daily, month, days[complete] || days.at(-1)!);
    const total = before + (after - before) * fraction;
    return { ...user, total, reachedGoalAt: total >= goal && goal > 0 ? passedOnDay(user.daily, month, goal, days[Math.ceil(at) - 1]) : null };
  }), user => user.total).sort((a, b) => b.total - a.total);
}
export const shortDayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** Cycle a pack on touch; solo racers toggle. Rank order is also the keyboard order. */
export function selectRacer(placements: Placement[], clicked: number, selected: number | null, firstSelected: number | null = null): number | null {
  if (clicked !== selected) return clicked;
  const place = placements.find(item => item.id === clicked);
  const pack = placements.filter(item => item.cluster === place?.cluster).sort((a, b) => a.rank - b.rank);
  const at = pack.findIndex(item => item.id === selected);
  if (pack.length > 1 && at >= 0) {
    const next = pack[(at + 1) % pack.length].id;
    return next === (firstSelected ?? pack[0].id) ? null : next;
  }
  return selected === clicked ? null : clicked;
}
export const mapCardEdge = (y: number, height = 560): 'top' | 'bottom' => y >= height / 2 ? 'top' : 'bottom';

/** Snapshot native SVG geometry once; replay uses only interpolated table reads. */
export function sampleRoadPoints(total: number, read: (length: number) => Point) {
  const points: Point[] = [];
  for (let at = 0; at < total; at += 2) { const p = read(at); points.push({ x: p.x, y: p.y }); }
  const end = read(total); points.push({ x: end.x, y: end.y });
  return { total, pointAt(length: number): Point {
    const at = Math.max(0, Math.min(total, length)), index = Math.floor(at / 2);
    const a = points[index] || points[points.length - 1], b = points[index + 1];
    if (!b) return a;
    const t = (at - index * 2) / Math.min(2, total - index * 2);
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
  } };
}
