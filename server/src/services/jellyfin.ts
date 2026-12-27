// Jellyfin client — powers Movies, TV, Music, Videos sections.
// Uses an API key (server-side). Streams are proxied through Aerie so the
// user never leaves the app or sees the Jellyfin origin.
import { config } from '../config.js';
import { cached, forget, forgetPrefix } from './media-cache.js';
import type { MediaItem } from '../lib/model.js';
import { cleanTitle } from '../lib/media-title.js';
import { genreFilterParam, genreLanguage, normalizeGenreList } from '../lib/genres.js';
import { OutboundHttpError, outboundJson, outboundVoid } from './outbound-http.js';
import {
  jellyfinDeviceProfile, normalizeChapters, normalizeVideoSources,
  type ChapterMetadata, type PlaybackRequest, type VideoMediaSource,
} from './video-playback.js';

const base = () => config.jellyfin.url.replace(/\/$/, '');
const key = () => config.jellyfin.apiKey;
// Jellyfin GUIDs as they appear in DTOs. Anything spliced into an upstream URL
// by the detail/person/collection helpers must match this first.
export const HEX_ID = /^[a-f0-9]{32}$/i;

function authHeaders() {
  return {
    'X-Emby-Token': key(),
    'Accept': 'application/json',
  };
}

export function configured(): boolean { return !!key(); }

export class JellyfinRequestError extends Error {
  readonly status: number;
  readonly upstreamStatus?: number;

  constructor(status: number, upstreamStatus: number | undefined, cause?: unknown) {
    super(status === 404 ? 'media_not_found' : 'jellyfin_unavailable', { cause });
    this.name = 'JellyfinRequestError';
    this.status = status;
    this.upstreamStatus = upstreamStatus;
  }
}

function jellyfinFailure(error: unknown): unknown {
  if (error instanceof JellyfinRequestError) return error;
  if (error instanceof OutboundHttpError) {
    return new JellyfinRequestError(error.upstreamStatus === 404 ? 404 : 503, error.upstreamStatus, error);
  }
  return error;
}

function jellyfinStatusFailure(status: number): JellyfinRequestError {
  return new JellyfinRequestError(status === 404 ? 404 : 503, status);
}

export function isJellyfinNotFound(error: unknown): boolean {
  return error instanceof JellyfinRequestError
    && error.status === 404
    && error.upstreamStatus === 404;
}

async function jf(path: string, params: Record<string, any> = {}): Promise<any> {
  let url: URL;
  try { url = new URL(base() + path); }
  catch (error) { throw new JellyfinRequestError(503, undefined, error); }
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  try {
    return (await outboundJson<any>(url, {
      headers: authHeaders(), timeoutMs: 15_000, maxBytes: 8 * 1024 * 1024,
    })).body;
  } catch (error) { throw jellyfinFailure(error); }
}

async function jfVoid(value: string | URL, options: Parameters<typeof outboundVoid>[1] = {}) {
  try {
    const response = await outboundVoid(value, { ...options, requireOk: false });
    if (response.status < 200 || response.status >= 300) throw jellyfinStatusFailure(response.status);
    return response;
  } catch (error) { throw jellyfinFailure(error); }
}

let cachedUserId: string | null = null;
export async function jellyUserId(): Promise<string> {
  if (cachedUserId) return cachedUserId;
  const users = await jf('/Users');
  cachedUserId = users?.[0]?.Id || '';
  return cachedUserId!;
}

export function imageUrl(id: string, type = 'Primary', tag?: string): string {
  const width = type === 'Backdrop' ? 1280 : type === 'Thumb' ? 640 : 480;
  const q = new URLSearchParams({ w: String(width) });
  if (tag) q.set('tag', tag);
  return `/api/media/image/${id}/${type}?${q}`;
}

/** Library items with a Primary image, for the artwork warmer (paged, no user data). */
export async function* primaryArtwork(types = 'Movie,Series,MusicAlbum,MusicArtist'): AsyncGenerator<{ id: string; tag: string; type: string }> {
  const pageSize = 500;
  for (let start = 0; ; start += pageSize) {
    const data = await jf('/Items', {
      IncludeItemTypes: types, Recursive: true, HasPrimaryImage: true,
      EnableImageTypes: 'Primary', ImageTypeLimit: 1, EnableUserData: false,
      StartIndex: start, Limit: pageSize, SortBy: 'DateCreated', SortOrder: 'Descending',
    });
    const items: any[] = data?.Items || [];
    for (const it of items) if (it?.Id && it.ImageTags?.Primary) yield { id: String(it.Id), tag: String(it.ImageTags.Primary).toLowerCase(), type: String(it.Type || '') };
    if (items.length < pageSize) return;
  }
}

export function directImageUrl(id: string, type = 'Primary', maxWidth?: number): string {
  const u = new URL(`${base()}/Items/${id}/Images/${type}`);
  u.searchParams.set('api_key', key());
  u.searchParams.set('quality', '90');
  if (maxWidth) u.searchParams.set('maxWidth', String(maxWidth));
  return u.toString();
}

/** Pass through only Jellyfin's measured normalization gains. The DTO exposes
 * these in dB as NormalizationGain and (on supporting servers)
 * AlbumNormalizationGain. Peaks are not part of this contract, so Aerie never
 * invents them; positive boosts remain clipping-limited in the client. */
export function normalizationMetadata(item: unknown): MediaItem['replayGain'] | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const source = item as { NormalizationGain?: unknown; AlbumNormalizationGain?: unknown };
  const bounded = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
    && value >= -60 && value <= 24 ? value : undefined;
  const trackDb = bounded(source.NormalizationGain);
  const albumDb = bounded(source.AlbumNormalizationGain);
  if (trackDb == null && albumDb == null) return undefined;
  return {
    ...(trackDb != null ? { trackDb } : {}),
    ...(albumDb != null ? { albumDb } : {}),
  };
}

