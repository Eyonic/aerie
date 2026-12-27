// Aerie's own audiobook catalogue. Every AudioBook Bay listing Aerie sees —
// the RSS feed (polled), site search results and the seeker index — is kept in
// abb_books, so the Requests page can browse/sort by category and keeps working
// (minus new uploads) when the site or its feed is down. Info hashes are
// resolved in the background, so even requests survive an outage.
import { db, getSetting, setSetting } from '../lib/db.js';
import * as abb from './audiobookbay.js';
import type { AbbBook, AbbDetail } from './audiobookbay.js';
import { COLLECTION, cleanAuthor, sameSeries, seriesName, seriesPosition } from '../lib/series-order.js';

// Traffic to AudioBook Bay is kept to what one person browsing it would cause:
// the feed's first page about once an hour, and a few post pages (to learn new
// books' torrents) spaced well apart. The seeker index is on the LAN.
const FEED_INTERVAL_MS = 60 * 60_000;
const INDEX_INTERVAL_MS = 24 * 60 * 60_000;
const BACKFILL_PAGES = 2;           // the very first sync also reads page 2
const HASHES_PER_RUN = 3;           // post pages opened per hourly run
const MAX_HASH_TRIES = 3;
const LIVE_SEARCH_MS = 12_000;

const KEY_FEED_OK = 'abb.feedSyncedAt';
const KEY_FEED_TRIED = 'abb.feedTriedAt';
const KEY_BACKFILLED = 'abb.backfilled';
const KEY_INDEX_OK = 'abb.indexSyncedAt';

/** Spacing between requests to the site: a person reading, not a crawler (tests set it to 0). */
export const catalogTuning = { pauseMs: 20_000, jitterMs: 20_000 };
const humanPause = () => pause(catalogTuning.pauseMs + Math.random() * catalogTuning.jitterMs);
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

