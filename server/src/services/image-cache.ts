// Persistent, size-aware WebP cache shared by every image proxy.  The cache
// lives under DATA_DIR/thumbs so it survives container rebuilds on Unraid.
import crypto from 'node:crypto';
import path from 'node:path';
import fsp from 'node:fs/promises';
import sharp from 'sharp';
import { config } from '../config.js';
import { OutboundHttpError, outboundBytes } from './outbound-http.js';

type Fit = 'cover' | 'contain' | 'fill' | 'inside' | 'outside';

export interface WebpCacheOptions {
  namespace: string;
  key: string;
  source: string | Buffer | (() => Promise<Buffer>);
  width: number;
  height?: number;
  fit?: Fit;
  quality?: number;
  maxAgeMs?: number;
  sourceMtimeMs?: number;
  /** The client accepts AVIF: serve the AVIF variant once it exists. */
  avif?: boolean;
}

export interface CachedWebp {
  file: string;
  hit: boolean;
  type: 'image/webp' | 'image/avif';
}

const inFlight = new Map<string, Promise<string>>();

// AVIF is ~20% smaller than WebP at the same quality (measured on Jellyfin
// posters/backdrops and ABS covers: SSIM-matched AVIF q62-65 vs WebP q80) but
// takes ~15x longer to encode. Library artwork is made ahead of time by the
// artwork warmer (services/artwork-warmer.ts); anything it has not reached yet
// gets the WebP at once and its AVIF in the background, one at a time. WebP
// stays the fallback for clients without AVIF. Never slower than WebP alone.
const AVIF_ENABLED = process.env.AERIE_IMAGE_AVIF !== '0';
const AVIF_QUEUE_MAX = 2000;
const avifQueue: { file: string; opts: WebpCacheOptions; width: number; height?: number; quality: number }[] = [];
const avifQueued = new Set<string>();
let avifRunning = false;

/** True when the request's Accept header lists AVIF (all current browsers and WebViews). */
export function acceptsAvif(accept: unknown): boolean {
  return AVIF_ENABLED && /\bimage\/avif\b/i.test(String(accept || ''));
}

// WebP quality 80 (posters) ~ AVIF 63, 76 (backdrops) ~ AVIF 59.
function avifQuality(webpQuality: number): number {
  return Math.max(30, Math.min(80, webpQuality - 17));
}

function queueAvif(job: typeof avifQueue[number]) {
  if (avifQueued.has(job.file) || avifQueue.length >= AVIF_QUEUE_MAX) return;
  avifQueued.add(job.file);
  avifQueue.push(job);
  if (!avifRunning) void drainAvif();
}

async function drainAvif() {
  avifRunning = true;
  try {
    for (let job = avifQueue.shift(); job; job = avifQueue.shift()) {
      // A page that is loading its artwork goes first.
      while (inFlight.size) await new Promise(r => setTimeout(r, 50));
      try {
        if (!(await usable(job.file, job.opts))) await encodeAvif(job.file, job.opts, job.width, job.height, job.quality);
      } catch {
        // Best effort: the WebP keeps being served.
      } finally {
        avifQueued.delete(job.file);
      }
    }
  } finally {
    avifRunning = false;
  }
}

// Encoded from the original, never from the lossy WebP.
async function encodeAvif(file: string, opts: WebpCacheOptions, width: number, height: number | undefined, quality: number) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const input = await sourceBuffer(opts.source);
    await sharp(input, { failOn: 'none' })
      .rotate()
      .resize({ width, height, fit: opts.fit || 'inside', withoutEnlargement: true })
      .avif({ quality: avifQuality(quality), effort: 4 })
      .toFile(tmp);
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

/** A page is waiting on artwork right now (background work should yield). */
export function interactiveBusy(): boolean {
  return inFlight.size > 0;
}

/** Resolves when the background AVIF queue is empty (tests). */
export async function _avifIdleForTests(): Promise<void> {
  while (avifRunning || avifQueue.length) await new Promise(r => setTimeout(r, 10));
}

async function usable(file: string, opts: WebpCacheOptions): Promise<boolean> {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size === 0) return false;
    if (opts.sourceMtimeMs !== undefined && st.mtimeMs < opts.sourceMtimeMs) return false;
    if (opts.maxAgeMs !== undefined && Date.now() - st.mtimeMs > opts.maxAgeMs) return false;
    return true;
  } catch {
    return false;
  }
}

// An entry that is only past its refresh date (never one whose original changed).
function onlyExpired(file: string, opts: WebpCacheOptions): Promise<boolean> {
  return opts.maxAgeMs === undefined ? Promise.resolve(false) : usable(file, { ...opts, maxAgeMs: undefined });
}

async function sourceBuffer(source: WebpCacheOptions['source']): Promise<string | Buffer> {
  return typeof source === 'function' ? source() : source;
}

function variantPaths(opts: WebpCacheOptions) {
  const width = Math.max(32, Math.min(2560, Math.round(opts.width)));
  const height = opts.height ? Math.max(32, Math.min(2560, Math.round(opts.height))) : undefined;
  const quality = Math.max(40, Math.min(92, Math.round(opts.quality ?? 78)));
  const variant = JSON.stringify({ key: opts.key, width, height, fit: opts.fit || 'inside', quality });
  const hash = crypto.createHash('sha256').update(variant).digest('hex');
  const dir = path.join(config.thumbsDir, 'web-v1', opts.namespace.replace(/[^a-z0-9_-]/gi, '_'));
  return { width, height, quality, dir, file: path.join(dir, `${hash}.webp`), avifFile: path.join(dir, `${hash}.avif`) };
}

