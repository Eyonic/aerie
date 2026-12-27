// Weekly audiobook picks — the audiobook side of auto-request. Taste comes from
// what the member listened to in Aerie (authors, series, Audiobookshelf genres
// and the catalogue categories of those books); candidates come from Aerie's
// own AudioBook Bay catalogue. The member's AI provider ranks them when their
// AI policy allows it; otherwise the closest match (same author, then series,
// then category) wins. A pick is requested exactly like a manual request.
import { db, audit, getSetting, setSetting } from '../lib/db.js';
import * as abs from './audiobookshelf.js';
import * as abb from './audiobookbay.js';
import * as catalog from './audiobook-catalog.js';
import * as ai from './ai.js';
import { cfgVal } from '../config.js';
import { aiDecision } from './policy.js';
import { findUserById, rowToUser } from '../lib/auth.js';
import type { Candidate } from './audiobook-catalog.js';
import { COLLECTION, sameSeries, seriesName, seriesPosition, type SeriesPos } from '../lib/series-order.js';
export { seriesPosition } from '../lib/series-order.js';

export type BookTaste = { titles: string[]; authors: string[]; series: string[]; categories: string[]; languages: string[] };
export type BookPick = { id: string; title: string; author?: string; coverUrl?: string; why: string };

const MIN_LISTEN_SEC = 10 * 60;   // a book counts once it was played for 10 minutes
// AUTO_REQUEST_BOOK_EXCLUDE: genres or words, separated by commas, that automatic picks
// skip (browsing is unaffected). Empty by default. A word counts as a genre and is also
// looked for in the title and summary, for books whose genre was never recorded.
let excludeFor: string | null = null, excludedGenres = new Set<string>(), excludedWords: RegExp | null = null;
function excluded() {
  const setting = cfgVal('AUTO_REQUEST_BOOK_EXCLUDE');
  if (setting !== excludeFor) {
    const words = setting.toLowerCase().split(',').map(w => w.trim()).filter(Boolean);
    excludeFor = setting;
    excludedGenres = new Set(words);
    excludedWords = words.length ? new RegExp(`(?<![a-z0-9])(?:${words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![a-z0-9])`, 'i') : null;
  }
  return { genres: excludedGenres, words: excludedWords };
}
// Index rows carry no language; a foreign edition usually says so in its title.
const FOREIGN_EDITION = /\b(spanish|german|french|italian|russian|portuguese|polish|japanese|chinese|dutch|swedish)\s+(edition|version|audiobook)\b|\bedici[oó]n\b|\bausgabe\b|\blibros?\s+\d|\bh[oö]rbuch\b|\b(livre|libro) audio\b/i;
const foreignEdition = (title: string, languages: string[]) => {
  const m = FOREIGN_EDITION.exec(title);
  return !!m && !languages.some(l => m[0].toLowerCase().includes(l.toLowerCase()));
};

export const excludedFromAutoPicks = (b: { title: string; summary?: string; categories: string[] }) =>
  b.categories.some(c => excluded().genres.has(c)) || !!excluded().words?.test(`${b.title} ${b.summary || ''}`);
