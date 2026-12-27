import type { MediaItem } from './model';

/** Final position the video player hands to its opener when it closes. */
export interface PlaybackCloseProgress {
  itemId: string;
  positionTicks: number;
  runtimeTicks: number;
}

type ProgressFields = Pick<MediaItem, 'id' | 'positionTicks' | 'runtimeTicks' | 'progressPct' | 'playedPct' | 'played'>;

// Same 95% watched boundary as server/src/services/progress.ts.
const isCompleted = (positionTicks: number, runtimeTicks: number) => runtimeTicks > 0 && positionTicks >= runtimeTicks * 0.95;

/**
 * Pages keep the MediaItem objects they fetched when they mounted. Without
 * patching them, "Play" a second time hands the player the pre-playback
 * position, so it restarted at 0 and the reporter overwrote the saved position.
 */
export function withPlaybackProgress<T extends ProgressFields>(item: T, progress: PlaybackCloseProgress | null | undefined): T {
  if (!progress || item.id !== progress.itemId || !Number.isFinite(progress.positionTicks) || progress.positionTicks < 0) return item;
  const runtimeTicks = progress.runtimeTicks > 0 ? progress.runtimeTicks : Number(item.runtimeTicks || 0);
  const played = isCompleted(progress.positionTicks, runtimeTicks);
  const progressPct = played ? 100 : runtimeTicks > 0 ? Math.round((progress.positionTicks / runtimeTicks) * 100) : item.progressPct;
  return { ...item, positionTicks: progress.positionTicks, runtimeTicks: item.runtimeTicks || runtimeTicks || undefined, progressPct, playedPct: progressPct, played };
}

export function patchPlaybackProgress<T extends ProgressFields>(items: T[], progress: PlaybackCloseProgress | null | undefined): T[] {
  if (!progress || !items.some(item => item.id === progress.itemId)) return items;
  return items.map(item => withPlaybackProgress(item, progress));
}

/** Continue-watching rails: the just-closed title moves to the front, or leaves once finished. */
export function patchResumeRail<T extends ProgressFields>(items: T[], played: T | null | undefined, progress: PlaybackCloseProgress | null | undefined): T[] {
  if (!progress) return items;
  const source = items.find(item => item.id === progress.itemId) || (played?.id === progress.itemId ? played : null);
  if (!source) return items;
  const updated = withPlaybackProgress(source, progress);
  const rest = items.filter(item => item.id !== progress.itemId);
  return updated.played ? rest : [updated, ...rest];
}

/**
 * The position the opener passed may be stale (another device, an earlier play
 * in this page). Ask the server for the saved one before the first seek; a slow
 * or failing lookup falls back to the passed item so playback is never blocked.
 */
export async function freshResumeItem<T extends ProgressFields>(item: T, fetchItem: (id: string) => Promise<ProgressFields>, timeoutMs = 2500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const fresh = await Promise.race([
      fetchItem(item.id),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (!fresh || fresh.id !== item.id || typeof fresh.positionTicks !== 'number') return item;
    return { ...item, positionTicks: Number(fresh.positionTicks || 0), runtimeTicks: item.runtimeTicks || fresh.runtimeTicks, played: fresh.played };
  } catch {
    return item;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
