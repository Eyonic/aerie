// Audible's public catalogue (the same one Audiobookshelf's "Match" uses): no
// key, and it knows each audiobook's series + position, narrators, runtime and
// language. Used only by the background library identifier, and gently: one
// request every few seconds, and a long pause when Audible pushes back.
import { cfgVal } from '../config.js';
import { outboundJson } from './outbound-http.js';

export type AudibleBook = {
  asin: string;
  title: string;
  subtitle?: string;
  authors: string[];
  narrators: string[];
  series: { name: string; n?: number }[];
  runtimeMin?: number;
  language?: string;
};

const GROUPS = 'series,contributors,product_attrs,media';
/** Spacing between calls, and the pause after 429/503 (tests set them to 0). */
export const audibleTuning = { spacingMs: 3_000, cooldownMs: 30 * 60_000 };
let nextAt = 0;
let pausedUntil = 0;

const base = () => (cfgVal('AUDIBLE_API_URL', '') || 'https://api.audible.com').replace(/\/+$/, '');

export function paused(): boolean { return Date.now() < pausedUntil; }

async function get(pathAndQuery: string): Promise<any> {
  if (paused()) throw Object.assign(new Error('audible_paused'), { status: 503 });
  const wait = nextAt - Date.now();
  nextAt = Math.max(Date.now(), nextAt) + audibleTuning.spacingMs;
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  try {
    const res = await outboundJson<any>(`${base()}${pathAndQuery}`, { timeoutMs: 15_000, headers: { Accept: 'application/json' } });
    return res.body;
  } catch (e: any) {
    const status = Number(e?.upstreamStatus || e?.status || 0);
    if (status === 429 || status === 503 || status === 403) pausedUntil = Date.now() + audibleTuning.cooldownMs;
    throw e;
  }
}

function toBook(p: any): AudibleBook | null {
  if (!p?.asin || !p?.title) return null;
  const seq = (v: unknown) => { const n = parseFloat(String(v ?? '')); return Number.isFinite(n) ? n : undefined; };
  return {
    asin: String(p.asin),
    title: String(p.title),
    subtitle: p.subtitle ? String(p.subtitle) : undefined,
    authors: (p.authors || []).map((a: any) => String(a?.name || '')).filter(Boolean),
    narrators: (p.narrators || []).map((a: any) => String(a?.name || '')).filter(Boolean),
    series: (p.series || []).map((s: any) => ({ name: String(s?.title || ''), n: seq(s?.sequence) })).filter((s: any) => s.name),
    runtimeMin: Number(p.runtime_length_min) || undefined,
    language: p.language ? String(p.language).toLowerCase() : undefined,
  };
}

/** Catalogue search by free text (and author when known). */
export async function search(keywords: string, author?: string, limit = 10): Promise<AudibleBook[]> {
  const q = new URLSearchParams({ num_results: String(limit), products_sort_by: 'Relevance', response_groups: GROUPS });
  if (keywords.trim()) q.set('keywords', keywords.trim().slice(0, 200));
  if (author?.trim()) q.set('author', author.trim().slice(0, 100));
  const body = await get(`/1.0/catalog/products?${q}`);
  return (body?.products || []).map(toBook).filter(Boolean) as AudibleBook[];
}

/** One product by ASIN (file names sometimes carry it: "…_B0H1NGTHHS_LC_128…"). */
export async function product(asin: string): Promise<AudibleBook | null> {
  if (!/^[A-Z0-9]{10}$/.test(asin)) return null;
  const body = await get(`/1.0/catalog/products/${asin}?response_groups=${GROUPS}`).catch(() => null);
  return toBook(body?.product);
}
