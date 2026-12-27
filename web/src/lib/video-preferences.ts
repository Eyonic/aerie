import { accountScopedStorageKey } from './account-storage';
import { PLAYBACK_QUALITY_IDS, type PlaybackQuality } from './video-playback-plan';

export type SubtitleMode = 'off' | 'foreign-only' | 'always';
export type SubtitleBackground = 'none' | 'black';
export type SubtitleEdge = 'none' | 'shadow' | 'outline';
export type SubtitleContrast = 'normal' | 'high';
export type AudioOutputPreference = 'auto' | 'stereo' | 'surround';

export type MediaTrackLike = {
  index?: number | string | null;
  lang?: unknown;
  language?: unknown;
  name?: unknown;
  label?: unknown;
  default?: unknown;
  forced?: unknown;
  /** Picture subtitle (PGS, DVD): only visible when the server draws it into the video. */
  image?: unknown;
};

export type TrackMatcher = {
  language: string;
  label: string;
  forced: boolean;
  /** The viewer took a picture subtitle although a text one in that language was there. */
  overText?: true;
};

export type SubtitleAppearance = {
  sizePct: number;
  background: SubtitleBackground;
  opacity: number;
  edge: SubtitleEdge;
  contrast: SubtitleContrast;
};

export type VideoPlaybackPreferences = {
  // v2: autoplay defaults ON. A v1 blob always carried `autoplayNextEpisode:false`
  // (the old default, saved alongside any other change), so only a v2 `false` is a choice.
  version: 2;
  audioLanguage: string;
  subtitleLanguage: string;
  subtitleMode: SubtitleMode;
  subtitleOffsetMs: number;
  subtitleAppearance: SubtitleAppearance;
  autoplayNextEpisode: boolean;
  quality: PlaybackQuality;
  audioOutput: AudioOutputPreference;
  manualAudio: TrackMatcher | null;
  manualSubtitle: TrackMatcher | null;
};

export type VideoChapter = {
  name: string;
  startSec: number;
  endSec?: number;
};

export const DEFAULT_VIDEO_PLAYBACK_PREFERENCES: VideoPlaybackPreferences = {
  version: 2,
  audioLanguage: '',
  subtitleLanguage: '',
  subtitleMode: 'foreign-only',
  subtitleOffsetMs: 0,
  subtitleAppearance: {
    sizePct: 100,
    background: 'black',
    opacity: 0.6,
    edge: 'shadow',
    contrast: 'normal',
  },
  autoplayNextEpisode: true,
  quality: 'auto',
  audioOutput: 'auto',
  manualAudio: null,
  manualSubtitle: null,
};

const STORAGE_NAMESPACE = 'aerie-video-playback-v1';
const MAX_CHAPTERS = 500;
const MAX_VIDEO_SECONDS = 48 * 60 * 60;
const PLAYBACK_QUALITY_SET = new Set<PlaybackQuality>(PLAYBACK_QUALITY_IDS);
export const AUTOPLAY_INACTIVITY_MS = 2 * 60 * 60 * 1000;

const LANGUAGE_ALIASES: Record<string, string> = {
  ara: 'ar', chi: 'zh', zho: 'zh', cze: 'cs', ces: 'cs', dan: 'da', dut: 'nl', nld: 'nl',
  eng: 'en', fin: 'fi', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', gre: 'el', ell: 'el',
  heb: 'he', hin: 'hi', ita: 'it', jpn: 'ja', kor: 'ko', nor: 'no', pol: 'pl', por: 'pt',
  rum: 'ro', ron: 'ro', rus: 'ru', spa: 'es', swe: 'sv', tur: 'tr', ukr: 'uk', vie: 'vi',
  bul: 'bg', est: 'et', hrv: 'hr', hun: 'hu', ind: 'id', lav: 'lv', lit: 'lt', slk: 'sk', slo: 'sk', slv: 'sl', srp: 'sr', tha: 'th',
};

function finiteNumber(value: unknown): number | null {
  const result = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(result) ? result : null;
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number, step?: number): number {
  const parsed = finiteNumber(value);
  if (parsed == null) return fallback;
  const bounded = Math.max(min, Math.min(max, parsed));
  return step ? Math.round(bounded / step) * step : bounded;
}

