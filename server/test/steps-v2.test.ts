import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

// StepRace v2 against the real migration + real SQLite (node:sqlite, so it runs
// where better-sqlite3 cannot load) + the real router and auth middleware.
const SECRET = 'steps-v2-test-signing-secret';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-steps-v2-'));
const sqlite = new DatabaseSync(':memory:');
const USERS_SQL = `CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, email TEXT, role TEXT NOT NULL DEFAULT 'user',
    avatar_color TEXT NOT NULL DEFAULT '#6366f1', avatar_version INTEGER NOT NULL DEFAULT 0, storage_quota_bytes INTEGER NOT NULL DEFAULT 0,
    ai_mode TEXT, ai_mode_max TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, features TEXT NOT NULL DEFAULT '{}', disabled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));`;
const migrate = (database: DatabaseSync) => {
  for (const version of [12, 13]) {
    AERIE_MIGRATIONS.find(item => item.version === version)!.up({
      exec: (sql: string) => database.exec(sql), prepare: (sql: string) => database.prepare(sql), transaction: (fn: any) => fn,
    } as any);
  }
};
sqlite.exec(`PRAGMA foreign_keys = ON; ${USERS_SQL}
  CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_name TEXT, device_type TEXT, ip TEXT, user_agent TEXT,
    expires_at TEXT NOT NULL, revoked_at TEXT, last_seen TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO settings (key,value) VALUES ('steps_timezone','Europe/Amsterdam');
  INSERT INTO users (id,username,display_name,avatar_version,role) VALUES (7,'ann','Ann',3,'user'),(8,'bob','Bob',0,'user'),(9,'cy','Cy',0,'user'),(10,'gone','Gone',0,'user'),(11,'root','Root',0,'admin');
  UPDATE users SET disabled_at='2026-01-01 00:00:00' WHERE id=10;`);
migrate(sqlite);

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jwtSecret: SECRET, dataDir, publicUrl: '', lanUrl: '', deepseek: { apiKey: '' }, ollama: { url: '', model: '' } } },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn },
    audit: () => {},
    getSetting: (key: string, def = '') => (sqlite.prepare('SELECT value FROM settings WHERE key=?').get(key) as any)?.value ?? def,
  },
});
// No test here may reach a model: external AI is off (the default), and the module is a tripwire.
mock.module(new URL('../src/services/ai.js', import.meta.url).href, {
  namedExports: { available: async () => { throw new Error('ai must not be called'); }, instruct: async () => { throw new Error('ai must not be called'); } },
});

const { authMiddleware, csrfProtection } = await import('../src/lib/auth.js');
const player = await import('../src/services/steprace/me.js');
const quests = await import('../src/services/steprace/quests.js');
const rewards = await import('../src/services/steprace/rewards.js');
const moments = await import('../src/services/steprace/moments.js');
const chat = await import('../src/services/steprace/chat.js');
const { notify } = await import('../src/services/steprace/notify.js');
const { imageFile } = await import('../src/services/steprace/images.js');
const store = await import('../src/services/steprace/store.js');
const stepsRouter = (await import('../src/routes/steps.js')).default;

