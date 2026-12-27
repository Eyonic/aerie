// StepRace v2 game maths. Pure functions only (no DB, no clock) so every rule
// in the contract is unit-testable and recomputation is trivially idempotent.
import { LEVEL_TITLES, type Sex, type Tier } from './catalog.js';

export const V1_GOAL = 10_000;
export const MAX_STEP_XP = 300;
export const GOAL_XP = 50;
export const STREAK_XP = 10;
export const STREAK_XP_CAP = 10;

export interface DayRow { day: string; steps: number; goal: number }

const nextDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
};

const previousDay = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

/** Paused days of one user from the `steps_streak_pauses` setting: a JSON list
 *  of { userId, from, to } with inclusive days. Bad entries are ignored. */
export function pausedDaysFrom(raw: string, userId: number): Set<string> {
  const days = new Set<string>();
  let entries: unknown;
  try { entries = JSON.parse(raw || '[]'); } catch { return days; }
  if (!Array.isArray(entries)) return days;
  const isDay = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
  for (const entry of entries) {
    if (entry?.userId !== userId || !isDay(entry.from) || !isDay(entry.to)) continue;
    for (let day = entry.from, left = 366; day <= entry.to && left > 0; day = nextDay(day), left -= 1) days.add(day);
  }
  return days;
}

/** Private /me display only; use the existing expanded pause days unchanged. */
export function protectedUntil(today: string, paused: ReadonlySet<string>): string | null {
  if (!paused.has(today)) return null;
  let end = today;
  while (paused.has(nextDay(end))) end = nextDay(end);
  return end;
}

export function defaultGoal(tier: Tier | null): number {
  return tier === 'beginner' ? 6000 : tier === 'medium' ? 8000 : tier === 'expert' ? 12_000 : V1_GOAL;
}

/** Cumulative XP needed to BE level n (level 1 = 0). */
export const xpForLevel = (level: number) => Math.round(200 * Math.pow(Math.max(0, level - 1), 1.6));

export function levelFromXp(xp: number) {
  const total = Math.max(0, Math.floor(xp));
  let level = 1;
  while (xpForLevel(level + 1) <= total) level += 1;
  const floor = xpForLevel(level);
  // xpForNext is the width of the current level, so xpIntoLevel/xpForNext is the bar.
  return { level, title: titleForLevel(level), xp: total, xpIntoLevel: total - floor, xpForNext: xpForLevel(level + 1) - floor };
}

export function titleForLevel(level: number): string {
  let title = LEVEL_TITLES[0][1];
  for (const [from, name] of LEVEL_TITLES) if (level >= from) title = name;
  return title;
}

const NO_PAUSE: ReadonlySet<string> = new Set();

/** Length of the goal-day run standing at each day (0 when that day broke it).
 *  A missing calendar day breaks the run. A paused day (sick leave) that misses
 *  its goal, or has no row at all, carries the run on without adding to it; a
 *  paused day that meets its goal counts as usual. Rows must be sorted by day. */
export function streakRuns(rows: readonly DayRow[], paused: ReadonlySet<string> = NO_PAUSE): Map<string, number> {
  const runs = new Map<string, number>();
  let previous: string | null = null; let run = 0;
  for (const row of rows) {
    if (previous !== null) {
      let expected = nextDay(previous);
      while (expected < row.day && paused.has(expected)) expected = nextDay(expected);
      if (expected !== row.day) run = 0;
    }
    if (row.steps >= row.goal) run += 1;
    else if (!paused.has(row.day)) run = 0;
    runs.set(row.day, run);
    previous = row.day;
  }
  return runs;
}

/** Current streak may still end yesterday: today's walk is not over yet.
 *  Paused days without a row are looked past. */
export function streakFrom(rows: readonly DayRow[], today: string, paused: ReadonlySet<string> = NO_PAUSE) {
  const runs = streakRuns(rows, paused);
  let best = 0;
  for (const run of runs.values()) if (run > best) best = run;
  const goalMetToday = rows.some(row => row.day === today && row.steps >= row.goal);
  let last = goalMetToday ? today : previousDay(today);
  while (!runs.has(last) && paused.has(last)) last = previousDay(last);
  return { current: runs.get(last) || 0, best, goalMetToday };
}

