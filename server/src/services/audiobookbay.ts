// Audiobook requests — AudioBook Bay's public feed + site search, with the
// optional ABB index API ("seeker") as a second source. A request resolves
// the post's info hash and hands the magnet to bookarr, whose Deluge label
// moves the finished download into the Audiobookshelf library folder.
// Optional integration: unset BOOKARR_URL keeps browsing but disables requests.
// This module only talks to the network; audiobook-catalog.ts keeps Aerie's own
// copy of every listing seen, which is what the Requests page reads.
import { config } from '../config.js';
import { outboundJson, outboundText } from './outbound-http.js';
import { proxiedText } from './http-proxy.js';
import * as abs from './audiobookshelf.js';
import { matchLibraryBook } from './request-status.js';
import { holds, libraryHoldings } from './library-holdings.js';
import type { Book } from '../lib/model.js';

export type AbbBook = {
  id: string;            // the post slug, stable across feed/search/detail
  title: string;
  author?: string;
  narrator?: string;
  link: string;
  coverUrl?: string;     // same-origin /api/requests/image proxy path
  categories: string[];
  language?: string;
  format?: string;
  bitrate?: string;
  size?: string;
  postedAt?: string;     // ISO date
  summary?: string;
  inLibrary?: boolean;
  source: 'feed' | 'search' | 'index';
  /** Known for index rows (and catalogue rows once their post was resolved). */
  infoHash?: string;
  trackers?: string[];
};

export type AbbDetail = { infoHash: string; trackers: string[]; size?: string; title?: string };

const BROWSER_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36';
const base = () => (config.audiobookbay.url || 'https://audiobookbay.lu').replace(/\/$/, '');
const bookarr = () => config.audiobookbay.bookarrUrl.replace(/\/$/, '');
const seeker = () => config.audiobookbay.seekerUrl.replace(/\/$/, '');

export function requestsConfigured(): boolean { return !!bookarr(); }
export const postUrl = (slug: string) => `${base()}/abss/${slug}/`;

