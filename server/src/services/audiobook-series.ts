// The Audiobooks page's series view: every library book grouped by its
// Audiobookshelf series, books in reading order, plus one "Standalone books"
// group. ABS series names are often folder names ("00 - THE BROKEN BOOKS",
// "Earth Release #2 #2"); they are tidied for display and grouping only.
import type { Book } from '../lib/model.js';
import { COLLECTION, sameSeries, seriesName, seriesPosition, type SeriesPos } from '../lib/series-order.js';
import { repairMojibake } from '../lib/text-repair.js';

export type SeriesBook = Book & { seriesNumber?: number };
export type SeriesGroup = { id: string; name: string; author?: string; bookCount: number; coverUrl?: string; books: SeriesBook[]; standalone?: boolean;
  /** When the series last got a book (ms). */
  updatedAt?: number };

/** "00 - The Broken Books" → "The Broken Books"; "Time Core #1" → "Time Core". */
export function displaySeriesName(input: string): string {
  const raw = repairMojibake(input);
  // Folder numbering: "00 - X", "03 X" (but not "1% Lifesteal" or "100th Run").
  // "Enchanter, Book #4" leaves a dangling ", Book".
  return raw.replace(/(\s*#\s*\d+(\.\d+)?)+\s*$/, '').replace(/(?<=\S)(?:[\s,:–-]*[,:–-]\s*(?:book|bk|vol(?:ume)?)\.?|\s*,)\s*$/i, '').replace(/^\d{1,3}(\s*[-–.]\s+|\s+(?=[A-Za-z"']))/, '').replace(/\s+/g, ' ').trim() || raw.trim();
}

const ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12 };

/** A novella between two books: "Series #7.1", "(Series, Book 7.1)" → 7.1. */
function betweenBooks(text: string, whole: number): number {
  const m = /(?:#|\b(?:book|bk|vol(?:ume)?)\.?)\s*(\d{1,3}\.\d{1,2})(?=\s*(?:[),\-–:]|$))/i.exec(text);
  return m && Math.floor(Number(m[1])) === whole ? Number(m[1]) : whole;
}

function numberOf(book: Book): number | undefined {
  const title = book.title || '';
  const fromSeries = book.series ? seriesPosition(book.series) : null;
  const fromTitle = seriesPosition(title);
  const explicit = fromTitle && !fromTitle.weak ? betweenBooks(title, fromTitle.n) : undefined;
  if (fromSeries && !fromSeries.weak) {
    const n = betweenBooks(book.series!, fromSeries.n);
    // "#0" is what a library fills in when it does not know; the title does.
    return n === 0 && explicit ? explicit : n;
  }
  if (explicit !== undefined) return explicit;
  // "02 Frozen Time Two", but not "12 Miles Below" or "1% Lifesteal": there the number is part of the name.
  const lead = /^(?:(0\d{1,2})\b|(\d{1,3})(?=\s*[-–._]\s*\D|\s+[A-Za-z"']))/.exec(title);
  const partOfName = () => { const name = seriesName(book.series || ''); return /collection$/.test(name) || name.startsWith(`${lead![2]} `); };
  if (lead && (lead[1] || (!fromTitle && !partOfName()))) return Number(lead[1] || lead[2]);
  if (fromTitle) return fromTitle.n;
  const glued = /\bbk(\d{1,3})\b/i.exec(title);
  if (glued) return Number(glued[1]);
  const roman = /\b(?:book|volume|vol\.?)\s+([ivx]+)\b/i.exec(title);
  return roman ? ROMAN[roman[1].toLowerCase()] : undefined;
}

const mostCommon = (values: (string | undefined)[]) => {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
};

/**
 * The series a book is filed under, or null. ABS joins several series into one
 * string ("Academy Life as an Archmage #1, Ardenth Academy"): the first counts.
 * A bare year ("2025") is a folder, not a series.
 */
export function primarySeries(raw?: string): string | null {
  let s = (raw || '').trim();
  if (!s) return null;
  const parts = s.split(/,\s+/);
  if (parts.length > 1 && /#\s*\d/.test(parts[0])) s = parts[0];
  if (/^\d{4}$/.test(displaySeriesName(s))) return null;
  // Credits filed as a series: "Adam Lance - foreword, Micky Carre, …".
  if (/\b(foreword|introduction|translator|translated|narrated|narrator|editor|afterword)\b/i.test(s)) return null;
  return s;
}

const titleCase = (key: string) => key.replace(/\b([a-z])/g, c => c.toUpperCase());

/** The series name as written in `source` ("(Battle Mage Farmer #9)" → "Battle Mage Farmer"). */
function originalName(source: string, key: string): string {
  const tokens = source.replace(/_/g, ' ').split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    for (let j = i + 1; j <= Math.min(tokens.length, i + 12); j++) {
      const candidate = tokens.slice(i, j).join(' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}'’!?]+$/gu, '');
      if (candidate && seriesName(candidate) === key) return candidate;
    }
  }
  return titleCase(key);
}

type Placement = { key: string; name: string; series: string; n?: number; weak: boolean };

/**
 * Where a book belongs. Audiobookshelf series metadata wins; without it the
 * title ("Culmination (Battle Mage Farmer #9)") and then the folder names
 * ("Backstreet Evolutionist, Book 2/…") are read. A bare trailing number
 * ("Healer's Way 9") is only a weak hint, accepted later when another book
 * shares that series.
 */
function placementOf(book: Book, folder?: string): Placement | null {
  const series = primarySeries(book.series);
  if (series) {
    const name = displaySeriesName(series);
    return { key: seriesName(name) || name.toLowerCase(), name, series, n: numberOf({ ...book, series }), weak: false };
  }
  const candidates: (SeriesPos & { source: string })[] = [];
  const fromTitle = seriesPosition(book.title || '');
  if (fromTitle) candidates.push({ ...fromTitle, source: book.title || '' });
  // Folder segments, deepest first (the book's own folder, then its parent).
  const segments = (folder || '').split('/').filter(Boolean).reverse();
  for (const segment of segments.slice(0, 3)) {
    const text = segment.replace(/_/g, ' ');
    const pos = seriesPosition(text);
    if (pos) candidates.push({ ...pos, source: text });
  }
  const strong = candidates.find(c => !c.weak);
  const pick = strong || candidates[0];
  if (!pick || pick.series.length < 3) return null;
  return { key: pick.series, name: originalName(pick.source, pick.series), series: pick.series, n: pick.n, weak: !strong };
}

const authorKey = (book: Book) => [...new Set(seriesName(book.author || '').split(' ').filter(t => t.length >= 3))].sort().join(' ');

function bookDedupKey(book: Book, placement?: Placement | null): string {
  const author = authorKey(book);
  // Not titleKey(): "Book 1" / "Book 2" must stay distinct here.
  const title = (book.title || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\[[^\]]*\]|\((?:un)?abridged\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
  return title ? `${title}|${author}|${placement?.key || ''}#${placement?.n ?? ''}` : '';
}

/**
 * One card per book: the same title + author at the same series position
 * (e.g. a re-imported copy) collapses, keeping the one with progress or the
 * longest audio.
 */
export function dedupeBooks<T>(items: T[], keyOf: (item: T) => string, bookOf: (item: T) => Book): T[] {
  const best = new Map<string, T>();
  const order: string[] = [];
  const score = (item: T) => { const b = bookOf(item); return (b.progressPct || 0) * 1e9 + (b.durationSec || 0); };
  for (const item of items) {
    const k = keyOf(item) || `#${bookOf(item).id}`;
    const current = best.get(k);
    if (current !== undefined) { if (score(item) > score(current)) best.set(k, item); continue; }
    best.set(k, item);
    order.push(k);
  }
  return order.map(k => best.get(k)!);
}

/** What the background identifier recognised a book as (services/book-identify.ts). */
export type KnownPlace = { series: string; n: number };
const placements = new Map<string, Placement | null>();
type Placed = { book: Book; placement: Placement | null };

function place(books: Book[], folderOf: (id: string) => string | undefined, knownOf: (id: string) => KnownPlace | undefined): Placed[] {
  const placed: Placed[] = books.map(book => {
    const folder = folderOf(book.id);
    // Every page of the list places the whole library: names are read once.
    const text = `${book.series || ''}\n${book.title}\n${folder || ''}`;
    let placement = placements.get(text);
    if (placement === undefined) {
      if (placements.size > 20_000) placements.clear();
      placements.set(text, placement = placementOf(book, folder));
    }
    if (!placement || placement.n !== undefined) return { book, placement };
    const known = knownOf(book.id);
    return { book, placement: known && sameSeries(seriesName(known.series), placement.key) ? { ...placement, n: known.n } : placement };
  });
  // The same recording filed twice under other titles ("Backyard Dungeon 6" and
  // "Backyard Dungeon 06"): same place in the series, same running time.
  const recording = ({ book, placement }: Placed) => {
    const minutes = Math.round((book.durationSec || 0) / 60);
    // Halves of one book can be equally long: "Part 1" and "Part 2" both stay.
    const part = /\b(?:part|pt|dis[ck]|cd)\.?\s*(\d+|one|two|three|four)\b|\b(\d+)\s*(?:of|\/)\s*\d+\b/i.exec(book.title || '');
    return placement?.n !== undefined && minutes >= 30 ? `${placement.key}#${placement.n}|${minutes}|${(part?.[1] || part?.[2] || '').toLowerCase()}` : '';
  };
  return dedupeBooks(dedupeBooks(placed, p => bookDedupKey(p.book, p.placement), p => p.book), recording, p => p.book);
}

/** The library as the series view counts it: one entry per book (see dedupeBooks), in the given order. */
export function dedupeLibrary(books: Book[], folderOf: (id: string) => string | undefined = () => undefined,
  knownOf: (id: string) => KnownPlace | undefined = () => undefined): Book[] {
  return place(books, folderOf, knownOf).map(p => p.book);
}

export function groupSeries(books: Book[], folderOf: (id: string) => string | undefined = () => undefined,
  knownOf: (id: string) => KnownPlace | undefined = () => undefined): SeriesGroup[] {
  const groups = new Map<string, { name: string; fromMetadata: boolean; books: SeriesBook[] }>();
  const standalone: SeriesBook[] = [];
  const weak: { book: Book; placement: Placement }[] = [];
  const add = (book: Book, placement: Placement, fromMetadata: boolean) => {
    const g = groups.get(placement.key) || { name: placement.name, fromMetadata, books: [] };
    // A metadata series name beats one reconstructed from a title.
    if (fromMetadata && !g.fromMetadata) { g.name = placement.name; g.fromMetadata = true; }
    g.books.push({ ...book, seriesNumber: placement.n });
    groups.set(placement.key, g);
  };
  const placed = place(books, folderOf, knownOf);
  for (const { book: b, placement } of placed) {
    if (!placement) { standalone.push(b); continue; }
    if (placement.weak) { weak.push({ book: b, placement }); continue; }
    add(b, placement, !!primarySeries(b.series));
  }
  // Book 1 is often just "Title", with only the sequels numbered ("Title 2"):
  // an unnumbered book by the same author whose whole title is a weak hint's
  // series is that series' first book. Keyed by series + author, so a bare
  // "Book 2" never pulls in another author's "Book".
  const baseKey = (series: string, book: Book) => `${series}|${authorKey(book)}`;
  const bases = new Map<string, SeriesBook>();
  for (const b of standalone) {
    const k = seriesName(b.title || '');
    if (k.length >= 4 && authorKey(b) && !/\d/.test(k)) bases.set(baseKey(k, b), b);
  }
  // The same, when that first book already sits in a metadata series under
  // another name ("Vampire Slayer Academy" in "Hunters of the Undead"):
  // its sequel "Vampire Slayer Academy 2" joins that series.
  const namedBases = new Map<string, Placement>();
  for (const { book: b, placement } of placed) {
    // "Progression Fantasy Collection" holds many series: a sequel's number means nothing there.
    if (!placement || placement.weak || /collection$/.test(placement.key)) continue;
    const k = seriesName(b.title || '');
    if (k.length >= 4 && authorKey(b) && !/\d/.test(k) && k !== placement.key) namedBases.set(baseKey(k, b), placement);
  }
  const claimed = new Set<SeriesBook>();
  // Weak hints join an existing series, or form one when ≥2 books agree or the
  // unnumbered first book is there.
  const rest = weak.filter(({ book, placement }) => {
    const named = (placement.n ?? 0) > 1 ? namedBases.get(baseKey(placement.key, book)) : undefined;
    if (!named || !groups.has(named.key)) return true;
    add(book, { ...named, n: placement.n, weak: false }, false);
    return false;
  });
  const weakCount = new Map<string, number>();
  for (const { placement } of rest) weakCount.set(placement.key, (weakCount.get(placement.key) || 0) + 1);
  for (const { book, placement } of rest) {
    const base = bases.get(baseKey(placement.key, book));
    if (base && !groups.has(placement.key) && (placement.n ?? 0) > 1 && !claimed.has(base)) {
      claimed.add(base);
      add(base, { ...placement, n: 1 }, false);
    }
    if (groups.has(placement.key) || (weakCount.get(placement.key) || 0) >= 2) add(book, placement, false);
    else standalone.push(book);
  }
  if (claimed.size) standalone.splice(0, standalone.length, ...standalone.filter(b => !claimed.has(b)));
  const byOrder = (a: SeriesBook, b: SeriesBook) =>
    (a.seriesNumber ?? 9999) - (b.seriesNumber ?? 9999) || a.title.localeCompare(b.title, undefined, { numeric: true });
  const out: SeriesGroup[] = [...groups.entries()].map(([k, g]) => {
    const author = mostCommon(g.books.sort(byOrder).map(b => b.author));
    // Folder-style names lead with the author: "William D. Arand - Selfless Hero Trilogy".
    const first = author?.split(/,|&/)[0].trim();
    const name = first && g.name.toLowerCase().startsWith(`${first.toLowerCase()} - `) ? g.name.slice(first.length + 3).trim() : g.name;
    // Sequels carry a number, the first book often just the series name: it is book 1, not the last one.
    if (g.books.some(b => (b.seriesNumber ?? 0) > 1) && !g.books.some(b => b.seriesNumber === 1)) {
      const named = g.books.filter(b => b.seriesNumber === undefined && seriesName(b.title) === seriesName(name)
        && !COLLECTION.test(b.title) && !/\b(series|saga)\s*$/i.test(b.title));
      if (named.length === 1) named[0].seriesNumber = 1;
    }
    const ordered = g.books.sort(byOrder);
    const updatedAt = Math.max(0, ...ordered.map(b => b.addedAt || 0)) || undefined;
    return { id: k.replace(/\s+/g, '-').slice(0, 120), name, author, bookCount: ordered.length, coverUrl: ordered[0]?.coverUrl, books: ordered, updatedAt };
  });
  if (standalone.length) {
    const ordered = standalone.sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true }));
    out.push({ id: 'standalone', name: 'Standalone books', bookCount: ordered.length, coverUrl: ordered[0]?.coverUrl, books: ordered, standalone: true });
  }
  return out;
}

export type SeriesSort = 'recent' | 'name' | 'books';
export function sortSeries(groups: SeriesGroup[], sort: SeriesSort): SeriesGroup[] {
  const name = (g: SeriesGroup) => g.name.toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/^[^a-z0-9]+/, '');
  const sorted = [...groups].filter(g => !g.standalone).sort(
    sort === 'recent' ? (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || name(a).localeCompare(name(b))
      : sort === 'books' ? (a, b) => b.bookCount - a.bookCount || name(a).localeCompare(name(b))
        : (a, b) => name(a).localeCompare(name(b), undefined, { numeric: true }));
  // Standalone books always come last.
  return [...sorted, ...groups.filter(g => g.standalone)];
}
