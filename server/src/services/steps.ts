// StepRace: per-user daily step totals, the monthly race computed from them,
// and the narrow device tokens the Android app uploads with. Nothing is ever
// deleted at a month boundary — a "reset" is just the next month's window.
import crypto from 'node:crypto';
import { db, getSetting } from '../lib/db.js';
import { serverTimeZone } from '../lib/backup-schedule.js';
import { defaultGoal } from './steprace/game.js';

export const DAILY_GOAL = 10_000;
export const MAX_DAYS_PER_UPLOAD = 62;
export const MAX_DAY_AGE = 62;
export const MAX_STEPS = 200_000;
export const MAX_ACTIVE_TOKENS = 10;

const fail = (status: number, message: string) => Object.assign(new Error(message), { status });
const pad = (value: number) => String(value).padStart(2, '0');

// ---- calendar helpers (day keys are plain local dates, compared as strings) ----

function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

/** Zone for "today" and month boundaries. Containers default to UTC, which
 *  would flip the family's day at 01:00/02:00 local, so an unconfigured (UTC)
 *  server falls back to the household zone; an admin setting overrides both. */
export function stepsTimeZone(): string {
  const configured = getSetting('steps_timezone', '').trim();
  if (configured && validZone(configured)) return configured;
  const zone = serverTimeZone();
  return /^(etc\/)?(utc|gmt|uct|zulu|universal)$/i.test(zone) ? 'Europe/Amsterdam' : zone;
}

export function localDay(now: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const pick = (type: string) => parts.find(part => part.type === type)!.value;
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export function validDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

export function addDays(day: string, amount: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
}

/** Monday of the week containing `day`. */
export function weekStartOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return addDays(day, -((weekday + 6) % 7));
}

export const validMonth = (month: unknown): month is string => typeof month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(month);
export function daysInMonth(month: string): number {
  const [year, index] = month.split('-').map(Number);
  return new Date(Date.UTC(year, index, 0)).getUTCDate();
}
export function previousMonth(month: string): string {
  const [year, index] = month.split('-').map(Number);
  return index === 1 ? `${year - 1}-12` : `${year}-${pad(index - 1)}`;
}

export function monthGoal(month: string): number {
  const override = Number(getSetting('steps_month_goal', ''));
  return Number.isInteger(override) && override > 0 ? override : DAILY_GOAL * daysInMonth(month);
}

// ---- device tokens ----

export const hashStepToken = (token: string) => crypto.createHash('sha256').update(token, 'utf8').digest('hex');

export function cleanDeviceName(value: unknown): string {
  if (typeof value !== 'string') throw fail(400, 'invalid_device_name');
  const name = value.replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!name || name.length > 80) throw fail(400, 'invalid_device_name');
  return name;
}

export function createDeviceToken(userId: number, deviceName: unknown): { id: string; token: string } {
  const name = cleanDeviceName(deviceName);
  const active = (db.prepare('SELECT COUNT(*) AS n FROM step_tokens WHERE user_id=? AND revoked_at IS NULL').get(userId) as any).n;
  if (active >= MAX_ACTIVE_TOKENS) throw fail(409, 'too_many_device_tokens');
  const id = `st_${crypto.randomUUID()}`;
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO step_tokens (id,user_id,token_hash,device_name,created_at) VALUES (?,?,?,?,?)')
    .run(id, userId, hashStepToken(token), name, new Date().toISOString());
  return { id, token };
}

export function listDeviceTokens(userId: number) {
  return (db.prepare(`SELECT id,device_name,created_at,last_used_at FROM step_tokens
    WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC`).all(userId) as any[])
    .map(row => ({ id: row.id, deviceName: row.device_name, createdAt: row.created_at, lastUsedAt: row.last_used_at || null }));
}

export function revokeDeviceToken(userId: number, id: string): { deviceName: string } | null {
  const row = db.prepare('SELECT device_name FROM step_tokens WHERE id=? AND user_id=? AND revoked_at IS NULL').get(id, userId) as any;
  if (!row) return null;
  db.prepare('UPDATE step_tokens SET revoked_at=? WHERE id=? AND user_id=?').run(new Date().toISOString(), id, userId);
  return { deviceName: row.device_name };
}

/** Resolves a presented token to its ACTIVE account row, or null. The lookup is
 *  by SHA-256 (the secret itself is never stored or compared), and the stored
 *  digest is re-checked in constant time so a match never depends on how the
 *  index compared the strings. */
