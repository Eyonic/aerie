import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import cookieParser from 'cookie-parser';
import jwt from 'jsonwebtoken';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

// Real migration + real SQLite + the REAL auth middleware, wired the way
// src/index.ts wires them, so the token-scope assertions exercise production code.
const SECRET = 'steps-route-test-signing-secret';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-steps-'));
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`PRAGMA foreign_keys = ON;
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT NOT NULL, display_name TEXT NOT NULL, email TEXT, role TEXT NOT NULL DEFAULT 'user',
    avatar_color TEXT NOT NULL DEFAULT '#6366f1', avatar_version INTEGER NOT NULL DEFAULT 0, storage_quota_bytes INTEGER NOT NULL DEFAULT 0,
    ai_mode TEXT, ai_mode_max TEXT, totp_enabled INTEGER NOT NULL DEFAULT 0, features TEXT NOT NULL DEFAULT '{}', disabled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, device_name TEXT, device_type TEXT, ip TEXT, user_agent TEXT,
    expires_at TEXT NOT NULL, revoked_at TEXT, last_seen TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  INSERT INTO settings (key,value) VALUES ('steps_timezone','Europe/Amsterdam');
  INSERT INTO users (id,username,display_name,avatar_version) VALUES (7,'ann','Ann',3),(8,'bob','Bob',0),(9,'cy','Cy',0),(10,'gone','Gone',0);
  UPDATE users SET disabled_at='2026-01-01 00:00:00' WHERE id=10;`);
for (const version of [12, 13]) {
  AERIE_MIGRATIONS.find(item => item.version === version)!.up({
    exec: (sql: string) => sqlite.exec(sql), prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: any) => fn,
  } as any);
}

const audits: any[] = [];
mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jwtSecret: SECRET, dataDir, publicUrl: '', lanUrl: '' } },
});
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: {
    db: { prepare: (sql: string) => sqlite.prepare(sql), transaction: (fn: () => unknown) => fn },
    audit: (userId: number, username: string, action: string, target?: string) => { audits.push({ userId, username, action, target }); },
    getSetting: (key: string, def = '') => (sqlite.prepare('SELECT value FROM settings WHERE key=?').get(key) as any)?.value ?? def,
  },
});

const { authMiddleware, csrfProtection } = await import('../src/lib/auth.js');
const steps = await import('../src/services/steps.js');
const stepsRouter = (await import('../src/routes/steps.js')).default;

fs.mkdirSync(path.join(dataDir, 'avatars'), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'avatars', '7.webp'), 'ann-photo');