function mapItem(it: any): MediaItem {
  // Tracks without embedded art inherit their album's cover (Jellyfin exposes
  // it as AlbumId + AlbumPrimaryImageTag instead of an ImageTags entry).
  const primary = it.ImageTags?.Primary ? imageUrl(it.Id, 'Primary', it.ImageTags.Primary)
    : it.AlbumId && it.AlbumPrimaryImageTag ? imageUrl(it.AlbumId, 'Primary', it.AlbumPrimaryImageTag) : undefined;
  const thumb = it.ImageTags?.Thumb ? imageUrl(it.Id, 'Thumb', it.ImageTags.Thumb) : undefined;
  const backdrop = it.BackdropImageTags?.[0] ? imageUrl(it.Id, 'Backdrop', it.BackdropImageTags[0]) : undefined;
  return {
    id: it.Id,
    type: it.Type,
    name: cleanTitle(it.Name, it.Type),
    overview: it.Overview,
    year: it.ProductionYear,
    posterUrl: primary,
    backdropUrl: backdrop,
    thumbUrl: thumb || (!primary && !backdrop && it.Type === 'Video' ? `/api/media/video-thumbnail/${it.Id}?w=480` : undefined),
    runtimeTicks: it.RunTimeTicks,
    runtimeMinutes: it.RunTimeTicks ? Math.round(it.RunTimeTicks / 600000000) : undefined,
    // Per-user progress/played state is Aerie-owned (playback_progress) and
    // layered on by the route overlay. Jellyfin's UserData is the SHARED backend
    // account's state, so we deliberately ignore it here — no row = clean/zero.
    progressPct: 0,
    positionTicks: 0,
    playedPct: 0,
    played: false,
    seriesId: it.SeriesId || (it.Type === 'Series' ? it.Id : undefined),
    seriesName: it.SeriesName,
    seasonNumber: it.ParentIndexNumber,
    episodeNumber: it.IndexNumber,
    episodeNumberEnd: it.IndexNumberEnd ?? undefined, // multi-episode file (E5–E6)
    seasonId: it.SeasonId || undefined,
    albumArtist: it.AlbumArtist,
    album: cleanTitle(it.Album, 'MusicAlbum'),
    albumId: it.AlbumId,
    artistId: HEX_ID.test(String(it.AlbumArtists?.[0]?.Id || '')) ? String(it.AlbumArtists[0].Id) : undefined,
    replayGain: normalizationMetadata(it),
    genres: Array.isArray(it.Genres) ? normalizeGenreList(it.Genres, genreLanguage(config.translateLang), { sort: false }) : it.Genres,
    communityRating: it.CommunityRating,
  };
}

export async function listByType(includeItemTypes: string, params: Record<string, any> = {}): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    IncludeItemTypes: includeItemTypes,
    Recursive: true,
    Fields: 'Overview,Genres,ProductionYear,RunTimeTicks',
    SortBy: params.SortBy || 'SortName',
    SortOrder: params.SortOrder || 'Ascending',
    Limit: params.Limit || 200,
    ...params,
  });
  return (data.Items || []).map(mapItem);
}

/**
 * Everything by one artist, straight from Jellyfin: their albums (newest first)
 * and every song they are credited on, including albums by others
 * ("appears on"). The Music page only holds the pages it has scrolled through,
 * so the artist view must not filter that partial list.
 */
export async function artistItems(artistId: string): Promise<{ albums: MediaItem[]; songs: MediaItem[] }> {
  const [albums, songs] = await Promise.all([
    listByType('MusicAlbum', { ArtistIds: artistId, SortBy: 'ProductionYear,SortName', SortOrder: 'Descending', Limit: 500 }),
    listByType('Audio', { ArtistIds: artistId, SortBy: 'Album,ParentIndexNumber,IndexNumber,SortName', Limit: 3000 }),
  ]);
  return { albums, songs };
}

/** Songs by id, in the requested order. Batched so the `Ids=` query stays well
 * inside upstream URL limits; ids Jellyfin no longer knows are simply absent. */
export async function songsByIds(ids: string[]): Promise<MediaItem[]> {
  const found = new Map<string, MediaItem>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    for (const item of await listByType('Audio', { Ids: batch.join(','), Limit: batch.length })) found.set(item.id, item);
  }
  return ids.map(id => found.get(id)).filter(Boolean) as MediaItem[];
}

// Library pages come from Aerie's copy (media-cache): instant, refreshed from
// Jellyfin in the background once a minute old. A copy from long ago gives
// Jellyfin this moment to answer first.
export const LIST_WAIT_MS = 1200;
export async function pageByType(includeItemTypes: string, offset: number, limit: number, params: Record<string, any> = {}) {
  const uid = await jellyUserId();
  const cacheKey = `page:${base()}:${uid}:${includeItemTypes}:${offset}:${limit}:${JSON.stringify(params)}`;
  return cached(cacheKey, 60_000, () => fetchPage(uid, includeItemTypes, offset, limit, params), undefined, LIST_WAIT_MS);
}

async function fetchPage(uid: string, includeItemTypes: string, offset: number, limit: number, params: Record<string, any>) {
  const data = await jf(`/Users/${uid}/Items`, {
    IncludeItemTypes: includeItemTypes,
    Recursive: true,
    Fields: 'Overview,Genres,ProductionYear,RunTimeTicks',
    SortBy: params.SortBy || 'SortName',
    SortOrder: params.SortOrder || 'Ascending',
    ...params,
    StartIndex: Math.max(0, offset),
    Limit: Math.min(100, Math.max(1, limit)),
  });
  return { items: (data.Items || []).map(mapItem) as MediaItem[], total: Number(data.TotalRecordCount || 0) };
}

const genreCache = new Map<string, { expires: number; items: string[] }>();
export async function genres(includeItemTypes: string): Promise<string[]> {
  const uid = await jellyUserId();
  return cached(`genres:${base()}:${uid}:${includeItemTypes}`, 10 * 60_000, async () => {
    const data = await jf('/Genres', { UserId: uid, IncludeItemTypes: includeItemTypes, Recursive: true, Limit: 300, SortBy: 'SortName' });
    return (data.Items || []).map((g: any) => String(g.Name || '')).filter(Boolean) as string[];
  });
}

const fullLibraryCache = new Map<string, { expires: number; items: MediaItem[] }>();

// Full-library variant for screens that must show every title. Jellyfin caps a
// request at Limit, so keep advancing StartIndex until TotalRecordCount (or a
// short final page) says the library is complete. listByType intentionally
// remains a bounded request because assistant/automation callers use Limit as
// an actual result cap.
const fullLibraryPending = new Map<string, Promise<MediaItem[]>>();
export async function listAllByType(includeItemTypes: string, params: Record<string, any> = {}): Promise<MediaItem[]> {
  const key = `${base()}:${await jellyUserId()}:${includeItemTypes}:${JSON.stringify(params)}`;
  // The full listing (filters such as Unwatched / My list page through it) is kept too.
  return cached(`all:${key}`, 5 * 60_000, () => listAllFresh(key, includeItemTypes, params), undefined, LIST_WAIT_MS);
}

async function listAllFresh(key: string, includeItemTypes: string, params: Record<string, any>): Promise<MediaItem[]> {
  const pending = fullLibraryPending.get(key);
  if (pending) return pending;
  const task = loadAllByType(includeItemTypes, params);
  fullLibraryPending.set(key, task);
  try { return await task; } finally { if (fullLibraryPending.get(key) === task) fullLibraryPending.delete(key); }
}