fs.mkdirSync(path.join(dataDir, 'tmp'), { recursive: true });
const app = express();
app.use(cookieParser());
app.use(express.json());
app.use('/api/steps', stepsRouter);
app.use('/api', authMiddleware);
app.use('/api', csrfProtection);
app.use((err: any, _req: any, res: any, _next: any) => { res.status(err?.status || 500).json({ error: err?.message || 'server_error' }); });
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
after(() => { server.close(); sqlite.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

function session(userId: number, username: string, role = 'user') {
  const sid = `sid-${userId}-${Math.random()}`;
  sqlite.prepare("INSERT INTO auth_sessions (id,user_id,expires_at) VALUES (?,?,datetime('now','+1 day'))").run(sid, userId);
  return `Bearer ${jwt.sign({ id: userId, username, role, sid }, SECRET, { expiresIn: '1d', audience: 'aerie-account' })}`;
}
const ann = session(7, 'ann'), bob = session(8, 'bob'), root = session(11, 'root', 'admin');
async function api(method: string, url: string, options: { auth?: string; body?: unknown; form?: FormData } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { ...(options.auth ? { Authorization: options.auth } : {}), ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: options.form ?? (options.body !== undefined ? JSON.stringify(options.body) : undefined),
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  let body: any = buffer; try { body = JSON.parse(buffer.toString('utf8')); } catch { /* binary */ }
  return { status: response.status, body, headers: response.headers };
}
const status = (fn: () => unknown) => { try { fn(); return 200; } catch (error: any) { return `${error.status}:${error.message}`; } };
const count = (sql: string, ...args: any[]) => Number((sqlite.prepare(sql).get(...args) as any).n);
const seed = (userId: number, xp: number, coins: number) =>
  sqlite.prepare('INSERT INTO step_events (user_id,kind,ref,xp,coins,created_at) VALUES (?,?,?,?,?,?)').run(userId, 'seed', `s${Math.random()}`, xp, coins, NOW.toISOString());
function wipe() {
  for (const table of ['step_days', 'step_profiles', 'step_events', 'step_quests', 'step_achievements', 'step_items', 'step_chests', 'step_gifts',
    'step_moments', 'step_chat', 'step_nudges', 'step_ai_quests']) sqlite.exec(`DELETE FROM ${table}`);
}
// Monday 21 Sep 2026, 12:00 in Amsterdam: week start = today.
const NOW = new Date('2026-09-21T10:00:00Z');
const TODAY = '2026-09-21';

test('migration 13: v2 tables exist, re-running is harmless, and everything cascades with the account', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec(`PRAGMA foreign_keys = ON; ${USERS_SQL} INSERT INTO users (id,username,display_name) VALUES (1,'a','A'),(2,'b','B');`);
    database.prepare('SELECT 1').get();
    AERIE_MIGRATIONS.find(item => item.version === 12)!.up({ exec: (sql: string) => database.exec(sql), prepare: (sql: string) => database.prepare(sql), transaction: (fn: any) => fn } as any);
    database.prepare('INSERT INTO step_days (user_id,day,steps,updated_at) VALUES (1,?,?,?)').run('2026-09-01', 1200, 'x');
    migrate(database); migrate(database);
    assert.equal(AERIE_MIGRATIONS.at(-1)!.version >= 13, true);
    assert.deepEqual({ ...(database.prepare('SELECT steps,goal,distance_m,hours FROM step_days').get() as any) }, { steps: 1200, goal: null, distance_m: null, hours: null }, 'v1 rows survive untouched');
    const stamp = '2026-09-01T10:00:00.000Z';
    database.prepare('INSERT INTO step_profiles (user_id,updated_at) VALUES (1,?)').run(stamp);
    const event = database.prepare('INSERT INTO step_events (user_id,kind,ref,xp,coins,created_at) VALUES (?,?,?,?,?,?)');
    event.run(1, 'quest', 'q1', 10, 5, stamp);
    assert.throws(() => event.run(1, 'quest', 'q1', 10, 5, stamp), /UNIQUE|constraint/i, 'one grant per (user, kind, ref)');
    event.run(2, 'quest', 'q1', 10, 5, stamp);
    database.prepare("INSERT INTO step_quests (id,user_id,period,period_key,slot,grp,kind,code,title,description,icon,target,unit,xp,coins,created_at) VALUES ('q',1,'day','2026-09-01',0,'daily','steps','c','t','d','i',1,'steps',1,1,?)").run(stamp);
    database.prepare("INSERT INTO step_achievements VALUES (1,'a',?)").run(stamp);
    database.prepare("INSERT INTO step_items VALUES (1,'frame_gold','shop',?)").run(stamp);
    database.prepare("INSERT INTO step_chests VALUES (1,'2026-09-01',1,1,NULL,?)").run(stamp);
    database.prepare("INSERT INTO step_gifts (id,from_user_id,to_user_id,kind,day,created_at) VALUES ('g1',1,2,'cheer','2026-09-01',?),('g2',2,1,'cheer','2026-09-01',?)").run(stamp, stamp);
    database.prepare("INSERT INTO step_moments (id,user_id,day,created_at,expires_at) VALUES ('m1',1,'2026-09-01',?,?),('m2',2,'2026-09-01',?,?)").run(stamp, stamp, stamp, stamp);
    database.prepare("INSERT INTO step_moment_views VALUES ('m2',1,?)").run(stamp);
    database.prepare("INSERT INTO step_moment_reactions VALUES ('m2',1,'🔥',?)").run(stamp);
    database.prepare("INSERT INTO step_chat (kind,user_id,text,created_at) VALUES ('text',1,'hi',?),('text',2,'yo',?)").run(stamp, stamp);
    database.prepare("INSERT INTO step_chat (kind,subject_user_id,text,dedup_key,created_at) VALUES ('system',1,'A did it','k',?)").run(stamp);
    assert.equal(Number(database.prepare("INSERT OR IGNORE INTO step_chat (kind,subject_user_id,text,dedup_key,created_at) VALUES ('system',1,'again','k',?)").run(stamp).changes), 0);
    database.prepare("INSERT INTO step_chat_reactions VALUES (2,1,'🔥',?)").run(stamp);
    database.prepare("INSERT INTO step_nudges VALUES (1,'2026-09-01','n',1)").run();
    database.prepare("INSERT INTO step_ai_quests VALUES ('2026-09-01','medium','any','fitness','{}',?)").run(stamp);
    database.prepare('DELETE FROM users WHERE id=1').run();
    for (const table of ['step_profiles', 'step_quests', 'step_achievements', 'step_items', 'step_chests', 'step_moment_views', 'step_moment_reactions', 'step_chat_reactions', 'step_nudges']) {
      assert.equal(Number((database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as any).n), 0, table);
    }
    assert.deepEqual(database.prepare('SELECT user_id FROM step_events').all().map((row: any) => row.user_id), [2]);
    assert.equal(Number((database.prepare('SELECT COUNT(*) AS n FROM step_gifts').get() as any).n), 0, 'gifts vanish with either side');
    assert.deepEqual(database.prepare('SELECT id FROM step_moments').all().map((row: any) => row.id), ['m2']);
    assert.deepEqual(database.prepare('SELECT text FROM step_chat').all().map((row: any) => row.text), ['yo'], 'their messages AND the system lines about them');
    assert.equal(Number((database.prepare('SELECT COUNT(*) AS n FROM step_ai_quests').get() as any).n), 1, 'the shared pool belongs to nobody');
  } finally { database.close(); }
});

test('day XP is idempotent: re-uploading never double-grants and a changed day rewrites its own (and its neighbours\') XP', () => {
  wipe();
  const upload = (days: any[]) => player.uploadDays(7, { days }, NOW);
  upload([{ day: '2026-09-18', steps: 10_000 }, { day: '2026-09-19', steps: 10_000 }, { day: '2026-09-20', steps: 10_000 }]);
  const dayXp = () => count("SELECT COALESCE(SUM(xp),0) AS n FROM step_events WHERE user_id=7 AND kind='day'");
  assert.equal(dayXp(), (100 + 50 + 10) + (100 + 50 + 20) + (100 + 50 + 30));
  upload([{ day: '2026-09-18', steps: 10_000 }, { day: '2026-09-19', steps: 10_000 }, { day: '2026-09-20', steps: 10_000 }]);
  upload([{ day: '2026-09-20', steps: 10_000 }]);
  assert.equal(dayXp(), 510, 'same totals, same XP');
  assert.equal(count("SELECT COUNT(*) AS n FROM step_events WHERE user_id=7 AND kind='day'"), 3);
  upload([{ day: '2026-09-19', steps: 5000 }]);
  assert.equal(dayXp(), 160 + 50 + 160, 'the broken streak also lowers the NEXT day');
  assert.deepEqual(player.me(7, NOW).streak, { current: 1, best: 1, goalMetToday: false, protectedUntil: null });
  // v1 rows that predate v2 (no ledger rows yet) are backfilled on first contact.
  sqlite.prepare("DELETE FROM step_events WHERE user_id=7 AND kind='day'").run();
  upload([{ day: TODAY, steps: 100 }]);
  assert.equal(dayXp(), 160 + 50 + 160 + 1);
});

test('PUT /days v2 extras: validated, optional, never erased by a v1 re-upload; estimates are flagged', () => {
  wipe();
  const hours = Array.from({ length: 24 }, (_, hour) => (hour === 9 ? 3000 : hour === 14 ? 2000 : 0));
  for (const bad of [{ distanceM: -1 }, { distanceM: 300_001 }, { calories: 20_001 }, { activeMin: 1441 }, { activeMin: 1.5 }, { hours: [1, 2] }, { hours: hours.map(String) }, { hours: 'x' }]) {
    assert.equal(status(() => player.uploadDays(7, { days: [{ day: TODAY, steps: 5000, ...bad }] }, NOW)), '400:invalid_steps', JSON.stringify(bad));
  }
  assert.equal(count('SELECT COUNT(*) AS n FROM step_days'), 0);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 5000, distanceM: 3900, calories: 210, activeMin: 48, hours, futureField: 1 }, { day: '2026-09-20', steps: 4000 }] }, NOW);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 5200 }] }, NOW);
  const week = player.history(7, { range: 'week' }, NOW);
  assert.deepEqual(week.days, [{ day: TODAY, steps: 5200, distanceM: 3900, calories: 210, activeMin: 48, goalMet: false, estimated: false }]);
  assert.deepEqual(week.hoursToday, hours);
  assert.deepEqual([week.range, week.goal, week.totals.steps, week.average], ['week', 10_000, 5200, 5200]);
  assert.equal(player.history(8, { range: 'week', userId: '7' }, NOW).hoursToday, null, 'hours are for the owner only');
  player.putMe(7, { heightCm: 180, sex: 'male', weightKg: 80 }, NOW);
  const month = player.history(7, { range: 'month' }, NOW);
  assert.equal(month.days.length, 21);
  assert.deepEqual(month.days[19], { day: '2026-09-20', steps: 4000, distanceM: 2988, calories: 160, activeMin: 0, goalMet: false, estimated: true });
  assert.equal(month.average, Math.round(9200 / 2), 'days before the first recorded one do not drag the average down');
  const year = player.history(7, { range: 'year' }, NOW) as any;
  assert.deepEqual([year.days.length, year.months.length, year.months[0].month, year.months[11]], [0, 12, '2025-10', { month: '2026-09', steps: 9200 }]);
  assert.equal(status(() => player.history(7, { range: 'decade' }, NOW)), '400:invalid_range');
  assert.equal(status(() => player.history(7, { userId: '10' }, NOW)), '404:not_found', 'disabled users are not readable');
});

