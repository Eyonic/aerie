// The single family walking chat: text, photos, reactions and the server's own
// milestone lines (deduplicated by a unique key so an event is announced once).
import crypto from 'node:crypto';
import fs from 'node:fs';
import { db } from '../../lib/db.js';
import { cleanReaction } from './catalog.js';
import { imageFile, removeImage, storeImage } from './images.js';
import { clock, cleanText, ensureProfile, fail, levels, profile, userCards } from './store.js';

export const MAX_TEXT = 1000;
export const MAX_PER_HOUR = 60;
export const MAX_PAGE = 100;
export type ChatEvent = 'goal' | 'levelup' | 'achievement' | 'race_lead' | 'gift' | 'moment';

/** Inserts a system line once per `dedupKey`; false when it was already said. */
export function postSystemLine(event: ChatEvent, subjectUserId: number, text: string, meta: Record<string, unknown>, dedupKey: string, iso: string): boolean {
  return Number(db.prepare(`INSERT OR IGNORE INTO step_chat (kind,user_id,subject_user_id,text,meta,dedup_key,created_at) VALUES ('system',NULL,?,?,?,?,?)`)
    .run(subjectUserId, text, JSON.stringify({ event, userId: subjectUserId, ...meta }), dedupKey, iso).changes) > 0;
}

function serialize(rows: any[], meId: number) {
  if (!rows.length) return [];
  const cards = userCards();
  const levelByUser = levels();
  const marks = rows.map(() => '?').join(',');
  const reactions = new Map<number, Map<string, { count: number; mine: boolean }>>();
  for (const row of db.prepare(`SELECT message_id,user_id,emoji FROM step_chat_reactions WHERE message_id IN (${marks}) ORDER BY created_at`).all(...rows.map(row => row.id)) as any[]) {
    const perMessage = reactions.get(row.message_id) || new Map();
    const entry = perMessage.get(row.emoji) || { count: 0, mine: false };
    entry.count += 1; entry.mine = entry.mine || row.user_id === meId;
    perMessage.set(row.emoji, entry); reactions.set(row.message_id, perMessage);
  }
  return rows.map(row => {
    const card = row.user_id ? cards.get(row.user_id) : null;
    let meta: unknown = null;
    try { meta = row.meta ? JSON.parse(row.meta) : null; } catch { meta = null; }
    return {
      id: row.id as number, kind: row.kind as 'text' | 'image' | 'system',
      user: card ? { ...card, level: levelByUser.get(card.id) || 1 } : null,
      text: row.text || null, imageUrl: row.has_image ? `/api/steps/chat/${row.id}/image` : null, meta,
      createdAt: row.created_at as string,
      reactions: [...(reactions.get(row.id) || new Map())].map(([emoji, entry]) => ({ emoji, count: entry.count, mine: entry.mine })),
      mine: row.user_id === meId,
    };
  });
}

const positiveId = (value: unknown): number | null => {
  if (value === undefined || value === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id < 0) throw fail(400, 'invalid_cursor');
  return id;
};

