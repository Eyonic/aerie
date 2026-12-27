// Jellyseerr client — search + request movies/TV. Optional integration:
// unset JELLYSEERR_URL/JELLYSEERR_API_KEY simply disables the Requests page.
import { config } from '../config.js';
import { OutboundHttpError, outboundBytes, outboundJson } from './outbound-http.js';
import { COVER_HOSTS } from './audiobookbay.js';
import { MAX_REQUEST_OWNERSHIP_ITEMS } from './request-ownership.js';

const base = () => config.jellyseerr.url.replace(/\/$/, '');
const key = () => config.jellyseerr.apiKey;

export function configured(): boolean { return !!base() && !!key(); }

async function send(path: string, opts: RequestInit = {}): Promise<{ status: number; body: any }> {
  try {
    return await outboundJson<any>(base() + path, {
      ...opts,
      headers: { 'X-Api-Key': key(), 'Content-Type': 'application/json', ...(opts.headers || {}) },
      timeoutMs: 12_000,
      maxBytes: 8 * 1024 * 1024,
    });
  } catch (error) {
    if (error instanceof OutboundHttpError && error.upstreamStatus) {
      throw new Error(`jellyseerr ${error.upstreamStatus} ${path}`, { cause: error });
    }
    throw error;
  }
}
const js = async (path: string, opts: RequestInit = {}): Promise<any> => (await send(path, opts)).body;

function posterUrl(p?: string, width = 480): string | undefined {
  return p ? `/api/requests/image?p=${encodeURIComponent(p)}&w=${width}` : undefined;
}

export async function status(): Promise<boolean> {
  try { await js('/api/v1/status'); return true; } catch { return false; }
}

// Jellyseerr refuses a query with any reserved character left in it, and
// encodeURIComponent leaves these: "Mamma Mia!" and "Alien (1979)" would fail.
const encodeQuery = (value: string) => encodeURIComponent(value)
  .replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const jellyfinId = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value : undefined;

export async function search(query: string): Promise<any[]> {
  if (!query.trim()) return [];
  const data = await js(`/api/v1/search?query=${encodeQuery(query.trim())}&page=1`);
  return (data.results || [])
    .filter((r: any) => r.mediaType === 'movie' || r.mediaType === 'tv')
    .map((r: any) => ({
      id: r.id,
      tmdbId: r.id,
      mediaType: r.mediaType,
      title: r.title || r.name,
      overview: r.overview,
      year: (r.releaseDate || r.firstAirDate || '').slice(0, 4),
      posterUrl: posterUrl(r.posterPath, 480),
      backdropUrl: posterUrl(r.backdropPath, 1280),
      rating: r.voteAverage,
      status: r.mediaInfo?.status,        // 0 unknown,1 pending,2 processing,3 partial,4 partially avail,5 available
      jellyfinMediaId: jellyfinId(r.mediaInfo?.jellyfinMediaId),
    }));
}

export async function trending(): Promise<any[]> {
  try {
    const data = await js('/api/v1/discover/trending?page=1');
    return (data.results || [])
      .filter((r: any) => r.mediaType === 'movie' || r.mediaType === 'tv')
      .map((r: any) => ({
        id: r.id, tmdbId: r.id, mediaType: r.mediaType, title: r.title || r.name,
        overview: r.overview, year: (r.releaseDate || r.firstAirDate || '').slice(0, 4),
        posterUrl: posterUrl(r.posterPath, 480), backdropUrl: posterUrl(r.backdropPath, 1280),
        rating: r.voteAverage, status: r.mediaInfo?.status,
        jellyfinMediaId: jellyfinId(r.mediaInfo?.jellyfinMediaId),
      }));
  } catch { return []; }
}

/**
 * Ask for a movie or series. `{ already: true }` when there was nothing left to
 * ask for: Jellyseerr answers 409 for an open request of the same title and
 * 202 (without a request) when every season is already there or requested.
 */
export async function requestMedia(mediaType: 'movie' | 'tv', mediaId: number, seasons?: 'all' | number[]): Promise<any> {
  const body: any = { mediaType, mediaId };
  if (mediaType === 'tv') body.seasons = seasons === undefined ? 'all' : seasons;
  try {
    const { status, body: created } = await send('/api/v1/request', { method: 'POST', body: JSON.stringify(body) });
    return status === 202 ? { already: true } : created;
  } catch (error: any) {
    if (error?.cause instanceof OutboundHttpError && error.cause.upstreamStatus === 409) return { already: true };
    throw error;
  }
}

/** How far the running downloads of a title are, 0-100; undefined when none is known. */
export function downloadPercent(downloads: unknown): number | undefined {
  if (!Array.isArray(downloads)) return undefined;
  let size = 0, left = 0;
  for (const d of downloads) {
    if (!(Number(d?.size) > 0)) continue;
    size += Number(d.size);
    left += Math.min(Number(d.size), Math.max(0, Number(d.sizeLeft) || 0));
  }
  return size > 0 ? Math.floor((1 - left / size) * 100) : undefined;
}

export type SeasonState = 'available' | 'partial' | 'processing' | 'requested' | 'none';
export type SeasonOption = { seasonNumber: number; name: string; episodeCount?: number; airDate?: string; state: SeasonState };

/**
 * Per-season state from Jellyseerr's TV detail: library status (mediaInfo
 * seasons) wins over open requests (non-declined request seasons). Specials
 * (season 0) are left out — Jellyseerr does not request them.
 */
