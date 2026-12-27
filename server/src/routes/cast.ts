// Cast to TV — server-side Google Cast (works from any client, incl. the app).
import { Router, type Request, type RequestHandler } from 'express';
import { pipeline, Readable, Transform } from 'node:stream';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { findUserById, rowToUser, type AuthedRequest } from '../lib/auth.js';
import { config } from '../config.js';
import { audit } from '../lib/db.js';
import * as cast from '../services/cast.js';
import { dlnaFeatures } from '../services/dlna.js';
import * as jellyfin from '../services/jellyfin.js';
import * as audiobookshelf from '../services/audiobookshelf.js';
import { assertContentFeature, assertJellyfinItemFeature } from '../services/content-access.js';

const r = Router();

// Only RFC1918 addresses with valid octets — the cast machinery (and stream
// tokens) must never be aimed at arbitrary caller-named hosts.
function isPrivateLanIp(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const o = m.slice(1).map(Number);
  if (o.some(x => x > 255)) return false;
  return o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
}

const CONTROLLER_GENERATION = /^[a-f0-9]{32}$/;
function optionalControllerGeneration(value: unknown): string | undefined {
  if (value == null || value === '') return undefined;
  const generation = String(value);
  if (!CONTROLLER_GENERATION.test(generation)) throw Object.assign(new Error('bad_controller_generation'), { status: 400 });
  return generation;
}

// Base URL the TV uses to reach Aerie (same LAN as Jellyfin, our own port).
function lanBase(): string {
  const host = new URL(config.jellyfin.url || 'http://127.0.0.1:8096').hostname;
  return `http://${host}:${process.env.PORT || 8200}`;
}

/** The same for a TV in another house: only an https address works there. */
function publicBase(): string | null {
  try {
    const url = new URL(config.publicUrl);
    return url.protocol === 'https:' ? `${url.origin}${url.pathname.replace(/\/+$/, '')}` : null;
  } catch { return null; }
}

/** The devices the server finds stand in one house. Somebody elsewhere has no business there. */
export function isHomeRequest(req: Request): boolean {
  // Came through a proxy, but Aerie does not know that: then req.ip is the proxy, and the
  // whole internet would be at home. Somebody who adds such a header only locks himself out.
  const forwarded = PROXY_HEADERS.some(name => req.headers[name] !== undefined);
  if (forwarded && !(req.app.get('trust proxy') && req.headers['x-forwarded-for'] !== undefined)) {
    if (!proxyWarned && cast.isHomeAddress(req.ip)) {
      proxyWarned = true;
      console.warn('[cast] a request came through a proxy, but not as TRUST_PROXY=1 expects it (X-Forwarded-For). Casting treats it as from outside the home.');
    }
    return false;
  }
  return cast.isHomeAddress(req.ip);
}
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];
let proxyWarned = false;
const homeOnly: RequestHandler = (req, res, next) => {
  if (isHomeRequest(req)) return next();
  res.status(403).json({ error: 'cast_home_only', message: 'You can only cast to this device at home.' });
};

const failed = (status: number, code: string) => Object.assign(new Error(code), { status });
const SAFE_ID = /^[A-Za-z0-9_-]{1,160}$/;
const isVideo = (body: any) => SAFE_ID.test(String(body.itemId || ''));
const isAudio = (body: any) => SAFE_ID.test(String(body.itemId || '')) && ['jellyfin', 'audiobookshelf'].includes(body.source);
const startOf = (positionSec: unknown) => Number(positionSec) > 0 && Number.isFinite(Number(positionSec)) ? Number(positionSec) : 0;

/** The subtitles the viewer has on, for this film or (by language) for the next episode.
 * Never a reason not to play. Picture subtitles cannot be sent along as text. */
async function captionsFor(user: User, id: string, wanted: any, base: string, feature: cast.CastStreamToken['feature'], streamStart: number): Promise<cast.CastMedia['captions']> {
  if (!wanted || typeof wanted !== 'object') return undefined;
  const lang = typeof wanted.lang === 'string' ? wanted.lang : '';
  try {
    const texts = (await jellyfin.mediaStreams(id)).subtitles.filter(track => !track.image);
    const track = texts.find(one => one.index === wanted.index && (one.lang || '') === lang && !!one.forced === !!wanted.forced)
      || texts.find(one => lang && one.lang === lang && !!one.forced === !!wanted.forced);
    if (!track) return undefined;
    const token = cast.mintStreamToken(jellyfin.directSubtitleUrl(id, track.mediaSourceId, track.index, streamStart), 'text/vtt', user.id, feature);
    return { url: `${base}/api/cast-stream/${token}`, name: String(track.name).slice(0, 80), ...(track.lang ? { lang: track.lang } : {}) };
  } catch { return undefined; }
}