/**
 * Makes sure both the WebP and the AVIF of a variant exist, fetching the
 * source at most once. Used by the artwork warmer; 'cached' = nothing to do.
 */
export async function warmVariant(opts: WebpCacheOptions): Promise<'cached' | 'made'> {
  const { width, height, quality, dir, file, avifFile } = variantPaths(opts);
  const haveWebp = await usable(file, opts);
  const haveAvif = !AVIF_ENABLED || await usable(avifFile, opts);
  if (haveWebp && haveAvif) return 'cached';
  const input = await sourceBuffer(opts.source);
  const fixed = { ...opts, source: input };
  if (!haveWebp) await webpVariant(fixed, dir, file, width, height, quality);
  if (!haveAvif) await encodeAvif(avifFile, fixed, width, height, quality);
  return 'made';
}

export async function cachedWebp(opts: WebpCacheOptions): Promise<CachedWebp> {
  const { width, height, quality, dir, file, avifFile } = variantPaths(opts);

  const wantAvif = !!opts.avif && AVIF_ENABLED;
  if (wantAvif && await usable(avifFile, opts)) return { file: avifFile, hit: true, type: 'image/avif' };
  const webp = await webpVariant(opts, dir, file, width, height, quality);
  // Queued only once the WebP exists, so the page's own request always comes first.
  if (wantAvif) queueAvif({ file: avifFile, opts, width, height, quality });
  return webp;
}

async function webpVariant(opts: WebpCacheOptions, dir: string, file: string, width: number, height: number | undefined, quality: number): Promise<CachedWebp> {
  if (await usable(file, opts)) return { file, hit: true, type: 'image/webp' };

  // A weekly refresh never keeps a page waiting, and a service that is down
  // never takes away a picture we already have.
  if (await onlyExpired(file, opts)) {
    if (!inFlight.has(file)) void makeWebp(opts, dir, file, width, height, quality).catch(() => {});
    return { file, hit: true, type: 'image/webp' };
  }

  const pending = inFlight.get(file);
  if (pending) return { file: await pending, hit: true, type: 'image/webp' };

  return { file: await makeWebp(opts, dir, file, width, height, quality), hit: false, type: 'image/webp' };
}

async function makeWebp(opts: WebpCacheOptions, dir: string, file: string, width: number, height: number | undefined, quality: number): Promise<string> {
  const work = (async () => {
    await fsp.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      const input = await sourceBuffer(opts.source);
      await sharp(input, { failOn: 'none' })
        .rotate()
        .resize({ width, height, fit: opts.fit || 'inside', withoutEnlargement: true })
        .webp({ quality, effort: 4, smartSubsample: true })
        .toFile(tmp);
      await fsp.rename(tmp, file);
      return file;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  })();

  inFlight.set(file, work);
  try {
    return await work;
  } finally {
    inFlight.delete(file);
  }
}

// Restrict client-selected widths to a small set so arbitrary query strings
// cannot create an unbounded number of cached variants.
export function imageWidth(value: unknown, fallback: number, max = 1280): number {
  const requested = Number(value) || fallback;
  const widths = [160, 240, 320, 480, 640, 960, 1280, 1920].filter(w => w <= max);
  return widths.reduce((best, w) => Math.abs(w - requested) < Math.abs(best - requested) ? w : best, widths[0]);
}

// A service that hangs would hold every image request for the full timeout, and
// a browser has only a few connections per site, so the whole app would stall
// with it. After a few slow failures in a row its images fail at once for a while.
const SLOW_FAILURE_MS = 4_000;
const SLOW_FAILURES = 3;
const PAUSE_MS = 20_000;
const slowOrigins = new Map<string, { failures: number; until: number }>();

function originOf(url: string): string {
  try { return new URL(url).origin; } catch { return ''; }
}

/** Books one finished image request; exported for tests. */
export function noteImageOrigin(origin: string, ok: boolean, tookMs: number, now = Date.now()): void {
  if (ok) { slowOrigins.delete(origin); return; }
  if (tookMs < SLOW_FAILURE_MS) return;
  const failures = (slowOrigins.get(origin)?.failures || 0) + 1;
  slowOrigins.set(origin, { failures, until: failures >= SLOW_FAILURES ? now + PAUSE_MS : 0 });
}

export function imageOriginPaused(origin: string, now = Date.now()): boolean {
  return (slowOrigins.get(origin)?.until || 0) > now;
}

export async function fetchImage(url: string, init?: RequestInit): Promise<Buffer> {
  const origin = originOf(url);
  if (imageOriginPaused(origin)) throw Object.assign(new Error('image_upstream_failed'), { status: 502 });
  const started = Date.now();
  try {
    const result = await outboundBytes(url, {
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
      signal: init?.signal,
      timeoutMs: 15_000,
      maxBytes: 40 * 1024 * 1024,
    });
    noteImageOrigin(origin, true, 0);
    return result.body;
  } catch (error) {
    // Any HTTP answer proves the service is alive.
    const answered = error instanceof OutboundHttpError
      && (error.upstreamStatus !== undefined || error.code === 'response_too_large');
    if (!init?.signal?.aborted) noteImageOrigin(origin, answered, Date.now() - started);
    if (error instanceof OutboundHttpError) {
      if (error.code === 'response_too_large') throw Object.assign(new Error('image_too_large'), { status: 413 });
      if (error.upstreamStatus === 404) throw Object.assign(new Error('image_upstream_404'), { status: 404 });
    }
    throw Object.assign(new Error('image_upstream_failed'), { status: 502 });
  }
}