export async function searchCandidates(): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const types = 'Movie,Series,Audio,MusicAlbum';
  const cached = fullLibraryCache.get(`${uid}:${types}:{}`);
  if (!cached || cached.expires < Date.now()) void listAllByType(types).catch(() => {});
  return cached?.items || [];
}

async function loadAllByType(includeItemTypes: string, params: Record<string, any> = {}): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const cacheKey = `${uid}:${includeItemTypes}:${JSON.stringify(params)}`;
  const cached = fullLibraryCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.items;

  const pageSize = 500;
  const out: any[] = [];
  const seen = new Set<string>();
  let startIndex = 0;

  while (true) {
    const data = await jf(`/Users/${uid}/Items`, {
      IncludeItemTypes: includeItemTypes,
      Recursive: true,
      Fields: 'Overview,Genres,ProductionYear,RunTimeTicks',
      SortBy: params.SortBy || 'SortName',
      SortOrder: params.SortOrder || 'Ascending',
      ...params,
      StartIndex: startIndex,
      Limit: pageSize,
    });
    const batch = Array.isArray(data.Items) ? data.Items : [];
    const before = out.length;
    for (const item of batch) {
      const id = String(item?.Id || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(item);
    }

    startIndex += batch.length;
    const total = Number(data.TotalRecordCount);
    if (batch.length === 0
      || out.length === before
      || batch.length < pageSize
      || (Number.isFinite(total) && startIndex >= total)) break;
  }

  const items = out.map(mapItem);
  // Filtered browse (person/studio/year/letter) multiplies the keys; drop the
  // expired ones so distinct filters cannot grow this map without bound.
  if (fullLibraryCache.size > 40) for (const [k, v] of fullLibraryCache) if (v.expires < Date.now()) fullLibraryCache.delete(k);
  fullLibraryCache.set(cacheKey, { expires: Date.now() + 60_000, items });
  return items;
}

export async function resumeItems(mediaType: 'Video' | 'Audio'): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items/Resume`, {
    MediaTypes: mediaType,
    Limit: 20,
    Fields: 'Overview,ProductionYear,RunTimeTicks',
  });
  return (data.Items || []).map(mapItem);
}

async function confirmedMissing(uid: string, id: string): Promise<boolean> {
  try {
    const data = await jf(`/Users/${uid}/Items`, { Ids: id, Limit: 1, Recursive: true });
    return Array.isArray(data?.Items) && data.Items.length === 0;
  } catch { return false; }
}

export async function itemDetail(id: string): Promise<MediaItem & { children?: MediaItem[] }> {
  const uid = await jellyUserId();
  let it: any;
  try { it = await jf(`/Users/${uid}/Items/${encodeURIComponent(id)}`); }
  catch (error) {
    // Jellyfin answers 400 for an id that is not a GUID and 500 (not 404) for
    // an unknown GUID, which reached clients as 503 jellyfin_unavailable. A 400
    // is deterministic; a 500 only counts once the id-filtered listing confirms
    // that nothing matches. upstreamStatus stays 400/500 on purpose so
    // isJellyfinNotFound() — which deletes progress rows — never fires on this.
    const upstream = error instanceof JellyfinRequestError ? error.upstreamStatus : undefined;
    if (upstream === 400 || (upstream === 500 && await confirmedMissing(uid, id))) throw new JellyfinRequestError(404, upstream, error);
    throw error;
  }
  const base = mapItem(it);
  return base;
}

export async function itemPath(id: string): Promise<string> {
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`, { Fields: 'Path' });
  return String(it?.Path || '');
}

export async function children(parentId: string): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    ParentId: parentId, Fields: 'Overview,RunTimeTicks', SortBy: 'SortName',
  });
  return (data.Items || []).map(mapItem);
}

export async function episodes(seriesId: string): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    ParentId: seriesId,
    IncludeItemTypes: 'Episode',
    Recursive: true,
    Fields: 'Overview,ProductionYear,RunTimeTicks',
    SortBy: 'ParentIndexNumber,IndexNumber,SortName',
    SortOrder: 'Ascending',
  });
  return (data.Items || []).map(mapItem).sort((a: MediaItem, b: MediaItem) =>
    (a.seasonNumber || 0) - (b.seasonNumber || 0)
    || (a.episodeNumber || 0) - (b.episodeNumber || 0)
    || a.name.localeCompare(b.name));
}

export function streamUrl(id: string, isAudio = false): string {
  // HLS master for video, direct for audio — both proxied.
  return `/api/media/stream/${id}${isAudio ? '?audio=1' : ''}`;
}

