import { db } from '../lib/db.js';

export type ProgressMedia = 'video' | 'audio';

export interface ProgressRow {
  userId: number;
  itemId: string;
  media: ProgressMedia;
  positionTicks: number;
  durationTicks: number;
  played: boolean;
  seriesId?: string;
  updatedAt: string;
}

const MIN_TICKS = 5 * 1e7;

/** Credits make 95% of a film "seen", but 5% of a 20-hour book is a whole hour of
 * story: audio only counts as finished in its last two minutes. */
export function isFinished(media: ProgressMedia, positionTicks: number, durationTicks: number): boolean {
  if (!(durationTicks > 0)) return false;
  const left = durationTicks - positionTicks;
  return left <= (media === 'audio' ? Math.min(durationTicks * 0.05, 120 * 1e7) : durationTicks * 0.05);
}

function mapRow(row: any): ProgressRow {
  return {
    userId: row.user_id,
    itemId: row.item_id,
    media: row.media,
    positionTicks: row.position_ticks || 0,
    durationTicks: row.duration_ticks || 0,
    played: !!row.played,
    seriesId: row.series_id || undefined,
    updatedAt: row.updated_at,
  };
}

export function get(userId: number, itemId: string): ProgressRow | null {
  const row = db.prepare('SELECT * FROM playback_progress WHERE user_id=? AND item_id=?').get(userId, itemId) as any;
  return row ? mapRow(row) : null;
}

/** Remove a progress row after its upstream item is definitively gone. */
export function remove(userId: number, itemId: string): boolean {
  if (!itemId) return false;
  return db.prepare('DELETE FROM playback_progress WHERE user_id=? AND item_id=?')
    .run(userId, itemId).changes > 0;
}

/** Remove episode progress after Jellyfin confirms that the parent series is gone. */
export function removeSeries(userId: number, seriesId: string): number {
  if (!seriesId) return 0;
  return db.prepare('DELETE FROM playback_progress WHERE user_id=? AND series_id=?')
    .run(userId, seriesId).changes;
}

export function report(userId: number, itemId: string, media: ProgressMedia, positionTicks: number, durationTicks = 0, seriesId?: string) {
  if (!itemId) return;
  const pos = Math.max(0, Math.round(positionTicks || 0));
  const dur = Math.max(0, Math.round(durationTicks || 0));
  const existing = get(userId, itemId);
  if (pos < MIN_TICKS && !existing) return;
  const played = isFinished(media, pos, dur) ? 1 : 0;
  db.prepare(`
    INSERT INTO playback_progress (user_id, item_id, media, position_ticks, duration_ticks, played, series_id, updated_at)
    VALUES (?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(user_id, item_id) DO UPDATE SET
      media=excluded.media,
      position_ticks=excluded.position_ticks,
      -- A stored length the listener is already past belonged to one file of the book, not to the book.
      duration_ticks=CASE WHEN excluded.duration_ticks > 0 THEN excluded.duration_ticks
        WHEN excluded.media='audio' AND playback_progress.duration_ticks < excluded.position_ticks THEN 0
        ELSE playback_progress.duration_ticks END,
      played=excluded.played,
      series_id=COALESCE(excluded.series_id, playback_progress.series_id),
      updated_at=datetime('now')
  `).run(userId, itemId, media, pos, dur, played, seriesId || null);
}

/** Mark/unmark many items (every episode of a series or season) atomically. */
export function setPlayedMany(userId: number, media: ProgressMedia, played: boolean,
  items: { itemId: string; durationTicks?: number; seriesId?: string }[]) {
  db.transaction(() => {
    for (const item of items) setPlayed(userId, item.itemId, media, played, item.durationTicks || 0, item.seriesId);
  })();
}

export function setPlayed(userId: number, itemId: string, media: ProgressMedia, played: boolean, durationTicks = 0, seriesId?: string) {
  if (!itemId) return;
  const dur = Math.max(0, Math.round(durationTicks || 0));
  const current = get(userId, itemId);
  const pos = played ? (dur || current?.durationTicks || current?.positionTicks || 0) : 0;
  db.prepare(`
    INSERT INTO playback_progress (user_id, item_id, media, position_ticks, duration_ticks, played, series_id, updated_at)
    VALUES (?,?,?,?,?,?,?,datetime('now'))
    ON CONFLICT(user_id, item_id) DO UPDATE SET
      media=excluded.media,
      position_ticks=excluded.position_ticks,
      duration_ticks=CASE WHEN excluded.duration_ticks > 0 THEN excluded.duration_ticks ELSE playback_progress.duration_ticks END,
      played=excluded.played,
      series_id=COALESCE(excluded.series_id, playback_progress.series_id),
      updated_at=datetime('now')
  `).run(userId, itemId, media, pos, dur, played ? 1 : 0, seriesId || current?.seriesId || null);
}

/** Podcast episodes are saved as pod_<episode id>. Lists that look an id up as a book or a song must not get them. */
const EPISODE_PREFIX = 'pod_';

export function resume(userId: number, media: ProgressMedia, limit = 20, episodes = false): ProgressRow[] {
  const rows = db.prepare(`
    SELECT * FROM playback_progress
    WHERE user_id=? AND media=? AND played=0 AND position_ticks > ?
      AND (duration_ticks=0 OR media='audio' OR position_ticks < duration_ticks * 0.95)
      AND (substr(item_id, 1, 4) = ?) = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(userId, media, MIN_TICKS, EPISODE_PREFIX, episodes ? 1 : 0, limit) as any[];
  return rows.map(mapRow);
}

export function mapFor(userId: number, itemIds: string[]): Map<string, Pick<ProgressRow, 'positionTicks' | 'durationTicks' | 'played'>> {
  const ids = Array.from(new Set(itemIds.filter(Boolean)));
  const out = new Map<string, Pick<ProgressRow, 'positionTicks' | 'durationTicks' | 'played'>>();
  if (!ids.length) return out;
  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT item_id, position_ticks, duration_ticks, played
    FROM playback_progress
    WHERE user_id=? AND item_id IN (${placeholders})
  `).all(userId, ...ids) as any[];
  for (const row of rows) out.set(row.item_id, {
    positionTicks: row.position_ticks || 0,
    durationTicks: row.duration_ticks || 0,
    played: !!row.played,
  });
  return out;
}

export function seriesProgress(userId: number): { seriesId: string; updatedAt: string }[] {
  return db.prepare(`
    SELECT series_id seriesId, MAX(updated_at) updatedAt
    FROM playback_progress
    WHERE user_id=? AND media='video' AND series_id IS NOT NULL
    GROUP BY series_id
    ORDER BY updatedAt DESC
  `).all(userId) as any[];
}
