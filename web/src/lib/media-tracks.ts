export type SubtitleTrackPreference = {
  index: number | string;
  forced?: boolean;
  default?: boolean;
};

/** Respect the media server's explicit selection without guessing a language. */
export function preferredSubtitleIndex(tracks: SubtitleTrackPreference[]): number | string | null {
  return tracks.find(track => track.forced)?.index
    ?? tracks.find(track => track.default)?.index
    ?? null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', lrm: '', rlm: '' };

/** What a viewer should read of one cue: no style tags, no {\an8} position codes, and "&" instead of "&amp;". */
export function subtitleCueText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/&(#39|[a-z]+);/gi, (all, name: string) => name === '#39' ? "'" : ENTITIES[name.toLowerCase()] ?? all)
    .trim();
}