/** Lowercase words only: the key both search and dedupe use. */
export function titleKey(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// Categories are AudioBook Bay's own list (its /audio-books/type/ pages),
// stored lowercase. The feed's <category> also carries free-form post tags
// ("prequel", series names), so anything outside the list is not a category.
const CATEGORIES = new Set([
  '(post)apocalyptic', 'action', 'adventure', 'anthology', 'art', 'autobiography & biographies', 'bestsellers', 'business',
  'children', 'classic', 'computer', 'contemporary', 'crime', 'detective', 'doctor who', 'documentary', 'education', 'fantasy',
  'full cast', 'general fiction', 'historical fiction', 'history', 'horror', 'humor', 'lgbt', 'lecture', 'libertarian',
  'light novel', 'litrpg', 'literature', 'military', 'misc. non-fiction', 'mystery', 'novel', 'paranormal', 'plays & theater',
  'poetry', 'political', 'radio productions', 'romance', 'sci-fi', 'science', 'self-help', 'short story', 'spiritual & religious',
  'sport & recreation', 'suspense', 'teen & young adult', 'thriller', 'true crime', 'tutorial', 'westerns', 'zombies',
]);
const CATEGORY_ALIASES: Record<string, string> = {
  'light-novel': 'light novel', 'science fiction': 'sci-fi', scifi: 'sci-fi', 'post-apocalyptic': '(post)apocalyptic',
  gay: 'lgbt', lesbian: 'lgbt', 'computer & technology': 'computer',
};
export function normCategory(raw: string): string | null {
  const c = raw.toLowerCase().replace(/\s+/g, ' ').trim();
  const name = CATEGORY_ALIASES[c] || c;
  return CATEGORIES.has(name) ? name : null;
}

// ---- storage ----

const upsertStmt = () => db.prepare(`
  INSERT INTO abb_books (id, title, title_key, author, narrator, cover_url, language, format, bitrate, size, summary,
    posted_at, info_hash, trackers, source, first_seen, last_seen)
  VALUES (@id, @title, @titleKey, @author, @narrator, @coverUrl, @language, @format, @bitrate, @size, @summary,
    @postedAt, @infoHash, @trackers, @source, @now, @now)
  ON CONFLICT(id) DO UPDATE SET
    title = excluded.title, title_key = excluded.title_key,
    author = COALESCE(excluded.author, author), narrator = COALESCE(excluded.narrator, narrator),
    cover_url = COALESCE(excluded.cover_url, cover_url), language = COALESCE(excluded.language, language),
    format = COALESCE(excluded.format, format), bitrate = COALESCE(excluded.bitrate, bitrate),
    size = COALESCE(excluded.size, size), summary = COALESCE(excluded.summary, summary),
    posted_at = COALESCE(posted_at, excluded.posted_at), info_hash = COALESCE(info_hash, excluded.info_hash),
    trackers = COALESCE(trackers, excluded.trackers),
    source = CASE WHEN source = 'index' THEN excluded.source ELSE source END,
    last_seen = excluded.last_seen`);

/** Adds or refreshes listings (with their categories). Returns how many were new. */
export function store(items: AbbBook[]): number {
  if (!items.length) return 0;
  const upsert = upsertStmt();
  const exists = db.prepare('SELECT 1 FROM abb_books WHERE id=?');
  const hashOwner = db.prepare('SELECT id FROM abb_books WHERE info_hash=? AND id<>? LIMIT 1');
  const addCat = db.prepare('INSERT OR IGNORE INTO abb_book_categories (book_id, category) VALUES (?,?)');
  let added = 0;
  db.transaction(() => {
    const now = nowIso();
    for (const b of items) {
      if (!b.id || !b.title) continue;
      // An index row for a torrent the catalogue already knows by its post only adds its genres.
      const owner = b.source === 'index' && b.infoHash ? hashOwner.get(b.infoHash, b.id) as { id: string } | undefined : undefined;
      if (owner) {
        for (const raw of b.categories || []) { const c = normCategory(raw); if (c) addCat.run(owner.id, c); }
        continue;
      }
      if (!exists.get(b.id)) added++;
      upsert.run({
        id: b.id, title: b.title.slice(0, 500), titleKey: titleKey(b.title), author: b.author?.slice(0, 300) || null,
        narrator: b.narrator?.slice(0, 300) || null, coverUrl: b.coverUrl || null, language: b.language || null,
        format: b.format || null, bitrate: b.bitrate || null, size: b.size || null, summary: b.summary || null,
        postedAt: b.postedAt || null, infoHash: b.infoHash || null,
        trackers: b.trackers?.length ? JSON.stringify(b.trackers.slice(0, 12)) : null, source: b.source, now,
      });
      for (const raw of b.categories || []) {
        const c = normCategory(raw);
        if (c) addCat.run(b.id, c);
      }
    }
  })();
  return added;
}

/** Records a post's resolved torrent; an index duplicate of it is folded in. */
function storeHash(id: string, d: AbbDetail) {
  db.transaction(() => {
    db.prepare('UPDATE abb_books SET info_hash=?, trackers=?, size=COALESCE(size, ?) WHERE id=?')
      .run(d.infoHash, d.trackers.length ? JSON.stringify(d.trackers.slice(0, 12)) : null, d.size || null, id);
    const dup = `hash-${d.infoHash}`;
    if (dup !== id) {
      db.prepare('INSERT OR IGNORE INTO abb_book_categories (book_id, category) SELECT ?, category FROM abb_book_categories WHERE book_id=?').run(id, dup);
      db.prepare('DELETE FROM abb_books WHERE id=?').run(dup);
    }
  })();
}

type Row = {
  id: string; title: string; author: string | null; narrator: string | null; cover_url: string | null; language: string | null;
  format: string | null; bitrate: string | null; size: string | null; summary: string | null; posted_at: string | null;
  info_hash: string | null; trackers: string | null; source: AbbBook['source']; first_seen: string;
};

function toBooks(rows: Row[]): AbbBook[] {
  if (!rows.length) return [];
  const cats = new Map<string, string[]>();
  const q = db.prepare(`SELECT book_id, category FROM abb_book_categories WHERE book_id IN (${rows.map(() => '?').join(',')}) ORDER BY category`);
  for (const c of q.all(...rows.map(r => r.id)) as { book_id: string; category: string }[]) {
    const list = cats.get(c.book_id) || [];
    list.push(c.category);
    cats.set(c.book_id, list);
  }
  return rows.map(r => ({
    id: r.id, title: r.title, author: r.author || undefined, narrator: r.narrator || undefined,
    link: r.id.startsWith('hash-') ? '' : abb.postUrl(r.id), coverUrl: r.cover_url || undefined,
    categories: cats.get(r.id) || [], language: r.language || undefined, format: r.format || undefined,
    bitrate: r.bitrate || undefined, size: r.size || undefined, postedAt: r.posted_at || r.first_seen,
    summary: r.summary || undefined, source: r.source,
  }));
}

export type BrowseSort = 'new' | 'title' | 'author';
export type BrowseQuery = { category?: string; language?: string; q?: string; sort?: BrowseSort; offset?: number; limit?: number };

function where(opts: { category?: string; language?: string; q?: string }) {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (opts.category) {
    clauses.push('EXISTS (SELECT 1 FROM abb_book_categories c WHERE c.book_id = b.id AND c.category = ?)');
    args.push(opts.category.toLowerCase());
  }
  if (opts.language) {
    // Index rows carry no language; nearly all of ABB is English.
    if (opts.language.toLowerCase() === 'english') clauses.push("(b.language IS NULL OR b.language = 'English' COLLATE NOCASE)");
    else { clauses.push('b.language = ? COLLATE NOCASE'); args.push(opts.language); }
  }
  for (const word of titleKey(opts.q || '').split(' ').filter(Boolean).slice(0, 6)) {
    const like = `%${word.replace(/[%_]/g, '')}%`;
    clauses.push("(b.title_key LIKE ? OR lower(COALESCE(b.author, '')) LIKE ? OR lower(COALESCE(b.narrator, '')) LIKE ?)");
    args.push(like, like, like);
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', args };
}

const ORDER: Record<BrowseSort, string> = {
  new: 'b.posted_at IS NULL, b.posted_at DESC, b.first_seen DESC, b.title_key',
  title: 'b.title_key ASC',
  author: "b.author IS NULL, lower(b.author) ASC, b.title_key ASC",
};

export async function browse(opts: BrowseQuery) {
  const limit = Math.min(Math.max(Number(opts.limit) || 48, 1), 96);
  const offset = Math.min(Math.max(Number(opts.offset) || 0, 0), 100_000);
  const sort: BrowseSort = opts.sort && opts.sort in ORDER ? opts.sort : 'new';
  const w = where(opts);
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM abb_books b ${w.sql}`).get(...w.args) as any).n as number;
  const rows = db.prepare(`SELECT b.* FROM abb_books b ${w.sql} ORDER BY ${ORDER[sort]} LIMIT ? OFFSET ?`).all(...w.args, limit, offset) as Row[];
  // Category counts follow the language/search filter, not the chosen category.
  const facetWhere = where({ language: opts.language, q: opts.q });
  const categories = db.prepare(`
    SELECT c.category AS name, COUNT(*) AS count FROM abb_book_categories c JOIN abb_books b ON b.id = c.book_id
    ${facetWhere.sql} GROUP BY c.category ORDER BY count DESC LIMIT 60`).all(...facetWhere.args) as { name: string; count: number }[];
  const languages = db.prepare(`
    SELECT COALESCE(language, 'English') AS name, COUNT(*) AS count FROM abb_books GROUP BY COALESCE(language, 'English') ORDER BY count DESC LIMIT 12`)
    .all() as { name: string; count: number }[];
  return { items: await abb.withLibrary(toBooks(rows)), total, offset, limit, sort, categories, languages, ...syncInfo() };
}

/** Newest listings (the "new uploads" rail). */
export async function latest(limit = 48): Promise<AbbBook[]> {
  await ensureSynced();
  return (await browse({ sort: 'new', limit })).items;
}

/** Live site search when reachable (results are kept), merged with the catalogue. */
export async function search(query: string): Promise<AbbBook[]> {
  const q = query.trim().slice(0, 120);
  if (!q) return [];
  let live: AbbBook[] = [];
  try {
    let timer: NodeJS.Timeout | undefined;
    live = await Promise.race([
      abb.siteSearch(q),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), LIVE_SEARCH_MS); }),
    ]).finally(() => clearTimeout(timer));
    store(live);
  } catch { /* site unreachable: the catalogue answers alone */ }
  const local = (await browse({ q, sort: 'new', limit: 48 })).items;
  const seen = new Set(live.map(b => b.id));
  const merged = [...live, ...local.filter(b => !seen.has(b.id))].slice(0, 60);
  return abb.withLibrary(merged.map(b => ({ ...b, inLibrary: undefined })));
}

/** The torrent behind a listing: live post when possible, else what the catalogue resolved earlier. */
export async function detail(id: string): Promise<AbbDetail> {
  const row = db.prepare('SELECT info_hash, trackers, size, title FROM abb_books WHERE id=?').get(id) as any;
  const stored = (): AbbDetail | null => row?.info_hash ? {
    infoHash: row.info_hash, trackers: safeList(row.trackers).length ? safeList(row.trackers) : abb.DEFAULT_TRACKERS,
    size: row.size || undefined, title: row.title || undefined,
  } : null;
  const hashId = /^hash-([0-9a-f]{40})$/.exec(id);
  if (hashId) return stored() || { infoHash: hashId[1], trackers: abb.DEFAULT_TRACKERS };
  try {
    const d = await abb.fetchDetail(id);
    if (row) storeHash(id, d);
    return d;
  } catch (e: any) {
    const fallback = stored();
    if (fallback && e?.status !== 404) return fallback;
    throw e;
  }
}

function safeList(json: string | null): string[] {
  try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.filter(t => typeof t === 'string') : []; } catch { return []; }
}

// ---- sync ----

function syncInfo() {
  const feedOk = Date.parse(getSetting(KEY_FEED_OK, '')) || 0;
  const count = (db.prepare('SELECT COUNT(*) AS n FROM abb_books').get() as any).n as number;
  const tried = Date.parse(getSetting(KEY_FEED_TRIED, '')) || 0;
  return {
    catalogSize: count,
    updatedAt: feedOk ? new Date(feedOk).toISOString() : undefined,
    /** When the feed was last tried (successfully or not). */
    checkedAt: tried ? new Date(tried).toISOString() : undefined,
    /** The most recent feed check succeeded, and recently. */
    live: !!feedOk && feedOk >= tried && Date.now() - feedOk < 2 * FEED_INTERVAL_MS + 5 * 60_000,
  };
}

let running: Promise<boolean> | null = null;
let hashing: Promise<void> | null = null;

/**
 * One sync pass: feed (backfill once), the index daily, then new torrents'
 * hashes. `hashesInBackground` lets a page visit wait only for the listings.
 */
export async function syncCatalog(opts: { force?: boolean; hashesInBackground?: boolean } = {}): Promise<void> {
  if (!running) running = doSync(!!opts.force).finally(() => { running = null; });
  const fedNew = await running;
  if (!fedNew && !opts.force) return;
  if (!hashing) hashing = resolveHashes().catch(e => console.warn('[audiobook catalog] hashes:', (e as Error).message)).finally(() => { hashing = null; });
  if (!opts.hashesInBackground) await hashing;
}

async function doSync(force: boolean): Promise<boolean> {
  let polled = false;
  const now = Date.now();
  const triedAt = Date.parse(getSetting(KEY_FEED_TRIED, '')) || 0;
  if (force || now - triedAt >= FEED_INTERVAL_MS - 60_000) {
    setSetting(KEY_FEED_TRIED, nowIso());
    const pages = getSetting(KEY_BACKFILLED, '') ? 1 : BACKFILL_PAGES;
    let got = 0;
    for (let page = 1; page <= pages; page++) {
      try {
        const items = await abb.feedPage(page);
        store(items);
        got += items.length;
      } catch { if (page === 1) break; }
      if (page < pages) await humanPause();
    }
    if (got) {
      setSetting(KEY_FEED_OK, nowIso());
      if (pages === BACKFILL_PAGES) setSetting(KEY_BACKFILLED, nowIso());
      polled = true;
    }
  }
  const indexAt = Date.parse(getSetting(KEY_INDEX_OK, '')) || 0;
  if (abb.indexConfigured() && (force || now - indexAt >= INDEX_INTERVAL_MS)) {
    try {
      store(await abb.indexAll());
      setSetting(KEY_INDEX_OK, nowIso());
    } catch (e) { console.warn('[audiobook catalog] index sync failed:', (e as Error).message); }
  }
  return polled;
}

/** Resolve info hashes for listings that only have a post id, newest first. */
async function resolveHashes() {
  const rows = db.prepare(`
    SELECT id FROM abb_books WHERE info_hash IS NULL AND id NOT LIKE 'hash-%' AND hash_tries < ?
    ORDER BY posted_at IS NULL, posted_at DESC, first_seen DESC LIMIT ?`).all(MAX_HASH_TRIES, HASHES_PER_RUN) as { id: string }[];
  let failures = 0;
  for (const { id } of rows) {
    try {
      storeHash(id, await abb.fetchDetail(id));
      failures = 0;
    } catch (e: any) {
      db.prepare('UPDATE abb_books SET hash_tries = hash_tries + 1 WHERE id=?').run(id);
      // The site is down, not this post: stop and retry next run.
      if (e?.status !== 404 && ++failures >= 3) break;
    }
    await humanPause();
  }
}

/** A changed AudioBook Bay setting (address, proxy, index): check the feed now, not in up to an hour. */
export function checkSoon() {
  setSetting(KEY_FEED_TRIED, '');
  setSetting(KEY_INDEX_OK, '');
  void syncCatalog({ hashesInBackground: true }).catch(() => {});
}

/** First visit on an empty catalogue waits for a sync; later visits refresh in the background. */
export async function ensureSynced() {
  const empty = !(db.prepare('SELECT 1 FROM abb_books LIMIT 1').get());
  if (empty) { await syncCatalog({ hashesInBackground: true }).catch(() => {}); return; }
  void syncCatalog({ hashesInBackground: true }).catch(() => {});
}

export async function status(): Promise<{ online: boolean; live: boolean; requests: boolean; catalogSize: number; updatedAt?: string }> {
  await ensureSynced();
  const info = syncInfo();
  return { online: info.catalogSize > 0 || info.live, requests: abb.requestsConfigured(), ...info };
}

// ---- taste matching for weekly audiobook picks (services/autorequest-books.ts) ----

/** Catalogue categories and languages of the books someone already listened to. */
export function tasteOf(titles: string[]): { categories: string[]; languages: string[] } {
  const keys = [...new Set(titles.map(titleKey).filter(k => k.length >= 3))].slice(0, 40);
  if (!keys.length) return { categories: [], languages: [] };
  const marks = keys.map(() => '?').join(',');
  const categories = (db.prepare(`
    SELECT c.category, COUNT(*) AS n FROM abb_book_categories c JOIN abb_books b ON b.id = c.book_id
    WHERE b.title_key IN (${marks}) GROUP BY c.category ORDER BY n DESC LIMIT 6`).all(...keys) as { category: string }[]).map(r => r.category);
  const languages = (db.prepare(`SELECT DISTINCT language FROM abb_books WHERE title_key IN (${marks}) AND language IS NOT NULL`).all(...keys) as { language: string }[])
    .map(r => r.language);
  return { categories, languages };
}

export type Candidate = AbbBook & { match: 'author' | 'series' | 'category'; matched: string };

/**
 * Requestable catalogue books close to a taste: same authors first, then the
 * same series, then the favourite categories — newest first within each.
 */
export function candidates(t: { authors: string[]; series: string[]; categories: string[]; languages: string[] }, limit = 60): Candidate[] {
  const langs = [...new Set(['english', ...t.languages.map(l => l.toLowerCase())])];
  const langSql = `(b.language IS NULL OR lower(b.language) IN (${langs.map(() => '?').join(',')}))`;
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (rows: Row[], match: Candidate['match'], matched: string) => {
    for (const book of toBooks(rows)) {
      if (seen.has(book.id) || out.length >= limit) continue;
      seen.add(book.id);
      out.push({ ...book, match, matched });
    }
  };
  const recent = 'ORDER BY b.posted_at IS NULL, b.posted_at DESC LIMIT ?';
  for (const author of t.authors.slice(0, 8)) {
    const a = author.toLowerCase().trim();
    if (a.length < 3) continue;
    add(db.prepare(`SELECT b.* FROM abb_books b WHERE lower(b.author) LIKE ? AND ${langSql} ${recent}`)
      .all(`%${a.replace(/[%_]/g, '')}%`, ...langs, 12) as Row[], 'author', author);
  }
  for (const series of t.series.slice(0, 6)) {
    const k = titleKey(series);
    if (k.length < 4) continue;
    add(db.prepare(`SELECT b.* FROM abb_books b WHERE b.title_key LIKE ? AND ${langSql} ${recent}`)
      .all(`%${k}%`, ...langs, 8) as Row[], 'series', series);
  }
  for (const category of t.categories.slice(0, 3)) {
    add(db.prepare(`SELECT b.* FROM abb_books b WHERE EXISTS (SELECT 1 FROM abb_book_categories c WHERE c.book_id = b.id AND c.category = ?)
      AND ${langSql} ${recent}`).all(category, ...langs, 25) as Row[], 'category', category);
  }
  return out;
}

/** Catalogue books whose title contains every word of a series name (for finding book 1 etc.). */
export function titleMatches(series: string, limit = 120): AbbBook[] {
  const words = titleKey(series).split(' ').filter(w => w.length > 1).slice(0, 6);
  if (!words.length) return [];
  const rows = db.prepare(`SELECT b.* FROM abb_books b WHERE ${words.map(() => 'b.title_key LIKE ?').join(' AND ')}
    ORDER BY b.posted_at IS NULL, b.posted_at DESC LIMIT ?`).all(...words.map(w => `%${w}%`), limit) as Row[];
  return toBooks(rows);
}

// ---- the series a listing belongs to (book details on the Requests page) ----

export type SeriesBook = AbbBook & { n?: number; uploads: number };
export type SeriesView = { series?: string; author?: string; books: SeriesBook[]; collections: AbbBook[] };

const authorNames = (a?: string) => (cleanAuthor(a) || '').split(/\s*,\s*/).map(seriesName).filter(Boolean);
const sameAuthor = (a?: string, b?: string) => {
  const x = authorNames(a), y = authorNames(b);
  return !x.length || !y.length || x.some(n => y.includes(n));
};
const SMALL_WORDS = new Set(['a', 'an', 'and', 'at', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'with']);
const displayName = (k: string) => k.split(' ').map((w, i) => i && SMALL_WORDS.has(w) ? w : w[0].toUpperCase() + w.slice(1)).join(' ');
// Index rows rarely carry a language, so the title's "(Spanish Edition)" / "Libros" counts too.
const TITLE_LANGUAGE = /\b(spanish|german|french|italian|portuguese|dutch|polish|russian|czech|hungarian)\b[^()]*\bedition\b|\b(libros?|edici[oó]n|ausgabe|buch|band)\b/i;
const langOf = (b: AbbBook) => (b.language || TITLE_LANGUAGE.exec(b.title)?.[1] || (TITLE_LANGUAGE.test(b.title) ? 'other' : 'English')).toLowerCase();

/**
 * Every catalogue book in the same series as listing `id`, in reading order —
 * one upload per book number (the copy in the library, else in the same
 * language, else the newest) — plus box sets. Only Aerie's own catalogue is
 * read, never AudioBook Bay. Without a recognisable series it falls back to
 * the author's other books.
 */
export async function seriesOf(id: string): Promise<SeriesView | null> {
  const row = db.prepare('SELECT * FROM abb_books WHERE id=?').get(id) as Row | undefined;
  if (!row) return null;
  const [book] = toBooks([row]);
  const author = cleanAuthor(book.author);
  const byAuthor = (): AbbBook[] => {
    const first = authorNames(book.author)[0];
    if (!first || first.length < 3) return [];
    const like = `%${first.split(' ').filter(w => w.length > 1).join('%')}%`;
    return toBooks(db.prepare(`SELECT b.* FROM abb_books b WHERE lower(b.author) LIKE ?
      ORDER BY b.posted_at IS NULL, b.posted_at DESC LIMIT 300`).all(like) as Row[])
      .filter(b => sameAuthor(b.author, book.author));
  };
  const authorBooks = byAuthor();

  // The series: from the title, else one of the author's numbered series whose name the title carries ("Dungeon Explorers - …" = book 1).
  let series = COLLECTION.test(book.title) ? undefined : seriesPosition(book.title)?.series;
  if (!series) {
    const own = seriesName(book.title);
    series = authorBooks.map(b => seriesPosition(b.title)?.series).filter((s): s is string => !!s && s.length >= 4)
      .sort((a, b) => b.length - a.length).find(s => own.startsWith(s) || (s.length >= 8 && own.includes(s)));
  }
  if (!series) {
    const others = authorBooks.filter(b => b.id !== book.id).slice(0, 24);
    return { author, books: (await abb.withLibrary(others)).map(b => ({ ...b, uploads: 1 })), collections: [] };
  }

  // Titles fold their own name into the series ("Fermentation, Battle Mage Farmer Book 4" →
  // "fermentation battle mage farmer"): use the shared tail the author's other books carry too.
  const keys = authorBooks.map(b => seriesPosition(b.title)?.series).filter((k): k is string => !!k);
  const words = series.split(' ');
  const tails = words.map((_w, i) => words.slice(i).join(' ')).filter((t, i) => i === 0 || t.length >= 8);
  const counts = tails.map(t => keys.filter(k => k === t || k.includes(t)).length);
  const best = Math.max(...counts);
  if (best >= 2) series = tails[counts.indexOf(best)];

  const pool = new Map<string, AbbBook>();
  for (const b of [book, ...authorBooks, ...titleMatches(series, 300)]) if (!pool.has(b.id)) pool.set(b.id, b);
  const numbered = new Map<number, AbbBook[]>();
  const loose: AbbBook[] = [];
  const collections: AbbBook[] = [];
  for (const b of await abb.withLibrary([...pool.values()])) {
    if (!sameAuthor(b.author, book.author) || langOf(b) !== langOf(book)) continue;
    const own = seriesName(b.title);
    const mentions = own.startsWith(series) || (series.length >= 8 && own.includes(series));
    if (COLLECTION.test(b.title)) { if (mentions) collections.push(b); continue; }
    const p = seriesPosition(b.title);
    if (p && sameSeries(p.series, series)) numbered.set(p.n, [...(numbered.get(p.n) || []), b]);
    else if (!p && mentions) loose.push(b);
  }
  // An unnumbered title that is just the series name is book 1 ("The Primal Hunter"); one that
  // starts with it is too when there is no other book 1 ("Dungeon Explorers - A LitRPG").
  const firsts = loose.filter(b => numbered.has(1) ? seriesName(b.title) === series : seriesName(b.title).startsWith(series!));
  if (firsts.length) {
    numbered.set(1, [...(numbered.get(1) || []), ...firsts]);
    loose.splice(0, loose.length, ...loose.filter(b => !firsts.includes(b)));
  }
  const pick = (list: AbbBook[]) => list.find(b => b.id === book.id) || list.find(b => b.inLibrary) || list[0];
  const books: SeriesBook[] = [...numbered.entries()].sort((a, b) => a[0] - b[0])
    .map(([n, list]) => ({ ...pick(list), n, uploads: list.length }));
  for (const b of loose) books.push({ ...b, uploads: 1 });
  return { series: displayName(series), author, books, collections };
}