export function normalizeTrackLanguage(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase().replace(/_/g, '-') : '';
  if (!raw || raw === 'und' || raw === 'unknown') return '';
  const parts = raw.split('-').filter(Boolean);
  const language = LANGUAGE_ALIASES[parts[0]] || parts[0];
  return [language, ...parts.slice(1)].join('-').slice(0, 35);
}

function normalizeTrackLabel(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.toLowerCase()
    .replace(/\b(default|forced)\b/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 120);
}

function cleanMatcher(value: unknown): TrackMatcher | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Partial<TrackMatcher>;
  const language = normalizeTrackLanguage(raw.language);
  const label = normalizeTrackLabel(raw.label);
  if (!language && !label) return null;
  return { language, label, forced: raw.forced === true, ...(raw.overText === true ? { overText: true as const } : {}) };
}

export function matcherForTrack(track: MediaTrackLike): TrackMatcher | null {
  const language = normalizeTrackLanguage(track.lang ?? track.language);
  const label = normalizeTrackLabel(track.name ?? track.label);
  if (!language && !label) return null;
  return { language, label, forced: track.forced === true };
}

/** What to remember of a subtitle the viewer tapped. A picture one that was the only choice must not win from text in the next film. */
export function matcherForPickedSubtitle(track: MediaTrackLike, tracks: MediaTrackLike[]): TrackMatcher | null {
  const matcher = matcherForTrack(track);
  const overText = track.image === true && tracks.some(other => other.image !== true && trackLanguage(other) === trackLanguage(track));
  return matcher && overText ? { ...matcher, overText } : matcher;
}

/** Two tracks a saved preference cannot tell apart. Whichever of them the viewer picked is right. */
export function sameTrackLabel(a: MediaTrackLike | null | undefined, b: MediaTrackLike | null | undefined): boolean {
  return sameMatcher(a && matcherForTrack(a), b && matcherForTrack(b));
}

function sameMatcher(x: TrackMatcher | null | undefined, y: TrackMatcher | null | undefined): boolean {
  return !!x && !!y && x.language === y.language && x.label === y.label && x.forced === y.forced;
}

export function audioTrackDisplayLabel(track: MediaTrackLike & { channels?: unknown }, index: number): string {
  const base = String(track.name || track.label || track.lang || track.language || `Audio ${index + 1}`);
  const channels = Number(track.channels);
  if (!Number.isInteger(channels) || channels < 1 || channels > 32 || /\b(?:mono|stereo|[257]\.1|\d+\s*channels?)\b/i.test(base)) return base;
  const layout = channels === 1 ? 'Mono' : channels === 2 ? 'Stereo' : channels === 6 ? '5.1' : channels === 8 ? '7.1' : `${channels} channels`;
  return `${base} · ${layout}`;
}

function cleanAppearance(value: unknown): SubtitleAppearance {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Partial<SubtitleAppearance> : {};
  return {
    sizePct: boundedNumber(raw.sizePct, DEFAULT_VIDEO_PLAYBACK_PREFERENCES.subtitleAppearance.sizePct, 75, 175, 5),
    background: raw.background === 'none' ? 'none' : 'black',
    opacity: boundedNumber(raw.opacity, DEFAULT_VIDEO_PLAYBACK_PREFERENCES.subtitleAppearance.opacity, 0.2, 1, 0.05),
    edge: raw.edge === 'none' || raw.edge === 'outline' ? raw.edge : 'shadow',
    contrast: raw.contrast === 'high' ? 'high' : 'normal',
  };
}

