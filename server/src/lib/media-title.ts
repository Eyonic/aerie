// Titles Jellyfin could not match keep the name of the downloaded folder:
// "Interstellar (2014) [1080p] [WEBRip] [YTS.MX]". Only names that carry such
// a release mark are touched; every other title stays exactly as it is.
const VIDEO_MARK = /\b(?:480|720|1080|2160)p\b|\b(?:web-?rip|web-?dl|blu-?ray|b[dr]rip|dvd-?rip|hdtv|x26[45]|h\.?26[45]|hevc|yts(?:\.\w+)?|remux)\b/i;
const MUSIC_MARK = /\b(?:FLAC|[Ff]lac|EAC|APE|[Ll]ossless|MP3|mp3|320 ?kbps)\b/;
const VIDEO_EXTRA = /^(?:repack|proper|extended rip|\d\.\d|aac.*|10-?bit)$/i;
const MUSIC_EXTRA = /^(?:cd|web|vinyl|lp)$/i;

export function cleanTitle<T extends string | null | undefined>(raw: T, type: string): T {
  if (!raw || !['Movie', 'Series', 'MusicAlbum'].includes(type)) return raw;
  const music = type === 'MusicAlbum';
  const mark = music ? MUSIC_MARK : VIDEO_MARK;
  const groups = /\s*[[(]([^\])]*)[\])]/g;
  const inGroup = [...raw.matchAll(groups)].some(m => mark.test(m[1]));
  const atEnd = music && /[\s\]](?:FLAC|[Ff]lac|APE|MP3|mp3)$/.test(raw);
  if (!inGroup && !atEnd) return raw;
  let title = raw.replace(groups, (whole, inside: string) => mark.test(inside) || (music ? MUSIC_EXTRA : VIDEO_EXTRA).test(inside.trim()) ? ' ' : whole);
  if (music) title = title.replace(/\s+(?:FLAC|[Ff]lac|APE|MP3|mp3)$/, '');
  title = title.replace(/(?:\s*[[(](?:19|20)\d{2}[\])])+[\s-]*$/, '').replace(/\s*-\s*$/, '').replace(/\s+/g, ' ').trim();
  return (title || raw) as T;
}