export function list(meId: number, query: { after?: unknown; before?: unknown; limit?: unknown }) {
  const after = positiveId(query.after), before = positiveId(query.before);
  if (after !== null && before !== null) throw fail(400, 'invalid_cursor');
  const requested = query.limit === undefined || query.limit === '' ? 50 : Number(query.limit);
  if (!Number.isInteger(requested) || requested < 1) throw fail(400, 'invalid_limit');
  const limit = Math.min(MAX_PAGE, requested);
  // One extra row answers hasMore without a second query. `after` pages forward
  // (hasMore = newer remain); the default and `before` page backward (older remain).
  const rows = (after !== null
    ? db.prepare('SELECT * FROM step_chat WHERE id>? ORDER BY id ASC LIMIT ?').all(after, limit + 1)
    : db.prepare('SELECT * FROM step_chat WHERE id<? ORDER BY id DESC LIMIT ?').all(before ?? Number.MAX_SAFE_INTEGER, limit + 1)) as any[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  if (after === null) page.reverse();
  return { messages: serialize(page, meId), lastReadId: profile(meId).chatLastReadId, hasMore };
}

export const message = (meId: number, id: number) => serialize(db.prepare('SELECT * FROM step_chat WHERE id=?').all(id) as any[], meId)[0] || null;

export async function post(meId: number, body: any, file: { path: string } | undefined, now = new Date()) {
  const at = clock(now);
  const text = cleanText(body?.text, MAX_TEXT, 'invalid_text', { required: !file, multiline: true });
  const since = new Date(now.getTime() - 60 * 60_000).toISOString();
  const recent = Number((db.prepare('SELECT COUNT(*) AS n FROM step_chat WHERE user_id=? AND created_at>?').get(meId, since) as any).n);
  if (recent >= MAX_PER_HOUR) throw fail(429, 'chat_rate_limited');
  // The photo is fully processed BEFORE the row exists, so a polling client can
  // never see a message whose image is not there yet.
  const pending = file ? `pending-${crypto.randomUUID()}` : null;
  if (file) await storeImage('chat', pending!, file.path);
  const id = Number(db.prepare('INSERT INTO step_chat (kind,user_id,text,has_image,created_at) VALUES (?,?,?,?,?)')
    .run(file ? 'image' : 'text', meId, text, file ? 1 : 0, at.iso).lastInsertRowid);
  if (pending) {
    try { await fs.promises.rename(imageFile('chat', pending), imageFile('chat', id)); }
    catch (error) { db.prepare('DELETE FROM step_chat WHERE id=?').run(id); void removeImage('chat', pending); throw error; }
  }
  // Your own message is by definition read.
  markRead(meId, id, now);
  return message(meId, id)!;
}

function existing(id: unknown) {
  const row = Number.isInteger(Number(id)) ? db.prepare('SELECT * FROM step_chat WHERE id=?').get(Number(id)) as any : null;
  if (!row) throw fail(404, 'not_found');
  return row;
}

export function react(meId: number, id: unknown, rawEmoji: unknown, now = new Date()) {
  const emoji = cleanReaction(rawEmoji);
  if (!emoji) throw fail(400, 'invalid_emoji');
  const row = existing(id);
  const removed = Number(db.prepare('DELETE FROM step_chat_reactions WHERE message_id=? AND user_id=? AND emoji=?').run(row.id, meId, emoji).changes);
  if (!removed) db.prepare('INSERT INTO step_chat_reactions (message_id,user_id,emoji,created_at) VALUES (?,?,?,?)').run(row.id, meId, emoji, now.toISOString());
  return message(meId, row.id)!;
}

export function remove(me: { id: number; role?: string }, id: unknown) {
  const row = existing(id);
  if (row.user_id !== me.id && me.role !== 'admin') throw fail(403, 'forbidden');
  db.prepare('DELETE FROM step_chat WHERE id=?').run(row.id);
  if (row.has_image) void removeImage('chat', row.id);
  return { ok: true };
}

export function markRead(meId: number, rawId: unknown, now = new Date()) {
  if (!Number.isInteger(rawId) || (rawId as number) < 0) throw fail(400, 'invalid_last_read');
  const newest = Number((db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM step_chat').get() as any).id);
  ensureProfile(meId, now.toISOString());
  // Never moves backwards, never past the newest message.
  db.prepare('UPDATE step_profiles SET chat_last_read_id=MAX(chat_last_read_id,?) WHERE user_id=?').run(Math.min(rawId as number, newest), meId);
  return { ok: true, lastReadId: profile(meId).chatLastReadId };
}

export function unread(meId: number) {
  const lastRead = profile(meId).chatLastReadId;
  // Neither my own messages nor the server's lines about ME are news to me.
  const others = '((user_id IS NOT NULL AND user_id<>?) OR (user_id IS NULL AND COALESCE(subject_user_id,0)<>?))';
  const count = Number((db.prepare(`SELECT COUNT(*) AS n FROM step_chat WHERE id>? AND ${others}`).get(lastRead, meId, meId) as any).n);
  const last = count ? db.prepare(`SELECT * FROM step_chat WHERE id>? AND ${others} ORDER BY id DESC LIMIT 1`).get(lastRead, meId, meId) as any : null;
  return { count, last };
}

export function hasImage(id: unknown): number | null {
  const row = Number.isInteger(Number(id)) ? db.prepare('SELECT id,has_image FROM step_chat WHERE id=?').get(Number(id)) as any : null;
  return row?.has_image ? row.id : null;
}
export const imageIds = (): Set<string> => new Set((db.prepare('SELECT id FROM step_chat WHERE has_image=1').all() as any[]).map(row => String(row.id)));