export function seasonOptions(detail: any): SeasonOption[] {
  const media = new Map<number, number>();
  for (const s of detail?.mediaInfo?.seasons || []) media.set(Number(s?.seasonNumber), Number(s?.status));
  const requested = new Set<number>();
  for (const request of detail?.mediaInfo?.requests || []) {
    if (Number(request?.status) === 3) continue; // declined
    for (const s of request?.seasons || []) requested.add(Number(s?.seasonNumber));
  }
  return (Array.isArray(detail?.seasons) ? detail.seasons : [])
    .filter((s: any) => Number.isSafeInteger(Number(s?.seasonNumber)) && Number(s.seasonNumber) > 0)
    .map((s: any): SeasonOption => {
      const n = Number(s.seasonNumber);
      const status = media.get(n);
      const state: SeasonState = status === 5 ? 'available' : status === 4 ? 'partial' : status === 3 ? 'processing'
        : status === 2 || requested.has(n) ? 'requested' : 'none';
      return { seasonNumber: n, name: String(s.name || `Season ${n}`).slice(0, 120),
        ...(Number.isFinite(Number(s.episodeCount)) ? { episodeCount: Number(s.episodeCount) } : {}),
        ...(typeof s.airDate === 'string' && s.airDate ? { airDate: s.airDate.slice(0, 10) } : {}), state };
    })
    .sort((a: SeasonOption, b: SeasonOption) => a.seasonNumber - b.seasonNumber);
}

export async function tvSeasons(tmdbId: number): Promise<SeasonOption[]> {
  return seasonOptions(await js(`/api/v1/tv/${tmdbId}`));
}

// Jellyseerr's request records store only a tmdbId, not the title/poster — fetch
// the TMDB detail (cached) so "My requests" shows real titles + posters.
const detailCache = new Map<string, { title?: string; posterPath?: string }>();
async function tmdbDetail(mediaType: string, tmdbId: number): Promise<{ title?: string; posterPath?: string }> {
  const k = `${mediaType}:${tmdbId}`;
  if (detailCache.has(k)) return detailCache.get(k)!;
  try {
    const d = await js(`/api/v1/${mediaType === 'tv' ? 'tv' : 'movie'}/${tmdbId}`);
    const info = { title: d.title || d.name, posterPath: d.posterPath };
    detailCache.set(k, info);
    return info;
  } catch { return {}; }
}

/**
 * The household's newest requests. Automatic picks alone can add dozens a week,
 * so the window is wide enough that a member's own requests stay in it.
 */
export async function listRequests(): Promise<any[]> {
  const data = await js(`/api/v1/request?take=${MAX_REQUEST_OWNERSHIP_ITEMS}&sort=added`);
  const results: any[] = Array.isArray(data?.results) ? data.results.slice(0, MAX_REQUEST_OWNERSHIP_ITEMS) : [];
  const out: any[] = new Array(results.length);
  let next = 0;
  const lookupsUntil = Date.now() + LIST_LOOKUP_MS;
  await Promise.all(Array.from({ length: Math.min(LIST_CONCURRENCY, results.length) }, async () => {
    while (next < results.length) { const i = next++; out[i] = await requestRow(results[i], Date.now() < lookupsUntil); }
  }));
  return out;
}

const LIST_CONCURRENCY = 20;
// With a slow TMDB the rest keeps a plain name for now, instead of holding up the whole list.
const LIST_LOOKUP_MS = 8_000;
async function requestRow(r: any, lookup: boolean): Promise<any> {
  let title = r.media?.title || r.media?.name;
  let posterPath = r.media?.posterPath;
  const tmdbId = r.media?.tmdbId;
  const mediaType = r.type || r.media?.mediaType;
  if (lookup && (!title || !posterPath) && tmdbId) {
    const d = await tmdbDetail(mediaType, tmdbId);
    title = title || d.title;
    posterPath = posterPath || d.posterPath;
  }
  return {
    id: r.id,
    status: r.status,        // 1 pending approval, 2 approved, 3 declined
    mediaType,
    title: title || `${mediaType === 'tv' ? 'TV' : 'Movie'} request`,
    tmdbId,
    posterUrl: posterUrl(posterPath),
    mediaStatus: r.media?.status,
    // Jellyfin item id once available — lets "ready" notifications deep-link.
    jellyfinMediaId: jellyfinId(r.media?.jellyfinMediaId),
    downloadPercent: downloadPercent(r.media?.downloadStatus),
    createdAt: r.createdAt,
    ...(Array.isArray(r.seasons) && r.seasons.length
      ? { seasons: r.seasons.map((s: any) => Number(s?.seasonNumber)).filter((n: number) => Number.isSafeInteger(n) && n > 0) } : {}),
  };
}

// Artist art hosts Lidarr hands out, plus audiobook cover hosts — anything else absolute is refused so the
// proxy can't be aimed at the LAN or arbitrary internet hosts.
const IMAGE_HOSTS = ['lidarr.audio', 'fanart.tv', 'coverartarchive.org', 'dzcdn.net', ...COVER_HOSTS];

export async function imageProxy(p: string, width = 480): Promise<{ buf: Buffer; type: string } | null> {
  // TMDB images (relative paths) and allowlisted artist-art URLs are public;
  // proxy them same-origin so browsers never hotlink external hosts.
  try {
    let url: string;
    if (/^https?:\/\//i.test(p)) {
      const u = new URL(p);
      if (!IMAGE_HOSTS.some(h => u.hostname === h || u.hostname.endsWith(`.${h}`))) return null;
      url = u.toString();
    } else {
      const clean = p.startsWith('/') ? p : `/${p}`;
      const tmdbSize = width <= 320 ? 'w342' : width <= 480 ? 'w500' : width <= 960 ? 'w780' : 'w1280';
      url = `https://image.tmdb.org/t/p/${tmdbSize}${clean}`;
    }
    const res = await outboundBytes(url, { timeoutMs: 10_000, maxBytes: 16 * 1024 * 1024 });
    return { buf: res.body, type: res.headers.get('content-type') || 'image/jpeg' };
  } catch { return null; }
}