// Audio + subtitle tracks for a video (for the player's track pickers).
export async function mediaStreams(id: string, mediaSourceId?: string): Promise<{ audio: any[]; subtitles: any[] }> {
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`);
  const sources = Array.isArray(it?.MediaSources) ? it.MediaSources : [];
  const src = mediaSourceId ? sources.find((source: any) => String(source?.Id) === mediaSourceId) : sources[0];
  if (mediaSourceId && !src) throw Object.assign(new Error('invalid_media_source'), { status: 400 });
  const streams = src?.MediaStreams || [];
  const audio = streams.filter((s: any) => s.Type === 'Audio').map((s: any) => ({
    index: s.Index, name: s.DisplayTitle || s.Language || `Audio ${s.Index}`, lang: s.Language, codec: s.Codec,
    channels: Number.isInteger(s.Channels) && s.Channels > 0 && s.Channels <= 32 ? s.Channels : null,
    bitrate: Number.isInteger(s.BitRate) && s.BitRate > 0 && s.BitRate <= 10_000_000 ? s.BitRate : null,
    default: s.IsDefault,
  }));
  const subtitles = streams.filter((s: any) => s.Type === 'Subtitle').map((s: any) => ({
    index: s.Index, name: s.DisplayTitle || s.Language || `Subtitle ${s.Index}`, lang: s.Language, codec: s.Codec,
    default: s.IsDefault, forced: s.IsForced,
    // Picture subtitles cannot be converted to VTT; the player asks for them burned in instead.
    image: s.IsTextSubtitleStream === false,
    mediaSourceId: src?.Id || id, url: `/api/media/subtitle/${id}/${src?.Id || id}/${s.Index}`,
  }));
  return { audio, subtitles };
}

/** Ask Jellyfin to evaluate the actual browser profile, then expose only the
 * normalized source fields Aerie needs for its credential-free playback plan. */
export async function videoPlaybackSources(id: string, request?: PlaybackRequest): Promise<VideoMediaSource[]> {
  const uid = await jellyUserId();
  let response: any;
  if (!request) {
    response = await jf(`/Items/${encodeURIComponent(id)}/PlaybackInfo`, { UserId: uid });
  } else {
    const url = new URL(`${base()}/Items/${encodeURIComponent(id)}/PlaybackInfo`);
    try {
      response = (await outboundJson<any>(url, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          UserId: uid,
          MaxStreamingBitrate: request.capabilities.maxStreamingBitrate || 120_000_000,
          AudioStreamIndex: request.audioStreamIndex,
          MaxAudioChannels: request.capabilities.maxAudioChannels,
          MediaSourceId: request.sourceId,
          DeviceProfile: jellyfinDeviceProfile(request),
          EnableDirectPlay: request.capabilities.allowDirectPlay,
          EnableDirectStream: true,
          EnableTranscoding: true,
          AllowVideoStreamCopy: true,
          AllowAudioStreamCopy: true,
        }),
        timeoutMs: 15_000,
        maxBytes: 8 * 1024 * 1024,
      })).body;
    } catch (error) { throw jellyfinFailure(error); }
  }
  return normalizeVideoSources(response?.MediaSources);
}

/** Tell Jellyfin that an Aerie HLS session is over so its VOD transcode does
 * not keep consuming a hardware encoder after the browser disconnects. */
export async function stopVideoPlayback(id: string, playSessionId: string): Promise<void> {
  const url = new URL(`${base()}/Sessions/Playing/Stopped`);
  await jfVoid(url, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ ItemId: id, PlaySessionId: playSessionId }),
    timeoutMs: 10_000,
  });
}

const SUBTITLE_PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function validSubtitleSource(id: unknown, mediaSourceId: unknown, index: unknown): boolean {
  return typeof id === 'string' && SUBTITLE_PATH_ID.test(id)
    && typeof mediaSourceId === 'string' && SUBTITLE_PATH_ID.test(mediaSourceId)
    && Number.isSafeInteger(index) && (index as number) >= 0;
}

/** `startSec`: for a stream that starts there, so its clock says 0 at that place. */
export function directSubtitleUrl(id: string, mediaSourceId: string, index: number, startSec = 0): string {
  // These are path segments of an API-key bearing request: "../" or "?" in a
  // client-supplied source id would redirect it to another Jellyfin endpoint.
  if (!validSubtitleSource(id, mediaSourceId, index)) throw new Error('invalid subtitle source');
  return `${base()}/Videos/${encodeURIComponent(id)}/${encodeURIComponent(mediaSourceId)}/Subtitles/${index}/${Math.round(startSec * 1e7)}/Stream.vtt?api_key=${key()}`;
}

export function directVideoStreamUrl(id: string, mediaSourceId?: string): string {
  const url = new URL(`${base()}/Videos/${encodeURIComponent(id)}/stream`);
  url.searchParams.set('Static', 'true');
  url.searchParams.set('api_key', key());
  if (mediaSourceId) url.searchParams.set('MediaSourceId', mediaSourceId);
  return url.toString();
}

// Progressive MP4 for Google Cast (no CORS requirements, unlike HLS). Direct-play
// the original file when it's already Cast-compatible — that path supports Range
// requests so the TV can seek and resume; otherwise fall back to a live ffmpeg
// transcode, which is not seekable (no Content-Length/Range), so resume is done
// server-side via StartTimeTicks and the TV timeline starts at 0.
// `remote`: the TV fetches it over the internet, where a very big file stutters.
export async function castSource(id: string, startSec = 0, { remote = false } = {}): Promise<{ url: string; contentType: string; canSeek: boolean }> {
  try {
    const uid = await jellyUserId();
    const it = await jf(`/Users/${uid}/Items/${id}`);
    const src = it.MediaSources?.[0];
    const container = String(src?.Container || '').toLowerCase();
    const streams = src?.MediaStreams || [];
    const v = streams.find((s: any) => s.Type === 'Video');
    const a = streams.find((s: any) => s.Type === 'Audio');
    const fps = Number(v?.RealFrameRate || v?.AverageFrameRate) || 25;
    // What every Chromecast plays (developers.google.com/cast/docs/media): H.264 up to High
    // 4.1, so 1080p at 30 or 720p at 60 pictures a second, 8-bit, with stereo sound.
    const direct = /(^|,)(mp4|mov|m4v)(,|$)/.test(container)
      && v && /h264|avc/i.test(v.Codec || '') && (v.Width || 0) <= 1920 && (v.Height || 0) <= 1080
      && (Number(v.BitDepth) || 8) === 8 && /^(|(constrained )?baseline|main|high)$/i.test(v.Profile || '') && (Number(v.Level) || 41) <= 41
      && fps <= ((v.Height || 0) <= 720 ? 61 : 31)
      && (!a || (/aac|mp3/i.test(a.Codec || '') && (a.Channels || 2) <= 2))
      && !(remote && Number(src.Bitrate) > 12_000_000);
    if (direct) {
      return {
        url: `${base()}/Videos/${id}/stream.mp4?Static=true&api_key=${key()}&MediaSourceId=${src.Id}`,
        contentType: 'video/mp4',
        canSeek: true,
      };
    }
  } catch (error) {
    if (isJellyfinNotFound(error)) throw error;
    // Metadata outages do not have to block a best-effort transcode URL.
  }
  const st = startSec > 0 ? `&StartTimeTicks=${Math.round(startSec * 1e7)}` : '';
  return {
    url: `${base()}/Videos/${id}/stream.mp4?api_key=${key()}&VideoCodec=h264&Profile=high&Level=41&MaxVideoBitDepth=8&MaxFramerate=30&AudioCodec=aac&MaxWidth=1920&MaxHeight=1080&MaxAudioChannels=2&VideoBitrate=${remote ? 8_000_000 : 12_000_000}&AudioBitrate=192000${st}`,
    contentType: 'video/mp4',
    canSeek: false,
  };
}

/** A film for a DLNA TV (Samsung). These read mkv and HEVC themselves, so most films
 * go out untouched: full quality, jumping works and the server has nothing to do.
 * Only what the TV cannot decode is converted (DTS/TrueHD sound, Dolby Vision
 * without a normal HDR layer), and then as little as possible. */
export async function dlnaSource(id: string, startSec = 0): Promise<{ url: string; contentType: string; canSeek: boolean }> {
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`);
  const src = it.MediaSources?.[0];
  const streams: any[] = src?.MediaStreams || [];
  const v = streams.find(s => s.Type === 'Video');
  const audio = streams.filter(s => s.Type === 'Audio');
  const a = audio.find(s => s.Index === src?.DefaultAudioStreamIndex) || audio.find(s => s.IsDefault) || audio[0];
  const container = String(src?.Container || '').toLowerCase();
  const type = /mkv|matroska/.test(container) ? 'video/x-mkv' : /mp4|m4v|mov/.test(container) ? 'video/mp4'
    : /^(ts|mpegts|m2ts)$/.test(container) ? 'video/mpeg' : null;
  const depth = Number(v?.BitDepth) || 8;
  const videoOk = !!v && String(v.VideoRangeType || '') !== 'DOVI'
    && ((/^(h264|avc)/i.test(v.Codec || '') && depth === 8) || (/^(hevc|h265)/i.test(v.Codec || '') && depth <= 10));
  const audioOk = !a || /^(aac|ac3|eac3|mp3)$/i.test(a.Codec || '');
  if (src?.Id && type && videoOk && audioOk) {
    return { url: `${base()}/Videos/${id}/stream?Static=true&api_key=${key()}&MediaSourceId=${src.Id}`, contentType: type, canSeek: true };
  }
  const st = startSec > 0 ? `&StartTimeTicks=${Math.round(startSec * 1e7)}` : '';
  const picture = videoOk
    ? `&VideoCodec=${/^h/i.test(v.Codec) && /hevc|h265/i.test(v.Codec) ? 'hevc' : 'h264'}&AllowVideoStreamCopy=true`
    : '&VideoCodec=h264&AllowVideoStreamCopy=false&MaxWidth=1920&VideoBitrate=15000000';
  return {
    url: `${base()}/Videos/${id}/stream.ts?api_key=${key()}${src?.Id ? `&MediaSourceId=${src.Id}` : ''}${picture}&AudioCodec=ac3&MaxAudioChannels=6&AudioBitrate=640000${st}`,
    contentType: 'video/mpeg', canSeek: false,
  };
}