type User = NonNullable<AuthedRequest['user']>;
type Prepared = { media: cast.CastMedia & { streamToken: string; canSeek: boolean }; offset: number; pictureToken: string };
/** `base` is where the device fetches it; `remote` when that goes over the internet. */
type Target = { base: string; dlna?: boolean; remote?: boolean };

async function prepareVideo(user: User, { itemId, positionSec, stereoId, subtitle: wantedSubtitle }: any, { base, dlna, remote }: Target): Promise<Prepared> {
  const id = String(itemId);
  const startSec = startOf(positionSec);
  const item = await jellyfin.itemDetail(id);
  const feature = assertJellyfinItemFeature(user, item);
  const title = item.name || 'Aerie';
  const subtitle = (item as any).seriesName
    ? `${(item as any).seriesName} · S${(item as any).seasonNumber}E${(item as any).episodeNumber}`
    : (item.year ? String(item.year) : '');
  let source: { url: string; contentType: string; canSeek: boolean };
  let streamToken: string;
  if (stereoId) {
    const stereo = await import('../services/stereo.js');
    const rendition = stereo.ownedRendition(String(stereoId), user.id, id);
    if (!rendition || rendition.kind !== 'full') throw failed(404, 'stereo_rendition_not_found');
    const file = stereo.castRenditionPath(rendition);
    try { await fsp.access(file); }
    catch { throw failed(409, 'stereo_cast_copy_unavailable'); }
    streamToken = cast.mintLocalStreamToken(file, 'video/mp4', user.id, feature, dlna ? { canSeek: true } : undefined);
    source = { url: file, contentType: 'video/mp4', canSeek: true };
  } else {
    source = dlna ? await jellyfin.dlnaSource(id, startSec) : await jellyfin.castSource(id, startSec, { remote });
    streamToken = cast.mintStreamToken(source.url, source.contentType, user.id, feature, dlna ? { canSeek: source.canSeek } : undefined);
  }
  const pictureToken = cast.mintStreamToken(jellyfin.directImageUrl(id, 'Primary', 720), 'image/jpeg', user.id, feature);
  const captions = stereoId || dlna ? undefined : await captionsFor(user, id, wantedSubtitle, base, feature, source.canSeek ? 0 : startSec);
  return {
    media: {
      url: `${base}/api/cast-stream/${streamToken}.${source.contentType === 'video/x-mkv' ? 'mkv' : source.contentType === 'video/mpeg' ? 'ts' : 'mp4'}`,
      contentType: source.contentType,
      title: stereoId ? `${title} · Red/cyan 3D` : title,
      subtitle,
      imageUrl: `${base}/api/cast-stream/${pictureToken}`,
      // Transcoded streams resume via StartTimeTicks server-side; the TV's own
      // timeline then starts at 0 and the client compensates with `offset`.
      streamToken,
      startTime: source.canSeek ? startSec : 0,
      canSeek: source.canSeek,
      ...(captions ? { captions } : {}),
      durationSec: Math.max(0, Number(item.runtimeTicks || 0) / 1e7 - (source.canSeek ? 0 : startSec)) || undefined,
    },
    offset: source.canSeek ? 0 : startSec,
    pictureToken,
  };
}