const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export async function bookTaste(userId: number): Promise<BookTaste | null> {
  const rows = db.prepare(`
    SELECT item_id itemId, title, subtitle, SUM(seconds) s FROM play_history
    WHERE user_id=? AND kind='audiobook' GROUP BY item_id HAVING s >= ? ORDER BY s DESC LIMIT 20`)
    .all(userId, MIN_LISTEN_SEC) as { itemId: string; title: string; subtitle: string | null; s: number }[];
  if (!rows.length) return null;
  const authors = new Map<string, number>();
  for (const r of rows) for (const a of String(r.subtitle || '').split(/,|&| and /)) {
    const name = a.trim();
    if (name.length >= 3) authors.set(name, (authors.get(name) || 0) + r.s);
  }
  const series = new Set<string>();
  const genres = new Map<string, number>();
  // Audiobookshelf knows the series and genres; best-effort for the most-played books.
  await Promise.all(rows.slice(0, 10).map(async r => {
    try {
      const d = await abs.itemDetail(r.itemId);
      if (d.series) series.add(String(d.series).replace(/\s*#.*$/, '').trim());
      for (const g of d.genres || []) {
        const c = catalog.normCategory(g);
        if (c) genres.set(c, (genres.get(c) || 0) + r.s);
      }
    } catch { /* item gone or ABS down */ }
  }));
  const titles = rows.map(r => r.title);
  const fromCatalogue = catalog.tasteOf(titles);
  const categories = [...new Set([...[...genres.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g), ...fromCatalogue.categories])]
    .filter(c => !excluded().genres.has(c)).slice(0, 5);
  return {
    titles,
    authors: [...authors.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a).slice(0, 8),
    series: [...series].filter(Boolean).slice(0, 6),
    categories,
    languages: fromCatalogue.languages,
  };
}

/** Titles and torrents nobody should get again: requested by anyone, or already listened to. */
function alreadyAsked(): { titles: Set<string>; hashes: Set<string>; ids: Set<string> } {
  const rows = db.prepare("SELECT target, meta FROM audit WHERE action='audiobook_requested'").all() as { target: string; meta: string | null }[];
  const titles = new Set<string>();
  const hashes = new Set<string>();
  const ids = new Set<string>();
  for (const r of rows) {
    hashes.add(String(r.target || ''));
    try {
      const m = JSON.parse(r.meta || '{}');
      if (m.title) titles.add(key(String(m.title)));
      if (m.id) ids.add(String(m.id));
    } catch { /* */ }
  }
  return { titles, hashes, ids };
}

function why(c: Candidate): string {
  if (c.match === 'author') return `New from ${c.matched}, whose books you listen to.`;
  if (c.match === 'series') return `More in the ${c.matched} series you've been listening to.`;
  return `Popular in ${c.matched.replace(/(^|[\s/-])([a-z])/g, (_m, p: string, l: string) => p + l.toUpperCase())}, a category you listen to.`;
}

// "He Who Fights with Monsters 12" → "he who fights with monsters".
const seriesKey = (title: string) => key(title).replace(/\b(book|vol|volume|part)\b.*$/, '').replace(/\s*\d+\s*$/, '').trim();

// ---- series order: never hand out book N without books 1..N-1 ----


type Owned = Map<string, Set<number>>;
let ownedCache: { at: number; value: Owned } | null = null;
/** Series positions already in Audiobookshelf or requested by anyone. */
async function ownedPositions(): Promise<Owned> {
  if (ownedCache && Date.now() - ownedCache.at < 10 * 60_000) return ownedCache.value;
  const owned: Owned = new Map();
  const add = (p: SeriesPos | null) => {
    if (!p || p.n < 1) return;
    const set = owned.get(p.series) || new Set<number>();
    set.add(p.n);
    owned.set(p.series, set);
  };
  try {
    for (const b of await abs.allBooks('book')) {
      if (b.series) {
        // ABS: "Time Core #1", or just "Moonstone Path" with the number leading the title ("01 Moonstone Path").
        const fromSeries = seriesPosition(b.series);
        const lead = /^(\d{1,3})\b/.exec(b.title || '');
        add(fromSeries && !fromSeries.weak ? fromSeries : lead ? { series: seriesName(b.series.replace(/#.*$/, '')), n: Number(lead[1]) } : null);
      }
      add(seriesPosition(b.title || ''));
    }
  } catch { /* ABS down: only requests count */ }
  for (const r of db.prepare("SELECT meta FROM audit WHERE action='audiobook_requested'").all() as { meta: string | null }[]) {
    try { add(seriesPosition(String(JSON.parse(r.meta || '{}').title || ''))); } catch { /* */ }
  }
  ownedCache = { at: Date.now(), value: owned };
  return owned;
}

function ownedIn(owned: Owned, series: string): Set<number> {
  const out = new Set<number>();
  for (const [s, nums] of owned) if (sameSeries(s, series)) nums.forEach(n => out.add(n));
  return out;
}

/**
 * A pick that is book N of a series becomes the earliest book of that series
 * the member is missing (book 1 first); when that book is not in the catalogue
 * the series is skipped instead of starting halfway.
 */
async function inSeriesOrder(picks: BookPick[], taste: BookTaste): Promise<BookPick[]> {
  // What this member listened to counts as theirs too.
  const owned: Owned = new Map([...(await ownedPositions())].map(([k, v]) => [k, new Set(v)]));
  for (const title of taste.titles) {
    const p = seriesPosition(title);
    if (p) owned.set(p.series, (owned.get(p.series) || new Set<number>()).add(p.n));
  }
  const out: BookPick[] = [];
  for (const pick of picks) {
    const pos = seriesPosition(pick.title);
    const have = pos ? ownedIn(owned, pos.series) : new Set<number>();
    // Already in the library (titles there are often written differently).
    if (pos && have.has(pos.n)) continue;
    // Book 2+ (even a bare "Dungeon Explorers 2") needs the books before it.
    if (!pos || pos.n <= 1) { out.push(pick); continue; }
    let missing = 0;
    for (let k = 1; k < pos.n; k++) if (!have.has(k)) { missing = k; break; }
    if (!missing) { out.push(pick); continue; }
    const earlier = catalog.titleMatches(pos.series, 120)
      .filter(b => {
        const p = seriesPosition(b.title);
        if (p) return p.n === missing && sameSeries(p.series, pos.series);
        // Book 1 often has no number: "Dungeon Explorers - A Dungeon Academy LitRPG".
        return missing === 1 && key(b.title).startsWith(pos.series);
      })
      .filter(b => !excludedFromAutoPicks(b) && !foreignEdition(b.title, taste.languages) && !COLLECTION.test(b.title))
      .sort((a, b) => Number(key(b.author || '') === key(pick.author || '')) - Number(key(a.author || '') === key(pick.author || '')));
    const first = earlier[0];
    if (!first) continue;
    out.push({ id: first.id, title: first.title, author: first.author, coverUrl: first.coverUrl,
      why: missing === 1 ? `Book 1 of ${first.title.match(/\(([^()#]+)#/)?.[1]?.trim() || 'a series you\'ll like'}, so you can start it from the beginning.`
        : `Book ${missing} comes before "${pick.title}", which fits your taste.` });
  }
  const seen = new Set<string>();
  return out.filter(p => !seen.has(p.id) && seen.add(p.id));
}

async function eligible(taste: BookTaste): Promise<Candidate[]> {
  const asked = alreadyAsked();
  const listened = new Set(taste.titles.map(key));
  const followed = [...new Set([...taste.titles.map(seriesKey), ...taste.series.map(key)])].filter(k => k.length >= 6);
  // One entry per book: re-uploads (and the same title with or without its
  // series suffix) by the same author collapse to the first, newest, one.
  const kept: { title: string; author: string }[] = [];
  const sameBook = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 8 && (a.startsWith(b) || b.startsWith(a)));
  const list = catalog.candidates(taste, 80).filter(c => {
    const title = key(c.title);
    const author = key(c.author || '');
    // Omnibus / box sets / "Collection 2" are never auto-picked: they muddle series order.
    if (COLLECTION.test(c.title) || /\bcollection\s+\d/i.test(c.title)) return false;
    if (asked.ids.has(c.id) || asked.titles.has(title) || listened.has(title)
      || excludedFromAutoPicks(c) || foreignEdition(c.title, taste.languages)) return false;
    // Only books still in the running count as "already listed".
    if (kept.some(k => k.author === author && sameBook(k.title, title))) return false;
    kept.push({ title, author });
    return true;
  }).slice(0, 60);
  const marked = await abb.withLibrary(list) as Candidate[];
  return marked.filter(c => !c.inLibrary);
}

async function rank(userId: number, taste: BookTaste, list: Candidate[]): Promise<BookPick[]> {
  const fallback = list.map(c => ({ id: c.id, title: c.title, author: c.author, coverUrl: c.coverUrl, why: why(c) }));
  const row = findUserById(userId);
  if (!row || list.length < 2) return fallback;
  let provider: 'local' | 'external';
  try { provider = aiDecision(rowToUser(row)).provider; } catch { return fallback; }
  if (!(await ai.available({ provider }).catch(() => false))) return fallback;
  const byId = new Map(list.map(c => [c.id, c]));
  const prompt = [
    `Audiobooks this person listened to: ${taste.titles.slice(0, 15).join('; ')}`,
    `Favourite authors: ${taste.authors.join(', ') || 'unknown'}`,
    `Series they follow: ${taste.series.join(', ') || 'none'}`,
    `Favourite categories: ${taste.categories.join(', ') || 'unknown'}`,
    'Candidates (id | title | author | categories):',
    ...list.slice(0, 50).map(c => `${c.id} | ${c.title} | ${c.author || '?'} | ${c.categories.join(', ')}`),
    'Pick the 5 candidates this person would most enjoy next. Prefer the next book in a series they follow and new books by their authors;',
    'skip books that look like a different language edition, a sample, or a duplicate of something they listened to.',
    'Return JSON exactly as {"picks":[{"id":"...","why":"one short sentence addressed to the listener"}]} using ids from the list only.',
  ].join('\n');
  try {
    const raw = await ai.instruct('You recommend audiobooks. Return ONLY compact JSON.', prompt, 0.4,
      { provider, json: true, thinking: false, maxTokens: 900, signal: AbortSignal.timeout(45_000), fast: true });
    const parsed = JSON.parse(raw.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim());
    const picks: BookPick[] = [];
    for (const p of Array.isArray(parsed?.picks) ? parsed.picks : []) {
      const c = byId.get(String(p?.id || ''));
      if (!c || picks.some(x => x.id === c.id)) continue;
      picks.push({ id: c.id, title: c.title, author: c.author, coverUrl: c.coverUrl, why: String(p?.why || why(c)).slice(0, 240) });
    }
    // Model picks first; the rule-based order backs them up.
    return [...picks, ...fallback.filter(f => !picks.some(p => p.id === f.id))];
  } catch {
    return fallback;
  }
}

// The Requests page shows the same picks. They are kept in the database
// (surviving restarts): fresh for 6 hours, and after that still shown at once
// while a new ranking is made in the background.
type Picks = { picks: BookPick[]; reason?: string };
const PICKS_FRESH_MS = 6 * 3600_000;
const PICKS_KEEP_MS = 7 * 24 * 3600_000;
const picksKey = (userId: number) => `autorequest.books.${userId}`;
function savedPicks(userId: number): { at: number; value: Picks } | null {
  try {
    const hit = JSON.parse(getSetting(picksKey(userId), '') || 'null');
    return hit && typeof hit.at === 'number' && hit.value ? hit : null;
  } catch { return null; }
}
function savePicks(userId: number, value: Picks, at = Date.now()) {
  try { setSetting(picksKey(userId), JSON.stringify({ at, value })); } catch { /* cache only */ }
}
const pendingPicks = new Map<number, Promise<Picks>>();

export async function suggestBooks(userId: number, opts: { fresh?: boolean } = {}): Promise<Picks> {
  const hit = opts.fresh ? null : savedPicks(userId);
  if (hit && Date.now() - hit.at < PICKS_KEEP_MS) {
    if (Date.now() - hit.at > PICKS_FRESH_MS && !pendingPicks.has(userId)) {
      const job = buildPicks(userId).finally(() => pendingPicks.delete(userId));
      pendingPicks.set(userId, job);
      void job.catch(() => {});
    }
    return hit.value;
  }
  return buildPicks(userId);
}

async function buildPicks(userId: number): Promise<Picks> {
  const taste = await bookTaste(userId);
  let value: { picks: BookPick[]; reason?: string };
  if (!taste) value = { picks: [], reason: 'no history yet' };
  else {
    const list = await eligible(taste);
    value = list.length ? { picks: await inSeriesOrder(await rank(userId, taste, list), taste) } : { picks: [], reason: 'nothing new' };
  }
  savePicks(userId, value);
  return value;
}

/** Requests the best new pick; returns it, or null when nothing could be requested. */
export async function requestBookFor(userId: number, username: string): Promise<BookPick | null> {
  if (!abb.requestsConfigured()) return null;
  const { picks } = await suggestBooks(userId, { fresh: true });
  const asked = alreadyAsked();
  for (const pick of picks.slice(0, 6)) {
    try {
      const detail = await catalog.detail(pick.id);
      if (asked.hashes.has(detail.infoHash)) continue;
      try { await abb.queue(detail, pick.title); } catch (error: any) {
        // Refused: next pick. No answer: it may have been added, so never queue another on top.
        if (error?.upstreamStatus) continue;
        return null;
      }
      // Same record a manual request writes, so it shows under "My audiobook requests".
      audit(userId, username, 'audiobook_requested', detail.infoHash, undefined,
        { id: pick.id, title: pick.title, author: pick.author, coverUrl: pick.coverUrl, size: detail.size, auto: true });
      // Keep the saved list instant: just take this one out of it.
      const saved = savedPicks(userId);
      if (saved) savePicks(userId, { ...saved.value, picks: saved.value.picks.filter(p => p.id !== pick.id) }, saved.at);
      ownedCache = null;
      return pick;
    } catch { /* not downloadable: next pick */ }
  }
  return null;
}
