// Moments: 24-hour photo stories. Expired rows and files are purged lazily on
// every list (the scheduler does not run in private-canary mode) and hourly.
import crypto from 'node:crypto';
import { db } from '../../lib/db.js';
import { cleanReaction } from './catalog.js';
import { postSystemLine, imageIds as chatImageIds } from './chat.js';
import { removeImage, storeImage, sweepOrphans } from './images.js';
import { sync } from './rewards.js';
import { clock, cleanText, dayRows, fail, grant, levelOf, startOfLocalDay, streakOf, userCards } from './store.js';

export const MOMENT_TTL_MS = 24 * 60 * 60_000;
export const MAX_MOMENTS_PER_DAY = 20;
export const MAX_CAPTION = 200;
const STICKERS = ['steps', 'streak', 'level'] as const;

export function purgeExpired(now = new Date()): number {
  const expired = db.prepare('SELECT id FROM step_moments WHERE expires_at<=?').all(now.toISOString()) as any[];
  for (const row of expired) {
    db.prepare('DELETE FROM step_moments WHERE id=?').run(row.id); // views + reactions cascade
    void removeImage('moments', row.id);
  }
  return expired.length;
}

/** Scheduler task: expiry plus files whose rows vanished with a deleted account. */
export async function purgeTask(now = new Date()) {
  const expired = purgeExpired(now);
  const live = new Set<string>((db.prepare('SELECT id FROM step_moments').all() as any[]).map(row => row.id));
  const orphans = await sweepOrphans('moments', live) + await sweepOrphans('chat', chatImageIds());
  return { expired, orphans };
}

function serialize(rows: any[], meId: number) {
  if (!rows.length) return [];
  const marks = rows.map(() => '?').join(','), ids = rows.map(row => row.id);
  const cards = userCards();
  const views = new Map<string, number[]>();
  for (const row of db.prepare(`SELECT moment_id,user_id FROM step_moment_views WHERE moment_id IN (${marks}) ORDER BY viewed_at`).all(...ids) as any[]) {
    views.set(row.moment_id, [...(views.get(row.moment_id) || []), row.user_id]);
  }
  const reactions = new Map<string, Map<string, { count: number; mine: boolean }>>();
  for (const row of db.prepare(`SELECT moment_id,user_id,emoji FROM step_moment_reactions WHERE moment_id IN (${marks}) ORDER BY created_at`).all(...ids) as any[]) {
    const perMoment = reactions.get(row.moment_id) || new Map();
    const entry = perMoment.get(row.emoji) || { count: 0, mine: false };
    entry.count += 1; entry.mine = entry.mine || row.user_id === meId;
    perMoment.set(row.emoji, entry); reactions.set(row.moment_id, perMoment);
  }
  return rows.map(row => {
    const mine = row.user_id === meId;
    const seenBy = views.get(row.id) || [];
    return {
      id: row.id as string, userId: row.user_id as number, imageUrl: `/api/steps/moments/${row.id}/image`, caption: row.caption || null,
      sticker: row.sticker_kind ? { kind: row.sticker_kind as string, value: row.sticker_value as number } : null,
      createdAt: row.created_at as string, expiresAt: row.expires_at as string, seen: mine || seenBy.includes(meId), mine,
      // Who looked is the author's business only.
      views: mine ? seenBy.length : 0,
      viewers: mine ? seenBy.map(id => ({ id, displayName: cards.get(id)?.displayName || 'Someone' })) : [],
      reactions: [...(reactions.get(row.id) || new Map())].map(([emoji, entry]) => ({ emoji, count: entry.count, mine: entry.mine })),
    };
  });
}

function live(id: unknown, now: Date) {
  const row = typeof id === 'string' ? db.prepare(`SELECT m.* FROM step_moments m JOIN users u ON u.id=m.user_id AND u.disabled_at IS NULL
    WHERE m.id=? AND m.expires_at>?`).get(id, now.toISOString()) as any : null;
  if (!row) throw fail(404, 'not_found');
  return row;
}
export const liveImageId = (id: unknown, now = new Date()): string => live(id, now).id;