test('GET/PUT /me: shape, validation, goal defaults by tier, explicit goal wins, a new goal applies from today', () => {
  wipe();
  player.uploadDays(7, { days: [{ day: '2026-09-20', steps: 7000 }, { day: TODAY, steps: 7000 }] }, NOW);
  const fresh = player.me(7, NOW);
  assert.deepEqual(Object.keys(fresh).sort(), ['bests', 'chest', 'coins', 'equipped', 'level', 'profile', 'streak', 'unread', 'user']);
  assert.deepEqual(fresh.user, { id: 7, displayName: 'Ann', avatarUrl: '/api/steps/avatar/7?v=3', avatarColor: '#6366f1' });
  assert.deepEqual(fresh.profile, { tier: null, sex: null, heightCm: null, weightKg: null, birthYear: null, dailyGoal: 10_000, onboarded: false });
  assert.deepEqual(fresh.equipped, { frame: null, trail: null, emote: null, theme: null });
  assert.deepEqual(fresh.chest, { available: false, openedToday: false });
  assert.deepEqual(fresh.unread, { chat: 0, gifts: 0, questsClaimable: 0 });
  assert.deepEqual(fresh.bests, { day: { day: '2026-09-20', steps: 7000 }, week: { weekStart: '2026-09-14', steps: 7000 }, month: { month: '2026-09', steps: 14_000 }, totalSteps: 14_000, totalKm: 10.5 });
  for (const bad of [{ tier: 'pro' }, { sex: 'x' }, { heightCm: 99 }, { heightCm: 231 }, { weightKg: 29 }, { weightKg: 251 }, { dailyGoal: 999 }, { dailyGoal: 50_001 }, { dailyGoal: 8000.5 }, { birthYear: 1800 }, { birthYear: 2027 }, [], null, 'x']) {
    assert.equal(status(() => player.putMe(7, bad, NOW)), '400:invalid_profile', JSON.stringify(bad));
  }
  const beginner = player.putMe(7, { tier: 'beginner', sex: 'female', heightCm: 165, weightKg: 60, birthYear: 1985 }, NOW);
  assert.deepEqual(beginner.profile, { tier: 'beginner', sex: 'female', heightCm: 165, weightKg: 60, birthYear: 1985, dailyGoal: 6000, onboarded: true });
  assert.deepEqual(beginner.streak, { current: 1, best: 1, goalMetToday: true, protectedUntil: null }, 'today now meets 6000; yesterday keeps its 10k goal');
  assert.equal(beginner.chest.available, true);
  assert.equal(beginner.level.xp, 70 + (70 + 50 + 10));
  assert.equal(player.putMe(7, { tier: 'expert' }, NOW).profile.dailyGoal, 12_000);
  assert.equal(player.putMe(7, { dailyGoal: 9000 }, NOW).profile.dailyGoal, 9000);
  assert.equal(player.putMe(7, { tier: 'medium' }, NOW).profile.dailyGoal, 9000, 'an explicit value wins over the tier default');
  assert.equal(player.putMe(7, { dailyGoal: null }, NOW).profile.dailyGoal, 8000);
  assert.equal(player.me(7, NOW).level.xp, 140, 'goal no longer met today: the bonus is taken back, never doubled');
  assert.equal(player.putMe(8, { onboarded: true }, NOW).profile.onboarded, true, 'the UI may let someone skip the tier question');
});

test('summary and race keep every v1 field and gain level/title/streak/equipped', () => {
  wipe();
  player.uploadDays(7, { days: [{ day: '2026-09-20', steps: 12_000 }, { day: TODAY, steps: 11_000 }] }, NOW);
  seed(7, 0, 5000); seed(7, 1000, 0);
  rewards.buy(7, 'frame_bronze', NOW); rewards.equip(7, { slot: 'frame', code: 'frame_bronze' }, NOW);
  const summary = player.summary(8, NOW);
  assert.deepEqual(summary.users.map(user => user.username), ['ann', 'bob', 'cy', 'root'], 'disabled users stay hidden');
  const first = summary.users[0] as any;
  assert.deepEqual([first.today, first.week, first.month, first.me, first.streak, first.equipped.frame], [11_000, 11_000, 23_000, false, 2, 'frame_bronze']);
  assert.deepEqual([first.level, first.title], [store.levelOf(7).level, store.levelOf(7).title]);
  assert.ok(first.level >= 3);
  const bobRow = summary.users[1] as any;
  assert.deepEqual([bobRow.level, bobRow.title, bobRow.streak, bobRow.equipped], [1, 'Stroller', 0, { frame: null, trail: null, emote: null, theme: null }]);
  const race = player.race(8, undefined, NOW);
  assert.deepEqual(Object.keys(race).sort(), ['dayOfMonth', 'daysInMonth', 'goal', 'month', 'previous', 'users']);
  const racer = race.users[0] as any;
  assert.deepEqual([racer.total, racer.streak, racer.equipped.frame, racer.daily.length], [23_000, 2, 'frame_bronze', 2]);
});

test('quests: 3 daily + 2 fitness + 3 weekly, stable, server-computed progress, self-report, claim flow with level-up', async () => {
  wipe();
  player.putMe(7, { tier: 'medium', sex: 'female' }, NOW);
  const first = await quests.quests(7, NOW);
  assert.deepEqual([first.daily.length, first.fitness.quests.length, first.weekly.length], [3, 2, 3]);
  assert.deepEqual(await quests.quests(7, NOW), first, 'lazily generated once, identical afterwards');
  player.putMe(7, { tier: 'expert' }, NOW);
  assert.deepEqual((await quests.quests(7, NOW)).daily, first.daily, 'a stored set does not change with the profile mid-period');
  assert.deepEqual(Object.keys(first.daily[0]).sort(), ['ai', 'code', 'coins', 'description', 'icon', 'id', 'kind', 'period', 'progress', 'selfReport', 'status', 'target', 'title', 'unit', 'xp']);
  assert.deepEqual([first.fitness.plan.tier, first.fitness.plan.sex, first.fitness.plan.source, first.fitness.plan.exercises.length], ['medium', 'female', 'catalog', 5]);
  assert.deepEqual(Object.keys(first.fitness.plan.exercises[0]).sort(), ['code', 'name', 'reps', 'seconds', 'sets', 'tip']);
  assert.deepEqual(first.resetsAt, { daily: '2026-09-21T22:00:00.000Z', weekly: '2026-09-27T22:00:00.000Z' });
  assert.ok([...first.daily, ...first.weekly, ...first.fitness.quests].every(quest => quest.status === 'active' && quest.progress === 0 && quest.ai === false));
  assert.notDeepEqual((await quests.quests(8, NOW)).daily.map(quest => quest.id), first.daily.map(quest => quest.id));

  // Server-computed progress: steps + hours + distance + social counters.
  const hours = Array.from({ length: 24 }, (_, hour) => (hour === 8 ? 6000 : hour === 15 ? 14_000 : 0));
  player.uploadDays(7, { days: [{ day: TODAY, steps: 20_000, distanceM: 15_000, hours }] }, NOW);
  rewards.sendGift(7, { toUserId: 8, kind: 'cheer' }, NOW);
  await chat.post(7, { text: 'hi all' }, undefined, NOW);
  const after = await quests.quests(7, NOW);
  for (const quest of after.daily) {
    if (quest.code !== 'share_moment') assert.deepEqual([quest.status, quest.progress], ['completed', quest.target], quest.code);
  }
  assert.deepEqual(after.weekly.find(quest => quest.code === 'week_steps')!.progress, 20_000);
  assert.equal(player.me(7, NOW).unread.questsClaimable, after.daily.filter(quest => quest.status === 'completed').length);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 100 }] }, NOW);
  assert.deepEqual((await quests.quests(7, NOW)).daily.map(quest => quest.status), after.daily.map(quest => quest.status), 'completion sticks');

  // Self-report + claim.
  const stepQuest = after.daily.find(quest => quest.kind === 'steps')!;
  const fit = after.fitness.quests[0];
  assert.equal(status(() => quests.complete(7, stepQuest.id, {}, NOW)), '400:not_self_report');
  assert.equal(status(() => quests.complete(8, fit.id, {}, NOW)), '404:not_found', 'someone else\'s quest');
  assert.equal(status(() => quests.claim(7, fit.id, NOW)), '409:quest_not_completed');
  assert.equal(status(() => quests.complete(7, fit.id, { amount: -3 }, NOW)), '400:invalid_amount');
  const partial = quests.complete(7, fit.id, { amount: 1 }, NOW);
  assert.deepEqual([partial.status, partial.progress], ['active', 1]);
  assert.equal(quests.complete(7, fit.id, {}, NOW).status, 'completed');
  assert.equal(quests.complete(7, fit.id, {}, NOW).status, 'completed', 'repeating is harmless');
  sqlite.prepare("DELETE FROM step_events WHERE user_id=7").run();
  sqlite.prepare("DELETE FROM step_achievements WHERE user_id=7").run();
  seed(7, 199 - 1, 0);
  sqlite.prepare("DELETE FROM step_chat WHERE kind='system'").run();
  sqlite.prepare('UPDATE step_profiles SET announced_level=1 WHERE user_id=7').run();
  const before = store.balance(7);
  const claimed = quests.claim(7, fit.id, NOW);
  assert.deepEqual([claimed.quest.status, claimed.reward], ['claimed', { xp: fit.xp, coins: fit.coins }]);
  assert.equal(claimed.levelUp?.from, 1);
  assert.ok(claimed.levelUp!.to >= 2 && typeof claimed.levelUp!.title === 'string');
  assert.ok(store.balance(7).xp >= before.xp + fit.xp && store.balance(7).coins >= before.coins + fit.coins);
  assert.equal(status(() => quests.claim(7, fit.id, NOW)), '409:already_claimed');
  assert.equal(count("SELECT COUNT(*) AS n FROM step_events WHERE kind='quest' AND ref=?", fit.id), 1);
  assert.equal(count("SELECT COUNT(*) AS n FROM step_chat WHERE kind='system' AND dedup_key LIKE 'levelup:7:%'"), 1, 'one level-up line');
  assert.equal(status(() => quests.claim(7, stepQuest.id, new Date(NOW.getTime() + 24 * 3600_000))), '409:quest_expired');

  // At most 6 self-reported completions per day.
  sqlite.prepare("UPDATE step_quests SET self_report=1, completed_at=? WHERE user_id=7 AND period='day' AND id<>?").run(NOW.toISOString(), after.fitness.quests[1].id);
  sqlite.prepare("UPDATE step_quests SET self_report=1, completed_at=? WHERE user_id=7 AND period='week' AND slot<2").run(NOW.toISOString());
  assert.equal(count('SELECT COUNT(*) AS n FROM step_quests WHERE user_id=7 AND self_report=1 AND completed_at IS NOT NULL'), 6);
  assert.equal(status(() => quests.complete(7, after.fitness.quests[1].id, {}, NOW)), '429:self_report_limit');
});

