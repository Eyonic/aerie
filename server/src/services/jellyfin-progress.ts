import type { MediaItem } from '../lib/model.js';
import * as jellyfin from './jellyfin.js';
import * as progress from './progress.js';
import { cached, forget } from './media-cache.js';

// playback_progress is shared with Audiobookshelf (media='audio', UUID / `li_…`
// ids). Jellyfin answers a definitive 404 for those, so only ids in Jellyfin's
// own 32-hex shape may ever be looked up or reconciled here — otherwise opening
// the Music page would wipe every audiobook resume position.
export function isJellyfinItemId(itemId: unknown): itemId is string {
  return typeof itemId === 'string' && /^[a-f0-9]{32}$/i.test(itemId);
}

/**
 * Resolve an item referenced by Aerie progress. Temporary Jellyfin failures are
 * hidden from continue-watching lists, but only a definitive 404 deletes state.
 */
export async function progressItem(userId: number, itemId: string): Promise<MediaItem | null> {
  if (!isJellyfinItemId(itemId)) return null;
  // Continue-watching rows read Aerie's copy of the item (refreshed after 10 minutes);
  // a background refresh that finds the item deleted drops the copy and the progress.
  const key = `item:${itemId}`;
  try {
    return await cached(key, 10 * 60_000, () => jellyfin.itemDetail(itemId), error => {
      if (reconcileMissingItem(error, userId, itemId)) forget(key);
    });
  } catch (error) {
    reconcileMissingItem(error, userId, itemId);
    return null;
  }
}

export function reconcileMissingItem(error: unknown, userId: number, itemId: string): boolean {
  if (!isJellyfinItemId(itemId) || !jellyfin.isJellyfinNotFound(error)) return false;
  progress.remove(userId, itemId);
  return true;
}

export function reconcileMissingSeries(error: unknown, userId: number, seriesId: string): boolean {
  if (!jellyfin.isJellyfinNotFound(error)) return false;
  progress.removeSeries(userId, seriesId);
  return true;
}