// Music and audiobook tracks use the same Default Media Receiver as video, but
// their upstreams differ: Jellyfin music may need an MP3 transcode, while an
// Audiobookshelf book must address the currently playing audio file by inode.
async function prepareAudio(user: User, { source, itemId, fileId, positionSec }: any, { base, dlna }: Target): Promise<Prepared> {
  const id = String(itemId);
  const startSec = startOf(positionSec);
  let media: { url: string; contentType: string; canSeek: boolean };
  let title = 'Aerie';
  let subtitle = '';
  let picture = '';
  let durationSec = 0;
  let feature: cast.CastStreamToken['feature'];
  if (source === 'jellyfin') {
    assertContentFeature(user, 'music');
    const item = await jellyfin.itemDetail(id);
    if (item.type !== 'Audio') throw failed(400, 'item_is_not_audio');
    feature = assertJellyfinItemFeature(user, item);
    media = await jellyfin.castAudioSource(id, startSec);
    durationSec = Number(item.runtimeTicks || 0) / 1e7 - (media.canSeek ? 0 : startSec);
    title = item.name || title;
    subtitle = item.albumArtist || item.album || '';
    picture = jellyfin.directImageUrl(item.albumId && item.posterUrl?.includes(item.albumId) ? item.albumId : id, 'Primary', 720);
  } else {
    feature = 'audiobooks';
    assertContentFeature(user, feature);
    const requestedFile = fileId == null ? '' : String(fileId);
    if (requestedFile && !/^\d{1,32}$/.test(requestedFile)) throw failed(400, 'bad_audio_file');
    const [item, tracks] = await Promise.all([
      audiobookshelf.itemDetail(id),
      audiobookshelf.getAudioTracks(id),
    ]);
    const track = requestedFile ? tracks.find(t => t.ino === requestedFile) : tracks[0];
    if (!track) throw failed(404, 'audio_file_not_found');
    media = { url: audiobookshelf.directFileUrl(id, track.ino), contentType: track.mimeType, canSeek: true };
    durationSec = track.durationSec;
    title = tracks.length > 1 ? `${item.title} — ${track.title}` : item.title;
    subtitle = item.author || (item.mediaType === 'podcast' ? 'Podcast' : 'Audiobook');
    picture = audiobookshelf.directCoverUrl(id);
  }
  const pictureToken = cast.mintStreamToken(picture, 'image/jpeg', user.id, feature);
  const streamToken = cast.mintStreamToken(media.url, media.contentType, user.id, feature, dlna ? { canSeek: media.canSeek } : undefined);
  return {
    media: {
      url: `${base}/api/cast-stream/${streamToken}`,
      contentType: media.contentType,
      title,
      subtitle,
      imageUrl: `${base}/api/cast-stream/${pictureToken}`,
      streamToken,
      startTime: media.canSeek ? startSec : 0,
      canSeek: media.canSeek,
      durationSec: durationSec > 0 ? durationSec : undefined,
    },
    offset: media.canSeek ? 0 : startSec,
    pictureToken,
  };
}

r.get('/devices', async (req, res, next) => {
  if (!isHomeRequest(req)) return res.json([]);
  try { res.json(await cast.discover(req.query.refresh === '1')); }
  catch (e) { next(e); }
});

r.post('/play', homeOnly, async (req: AuthedRequest, res, next) => {
  try {
    const body = req.body || {};
    const ip = String(body.ip || '');
    const requestedGeneration = optionalControllerGeneration(body.controllerGeneration);
    if (!isPrivateLanIp(ip) || !isVideo(body)) return res.status(400).json({ error: 'missing_device_or_item' });
    const device = await cast.knownDevice(ip);
    if (!device) return res.status(400).json({ error: 'unknown_device' });
    if (device.kind === 'speaker') return res.status(400).json({ error: 'device_has_no_screen', message: `${device.name} is a speaker without a screen.` });
    const { media, offset } = await prepareVideo(req.user!, body, { base: lanBase(), dlna: device.via === 'dlna' });
    const controllerGeneration = await cast.play(ip, media, req.user!.id, req.user!.role === 'admin', requestedGeneration);
    audit(req.user!.id, req.user!.username, 'cast_play', `${body.itemId} -> ${ip}`, req.ip, body.stereoId ? { stereo: true } : undefined);
    res.json({ ok: true, canSeek: media.canSeek, offset, controllerGeneration });
  } catch (e) { next(e); }
});

r.post('/play-audio', homeOnly, async (req: AuthedRequest, res, next) => {
  try {
    const body = req.body || {};
    const ip = String(body.ip || '');
    const requestedGeneration = optionalControllerGeneration(body.controllerGeneration);
    if (!isPrivateLanIp(ip) || !isAudio(body)) return res.status(400).json({ error: 'missing_device_or_item' });
    const device = await cast.knownDevice(ip);
    if (!device) return res.status(400).json({ error: 'unknown_device' });
    const { media, offset } = await prepareAudio(req.user!, body, { base: lanBase(), dlna: device.via === 'dlna' });
    const controllerGeneration = await cast.play(ip, media, req.user!.id, req.user!.role === 'admin', requestedGeneration);
    audit(req.user!.id, req.user!.username, 'cast_audio', `${body.source}:${body.itemId} -> ${ip}`);
    res.json({ ok: true, canSeek: media.canSeek, offset, controllerGeneration });
  } catch (e) { next(e); }
});

