import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_MS, COALESCE_MS, DAY, GATHER_MS, HOUR, MINUTE,
  admitPush, compose, defaultPushPrefs, inQuietHours, initialDue, localDayKey, localDayStart, nextLocalTime,
  nextSummaryAt, normalizePushPrefs, planFlush, pushPrefsError, safeInternalLink,
  type PendingPush, type PushCategory,
} from '../src/services/push-policy.js';

// 2026-10-19 is CEST (UTC+2); 2026-10-25 03:00 CEST → 02:00 CET (DST end).
const at = (iso: string) => Date.parse(iso);
const prefs = defaultPushPrefs();
let nextId = 1;
const item = (category: PushCategory, createdMs: number, extra: Partial<PendingPush> = {}): PendingPush => ({
  id: nextId++, category, title: `${category} ${nextId}`, body: 'body', link: `/${category}`, createdMs,
  dueMs: createdMs + GATHER_MS, held: false, ...extra,
});
const base = { prefs, lang: 'en' as const, active: false, sentToday: 0, lastSentByCategory: {} };

test('defaults: requests/shares/jobs/system/account on, memories off, quiet 22-08 Amsterdam, cap 6', () => {
  assert.deepEqual(prefs.categories, { requests: true, shares: true, jobs: true, photos: false, system: true, account: true });
  assert.deepEqual(prefs.quiet, { enabled: true, start: '22:00', end: '08:00' });
  assert.equal(prefs.dailyCap, 6);
  assert.equal(prefs.timeZone, 'Europe/Amsterdam');
});

test('prefs normalisation keeps account on and rejects bad values', () => {
  const p = normalizePushPrefs({ categories: { account: false, photos: true, bogus: true }, quiet: { start: '25:00', end: '07:30' }, dailyCap: 0, timeZone: 'Mars/Base' });
  assert.equal(p.categories.account, true);
  assert.equal(p.categories.photos, true);
  assert.equal((p.categories as any).bogus, undefined);
  assert.equal(p.quiet.start, '22:00');
  assert.equal(p.quiet.end, '07:30');
  assert.equal(p.dailyCap, 6);
  assert.equal(p.timeZone, 'Europe/Amsterdam');
  assert.equal(pushPrefsError({ dailyCap: 3 }), null);
  assert.equal(pushPrefsError({ dailyCap: 0 }), 'invalid_daily_cap');
  assert.equal(pushPrefsError({ categories: { bogus: true } }), 'invalid_categories');
  assert.equal(pushPrefsError({ quiet: { start: '7:00' } }), 'invalid_quiet_hours');
  assert.equal(pushPrefsError({ timeZone: 'Nope/Nope' }), 'invalid_time_zone');
  assert.equal(pushPrefsError([]), 'invalid_prefs');
});

test('quiet hours follow Amsterdam local time, across midnight and DST', () => {
  assert.equal(inQuietHours(at('2026-10-19T19:59:00Z'), prefs), false); // 21:59 CEST
  assert.equal(inQuietHours(at('2026-10-19T20:00:00Z'), prefs), true);  // 22:00 CEST
  assert.equal(inQuietHours(at('2026-10-20T05:59:00Z'), prefs), true);  // 07:59 CEST
  assert.equal(inQuietHours(at('2026-10-20T06:00:00Z'), prefs), false); // 08:00 CEST
  // After DST ends 08:00 local is 07:00Z.
  assert.equal(inQuietHours(at('2026-10-26T06:30:00Z'), prefs), true);
  assert.equal(inQuietHours(at('2026-10-26T07:00:00Z'), prefs), false);
  assert.equal(inQuietHours(at('2026-10-19T21:00:00Z'), { ...prefs, quiet: { ...prefs.quiet, enabled: false } }), false);
  // Daytime window (start < end).
  const day = { ...prefs, quiet: { enabled: true, start: '09:00', end: '17:00' } };
  assert.equal(inQuietHours(at('2026-10-19T10:00:00Z'), day), true);
  assert.equal(inQuietHours(at('2026-10-19T16:00:00Z'), day), false);
});