test('chest: locked until today\'s goal, once per day, item never a duplicate', () => {
  wipe();
  assert.equal(status(() => rewards.openChest(7, NOW)), '409:chest_locked');
  player.uploadDays(7, { days: [{ day: TODAY, steps: 10_000 }] }, NOW);
  assert.deepEqual(player.me(7, NOW).chest, { available: true, openedToday: false });
  for (const item of ['frame_bronze', 'frame_silver']) store.addItem(7, item, 'test', NOW.toISOString());
  const sequence = [0.5, 0.5, 0.01, 0]; let index = 0;
  const before = store.balance(7);
  const reward = rewards.openChest(7, NOW, () => sequence[index++]);
  assert.deepEqual([reward.coins, reward.xp], [30, 25]);
  assert.ok(reward.item && !['frame_bronze', 'frame_silver', 'theme_night'].includes(reward.item.code) && reward.item.owned === true);
  assert.deepEqual([store.balance(7).xp - before.xp >= 25, store.balance(7).coins - before.coins >= 30], [true, true]);
  assert.deepEqual(player.me(7, NOW).chest, { available: false, openedToday: true });
  assert.equal(status(() => rewards.openChest(7, NOW)), '409:chest_locked');
  assert.equal(count("SELECT COUNT(*) AS n FROM step_events WHERE user_id=7 AND kind='chest'"), 1);
});

test('shop: buy/equip errors, coins can never go negative', () => {
  wipe();
  const listed = rewards.shop(7);
  assert.equal(listed.length, 26);
  assert.deepEqual(Object.keys(listed[0]).sort(), ['code', 'description', 'equipped', 'levelRequired', 'name', 'owned', 'price', 'rarity', 'slot']);
  assert.deepEqual(listed.filter(item => item.owned).map(item => [item.code, item.equipped]), [['theme_night', true]], 'the free default theme');
  assert.equal(status(() => rewards.buy(7, 'frame_bronze', NOW)), '402:not_enough_coins');
  assert.equal(status(() => rewards.buy(7, 'frame_diamond', NOW)), '404:not_found');
  seed(7, 0, 150);
  assert.equal(status(() => rewards.buy(7, 'frame_neon', NOW)), '403:level_required');
  const bought = rewards.buy(7, 'frame_bronze', NOW);
  assert.deepEqual([bought.owned, bought.equipped, store.balance(7).coins], [true, false, 50]);
  assert.equal(status(() => rewards.buy(7, 'frame_bronze', NOW)), '409:already_owned');
  assert.equal(status(() => rewards.buy(7, 'emote_wave', NOW)), '402:not_enough_coins');
  assert.equal(store.balance(7).coins, 50);
  assert.equal(status(() => rewards.equip(7, { slot: 'frame', code: 'frame_gold' }, NOW)), '403:not_owned');
  assert.equal(status(() => rewards.equip(7, { slot: 'trail', code: 'frame_bronze' }, NOW)), '400:invalid_slot');
  assert.equal(status(() => rewards.equip(7, { slot: 'hat', code: null }, NOW)), '400:invalid_slot');
  assert.equal(status(() => rewards.equip(7, { slot: 'frame', code: 'nope' }, NOW)), '404:not_found');
  rewards.equip(7, { slot: 'frame', code: 'frame_bronze' }, NOW);
  assert.equal(player.me(7, NOW).equipped.frame, 'frame_bronze');
  assert.equal(rewards.shop(7).find(item => item.code === 'frame_bronze')!.equipped, true);
  rewards.equip(7, { slot: 'frame', code: null }, NOW);
  rewards.equip(7, { slot: 'theme', code: 'theme_night' }, NOW);
  assert.deepEqual(player.me(7, NOW).equipped, { frame: null, trail: null, emote: null, theme: null });
});