export function list(meId: number, now = new Date()) {
  purgeExpired(now);
  const rows = db.prepare(`SELECT m.* FROM step_moments m JOIN users u ON u.id=m.user_id AND u.disabled_at IS NULL
    WHERE m.expires_at>? ORDER BY m.created_at, m.id`).all(now.toISOString()) as any[];
  const cards = userCards(true);
  const groups = new Map<number, ReturnType<typeof serialize>>();
  for (const moment of serialize(rows, meId)) groups.set(moment.userId, [...(groups.get(moment.userId) || []), moment]);
  const users = [...groups].filter(([id]) => cards.has(id)).map(([id, moments]) => ({ user: cards.get(id)!, moments, allSeen: moments.every(moment => moment.seen) }));
  const newest = (entry: typeof users[number]) => entry.moments[entry.moments.length - 1].createdAt;
  // Mine first, then stories with something unseen, newest activity first.
  users.sort((a, b) => Number(b.user.id === meId) - Number(a.user.id === meId) || Number(a.allSeen) - Number(b.allSeen) || newest(b).localeCompare(newest(a)));
  return { users };
}

export async function create(meId: number, body: any, file: { path: string } | undefined, now = new Date()) {
  const at = clock(now);
  if (!file) throw fail(400, 'no_file');
  const caption = cleanText(body?.caption, MAX_CAPTION, 'invalid_caption');
  const kind = body?.sticker === undefined || body?.sticker === '' || body?.sticker === 'none' ? null : body.sticker;
  if (kind !== null && !STICKERS.includes(kind)) throw fail(400, 'invalid_sticker');
  // Counted in the ledger, so deleting a Moment does not hand the slot back.
  const dayStart = startOfLocalDay(at.today, at.zone).toISOString();
  const posted = Number((db.prepare("SELECT COUNT(*) AS n FROM step_events WHERE user_id=? AND kind='moment' AND created_at>=?").get(meId, dayStart) as any).n);
  if (posted >= MAX_MOMENTS_PER_DAY) throw fail(429, 'moment_limit');
  const value = kind === 'steps' ? dayRows(meId, at.today, at.today)[0]?.steps || 0 : kind === 'streak' ? streakOf(meId, at.today).current : kind === 'level' ? levelOf(meId).level : null;
  const id = `mo_${crypto.randomUUID()}`;
  await storeImage('moments', id, file.path); // the row appears only once its image exists
  db.transaction(() => {
    db.prepare('INSERT INTO step_moments (id,user_id,caption,sticker_kind,sticker_value,day,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, meId, caption, kind, value, at.today, at.iso, new Date(now.getTime() + MOMENT_TTL_MS).toISOString());
    grant(meId, 'moment', id, 0, 0, at.iso);
  })();
  if (posted === 0) {
    const name = userCards().get(meId)?.displayName || 'Someone';
    postSystemLine('moment', meId, `${name} shared a Moment 📸`, { momentId: id }, `moment:${meId}:${at.today}`, at.iso);
  }
  sync(meId, now);
  return serialize([db.prepare('SELECT * FROM step_moments WHERE id=?').get(id)], meId)[0];
}

export function view(meId: number, id: unknown, now = new Date()) {
  const row = live(id, now);
  if (row.user_id !== meId) db.prepare('INSERT OR IGNORE INTO step_moment_views (moment_id,user_id,viewed_at) VALUES (?,?,?)').run(row.id, meId, now.toISOString());
  return { ok: true };
}

export function react(meId: number, id: unknown, rawEmoji: unknown, now = new Date()) {
  const emoji = cleanReaction(rawEmoji);
  if (!emoji) throw fail(400, 'invalid_emoji');
  const row = live(id, now);
  const removed = Number(db.prepare('DELETE FROM step_moment_reactions WHERE moment_id=? AND user_id=? AND emoji=?').run(row.id, meId, emoji).changes);
  if (!removed) db.prepare('INSERT INTO step_moment_reactions (moment_id,user_id,emoji,created_at) VALUES (?,?,?,?)').run(row.id, meId, emoji, now.toISOString());
  return serialize([row], meId)[0];
}

export function remove(meId: number, id: unknown) {
  const row = typeof id === 'string' ? db.prepare('SELECT id,user_id FROM step_moments WHERE id=?').get(id) as any : null;
  if (!row) throw fail(404, 'not_found');
  if (row.user_id !== meId) throw fail(403, 'forbidden');
  db.prepare('DELETE FROM step_moments WHERE id=?').run(row.id);
  void removeImage('moments', row.id);
  return { ok: true };
}