export function parseVideoPlaybackPreferences(value: unknown): VideoPlaybackPreferences {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Partial<VideoPlaybackPreferences> : {};
  return {
    version: 2,
    audioLanguage: normalizeTrackLanguage(raw.audioLanguage),
    subtitleLanguage: normalizeTrackLanguage(raw.subtitleLanguage),
    subtitleMode: raw.subtitleMode === 'off' || raw.subtitleMode === 'always' ? raw.subtitleMode : 'foreign-only',
    subtitleOffsetMs: boundedNumber(raw.subtitleOffsetMs, 0, -10_000, 10_000, 100),
    subtitleAppearance: cleanAppearance(raw.subtitleAppearance),
    autoplayNextEpisode: !((raw.version as number) === 2 && raw.autoplayNextEpisode === false),
    quality: PLAYBACK_QUALITY_SET.has(raw.quality as PlaybackQuality) ? raw.quality as PlaybackQuality : 'auto',
    audioOutput: raw.audioOutput === 'stereo' || raw.audioOutput === 'surround' ? raw.audioOutput : 'auto',
    manualAudio: cleanMatcher(raw.manualAudio),
    manualSubtitle: cleanMatcher(raw.manualSubtitle),
  };
}

function browserStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; }
  catch { return null; }
}

export function videoPlaybackPreferencesKey(accountId: number, serverOrigin?: string): string {
  return accountScopedStorageKey(STORAGE_NAMESPACE, accountId, serverOrigin);
}

export function loadVideoPlaybackPreferences(
  accountId: number | null,
  storage: Storage | null = browserStorage(),
  serverOrigin?: string,
): VideoPlaybackPreferences {
  if (!accountId || !Number.isSafeInteger(accountId) || accountId < 1 || !storage) {
    return parseVideoPlaybackPreferences(null);
  }
  try {
    return parseVideoPlaybackPreferences(JSON.parse(storage.getItem(videoPlaybackPreferencesKey(accountId, serverOrigin)) || 'null'));
  } catch {
    return parseVideoPlaybackPreferences(null);
  }
}

export function saveVideoPlaybackPreferences(
  accountId: number | null,
  value: unknown,
  storage: Storage | null = browserStorage(),
  serverOrigin?: string,
): VideoPlaybackPreferences {
  const clean = parseVideoPlaybackPreferences(value);
  if (!accountId || !Number.isSafeInteger(accountId) || accountId < 1 || !storage) return clean;
  try { storage.setItem(videoPlaybackPreferencesKey(accountId, serverOrigin), JSON.stringify(clean)); } catch { /* storage unavailable/quota */ }
  return clean;
}

function trackLanguage(track: MediaTrackLike): string {
  return normalizeTrackLanguage(track.lang ?? track.language);
}

function trackLabel(track: MediaTrackLike): string {
  return normalizeTrackLabel(track.name ?? track.label);
}

function bestMatcherTrack<T extends MediaTrackLike>(tracks: T[], matcher: TrackMatcher | null): T | null {
  if (!matcher) return null;
  let best: { track: T; score: number } | null = null;
  for (const track of tracks) {
    const language = trackLanguage(track);
    const label = trackLabel(track);
    if (matcher.language && language !== matcher.language) continue;
    if (!matcher.language && matcher.label && label !== matcher.label) continue;
    let score = language && language === matcher.language ? 100 : 0;
    if (label && label === matcher.label) score += 30;
    if ((track.forced === true) === matcher.forced) score += 10;
    if (!best || score > best.score) best = { track, score };
  }
  return best?.track || null;
}

function tracksInLanguage<T extends MediaTrackLike>(tracks: T[], language: string): T[] {
  if (!language) return tracks;
  const exact = tracks.filter(track => trackLanguage(track) === language);
  if (exact.length) return exact;
  const base = language.split('-')[0];
  return tracks.filter(track => trackLanguage(track).split('-')[0] === base);
}

export function selectPreferredAudioTrack<T extends MediaTrackLike>(
  tracks: T[], preferences: VideoPlaybackPreferences,
): T | null {
  if (!tracks.length) return null;
  const manual = bestMatcherTrack(tracks, preferences.manualAudio);
  if (manual) return manual;
  const language = tracksInLanguage(tracks, preferences.audioLanguage);
  return language.find(track => track.default === true) || language[0]
    || tracks.find(track => track.default === true) || tracks[0];
}

function textFirst<T extends MediaTrackLike>(tracks: T[]): T[] {
  const text = tracks.filter(track => track.image !== true);
  return text.length ? text : tracks;
}