test('gifts: coins leave the sender at once and reach the receiver on open; receiver-only; items; cheers capped', () => {
  wipe();
  seed(7, 0, 300);
  for (const bad of [{ toUserId: 7, kind: 'cheer' }, { toUserId: 10, kind: 'cheer' }, { toUserId: 999, kind: 'cheer' }, { toUserId: '8', kind: 'cheer' }]) {
    assert.equal(status(() => rewards.sendGift(7, bad, NOW)), '400:invalid_recipient', JSON.stringify(bad));
  }
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'gold' }, NOW)), '400:invalid_gift');
  for (const amount of [0, 501, 1.5, '5', undefined]) assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'coins', amount }, NOW)), '400:invalid_amount');
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'coins', amount: 5, message: 'x'.repeat(141) }, NOW)), '400:invalid_message');
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'coins', amount: 301 }, NOW)), '402:not_enough_coins');
  const gift = rewards.sendGift(7, { toUserId: 8, kind: 'coins', amount: 100, message: '  well walked!  ' }, NOW);
  assert.deepEqual(Object.keys(gift).sort(), ['amount', 'createdAt', 'from', 'id', 'item', 'kind', 'message', 'openedAt', 'to']);
  assert.deepEqual([gift.from!.id, gift.to!.displayName, gift.kind, gift.amount, gift.item, gift.message, gift.openedAt], [7, 'Bob', 'coins', 100, null, 'well walked!', null]);
  const bronze = store.balance(7).coins; // 200 + the first_gift achievement reward
  assert.equal(bronze, 200 + 25);
  assert.equal(store.balance(8).coins, 0, 'not credited until opened');
  assert.equal(player.me(8, NOW).unread.gifts, 1);
  assert.equal(status(() => rewards.openGift(9, gift.id, NOW)), '403:forbidden');
  assert.equal(status(() => rewards.openGift(7, gift.id, NOW)), '403:forbidden', 'not even the sender');
  assert.equal(status(() => rewards.openGift(8, 'gift_nope', NOW)), '404:not_found');
  assert.ok(rewards.openGift(8, gift.id, NOW).openedAt);
  assert.equal(store.balance(8).coins, 100);
  assert.equal(status(() => rewards.openGift(8, gift.id, NOW)), '409:already_opened');
  assert.equal(store.balance(8).coins, 100);

  // Item: the SENDER pays the price; the receiver owns it after opening.
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'item', itemCode: 'theme_night' }, NOW)), '400:invalid_item');
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'item', itemCode: 'frame_rainbow' }, NOW)), '402:not_enough_coins');
  const present = rewards.sendGift(7, { toUserId: 8, kind: 'item', itemCode: 'emote_wave' }, NOW);
  assert.deepEqual([present.item!.code, store.balance(7).coins], ['emote_wave', bronze - 80]);
  assert.equal(status(() => rewards.sendGift(9, { toUserId: 8, kind: 'item', itemCode: 'emote_wave' }, NOW)), '409:already_owned', 'already wrapped for them');
  assert.equal(store.ownedCodes(8).has('emote_wave'), false);
  assert.equal(rewards.openGift(8, present.id, NOW).item!.owned, true);
  assert.equal(store.ownedCodes(8).has('emote_wave'), true);
  assert.equal(status(() => rewards.sendGift(7, { toUserId: 8, kind: 'item', itemCode: 'emote_wave' }, NOW)), '409:already_owned');

  const box = rewards.gifts(8);
  assert.deepEqual([box.inbox.length, box.sent.length, rewards.gifts(7).sent.length], [2, 0, 2]);
  assert.equal(count("SELECT COUNT(*) AS n FROM step_chat WHERE kind='system' AND dedup_key='gift:7:8:2026-09-21'"), 1, 'one line per pair per day');
  assert.match((sqlite.prepare("SELECT text FROM step_chat WHERE dedup_key='gift:7:8:2026-09-21'").get() as any).text, /^Ann sent Bob a gift 🎁$/);
  assert.ok(rewards.achievements(7, NOW).find(item => item.code === 'first_gift')!.unlockedAt);

  const coins = store.balance(9).coins;
  for (let round = 0; round < 20; round += 1) rewards.sendGift(9, { toUserId: 7, kind: 'cheer' }, NOW);
  assert.equal(status(() => rewards.sendGift(9, { toUserId: 7, kind: 'cheer' }, NOW)), '429:cheer_limit');
  assert.equal(store.balance(9).coins, coins + 25, 'cheers are free (the +25 is the first-gift medal)');
});

test('achievements: shape, automatic rewards granted once, big ones announced in the chat', () => {
  wipe();
  const list = rewards.achievements(7, NOW);
  assert.deepEqual(Object.keys(list[0]).sort(), ['code', 'coins', 'description', 'icon', 'progress', 'target', 'tier', 'title', 'unlockedAt', 'xp']);
  assert.ok(list.every(item => item.unlockedAt === null && item.progress === (item.code.startsWith('level_') ? 1 : 0)));
  const hours = Array.from({ length: 24 }, (_, hour) => (hour === 5 ? 1500 : hour === 23 ? 1200 : 0));
  player.uploadDays(7, { days: [{ day: TODAY, steps: 21_000, hours }] }, NOW);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 21_000, hours }] }, NOW);
  const unlocked = rewards.achievements(7, NOW).filter(item => item.unlockedAt).map(item => item.code).sort();
  assert.deepEqual(unlocked, ['early_bird', 'first_10k', 'first_20k', 'night_owl']);
  assert.equal(count("SELECT COUNT(*) AS n FROM step_events WHERE user_id=7 AND kind='achievement'"), 4, 'granted once despite the re-upload');
  assert.equal(store.balance(7).coins, 25 * 3 + 75);
  assert.deepEqual((sqlite.prepare("SELECT text FROM step_chat WHERE dedup_key LIKE 'achievement:%'").all() as any[]).map(row => row.text), ['Ann unlocked Twenty thousand 🥾'], 'bronze medals stay quiet');
  assert.equal(rewards.achievements(7, NOW).find(item => item.code === 'steps_100k')!.progress, 21_000);
  // Last month's race is over: Ann won it, Bob was on the podium.
  sqlite.prepare("INSERT INTO step_days (user_id,day,steps,updated_at) VALUES (7,'2026-08-10',9000,'x'),(8,'2026-08-10',8000,'x')").run();
  rewards.sync(7, NOW); rewards.sync(8, NOW);
  assert.ok(rewards.achievements(7, NOW).find(item => item.code === 'race_win')!.unlockedAt);
  assert.deepEqual(rewards.achievements(8, NOW).filter(item => item.unlockedAt).map(item => item.code), ['race_podium']);
});

test('system chat lines: goal reached once per day, a CHANGE of race leader, deduplicated', () => {
  wipe();
  const lines = () => (sqlite.prepare("SELECT text, meta FROM step_chat WHERE kind='system' AND dedup_key NOT LIKE 'achievement:%' AND dedup_key NOT LIKE 'levelup:%' ORDER BY id").all() as any[]).map(row => row.text);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 9000 }] }, NOW);
  assert.deepEqual(lines(), [], 'the first uploader leads silently');
  player.uploadDays(8, { days: [{ day: TODAY, steps: 10_500 }] }, NOW);
  player.uploadDays(8, { days: [{ day: TODAY, steps: 10_600 }] }, NOW);
  assert.deepEqual(lines(), ['Bob reached the daily goal 🎯', 'Bob takes the lead in the September race 🏁']);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 12_000 }] }, NOW);
  player.uploadDays(8, { days: [{ day: TODAY, steps: 13_000 }] }, NOW);
  assert.deepEqual(lines().slice(2), ['Ann reached the daily goal 🎯', 'Ann takes the lead in the September race 🏁'], 'Bob retaking the lead the same day is not repeated');
  const meta = JSON.parse((sqlite.prepare("SELECT meta FROM step_chat WHERE dedup_key='goal:8:2026-09-21'").get() as any).meta);
  assert.deepEqual(meta, { event: 'goal', userId: 8, steps: 10_500, goal: 10_000, day: TODAY });
  assert.equal(chat.unread(8).count, 3, 'Ann\'s goal, lead and level-2 lines; the lines about Bob himself are not news to him');
});

const picture = (width = 2400, height = 1200) => sharp({ create: { width, height, channels: 3, background: { r: 200, g: 80, b: 40 } } })
  .withExif({ IFD0: { Copyright: 'secret-owner', ImageDescription: 'home address' } }).jpeg().toBuffer();
async function form(fields: Record<string, string>, image?: Buffer, type = 'image/jpeg', name = 'wandeling-ë.jpg') {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  if (image) data.set('image', new Blob([new Uint8Array(image)], { type }), name);
  return data;
}

