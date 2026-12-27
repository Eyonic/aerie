// What the audiobook library already holds, for the "In library" badges on the
// Requests page and for skipping owned books in weekly picks. Audiobookshelf
// alone undercounts: one item often holds a whole series ("Battle Mage Farmer"
// with "Book 001 - Domestication.m4b" … inside), so the folder and file names
// on the share count too, matched by title or by series + book number.
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import * as abs from './audiobookshelf.js';
import { authorsCompatible, mainTitleKey, titleKey } from './request-status.js';
import { COLLECTION, sameSeries, seriesName, seriesPosition, type SeriesPos } from '../lib/series-order.js';

export type Holding = { title: string; author?: string; series?: string };
type Entry = Holding & { pos: SeriesPos | null };
export type HoldingIndex = { titles: Map<string, Entry[]>; mains: Map<string, Entry[]>; numbers: Map<number, Entry[]>; size: number };

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

export function holdingIndex(holdings: Holding[]): HoldingIndex {
  const ix: HoldingIndex = { titles: new Map(), mains: new Map(), numbers: new Map(), size: holdings.length };
  for (const h of holdings) {
    const pos = (h.series ? seriesPosition(h.series) : null) || seriesPosition(h.title);
    const entry: Entry = { ...h, pos };
    const title = titleKey(h.title);
    if (title.length >= 3) push(ix.titles, title, entry);
    const main = mainTitleKey(h.title);
    if (main.length >= 3 && main !== title) push(ix.mains, main, entry);
    if (pos) push(ix.numbers, pos.n, entry);
  }
  return ix;
}

/**
 * Whether the library holds this listing: the same title (or main title before
 * a subtitle), or the same series and book number — always by a compatible
 * author. A numbered listing whose title is only the series name ("Dungeon
 * Crawler Carl, Book 7") needs its number: a "Dungeon Crawler Carl" folder may
 * hold books 1-6 only. Box sets and translations never match by number.
 */
export function holds(ix: HoldingIndex, want: { title: string; author?: string; language?: string }): boolean {
  const wantPos = seriesPosition(want.title);
  const strong = wantPos && !wantPos.weak ? wantPos : null;
  // A title match never crosses book numbers: "The Hunter's Code: Book 5" is not "… Book 12",
  // and an unnumbered listing (often book 1) is not a library copy of book 3.
  const sameBook = (e: Entry) => authorsCompatible(want.author, e.author)
    && (!e.pos || e.pos.weak || (strong ? e.pos.n === strong.n : e.pos.n <= 1 || !!wantPos));
  const ok = (list?: Entry[]) => !!list?.some(sameBook);
  const wantTitle = titleKey(want.title);
  const wantMain = mainTitleKey(want.title);
  const squash = (k: string) => seriesName(k).replace(/[^a-z0-9]/g, '');
  const usable = (k: string) => k.length >= 3 && /[a-z]/.test(k) && !(strong && squash(k) === strong.series.replace(/[^a-z0-9]/g, ''));
  if (usable(wantTitle) && (ok(ix.titles.get(wantTitle)) || ok(ix.mains.get(wantTitle)))) return true;
  if (!strong && wantMain !== wantTitle && usable(wantMain) && ok(ix.titles.get(wantMain))) return true;
  // Box sets ("Books 1-5", "1 - 100") and other-language editions only count by their own title;
  // a dramatized / full-cast edition is not the narrated one in the library.
  if (!wantPos || COLLECTION.test(want.title) || RANGE.test(want.title) || (want.language && !/^english$/i.test(want.language))) return false;
  const dramatized = DRAMATIZED.test(want.title);
  return !!ix.numbers.get(wantPos.n)?.some(e => e.pos && !(e.pos.weak && wantPos.weak) && sameSeries(e.pos.series, wantPos.series)
    && authorsCompatible(want.author, e.author) && DRAMATIZED.test(e.title) === dramatized);
}

