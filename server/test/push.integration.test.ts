import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

// Time-travel end-to-end of the off-app pipeline: notify() → outbox → policy →
// push items → device cursor fetch / Web Push, plus the HTTP surface.
test('push pipeline: no flood, coalescing, quiet hours, cap, active suppression, devices', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-push-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'push-test-admin-password';
  process.env.JWT_SECRET = 'push-test-secret';

  const [{ db, notify }, { rowToUser }, push, { default: router }] = await Promise.all([
    import('../src/lib/db.js'),
    import('../src/lib/auth.js'),
    import('../src/services/push.js'),
    import('../src/routes/notifications.js'),
  ]);
  const { GATHER_MS, COALESCE_MS, MINUTE, HOUR } = await import('../src/services/push-policy.js');

  let clock = Date.parse('2026-10-19T10:00:00Z'); // 12:00 Amsterdam
  push.setPushClock(() => clock);
  const advance = (ms: number) => { clock += ms; };
  const sent: { endpoint: string; payload: any }[] = [];
  let webPushResult: 'ok' | 'gone' | 'failed' = 'ok';
  push.setWebPushSender(async (subscription, payload) => { sent.push({ endpoint: subscription.endpoint, payload }); return webPushResult; });

  const addUser = (username: string, role = 'user', settings = '{}') => Number(db.prepare(`INSERT INTO users
    (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode,features,settings)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(username, crypto.randomUUID(), username, 'unused', role, '#445566', 'local_only', '{}', settings).lastInsertRowid);
  const anna = addUser('push-anna');
  const bram = addUser('push-bram', 'user', JSON.stringify({ language: 'nl' }));

  // Old notifications from before the rollout must never be pushed.
  notify(anna, 'Old ready title', 'from last week', 'success', '/requests', { category: 'requests' });
  advance(HOUR);
  push.flushDue();

  const phone = push.registerPushDevice(anna, { kind: 'android', name: 'Pixel 8' });
  assert.ok(phone.device.id.startsWith('pd_'));
  let got = push.fetchPush(anna, phone.device.id, phone.cursor);
  assert.deepEqual(got.items, [], 'nothing from before registration');
  advance(HOUR);

  // Burst of three → ONE coalesced push after the gather delay.
  notify(anna, 'Dune is ready', 'Movie', 'success', '/requests', { category: 'requests' });
  advance(20_000);
  notify(anna, 'Shogun is ready', 'Series', 'success', '/requests', { category: 'requests' });
  notify(anna, 'Abbey Road is ready', 'Album', 'success', '/requests', { category: 'requests' });
  got = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(got.items.length, 0, 'still gathering');
  advance(GATHER_MS);
  got = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(got.items.length, 1);
  assert.equal(got.items[0].title, '3 new titles are ready');
  assert.equal(got.items[0].count, 3);

  // A fourth one shortly after waits for the coalescing window.
  advance(MINUTE);
  notify(anna, 'Arcane is ready', 'Series', 'success', '/requests', { category: 'requests' });
  advance(GATHER_MS);
  assert.equal(push.fetchPush(anna, phone.device.id, got.cursor).items.length, 0);
  advance(COALESCE_MS);
  got = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(got.items.length, 1);
  assert.equal(got.items[0].title, 'Arcane is ready');

  // Same title + link within 24 h is not pushed again (still in the bell).
  notify(anna, 'Arcane is ready', 'Series', 'success', '/requests', { category: 'requests' });
  advance(COALESCE_MS + GATHER_MS);
  assert.equal(push.fetchPush(anna, phone.device.id, got.cursor).items.length, 0);
  assert.ok(db.prepare("SELECT COUNT(*) n FROM notifications WHERE user_id=? AND title='Arcane is ready'").get(anna) as any);

  // Not pushed: own actions, bell-only, admin alerts for a non-admin, muted memories.
  notify(anna, 'You shared X', '', 'info', '/files', { category: 'shares', actorId: anna });
  notify(anna, 'Upload complete', '', 'success', '/files', { category: 'jobs', push: false });
  notify(anna, 'Service down', '', 'error', '/monitoring', { category: 'system' });
  notify(anna, 'A memory from 2019', '', 'info', '/photos', { category: 'photos' });
  notify(anna, 'Uncategorised thing', '', 'info', '/');
  advance(HOUR);
  assert.equal(push.fetchPush(anna, phone.device.id, got.cursor).items.length, 0);

  // Active in the app → in-app only.
  push.markActive(anna);
  notify(anna, 'Bram shared “Holiday”', 'view', 'info', '/files?tab=shared', { category: 'shares', actorId: bram });
  advance(GATHER_MS);
  push.markActive(anna); // the open window keeps pinging about once a minute
  assert.equal(push.fetchPush(anna, phone.device.id, got.cursor).items.length, 0);
  assert.equal((db.prepare("SELECT state FROM push_outbox WHERE title='Bram shared “Holiday”'").get() as any).state, 'suppressed');
  advance(HOUR);

  // Quiet hours: 23:30 local events are held and arrive as one summary at 08:00.
  clock = Date.parse('2026-10-19T21:30:00Z');
  notify(anna, 'Subtitles ready', 'job', 'success', undefined, { category: 'jobs' });
  advance(HOUR);
  notify(anna, 'Interstellar is ready', 'Movie', 'success', '/requests', { category: 'requests' });
  advance(HOUR);
  push.flushDue();
  assert.equal(push.fetchPush(anna, phone.device.id, got.cursor).items.length, 0, 'held overnight');
  clock = Date.parse('2026-10-20T06:00:30Z');
  push.flushDue();
  got = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(got.items.length, 1);
  assert.equal(got.items[0].title, '2 updates while you were away');
  assert.equal(got.items[0].body, '1 title ready · 1 job update');

  // Security alerts ignore quiet hours.
  clock = Date.parse('2026-10-20T01:00:00Z');
  notify(anna, 'New sign-in to your account', 'Firefox', 'warning', '/settings?tab=devices', { category: 'account' });
  got = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(got.items.length, 1);
  assert.equal(got.items[0].category, 'account');

  // Daily cap (6/day): the 7th push of the day folds into the next morning's summary.
  clock = Date.parse('2026-10-21T08:00:00Z'); // 10:00 local, new day
  const categories = ['requests', 'shares', 'jobs'] as const;
  for (let i = 0; i < 8; i++) {
    notify(anna, `Event ${i}`, '', 'info', `/x${i}`, { category: categories[i % 3], actorId: bram });
    advance(COALESCE_MS + GATHER_MS + MINUTE);
    push.flushDue();
  }
  const today = push.fetchPush(anna, phone.device.id, got.cursor);
  assert.equal(today.items.length, 6, 'capped at six');
  const held = db.prepare("SELECT COUNT(*) n FROM push_outbox WHERE user_id=? AND state='pending' AND held=1").get(anna) as any;
  assert.equal(held.n, 2);
  clock = Date.parse('2026-10-22T06:01:00Z');
  push.flushDue();
  const morning = push.fetchPush(anna, phone.device.id, today.cursor);
  assert.equal(morning.items.length, 1);
  assert.equal(morning.items[0].count, 2);

  // Two finished jobs with the same title are both news; a repeating failure is not.
  clock = Date.parse('2026-10-23T08:00:00Z');
  let seq = morning.cursor;
  const titles = () => { const r = push.fetchPush(anna, phone.device.id, seq); seq = r.cursor; return r.items.map(i => i.title); };
  notify(anna, 'Music ready', '"Song one" finished', 'success', '/music-studio', { category: 'jobs' });
  advance(HOUR);
  assert.deepEqual(titles(), ['Music ready']);
  notify(anna, 'Music ready', '"Song two" finished', 'success', '/music-studio', { category: 'jobs' });
  notify(anna, 'Snapshot failed', 'disk', 'error', '/time-machine', { category: 'jobs' });
  advance(HOUR);
  assert.deepEqual(titles(), ['2 of your jobs have updates']);
  notify(anna, 'Snapshot failed', 'disk again', 'error', '/time-machine', { category: 'jobs' });
  advance(HOUR);
  assert.deepEqual(titles(), []);

  // Held overnight but read in the bell meanwhile → no morning push about it.
  clock = Date.parse('2026-10-23T21:00:00Z');
  notify(anna, 'Dune 2 is ready', 'Movie', 'success', '/requests', { category: 'requests' });
  advance(HOUR);
  push.flushDue();
  db.prepare("UPDATE notifications SET read=1 WHERE title='Dune 2 is ready'").run();
  clock = Date.parse('2026-10-24T06:01:00Z');
  push.flushDue();
  assert.deepEqual(titles(), []);
  // Read or not, the same message still counts as a repeat for the rest of the day.
  notify(anna, 'Dune 2 is ready', 'Movie', 'success', '/requests', { category: 'requests' });
  advance(HOUR);
  push.flushDue();
  assert.deepEqual(titles(), []);

  // A batch of large uploads is one line in the bell.
  const { notifyUploaded } = await import('../src/services/upload-notice.js');
  const uploads = () => db.prepare("SELECT body FROM notifications WHERE user_id=? AND title='Upload complete' ORDER BY rowid").all(bram).map((r: any) => r.body);
  notifyUploaded(bram, 'a.mp4');
  assert.deepEqual(uploads(), ['a.mp4 uploaded']);
  notifyUploaded(bram, 'b.mp4'); notifyUploaded(bram, 'c.mp4');
  assert.deepEqual(uploads(), ['3 files uploaded']);
  db.prepare("UPDATE notifications SET ts=datetime('now','-1 hour') WHERE user_id=?").run(bram);
  notifyUploaded(bram, 'd.mp4');
  assert.deepEqual(uploads(), ['3 files uploaded', 'd.mp4 uploaded']);

  // Language follows the account: Bram gets Dutch summaries.
  const bramPhone = push.registerPushDevice(bram, { kind: 'android', name: 'Galaxy' });
  notify(bram, 'A', '', 'success', '/requests', { category: 'requests' });
  notify(bram, 'B', '', 'success', '/requests', { category: 'requests' });
  advance(GATHER_MS);
  assert.equal(push.fetchPush(bram, bramPhone.device.id, bramPhone.cursor).items[0].title, '2 nieuwe titels staan klaar');

  // Web Push: delivered to subscriptions; a gone subscription is removed.
  const browser = crypto.createECDH('prime256v1'); browser.generateKeys();
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-1', keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  const web = push.registerPushDevice(anna, { kind: 'webpush', name: 'Chrome', subscription });
  assert.throws(() => push.registerPushDevice(anna, { kind: 'webpush', subscription: { ...subscription, endpoint: 'https://10.0.0.1/x' } }), /invalid_subscription/);
  const test = push.sendTestPush(anna);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.at(-1)?.payload.title, 'Test notification');
  assert.equal(test.devices, 2);
  webPushResult = 'gone';
  push.sendTestPush(anna);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(push.listPushDevices(anna).some(d => d.id === web.device.id), false);
  assert.throws(() => push.fetchPush(anna, web.device.id, 0), /device_removed/);

  // Refresh keeps the cursor; removal → 410 and no silent re-registration.
  const refreshed = push.registerPushDevice(anna, { kind: 'android', deviceId: phone.device.id });
  assert.equal(refreshed.device.id, phone.device.id);
  assert.ok(push.removePushDevice(anna, phone.device.id));
  assert.throws(() => push.fetchPush(anna, phone.device.id, 0), (e: any) => e.status === 410);
  assert.throws(() => push.registerPushDevice(anna, { kind: 'android', deviceId: phone.device.id }), (e: any) => e.status === 410);
  // Another user's device id is not reachable.
  assert.throws(() => push.fetchPush(anna, bramPhone.device.id, 0), (e: any) => e.status === 410);

  // ---- HTTP surface ----
  const rows = new Map<number, any>([anna, bram].map(id => [id, db.prepare('SELECT * FROM users WHERE id=?').get(id)]));
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => { req.user = rowToUser(rows.get(Number(req.get('x-user')))); next(); });
  app.use('/n', router);
  const server = http.createServer(app);
  t.after(async () => {
    push.setPushClock(null);
    push.setWebPushSender(null);
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    await fsp.rm(root, { recursive: true, force: true });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  } catch (error: any) {
    if (error?.code === 'EPERM') { t.skip('environment blocks loopback listeners'); return; }
    throw error;
  }
  const address = server.address() as any;
  const call = async (method: string, url: string, body?: any, user = anna) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/n${url}`, {
      method, headers: { 'x-user': String(user), 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() as any };
  };
  let res = await call('GET', '/prefs');
  assert.equal(res.json.prefs.categories.photos, false);
  res = await call('PUT', '/prefs', { categories: { photos: true }, quiet: { start: '23:00' } });
  assert.equal(res.status, 200);
  assert.equal(res.json.prefs.categories.photos, true);
  assert.equal(res.json.prefs.quiet.start, '23:00');
  assert.equal(res.json.prefs.quiet.end, '08:00');
  assert.equal((await call('PUT', '/prefs', { dailyCap: 1000 })).status, 400);
  res = await call('POST', '/devices', { kind: 'desktop', name: 'Aerie desktop' });
  assert.equal(res.status, 200);
  const desktop = res.json.device.id;
  assert.equal((await call('POST', '/devices', { kind: 'fax' })).status, 400);
  assert.equal((await call('GET', `/push?device=${desktop}&since=${res.json.cursor}`)).json.items.length, 0);
  assert.equal((await call('GET', '/push?device=../../etc')).status, 400);
  assert.equal((await call('GET', `/push?device=${desktop}`, undefined, bram)).status, 410);
  res = await call('POST', '/test');
  assert.equal(res.json.ok, true);
  res = await call('GET', `/push?device=${desktop}`);
  assert.equal(res.json.items.at(-1).category, 'test');
  assert.equal(res.json.pollAfterSec, 900);
  assert.equal((await call('POST', '/active')).json.ok, true);
  assert.equal(push.isActive(anna), true);
  // Reading a few leaves the rest unread, and never touches somebody else's.
  db.prepare('UPDATE notifications SET read=0').run();
  const mine = (await call('GET', '/')).json as any[];
  const theirs = (await call('GET', '/', undefined, bram)).json as any[];
  assert.equal((await call('POST', '/read', { ids: [mine[0].id, mine[1].id, theirs[0].id] })).json.ok, true);
  assert.deepEqual((await call('GET', '/')).json.filter((n: any) => n.read).map((n: any) => n.id), [mine[0].id, mine[1].id]);
  assert.equal((await call('GET', '/', undefined, bram)).json[0].read, false);
  assert.equal((await call('POST', '/read', { ids: 'all' })).status, 400);
  res = await call('GET', '/devices');
  assert.deepEqual(res.json.devices.map((d: any) => d.kind), ['desktop']);
  assert.equal((await call('DELETE', `/devices/${desktop}`)).json.ok, true);
  assert.equal((await call('GET', `/push?device=${desktop}`)).status, 410);
  assert.match((await call('GET', '/webpush/key')).json.publicKey, /^[A-Za-z0-9_-]{87}$/);
});