// The Android app casts by itself to a device on the phone's own Wi-Fi. It only needs to
// know what to load.
r.post('/source', async (req: AuthedRequest, res, next) => {
  try {
    const body = req.body || {};
    const video = body.kind === 'video';
    if (!video && body.kind !== 'audio') return res.status(400).json({ error: 'bad_kind' });
    if (!(video ? isVideo(body) : isAudio(body))) return res.status(400).json({ error: 'missing_item' });
    const remote = !isHomeRequest(req);
    const base = remote ? publicBase() : lanBase();
    if (!base) return res.status(503).json({ error: 'cast_no_public_address', message: 'Casting away from home needs a public https address for Aerie.' });
    const { media, offset, pictureToken } = await (video ? prepareVideo : prepareAudio)(req.user!, body, { base, remote });
    const { streamToken: token, ...answer } = media;
    cast.keepPhoneStream(token, pictureToken, media.captions?.url.split('/').pop());
    audit(req.user!.id, req.user!.username, video ? 'cast_play' : 'cast_audio', `${video ? '' : `${body.source}:`}${body.itemId} -> own device`, req.ip, video && body.stereoId ? { stereo: true } : undefined);
    res.json({ ...answer, offset, token });
  } catch (e) { next(e); }
});

r.post('/source/end', (req: AuthedRequest, res) => {
  cast.endPhoneStream(String(req.body?.token || ''), req.user!.id);
  res.json({ ok: true });
});

r.post('/control', async (req: AuthedRequest, res, next) => {
  try {
    const { ip, action, value } = req.body || {};
    const controllerGeneration = optionalControllerGeneration(req.body?.controllerGeneration);
    if (!isPrivateLanIp(String(ip || ''))) return res.status(400).json({ error: 'missing_device' });
    if (!['play', 'pause', 'stop', 'seek', 'quit'].includes(action)) return res.status(400).json({ error: 'bad_action' });
    const seekTo = action === 'seek' ? Number(value) : undefined;
    if (action === 'seek' && (!Number.isFinite(seekTo!) || seekTo! < 0)) return res.status(400).json({ error: 'bad_value' });
    // Somebody who started at home and lost the Wi-Fi must still be able to stop it.
    const home = isHomeRequest(req);
    if (!home && !cast.ownsSession(String(ip), req.user!.id, controllerGeneration)) return res.json({ ok: false });
    const ok = await cast.control(String(ip), action, seekTo, req.user!.id, home && req.user!.role === 'admin', controllerGeneration);
    res.json({ ok });
  } catch (e) { next(e); }
});

r.get('/status', async (req: AuthedRequest, res, next) => {
  const ip = String(req.query.ip || '');
  let controllerGeneration: string | undefined;
  try { controllerGeneration = optionalControllerGeneration(req.query.controllerGeneration); }
  catch (error) { return next(error); }
  if (!isPrivateLanIp(ip)) return res.status(400).json({ error: 'missing_device' });
  const home = isHomeRequest(req);
  if (!home && !cast.ownsSession(ip, req.user!.id, controllerGeneration)) return res.json({ active: false });
  // An unreachable TV reads as "no active session" — the client's strike counter
  // clears the overlay instead of a 500 leaving it stuck forever.
  try { res.json(await cast.status(ip, req.user!.id, home && req.user!.role === 'admin', controllerGeneration)); }
  catch (error: any) {
    if (Number(error?.status) >= 400 && Number(error.status) < 500) return next(error);
    res.json({ active: false });
  }
});

export default r;

