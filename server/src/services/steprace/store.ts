// StepRace v2 persistence primitives shared by the feature services: profiles,
// the XP/coin ledger, owned items and the family "user card".
import { db, getSetting } from '../../lib/db.js';
import { addDays, localDay, stepsTimeZone, weekStartOf } from '../steps.js';
import { DEFAULT_THEME, SLOTS, shopItem, type Sex, type Slot, type Tier } from './catalog.js';
import { V1_GOAL, dayXpLedger, defaultGoal, levelFromXp, pausedDaysFrom, streakFrom, type DayRow } from './game.js';

export const fail = (status: number, message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), { status, ...extra });

export interface Clock { now: Date; iso: string; today: string; weekStart: string; zone: string }
export function clock(now = new Date()): Clock {
  const zone = stepsTimeZone();
  const today = localDay(now, zone);
  return { now, iso: now.toISOString(), today, weekStart: weekStartOf(today), zone };
}
export function localHour(now: Date, zone: string): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(now)) % 24;
}
/** The instant the local calendar day `day` begins (DST-safe: probes the offset). */
export function startOfLocalDay(day: string, zone: string): Date {
  let guess = new Date(`${day}T00:00:00Z`).getTime();
  for (let round = 0; round < 3; round += 1) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(guess));
    const value = (type: string) => Number(parts.find(part => part.type === type)!.value);
    const shown = Date.UTC(value('year'), value('month') - 1, value('day'), value('hour') % 24, value('minute'), value('second'));
    const drift = shown - new Date(`${day}T00:00:00Z`).getTime();
    if (!drift) break;
    guess -= drift;
  }
  return new Date(guess);
}

// ---- text ----
export function cleanText(value: unknown, max: number, error: string, options: { required?: boolean; multiline?: boolean } = {}): string | null {
  if (value === undefined || value === null || value === '') { if (options.required) throw fail(400, error); return null; }
  if (typeof value !== 'string') throw fail(400, error);
  const text = value.replace(options.multiline ? /[\x00-\x09\x0b-\x1f\x7f]/g : /[\x00-\x1f\x7f]/g, ' ').trim();
  if (!text) { if (options.required) throw fail(400, error); return null; }
  if ([...text].length > max) throw fail(400, error);
  return text;
}

// ---- users ----
export interface UserCard { id: number; displayName: string; avatarUrl: string | null; avatarColor: string }
const toCard = (row: any): UserCard => ({
  id: row.id, displayName: row.display_name || row.username,
  avatarUrl: row.avatar_version ? `/api/steps/avatar/${row.id}?v=${row.avatar_version}` : null, avatarColor: row.avatar_color,
});
export function userCards(activeOnly = false): Map<number, UserCard> {
  const rows = db.prepare(`SELECT id,username,display_name,avatar_color,avatar_version FROM users${activeOnly ? ' WHERE disabled_at IS NULL' : ''}`).all() as any[];
  return new Map(rows.map(row => [row.id, toCard(row)]));
}
export function activeUser(id: unknown): UserCard | null {
  if (!Number.isInteger(id)) return null;
  const row = db.prepare('SELECT id,username,display_name,avatar_color,avatar_version FROM users WHERE id=? AND disabled_at IS NULL').get(id as number) as any;
  return row ? toCard(row) : null;
}

// ---- profile ----
export interface Profile {
  tier: Tier | null; sex: Sex | null; heightCm: number | null; weightKg: number | null; birthYear: number | null;
  dailyGoal: number; onboarded: boolean; equipped: Record<Slot, string | null>; announcedLevel: number; chatLastReadId: number;
}
function toProfile(row: any): Profile {
  return {
    tier: row?.tier || null, sex: row?.sex || null, heightCm: row?.height_cm ?? null, weightKg: row?.weight_kg ?? null, birthYear: row?.birth_year ?? null,
    dailyGoal: row?.daily_goal || defaultGoal(row?.tier || null), onboarded: !!(row?.onboarded || row?.tier),
    equipped: { frame: row?.equipped_frame || null, trail: row?.equipped_trail || null, emote: row?.equipped_emote || null, theme: row?.equipped_theme || null },
    announcedLevel: row?.announced_level || 1, chatLastReadId: row?.chat_last_read_id || 0,
  };
}
export const profile = (userId: number): Profile => toProfile(db.prepare('SELECT * FROM step_profiles WHERE user_id=?').get(userId));
export function ensureProfile(userId: number, iso: string) {
  db.prepare('INSERT OR IGNORE INTO step_profiles (user_id,updated_at) VALUES (?,?)').run(userId, iso);
}
const PROFILE_COLUMNS = { tier: 'tier', sex: 'sex', heightCm: 'height_cm', weightKg: 'weight_kg', birthYear: 'birth_year', dailyGoal: 'daily_goal' } as const;