// Covers come from a handful of image hosts. Anything else is dropped (the UI
// shows a placeholder) so the image proxy cannot be aimed at arbitrary hosts.
export const COVER_HOSTS = ['media-amazon.com', 'ssl-images-amazon.com', 'images-amazon.com', 'postimg.cc', 'imgur.com', 'audiobookbay.lu'];
function coverProxy(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url.replace(/^\/\//, 'https://'));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
    if (!COVER_HOSTS.some(h => u.hostname === h || u.hostname.endsWith(`.${h}`))) return undefined;
    return `/api/requests/image?p=${encodeURIComponent(u.toString())}&w=480`;
  } catch { return undefined; }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
const cdata = (s: string) => s.replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');

export function slugFromLink(link: string): string | null {
  const m = /\/abss\/([a-z0-9][a-z0-9-]{0,250})\/?(?:[?#].*)?$/i.exec(link.trim());
  return m ? m[1].toLowerCase() : null;
}

// "Enchanter 7 - Jack Bryce" → title + author. ABB titles end with " - Author".
function splitTitle(raw: string): { title: string; author?: string } {
  const t = raw.trim();
  const i = t.lastIndexOf(' - ');
  if (i > 0 && i < t.length - 3) return { title: t.slice(0, i).trim(), author: t.slice(i + 3).trim() };
  return { title: t };
}

export const LANGUAGES = new Set(['english', 'dutch', 'german', 'french', 'spanish', 'italian', 'russian', 'portuguese', 'polish', 'japanese', 'chinese', 'swedish', 'other']);
const NON_GENRES = new Set(['adults', 'teen & young adult', 'children', 'bestsellers']);

export function parseFeed(xml: string): AbbBook[] {
  const out: AbbBook[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const item = m[1];
    const tag = (name: string) => {
      const t = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(item);
      return t ? decodeEntities(cdata(t[1])).trim() : '';
    };
    const link = tag('link');
    const id = slugFromLink(link);
    if (!id) continue;
    const description = cdata(/<description>([\s\S]*?)<\/description>/.exec(item)?.[1] || '');
    const text = stripTags(description);
    const cats = [...item.matchAll(/<category>([\s\S]*?)<\/category>/g)].map(c => decodeEntities(cdata(c[1])).trim()).filter(Boolean);
    const language = cats.find(c => LANGUAGES.has(c.toLowerCase()));
    const { title, author } = splitTitle(tag('title'));
    const pub = Date.parse(tag('pubDate'));
    const written = /Written by (.+?)(?= Read by | Format:|$)/.exec(text)?.[1]?.trim();
    const narrator = /Read by (.+?)(?= Format:| Bitrate:|$)/.exec(text)?.[1]?.trim();
    const summary = text.replace(/^Shared by:\s*\S+\s*/, '').replace(/^.*?(?:Unabridged|Abridged)\s*/, '').replace(/^Goodreads [\d.]+\s*/, '').replace(/\[…\]|\[\.\.\.\]/g, '…').trim();
    out.push({
      id, title, author: written || author, narrator, link: `${base()}/abss/${id}/`,
      coverUrl: coverProxy(/<media:thumbnail url="([^"]+)"/.exec(item)?.[1] || /<img[^>]+src="([^"]+)"/.exec(description)?.[1]),
      categories: cats.filter(c => c !== language && !NON_GENRES.has(c.toLowerCase())).slice(0, 6),
      language,
      format: /Format:\s*([A-Za-z0-9]+)/.exec(text)?.[1],
      bitrate: /Bitrate:\s*([\d.]+\s*Kbps|Variable)/i.exec(text)?.[1],
      postedAt: Number.isFinite(pub) ? new Date(pub).toISOString() : undefined,
      summary: summary.slice(0, 400) || undefined,
      source: 'feed',
    });
  }
  return out;
}

export function parseSearch(html: string): AbbBook[] {
  const out: AbbBook[] = [];
  const blocks = html.split('<div class="post">').slice(1);
  for (const raw of blocks) {
    const block = raw.split("<div class='postMeta'>")[0];
    const head = /<div class="postTitle"><h2><a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(block);
    if (!head) continue;
    const id = slugFromLink(head[1]);
    if (!id) continue;
    const info = /<div class="postInfo">([\s\S]*?)<\/div>/.exec(block)?.[1] || '';
    const cats = (/Category:([\s\S]*?)<br/.exec(info)?.[1] || '').split(/&nbsp;?/).map(stripTags).filter(Boolean);
    const language = stripTags(/Language:([\s\S]*?)<span/.exec(info)?.[1] || '') || undefined;
    const details = stripTags(/Posted:[\s\S]*?<\/p>/.exec(block)?.[0] || '');
    const postedDay = /Posted:\s*(\d{1,2} \w{3} \d{4})/.exec(details)?.[1];
    const posted = postedDay ? Date.parse(`${postedDay} 00:00:00 UTC`) : NaN;
    const { title, author } = splitTitle(stripTags(head[2]));
    out.push({
      id, title, author, link: `${base()}/abss/${id}/`,
      coverUrl: coverProxy(/<img[^>]+src="([^"]+)"/.exec(block)?.[1]),
      categories: cats.filter(c => !NON_GENRES.has(c.toLowerCase())).slice(0, 6),
      language,
      format: /Format:\s*([A-Za-z0-9]+)/.exec(details)?.[1],
      bitrate: /Bitrate:\s*([\d.]+\s*Kbps|Variable)/i.exec(details)?.[1],
      size: /File Size:\s*([\d.]+\s*[KMGT]Bs?)/i.exec(details)?.[1]?.replace(/Bs$/, 'B'),
      postedAt: Number.isFinite(posted) ? new Date(posted).toISOString() : undefined,
      source: 'search',
    });
  }
  return out;
}

export function parseDetail(html: string): AbbDetail | null {
  const hash = /<td>Info Hash:<\/td>\s*<td>\s*([0-9a-fA-F]{40})\s*<\/td>/.exec(html)?.[1];
  if (!hash) return null;
  const trackers = [...html.matchAll(/<td>((?:udp|https?):\/\/[^<\s]{4,300})<\/td>/g)].map(m => decodeEntities(m[1]))
    .filter((t, i, all) => all.indexOf(t) === i).slice(0, 12);
  const size = stripTags(/<td>File Size:<\/td>\s*<td>([\s\S]*?)<\/td>/.exec(html)?.[1] || '').replace(/Bs$/, 'B') || undefined;
  const title = stripTags(/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1] || '') || undefined;
  return { infoHash: hash.toLowerCase(), trackers, size, title };
}

export function magnetFor(detail: AbbDetail, name: string): string {
  const params = [`xt=urn:btih:${detail.infoHash}`, `dn=${encodeURIComponent(name.slice(0, 200))}`,
    ...detail.trackers.map(t => `tr=${encodeURIComponent(t)}`)];
  return `magnet:?${params.join('&')}`;
}

// ---- getting to the site politely ----
// Every request to AudioBook Bay goes through one queue: at least 5 s apart
// and at most 30 an hour (an hourly feed check, a few post pages and members'
// own searches), so neither the home IP nor the VPN exit looks like a crawler. Direct is tried first; when it times out (site offline, or this
// connection blocked) and ABB_PROXY_URL is set (the VPN container's Privoxy),
// the request is retried through it, and whichever route worked is kept for
// six hours before direct is tried again. A route answered with 403/429/503 is
// left alone for 30 minutes.
const SPACING_MS = 5_000;
const HOURLY_BUDGET = 30;
const STICKY_MS = 6 * 3600_000;
const COOLDOWN_MS = 30 * 60_000;
type Route = 'direct' | 'proxy';
const routeState: { preferred: Route; preferredAt: number; coolUntil: Record<Route, number>; sent: number[]; last: number } =
  { preferred: 'direct', preferredAt: 0, coolUntil: { direct: 0, proxy: 0 }, sent: [], last: 0 };
let siteQueue: Promise<unknown> = Promise.resolve();

export const abbProxy = () => (config.audiobookbay.proxyUrl || '').trim();

const BLOCKED = new Set([403, 429, 503]);
class RouteError extends Error {
  constructor(public readonly route: Route, public readonly kind: 'blocked' | 'unreachable' | 'status', public readonly status?: number) {
    super(`abb_${kind}`);
  }
}

async function viaRoute(route: Route, url: string, timeoutMs: number): Promise<string> {
  const headers = { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
  try {
    if (route === 'proxy') {
      const res = await proxiedText(url, abbProxy(), { headers, timeoutMs, maxBytes: 4 * 1024 * 1024 });
      if (res.status >= 200 && res.status < 300) return res.body;
      throw new RouteError(route, BLOCKED.has(res.status) ? 'blocked' : 'status', res.status);
    }
    return (await outboundText(url, { headers, timeoutMs, maxBytes: 4 * 1024 * 1024 })).body;
  } catch (e: any) {
    if (e instanceof RouteError) throw e;
    const status = Number(e?.upstreamStatus) || undefined;
    if (status) throw new RouteError(route, BLOCKED.has(status) ? 'blocked' : 'status', status);
    throw new RouteError(route, 'unreachable');
  }
}

async function send(path: string, timeoutMs: number): Promise<string> {
  const now = Date.now();
  routeState.sent = routeState.sent.filter(t => now - t < 3600_000);
  if (routeState.sent.length >= HOURLY_BUDGET) throw Object.assign(new Error('abb_rate_limited'), { status: 503 });
  const wait = routeState.last + SPACING_MS - now;
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  const url = `${base()}${path}`;
  const proxy = !!abbProxy();
  if (routeState.preferred === 'proxy' && (!proxy || Date.now() - routeState.preferredAt > STICKY_MS)) routeState.preferred = 'direct';
  const order: Route[] = routeState.preferred === 'proxy' ? ['proxy', 'direct'] : proxy ? ['direct', 'proxy'] : ['direct'];
  let lastError: unknown = new Error('abb_unreachable');
  for (const route of order) {
    if (routeState.coolUntil[route] > Date.now()) continue;
    routeState.last = Date.now();
    routeState.sent.push(routeState.last);
    try {
      // Direct gets a short timeout when a detour exists: a blocked connection just hangs.
      const body = await viaRoute(route, url, route === 'direct' && proxy ? Math.min(timeoutMs, 8_000) : timeoutMs);
      if (route !== routeState.preferred) { routeState.preferred = route; routeState.preferredAt = Date.now(); }
      return body;
    } catch (e) {
      lastError = e;
      if (e instanceof RouteError) {
        if (e.kind === 'blocked') routeState.coolUntil[route] = Date.now() + COOLDOWN_MS;
        // A missing post is an answer, not a route problem.
        if (e.kind === 'status' && e.status === 404) throw Object.assign(new Error('abb_not_found'), { status: 404 });
      }
    }
  }
  throw lastError;
}

function abbText(path: string, timeoutMs = 15_000): Promise<string> {
  const run = siteQueue.then(() => send(path, timeoutMs));
  siteQueue = run.catch(() => undefined);
  return run;
}

/** How the site is being reached (for Integrations / status). */
export function routeInfo() {
  return { route: routeState.preferred, proxyConfigured: !!abbProxy(), lastHour: routeState.sent.filter(t => Date.now() - t < 3600_000).length };
}

// ---- library matching: mark books the audiobook library already has (services/library-holdings.ts) ----

/** Flags the books the library already has. */
export async function withLibrary(items: AbbBook[]): Promise<AbbBook[]> {
  if (!items.length) return items;
  const ix = await libraryHoldings();
  return items.map(b => ({ ...b, inLibrary: holds(ix, b) }));
}

// ---- network primitives (the catalogue decides when to call them) ----

/** One page of the RSS feed (page 1 = newest). */
export async function feedPage(page = 1): Promise<AbbBook[]> {
  return parseFeed(await abbText(page > 1 ? `/feed/?paged=${page}` : '/feed/'));
}

/** The site's own search; throws when the site is unreachable. */
export async function siteSearch(query: string): Promise<AbbBook[]> {
  const q = query.trim().slice(0, 120);
  if (!q) return [];
  return parseSearch(await abbText(`/?s=${encodeURIComponent(q.toLowerCase())}`));
}

export function indexConfigured(): boolean { return !!seeker(); }

// Some index rows carry the post's credit line in `author`:
// "uploader Written by Philip K. Dick Read by Miguel Format…".
function credit(value: unknown, role: 'Written' | 'Read'): string | undefined {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  const m = new RegExp(`${role} by (.+?)(?= Read by | Format| Bitrate|$)`).exec(text);
  return m ? m[1].trim() || undefined : undefined;
}

/** The whole seeker index (one call returns every row; ~7k books). */
export async function indexAll(): Promise<AbbBook[]> {
  if (!seeker()) return [];
  const res = await outboundJson<any[]>(`${seeker()}/search`, { timeoutMs: 60_000, maxBytes: 64 * 1024 * 1024 });
  return (Array.isArray(res.body) ? res.body : []).map((r: any): AbbBook | null => {
    const name = String(r?.name || '');
    const hash = String(r?.info_hash || '').toLowerCase();
    if (!name || !/^[0-9a-f]{40}$/.test(hash)) return null;
    const { title, author } = splitTitle(name);
    const tracker = String(r?.tracker || '');
    const date = r?.upload_date ? Date.parse(`${r.upload_date}T00:00:00Z`) : NaN;
    return {
      id: `hash-${hash}`, title,
      author: credit(r.author, 'Written') || (/ (Written|Read) by /.test(String(r.author)) ? author : r.author || author) || undefined,
      narrator: r.narrator || credit(r.author, 'Read'),
      link: '', coverUrl: coverProxy(r.image), categories: String(r.genres || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 8),
      postedAt: Number.isFinite(date) ? new Date(date).toISOString() : undefined, source: 'index',
      infoHash: hash, trackers: /^(udp|https?):\/\//.test(tracker) ? [tracker] : undefined,
    };
  }).filter((b): b is AbbBook => !!b);
}

export const DEFAULT_TRACKERS = ['udp://tracker.torrent.eu.org:451/announce', 'udp://tracker.opentrackr.org:1337/announce'];

const detailCache = new Map<string, AbbDetail>();
/** Resolves a post's info hash from the live site (slug ids only). */
export async function fetchDetail(id: string): Promise<AbbDetail> {
  if (!/^[a-z0-9][a-z0-9-]{0,250}$/.test(id)) throw Object.assign(new Error('invalid_book'), { status: 400 });
  const hit = detailCache.get(id);
  if (hit) return hit;
  const parsed = parseDetail(await abbText(`/abss/${id}/`, 20_000));
  if (!parsed) throw Object.assign(new Error('book_not_downloadable'), { status: 404 });
  if (detailCache.size > 500) detailCache.clear();
  detailCache.set(id, parsed);
  return parsed;
}

/** Queue a resolved book in Deluge via bookarr (its label moves it into the ABS library). */
export async function queue(d: AbbDetail, title: string): Promise<void> {
  if (!requestsConfigured()) throw Object.assign(new Error('audiobook_requests_not_configured'), { status: 503 });
  await outboundJson(`${bookarr()}/downloads/deluge/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ magnet_url: magnetFor(d, d.title || title), label: config.audiobookbay.label }),
    timeoutMs: 20_000, maxBytes: 64 * 1024,
  });
}

/** Requested titles that have since shown up in Audiobookshelf. */
export async function inLibrary(titles: string[]): Promise<boolean[]> {
  const ix = await libraryHoldings();
  return titles.map(title => holds(ix, { title }));
}

/**
 * The Audiobookshelf book each request became (or null): normalised title,
 * main title or series + number, author-gated. Throws when ABS is unreachable
 * so callers can keep a last-known status instead of flipping to "stalled".
 */
export async function libraryMatches(requests: { title: string; author?: string }[]): Promise<(Book | null)[]> {
  if (!abs.configured() || !requests.length) return requests.map(() => null);
  const books = await abs.allBooks('book');
  return requests.map(request => matchLibraryBook(request, books));
}

export function _resetForTests() {
  detailCache.clear();
  Object.assign(routeState, { preferred: 'direct', preferredAt: 0, coolUntil: { direct: 0, proxy: 0 }, sent: [], last: 0 });
}