export function authenticateStepToken(presented: unknown, now = new Date()): { user: any; tokenId: string } | null {
  if (typeof presented !== 'string' || presented.length < 20 || presented.length > 128 || !/^[A-Za-z0-9_-]+$/.test(presented)) return null;
  const digest = hashStepToken(presented);
  const row = db.prepare(`SELECT t.id AS token_id, t.token_hash, t.last_used_at, u.* FROM step_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.token_hash=? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`).get(digest) as any;
  if (!row) return null;
  const stored = Buffer.from(String(row.token_hash), 'hex');
  const expected = Buffer.from(digest, 'hex');
  if (stored.length !== expected.length || !crypto.timingSafeEqual(stored, expected)) return null;
  if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() > 60_000) {
    db.prepare('UPDATE step_tokens SET last_used_at=? WHERE id=?').run(now.toISOString(), row.token_id);
  }
  return { user: row, tokenId: row.token_id };
}

// Failed StepToken attempts per client address. A 256-bit token cannot be
// guessed; this only keeps a broken or hostile client from hammering the table.
const FAILURE_WINDOW_MS = 5 * 60_000;
const FAILURE_LIMIT = 30;
const failures = new Map<string, { count: number; resetAt: number }>();

export function stepTokenBlockedMs(ip: string, now = Date.now()): number {
  const entry = failures.get(ip);
  if (!entry) return 0;
  if (entry.resetAt <= now) { failures.delete(ip); return 0; }
  return entry.count >= FAILURE_LIMIT ? entry.resetAt - now : 0;
}
export function recordStepTokenFailure(ip: string, now = Date.now()) {
  if (failures.size > 5000) for (const [key, entry] of failures) if (entry.resetAt <= now) failures.delete(key);
  const entry = failures.get(ip);
  if (!entry || entry.resetAt <= now) failures.set(ip, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
  else entry.count += 1;
}
export function resetStepTokenFailures() { failures.clear(); }

// ---- uploads ----

export function saveDays(userId: number, body: any, now = new Date()): number {
  const invalid = () => fail(400, 'invalid_steps');
  const days = body?.days;
  if (!Array.isArray(days) || days.length > MAX_DAYS_PER_UPLOAD) throw invalid();
  const source = body.source === undefined ? 'health-connect' : body.source;
  if (typeof source !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(source)) throw invalid();
  const device = body.device === undefined || body.device === null ? null : body.device;
  if (device !== null && (typeof device !== 'string' || device.length > 80)) throw invalid();
  const today = localDay(now, stepsTimeZone());
  // +1 day: the phone computes its own local date and may be a zone ahead.
  const newest = addDays(today, 1), oldest = addDays(today, -MAX_DAY_AGE);
  // v2 extras are optional per entry; a v1 client that omits them never erases stored values.
  const optional = (value: unknown, max: number): number | null => {
    if (value === undefined || value === null) return null;
    if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > max) throw invalid();
    return value as number;
  };
  const clean = new Map<string, { steps: number; distanceM: number | null; calories: number | null; activeMin: number | null; hours: string | null }>();
  for (const entry of days) {
    if (!entry || typeof entry !== 'object' || !validDay(entry.day) || entry.day > newest || entry.day < oldest) throw invalid();
    if (!Number.isInteger(entry.steps) || entry.steps < 0 || entry.steps > MAX_STEPS) throw invalid();
    let hours: string | null = null;
    if (entry.hours !== undefined && entry.hours !== null) {
      if (!Array.isArray(entry.hours) || entry.hours.length !== 24
        || entry.hours.some((value: unknown) => !Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_STEPS)) throw invalid();
      hours = JSON.stringify(entry.hours);
    }
    clean.set(entry.day, {
      steps: entry.steps, distanceM: optional(entry.distanceM, 300_000), calories: optional(entry.calories, 20_000),
      activeMin: optional(entry.activeMin, 1440), hours,
    });
  }
  const stamp = now.toISOString();
  const profile = db.prepare('SELECT tier,daily_goal FROM step_profiles WHERE user_id=?').get(userId) as any;
  const goal = profile?.daily_goal || defaultGoal(profile?.tier || null);
  // A finished day keeps the goal it was walked under; today follows the profile.
  // The same phone may correct a day down. A second phone of the same person only
  // counts where it saw more, so a phone left at home never wipes a walked day.
  const upsert = db.prepare(`INSERT INTO step_days (user_id,day,steps,source,device,updated_at,distance_m,calories,active_min,hours,goal) VALUES (?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,day) DO UPDATE SET steps=excluded.steps, source=excluded.source, device=excluded.device, updated_at=excluded.updated_at,
      distance_m=COALESCE(excluded.distance_m, distance_m), calories=COALESCE(excluded.calories, calories),
      active_min=COALESCE(excluded.active_min, active_min), hours=COALESCE(excluded.hours, hours),
      goal=CASE WHEN excluded.day >= ? THEN excluded.goal ELSE goal END
    WHERE device IS NULL OR excluded.device IS NULL OR device=excluded.device OR excluded.steps >= steps`);
  const seen = db.prepare('UPDATE step_days SET updated_at=? WHERE user_id=? AND day=?');
  db.transaction(() => {
    for (const [day, entry] of clean) {
      const saved = upsert.run(userId, day, entry.steps, source, device, stamp, entry.distanceM, entry.calories, entry.activeMin, entry.hours, goal, today);
      if (!Number(saved.changes)) seen.run(stamp, userId, day);
    }
  })();
  return clean.size;
}