test('next local time and summary release are DST-correct', () => {
  assert.equal(nextLocalTime(at('2026-10-19T21:00:00Z'), '08:00', 'Europe/Amsterdam'), at('2026-10-20T06:00:00Z'));
  // Night of the DST switch: 08:00 CET = 07:00Z.
  assert.equal(nextLocalTime(at('2026-10-24T21:00:00Z'), '08:00', 'Europe/Amsterdam'), at('2026-10-25T07:00:00Z'));
  assert.equal(nextSummaryAt(at('2026-10-19T21:00:00Z'), prefs), at('2026-10-20T06:00:00Z'));
  const noQuiet = { ...prefs, quiet: { ...prefs.quiet, enabled: false } };
  assert.equal(nextSummaryAt(at('2026-10-19T12:00:00Z'), noQuiet), at('2026-10-19T22:00:00Z')); // local midnight
  assert.equal(localDayKey(at('2026-10-19T22:30:00Z'), 'Europe/Amsterdam'), '2026-10-20');
  assert.equal(localDayStart(at('2026-10-19T22:30:00Z'), 'Europe/Amsterdam'), at('2026-10-19T22:00:00Z'));
  assert.equal(localDayStart(at('2026-10-25T12:00:00Z'), 'Europe/Amsterdam'), at('2026-10-24T22:00:00Z'));
});

test('admission: muted, admin-only, self-caused, duplicate, bell-only and uncategorised are not pushed', () => {
  const input = { userId: 1, category: 'requests' as PushCategory, prefs, isAdmin: false, duplicate: false };
  assert.equal(admitPush(input), 'ok');
  assert.equal(admitPush({ ...input, push: false }), 'bell_only');
  assert.equal(admitPush({ ...input, category: null }), 'uncategorised');
  assert.equal(admitPush({ ...input, actorId: 1 }), 'self');
  assert.equal(admitPush({ ...input, actorId: 2 }), 'ok');
  assert.equal(admitPush({ ...input, category: 'system' }), 'not_admin');
  assert.equal(admitPush({ ...input, category: 'system', isAdmin: true }), 'ok');
  assert.equal(admitPush({ ...input, category: 'photos' }), 'muted');
  assert.equal(admitPush({ ...input, duplicate: true }), 'duplicate');
});

test('a first event waits briefly; later ones in the same category wait out the coalescing window', () => {
  const t = at('2026-10-19T12:00:00Z');
  assert.equal(initialDue(t, 'requests', undefined), t + GATHER_MS);
  assert.equal(initialDue(t, 'requests', t - 3 * MINUTE), t - 3 * MINUTE + COALESCE_MS);
  assert.equal(initialDue(t, 'requests', t - 30 * MINUTE), t + GATHER_MS);
  assert.equal(initialDue(t, 'account', t - MINUTE), t);
});

test('a burst in one category becomes ONE coalesced push, including events not yet due', () => {
  const t = at('2026-10-19T12:00:00Z');
  const pending = [item('requests', t), item('requests', t + 30_000), item('requests', t + 90_000)];
  const plan = planFlush({ ...base, now: t + GATHER_MS, pending });
  assert.equal(plan.send.length, 1);
  assert.equal(plan.send[0].title, '3 new titles are ready');
  assert.equal(plan.send[0].kind, 'coalesced');
  assert.deepEqual(plan.send[0].sourceIds.sort(), pending.map(p => p.id).sort());
  assert.equal(plan.send[0].link, '/requests');
  const nl = planFlush({ ...base, lang: 'nl', now: t + GATHER_MS, pending });
  assert.equal(nl.send[0].title, '3 nieuwe titels staan klaar');
});

test('nothing is sent before it is due', () => {
  const t = at('2026-10-19T12:00:00Z');
  const plan = planFlush({ ...base, now: t + 60_000, pending: [item('shares', t)] });
  assert.deepEqual(plan, { send: [], suppressed: [], dropped: [], reschedule: [] });
});

test('a single event keeps its own wording', () => {
  const t = at('2026-10-19T12:00:00Z');
  const one = item('shares', t, { title: 'Anna shared “Holiday”', body: 'You can view this shared space.' });
  const plan = planFlush({ ...base, now: t + GATHER_MS, pending: [one] });
  assert.equal(plan.send[0].title, 'Anna shared “Holiday”');
  assert.equal(plan.send[0].kind, 'single');
});

test('several categories at once become one summary push', () => {
  const t = at('2026-10-19T12:00:00Z');
  const plan = planFlush({ ...base, now: t + GATHER_MS, pending: [item('requests', t), item('requests', t), item('shares', t)] });
  assert.equal(plan.send.length, 1);
  assert.equal(plan.send[0].kind, 'summary');
  assert.equal(plan.send[0].body, '2 titles ready · 1 shared with you');
  assert.equal(plan.send[0].link, '/jobs', 'a mixed summary opens the list, not the settings');
});

