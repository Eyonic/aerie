import { describe, expect, it } from 'vitest';
import { roadFor, endpointLabel, racerLabel, type Placement, daysLeftLabel, placeRacers, raceFraction, shiftMonth, syncedAgo } from '../src/lib/steprace';
import { sampleRoad } from './steprace-path';

// A straight 1000-unit road along x: length == x, so the road's normal is the y axis.
const straight = (length: number) => ({ x: length, y: 0 });
const GOAL = 300_000;
const themes = ['night', 'forest', 'beach', 'neon', 'snow'];

describe('StepRace road placement', () => {
  it('places each racer at total/goal along the road, clamped to start and finish', () => {
    const placed = placeRacers([{ id: 1, total: 150_000 }, { id: 2, total: 0 }, { id: 3, total: 999_999 }, { id: 4, total: -5 }], GOAL, 1000, straight);
    const byId = new Map(placed.map(item => [item.id, item]));
    expect(byId.get(1)).toMatchObject({ fraction: 0.5, length: 500, x: 500, y: 0, clusterSize: 1 });
    expect(byId.get(3)).toMatchObject({ fraction: 1, x: 1000, rank: 1 });
    expect(raceFraction(10, 0)).toBe(0);
    expect(raceFraction(Number.NaN, GOAL)).toBe(0);
    expect(byId.has(2)).toBe(false);
    expect(byId.has(4)).toBe(false);
    expect(placed.map(p => p.rank)).toEqual([1, 2]);
  });

  it('ranks by total and keeps the server order for ties', () => {
    const placed = placeRacers([{ id: 7, total: 100 }, { id: 8, total: 900 }, { id: 9, total: 100 }], GOAL, 1000, straight);
    expect(placed.map(item => [item.id, item.rank])).toEqual([[8, 1], [7, 2], [9, 3]]);
  });

  it('spreads racers that are closer than one marker so no photo hides another', () => {
    const marker = 44;
    // 0.50, 0.51 and 0.52 of a 1000-unit road: 10 units apart, far less than a marker.
    const placed = placeRacers([{ id: 1, total: 156_000 }, { id: 2, total: 153_000 }, { id: 3, total: 150_000 }, { id: 4, total: 30_000 }], GOAL, 1000, straight, { marker });
    const pack = placed.filter(item => item.clusterSize === 3);
    expect(pack.map(item => item.id)).toEqual([1, 2, 3]);
    expect(placed.find(item => item.id === 4)).toMatchObject({ clusterSize: 1, x: 100, y: 0 });
    // Order along the road is preserved; the pack is anchored at its LEADER's true
    // position and trails behind it, so nobody is drawn ahead of where they are.
    expect(pack[0].length).toBeGreaterThan(pack[1].length);
    expect(pack[1].length).toBeGreaterThan(pack[2].length);
    expect(pack[0].length).toBeCloseTo(520, 5);
    for (const item of pack) expect(item.length).toBeLessThanOrEqual(item.fraction * 1000 + 1e-6);
    // Neighbours zig-zag across the road, and every pair of centres is visibly apart.
    expect(Math.sign(pack[0].y)).toBe(-Math.sign(pack[1].y));
    expect(Math.sign(pack[0].y)).toBe(Math.sign(pack[2].y));
    for (let a = 0; a < pack.length; a += 1) for (let b = a + 1; b < pack.length; b += 1) {
      expect(Math.hypot(pack[a].x - pack[b].x, pack[a].y - pack[b].y)).toBeGreaterThan(marker * 0.55);
    }
  });

  it('keeps a whole family pack on the tarmac at the start and at the finish', () => {
    const everyone = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, total: 0 }));
    const atStart = placeRacers(everyone, GOAL, 1000, straight);
    expect(atStart).toEqual([]);
    const atFinish = placeRacers(everyone.map(item => ({ ...item, total: GOAL * 2 })), GOAL, 1000, straight);
    expect(Math.max(...atFinish.map(item => item.length))).toBe(1000);
    expect(atFinish.every(item => item.length <= 1000 && item.length >= 0)).toBe(true);
  });

  it('offsets a pack along the road normal, whatever direction the road runs', () => {
    const vertical = (length: number) => ({ x: 50, y: 1000 - length }); // climbing straight up
    const placed = placeRacers([{ id: 1, total: 150_000 }, { id: 2, total: 150_000 }], GOAL, 1000, vertical);
    expect(placed[0].x).not.toBe(50);
    expect(placed[0].x - 50).toBeCloseTo(-(placed[1].x - 50), 5);
  });

  it('uses distinct authored routes with exact endpoints and defaults to night', () => {
    expect(new Set(themes.map(theme => roadFor(`theme_${theme}`).d)).size).toBe(5);
    expect(roadFor('unknown')).toBe(roadFor('theme_night'));
    expect(roadFor('toString')).toBe(roadFor('theme_night'));
    expect(roadFor('theme_forest').start.x).toBe(320);
    expect(roadFor('theme_forest').finish.x).toBe(180);
    expect(roadFor('theme_snow').finish.x).toBe(185);
    for (const theme of themes) {
      const road = roadFor(`theme_${theme}`), path = sampleRoad(road.d);
      expect(path.pointAt(0)).toEqual(road.start);
      expect(path.pointAt(path.length)).toEqual(road.finish);
      for (const { point } of path.points) {
        expect(point.x).toBeGreaterThanOrEqual(22);
        expect(point.x).toBeLessThanOrEqual(road.width - 22);
        expect(point.y).toBeGreaterThanOrEqual(22);
        expect(point.y).toBeLessThanOrEqual(road.height - 22);
      }
    }
  });

  for (const theme of themes) it(`${theme}: packs of 2–7 stay inside, visible and behind their real positions at every 10%`, () => {
    const road = roadFor(`theme_${theme}`), path = sampleRoad(road.d);
    for (let count = 2; count <= 7; count++) for (let percent = 0; percent <= 100; percent += 10) {
      // Equal and slightly staggered totals exercise both tight packs and bends.
      for (const stagger of [0, 0.001]) {
        const racers = Array.from({ length: count }, (_, id) => ({ id, total: GOAL * Math.max(0, percent / 100 - id * stagger) }));
        const placed = placeRacers(racers, GOAL, path.length, path.pointAt, { bounds: road });
        for (const [index, item] of placed.entries()) {
          expect(item.length).toBeGreaterThanOrEqual(0);
          expect(item.length).toBeLessThanOrEqual(item.fraction * path.length);
          expect(item.x).toBeGreaterThanOrEqual(22);
          expect(item.x).toBeLessThanOrEqual(road.width - 22);
          expect(item.y).toBeGreaterThanOrEqual(22);
          expect(item.y).toBeLessThanOrEqual(road.height - 22);
          if (percent === 0) expect(item).toMatchObject({ ...road.start, length: 0 });
          else for (const other of placed.slice(index + 1)) {
            expect(Math.hypot(item.x - other.x, item.y - other.y), `${theme} ${percent}% pack ${count}`).toBeGreaterThanOrEqual(44 * 0.4);
          }
        }
      }
    }
  });

  for (const theme of themes) it(`${theme}: the replay corner clears the road, finish and moving packs`, () => {
    const road = roadFor(`theme_${theme}`), path = sampleRoad(road.d);
    const x = road.replayCorner.endsWith('left') ? 8 : road.width - 48;
    const y = road.replayCorner.startsWith('top') ? 8 : road.height - 48;
    const distance = (point: { x: number; y: number }) => Math.hypot(Math.max(x - point.x, 0, point.x - x - 40), Math.max(y - point.y, 0, point.y - y - 40));
    for (const { point } of path.points) expect(distance(point)).toBeGreaterThan(16);
    for (let percent = 1; percent <= 100; percent++) {
      const placed = placeRacers(Array.from({ length: 7 }, (_, id) => ({ id, total: GOAL * percent / 100 })), GOAL, path.length, path.pointAt, { bounds: road });
      for (const point of placed) expect(distance(point), `${theme} ${percent}%`).toBeGreaterThan(22);
    }
  });
});