test('moments over HTTP: re-encoded ≤1600 px without metadata, stickers, grouping, views, reactions, own delete, 24 h expiry + purge', async () => {
  wipe();
  const today = store.clock().today;
  await api('PUT', '/api/steps/days', { auth: ann, body: { days: [{ day: today, steps: 4321 }] } });
  const source = await picture();
  assert.ok((await sharp(source).metadata()).exif, 'the upload really carries EXIF');
  const posted = await api('POST', '/api/steps/moments', { auth: ann, form: await form({ caption: '  Ochtendwandeling ë ☀️ ', sticker: 'steps' }, source) });
  assert.equal(posted.status, 200, JSON.stringify(posted.body));
  const moment = posted.body;
  assert.deepEqual(Object.keys(moment).sort(), ['caption', 'createdAt', 'expiresAt', 'id', 'imageUrl', 'mine', 'reactions', 'seen', 'sticker', 'userId', 'viewers', 'views']);
  assert.deepEqual([moment.userId, moment.caption, moment.sticker, moment.mine, moment.seen, moment.views, moment.imageUrl],
    [7, 'Ochtendwandeling ë ☀️', { kind: 'steps', value: 4321 }, true, true, 0, `/api/steps/moments/${moment.id}/image`]);
  assert.equal(new Date(moment.expiresAt).getTime() - new Date(moment.createdAt).getTime(), 24 * 3600_000);
  const stored = await sharp(imageFile('moments', moment.id)).metadata();
  assert.deepEqual([stored.format, stored.width, stored.height, stored.exif, stored.xmp, stored.iptc], ['webp', 1600, 800, undefined, undefined, undefined]);
  assert.equal(fs.readFileSync(imageFile('moments', moment.id)).includes('secret-owner'), false);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'tmp')), [], 'the raw upload is gone');

  const image = await api('GET', moment.imageUrl, { auth: bob });
  assert.deepEqual([image.status, image.headers.get('content-type'), image.headers.get('x-content-type-options')], [200, 'image/webp', 'nosniff']);
  assert.match(image.headers.get('cache-control')!, /^private/);
  assert.equal((await api('GET', moment.imageUrl)).status, 401);

  for (const [fields, file, type, expected] of [
    [{ caption: 'x'.repeat(201) }, source, 'image/jpeg', 'invalid_caption'], [{ sticker: 'gps' }, source, 'image/jpeg', 'invalid_sticker'],
    [{}, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml', 'invalid_image'], [{}, Buffer.from('GIF89a not really'), 'image/jpeg', 'invalid_image'],
    [{ caption: 'no file' }, undefined, '', 'no_file'],
  ] as [Record<string, string>, Buffer | undefined, string, string][]) {
    const bad = await api('POST', '/api/steps/moments', { auth: ann, form: await form(fields, file, type) });
    assert.deepEqual([bad.status, bad.body.error], [400, expected]);
  }
  assert.equal(count('SELECT COUNT(*) AS n FROM step_moments'), 1);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'steprace', 'moments')), [`${moment.id}.webp`], 'rejected uploads leave nothing behind');

  await api('POST', '/api/steps/moments', { auth: bob, form: await form({ sticker: 'level' }, await picture(300, 200)) });
  await api('POST', '/api/steps/moments', { auth: ann, form: await form({ sticker: 'none' }, await picture(300, 200)) });
  const bobView = (await api('GET', '/api/steps/moments', { auth: bob })).body;
  assert.deepEqual(bobView.users.map((entry: any) => [entry.user.id, entry.moments.length, entry.allSeen]), [[8, 1, true], [7, 2, false]], 'mine first');
  assert.deepEqual(Object.keys(bobView.users[1].user).sort(), ['avatarColor', 'avatarUrl', 'displayName', 'id']);
  assert.deepEqual([bobView.users[1].moments[0].views, bobView.users[1].moments[0].viewers, bobView.users[1].moments[0].seen], [0, [], false], 'viewers are the author\'s business');
  assert.deepEqual(bobView.users[0].moments[0].sticker, { kind: 'level', value: 1 });
  assert.equal(bobView.users[1].moments[1].sticker, null);

  assert.deepEqual((await api('POST', `/api/steps/moments/${moment.id}/view`, { auth: bob })).body, { ok: true });
  await api('POST', `/api/steps/moments/${moment.id}/view`, { auth: bob });
  await api('POST', `/api/steps/moments/${moment.id}/view`, { auth: ann });
  assert.equal((await api('POST', `/api/steps/moments/${moment.id}/react`, { auth: bob, body: { emoji: '👍' } })).body.error, 'invalid_emoji');
  assert.deepEqual((await api('POST', `/api/steps/moments/${moment.id}/react`, { auth: bob, body: { emoji: '🔥' } })).body.reactions, [{ emoji: '🔥', count: 1, mine: true }]);
  await api('POST', `/api/steps/moments/${moment.id}/react`, { auth: ann, body: { emoji: '🔥' } });
  await api('POST', `/api/steps/moments/${moment.id}/react`, { auth: bob, body: { emoji: '❤' } });
  const mine = (await api('GET', '/api/steps/moments', { auth: ann })).body.users[0].moments[0];
  assert.deepEqual([mine.views, mine.viewers, mine.reactions], [1, [{ id: 8, displayName: 'Bob' }], [{ emoji: '🔥', count: 2, mine: true }, { emoji: '❤️', count: 1, mine: false }]]);
  assert.deepEqual((await api('POST', `/api/steps/moments/${moment.id}/react`, { auth: bob, body: { emoji: '🔥' } })).body.reactions.map((item: any) => [item.emoji, item.count]), [['🔥', 1], ['❤️', 1]], 'toggle');

  assert.equal(count("SELECT COUNT(*) AS n FROM step_chat WHERE kind='system' AND dedup_key LIKE 'moment:7:%'"), 1, 'only the first Moment of the day is announced');
  assert.ok((await api('GET', '/api/steps/achievements', { auth: ann })).body.find((item: any) => item.code === 'first_moment').unlockedAt);
  assert.equal((await api('GET', '/api/steps/quests', { auth: ann })).status, 200);

  assert.equal((await api('DELETE', `/api/steps/moments/${moment.id}`, { auth: bob })).status, 403);
  assert.deepEqual((await api('DELETE', `/api/steps/moments/${moment.id}`, { auth: ann })).body, { ok: true });
  assert.equal((await api('GET', moment.imageUrl, { auth: ann })).status, 404);

  // Expiry: the image 404s at once; the next list (or the scheduler task) removes row + file.
  const other = bobView.users[0].moments[0];
  sqlite.prepare('UPDATE step_moments SET expires_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), other.id);
  assert.equal((await api('GET', other.imageUrl, { auth: bob })).status, 404);
  assert.equal((await api('POST', `/api/steps/moments/${other.id}/react`, { auth: ann, body: { emoji: '🔥' } })).status, 404);
  assert.ok(fs.existsSync(imageFile('moments', other.id)));
  assert.deepEqual((await api('GET', '/api/steps/moments', { auth: bob })).body.users.map((entry: any) => entry.user.id), [7]);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(imageFile('moments', other.id)), false);
  fs.writeFileSync(imageFile('moments', 'mo_orphan'), 'x');
  fs.utimesSync(imageFile('moments', 'mo_orphan'), new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
  assert.deepEqual(await moments.purgeTask(), { expired: 0, orphans: 1 });

  // 20 per user per day, counted in the ledger so deleting does not reset it.
  for (let round = 0; round < 18; round += 1) store.grant(7, 'moment', `fake${round}`, 0, 0, new Date().toISOString());
  const capped = await api('POST', '/api/steps/moments', { auth: ann, form: await form({}, await picture(50, 50)) });
  assert.deepEqual([capped.status, capped.body.error], [429, 'moment_limit']);
});