// Progressive audio for Google Cast. Direct-play the common Cast-supported
// containers so Range seeking works; transcode anything else to MP3. A live
// transcode resumes server-side because its response is not Range-seekable.
export async function castAudioSource(id: string, startSec = 0): Promise<{ url: string; contentType: string; canSeek: boolean }> {
  try {
    const uid = await jellyUserId();
    const it = await jf(`/Users/${uid}/Items/${id}`);
    const src = it.MediaSources?.[0];
    // An m4a is listed as "mov,mp4,m4a,3gp,3g2,mj2", and may hold AAC or Apple Lossless.
    // A speaker plays only the first, so the codec decides together with the container.
    const containers = String(src?.Container || '').toLowerCase().split(',');
    const contentTypes: Record<string, string> = {
      mp3: 'audio/mpeg', aac: 'audio/aac', m4a: 'audio/mp4', m4b: 'audio/mp4',
      mp4: 'audio/mp4', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg',
      oga: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm',
    };
    const container = containers.find(name => contentTypes[name]) || '';
    const sound = (src?.MediaStreams || []).find((s: any) => s.Type === 'Audio');
    const playable = !sound || (/^(mp3|aac|flac|opus|vorbis|pcm_s16le)$/i.test(sound.Codec || '')
      && (sound.SampleRate || 48_000) <= 96_000 && (sound.BitDepth || 16) <= 24 && (sound.Channels || 2) <= 2);
    if (src?.Id && container && playable) {
      return {
        url: `${base()}/Audio/${id}/stream?Static=true&api_key=${key()}&MediaSourceId=${src.Id}`,
        contentType: contentTypes[container],
        canSeek: true,
      };
    }
  } catch (error) {
    if (isJellyfinNotFound(error)) throw error;
    // Metadata outages do not have to block a best-effort transcode URL.
  }

  const uid = await jellyUserId();
  const st = startSec > 0 ? `&StartTimeTicks=${Math.round(startSec * 1e7)}` : '';
  return {
    url: `${base()}/Audio/${id}/universal?api_key=${key()}&UserId=${uid}&DeviceId=aerie-cast`
      + `&Container=mp3&TranscodingContainer=mp3&TranscodingProtocol=http&AudioCodec=mp3&MaxStreamingBitrate=320000${st}`,
    contentType: 'audio/mpeg',
    canSeek: false,
  };
}

export function directStreamUrl(id: string, isAudio: boolean): string {
  if (isAudio) {
    return `${base()}/Audio/${id}/universal?api_key=${key()}&UserId=&Container=mp3,aac,flac&AudioCodec=aac&TranscodingContainer=ts&TranscodingProtocol=hls&MaxStreamingBitrate=320000`;
  }
  return `${base()}/Videos/${id}/master.m3u8?api_key=${key()}&MediaSourceId=${id}&VideoCodec=h264&AudioCodec=aac,mp3&TranscodingMaxAudioChannels=2&SegmentContainer=ts&MinSegments=1`;
}

export async function reportProgress(id: string, positionTicks: number) {
  try {
    const uid = await jellyUserId();
    // The UserData endpoint reliably persists the resume position (the
    // /Sessions/Playing lifecycle needs a real device session and doesn't stick
    // with a bare API key). This is what makes "Continue watching" work.
    await jfVoid(`${base()}/UserItems/${id}/UserData?userId=${uid}`, {
      method: 'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ PlaybackPositionTicks: Math.round(positionTicks) }),
      timeoutMs: 10_000,
    });
  } catch { /* best-effort */ }
}

// Mark an item fully played / unplayed (for the "mark watched" affordance).
export async function setPlayed(id: string, played: boolean) {
  try {
    const uid = await jellyUserId();
    await jfVoid(`${base()}/UserPlayedItems/${id}?userId=${uid}`, {
      method: played ? 'POST' : 'DELETE', headers: authHeaders(), timeoutMs: 10_000,
    });
  } catch { /* */ }
}

// Recommendations: "Because you watched", Next Up (TV), and suggestions.
export async function recommendations(): Promise<{ nextUp: MediaItem[]; suggestions: MediaItem[]; recentlyAdded: MediaItem[] }> {
  const uid = await jellyUserId();
  const [nextUpRaw, sugRaw, recentRaw] = await Promise.all([
    jf('/Shows/NextUp', { UserId: uid, Limit: 20, Fields: 'Overview,ProductionYear' }).catch(() => ({ Items: [] })),
    jf(`/Users/${uid}/Suggestions`, { Limit: 20, Type: 'Movie,Series', Fields: 'Overview,ProductionYear' }).catch(() => ({ Items: [] })),
    jf(`/Users/${uid}/Items`, { IncludeItemTypes: 'Movie,Series', Recursive: true, SortBy: 'DateCreated', SortOrder: 'Descending', Limit: 20, Fields: 'Overview,ProductionYear' }).catch(() => ({ Items: [] })),
  ]);
  return {
    nextUp: (nextUpRaw.Items || []).map(mapItem),
    suggestions: (sugRaw.Items || []).map(mapItem),
    recentlyAdded: (recentRaw.Items || []).map(mapItem),
  };
}

