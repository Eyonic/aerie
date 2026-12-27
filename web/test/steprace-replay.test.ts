import { describe, expect, it } from 'vitest';
import { racing, sampleRoadPoints, mapCardEdge, monthDays, passedOnDay, placeRacers, raceFraction, replayFrame, replayStandings, selectRacer, shortDayLabel, totalThroughDay } from '../src/lib/steprace';

const daily = [{ day: '2026-12-31', steps: 30 }, { day: '2026-11-30', steps: 999 }, { day: '2026-12-01', steps: 10 }, { day: '2026-12-03', steps: 20 }];
const users = [{ id: 1, total: 60, daily, reachedGoalAt: '2026-12-31' }, { id: 2, total: 50, daily: [{ day: '2026-12-02', steps: 50 }], reachedGoalAt: '2026-12-02' }];
describe('month replay', () => {
  it('uses inclusive calendar days, including leap years, the first/last day and year boundaries', () => {
    expect(monthDays('2024-02')).toHaveLength(29);
    expect(monthDays('2026-02')).toHaveLength(28);
    expect(monthDays('2026-12', 1)).toEqual(['2026-12-01']);
    expect(monthDays('2026-12', 0)).toEqual([]);
    expect(monthDays('2026-12').at(-1)).toBe('2026-12-31');
    expect(totalThroughDay(daily, '2026-12', null)).toBe(0);
    expect(totalThroughDay(daily, '2026-12', '2026-12-01')).toBe(10);
    expect(totalThroughDay(daily, '2026-12', '2026-12-02')).toBe(10);
    expect(totalThroughDay(daily, '2026-12', '2026-12-31')).toBe(60);
    expect(shortDayLabel('2026-12-31')).toBe('31 Dec');
  });
  it('finds the first crossing without mutating unsorted history or borrowing another month', () => {
    expect(passedOnDay(daily, '2026-12', 10)).toBe('2026-12-01');
    expect(passedOnDay(daily, '2026-12', 11)).toBe('2026-12-03');
    expect(passedOnDay(daily, '2026-12', 31)).toBe('2026-12-31');
    expect(passedOnDay(daily, '2026-12', 31, '2026-12-03')).toBeNull();
    expect(passedOnDay(daily, '2026-12', 61)).toBeNull();
    expect(passedOnDay(daily, '2026-12', 0)).toBeNull();
    expect(daily[0].day).toBe('2026-12-31');
  });
  it('starts with nobody, re-ranks on history, preserves ties and the original live payload', () => {
    expect(replayStandings(users, '2026-12', null, 50).map(u => [u.id, u.total, u.reachedGoalAt])).toEqual([]);
    expect(replayStandings(users, '2026-12', '2026-12-02', 50).map(u => u.id)).toEqual([2, 1]);
    expect(replayStandings(users, '2026-12', '2026-12-31', 50)).toEqual(users);
    expect(users[0].total).toBe(60);
  });
  it('samples totals along the road, capped at the day’s actual total, with an exact final frame', () => {
    expect(replayFrame(users, '2026-12', .5, 50).find(u => u.id === 1)?.total).toBe(5);
    expect(replayFrame(users, '2026-12', 1.5, 50).find(u => u.id === 2)).toMatchObject({ total: 25, reachedGoalAt: null });
    expect(replayFrame(users, '2026-12', 31, 50)).toEqual(users);
    expect(replayFrame(users, '2026-12', 32, 50)).toEqual(users);
  });
});
describe('map interaction and placement regressions', () => {
  it('never draws a pack member ahead when true spacing exceeds the chosen pack spacing', () => {
    // Previously second was drawn at 472.72 although their real position was 460.
    const placed = placeRacers([{ id: 1, total: 500 }, { id: 2, total: 460 }, { id: 3, total: 420 }], 1000, 1000, x => ({ x, y: 0 }));
    for (const p of placed) expect(p.length).toBeLessThanOrEqual(p.fraction * 1000);
    expect(placed[1].length).toBe(460);
    expect(raceFraction(42, 0)).toBe(0);
  });
  it('reaches every positive-step pack member then closes; solo markers toggle', () => {
    const pack = placeRacers([1, 2, 3].map(id => ({ id, total: 1 })), 100, 1000, x => ({ x, y: 490 }));
    expect(selectRacer(pack, 3, 1, 1)).toBe(3);
    expect(selectRacer(pack, 1, 2, 2)).toBe(1);
    expect(selectRacer(pack, 1, null)).toBe(1);
    expect(selectRacer(pack, 1, 1)).toBe(2);
    expect(selectRacer(pack, 2, 2)).toBe(3);
    expect(selectRacer(pack, 3, 3, 1)).toBeNull();
    expect(selectRacer([pack[0]], 1, 1)).toBeNull();
    // Starting at the middle (often the viewer on top of a pack) must still reach rank 1.
    expect(selectRacer(pack, 2, null, 2)).toBe(2);
    expect(selectRacer(pack, 2, 2, 2)).toBe(3);
    expect(selectRacer(pack, 3, 3, 2)).toBe(1);
    expect(selectRacer(pack, 1, 1, 2)).toBeNull();
    expect(mapCardEdge(490)).toBe('top');
    expect(mapCardEdge(90)).toBe('bottom');
  });
});

it('samples every two pixels, interpolates, and clamps including the short final segment', () => {
  const calls: number[] = [];
  const table = sampleRoadPoints(5, x => { calls.push(x); return { x, y: x * 2 }; });
  expect(calls).toEqual([0, 2, 4, 5]);
  expect(table.pointAt(1)).toEqual({ x: 1, y: 2 });
  expect(table.pointAt(4.5)).toEqual({ x: 4.5, y: 9 });
  expect(table.pointAt(-2)).toEqual({ x: 0, y: 0 });
  expect(table.pointAt(99)).toEqual({ x: 5, y: 10 });
  expect(calls).toHaveLength(4);
});

it('filters only positive scores without sorting or changing the payload', () => {
  const all = [{ id: 1, total: 0 }, { id: 2, total: 2 }, { id: 3, total: -1 }, { id: 4, total: 9 }];
  expect(racing(all, u => u.total)).toEqual([all[1], all[3]]);
  expect(all).toHaveLength(4);
  expect(racing([], u => Number(u))).toEqual([]);
});
it('admits racers on their first walking day with contiguous ranks throughout the month', () => {
  const all = [...users, { id: 3, total: 0, daily: [], reachedGoalAt: null }];
  for (let day = 0; day <= 31; day++) {
    const expected = day === 0 ? [] : day === 1 ? [1] : day === 31 ? [1, 2] : [2, 1];
    const standings = replayStandings(all, '2026-12', monthDays('2026-12')[day - 1] || null, 50);
    expect(standings.map(u => u.id)).toEqual(expected);
    expect(replayFrame(all, '2026-12', day, 50)).toEqual(standings);
    expect(placeRacers(standings, 50, 1000, x => ({ x, y: 0 })).map(p => p.rank)).toEqual(expected.map((_, i) => i + 1));
  }
  expect(replayFrame(all, '2026-12', .5, 50).map(u => u.id)).toEqual([1]);
});
