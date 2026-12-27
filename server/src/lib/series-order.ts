// Reading a book's place in its series from how ABB and Audiobookshelf write
// titles. Shared by the weekly audiobook picks (series order) and the
// Audiobooks page's series view.
import { repairMojibake } from './text-repair.js';

// Apostrophes vanish rather than split a word: "Healer's Way" and "Healers Way" are one series.
const key = (s: string) => s.toLowerCase().replace(/['’‘`´]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

const WORD_NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };
const NUM = '(\\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)';
const toNumber = (v: string) => /^\d+$/.test(v) ? Number(v) : WORD_NUMBERS[v.toLowerCase()] ?? NaN;
export const seriesName = (s: string) => key(s).replace(/^the /, '').replace(/ (series|saga)$/, '').trim();

// "Books 1-12", "Complete Series", box sets: several books in one upload.
export const COLLECTION = /\b(books?|volumes?|vol\.?|libros?)\s*\d+\s*(?:[-–&,]|and)\s*\d+|\b(complete series|box ?set|omnibus|collection|trilogy|duology|quadrilogy|tetralogy)\b/i;
/** Two series keys name the same series ("battle mage farmer" / "battle mage farmer litrpg"). */
export const sameSeries = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 8 && (a.includes(b) || b.includes(a)));

export type SeriesPos = { series: string; n: number; weak?: boolean };
/**
 * "Culmination (Battle Mage Farmer #9)", "This Inevitable Ruin: Dungeon Crawler
 * Carl, Book 7", "A Hero's Return, Book Two", "Time Core #1" → series + number.
 * A bare trailing number ("Enchanter 7") is only a weak hint.
 */
export function seriesPosition(raw: string): SeriesPos | null {
  const clean = raw.replace(/\((?:un)?abridged\)/gi, ' ').replace(/\s+/g, ' ').trim();
  const strong = (series: string, n: number): SeriesPos | null => {
    const name = seriesName(series);
    // "Book 2 - Way of the Wolf" → not a series called "book".
    if (/^(?:books?|bk|vol(?:ume)?s?|parts?|chapters?|episodes?|ep|season|disc|cd)$/.test(name)) return null;
    return name && Number.isFinite(n) && n >= 0 ? { series: name, n } : null;
  };
  // "Title (Series #9)" / "Title (Series, Book 3)"
  let m = /\(([^()]*?)\s*#\s*(\d{1,3})(?:\.\d+)?\s*\)/.exec(clean);
  if (m && strong(m[1], Number(m[2]))) return strong(m[1], Number(m[2]));
  m = new RegExp(`\\(([^()]*?)[,:]?\\s+(?:book|bk|vol(?:ume)?|part)\\.?\\s+${NUM}\\s*\\)`, 'i').exec(clean);
  if (m && strong(m[1], toNumber(m[2]))) return strong(m[1], toNumber(m[2]));
  // "Battle Mage Farmer [05] Transformation"
  m = /^(.*?)\s*\[(\d{1,3})\]/.exec(clean);
  if (m && strong(m[1], Number(m[2]))) return strong(m[1], Number(m[2]));
  // Release tags in brackets, and trailing "(chapterized)"/"(retail)"-style notes, are not the title.
  const t = clean.replace(/\[[^\]]*\]/g, ' ').replace(/(\s*\((?![^)]*(#|\bbook\b|\bvol))[^)]*\))+\s*$/i, '').replace(/\s+/g, ' ').trim();
  // "Series, Book 2" / "Title: Series, Book 7" / "Series Book Two - Title"
  m = new RegExp(`^(.*?)[\\s,:(\\-–]*\\b(?:book|bk|vol(?:ume)?|part)\\.?\\s+${NUM}\\b`, 'i').exec(t);
  if (m) {
    const before = m[1].includes(':') ? m[1].slice(m[1].lastIndexOf(':') + 1) : m[1];
    const hit = strong(before.replace(/^.* - /, ''), toNumber(m[2]));
    if (hit) return hit;
  }
  // Light-novel volumes: "Mushoku Tensei - Redundant Reincarnation v03"
  m = /^(.*?)\s+v(\d{1,3})\b/i.exec(t);
  if (m && strong(m[1].replace(/^.* - /, (x: string) => x), Number(m[2]))) return strong(m[1], Number(m[2]));
  // "Series #2" / "Title: Series #2"
  m = /^(.*?)\s*#\s*(\d{1,3})\b/.exec(t);
  if (m) {
    const before = m[1].includes(':') ? m[1].slice(m[1].lastIndexOf(':') + 1) : m[1];
    const hit = strong(before.replace(/^.* - /, ''), Number(m[2]));
    if (hit) return hit;
  }
  // "Author - Series 03 - Title" / "Dungeon Explorers 3 - Subtitle": a numbered part between dashes.
  const parts = t.split(/\s+[-–]\s+/);
  if (parts.length > 1) {
    for (const part of parts) {
      const pm = /^(.*[a-z].*?)\s+(\d{1,3})$/i.exec(part.trim());
      if (pm && Number(pm[2]) < 200 && strong(pm[1], Number(pm[2]))) return strong(pm[1], Number(pm[2]));
    }
  }
  // "Enchanter 7" / "Enchanter 7: A Fantasy Adventure" — weaker, a title can end in a number.
  m = /^(.*[a-z].*?)\s+(\d{1,2})(?:\s*:.*)?$/i.exec(t);
  if (m && seriesName(m[1]).length >= 4) return { series: seriesName(m[1]), n: Number(m[2]), weak: true };
  return null;
}


const ROLE_WORDS = 'translator|translated by|narrator|narrated by|read by|editor|edited by|foreword|introduction|illustrator|afterword|contributor|adaptation|adapter';
const ROLE_ONLY = new RegExp(`^(?:${ROLE_WORDS})s?$`, 'i');
const ROLE_SUFFIX = new RegExp(`\\s*(?:[-–(]\\s*)?\\b(?:${ROLE_WORDS})s?\\)?\\s*$`, 'i');

/**
 * Author credit as a reader expects it: "Jane Doe - Translator - translator" →
 * "Jane Doe"; "Book 1 Parallax" (a title filed as the author) → undefined;
 * duplicate names dropped; mis-decoded UTF-8 repaired.
 */
export function cleanAuthor(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const text = repairMojibake(String(raw)).replace(/\s+/g, ' ').trim();
  if (!text || /^(?:book|bk|vol(?:ume)?|part)\.?\s*\d+\b/i.test(text)) return undefined;
  const names: string[] = [];
  const seen = new Set<string>();
  for (let part of text.split(/\s*[,;]\s*|\s+[-–]\s+/)) {
    part = part.replace(/\(\s*\)/g, '').trim();
    for (let i = 0; i < 3 && ROLE_SUFFIX.test(part) && !ROLE_ONLY.test(part); i++) part = part.replace(ROLE_SUFFIX, '').trim();
    if (!part || ROLE_ONLY.test(part) || /^(?:unknown|various|n\/a)$/i.test(part)) continue;
    const k = key(part);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    names.push(part);
  }
  return names.length ? names.join(', ') : undefined;
}