/** Stream index the server must draw into the picture, or null when the selected subtitle is text (or off). */
export function burnSubtitleIndex<T extends MediaTrackLike>(tracks: T[], selected: number | string | null): number | null {
  const track = selected == null ? undefined : tracks.find(candidate => candidate.index === selected);
  return track?.image === true && typeof track.index === 'number' ? track.index : null;
}

export function selectPreferredSubtitleTrack<T extends MediaTrackLike>(
  tracks: T[], preferences: VideoPlaybackPreferences,
): T | null {
  if (!tracks.length || preferences.subtitleMode === 'off') return null;
  const modeTracks = preferences.subtitleMode === 'foreign-only'
    ? tracks.filter(track => track.forced === true)
    : tracks;
  if (!modeTracks.length) return null;
  // The very track the viewer picked, also when it is a picture subtitle next to a text one.
  const picked = preferences.manualSubtitle;
  const exact = picked?.label ? modeTracks.find(track => (track.image !== true || picked.overText)
    && sameMatcher(matcherForTrack(track), picked)) : undefined;
  if (exact) return exact;
  // Forced lines belong to the spoken language when no subtitle language is chosen.
  const wanted = preferences.subtitleLanguage || (preferences.subtitleMode === 'foreign-only' ? preferences.audioLanguage : '');
  // Text beats pictures when both exist: it needs no re-encode and can be styled.
  const language = textFirst(wanted ? tracksInLanguage(modeTracks, wanted) : modeTracks);
  const manual = bestMatcherTrack(language, picked);
  if (manual) return manual;
  const full = preferences.subtitleMode === 'always' ? language.filter(track => track.forced !== true) : [];
  const usable = full.length ? full : language;
  if (usable.length) return usable.find(track => track.default === true) || usable[0];
  // The wanted language is not there. Take a likely one, never just the first of twenty (often Arabic).
  const others = textFirst(modeTracks.filter(track => preferences.subtitleMode !== 'always' || track.forced !== true));
  return others.find(track => !trackLanguage(track))
    || others.find(track => trackLanguage(track).split('-')[0] === 'en')
    || others.find(track => track.default === true) || null;
}

export function sanitizeVideoChapters(value: unknown, durationSec = 0): VideoChapter[] {
  const raw = Array.isArray(value) ? value : [];
  const chapters: VideoChapter[] = [];
  for (const entry of raw.slice(0, MAX_CHAPTERS * 2)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const start = finiteNumber(item.startSec) ?? finiteNumber(item.start);
    if (start == null || start < 0 || start > MAX_VIDEO_SECONDS) continue;
    const nameValue = item.name ?? item.title;
    const name = typeof nameValue === 'string' ? nameValue.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
    if (!name) continue;
    const endValue = finiteNumber(item.endSec) ?? finiteNumber(item.end);
    chapters.push({ name, startSec: Math.round(start * 1000) / 1000,
      ...(endValue != null && endValue > start && endValue <= MAX_VIDEO_SECONDS ? { endSec: Math.round(endValue * 1000) / 1000 } : {}) });
  }
  chapters.sort((a, b) => a.startSec - b.startSec);
  const unique = chapters.filter((chapter, index) => index === 0 || chapter.startSec > chapters[index - 1].startSec + 0.01).slice(0, MAX_CHAPTERS);
  return unique.map((chapter, index) => {
    const nextStart = unique[index + 1]?.startSec;
    const endSec = nextStart ?? chapter.endSec ?? (durationSec > chapter.startSec ? durationSec : undefined);
    return { ...chapter, ...(endSec != null && endSec > chapter.startSec ? { endSec } : {}) };
  });
}

export function activeVideoChapterIndex(chapters: VideoChapter[], currentSec: number): number {
  if (!chapters.length || !Number.isFinite(currentSec)) return -1;
  let current = -1;
  for (let index = 0; index < chapters.length; index++) {
    if (chapters[index].startSec > currentSec + 0.05) break;
    current = index;
  }
  return current;
}

export function autoplayNeedsInteraction(lastInteractionAt: number, now = Date.now()): boolean {
  return !Number.isFinite(lastInteractionAt) || !Number.isFinite(now)
    || now - lastInteractionAt >= AUTOPLAY_INACTIVITY_MS;
}