const app = express();
app.use(cookieParser());
app.use(express.json());
app.get('/api/auth/me', authMiddleware, (req: any, res) => { res.json({ id: req.user.id }); });
app.use('/api/steps', stepsRouter);
app.use('/api', authMiddleware);
app.use('/api', csrfProtection);
app.get('/api/files/list', (req: any, res) => { res.json({ id: req.user.id }); });
app.get('/api/settings/avatar/:id', (_req, res) => { res.json({ leaked: true }); });
app.use((err: any, _req: any, res: any, _next: any) => { res.status(err?.status || 500).json({ error: err?.message || 'server_error' }); });
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}`;
after(() => { server.close(); sqlite.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

function session(userId: number, username: string) {
  const sid = `sid-${userId}-${Math.random()}`;
  sqlite.prepare("INSERT INTO auth_sessions (id,user_id,expires_at) VALUES (?,?,datetime('now','+1 day'))").run(sid, userId);
  return jwt.sign({ id: userId, username, role: 'user', sid }, SECRET, { expiresIn: '1d', audience: 'aerie-account' });
}
async function api(method: string, url: string, options: { auth?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: {
      ...(options.auth ? { Authorization: options.auth } : {}),
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await response.text();
  let body: any = text; try { body = JSON.parse(text); } catch { /* binary/plain */ }
  return { status: response.status, body, headers: response.headers };
}
const annSession = `Bearer ${session(7, 'ann')}`;
const bobSession = `Bearer ${session(8, 'bob')}`;
const today = () => steps.localDay(new Date(), 'Europe/Amsterdam');
async function newToken(auth: string, deviceName = 'Pixel 9') {
  const created = await api('POST', '/api/steps/device-tokens', { auth, body: { deviceName } });
  assert.equal(created.status, 201);
  return created.body as { id: string; token: string };
}

test('a device token is shown once, stored only as SHA-256, listed without the secret, and audited', async () => {
  const created = await newToken(annSession);
  assert.match(created.token, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  const row = sqlite.prepare('SELECT token_hash,device_name FROM step_tokens WHERE id=?').get(created.id) as any;
  assert.equal(row.token_hash, steps.hashStepToken(created.token));
  assert.equal(JSON.stringify(sqlite.prepare('SELECT * FROM step_tokens').all()).includes(created.token), false);
  const listed = await api('GET', '/api/steps/device-tokens', { auth: annSession });
  assert.deepEqual(listed.body.map((item: any) => Object.keys(item).sort()), [['createdAt', 'deviceName', 'id', 'lastUsedAt']]);
  assert.equal((await api('GET', '/api/steps/device-tokens', { auth: bobSession })).body.length, 0, 'tokens are private to their owner');
  assert.ok(audits.some(entry => entry.action === 'step_token_created' && entry.userId === 7 && entry.target === created.id));
  for (const deviceName of [undefined, '', '   ', 'x'.repeat(81), 42]) {
    assert.equal((await api('POST', '/api/steps/device-tokens', { auth: annSession, body: { deviceName } })).status, 400);
  }
});

test('a StepToken works on exactly the four scoped endpoints, with no Origin and no session', async () => {
  const { token } = await newToken(annSession, 'Scope phone');
  const auth = `StepToken ${token}`;
  const put = await api('PUT', '/api/steps/days', { auth, body: { days: [{ day: today(), steps: 4321 }], device: 'Galaxy Watch' } });
  assert.deepEqual(put.body, { ok: true, accepted: 1 });
  const summary = await api('GET', '/api/steps/summary', { auth });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.users.find((user: any) => user.me).id, 7);
  assert.equal((await api('GET', '/api/steps/race', { auth })).status, 200);
  const avatar = await api('GET', '/api/steps/avatar/7', { auth });
  assert.equal(avatar.status, 200);
  assert.equal(avatar.body, 'ann-photo');
  assert.equal(avatar.headers.get('content-type'), 'image/webp');
  assert.equal((await api('GET', `/api/steps/avatar/7?st=${token}`)).status, 200, '<img> cannot send headers');
  assert.equal((await api('GET', '/api/steps/avatar/8', { auth })).status, 404, 'no photo');
  assert.ok((sqlite.prepare("SELECT last_used_at FROM step_tokens WHERE device_name='Scope phone'").get() as any).last_used_at);
});

test('every v2 endpoint sits behind the same guard: StepToken or session work, anonymous and ?st= (except images) do not', async () => {
  const { token } = await newToken(annSession, 'v2 phone');
  const auth = `StepToken ${token}`;
  const reads = ['/api/steps/me', '/api/steps/history', '/api/steps/quests', '/api/steps/achievements', '/api/steps/shop', '/api/steps/gifts',
    '/api/steps/moments', '/api/steps/chat', '/api/steps/notify'];
  for (const url of reads) {
    assert.equal((await api('GET', url, { auth })).status, 200, `token ${url}`);
    assert.equal((await api('GET', url, { auth: annSession })).status, 200, `session ${url}`);
    assert.equal((await api('GET', url)).status, 401, `anonymous ${url}`);
    assert.equal((await api('GET', url, { auth: 'StepToken ' + 'x'.repeat(43) })).status, 401, `bad token ${url}`);
  }
  const writes: [string, string, unknown][] = [
    ['PUT', '/api/steps/me', { tier: 'medium' }], ['POST', '/api/steps/quests/nope/complete', {}], ['POST', '/api/steps/quests/nope/claim', {}],
    ['POST', '/api/steps/chest/open', {}], ['POST', '/api/steps/shop/frame_bronze/buy', {}], ['POST', '/api/steps/equip', { slot: 'frame', code: null }],
    ['POST', '/api/steps/gifts', { toUserId: 8, kind: 'cheer' }], ['POST', '/api/steps/gifts/nope/open', {}], ['POST', '/api/steps/moments', {}],
    ['POST', '/api/steps/moments/nope/view', {}], ['POST', '/api/steps/moments/nope/react', { emoji: '🔥' }], ['DELETE', '/api/steps/moments/nope', undefined],
    ['POST', '/api/steps/chat', { text: 'hi' }], ['POST', '/api/steps/chat/999/react', { emoji: '🔥' }], ['DELETE', '/api/steps/chat/999', undefined],
    ['POST', '/api/steps/chat/read', { lastReadId: 0 }],
  ];
  for (const [method, url, body] of writes) {
    assert.equal((await api(method, url, { body })).status, 401, `anonymous ${method} ${url}`);
    assert.notEqual((await api(method, url, { auth, body })).status, 401, `token ${method} ${url}`);
  }
  // Image GETs: header or ?st=, never anonymous; a missing image is a 404, not a fall-through.
  for (const url of ['/api/steps/moments/mo_none/image', '/api/steps/chat/999/image']) {
    assert.equal((await api('GET', url)).status, 401);
    assert.equal((await api('GET', `${url}?st=${token}`)).status, 404);
    assert.equal((await api('GET', url, { auth })).status, 404);
  }
  // Cookie sessions keep their CSRF origin check on the new writes too.
  const cookie = `cb_token=${session(7, 'ann')}`;
  assert.equal((await api('POST', '/api/steps/chat', { body: { text: 'x' }, headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
});

test('a StepToken is rejected everywhere outside its scope', async () => {
  const { token } = await newToken(annSession, 'Escape attempt');
  for (const auth of [`StepToken ${token}`, `Bearer ${token}`]) {
    for (const [method, url] of [
      ['GET', '/api/files/list'], ['GET', '/api/auth/me'], ['GET', '/api/settings/avatar/7'],
      ['GET', '/api/steps/device-tokens'], ['POST', '/api/steps/device-tokens'], ['DELETE', '/api/steps/device-tokens/anything'],
    ]) {
      const response = await api(method, url, { auth, body: method === 'POST' ? { deviceName: 'Self-minted' } : undefined });
      assert.equal(response.status, 401, `${auth.split(' ')[0]} ${method} ${url}`);
    }
  }
  // The query form is an image-only affordance (avatar + the two v2 image GETs).
  for (const url of ['/api/steps/summary', '/api/steps/race', '/api/files/list', '/api/auth/me', '/api/steps/device-tokens',
    '/api/steps/me', '/api/steps/history', '/api/steps/quests', '/api/steps/achievements', '/api/steps/shop', '/api/steps/gifts',
    '/api/steps/moments', '/api/steps/chat', '/api/steps/notify']) {
    assert.equal((await api('GET', `${url}?st=${token}`)).status, 401, url);
  }
  assert.equal((await api('PUT', `/api/steps/days?st=${token}`, { body: { days: [] } })).status, 401);
  for (const [method, url] of [['PUT', '/api/steps/me'], ['POST', '/api/steps/chat'], ['POST', '/api/steps/gifts'], ['POST', '/api/steps/chest/open'],
    ['POST', '/api/steps/equip'], ['POST', '/api/steps/chat/read'], ['DELETE', '/api/steps/chat/1'], ['DELETE', '/api/steps/moments/mo_x']]) {
    assert.equal((await api(method, `${url}?st=${token}`, { body: {} })).status, 401, `${method} ${url} must not accept ?st=`);
  }
  assert.equal((await api('GET', '/api/steps/unknown', { auth: `StepToken ${token}` })).status, 404, 'never falls through to other routers');
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM step_tokens WHERE device_name='Self-minted'").get()!.n, 0);
});

test('index.ts mounts the self-guarded router ahead of the session guard and nothing else reads StepTokens', () => {
  const index = fs.readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const mount = index.indexOf("app.use('/api/steps', stepsRouter)");
  assert.ok(mount > 0 && mount < index.indexOf("app.use('/api', authMiddleware)"));
  const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => (
    entry.isDirectory() ? sources(path.join(dir, entry.name)) : entry.name.endsWith('.ts') ? [path.join(dir, entry.name)] : []));
  const src = path.dirname(new URL('../src/index.ts', import.meta.url).pathname);
  const readers = sources(src).filter(file => /authenticateStepToken|StepToken /.test(fs.readFileSync(file, 'utf8')))
    .map(file => path.relative(src, file)).sort();
  assert.deepEqual(readers, ['routes/steps.ts', 'services/steps.ts']);
});

test('revoked tokens, other users\' revocations, disabled accounts and malformed tokens are rejected', async () => {
  const created = await newToken(bobSession, 'Bob phone');
  const auth = `StepToken ${created.token}`;
  assert.equal((await api('GET', '/api/steps/summary', { auth })).status, 200);
  assert.equal((await api('DELETE', `/api/steps/device-tokens/${created.id}`, { auth: annSession })).status, 404, 'own tokens only');
  assert.equal((await api('GET', '/api/steps/summary', { auth })).status, 200);
  assert.deepEqual((await api('DELETE', `/api/steps/device-tokens/${created.id}`, { auth: bobSession })).body, { ok: true });
  assert.ok(audits.some(entry => entry.action === 'step_token_revoked' && entry.userId === 8 && entry.target === created.id));
  assert.equal((await api('GET', '/api/steps/summary', { auth })).status, 401);
  assert.equal((await api('DELETE', `/api/steps/device-tokens/${created.id}`, { auth: bobSession })).status, 404, 'already revoked');
  assert.equal((await api('GET', '/api/steps/device-tokens', { auth: bobSession })).body.length, 0);

  const cy = await newToken(`Bearer ${session(9, 'cy')}`, 'Cy phone');
  assert.equal((await api('GET', '/api/steps/summary', { auth: `StepToken ${cy.token}` })).status, 200);
  sqlite.prepare("UPDATE users SET disabled_at=datetime('now') WHERE id=9").run();
  assert.equal((await api('GET', '/api/steps/summary', { auth: `StepToken ${cy.token}` })).status, 401, 'disabled account');
  sqlite.prepare('UPDATE users SET disabled_at=NULL WHERE id=9').run();

  for (const bad of ['', 'short', 'x'.repeat(43), `${cy.token}x`, '../../etc/passwd', 'a b']) {
    const response = await api('GET', '/api/steps/summary', { auth: `StepToken ${bad}` });
    assert.equal(response.status, 401, JSON.stringify(bad));
  }
  assert.equal((await api('GET', '/api/steps/summary')).status, 401, 'no credential at all');
  steps.resetStepTokenFailures();
});

test('failed token attempts are rate limited per client and recover', async () => {
  steps.resetStepTokenFailures();
  const { token } = await newToken(annSession, 'Limiter phone');
  let last = 0;
  for (let attempt = 0; attempt < 31; attempt += 1) last = (await api('GET', '/api/steps/summary', { auth: `StepToken ${'z'.repeat(43)}` })).status;
  assert.equal(last, 429);
  const blocked = await api('GET', '/api/steps/summary', { auth: `StepToken ${token}` });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await api('GET', '/api/steps/summary', { auth: annSession })).status, 200, 'sessions are unaffected');
  assert.equal(steps.stepTokenBlockedMs('203.0.113.9', Date.now()), 0);
  steps.recordStepTokenFailure('203.0.113.9', 1_000);
  assert.equal(steps.stepTokenBlockedMs('203.0.113.9', 1_000 + 6 * 60_000), 0, 'window expires');
  steps.resetStepTokenFailures();
  assert.equal((await api('GET', '/api/steps/summary', { auth: `StepToken ${token}` })).status, 200);
});

test('at most ten active device tokens per user; revoking frees a slot', async () => {
  sqlite.prepare('DELETE FROM step_tokens WHERE user_id=8').run();
  const ids: string[] = [];
  for (let index = 0; index < 10; index += 1) ids.push((await newToken(bobSession, `Phone ${index}`)).id);
  const eleventh = await api('POST', '/api/steps/device-tokens', { auth: bobSession, body: { deviceName: 'One too many' } });
  assert.equal(eleventh.status, 409);
  assert.equal(eleventh.body.error, 'too_many_device_tokens');
  await api('DELETE', `/api/steps/device-tokens/${ids[0]}`, { auth: bobSession });
  assert.equal((await api('POST', '/api/steps/device-tokens', { auth: bobSession, body: { deviceName: 'Replacement' } })).status, 201);
});

test('cookie sessions keep their CSRF origin check on writes; token writes need none', async () => {
  const cookie = `cb_token=${annSession.slice(7)}`;
  const body = { days: [{ day: today(), steps: 10 }] };
  assert.equal((await api('PUT', '/api/steps/days', { headers: { Cookie: cookie }, body })).status, 403);
  assert.equal((await api('PUT', '/api/steps/days', { headers: { Cookie: cookie, Origin: 'https://evil.example' }, body })).status, 403);
  assert.equal((await api('POST', '/api/steps/device-tokens', { headers: { Cookie: cookie }, body: { deviceName: 'CSRF' } })).status, 403);
  assert.equal((await api('PUT', '/api/steps/days', { headers: { Cookie: cookie, Origin: base }, body })).status, 200);
  assert.equal((await api('GET', '/api/steps/summary', { headers: { Cookie: cookie } })).status, 200);
});

test('PUT /days validates everything, replaces totals and writes only the caller\'s rows', async () => {
  sqlite.prepare('DELETE FROM step_days').run();
  const day = today();
  const bad = async (body: unknown) => {
    const response = await api('PUT', '/api/steps/days', { auth: annSession, body });
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(response.body.error, 'invalid_steps');
  };
  await bad({});
  await bad({ days: 'nope' });
  await bad({ days: [null] });
  await bad({ days: [{ day, steps: -1 }] });
  await bad({ days: [{ day, steps: 200_001 }] });
  await bad({ days: [{ day, steps: 12.5 }] });
  await bad({ days: [{ day, steps: '5000' }] });
  await bad({ days: [{ day: '2026-02-30', steps: 1 }] });
  await bad({ days: [{ day: '20260921', steps: 1 }] });
  await bad({ days: [{ day: steps.addDays(day, 2), steps: 1 }] });
  await bad({ days: [{ day: steps.addDays(day, -63), steps: 1 }] });
  await bad({ days: [{ day, steps: 1 }], source: 'Robert\'); DROP TABLE step_days;--' });
  await bad({ days: [{ day, steps: 1 }], device: 'x'.repeat(81) });
  await bad({ days: Array.from({ length: 63 }, (_, index) => ({ day: steps.addDays(day, -(index % 60)), steps: 1 })) });
  // One bad entry rejects the whole batch.
  await bad({ days: [{ day, steps: 100 }, { day: steps.addDays(day, -1), steps: -5 }] });
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM step_days').get()!.n, 0);

  const edge = { days: [{ day: steps.addDays(day, 1), steps: 0 }, { day: steps.addDays(day, -62), steps: 200_000 }, { day, steps: 5000 }] };
  assert.deepEqual((await api('PUT', '/api/steps/days', { auth: annSession, body: edge })).body, { ok: true, accepted: 3 });
  // A body-supplied user id is ignored: the caller is the only possible owner.
  await api('PUT', '/api/steps/days', { auth: bobSession, body: { userId: 7, user_id: 7, days: [{ day, steps: 777 }] } });
  await api('PUT', '/api/steps/days', { auth: annSession, body: { days: [{ day, steps: 6000 }], device: 'CMF Watch' } });
  const rows = sqlite.prepare('SELECT user_id,steps,source,device FROM step_days WHERE day=? ORDER BY user_id').all(day) as any[];
  assert.deepEqual(rows.map(row => ({ ...row })), [
    { user_id: 7, steps: 6000, source: 'health-connect', device: 'CMF Watch' },
    { user_id: 8, steps: 777, source: 'health-connect', device: null },
  ]);
  assert.deepEqual((await api('PUT', '/api/steps/days', { auth: annSession, body: { days: [] } })).body, { ok: true, accepted: 0 });
});

test('calendar helpers: Monday weeks, leap years, year wrap and zone-local "today"', () => {
  assert.equal(steps.weekStartOf('2026-09-21'), '2026-09-21'); // a Monday
  assert.equal(steps.weekStartOf('2026-09-27'), '2026-09-21'); // Sunday belongs to the week before
  assert.equal(steps.weekStartOf('2026-03-01'), '2026-02-23');
  assert.equal(steps.daysInMonth('2028-02'), 29);
  assert.equal(steps.daysInMonth('2026-02'), 28);
  assert.equal(steps.previousMonth('2026-01'), '2025-12');
  assert.equal(steps.addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(steps.localDay(new Date('2026-09-30T22:30:00Z'), 'Europe/Amsterdam'), '2026-10-01');
  assert.equal(steps.localDay(new Date('2026-09-30T22:30:00Z'), 'UTC'), '2026-09-30');
  assert.equal(steps.stepsTimeZone(), 'Europe/Amsterdam');
});

test('summary totals respect the local day, the Monday week and the month boundary', () => {
  sqlite.prepare('DELETE FROM step_days').run();
  const insert = sqlite.prepare('INSERT INTO step_days (user_id,day,steps,updated_at) VALUES (?,?,?,?)');
  // "Now" is Thu 1 Oct 2026 00:30 in Amsterdam (still 30 Sep in UTC). Week = Mon 28 Sep … Sun 4 Oct.
  const now = new Date('2026-09-30T22:30:00Z');
  insert.run(7, '2026-09-27', 9000, '2026-09-27T20:00:00.000Z'); // previous week AND previous month
  insert.run(7, '2026-09-29', 4000, '2026-09-29T20:00:00.000Z'); // this week, previous month
  insert.run(7, '2026-10-01', 1500, '2026-09-30T22:10:00.000Z'); // today
  insert.run(8, '2026-09-30', 8000, '2026-09-30T21:00:00.000Z');
  insert.run(8, '2026-10-01', 2500, '2026-09-30T22:20:00.000Z');
  insert.run(10, '2026-10-01', 99999, '2026-09-30T22:20:00.000Z'); // disabled account
  const result = steps.summary(8, now);
  assert.equal(result.today, '2026-10-01');
  assert.equal(result.month, '2026-10');
  assert.equal(result.weekStart, '2026-09-28');
  assert.deepEqual(result.users.map(user => [user.username, user.today, user.week, user.month, user.me]), [
    ['bob', 2500, 10500, 2500, true],
    ['ann', 1500, 5500, 1500, false],
    ['cy', 0, 0, 0, false],
  ]);
  const ann = result.users.find(user => user.id === 7)!;
  assert.equal(ann.avatarUrl, '/api/steps/avatar/7?v=3');
  assert.equal(ann.lastSyncAt, '2026-09-30T22:10:00.000Z');
  const cy = result.users.find(user => user.id === 9)!;
  assert.equal(cy.avatarUrl, null);
  assert.equal(cy.lastSyncAt, null);
  assert.equal(result.users.some(user => user.username === 'gone'), false, 'disabled accounts never appear');
});

test('race: monthly totals, best day, goal day, past months and the previous-month podium', async () => {
  sqlite.prepare('DELETE FROM step_days').run();
  const insert = sqlite.prepare('INSERT INTO step_days (user_id,day,steps,updated_at) VALUES (?,?,?,?)');
  const stamp = '2026-10-05T10:00:00.000Z';
  for (const [user, day, count] of [
    [7, '2026-09-30', 150000], [7, '2026-10-01', 160000], [7, '2026-10-02', 160000], // Ann passes 310 000 on 2 Oct
    [8, '2026-08-31', 50000], [8, '2026-09-01', 7000], [8, '2026-09-30', 9000], [8, '2026-10-03', 12000], [8, '2026-10-04', 0],
    [9, '2026-09-15', 200000], [10, '2026-09-10', 190000], [10, '2026-10-01', 190000],
  ] as [number, string, number][]) insert.run(user, day, count, stamp);
  const now = new Date('2026-10-05T10:00:00Z');

  const current = steps.race(8, undefined, now);
  assert.equal(current.month, '2026-10');
  assert.equal(current.daysInMonth, 31);
  assert.equal(current.dayOfMonth, 5);
  assert.equal(current.goal, 310_000);
  assert.deepEqual(current.users.map(user => [user.username, user.total, user.me]), [['ann', 320000, false], ['bob', 12000, true], ['cy', 0, false]]);
  const [ann, bob, cy] = current.users;
  assert.equal(ann.reachedGoalAt, '2026-10-02');
  assert.deepEqual(ann.best, { day: '2026-10-01', steps: 160000 }, 'first of equal best days');
  assert.deepEqual(bob.daily, [{ day: '2026-10-03', steps: 12000 }, { day: '2026-10-04', steps: 0 }]);
  assert.equal(bob.reachedGoalAt, null);
  assert.deepEqual([cy.best, cy.daily], [null, []]);
  assert.equal(current.previous.month, '2026-09');
  assert.deepEqual(current.previous.podium.map(user => [user.displayName, user.total]), [['Cy', 200000], ['Ann', 150000], ['Bob', 16000]],
    'September only, without the disabled account or August/October rows');
  assert.equal(current.previous.podium[1].avatarUrl, '/api/steps/avatar/7?v=3');

  const september = steps.race(7, '2026-09', now);
  assert.equal(september.dayOfMonth, null);
  assert.equal(september.daysInMonth, 30);
  assert.equal(september.goal, 300_000);
  assert.deepEqual(september.previous.podium.map(user => [user.id, user.total]), [[8, 50000]], 'only people with steps stand on a podium');
  assert.equal(steps.race(7, '2026-01', now).previous.month, '2025-12');
  assert.equal(steps.race(7, '2028-02', now).goal, 290_000);

  sqlite.prepare("INSERT INTO settings (key,value) VALUES ('steps_month_goal','250000')").run();
  assert.equal(steps.race(7, '2026-10', now).goal, 250_000);
  assert.equal(steps.race(7, '2026-10', now).users[0].reachedGoalAt, '2026-10-02');
  sqlite.prepare("DELETE FROM settings WHERE key='steps_month_goal'").run();

  for (const month of ['2026-13', '2026-1', 'latest', '2026-10-01']) {
    assert.throws(() => steps.race(7, month, now), (error: any) => error.status === 400 && error.message === 'invalid_month');
    assert.equal((await api('GET', `/api/steps/race?month=${month}`, { auth: annSession })).status, 400);
  }
  assert.equal((await api('GET', '/api/steps/race?month=2026-09', { auth: annSession })).body.month, '2026-09');
});
