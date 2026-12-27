import assert from 'node:assert/strict';
import test from 'node:test';
import { pausedDaysFrom, protectedUntil, streakFrom } from '../src/services/steprace/game.js';

test('private protection end uses the existing pause union, including adjacent ranges and year boundaries', () => {
  const pauses = pausedDaysFrom(JSON.stringify([
    { userId: 7, from: '2026-12-25', to: '2026-12-28' },
    { userId: 7, from: '2026-12-28', to: '2026-12-31' },
    { userId: 7, from: '2027-01-01', to: '2027-01-02' },
    { userId: 7, from: '2027-01-04', to: '2027-01-06' },
    { userId: 8, from: '2026-12-25', to: '2027-02-01' },
  ]), 7);
  assert.equal(protectedUntil('2026-12-25', pauses), '2027-01-02');
  assert.equal(protectedUntil('2027-01-02', pauses), '2027-01-02');
  assert.equal(protectedUntil('2027-01-03', pauses), null);
  assert.equal(protectedUntil('2026-12-24', pauses), null);
  const days = [{ day: '2026-12-24', steps: 10000, goal: 10000 }];
  const before = streakFrom(days, '2026-12-27', pauses);
  protectedUntil('2026-12-27', pauses);
  assert.deepEqual(streakFrom(days, '2026-12-27', pauses), before);
  assert.deepEqual(before, { current: 1, best: 1, goalMetToday: false });
});