export function dayXp(steps: number, goal: number, streakDays: number): number {
  const walked = Math.min(MAX_STEP_XP, Math.floor(Math.max(0, steps) / 100));
  return steps >= goal ? walked + GOAL_XP + STREAK_XP * Math.min(Math.max(1, streakDays), STREAK_XP_CAP) : walked;
}

/** XP per day for a whole history; the ledger stores exactly these values. */
export function dayXpLedger(rows: readonly DayRow[], paused: ReadonlySet<string> = NO_PAUSE): Map<string, number> {
  const runs = streakRuns(rows, paused);
  return new Map(rows.map(row => [row.day, dayXp(row.steps, row.goal, runs.get(row.day) || 0)]));
}

export function strideMeters(heightCm: number | null, sex: Sex | null): number {
  if (!heightCm) return 0.75;
  return (heightCm / 100) * (sex === 'male' ? 0.415 : sex === 'female' ? 0.413 : 0.414);
}
export const estimateDistanceM = (steps: number, heightCm: number | null, sex: Sex | null) => Math.round(steps * strideMeters(heightCm, sex));
export const estimateCalories = (steps: number, weightKg: number | null) => Math.round(steps * (weightKg || 70) * 0.0005);

// ---- deterministic randomness ----
export function seedFrom(text: string): number {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 16777619); }
  return hash >>> 0;
}
export function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function pick<T>(list: readonly T[], random: () => number): T { return list[Math.min(list.length - 1, Math.floor(random() * list.length))]; }
export function shuffled<T>(list: readonly T[], random: () => number): T[] {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

// ---- chest ----
export interface ChestCandidate { code: string; rarity: 'common' | 'rare' | 'epic' }
const RARITY_WEIGHT = { common: 70, rare: 25, epic: 5 } as const;
export const CHEST_ITEM_CHANCE = 0.15;

/** `candidates` must already exclude owned items, so a roll is never a duplicate. */
export function rollChest(random: () => number, candidates: readonly ChestCandidate[]) {
  const coins = 10 + Math.floor(random() * 41);
  const xp = 10 + Math.floor(random() * 31);
  let itemCode: string | null = null;
  if (random() < CHEST_ITEM_CHANCE && candidates.length) {
    const total = candidates.reduce((sum, entry) => sum + RARITY_WEIGHT[entry.rarity], 0);
    let at = random() * total;
    itemCode = candidates[candidates.length - 1].code;
    for (const entry of candidates) { at -= RARITY_WEIGHT[entry.rarity]; if (at < 0) { itemCode = entry.code; break; } }
  }
  return { coins, xp, itemCode };
}

// ---- notification nudges ----
export const MAX_NUDGES_PER_DAY = 2;
export interface Nudge { id: string; title: string; body: string }

/** Pure: which nudges the situation calls for, most urgent first. */
export function nudgeCandidates(state: { day: string; hour: number; steps: number; goal: number; streak: number; claimable: number }): Nudge[] {
  const out: Nudge[] = [];
  const left = state.goal - state.steps;
  if (state.hour >= 20 && left > 0 && state.streak >= 2) {
    out.push({ id: `${state.day}:streak`, title: 'Your streak is at risk', body: `${left.toLocaleString('en-US')} steps keep your ${state.streak}-day streak alive.` });
  } else if (state.hour >= 18 && left > 0 && left <= Math.max(3000, Math.round(state.goal * 0.4))) {
    out.push({ id: `${state.day}:goal`, title: 'Almost there', body: `${left.toLocaleString('en-US')} steps to your goal.` });
  }
  if (state.hour >= 12 && state.claimable > 0) {
    out.push({ id: `${state.day}:quests`, title: 'Rewards waiting', body: `${state.claimable} ${state.claimable === 1 ? 'quest' : 'quests'} ready to claim.` });
  }
  return out;
}
