// Quests: created lazily once per user per day/week (the stored row, not the
// generator, is the truth afterwards), progress computed by the server for
// step/social quests and self-reported for fitness quests.
import { db } from '../../lib/db.js';
import { estimateDistanceM } from './game.js';
import { beatYesterday, catalogPlan, fitnessTier, generateDaily, generateWeekly, type FitnessPlan } from './questgen.js';
import { ensurePool, poolChallenges, poolPlan, poolSex } from './ai-quests.js';
import { sync } from './rewards.js';
import { addDays, clock, dayRows, fail, grant, levelOf, profile, startOfLocalDay, type Clock, type Profile } from './store.js';
import type { QuestDef } from './catalog.js';

export const MAX_SELF_REPORTS_PER_DAY = 6;

const questId = (userId: number, period: 'day' | 'week', key: string, slot: number) => `q${period === 'day' ? 'd' : 'w'}-${key.replace(/-/g, '')}-${userId}-${slot}`;

function insertQuests(userId: number, period: 'day' | 'week', key: string, grp: string, defs: QuestDef[], firstSlot: number, iso: string) {
  const insert = db.prepare(`INSERT OR IGNORE INTO step_quests (id,user_id,period,period_key,slot,grp,kind,code,title,description,icon,target,unit,xp,coins,self_report,ai,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  defs.forEach((def, index) => insert.run(questId(userId, period, key, firstSlot + index), userId, period, key, firstSlot + index, grp,
    def.kind, def.code, def.title, def.description, def.icon, Math.max(1, def.target), def.unit, def.xp, def.coins, def.selfReport ? 1 : 0, def.ai ? 1 : 0, iso));
}

const hasQuests = (userId: number, period: 'day' | 'week', key: string) =>
  !!db.prepare('SELECT 1 FROM step_quests WHERE user_id=? AND period=? AND period_key=? LIMIT 1').get(userId, period, key);

/** Creates the missing sets from whatever pool is cached RIGHT NOW (sync). */
function ensureQuests(userId: number, prof: Profile, at: Clock) {
  const tier = fitnessTier(prof.tier);
  if (!hasQuests(userId, 'day', at.today)) {
    const plan = poolPlan(at.today, tier, prof.sex) || catalogPlan(at.today, prof.tier, prof.sex);
    const yesterdaySteps = dayRows(userId, addDays(at.today, -1), addDays(at.today, -1))[0]?.steps || 0;
    const sets = generateDaily(userId, at.today, prof.tier, prof.sex, plan, { yesterdaySteps });
    db.transaction(() => {
      insertQuests(userId, 'day', at.today, 'daily', sets.daily, 0, at.iso);
      insertQuests(userId, 'day', at.today, 'fitness', sets.fitness, sets.daily.length, at.iso);
    })();
  }
  if (!hasQuests(userId, 'week', at.weekStart)) {
    insertQuests(userId, 'week', at.weekStart, 'weekly', generateWeekly(userId, at.weekStart, prof.tier, prof.sex, poolChallenges(at.weekStart, tier, prof.sex)), 0, at.iso);
  }
}

/** A phone often sends the end of yesterday only this morning, after the quest was
 *  made: an unfinished "Beat yesterday" follows the real total of yesterday. */
function followYesterday(userId: number, at: Clock) {
  const yesterday = addDays(at.today, -1);
  const walked = dayRows(userId, yesterday, yesterday)[0]?.steps || 0;
  if (!walked) return;
  const { target, description } = beatYesterday(walked);
  db.prepare("UPDATE step_quests SET target=?, description=? WHERE user_id=? AND period='day' AND period_key=? AND code='beat_yesterday' AND completed_at IS NULL AND target<>?")
    .run(target, description, userId, at.today, target);
}

/** Server-computed progress for the step/social quest codes. */
function measure(userId: number, prof: Profile, at: Clock): Record<string, number> {
  const week = dayRows(userId, at.weekStart, addDays(at.weekStart, 6));
  const today = week.find(row => row.day === at.today);
  const distance = (row: { steps: number; distanceM: number | null }) => row.distanceM ?? estimateDistanceM(row.steps, prof.heightCm, prof.sex);
  const dayStart = startOfLocalDay(at.today, at.zone).toISOString(), weekStart = startOfLocalDay(at.weekStart, at.zone).toISOString();
  const count = (sql: string, ...args: (string | number)[]) => Number((db.prepare(sql).get(...args) as any).n);
  const steps = today?.steps || 0;
  return {
    steps_target: steps, beat_yesterday: steps,
    steps_before_noon: today?.hours ? today.hours.slice(0, 12).reduce((sum, value) => sum + value, 0) : 0,
    walk_km: today ? Math.floor(distance(today) / 1000) : 0,
    // Counted from the ledger/gifts/chat rows, which outlive a Moment's 24 hours.
    share_moment: count("SELECT COUNT(*) AS n FROM step_events WHERE user_id=? AND kind='moment' AND created_at>=?", userId, dayStart),
    cheer_someone: count("SELECT COUNT(*) AS n FROM step_gifts WHERE from_user_id=? AND kind='cheer' AND day=?", userId, at.today),
    chat_hi: count("SELECT COUNT(*) AS n FROM step_chat WHERE user_id=? AND kind<>'system' AND created_at>=?", userId, dayStart),
    week_steps: week.reduce((sum, row) => sum + row.steps, 0),
    week_goal_days: week.filter(row => row.steps >= row.goal).length,
    week_km: Math.floor(week.reduce((sum, row) => sum + distance(row), 0) / 1000),
    week_moments: count("SELECT COUNT(*) AS n FROM step_events WHERE user_id=? AND kind='moment' AND created_at>=?", userId, weekStart),
    week_quests: count("SELECT COUNT(*) AS n FROM step_quests WHERE user_id=? AND period='day' AND period_key>=? AND completed_at IS NOT NULL", userId, at.weekStart),
  };
}

const toQuest = (row: any) => ({
  id: row.id as string, period: row.period as 'day' | 'week', kind: row.kind as QuestDef['kind'], code: row.code as string, title: row.title as string,
  description: row.description as string, icon: row.icon as string, target: row.target as number, progress: Math.min(row.target, row.progress) as number,
  unit: row.unit as QuestDef['unit'], xp: row.xp as number, coins: row.coins as number,
  status: (row.claimed_at ? 'claimed' : row.completed_at ? 'completed' : 'active') as 'active' | 'completed' | 'claimed',
  selfReport: !!row.self_report, ai: !!row.ai,
});

/** Current-period rows with progress brought up to date. Completion sticks: a
 *  later lower re-upload or an expired Moment never un-completes a quest. */
function refreshed(userId: number, at: Clock, create = true) {
  const prof = profile(userId);
  // Only GET /quests may CREATE a set: it alone waits for the AI pool first, and
  // a /me or upload that got there earlier must not freeze a catalog set.
  if (create) ensureQuests(userId, prof, at);
  followYesterday(userId, at);
  const measured = measure(userId, prof, at);
  const current = () => db.prepare(`SELECT * FROM step_quests WHERE user_id=? AND ((period='day' AND period_key=?) OR (period='week' AND period_key=?)) ORDER BY period, slot`)
    .all(userId, at.today, at.weekStart) as any[];
  let changed = false;
  // week_quests counts completions, so the daily rows settle first.
  for (const row of current().sort((a, b) => Number(a.period === 'week') - Number(b.period === 'week'))) {
    if (row.self_report || row.completed_at) continue;
    const progress = row.code === 'week_quests' && changed ? measure(userId, prof, at).week_quests : measured[row.code] ?? 0;
    if (progress === row.progress && progress < row.target) continue;
    db.prepare('UPDATE step_quests SET progress=?, completed_at=? WHERE id=?').run(Math.min(row.target, progress), progress >= row.target ? at.iso : null, row.id);
    changed = changed || progress >= row.target;
  }
  if (changed) sync(userId, at.now);
  return { rows: current(), prof };
}

function nextLocalDay(day: string, zone: string) { return startOfLocalDay(addDays(day, 1), zone).toISOString(); }

export async function quests(userId: number, now = new Date()) {
  const at = clock(now);
  const prof = profile(userId);
  // First request of the period: give the shared AI pool its (bounded, single-flight)
  // chance before this user's set is frozen. Any failure simply means catalog quests.
  await Promise.all([
    hasQuests(userId, 'day', at.today) ? null : ensurePool('fitness', at.today, fitnessTier(prof.tier), poolSex(prof.sex)),
    hasQuests(userId, 'week', at.weekStart) ? null : ensurePool('weekly', at.weekStart, fitnessTier(prof.tier), poolSex(prof.sex)),
  ]);
  const { rows } = refreshed(userId, at);
  const list = rows.map(row => ({ grp: row.grp, quest: toQuest(row) }));
  const fitness = list.filter(item => item.grp === 'fitness').map(item => item.quest);
  // The plan shown matches where this user's fitness quests came from.
  const plan: FitnessPlan = (fitness.some(quest => quest.ai) && poolPlan(at.today, fitnessTier(prof.tier), prof.sex)) || catalogPlan(at.today, prof.tier, prof.sex);
  return {
    daily: list.filter(item => item.grp === 'daily').map(item => item.quest),
    weekly: list.filter(item => item.grp === 'weekly').map(item => item.quest),
    fitness: {
      plan: { title: plan.title, tier: plan.tier, sex: plan.sex, minutes: plan.minutes, source: plan.source,
        exercises: plan.exercises.map(item => ({ code: item.code, name: item.name, sets: item.sets, reps: item.reps, seconds: item.seconds, tip: item.tip })) },
      quests: fitness,
    },
    resetsAt: { daily: nextLocalDay(at.today, at.zone), weekly: nextLocalDay(addDays(at.weekStart, 6), at.zone) },
  };
}

/** Claimable count for /me and /notify; never creates a set (see `refreshed`). */
export function claimable(userId: number, now = new Date()): number {
  return refreshed(userId, clock(now), false).rows.filter(row => row.completed_at && !row.claimed_at).length;
}
/** Re-evaluates progress after an upload or a social action. */
export function refresh(userId: number, now = new Date()) { refreshed(userId, clock(now), false); }

function owned(userId: number, id: unknown, at: Clock) {
  const row = typeof id === 'string' ? db.prepare('SELECT * FROM step_quests WHERE id=? AND user_id=?').get(id, userId) as any : null;
  if (!row) throw fail(404, 'not_found');
  if (row.period_key !== (row.period === 'day' ? at.today : at.weekStart)) throw fail(409, 'quest_expired');
  return row;
}

export function complete(userId: number, id: unknown, body: any, now = new Date()) {
  const at = clock(now);
  const row = owned(userId, id, at);
  if (!row.self_report) throw fail(400, 'not_self_report');
  if (row.completed_at) return toQuest(row);
  const amount = body?.amount;
  if (amount !== undefined && amount !== null && (!Number.isInteger(amount) || amount < 1 || amount > 100_000)) throw fail(400, 'invalid_amount');
  // `amount` is the ABSOLUTE progress the client's counter shows (never an
  // increment): idempotent under double taps/retries and it can never go backwards.
  const progress = Math.min(row.target, amount ? Math.max(row.progress, amount) : row.target);
  if (progress >= row.target) {
    const dayStart = startOfLocalDay(at.today, at.zone).toISOString();
    const reported = Number((db.prepare('SELECT COUNT(*) AS n FROM step_quests WHERE user_id=? AND self_report=1 AND completed_at>=?').get(userId, dayStart) as any).n);
    if (reported >= MAX_SELF_REPORTS_PER_DAY) throw fail(429, 'self_report_limit');
  }
  db.prepare('UPDATE step_quests SET progress=?, completed_at=? WHERE id=?').run(progress, progress >= row.target ? at.iso : null, row.id);
  refreshed(userId, at, false);
  return toQuest(db.prepare('SELECT * FROM step_quests WHERE id=?').get(row.id));
}

export function claim(userId: number, id: unknown, now = new Date()) {
  const at = clock(now);
  refreshed(userId, at, false);
  const row = owned(userId, id, at);
  if (row.claimed_at) throw fail(409, 'already_claimed');
  if (!row.completed_at) throw fail(409, 'quest_not_completed');
  const before = levelOf(userId);
  db.transaction(() => {
    db.prepare('UPDATE step_quests SET claimed_at=? WHERE id=? AND claimed_at IS NULL').run(at.iso, row.id);
    grant(userId, 'quest', row.id, row.xp, row.coins, at.iso);
  })();
  sync(userId, now);
  const after = levelOf(userId);
  return {
    quest: toQuest(db.prepare('SELECT * FROM step_quests WHERE id=?').get(row.id)), reward: { xp: row.xp as number, coins: row.coins as number },
    levelUp: after.level > before.level ? { from: before.level, to: after.level, title: after.title } : null,
  };
}