/** Jellyfin's own suggestions. Fails when Jellyfin does, so a caller can keep its last good list. */
export async function recommendationCatalog(): Promise<{ suggestions: MediaItem[] }> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Suggestions`, { Limit: 20, Type: 'Movie,Series', Fields: 'Overview,ProductionYear' });
  return { suggestions: (data.Items || []).map(mapItem) };
}

const TITLE_FIELDS = 'Overview,Genres,ProductionYear,RunTimeTicks';

/** "More like this" for a movie or show, complete enough to open a title from it. */
export async function similar(id: string): Promise<MediaItem[]> {
  // Without a user Jellyfin 12 answers with an empty list for every movie.
  const data = await jf(`/Items/${id}/Similar`, { UserId: await jellyUserId(), Limit: 16, Fields: TITLE_FIELDS });
  return (data.Items || []).map(mapItem);
}

/** "Play similar": Jellyfin's instant mix for a song, album or artist, with a song
 * of the chosen item itself first. The mix is random on purpose, so it is not cached. */
export async function similarSongs(id: string, limit = 50): Promise<MediaItem[]> {
  const seed = await itemDetail(id);
  if (!['Audio', 'MusicAlbum', 'MusicArtist'].includes(seed.type)) throw Object.assign(new Error('not_music'), { status: 400 });
  const first = seed.type === 'Audio' ? seed
    : (await listByType('Audio', seed.type === 'MusicAlbum'
      ? { ParentId: id, SortBy: 'ParentIndexNumber,IndexNumber,SortName', Limit: 1 }
      : { ArtistIds: id, SortBy: 'Random', Limit: 1 }))[0];
  if (!first) return [];

  // The same recording is often in the library twice (album and compilation).
  const songs = new Map<string, MediaItem>();
  const add = (items: MediaItem[]) => {
    for (const song of items) {
      const key = `${song.name}|${song.albumArtist || ''}`.toLowerCase();
      if (song.type === 'Audio' && songs.size < limit && !songs.has(key)) songs.set(key, song);
    }
  };
  add([first]);

  let failure: unknown;
  try {
    const mix = await jf(`/Items/${id}/InstantMix`, { UserId: await jellyUserId(), Limit: limit, Fields: TITLE_FIELDS });
    add((mix.Items || []).map(mapItem));
  } catch (error) { failure = error; }
  if (songs.size > 1) return [...songs.values()];

  // No mix (songs without genre tags get none): the same artist, then the same genre.
  const artist = seed.type === 'MusicArtist' ? id : first.artistId;
  const genres = [...new Set([...(seed.genres || []), ...(first.genres || [])])].slice(0, 3);
  const related = await Promise.all([
    artist ? listByType('Audio', { ArtistIds: artist, SortBy: 'Random', Limit: limit }) : [],
    genres.length ? listByType('Audio', { Genres: genres.map(genreFilterParam).join('|'), SortBy: 'Random', Limit: limit }) : [],
  ]);
  related.forEach(add);
  // The item itself exists, so never report this as a 404: that would clear its progress.
  if (failure && songs.size < 2) throw new JellyfinRequestError(503, undefined, failure);
  return [...songs.values()];
}

export async function search(term: string): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    SearchTerm: term, Recursive: true, Limit: 24,
    IncludeItemTypes: 'Movie,Series,Audio,MusicAlbum',
    Fields: 'ProductionYear',
  });
  return (data.Items || []).map(mapItem);
}

// Episodes are searched separately (and capped low) so a common episode title
// like "Pilot" cannot push every movie/series out of the mixed result limit.
export async function searchEpisodes(term: string, limit = 8): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    SearchTerm: term, Recursive: true, Limit: Math.min(24, Math.max(1, Math.floor(limit))),
    IncludeItemTypes: 'Episode',
    Fields: 'ProductionYear',
  });
  return (data.Items || []).map(mapItem);
}

export interface MediaPerson { id: string; name: string; role?: string; type?: string; imageUrl?: string }

function personImageUrl(id: string, tag?: unknown): string | undefined {
  const t = String(tag || '');
  return HEX_ID.test(t) ? `/api/media/person-image/${id}?tag=${t.toLowerCase()}` : undefined;
}

function mapPerson(p: any): MediaPerson | null {
  const id = String(p?.Id || '');
  const name = String(p?.Name || '').slice(0, 200);
  if (!HEX_ID.test(id) || !name) return null;
  return {
    id, name,
    role: p.Role ? String(p.Role).slice(0, 200) : undefined,
    type: p.Type && p.Type !== 'Person' ? String(p.Type).slice(0, 40) : undefined,
    imageUrl: personImageUrl(id, p.PrimaryImageTag || p.ImageTags?.Primary),
  };
}

export async function searchPeople(term: string, limit = 6): Promise<MediaPerson[]> {
  const uid = await jellyUserId();
  const data = await jf('/Persons', { searchTerm: term, userId: uid, limit: Math.min(20, Math.max(1, Math.floor(limit))) });
  return (data.Items || []).map(mapPerson).filter(Boolean) as MediaPerson[];
}

export function directPersonImageUrl(id: string, maxWidth?: number): string {
  if (!HEX_ID.test(id)) throw new JellyfinRequestError(404, undefined);
  return directImageUrl(id, 'Primary', maxWidth);
}

export interface MediaVersion {
  name: string; resolution?: string; videoCodec?: string; container?: string;
  sizeBytes?: number; path?: string;
  audio: { lang?: string; codec?: string; channels?: number; title?: string }[];
  subs: { lang?: string; codec?: string; title?: string }[];
}
export interface MediaExtras {
  people: MediaPerson[];
  studios: { id: string; name: string }[];
  officialRating?: string;
  tagline?: string;
  premiereDate?: string;
  trailerUrl?: string;
  versions: MediaVersion[];
}

/** Trailers are external links only. Accept nothing but a plain http(s) URL
 * without credentials, so a poisoned metadata field can never become a
 * `javascript:` href or point the browser at an internal service with a login. */
export function safeTrailerUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 500) return undefined;
  try {
    const url = new URL(value.trim());
    // Public host names only: no bare/internal names and no IP literals.
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password
      || !url.hostname.includes('.') || /^[\d.]+$|^\[/.test(url.hostname)) return undefined;
    return url.toString();
  } catch { return undefined; }
}

function resolutionLabel(width?: number, height?: number): string | undefined {
  const w = Number(width) || 0, h = Number(height) || 0;
  if (!w && !h) return undefined;
  if (w >= 3800 || h >= 2000) return '4K';
  if (w >= 1900 || h >= 1000) return '1080p';
  if (w >= 1260 || h >= 700) return '720p';
  return h ? `${h}p` : undefined;
}

const short = (value: unknown, max = 80) => value == null || value === '' ? undefined : String(value).slice(0, max);

export function mapVersions(sources: unknown, includeFileFacts: boolean): MediaVersion[] {
  if (!Array.isArray(sources)) return [];
  return sources.slice(0, 12).map((source: any, index: number) => {
    const streams: any[] = Array.isArray(source?.MediaStreams) ? source.MediaStreams : [];
    const video = streams.find(s => s?.Type === 'Video');
    // Jellyfin sometimes names a version after its file; never hand members a
    // server path ("/data/movies/…") through the version label.
    const rawName = String(source?.Name || '');
    const label = !includeFileFacts && /[\\/]/.test(rawName)
      ? rawName.split(/[\\/]/).filter(Boolean).pop()?.replace(/\.[a-z0-9]{2,4}$/i, '') : rawName;
    return {
      name: short(label, 160) || `Version ${index + 1}`,
      resolution: resolutionLabel(video?.Width, video?.Height),
      videoCodec: short(video?.Codec, 24),
      container: short(source?.Container, 24),
      // File size and location describe the server's disk, not the title.
      ...(includeFileFacts && Number.isFinite(Number(source?.Size)) && Number(source.Size) > 0 ? { sizeBytes: Number(source.Size) } : {}),
      ...(includeFileFacts && source?.Path ? { path: String(source.Path).slice(0, 1000) } : {}),
      audio: streams.filter(s => s?.Type === 'Audio').slice(0, 24).map(s => ({
        lang: short(s.Language, 16), codec: short(s.Codec, 24),
        channels: Number.isFinite(Number(s.Channels)) && Number(s.Channels) > 0 ? Number(s.Channels) : undefined,
        title: short(s.DisplayTitle, 120),
      })),
      subs: streams.filter(s => s?.Type === 'Subtitle').slice(0, 60).map(s => ({
        lang: short(s.Language, 16), codec: short(s.Codec, 24), title: short(s.DisplayTitle, 120),
      })),
    };
  });
}

export async function itemExtras(id: string, includeFileFacts = false): Promise<MediaExtras> {
  if (!HEX_ID.test(id)) throw new JellyfinRequestError(404, undefined);
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`, {
    Fields: 'People,Studios,RemoteTrailers,OfficialRating,PremiereDate,MediaSources,Taglines,ProviderIds',
  });
  const trailers: any[] = Array.isArray(it?.RemoteTrailers) ? it.RemoteTrailers : [];
  const premiere = typeof it?.PremiereDate === 'string' && !Number.isNaN(Date.parse(it.PremiereDate)) ? it.PremiereDate.slice(0, 10) : undefined;
  return {
    people: (Array.isArray(it?.People) ? it.People : []).slice(0, 40).map(mapPerson).filter(Boolean) as MediaPerson[],
    studios: (Array.isArray(it?.Studios) ? it.Studios : []).slice(0, 8)
      .map((s: any) => ({ id: String(s?.Id || ''), name: String(s?.Name || '').slice(0, 120) }))
      .filter((s: { id: string; name: string }) => s.name && HEX_ID.test(s.id)),
    officialRating: short(it?.OfficialRating, 24),
    tagline: short(Array.isArray(it?.Taglines) ? it.Taglines[0] : undefined, 300),
    premiereDate: premiere,
    trailerUrl: trailers.map(t => safeTrailerUrl(t?.Url)).find(Boolean),
    versions: mapVersions(it?.MediaSources, includeFileFacts),
  };
}