/** Days named by an upload body that passed `saveDays` (for the v2 game hooks). */
export function uploadedDays(body: any): string[] {
  return Array.isArray(body?.days) ? [...new Set<string>(body.days.map((entry: any) => entry?.day).filter(validDay))].sort() : [];
}

// ---- reads ----

function activeUsers(meId: number) {
  return (db.prepare('SELECT id,username,display_name,avatar_color,avatar_version FROM users WHERE disabled_at IS NULL').all() as any[])
    .map(row => ({
      id: row.id as number, username: row.username as string, displayName: (row.display_name || row.username) as string,
      avatarColor: row.avatar_color as string,
      avatarUrl: row.avatar_version ? `/api/steps/avatar/${row.id}?v=${row.avatar_version}` : null,
      me: row.id === meId,
    }));
}
const byName = (a: { displayName: string }, b: { displayName: string }) => a.displayName.localeCompare(b.displayName, 'en', { sensitivity: 'base' });

export function summary(meId: number, now = new Date()) {
  const today = localDay(now, stepsTimeZone());
  const month = today.slice(0, 7);
  const weekStart = weekStartOf(today), weekEnd = addDays(weekStart, 6);
  const monthStart = `${month}-01`, monthEnd = `${month}-31`;
  const from = weekStart < monthStart ? weekStart : monthStart;
  const to = weekEnd > monthEnd ? weekEnd : monthEnd;
  const totals = new Map<number, { today: number; week: number; month: number }>();
  for (const row of db.prepare('SELECT user_id,day,steps FROM step_days WHERE day>=? AND day<=?').all(from, to) as any[]) {
    const entry = totals.get(row.user_id) || { today: 0, week: 0, month: 0 };
    if (row.day === today) entry.today += row.steps;
    if (row.day >= weekStart && row.day <= weekEnd) entry.week += row.steps;
    if (row.day.startsWith(month)) entry.month += row.steps;
    totals.set(row.user_id, entry);
  }
  const synced = new Map<number, string>((db.prepare('SELECT user_id, MAX(updated_at) AS at FROM step_days GROUP BY user_id').all() as any[])
    .map(row => [row.user_id, row.at]));
  const users = activeUsers(meId).map(({ me, ...user }) => ({
    ...user, ...(totals.get(user.id) || { today: 0, week: 0, month: 0 }), lastSyncAt: synced.get(user.id) || null, me,
  })).sort((a, b) => b.today - a.today || byName(a, b));
  return { today, month, weekStart, users };
}

function monthRows(month: string) {
  const perUser = new Map<number, { day: string; steps: number }[]>();
  for (const row of db.prepare('SELECT user_id,day,steps FROM step_days WHERE day>=? AND day<=? ORDER BY day').all(`${month}-01`, `${month}-31`) as any[]) {
    const list = perUser.get(row.user_id) || [];
    list.push({ day: row.day, steps: row.steps });
    perUser.set(row.user_id, list);
  }
  return perUser;
}

export function race(meId: number, requestedMonth: unknown, now = new Date()) {
  const today = localDay(now, stepsTimeZone());
  const currentMonth = today.slice(0, 7);
  if (requestedMonth !== undefined && requestedMonth !== '' && !validMonth(requestedMonth)) throw fail(400, 'invalid_month');
  const month = validMonth(requestedMonth) ? requestedMonth : currentMonth;
  const goal = monthGoal(month);
  const rows = monthRows(month);
  const people = activeUsers(meId);
  const users = people.map(({ me, ...user }) => {
    const daily = rows.get(user.id) || [];
    let total = 0; let best: { day: string; steps: number } | null = null; let reachedGoalAt: string | null = null;
    for (const entry of daily) {
      total += entry.steps;
      if (entry.steps > 0 && (!best || entry.steps > best.steps)) best = { ...entry };
      if (!reachedGoalAt && total >= goal) reachedGoalAt = entry.day;
    }
    return { ...user, total, best, daily, reachedGoalAt, me };
  }).sort((a, b) => b.total - a.total || byName(a, b));

  const before = previousMonth(month);
  const beforeRows = monthRows(before);
  const podium = people.map(user => ({
    id: user.id, displayName: user.displayName, avatarColor: user.avatarColor, avatarUrl: user.avatarUrl,
    total: (beforeRows.get(user.id) || []).reduce((sum, entry) => sum + entry.steps, 0),
  })).filter(user => user.total > 0).sort((a, b) => b.total - a.total || byName(a, b)).slice(0, 3);

  return {
    month, daysInMonth: daysInMonth(month), dayOfMonth: month === currentMonth ? Number(today.slice(8)) : null,
    goal, users, previous: { month: before, podium },
  };
}
