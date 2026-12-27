// Off-app notifications: notify() → policy outbox → coalesced push items that
// devices receive while Aerie is closed. Three delivery paths share one item
// stream: the Android app polls GET /api/notifications/push with a per-device
// cursor, the desktop app does the same from its renderer (and shows native OS
// notifications), and HTTPS browsers get standard Web Push. The decisions
// themselves (quiet hours, caps, coalescing, …) are in push-policy.ts.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { db, onNotify, type NotifyEvent } from '../lib/db.js';
import { emit } from './events.js';
import {
  ACTIVE_MS, COALESCE_MS, DAY, DEDUPE_MS, HOUR, PUSH_CATEGORIES, admitPush, initialDue, localDayStart, normalizePushPrefs,
  planFlush, safeInternalLink, testText,
  type AdmitReason, type PendingPush, type PushCategory, type PushDraft, type PushLang, type PushPrefs,
} from './push-policy.js';
import { loadOrCreateVapidKeys, sendWebPush, validSubscription, type VapidKeys } from './webpush.js';

export type PushDeviceKind = 'android' | 'desktop' | 'webpush';
export const PUSH_DEVICE_KINDS: PushDeviceKind[] = ['android', 'desktop', 'webpush'];
const MAX_DEVICES_PER_USER = 20;
const FETCH_LIMIT = 20;
const FETCH_WINDOW_MS = 2 * DAY;
export const POLL_AFTER_SEC = 900;

let now = () => Date.now();
/** Tests drive the clock (quiet hours, caps and coalescing are all time-based). */
export function setPushClock(clock: (() => number) | null) { now = clock || (() => Date.now()); }

export class PushError extends Error {
  constructor(public readonly code: string, public readonly status = 400) { super(code); }
}

// ---- user context ------------------------------------------------------------

function userContext(userId: number): { isAdmin: boolean; lang: PushLang; active: boolean } | null {
  const row = db.prepare('SELECT role,settings,disabled_at FROM users WHERE id=?').get(userId) as any;
  if (!row || row.disabled_at) return null;
  let lang: PushLang = 'en';
  try { if (JSON.parse(row.settings || '{}')?.language === 'nl') lang = 'nl'; } catch { /* default */ }
  return { isAdmin: row.role === 'admin', lang, active: isActive(userId) };
}

export function getPushPrefs(userId: number): PushPrefs {
  const row = db.prepare('SELECT prefs FROM notification_prefs WHERE user_id=?').get(userId) as any;
  let raw: any = {};
  try { raw = JSON.parse(row?.prefs || '{}'); } catch { /* defaults */ }
  return normalizePushPrefs(raw);
}

export function savePushPrefs(userId: number, patch: any): PushPrefs {
  const current = getPushPrefs(userId);
  const merged = normalizePushPrefs({
    ...current, ...patch,
    categories: { ...current.categories, ...(patch?.categories || {}) },
    quiet: { ...current.quiet, ...(patch?.quiet || {}) },
  });
  db.prepare(`INSERT INTO notification_prefs (user_id,prefs,updated_at) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET prefs=excluded.prefs,updated_at=excluded.updated_at`)
    .run(userId, JSON.stringify(merged), now());
  return merged;
}

// ---- "looking at Aerie right now" ----------------------------------------------
// Memory only: losing it on restart merely means one push might not be held back.
const activity = new Map<number, number>();
export function markActive(userId: number) { activity.set(userId, now()); }
export function isActive(userId: number) {
  const at = activity.get(userId);
  return at != null && now() - at < ACTIVE_MS;
}
export function clearActivity() { activity.clear(); }

// ---- intake ----------------------------------------------------------------------

