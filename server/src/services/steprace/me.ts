// The player's own state (/me), history charts, and the hooks that run when a
// day is uploaded: XP recomputation, quest progress, achievements, chat lines.
import { db } from '../../lib/db.js';
import * as steps from '../steps.js';
import { estimateCalories, estimateDistanceM, levelFromXp, protectedUntil, streakFrom } from './game.js';
import { prewarm } from './ai-quests.js';
import { postSystemLine, unread as chatUnread } from './chat.js';
import { claimable, refresh as refreshQuests } from './quests.js';
import { chestState, sync, unopenedGifts } from './rewards.js';
import {
  activeUser, addDays, balance, clock, dayRows, decorateUsers, fail, pausedDays, profile, recomputeDayXp, saveProfile, userCards, type StoredDay,
} from './store.js';

function bests(days: StoredDay[], distance: (row: StoredDay) => number) {
  let day: { day: string; steps: number } | null = null, totalSteps = 0, totalM = 0;
  const weeks = new Map<string, number>(), months = new Map<string, number>();
  for (const row of days) {
    totalSteps += row.steps; totalM += distance(row);
    if (row.steps > 0 && (!day || row.steps > day.steps)) day = { day: row.day, steps: row.steps };
    const week = steps.weekStartOf(row.day), month = row.day.slice(0, 7);
    weeks.set(week, (weeks.get(week) || 0) + row.steps); months.set(month, (months.get(month) || 0) + row.steps);
  }
  const top = (totals: Map<string, number>) => [...totals].filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] || null;
  const week = top(weeks), month = top(months);
  return {
    day, week: week ? { weekStart: week[0], steps: week[1] } : null, month: month ? { month: month[0], steps: month[1] } : null,
    totalSteps, totalKm: Math.round(totalM / 100) / 10,
  };
}

export function me(userId: number, now = new Date()) {
  const at = clock(now);
  const user = userCards().get(userId);
  if (!user) throw fail(404, 'not_found');
  const prof = profile(userId);
  const days = dayRows(userId);
  const paused = pausedDays(userId);
  const streak = { ...streakFrom(days, at.today, paused), protectedUntil: protectedUntil(at.today, paused) };
  const wallet = balance(userId);
  return {
    user,
    profile: { tier: prof.tier, sex: prof.sex, heightCm: prof.heightCm, weightKg: prof.weightKg, birthYear: prof.birthYear, dailyGoal: prof.dailyGoal, onboarded: prof.onboarded },
    level: levelFromXp(wallet.xp), coins: wallet.coins, streak,
    bests: bests(days, row => row.distanceM ?? estimateDistanceM(row.steps, prof.heightCm, prof.sex)),
    equipped: prof.equipped, chest: chestState(userId, at.today, streak.goalMetToday),
    unread: { chat: chatUnread(userId).count, gifts: unopenedGifts(userId), questsClaimable: claimable(userId, now) },
  };
}

export function putMe(userId: number, body: any, now = new Date()) {
  const at = clock(now);
  saveProfile(userId, body, at);
  // A changed goal can flip today's "goal met", and with it today's XP.
  afterDaysChanged(userId, [at.today], now);
  return me(userId, now);
}

// ---- upload hooks ----

function monthLeader(month: string): number | null {
  const row = db.prepare(`SELECT d.user_id, SUM(d.steps) AS total FROM step_days d JOIN users u ON u.id=d.user_id AND u.disabled_at IS NULL
    WHERE d.day>=? AND d.day<=? GROUP BY d.user_id HAVING total>0 ORDER BY total DESC, d.user_id LIMIT 1`).get(`${month}-01`, `${month}-31`) as any;
  return row ? row.user_id : null;
}

function afterDaysChanged(userId: number, changed: string[], now: Date) {
  const at = clock(now);
  if (changed.length) {
    // First contact after the v2 upgrade backfills XP for the whole v1 history.
    const counts = db.prepare("SELECT (SELECT COUNT(*) FROM step_days WHERE user_id=?) AS days, (SELECT COUNT(*) FROM step_events WHERE user_id=? AND kind='day') AS events").get(userId, userId) as any;
    recomputeDayXp(userId, Number(counts.events) < Number(counts.days) ? '' : changed[0], at.iso);
  }
  const today = dayRows(userId, at.today, at.today)[0];
  if (today && today.steps >= today.goal) {
    const name = userCards().get(userId)?.displayName || 'Someone';
    postSystemLine('goal', userId, `${name} reached the daily goal 🎯`, { steps: today.steps, goal: today.goal, day: at.today }, `goal:${userId}:${at.today}`, at.iso);
  }
  refreshQuests(userId, now);
  sync(userId, now);
}