export function saveProfile(userId: number, body: any, at: Clock): Profile {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail(400, 'invalid_profile');
  const int = (value: unknown, min: number, max: number) => {
    if (value === null) return null;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw fail(400, 'invalid_profile');
    return value as number;
  };
  const oneOf = (value: unknown, allowed: readonly string[]) => {
    if (value === null) return null;
    if (typeof value !== 'string' || !allowed.includes(value)) throw fail(400, 'invalid_profile');
    return value;
  };
  const changes: Partial<Record<keyof typeof PROFILE_COLUMNS, string | number | null>> = {};
  if (body.tier !== undefined) changes.tier = oneOf(body.tier, ['beginner', 'medium', 'expert']);
  if (body.sex !== undefined) changes.sex = oneOf(body.sex, ['male', 'female']);
  if (body.heightCm !== undefined) changes.heightCm = int(body.heightCm, 100, 230);
  if (body.weightKg !== undefined) changes.weightKg = int(body.weightKg, 30, 250);
  if (body.birthYear !== undefined) changes.birthYear = int(body.birthYear, 1900, Number(at.today.slice(0, 4)));
  if (body.dailyGoal !== undefined) changes.dailyGoal = int(body.dailyGoal, 1000, 50_000);
  ensureProfile(userId, at.iso);
  for (const [key, value] of Object.entries(changes)) {
    db.prepare(`UPDATE step_profiles SET ${PROFILE_COLUMNS[key as keyof typeof PROFILE_COLUMNS]}=? WHERE user_id=?`).run(value, userId);
  }
  if (body.onboarded === true || changes.tier) db.prepare('UPDATE step_profiles SET onboarded=1 WHERE user_id=?').run(userId);
  db.prepare('UPDATE step_profiles SET updated_at=? WHERE user_id=?').run(at.iso, userId);
  const saved = profile(userId);
  // A new goal applies from today on; finished days keep the goal they were walked under.
  db.prepare('UPDATE step_days SET goal=? WHERE user_id=? AND day>=?').run(saved.dailyGoal, userId, at.today);
  return saved;
}

export function setEquipped(userId: number, slot: Slot, code: string | null, at: Clock) {
  if (!SLOTS.includes(slot)) throw fail(400, 'invalid_slot');
  ensureProfile(userId, at.iso);
  db.prepare(`UPDATE step_profiles SET equipped_${slot}=?, updated_at=? WHERE user_id=?`).run(code, at.iso, userId);
}

// ---- days ----
export interface StoredDay extends DayRow { distanceM: number | null; calories: number | null; activeMin: number | null; hours: number[] | null }
function parseHours(raw: unknown): number[] | null {
  if (typeof raw !== 'string') return null;
  try { const hours = JSON.parse(raw); return Array.isArray(hours) && hours.length === 24 ? hours.map(value => Number(value) || 0) : null; } catch { return null; }
}
const toDay = (row: any): StoredDay => ({
  day: row.day, steps: row.steps, goal: row.goal || V1_GOAL, distanceM: row.distance_m ?? null, calories: row.calories ?? null,
  activeMin: row.active_min ?? null, hours: parseHours(row.hours),
});
export function dayRows(userId: number, from = '0000-00-00', to = '9999-99-99'): StoredDay[] {
  return (db.prepare('SELECT day,steps,goal,distance_m,calories,active_min,hours FROM step_days WHERE user_id=? AND day>=? AND day<=? ORDER BY day').all(userId, from, to) as any[]).map(toDay);
}
/** The rows that decide the CURRENT streak: from the last day that broke it on.
 *  Nothing before a break can matter, so years of history stay unread. */
export function currentRunRows(userId: number, today: string, paused: ReadonlySet<string>): DayRow[] {
  const missed = db.prepare('SELECT day FROM step_days WHERE user_id=? AND day<? AND steps<COALESCE(NULLIF(goal,0),?) ORDER BY day DESC LIMIT 1');
  let from = today;
  do { from = (missed.get(userId, from, V1_GOAL) as any)?.day || ''; } while (from && paused.has(from));
  return (db.prepare('SELECT day,steps,goal FROM step_days WHERE user_id=? AND day>=? ORDER BY day').all(userId, from) as any[])
    .map(row => ({ day: row.day, steps: row.steps, goal: row.goal || V1_GOAL }));
}