test('user active on any device → in-app only (suppressed), except account security', () => {
  const t = at('2026-10-19T12:00:00Z');
  const req = item('requests', t), sec = item('account', t, { dueMs: t });
  const plan = planFlush({ ...base, active: true, now: t + GATHER_MS, pending: [req, sec] });
  assert.deepEqual(plan.suppressed, [req.id]);
  assert.equal(plan.send.length, 1);
  assert.equal(plan.send[0].category, 'account');
  assert.equal(ACTIVE_MS, 2 * MINUTE);
});

test('quiet hours hold events until 08:00 and release them as ONE summary', () => {
  const night = at('2026-10-19T21:30:00Z'); // 23:30 CEST
  const a = item('requests', night), b = item('jobs', night + HOUR), c = item('requests', night + 2 * HOUR);
  let plan = planFlush({ ...base, now: night + GATHER_MS, pending: [a] });
  assert.equal(plan.send.length, 0);
  assert.deepEqual(plan.reschedule, [{ ids: [a.id], dueMs: at('2026-10-20T06:00:00Z') }]);
  // Simulate the service applying holds for all three.
  const held = [a, b, c].map(p => ({ ...p, held: true, dueMs: at('2026-10-20T06:00:00Z') }));
  plan = planFlush({ ...base, now: at('2026-10-20T05:59:00Z'), pending: held });
  assert.equal(plan.send.length, 0);
  plan = planFlush({ ...base, now: at('2026-10-20T06:00:30Z'), pending: held });
  assert.equal(plan.send.length, 1);
  assert.equal(plan.send[0].kind, 'summary');
  assert.equal(plan.send[0].title, '3 updates while you were away');
  assert.equal(plan.send[0].body, '2 titles ready · 1 job update');
  assert.equal(plan.send[0].sourceIds.length, 3);
});

test('account security ignores quiet hours and the daily cap', () => {
  const night = at('2026-10-19T23:00:00Z');
  const sec = item('account', night, { dueMs: night });
  const plan = planFlush({ ...base, sentToday: 99, now: night, pending: [sec] });
  assert.equal(plan.send.length, 1);
  assert.equal(plan.send[0].countsTowardCap, false);
});

test('daily cap: overflow is held for the next summary instead of being sent', () => {
  const t = at('2026-10-19T12:00:00Z');
  const p = item('requests', t);
  const plan = planFlush({ ...base, sentToday: 6, now: t + GATHER_MS, pending: [p] });
  assert.equal(plan.send.length, 0);
  assert.deepEqual(plan.reschedule, [{ ids: [p.id], dueMs: at('2026-10-20T06:00:00Z') }]);
  const under = planFlush({ ...base, sentToday: 5, now: t + GATHER_MS, pending: [p] });
  assert.equal(under.send.length, 1);
});

test('memories push at most once a week', () => {
  const t = at('2026-10-19T12:00:00Z');
  const p = item('photos', t);
  const recent = planFlush({ ...base, lastSentByCategory: { photos: t - 3 * DAY }, now: t + GATHER_MS, pending: [p] });
  assert.deepEqual(recent.dropped, [p.id]);
  assert.equal(recent.send.length, 0);
  const old = planFlush({ ...base, lastSentByCategory: { photos: t - 8 * DAY }, now: t + GATHER_MS, pending: [p] });
  assert.equal(old.send.length, 1);
});

test('compose clips long text and mixed links fall back to the category page', () => {
  const t = 0;
  const long = 'x'.repeat(500);
  const single = compose([item('jobs', t, { title: long, body: long })], 'en');
  assert.equal(single.title.length, 120);
  assert.equal(single.body.length, 240);
  assert.equal(compose([item('jobs', t, { link: null })], 'en').link, '/jobs', 'a push always leads somewhere');
  const mixed = compose([item('jobs', t, { link: '/ai-images' }), item('jobs', t, { link: '/music-studio' })], 'en');
  assert.equal(mixed.link, '/jobs');
  assert.equal(mixed.title, '2 of your jobs have updates');
});

test('only internal links survive', () => {
  assert.equal(safeInternalLink('/requests?x=1'), '/requests?x=1');
  for (const bad of ['//evil.example', 'https://evil.example', 'javascript:alert(1)', '/a\\b', '/a b', '', null, 5, '/' + 'a'.repeat(600)]) {
    assert.equal(safeInternalLink(bad), null, String(bad));
  }
});