/** v1 `PUT /days` plus the v2 consequences of the new totals. */
export function uploadDays(userId: number, body: any, now = new Date()) {
  const at = clock(now);
  const month = at.today.slice(0, 7);
  const leaderBefore = monthLeader(month);
  const accepted = steps.saveDays(userId, body, now);
  afterDaysChanged(userId, steps.uploadedDays(body), now);
  const leaderAfter = monthLeader(month);
  // Only a CHANGE of leader is news; the month's first uploader leads silently.
  if (leaderBefore !== null && leaderAfter !== null && leaderAfter !== leaderBefore) {
    const name = userCards().get(leaderAfter)?.displayName || 'Someone';
    const monthName = new Date(`${month}-01T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
    postSystemLine('race_lead', leaderAfter, `${name} takes the lead in the ${monthName} race 🏁`, { month, previousLeaderId: leaderBefore }, `race_lead:${leaderAfter}:${at.today}`, at.iso);
  }
  void prewarm(at.today, at.weekStart);
  return accepted;
}

export const warmAiQuests = (now = new Date()) => { const at = clock(now); void prewarm(at.today, at.weekStart); };

// ---- v1 payloads with the v2 user fields ----
export function summary(userId: number, now = new Date()) {
  const base = steps.summary(userId, now);
  return { ...base, users: decorateUsers(base.users, base.today) };
}
export function race(userId: number, month: unknown, now = new Date()) {
  const base = steps.race(userId, month, now);
  return { ...base, users: decorateUsers(base.users, clock(now).today) };
}

// ---- history ----

export function history(meId: number, query: { range?: unknown; userId?: unknown }, now = new Date()) {
  const at = clock(now);
  const range = query.range === undefined || query.range === '' ? 'week' : query.range;
  if (range !== 'week' && range !== 'month' && range !== 'year') throw fail(400, 'invalid_range');
  const targetId = query.userId === undefined || query.userId === '' ? meId : Number(query.userId);
  if (!activeUser(targetId)) throw fail(404, 'not_found');
  const prof = profile(targetId);
  const month = at.today.slice(0, 7);
  // year = the trailing 12 calendar months, so January is not an empty chart.
  let yearStart = month;
  for (let back = 0; back < 11; back += 1) yearStart = steps.previousMonth(yearStart);
  const from = range === 'week' ? at.weekStart : range === 'month' ? `${month}-01` : `${yearStart}-01`;
  const stored = new Map(dayRows(targetId, from, at.today).map(row => [row.day, row]));
  const view = (day: string) => {
    const row = stored.get(day);
    const walked = row?.steps || 0;
    const estimated = !!row && (row.distanceM === null || row.calories === null);
    return {
      day, steps: walked, distanceM: row?.distanceM ?? estimateDistanceM(walked, prof.heightCm, prof.sex),
      calories: row?.calories ?? estimateCalories(walked, prof.weightKg), activeMin: row?.activeMin ?? 0,
      goalMet: !!row && row.steps >= row.goal, estimated,
    };
  };
  const all: ReturnType<typeof view>[] = [];
  for (let day = from; day <= at.today; day = addDays(day, 1)) all.push(view(day));
  const totals = all.reduce((sum, row) => ({
    steps: sum.steps + row.steps, distanceM: sum.distanceM + row.distanceM, calories: sum.calories + row.calories, activeMin: sum.activeMin + row.activeMin,
  }), { steps: 0, distanceM: 0, calories: 0, activeMin: 0 });
  // Days before the first recorded one are not "zero days", they are "not using the app yet".
  const first = (db.prepare('SELECT MIN(day) AS day FROM step_days WHERE user_id=?').get(targetId) as any)?.day as string | null;
  const counted = all.filter(row => !first || row.day >= first).length;
  const months: { month: string; steps: number }[] = [];
  if (range === 'year') {
    for (let cursor = yearStart; cursor <= month; cursor = cursor === month ? '9999-99' : nextMonth(cursor)) {
      months.push({ month: cursor, steps: all.filter(row => row.day.startsWith(cursor)).reduce((sum, row) => sum + row.steps, 0) });
    }
  }
  return {
    range, goal: prof.dailyGoal, days: range === 'year' ? [] : all,
    ...(range === 'year' ? { months } : {}),
    hoursToday: range === 'week' && targetId === meId ? stored.get(at.today)?.hours || null : null,
    totals, average: first && counted ? Math.round(totals.steps / counted) : 0,
  };
}
function nextMonth(month: string): string {
  const [year, index] = month.split('-').map(Number);
  return index === 12 ? `${year + 1}-01` : `${year}-${String(index + 1).padStart(2, '0')}`;
}