/** Sick leave: days on which a missed goal does not break this user's streak. */
export const pausedDays = (userId: number): Set<string> => pausedDaysFrom(getSetting('steps_streak_pauses', ''), userId);

// ---- ledger ----
/** Grants once per (user, kind, ref); returns false when it was already granted. */
export function grant(userId: number, kind: string, ref: string, xp: number, coins: number, iso: string): boolean {
  return Number(db.prepare('INSERT OR IGNORE INTO step_events (user_id,kind,ref,xp,coins,created_at) VALUES (?,?,?,?,?,?)')
    .run(userId, kind, ref, xp, coins, iso).changes) > 0;
}
export function balance(userId: number): { xp: number; coins: number } {
  const row = db.prepare('SELECT COALESCE(SUM(xp),0) AS xp, COALESCE(SUM(coins),0) AS coins FROM step_events WHERE user_id=?').get(userId) as any;
  return { xp: Number(row.xp), coins: Number(row.coins) };
}
/** Spends inside the caller's transaction; coins can never go negative. */
export function spend(userId: number, kind: string, ref: string, coins: number, iso: string) {
  if (balance(userId).coins < coins) throw fail(402, 'not_enough_coins');
  if (!grant(userId, kind, ref, 0, -coins, iso)) throw fail(409, 'already_processed');
}
export const eventCount = (userId: number, kind: string): number =>
  Number((db.prepare('SELECT COUNT(*) AS n FROM step_events WHERE user_id=? AND kind=?').get(userId, kind) as any).n);

/** Day XP is the one ledger value that is REPLACED: re-uploading a day (or a
 *  neighbour that changes its streak) rewrites that day's row, never adds one. */
export function recomputeDayXp(userId: number, fromDay: string, iso: string) {
  const xp = dayXpLedger(dayRows(userId), pausedDays(userId));
  const upsert = db.prepare(`INSERT INTO step_events (user_id,kind,ref,xp,coins,created_at) VALUES (?,'day',?,?,0,?)
    ON CONFLICT(user_id,kind,ref) DO UPDATE SET xp=excluded.xp`);
  for (const [day, value] of xp) if (day >= fromDay) upsert.run(userId, day, value, iso);
}

export function levelOf(userId: number) { return levelFromXp(balance(userId).xp); }
export function levels(): Map<number, number> {
  const rows = db.prepare('SELECT user_id, COALESCE(SUM(xp),0) AS xp FROM step_events GROUP BY user_id').all() as any[];
  return new Map(rows.map(row => [row.user_id, levelFromXp(Number(row.xp)).level]));
}
export function streakOf(userId: number, today: string) { return streakFrom(dayRows(userId), today, pausedDays(userId)); }

// ---- items ----
export function ownedCodes(userId: number): Set<string> {
  const owned = new Set<string>((db.prepare('SELECT code FROM step_items WHERE user_id=?').all(userId) as any[]).map(row => row.code));
  owned.add(DEFAULT_THEME);
  return owned;
}
export function addItem(userId: number, code: string, source: string, iso: string): boolean {
  return Number(db.prepare('INSERT OR IGNORE INTO step_items (user_id,code,source,acquired_at) VALUES (?,?,?,?)').run(userId, code, source, iso).changes) > 0;
}
export function shopView(code: string, owned: Set<string>, equipped: Record<Slot, string | null>) {
  const def = shopItem(code);
  if (!def) return null;
  const worn = equipped[def.slot] === def.code || (def.code === DEFAULT_THEME && !equipped.theme);
  return { ...def, owned: owned.has(def.code), equipped: worn };
}

/** v2 fields added to every user in the v1 /summary and /race payloads. */
export function decorateUsers<T extends { id: number }>(users: T[], today: string) {
  const xp = new Map<number, number>((db.prepare('SELECT user_id, COALESCE(SUM(xp),0) AS xp FROM step_events GROUP BY user_id').all() as any[])
    .map(row => [row.user_id, Number(row.xp)]));
  const worn = new Map<number, any>((db.prepare('SELECT user_id,equipped_frame,equipped_trail,equipped_emote,equipped_theme FROM step_profiles').all() as any[])
    .map(row => [row.user_id, row]));
  return users.map(user => {
    const paused = pausedDays(user.id);
    const level = levelFromXp(xp.get(user.id) || 0);
    const gear = worn.get(user.id);
    return {
      ...user, level: level.level, title: level.title, streak: streakFrom(currentRunRows(user.id, today, paused), today, paused).current,
      equipped: { frame: gear?.equipped_frame || null, trail: gear?.equipped_trail || null, emote: gear?.equipped_emote || null, theme: gear?.equipped_theme || null },
    };
  });
}
export { addDays };