// Public (token-authed) media proxy the TV fetches from — mounted OUTSIDE the
// auth middleware. The random token stands in for credentials; the Jellyfin
// api_key never leaves the server.
/** How long a paused TV may hold its stream. */
const PAUSED_TV_MS = 3 * 3600_000;
export const castStreamRouter = Router();
castStreamRouter.use((req, res, next) => {
  // The player on a Chromecast is a web page of Google that loads this address. Under the
  // strict rule for the rest of Aerie its browser throws the film away. The random token
  // in the address is the protection here; no cookie is used.
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
  res.removeHeader('Access-Control-Allow-Credentials');
  if (req.method !== 'OPTIONS') return next();
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept-Encoding, Content-Type, Range');
  res.status(204).end();
});
castStreamRouter.get('/:token', async (req, res) => {
  const token = String(req.params.token || '').replace(/\.(mp4|mkv|ts)$/, '');
  const t = cast.resolveStreamToken(token);
  if (!t) return res.status(404).end();
  try {
    const authorized = () => {
      if (!cast.resolveStreamToken(token)) return false;
      const account = findUserById(t.userId);
      if (!account) return false;
      try { assertContentFeature(rowToUser(account), t.feature); return true; }
      catch { return false; }
    };
    if (!authorized()) return res.status(404).end();
    if (t.dlna) {
      res.setHeader('contentFeatures.dlna.org', dlnaFeatures(t.dlna.canSeek));
      res.setHeader('transferMode.dlna.org', t.contentType.startsWith('image/') ? 'Interactive' : 'Streaming');
    }
    if (t.localPath) {
      const expectedRoot = path.resolve(config.stereoDir);
      const target = path.resolve(t.localPath);
      const relative = path.relative(expectedRoot, target);
      if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return res.status(404).end();
      try {
        const stat = await fsp.stat(target);
        if (!stat.isFile()) return res.status(404).end();
      } catch { return res.status(404).end(); }
      res.setHeader('Content-Type', t.contentType);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Accept-Ranges', 'bytes');
      return res.sendFile(target, error => {
        if (error && !res.headersSent) res.status((error as any).statusCode || 500).end();
      });
    }
    const upstream = new URL(t.url);
    const allowedOrigins = [config.jellyfin.url, config.audiobookshelf.url].flatMap(value => {
      try { return value ? [new URL(value).origin] : []; } catch { return []; }
    });
    if (!['http:', 'https:'].includes(upstream.protocol) || !allowedOrigins.includes(upstream.origin)) {
      return res.status(502).end();
    }
    if (t.dlna) {
      // These TVs first ask what they will get. For a live conversion that question
      // alone would start an encoder.
      if (req.method === 'HEAD' && !t.dlna.canSeek) { res.setHeader('content-type', t.contentType); return res.status(200).end(); }
    }
    const headers: Record<string, string> = {};
    if (req.headers.range) headers.Range = String(req.headers.range);
    const controller = new AbortController();
    // The first time, the subtitles still have to be taken out of a big film.
    const headerTimer = setTimeout(() => controller.abort(), t.contentType === 'text/vtt' ? 90_000 : 15_000);
    const up = await fetch(upstream, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers, redirect: 'error', signal: controller.signal })
      .finally(() => clearTimeout(headerTimer));
    const maximumBytes = t.contentType.toLowerCase().startsWith('image/') ? 32 * 1024 * 1024 : 2 * 1024 ** 4;
    const declaredBytes = Number(up.headers.get('content-length'));
    if (Number.isFinite(declaredBytes) && (declaredBytes < 0 || declaredBytes > maximumBytes)) {
      controller.abort();
      return res.status(502).end();
    }
    res.status(up.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = up.headers.get(h);
      if (v) res.setHeader(h, v);
    }
    if (t.dlna || !up.headers.get('content-type')) res.setHeader('content-type', t.contentType);
    if (!up.body) return res.end();
    const readable = Readable.fromWeb(up.body as any);
    let streamedBytes = 0;
    let lastAuthorization = Date.now();
    let lastByteAt = Date.now();
    let idleTimer: NodeJS.Timeout;
    const abort = () => { controller.abort(); readable.destroy(); };
    const armIdleWatchdog = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // A TV that is paused or has loaded enough reads nothing for a while. That is
        // not a stalled source: cutting it off ended the film a moment after Pause.
        const waitingForTv = limiter.writableNeedDrain || limiter.readableLength > 0 || res.writableNeedDrain;
        if (waitingForTv && Date.now() - lastByteAt < PAUSED_TV_MS) armIdleWatchdog(); else abort();
      }, 30_000);
    };
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        streamedBytes += chunk.length;
        if (streamedBytes > maximumBytes) return callback(new Error('cast_stream_too_large'));
        if (Date.now() - lastAuthorization >= 5_000) {
          lastAuthorization = Date.now();
          if (!authorized()) return callback(new Error('cast_stream_revoked'));
        }
        lastByteAt = Date.now();
        armIdleWatchdog();
        callback(null, chunk);
      },
    });
    armIdleWatchdog();
    const untrack = cast.trackOpenStream(token, () => { abort(); res.destroy(); });
    res.on('close', () => { untrack(); if (!res.writableEnded) abort(); });
    pipeline(readable, limiter, res, error => {
      clearTimeout(idleTimer);
      if (error) {
        controller.abort();
        if (!res.headersSent) res.status(502).end();
        else if (!res.destroyed) res.destroy(error);
      }
    });
  } catch {
    if (!res.headersSent) res.status(502);
    res.end();
  }
});