/** Called for every notify(); returns why it was (not) queued for push. */
export function enqueuePush(event: NotifyEvent): AdmitReason {
  const category = (PUSH_CATEGORIES as readonly string[]).includes(event.category || '') ? event.category as PushCategory : null;
  const ctx = userContext(event.userId);
  if (!ctx) return 'bell_only';
  const at = now();
  const link = safeInternalLink(event.link);
  // Every finished job is news, though its title is always the same ("Music ready").
  // Failures keep the long window: an automatic one would repeat all day.
  const ownWork = category === 'jobs' && event.level === 'success';
  const duplicate = !!category && !!db.prepare(`SELECT 1 FROM push_outbox WHERE user_id=? AND title=? AND IFNULL(link,'')=?
    AND (?=0 OR IFNULL(body,'')=?) AND created_ms>? AND state IN ('pending','sent','suppressed') LIMIT 1`)
    .get(event.userId, event.title, link || '', ownWork ? 1 : 0, String(event.body || '').slice(0, 500), at - (ownWork ? COALESCE_MS : DEDUPE_MS));
  const reason = admitPush({
    userId: event.userId, category, prefs: getPushPrefs(event.userId), isAdmin: ctx.isAdmin,
    push: event.push, actorId: event.actorId, duplicate,
  });
  if (reason !== 'ok' || !category) return reason;
  const last = (db.prepare('SELECT MAX(created_ms) last FROM push_items WHERE user_id=? AND category=?').get(event.userId, category) as any)?.last;
  db.prepare(`INSERT INTO push_outbox (user_id,notification_id,category,title,body,link,created_ms,due_ms)
    VALUES (?,?,?,?,?,?,?,?)`).run(event.userId, event.id, category, String(event.title).slice(0, 200),
    String(event.body || '').slice(0, 500), link, at, initialDue(at, category, last == null ? undefined : Number(last)));
  if (category === 'account') flushUser(event.userId);
  return reason;
}

let hooked = false;
export function installPushHook() {
  if (hooked) return;
  hooked = true;
  onNotify(event => { enqueuePush(event); });
}

// ---- flush ------------------------------------------------------------------------

interface PushItemRow { seq: number; category: string; title: string; body: string; link: string | null; count: number; kind: string; created_ms: number }

export function flushUser(userId: number): PushItemRow[] {
  const at = now();
  // Already read in the bell (held overnight, for example): not news any more.
  db.prepare(`UPDATE push_outbox SET state='suppressed',reason='read' WHERE user_id=? AND state='pending' AND category<>'account'
    AND EXISTS (SELECT 1 FROM notifications n WHERE n.id=push_outbox.notification_id AND n.read=1)`).run(userId);
  const rows = db.prepare("SELECT * FROM push_outbox WHERE user_id=? AND state='pending' ORDER BY created_ms").all(userId) as any[];
  if (!rows.some(row => Number(row.due_ms) <= at)) return [];
  const ctx = userContext(userId);
  if (!ctx) {
    db.prepare("UPDATE push_outbox SET state='dropped',reason='user_unavailable' WHERE user_id=? AND state='pending'").run(userId);
    return [];
  }
  const prefs = getPushPrefs(userId);
  const pending: PendingPush[] = rows.map(row => ({
    id: Number(row.id), category: row.category, title: row.title, body: row.body || '', link: row.link,
    createdMs: Number(row.created_ms), dueMs: Number(row.due_ms), held: !!row.held,
  }));
  const sentToday = Number((db.prepare('SELECT COUNT(*) n FROM push_items WHERE user_id=? AND counts_toward_cap=1 AND created_ms>=?')
    .get(userId, localDayStart(at, prefs.timeZone)) as any)?.n || 0);
  const lastSentByCategory: Partial<Record<PushCategory, number>> = {};
  for (const row of db.prepare('SELECT category,MAX(created_ms) last FROM push_items WHERE user_id=? GROUP BY category').all(userId) as any[]) {
    lastSentByCategory[row.category as PushCategory] = Number(row.last);
  }
  const plan = planFlush({ now: at, prefs, lang: ctx.lang, active: ctx.active, pending, sentToday, lastSentByCategory });
  const created: PushItemRow[] = [];
  db.transaction(() => {
    for (const draft of plan.send) {
      const item = insertItem(userId, draft, at);
      created.push(item);
      const mark = db.prepare("UPDATE push_outbox SET state='sent',push_seq=? WHERE id=? AND state='pending'");
      for (const id of draft.sourceIds) mark.run(item.seq, id);
    }
    const setState = db.prepare("UPDATE push_outbox SET state=?,reason=? WHERE id=? AND state='pending'");
    for (const id of plan.suppressed) setState.run('suppressed', 'active', id);
    for (const id of plan.dropped) setState.run('dropped', 'interval', id);
    const hold = db.prepare("UPDATE push_outbox SET due_ms=?,held=1 WHERE id=? AND state='pending'");
    for (const group of plan.reschedule) for (const id of group.ids) hold.run(group.dueMs, id);
  })();
  for (const item of created) deliver(userId, item);
  return created;
}