// Jellyfin has no "parent BoxSet" field on a movie, so membership is derived
// once from the BoxSets themselves and kept in memory. Stale data keeps being
// served while one background refresh runs, so opening a detail never waits on
// a library-wide walk after the first build.
interface BoxSetIndex { expires: number; byItem: Map<string, string>; sets: Map<string, { id: string; name: string; items: MediaItem[] }> }
let boxSetIndex: BoxSetIndex | null = null;
let boxSetPending: Promise<BoxSetIndex> | null = null;

async function buildBoxSetIndex(): Promise<BoxSetIndex> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, { IncludeItemTypes: 'BoxSet', Recursive: true, SortBy: 'SortName', Limit: 400 });
  const boxSets: any[] = (Array.isArray(data?.Items) ? data.Items : []).filter((b: any) => HEX_ID.test(String(b?.Id || '')));
  const index: BoxSetIndex = { expires: Date.now() + 10 * 60_000, byItem: new Map(), sets: new Map() };
  for (let i = 0; i < boxSets.length; i += 4) {
    await Promise.all(boxSets.slice(i, i + 4).map(async box => {
      try {
        const kids = await jf(`/Users/${uid}/Items`, {
          ParentId: box.Id, Fields: 'Overview,Genres,ProductionYear,RunTimeTicks', SortBy: 'PremiereDate,ProductionYear,SortName', Limit: 100,
        });
        const items: MediaItem[] = (kids.Items || []).map(mapItem).filter((m: MediaItem) => m.type === 'Movie' || m.type === 'Series');
        if (items.length < 2) return;
        index.sets.set(box.Id, { id: box.Id, name: String(box.Name || '').slice(0, 200), items });
        for (const item of items) if (!index.byItem.has(item.id)) index.byItem.set(item.id, box.Id);
      } catch { /* one unreadable box set must not hide the others */ }
    }));
  }
  return index;
}

export async function collectionFor(itemId: string, waitMs = 4000): Promise<{ id: string; name: string; items: MediaItem[] } | null> {
  if (!boxSetIndex || boxSetIndex.expires < Date.now()) {
    if (!boxSetPending) {
      const task = buildBoxSetIndex().then(index => { boxSetIndex = index; return index; });
      boxSetPending = task;
      void task.catch(() => {}).finally(() => { if (boxSetPending === task) boxSetPending = null; });
    }
    if (!boxSetIndex) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([boxSetPending, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]); }
      catch { /* no collections is a valid answer when Jellyfin is struggling */ }
      finally { clearTimeout(timer); }
    }
  }
  const setId = boxSetIndex?.byItem.get(itemId.toLowerCase());
  return setId ? boxSetIndex!.sets.get(setId) || null : null;
}

