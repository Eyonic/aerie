import type { MediaItem } from './model';

// Jellyfin normally returns episodes in order, but sorting again here keeps
// navigation deterministic for libraries with custom sort titles or specials.
export function orderEpisodes(items: MediaItem[]): MediaItem[] {
  const seen = new Set<string>();
  return items
    .map((item, position) => ({ item, position }))
    .filter(({ item }) => {
      if (item.type !== 'Episode' || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .sort((a, b) => {
      const season = (a.item.seasonNumber ?? Number.MAX_SAFE_INTEGER) - (b.item.seasonNumber ?? Number.MAX_SAFE_INTEGER);
      if (season) return season;
      const episode = (a.item.episodeNumber ?? Number.MAX_SAFE_INTEGER) - (b.item.episodeNumber ?? Number.MAX_SAFE_INTEGER);
      if (episode) return episode;
      return a.position - b.position;
    })
    .map(({ item }) => item);
}

export function episodeNeighbors(items: MediaItem[], currentId: string): { previous: MediaItem | null; next: MediaItem | null } {
  const ordered = orderEpisodes(items);
  const index = ordered.findIndex(item => item.id === currentId);
  if (index < 0) return { previous: null, next: null };
  return { previous: ordered[index - 1] || null, next: ordered[index + 1] || null };
}

export function episodeNumberLabel(item: MediaItem): string {
  if (item.seasonNumber == null || item.episodeNumber == null) return item.name;
  return `S${item.seasonNumber}E${item.episodeNumber} · ${item.name}`;
}

/** "5", or "5–6" for a multi-episode file; '' when Jellyfin has no number. */
export function episodeRange(item: MediaItem): string {
  if (item.episodeNumber == null) return '';
  const end = item.episodeNumberEnd;
  return end != null && end > item.episodeNumber ? `${item.episodeNumber}–${end}` : String(item.episodeNumber);
}

/** "S2E5" / "S2E5–E6"; '' when either number is missing. */
export function episodeCode(item: MediaItem): string {
  if (item.seasonNumber == null || item.episodeNumber == null) return '';
  return `S${item.seasonNumber}E${episodeRange(item).replace('–', '–E')}`;
}

export function episodeWatched(item: MediaItem): boolean {
  return item.played === true || (typeof item.progressPct === 'number' && item.progressPct >= 99) || item.playedPct === 100;
}

/** Where a deep-linked Episode/Season lands inside its series: season by id first, then by number. */
export function seasonForFocus(seasons: MediaItem[], focus: { seasonId?: string; seasonNumber?: number }): MediaItem | undefined {
  const byId = focus.seasonId ? seasons.find(season => season.id === focus.seasonId) : undefined;
  if (byId || focus.seasonNumber == null) return byId;
  // Jellyfin keeps a Season's own index in IndexNumber (mapped to episodeNumber).
  return seasons.find(season => season.type === 'Season' && (season.episodeNumber === focus.seasonNumber || season.seasonNumber === focus.seasonNumber));
}

/** Where the viewer is in a show: the furthest episode they started, or the first
 * unwatched one after it. Specials do not count. Null when all is watched. */
export function upNextEpisode(items: MediaItem[]): MediaItem | null {
  const ordered = orderEpisodes(items);
  const regular = ordered.filter(ep => ep.seasonNumber !== 0);
  const list = regular.length ? regular : ordered;
  const last = list.reduce((found, ep, i) => episodeWatched(ep) || (ep.progressPct || 0) > 0 ? i : found, 0);
  return list.slice(last).find(ep => !episodeWatched(ep)) || list.find(ep => !episodeWatched(ep)) || null;
}
