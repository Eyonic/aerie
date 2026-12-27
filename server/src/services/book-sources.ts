// Second opinions for the background library identifier: catalogues that list
// books Audible does not sell (direct-to-store audiobooks, ebooks with the same
// title). They only confirm that "Backyard Dungeon 17" by Logan Jacobs exists;
// they know nothing about runtimes, so they never identify a book on their own.
// All free and keyless, and used gently: each has its own spacing, and a long
// pause when it pushes back.
import { cfgVal } from '../config.js';
import { outboundJson, outboundText } from './outbound-http.js';

/** text: a web result's snippet, which often carries the author ("by Logan Jacobs (Author)"). */
export type Listing = { title: string; authors: string[]; source: 'openlibrary' | 'itunes' | 'web'; text?: string };

/** Spacing between calls and the pause after a refusal (tests set them to 0). */
export const sourceTuning = { spacingMs: { openlibrary: 1_500, itunes: 3_000, web: 2_000 } as Record<Listing['source'], number>, cooldownMs: 6 * 3600_000 };
const nextAt: Record<string, number> = {};
const pausedUntil: Record<string, number> = {};

export function paused(source: Listing['source']): boolean { return Date.now() < (pausedUntil[source] || 0); }

async function slot(source: Listing['source']): Promise<void> {
  if (paused(source)) throw Object.assign(new Error(`${source}_paused`), { status: 503 });
  const wait = (nextAt[source] || 0) - Date.now();
  nextAt[source] = Math.max(Date.now(), nextAt[source] || 0) + sourceTuning.spacingMs[source];
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

function pushBack(source: Listing['source'], e: any): never {
  const status = Number(e?.upstreamStatus || e?.status || 0);
  if (status === 403 || status === 429 || status === 503) pausedUntil[source] = Date.now() + sourceTuning.cooldownMs;
  throw e;
}

const entity = (s: string) => s.replace(/&amp;/g, '&').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/<[^>]+>/g, '').trim();

/** Open Library's search: ebooks and print, often the whole series by number. */
export async function openLibrary(query: string, author?: string): Promise<Listing[]> {
  await slot('openlibrary');
  const q = new URLSearchParams({ q: query.slice(0, 200), limit: '20', fields: 'title,subtitle,author_name' });
  if (author) q.set('author', author.slice(0, 100));
  const base = (cfgVal('OPENLIBRARY_URL', '') || 'https://openlibrary.org').replace(/\/+$/, '');
  const res = await outboundJson<any>(`${base}/search.json?${q}`, { timeoutMs: 15_000, headers: { Accept: 'application/json' } }).catch(e => pushBack('openlibrary', e));
  return (res.body?.docs || []).map((d: any) => ({ title: [d.title, d.subtitle].filter(Boolean).join(': '), authors: (d.author_name || []).map(String), source: 'openlibrary' as const }))
    .filter((l: Listing) => l.title);
}

/** Apple Books audiobooks ("Primer for the Apocalypse (Primer for the Apocalypse)"). */
export async function itunes(query: string): Promise<Listing[]> {
  await slot('itunes');
  const q = new URLSearchParams({ term: query.slice(0, 200), media: 'audiobook', limit: '25' });
  const base = (cfgVal('ITUNES_URL', '') || 'https://itunes.apple.com').replace(/\/+$/, '');
  const res = await outboundJson<any>(`${base}/search?${q}`, { timeoutMs: 15_000 }).catch(e => pushBack('itunes', e));
  return (res.body?.results || []).map((r: any) => ({
    title: String(r.collectionName || '').replace(/\s*\((?:un)?abridged\)\s*/gi, ' ').trim(), authors: [String(r.artistName || '')].filter(Boolean), source: 'itunes' as const,
  })).filter((l: Listing) => l.title);
}

/**
 * A web search: the private SearXNG (SEARXNG_URL, Google/Brave/Bing at once, JSON) when one is set up,
 * else DuckDuckGo's HTML page. Result titles like "Backyard Dungeon 17 by Logan Jacobs - Audiobook Guild".
 */
export async function web(query: string): Promise<Listing[]> {
  await slot('web');
  const searx = cfgVal('SEARXNG_URL', '').replace(/\/+$/, '');
  if (searx) {
    const res = await outboundJson<any>(`${searx}/search?${new URLSearchParams({ q: query.slice(0, 300), format: 'json' })}`, { timeoutMs: 20_000 }).catch(e => pushBack('web', e));
    return (res.body?.results || []).slice(0, 15).map((x: any) => ({ title: entity(String(x.title || '')), authors: [], source: 'web' as const, text: entity(String(x.content || '')).slice(0, 400) }))
      .filter((l: Listing) => l.title);
  }
  const base = (cfgVal('WEB_SEARCH_URL', '') || 'https://html.duckduckgo.com/html/').replace(/\/?$/, '/');
  const res = await outboundText(`${base}?${new URLSearchParams({ q: query.slice(0, 300) })}`, {
    timeoutMs: 20_000, maxBytes: 2 * 1024 * 1024, headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36', Accept: 'text/html' },
  }).catch(e => pushBack('web', e));
  const html = res.body || '';
  const titles = [...html.matchAll(/class="result__a"[^>]*>([\s\S]*?)<\/a>/g)].map(m => entity(m[1])).filter(Boolean);
  // A challenge page instead of results: back off rather than hammer it.
  if (!titles.length && /anomaly|captcha|unusual traffic/i.test(html)) pushBack('web', { status: 429 });
  return titles.slice(0, 15).map(title => ({ title, authors: [], source: 'web' as const }));
}
