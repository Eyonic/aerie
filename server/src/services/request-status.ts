// Honest "my requests" statuses. A request is only "downloading" while that is
// plausible: once it shows up in the library it is available, and a request
// that produced nothing for days is reported as stalled instead of a bar that
// pulses forever.
import type { Book } from '../lib/model.js';
import { seriesPosition, type SeriesPos } from '../lib/series-order.js';

/** After this long without landing in the library a request is "stalled". */
export const STALE_REQUEST_MS = 3 * 86400_000;

export function isStale(createdAtMs: number | null | undefined, now = Date.now()): boolean {
  return Number.isFinite(createdAtMs) && createdAtMs! > 0 && now - createdAtMs! > STALE_REQUEST_MS;
}

/** sqlite `datetime('now')` (UTC, no zone) or ISO → ms. */
export function auditTime(ts: unknown): number | null {
  if (typeof ts !== 'string' || !ts) return null;
  const parsed = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(ts) ? ts : `${ts.replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** Title key: no brackets, release tags, "Book 3", "(Unabridged)" or marketing subtitle. */
export function titleKey(raw: string): string {
  let t = fold(raw || '')
    // Folder/track numbering: "09 - Culmination".
    .replace(/^\s*\d{1,3}\s*[-–.]\s+/, '')
    .replace(/\[[^\]]*\]|\([^)]*\)/g, ' ')
    .replace(/\b(unabridged|abridged|audiobook|book \d+|vol(ume)?\.? ?\d+)\b/g, ' ');
  // "Dragon Knight_ A Fantasy Adventure for Men", "Evolution A Fantasy LitRPG Adventure"
  t = t.replace(/[\s_:,-]+an? (?:[a-z'-]+ ){0,5}(?:litrpg|gamelit|adventure|novel|fantasy|thriller|romance|saga|harem|cultivation|progression)\b.*$/, ' ');
  return t.replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Main title before a ":" subtitle ("The Hero: Sword of Elathia, Book 2" → "the hero"). */
export function mainTitleKey(raw: string): string {
  const head = (raw || '').replace(/^\s*\d{1,3}\s*[-–.]\s+/, '').split(/:|_ | - /)[0];
  return titleKey(head);
}

const AUTHOR_STOP = new Set(['and', 'the', 'von', 'van', 'der', 'den', 'de', 'jr', 'sr', 'dr', 'mr', 'mrs', 'translator', 'narrator', 'editor']);
function authorTokens(raw?: string): Set<string> {
  return new Set(fold(raw || '').split(/[^a-z0-9]+/).filter(t => t.length >= 3 && !AUTHOR_STOP.has(t)));
}

/** Unknown on either side is compatible; otherwise a shared name token is required. */
export function authorsCompatible(a?: string, b?: string): boolean {
  const left = authorTokens(a), right = authorTokens(b);
  if (!left.size || !right.size) return true;
  for (const token of left) if (right.has(token)) return true;
  return false;
}

function positionOf(book: { title?: string; series?: string }): SeriesPos | null {
  const fromSeries = book.series ? seriesPosition(book.series) : null;
  if (fromSeries) return fromSeries;
  return seriesPosition(book.title || '');
}

function sameSeries(a: SeriesPos | null, b: SeriesPos | null): boolean {
  if (!a || !b || a.n !== b.n) return false;
  if (a.weak && b.weak) return false;
  return a.series === b.series || a.series.replace(/ series$/, '') === b.series.replace(/ series$/, '');
}

/** A track/sequence number before the title: "09 - Culmination", "Book 9: Culmination" → 9. */
export function leadingNumber(raw: string): number | undefined {
  const m = /^\s*(?:(?:book|bk|vol(?:ume)?|part)\.?\s*)?(\d{1,3})\s*[-–.:)]\s*(?=\p{L})/iu.exec(raw || '');
  return m ? Number(m[1]) : undefined;
}

/**
 * Distinctive enough to trust without the author: one long word
 * ("Culmination") or several words — not "Evolution" or "Awakening", which
 * half the LitRPG shelf is called.
 */
function distinctiveTitle(key: string): boolean {
  return key.includes(' ') ? key.length >= 8 : key.length >= 10;
}

/**
 * Bad library metadata (an ABS item "09 - Culmination" filed under the wrong
 * author): the author may differ only when the distinctive title matches
 * exactly AND the request's series number matches the book's (its series
 * metadata or its leading track number) — with no conflicting series name.
 */
function badMetadataMatch(wantTitle: string, wantPos: SeriesPos | null, book: Pick<Book, 'title' | 'series'>): boolean {
  if (!wantPos || wantPos.weak || !distinctiveTitle(wantTitle)) return false;
  const title = titleKey(book.title);
  if (title !== wantTitle && mainTitleKey(book.title) !== wantTitle) return false;
  const pos = positionOf(book);
  if (pos && !pos.weak && pos.series !== wantPos.series && pos.series.replace(/ series$/, '') !== wantPos.series.replace(/ series$/, '')) return false;
  const n = pos && !pos.weak ? pos.n : leadingNumber(book.title);
  return n === wantPos.n;
}

/**
 * The library book a request ended up as, or null. Matches the normalised
 * title (or main title before a subtitle), or the same series + number — both
 * gated on a compatible author so "Evolution" by one author is never another's.
 * Last resort: see badMetadataMatch.
 */
export function matchLibraryBook<T extends Pick<Book, 'title' | 'author' | 'series'>>(
  request: { title: string; author?: string }, books: readonly T[]): T | null {
  const wantTitle = titleKey(request.title);
  const wantMain = mainTitleKey(request.title);
  const wantPos = seriesPosition(request.title);
  let fallback: T | null = null;
  let mislabelled: T | null = null;
  for (const book of books) {
    if (!authorsCompatible(request.author, book.author)) {
      if (!mislabelled && badMetadataMatch(wantTitle, wantPos, book)) mislabelled = book;
      continue;
    }
    const title = titleKey(book.title);
    const main = mainTitleKey(book.title);
    if (wantTitle.length >= 3 && (title === wantTitle || main === wantTitle || title === wantMain)) return book;
    if (sameSeries(wantPos, positionOf(book))) fallback ||= book;
  }
  return fallback || mislabelled;
}

export type BookRequestStatus = 'available' | 'downloading' | 'stalled';
export function bookRequestStatus(inLibrary: boolean, createdAtMs: number | null, now = Date.now()): BookRequestStatus {
  if (inLibrary) return 'available';
  return isStale(createdAtMs, now) ? 'stalled' : 'downloading';
}

export type MusicRequestStatus = 'requested' | 'downloading' | 'available' | 'removed' | 'stalled';
/** Lidarr found nothing (no files, nothing queued) for days → stalled. */
export function musicRequestStatus(live: { status: string } | undefined, createdAtMs: number | null, now = Date.now()): MusicRequestStatus {
  if (!live) return 'removed';
  if (live.status === 'available' || live.status === 'downloading') return live.status;
  return isStale(createdAtMs, now) ? 'stalled' : 'requested';
}

// ---- "request ready" notification bookkeeping (pure) ----
export type ReadySource = 'media' | 'music' | 'books';

export type ReadyItem = { key: string; userId: number; title: string; body: string; link: string };
export type ReadyState = { sources: Partial<Record<ReadySource | 'media_wide', true>>; keys: string[] };

/**
 * Pure step: which items to notify now, given what was already notified. A
 * source seen for the first time only seeds the state.
 */
export function selectNewlyReady(state: ReadyState, source: ReadySource, ready: ReadyItem[]): { notify: ReadyItem[]; state: ReadyState } {
  const known = new Set(state.keys);
  const fresh = ready.filter(item => !known.has(item.key));
  const seeded = !!state.sources[source];
  const keys = [...state.keys, ...fresh.map(item => item.key)];
  return { notify: seeded ? fresh : [], state: { sources: { ...state.sources, [source]: true }, keys } };
}