function insertItem(userId: number, draft: Pick<PushDraft, 'category' | 'title' | 'body' | 'link' | 'count' | 'kind' | 'countsTowardCap'> | { category: string; title: string; body: string; link: string | null; count: number; kind: string; countsTowardCap: boolean }, at: number): PushItemRow {
  const info = db.prepare(`INSERT INTO push_items (user_id,category,title,body,link,count,kind,counts_toward_cap,created_ms)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(userId, draft.category, draft.title, draft.body, draft.link, draft.count, draft.kind,
    draft.countsTowardCap ? 1 : 0, at);
  return { seq: Number(info.lastInsertRowid), category: draft.category, title: draft.title, body: draft.body, link: draft.link, count: draft.count, kind: draft.kind, created_ms: at };
}

export function flushDue(): number {
  const users = db.prepare("SELECT DISTINCT user_id FROM push_outbox WHERE state='pending' AND due_ms<=?").all(now()) as any[];
  let sent = 0;
  for (const row of users) {
    try { sent += flushUser(Number(row.user_id)).length; } catch (error: any) { console.warn('[push] flush', row.user_id, String(error?.message || error).slice(0, 120)); }
  }
  return sent;
}

export function prunePush() {
  const at = now();
  db.prepare("DELETE FROM push_outbox WHERE (state<>'pending' AND created_ms<?) OR created_ms<?").run(at - 2 * DAY, at - 7 * DAY);
  db.prepare('DELETE FROM push_items WHERE created_ms<?').run(at - 7 * DAY);
}

// ---- delivery -----------------------------------------------------------------------

const publicItem = (item: PushItemRow) => ({
  seq: item.seq, category: item.category, title: item.title, body: item.body, link: item.link, count: item.count, ts: item.created_ms,
});

let vapid: VapidKeys | null = null;
export function vapidKeys(): VapidKeys {
  if (!vapid) vapid = loadOrCreateVapidKeys(config.dataDir);
  return vapid;
}
type WebPushSender = typeof sendWebPush;
let webPushSender: WebPushSender = sendWebPush;
export function setWebPushSender(sender: WebPushSender | null) { webPushSender = sender || sendWebPush; }

function deliver(userId: number, item: PushItemRow) {
  // Desktop app renderers (and any open tab) learn about it immediately; pollers on the next poll.
  try { emit(userId, { type: 'push', item: publicItem(item) }); } catch { /* best effort */ }
  const subs = db.prepare("SELECT * FROM push_devices WHERE user_id=? AND kind='webpush' AND endpoint IS NOT NULL").all(userId) as any[];
  for (const device of subs) {
    const subscription = { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } };
    void webPushSender(subscription, publicItem(item), vapidKeys()).then(result => {
      if (result === 'ok') db.prepare('UPDATE push_devices SET failures=0,cursor=MAX(cursor,?),last_seen_at=? WHERE id=?').run(item.seq, now(), device.id);
      else if (result === 'gone') db.prepare('DELETE FROM push_devices WHERE id=?').run(device.id);
      else db.prepare('UPDATE push_devices SET failures=failures+1 WHERE id=?').run(device.id);
      db.prepare('DELETE FROM push_devices WHERE id=? AND failures>=20').run(device.id);
    }).catch(() => { /* best effort */ });
  }
}

/** Test push: every channel of this user, exempt from policy but counted toward the cap. */
export function sendTestPush(userId: number): { item: ReturnType<typeof publicItem>; devices: number } {
  const ctx = userContext(userId);
  if (!ctx) throw new PushError('user_unavailable', 404);
  const text = testText(ctx.lang);
  const item = insertItem(userId, { category: 'test', title: text.title, body: text.body, link: '/settings?tab=notifications', count: 1, kind: 'single', countsTowardCap: true }, now());
  deliver(userId, item);
  const devices = Number((db.prepare('SELECT COUNT(*) n FROM push_devices WHERE user_id=?').get(userId) as any)?.n || 0);
  return { item: publicItem(item), devices };
}

// ---- devices --------------------------------------------------------------------------

const mapDevice = (row: any) => ({
  id: row.id, kind: row.kind, name: row.name, createdAt: Number(row.created_at),
  lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
});

const cleanName = (value: unknown, kind: string) => {
  const name = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return name || (kind === 'android' ? 'Android phone' : kind === 'desktop' ? 'Aerie desktop app' : 'Browser');
};

export function registerPushDevice(userId: number, input: any) {
  const kind = String(input?.kind || '') as PushDeviceKind;
  if (!PUSH_DEVICE_KINDS.includes(kind)) throw new PushError('invalid_device_kind');
  const at = now();
  const name = cleanName(input?.name, kind);
  if (input?.deviceId != null) {
    const row = db.prepare('SELECT * FROM push_devices WHERE id=? AND user_id=?').get(String(input.deviceId), userId) as any;
    if (!row) throw new PushError('device_removed', 410);
    db.prepare('UPDATE push_devices SET name=?,last_seen_at=? WHERE id=?').run(input?.name ? name : row.name, at, row.id);
    return { device: mapDevice({ ...row, name: input?.name ? name : row.name, last_seen_at: at }), cursor: Number(row.cursor) };
  }
  let subscription = null;
  if (kind === 'webpush') {
    subscription = validSubscription(input?.subscription);
    if (!subscription) throw new PushError('invalid_subscription');
  }
  // Start at "now": nothing that happened before registration is ever pushed.
  const floor = Number((db.prepare('SELECT MAX(seq) seq FROM push_items').get() as any)?.seq || 0);
  const id = 'pd_' + crypto.randomBytes(16).toString('base64url');
  db.transaction(() => {
    // One browser profile = one subscription; a re-subscribe (or another account in that profile) replaces it.
    if (subscription) db.prepare('DELETE FROM push_devices WHERE endpoint=?').run(subscription.endpoint);
    db.prepare(`INSERT INTO push_devices (id,user_id,kind,name,endpoint,p256dh,auth,floor_seq,cursor,created_at,last_seen_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, userId, kind, name, subscription?.endpoint ?? null, subscription?.keys.p256dh ?? null,
      subscription?.keys.auth ?? null, floor, floor, at, at);
    const extra = db.prepare('SELECT id FROM push_devices WHERE user_id=? ORDER BY IFNULL(last_seen_at,created_at) DESC LIMIT -1 OFFSET ?')
      .all(userId, MAX_DEVICES_PER_USER) as any[];
    for (const row of extra) db.prepare('DELETE FROM push_devices WHERE id=?').run(row.id);
  })();
  return { device: mapDevice({ id, kind, name, created_at: at, last_seen_at: at }), cursor: floor };
}