const RANGE = /\b(\d{1,3})\s*[-–]\s*(\d{1,3})\b(?!\s*(?:k|kbps)\b)/i;
const DRAMATIZED = /\bdramati[sz]ed\b|\bfull[- ]cast\b|\bgraphic ?audio\b/i;
const AUDIO = /\.(m4b|m4a|mp3|flac|ogg|opus|aac|wma)$/i;
// A folder with this many audio files is one book in chapters, not books.
const MAX_BOOK_FILES = 30;
const BARE_NUMBER = /^\s*(?:book|bk|vol(?:ume)?|part)?\.?\s*\d{1,3}\s*$/i;

/** Folder and audio file names under the library root, each with the author found on its path. */
export async function scanLibraryFolders(root: string, authorOf: (rel: string) => string | undefined, maxDepth = 6): Promise<Holding[]> {
  const out: Holding[] = [];
  const walk = async (dir: string, rel: string[], depth: number) => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    const author = () => authorOf(rel.join('/')) || rel.join(' ');
    // "He Who Fights with Monsters/Book 05": a bare number belongs to its parent's name.
    const named = (name: string) => BARE_NUMBER.test(name) && rel.length ? `${rel[rel.length - 1]}, ${/^\d/.test(name.trim()) ? 'Book ' : ''}${name}` : name;
    const audio = entries.filter(e => e.isFile() && AUDIO.test(e.name));
    if (rel.length) out.push({ title: named(rel[rel.length - 1]), author: authorOf(rel.join('/')) || rel.slice(0, -1).join(' ') || undefined });
    // Loose files at the top are separate books however many there are.
    if (audio.length && (!rel.length || audio.length <= MAX_BOOK_FILES)) {
      for (const f of audio) out.push({ title: named(f.name.replace(AUDIO, '')), author: author() });
    }
    if (depth >= maxDepth) return;
    for (const e of entries) if (e.isDirectory() && !e.name.startsWith('.')) await walk(path.join(dir, e.name), [...rel, e.name], depth + 1);
  };
  await walk(root, [], 0);
  return out;
}

const REFRESH_MS = 10 * 60_000;
const RETRY_MS = 60_000;
let cached: { at: number; ix: HoldingIndex } | null = null;
let building: Promise<HoldingIndex> | null = null;

// What each source last answered: one that is briefly unreachable must not make owned books look missing.
let lastBooks: Awaited<ReturnType<typeof abs.allBooks>> = [];
let lastFolders: Holding[] = [];

async function build(): Promise<HoldingIndex> {
  const found = abs.configured() ? await abs.allBooks('book').catch(() => []) : [];
  const books = lastBooks = found.length ? found : lastBooks;
  // Folder → the ABS author, so file names inside get a real author to check against.
  const byFolder = new Map<string, string>();
  for (const b of books) {
    const rel = abs.bookFolder(b.id);
    if (rel && b.author) byFolder.set(rel.replace(/^\/+|\/+$/g, ''), b.author);
  }
  const authorOf = (rel: string) => {
    for (let p = rel; p; p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') { const a = byFolder.get(p); if (a) return a; }
    return undefined;
  };
  const scanned = await scanLibraryFolders(config.audiobooksDir, authorOf).catch(() => []);
  const folders = lastFolders = scanned.length ? scanned : lastFolders;
  // Books the background identifier recognised on Audible (score >= 90) count by their real title and series.
  let identified: Holding[] = [];
  // Loaded lazily: the identifier needs the database, which most importers of this module do not.
  try { identified = (await import('./book-identify.js')).identifiedHoldings(); } catch { /* table not there yet */ }
  return holdingIndex([...books.map(b => ({ title: b.title, author: b.author, series: b.series })), ...folders, ...identified]);
}

/** The current index: built on first use, then refreshed in the background every 10 minutes (after a minute while the book server has not answered yet). */
export async function libraryHoldings(): Promise<HoldingIndex> {
  const refresh = () => (building ||= build().then(ix => { cached = { at: Date.now() - (abs.configured() && !lastBooks.length ? REFRESH_MS - RETRY_MS : 0), ix }; return ix; }).finally(() => { building = null; }));
  if (!cached) return refresh();
  if (Date.now() - cached.at > REFRESH_MS) void refresh().catch(() => {});
  return cached.ix;
}