test('chat: text + photos, pagination, reactions, read marker, own/admin delete, 60 per hour', async () => {
  wipe();
  for (const text of [undefined, '', '   ', 'x'.repeat(1001), 5]) assert.equal((await api('POST', '/api/steps/chat', { auth: ann, body: { text } })).body.error, 'invalid_text');
  const first = (await api('POST', '/api/steps/chat', { auth: ann, body: { text: '  Wie gaat er mee wandelen? 🥾\nNu!  ' } })).body;
  assert.deepEqual(Object.keys(first).sort(), ['createdAt', 'id', 'imageUrl', 'kind', 'meta', 'mine', 'reactions', 'text', 'user']);
  assert.deepEqual([first.kind, first.text, first.imageUrl, first.meta, first.mine, first.reactions], ['text', 'Wie gaat er mee wandelen? 🥾\nNu!', null, null, true, []]);
  assert.deepEqual(first.user, { id: 7, displayName: 'Ann', avatarUrl: '/api/steps/avatar/7?v=3', avatarColor: '#6366f1', level: 1 });
  const photo = (await api('POST', '/api/steps/chat', { auth: bob, form: await form({ text: 'kijk ë' }, await picture()) })).body;
  assert.deepEqual([photo.kind, photo.text, photo.imageUrl], ['image', 'kijk ë', `/api/steps/chat/${photo.id}/image`]);
  const served = await api('GET', photo.imageUrl, { auth: ann });
  assert.deepEqual([served.status, served.headers.get('content-type'), served.headers.get('x-content-type-options')], [200, 'image/webp', 'nosniff']);
  assert.match(served.headers.get('cache-control')!, /^private/);
  const meta = await sharp(served.body).metadata();
  assert.deepEqual([meta.width, meta.exif], [1600, undefined]);
  assert.equal((await api('GET', `/api/steps/chat/${first.id}/image`, { auth: ann })).status, 404, 'a text message has no image');
  assert.equal((await api('POST', '/api/steps/chat', { auth: bob, form: await form({}, Buffer.from('nope')) })).body.error, 'invalid_image');
  assert.equal(count('SELECT COUNT(*) AS n FROM step_chat'), 2, 'a rejected photo leaves no message');
  chat.postSystemLine('goal', 9, 'Cy reached the daily goal 🎯', { steps: 1 }, 'goal:9:x', new Date().toISOString());

  // Read marker + unread.
  assert.deepEqual([(await api('GET', '/api/steps/me', { auth: ann })).body.unread.chat, (await api('GET', '/api/steps/me', { auth: bob })).body.unread.chat], [2, 1]);
  assert.equal((await api('POST', '/api/steps/chat/read', { auth: ann, body: { lastReadId: 'x' } })).status, 400);
  assert.deepEqual((await api('POST', '/api/steps/chat/read', { auth: ann, body: { lastReadId: 999_999 } })).body, { ok: true, lastReadId: first.id + 2 });
  assert.equal((await api('POST', '/api/steps/chat/read', { auth: ann, body: { lastReadId: 1 } })).body.lastReadId, first.id + 2, 'never moves backwards');
  assert.equal((await api('GET', '/api/steps/me', { auth: ann })).body.unread.chat, 0);

  // Pagination (ascending pages; hasMore points in the paging direction).
  for (let round = 0; round < 7; round += 1) await chat.post(9, { text: `m${round}` }, undefined);
  const latest = (await api('GET', '/api/steps/chat?limit=4', { auth: ann })).body;
  assert.deepEqual([latest.messages.map((item: any) => item.text), latest.hasMore, latest.lastReadId], [['m3', 'm4', 'm5', 'm6'], true, first.id + 2]);
  const older = (await api('GET', `/api/steps/chat?before=${latest.messages[0].id}&limit=100`, { auth: ann })).body;
  assert.deepEqual([older.messages.length, older.hasMore, older.messages[0].id, older.messages[2].kind, older.messages[2].user, older.messages[2].meta.event], [6, false, first.id, 'system', null, 'goal']);
  const newer = (await api('GET', `/api/steps/chat?after=${first.id}&limit=3`, { auth: ann })).body;
  assert.deepEqual([newer.messages.map((item: any) => item.id), newer.hasMore], [[first.id + 1, first.id + 2, first.id + 3], true]);
  assert.deepEqual((await api('GET', `/api/steps/chat?after=${latest.messages[3].id}`, { auth: ann })).body.messages, []);
  assert.equal((await api('GET', '/api/steps/chat?limit=5000', { auth: ann })).body.messages.length, 10, 'limit is capped, not rejected');
  for (const query of ['after=x', 'before=-1', 'limit=0', 'after=1&before=5']) assert.equal((await api('GET', `/api/steps/chat?${query}`, { auth: ann })).status, 400, query);

  // Reactions.
  assert.equal((await api('POST', `/api/steps/chat/${first.id}/react`, { auth: bob, body: { emoji: '<b>' } })).body.error, 'invalid_emoji');
  assert.deepEqual((await api('POST', `/api/steps/chat/${first.id}/react`, { auth: bob, body: { emoji: '👏' } })).body.reactions, [{ emoji: '👏', count: 1, mine: true }]);
  assert.deepEqual((await api('GET', `/api/steps/chat?before=${first.id + 1}`, { auth: ann })).body.messages[0].reactions, [{ emoji: '👏', count: 1, mine: false }]);
  assert.deepEqual((await api('POST', `/api/steps/chat/${first.id}/react`, { auth: bob, body: { emoji: '👏' } })).body.reactions, []);
  assert.equal((await api('POST', '/api/steps/chat/424242/react', { auth: bob, body: { emoji: '👏' } })).status, 404);

  // Delete: own or admin.
  assert.equal((await api('DELETE', `/api/steps/chat/${first.id}`, { auth: bob })).status, 403);
  assert.deepEqual((await api('DELETE', `/api/steps/chat/${first.id}`, { auth: ann })).body, { ok: true });
  assert.deepEqual((await api('DELETE', `/api/steps/chat/${photo.id}`, { auth: root })).body, { ok: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(imageFile('chat', photo.id)), false, 'the photo goes with its message');
  assert.equal((await api('GET', photo.imageUrl, { auth: ann })).status, 404);

  // 60 messages per hour per user.
  const stamp = new Date().toISOString();
  for (let round = 0; round < 60; round += 1) sqlite.prepare("INSERT INTO step_chat (kind,user_id,text,created_at) VALUES ('text',8,'spam',?)").run(stamp);
  const limited = await api('POST', '/api/steps/chat', { auth: bob, body: { text: 'one more' } });
  assert.deepEqual([limited.status, limited.body.error], [429, 'chat_rate_limited']);
  assert.equal((await api('POST', '/api/steps/chat', { auth: ann, body: { text: 'still fine' } })).status, 200, 'the cap is per user');
});

test('notify: payload shape, unread preview, at most two server-decided nudges per day, each delivered once per cursor', async () => {
  wipe();
  const evening = new Date('2026-09-21T19:30:00Z'); // 21:30 in Amsterdam
  player.uploadDays(7, { days: [{ day: '2026-09-19', steps: 10_000 }, { day: '2026-09-20', steps: 10_000 }, { day: TODAY, steps: 7900 }] }, NOW);
  await chat.post(8, { text: 'Kom je nog?' }, undefined, NOW);
  const noon = notify(7, undefined, NOW);
  assert.deepEqual(Object.keys(noon).sort(), ['chat', 'chestAvailable', 'gifts', 'goal', 'now', 'nudges', 'questsClaimable']);
  assert.deepEqual(noon, { now: NOW.getTime(), chat: { unread: 1, last: { from: 'Bob', text: 'Kom je nog?' } }, gifts: 0, questsClaimable: 0, chestAvailable: false, goal: { steps: 7900, goal: 10_000, met: false }, nudges: [] });
  const late = notify(7, String(NOW.getTime()), evening);
  assert.deepEqual(late.nudges.map(item => item.id), ['2026-09-21:streak']);
  assert.match(late.nudges[0].body, /2,100 steps keep your 2-day streak alive/);
  assert.deepEqual(notify(7, String(late.now), new Date(evening.getTime() + 60_000)).nudges, [], 'already delivered to this cursor');
  assert.equal(notify(7, undefined, new Date(evening.getTime() + 60_000)).nudges.length, 1, 'a fresh device still gets it');
  // Two more reasons appear, but only ONE more nudge fits in the day.
  await quests.quests(7, evening);
  sqlite.prepare("UPDATE step_quests SET completed_at=? WHERE user_id=7 AND grp='fitness'").run(evening.toISOString());
  sqlite.prepare("INSERT INTO step_nudges VALUES (7,'2026-09-21','2026-09-21:other',1)").run();
  const full = notify(7, String(late.now), new Date(evening.getTime() + 120_000));
  assert.equal(full.questsClaimable, count("SELECT COUNT(*) AS n FROM step_quests WHERE user_id=7 AND completed_at IS NOT NULL AND claimed_at IS NULL"));
  assert.ok(full.questsClaimable >= 2);
  assert.deepEqual(full.nudges, [], 'the day\'s two nudges are used up');
  assert.equal(count('SELECT COUNT(*) AS n FROM step_nudges WHERE user_id=7'), 2);
  player.uploadDays(7, { days: [{ day: TODAY, steps: 10_000 }] }, evening);
  const done = notify(7, undefined, new Date(evening.getTime() + 180_000));
  assert.deepEqual([done.goal, done.chestAvailable, done.nudges.map(item => item.id)], [{ steps: 10_000, goal: 10_000, met: true }, true, []]);
  assert.deepEqual(notify(8, undefined, NOW).chat, { unread: 1, last: { from: 'StepRace', text: 'Ann reached the daily goal 🎯' } });
});


test('only the member’s own state contains protection, using the configured timezone', () => {
  wipe();
  const now = new Date('2026-12-26T23:30:00Z'); // already 27 Dec in Amsterdam
  sqlite.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run('steps_streak_pauses', JSON.stringify([
    { userId: 7, from: '2026-12-27', to: '2026-12-29' },
    { userId: 7, from: '2026-12-30', to: '2026-12-31' },
  ]));
  try {
    assert.equal(player.me(7, now).streak.protectedUntil, '2026-12-31');
    assert.equal(player.me(8, now).streak.protectedUntil, null);
    assert.equal(player.me(7, new Date('2026-12-31T23:30:00Z')).streak.protectedUntil, null);
    for (const payload of [player.summary(8, now), player.race(8, '2026-12', now), player.history(8, { userId: 7 }, now)]) {
      assert.equal(JSON.stringify(payload).includes('protectedUntil'), false);
      assert.equal(JSON.stringify(payload).includes('steps_streak_pauses'), false);
    }
  } finally { sqlite.prepare('DELETE FROM settings WHERE key=?').run('steps_streak_pauses'); }
});

test('a second phone of the same person never lowers a day; the same phone may correct it', () => {
  wipe();
  const later = new Date(NOW.getTime() + 60_000);
  const stored = () => ({ ...(sqlite.prepare('SELECT steps,device,updated_at AS at FROM step_days WHERE user_id=7 AND day=?').get(TODAY) as any) });
  player.uploadDays(7, { device: 'Pixel', days: [{ day: TODAY, steps: 12_000 }] }, NOW);
  player.uploadDays(7, { device: 'Old phone', days: [{ day: TODAY, steps: 0 }] }, later);
  assert.deepEqual(stored(), { steps: 12_000, device: 'Pixel', at: later.toISOString() }, 'kept, and still counted as a sync');
  assert.equal(count("SELECT xp AS n FROM step_events WHERE user_id=7 AND kind='day' AND ref=?", TODAY), 180);
  player.uploadDays(7, { device: 'Pixel', days: [{ day: TODAY, steps: 7000 }] }, NOW);
  assert.equal(stored().steps, 7000, 'a correction by the same phone counts');
  player.uploadDays(7, { device: 'Old phone', days: [{ day: TODAY, steps: 8000 }] }, NOW);
  assert.deepEqual([stored().steps, stored().device], [8000, 'Old phone'], 'the highest single phone, never the sum');
});

test('"Beat yesterday" follows steps of yesterday that arrive after the quest was made', async () => {
  wipe();
  const yesterday = '2026-09-20';
  let user = 0;
  for (const id of [7, 8, 9, 11]) {
    player.uploadDays(id, { days: [{ day: yesterday, steps: 500 }] }, NOW);
    if ((await quests.quests(id, NOW)).daily.some(quest => quest.code === 'beat_yesterday')) { user = id; break; }
  }
  assert.ok(user, 'one of the members has the quest today');
  const beat = async () => (await quests.quests(user, NOW)).daily.find(quest => quest.code === 'beat_yesterday')!;
  assert.equal((await beat()).target, 501);
  player.uploadDays(user, { days: [{ day: yesterday, steps: 9000 }, { day: TODAY, steps: 700 }] }, NOW);
  const open = await beat();
  assert.deepEqual([open.target, open.progress, open.status], [9001, 700, 'active']);
  assert.match(open.description, /at least 9,001 steps/);
  player.uploadDays(user, { days: [{ day: TODAY, steps: 9001 }] }, NOW);
  assert.equal((await beat()).status, 'completed');
  player.uploadDays(user, { days: [{ day: yesterday, steps: 9900 }] }, NOW);
  assert.deepEqual([(await beat()).status, (await beat()).target], ['completed', 9001], 'finished stays finished');
});

test('the month race is only won once every walker has sent the last evening', () => {
  wipe();
  const won = (id: number, now: Date) => { rewards.sync(id, now); return !!rewards.achievements(id, now).find(item => item.code === 'race_win')!.unlockedAt; };
  // 31 August 22:30 and 1 September 00:30 in Amsterdam (22:30 UTC is already September there).
  const evening = new Date('2026-08-31T20:30:00Z'), night = new Date('2026-08-31T22:30:00Z');
  player.uploadDays(7, { days: [{ day: '2026-08-31', steps: 10_000 }] }, evening);
  player.uploadDays(8, { days: [{ day: '2026-08-31', steps: 9000 }] }, evening);
  player.uploadDays(7, { days: [{ day: '2026-08-31', steps: 10_000 }, { day: '2026-09-01', steps: 10 }] }, night);
  assert.equal(won(7, night), false, 'Bob can still send more August steps');
  player.uploadDays(8, { days: [{ day: '2026-08-31', steps: 11_000 }, { day: '2026-09-01', steps: 0 }] }, new Date('2026-09-01T06:00:00Z'));
  const morning = new Date('2026-09-01T07:00:00Z');
  assert.deepEqual([won(7, morning), won(8, morning)], [false, true], 'one winner');

  wipe();
  player.uploadDays(8, { days: [{ day: '2026-08-31', steps: 9000 }] }, evening);
  player.uploadDays(7, { days: [{ day: '2026-08-31', steps: 10_000 }, { day: '2026-09-01', steps: 10 }] }, night);
  assert.equal(won(7, new Date('2026-09-03T10:00:00Z')), false);
  assert.equal(won(7, new Date('2026-09-04T10:00:00Z')), true, 'a phone that stays silent holds it up for three days at most');
});

test('the family list reads only the current run and still shows the same streaks', () => {
  const settings = sqlite.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('steps_streak_pauses',?)");
  let seedValue = 7;
  const random = () => { seedValue = (seedValue * 48_271) % 2_147_483_647; return seedValue / 2_147_483_647; };
  try {
    for (let round = 0; round < 150; round += 1) {
      wipe();
      settings.run(JSON.stringify([{ userId: 7, from: store.addDays(TODAY, -Math.floor(random() * 12)), to: store.addDays(TODAY, Math.floor(random() * 8) - 5) }]));
      for (let back = -1; back < 20; back += 1) {
        const roll = random();
        if (roll < 0.08) continue;
        sqlite.prepare('INSERT INTO step_days (user_id,day,steps,goal,updated_at) VALUES (7,?,?,?,?)')
          .run(store.addDays(TODAY, -back), roll < 0.25 ? 3000 : 10_000, random() < 0.3 ? null : 8000, NOW.toISOString());
      }
      assert.equal(player.summary(7, NOW).users.find(user => user.id === 7)!.streak, store.streakOf(7, TODAY).current, `round ${round}`);
    }
  } finally { sqlite.prepare("DELETE FROM settings WHERE key='steps_streak_pauses'").run(); wipe(); }
});