describe('StepRace labels', () => {
  it('counts down to the monthly reset', () => {
    expect(daysLeftLabel(30, 21)).toBe('9 days left — resets on the 1st');
    expect(daysLeftLabel(30, 29)).toBe('1 day left — resets on the 1st');
    expect(daysLeftLabel(30, 30)).toBe('Last day — resets tomorrow');
    expect(daysLeftLabel(30, null)).toBe('Final result');
  });
  it('moves across year boundaries and describes sync age', () => {
    expect(shiftMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftMonth('2026-12', 1)).toBe('2027-01');
    const now = Date.parse('2026-09-21T12:00:00Z');
    expect(syncedAgo(null, now)).toBe('never synced');
    expect(syncedAgo('2026-09-21T11:59:30Z', now)).toBe('synced just now');
    expect(syncedAgo('2026-09-21T11:15:00Z', now)).toBe('synced 45 min ago');
    expect(syncedAgo(now - 5 * 3_600_000, now)).toBe('synced 5 h ago');
    expect(syncedAgo('2026-09-20T09:00:00Z', now)).toBe('synced yesterday');
    expect(syncedAgo('garbage', now)).toBe('never synced');
  });
});


describe('map label clearance', () => {
  const road = roadFor('theme_night');
  const marker = (id: number, x: number, y: number): Placement => ({ id, x, y, fraction: .5, length: 500, rank: id, cluster: 0, clusterSize: 1 });
  const me = marker(2, 190, 300);
  it('tries horizontal positions when above and below are blocked', () => {
    expect(racerLabel(me, [me, marker(3, 190, 340)], road, null, 80).side).toBe('above');
    expect(racerLabel(me, [me, marker(3, 190, 260)], road, null, 80).side).toBe('below');
    expect(racerLabel(me, [me, marker(3, 190, 260), marker(4, 190, 340)], road, null, 80).side).toBe('left');
    const label = racerLabel(me, [me], road, null, 80);
    expect(me.y - 22 - label.y - label.height).toBe(4);
    const crowned = racerLabel(me, [me, marker(3, 190, 340)], road, 2, 80);
    expect(me.y - 22 - crowned.y - crowned.height).toBe(16);
  });
  it('counts milestones and picks the least covered side when every side is blocked', () => {
    const obstacles = [
      { x: 145, y: 250, width: 90, height: 30 },
      { x: 145, y: 322, width: 90, height: 30 },
      { x: 80, y: 285, width: 90, height: 30 },
      { x: 290, y: 285, width: 30, height: 30 },
    ];
    expect(racerLabel(me, [me], road, null, 80, obstacles).side).toBe('right');
    expect(racerLabel(me, [me], road, null, 80, [obstacles[0]]).side).toBe('below');
  });
  for (const theme of themes) it(`${theme}: keeps endpoint text inside and racer labels clear at both ends`, () => {
    const route = roadFor(`theme_${theme}`);
    const expectedSide = ['forest', 'snow'].includes(theme) ? 'left' : 'right';
    expect(route.finishLabelSide).toBe(expectedSide);
    for (const finish of [false, true]) {
      const end = endpointLabel(route, finish), point = finish ? route.finish : route.start;
      expect(end.x).toBeGreaterThanOrEqual(0);
      expect(end.x + end.width).toBeLessThanOrEqual(route.width);
      expect(end.y + end.height).toBeLessThanOrEqual(route.height);
      if (!finish) {
        expect(end.x + end.width <= point.x - 22 || end.y >= point.y + 22).toBe(true);
        if (theme === 'forest') expect(end.y).toBeGreaterThan(point.y + 22);
      }
      const racer = marker(2, point.x, point.y);
      const label = racerLabel(racer, [racer], route, 2, 80);
      expect(label.x + label.width <= end.x || label.x >= end.x + end.width || label.y + label.height <= end.y || label.y >= end.y + end.height).toBe(true);
    }
  });
});