/** Movies/series by id in the requested order; ids Jellyfin no longer knows are absent. */
export async function videosByIds(ids: string[]): Promise<MediaItem[]> {
  const found = new Map<string, MediaItem>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100).filter(id => HEX_ID.test(id));
    if (!batch.length) continue;
    for (const item of await listByType('Movie,Series', { Ids: batch.join(','), Limit: batch.length })) found.set(item.id, item);
  }
  return ids.map(id => found.get(id)).filter(Boolean) as MediaItem[];
}

// A car voice query must not lose music matches because movies and series used
// up Jellyfin's small, mixed-media search result limit. Keep this separate from
// the general Aerie search so Android Auto always receives a useful audio-only
// result set (songs first, with albums available as playable queues).
export async function searchAudio(term: string, limit = 60): Promise<MediaItem[]> {
  const uid = await jellyUserId();
  const data = await jf(`/Users/${uid}/Items`, {
    SearchTerm: term,
    Recursive: true,
    Limit: Math.min(100, Math.max(1, Math.floor(limit))),
    IncludeItemTypes: 'Audio,MusicAlbum,MusicArtist',
    Fields: 'RunTimeTicks,Genres',
  });
  return (data.Items || []).map(mapItem);
}

export async function transcodingStatus() {
  if (!configured()) return { configured: false, hardwareAcceleration: 'none', active: [], directPlaying: 0 };
  const [sessions, encoding, info] = await Promise.all([
    jf('/Sessions', { ActiveWithinSeconds: 600 }).catch(() => []),
    jf('/System/Configuration/encoding').catch(() => ({})),
    jf('/System/Info').catch(() => ({})),
  ]);
  const all = Array.isArray(sessions) ? sessions : [];
  const active = all.filter((s: any) => s.NowPlayingItem).map((s: any) => {
    const t = s.TranscodingInfo || {};
    return {
      id: String(s.Id || ''), device: s.DeviceName || s.Client || 'Unknown device', title: s.NowPlayingItem?.Name || 'Unknown title',
      mediaType: s.NowPlayingItem?.MediaType || s.NowPlayingItem?.Type,
      method: t.IsVideoDirect ? 'Direct play' : t.IsAudioDirect && t.IsVideoDirect !== false ? 'Direct stream' : t.VideoCodec || t.AudioCodec ? 'Transcoding' : 'Direct play',
      hardwareAcceleration: t.HardwareAccelerationType || null, videoCodec: t.VideoCodec || null, audioCodec: t.AudioCodec || null,
      width: t.Width || null, height: t.Height || null, completionPct: t.CompletionPercentage || null,
      reasons: Array.isArray(t.TranscodeReasons) ? t.TranscodeReasons : [],
    };
  });
  const hw = String(encoding.HardwareAccelerationType || encoding.EncodingThreadCount === -1 && encoding.EnableHardwareEncoding ? 'enabled' : 'none');
  return {
    configured: true, serverVersion: info.Version || null, hardwareAcceleration: hw || 'none',
    hardwareEncoding: !!encoding.EnableHardwareEncoding, active,
    transcoding: active.filter((s: any) => s.method === 'Transcoding').length,
    directPlaying: active.filter((s: any) => s.method !== 'Transcoding').length,
  };
}

export async function libraryScanStatus() {
  if (!configured()) return { configured: false, running: false, progress: 0, libraries: [] };
  const [tasks, folders] = await Promise.all([
    jf('/ScheduledTasks').catch(() => []), jf('/Library/VirtualFolders').catch(() => []),
  ]);
  const scan = (Array.isArray(tasks) ? tasks : []).find((t: any) => /scan media library/i.test(t.Name || '') || /RefreshLibrary/i.test(t.Key || ''));
  return {
    configured: true, running: scan?.State === 'Running', progress: Number(scan?.CurrentProgressPercentage || 0),
    lastResult: scan?.LastExecutionResult ? { status: scan.LastExecutionResult.Status, start: scan.LastExecutionResult.StartTimeUtc, end: scan.LastExecutionResult.EndTimeUtc, error: scan.LastExecutionResult.ErrorMessage } : null,
    libraries: (Array.isArray(folders) ? folders : []).map((f: any) => ({ name: f.Name, type: f.CollectionType || 'mixed', paths: f.Locations || [] })),
  };
}

export async function startLibraryScan() {
  await jfVoid(`${base()}/Library/Refresh`, {
    method: 'POST', headers: authHeaders(), timeoutMs: 15_000,
  });
}

export async function chapters(id: string): Promise<ChapterMetadata[]> {
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`, { Fields: 'Chapters,RunTimeTicks' });
  return normalizeChapters(it?.Chapters, it?.RunTimeTicks);
}

export async function metadata(id: string) {
  const uid = await jellyUserId();
  const it = await jf(`/Users/${uid}/Items/${id}`, { Fields: 'Path,Genres,Overview,Studios,ProviderIds,DateCreated' });
  return {
    id: it.Id, name: it.Name || '', sortName: it.SortName || '', overview: it.Overview || '', year: it.ProductionYear || null,
    genres: it.Genres || [], communityRating: it.CommunityRating || null, officialRating: it.OfficialRating || '',
    path: it.Path || '', type: it.Type || '', locked: !!it.LockData,
  };
}

export async function updateMetadata(id: string, changes: Record<string, any>) {
  const uid = await jellyUserId();
  const current = await jf(`/Users/${uid}/Items/${id}`, { Fields: 'Path,Genres,Overview,Studios,ProviderIds' });
  const body = { ...current, ...changes, Id: id };
  await jfVoid(`${base()}/Items/${id}`, {
    method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(body), timeoutMs: 15_000,
  });
  // The edit must show at once: drop the copies that could hold this item.
  fullLibraryCache.clear(); forgetPrefix('page:'); forgetPrefix('all:'); forgetPrefix('recent:'); forget(`item:${id}`);
}

export async function refreshItem(id: string) {
  const url = new URL(`${base()}/Items/${id}/Refresh`);
  url.searchParams.set('MetadataRefreshMode', 'FullRefresh'); url.searchParams.set('ImageRefreshMode', 'FullRefresh');
  url.searchParams.set('ReplaceAllMetadata', 'false'); url.searchParams.set('ReplaceAllImages', 'false');
  await jfVoid(url, {
    method: 'POST', headers: authHeaders(), timeoutMs: 15_000,
  });
}

export { base as jellyfinBase, key as jellyfinKey };