export function listPushDevices(userId: number) {
  return (db.prepare('SELECT * FROM push_devices WHERE user_id=? ORDER BY IFNULL(last_seen_at,created_at) DESC').all(userId) as any[]).map(mapDevice);
}

export function removePushDevice(userId: number, id: string) {
  return db.prepare('DELETE FROM push_devices WHERE id=? AND user_id=?').run(id, userId).changes > 0;
}

/** Cursor fetch used by the Android poller and the desktop app. */
export function fetchPush(userId: number, deviceId: string, rawSince: unknown) {
  const device = db.prepare('SELECT * FROM push_devices WHERE id=? AND user_id=?').get(deviceId, userId) as any;
  if (!device || device.kind === 'webpush') throw new PushError('device_removed', 410);
  try { flushUser(userId); } catch { /* the ticker retries */ }
  const parsed = Number(rawSince);
  const since = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : Number(device.cursor);
  const from = Math.max(since, Number(device.floor_seq));
  const at = now();
  const rows = db.prepare('SELECT * FROM push_items WHERE user_id=? AND seq>? AND created_ms>=? ORDER BY seq LIMIT ?')
    .all(userId, from, at - FETCH_WINDOW_MS, FETCH_LIMIT) as PushItemRow[];
  let cursor = rows.length ? Number(rows[rows.length - 1].seq) : from;
  if (rows.length < FETCH_LIMIT) {
    // Expired items past the window are skipped for good.
    const max = Number((db.prepare('SELECT MAX(seq) seq FROM push_items WHERE user_id=?').get(userId) as any)?.seq || 0);
    cursor = Math.max(cursor, max);
  }
  db.prepare('UPDATE push_devices SET cursor=?,last_seen_at=? WHERE id=?').run(cursor, at, device.id);
  return { items: rows.map(publicItem), cursor, pollAfterSec: POLL_AFTER_SEC };
}

// ---- ticker ---------------------------------------------------------------------------

let ticker: ReturnType<typeof setInterval> | null = null;
let pruneTicker: ReturnType<typeof setInterval> | null = null;
export function startPushTicker() {
  installPushHook();
  if (ticker) return;
  ticker = setInterval(() => { try { flushDue(); } catch { /* next tick */ } }, 30_000);
  pruneTicker = setInterval(() => { try { prunePush(); } catch { /* next tick */ } }, HOUR);
  ticker.unref?.(); pruneTicker.unref?.();
}
export function stopPushTicker() {
  if (ticker) clearInterval(ticker);
  if (pruneTicker) clearInterval(pruneTicker);
  ticker = pruneTicker = null;
}
