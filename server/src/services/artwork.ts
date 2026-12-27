// Library artwork (Jellyfin posters, Audiobookshelf covers): the one place
// that defines each cached variant, shared by the image routes and the warmer
// so both produce exactly the same cache entries.
//
// The warmer makes the WebP + AVIF of every poster and cover ahead of time:
// one full pass after start, then a cheap re-check every few hours that only
// encodes what is new or changed (a changed Jellyfin image tag or ABS
// updatedAt gives a new cache key). Anything it has not reached yet is still
// made on first view by the routes, so the warmer only ever makes pages faster.
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { config } from '../config.js';
import * as jf from './jellyfin.js';
import { fetchImage, interactiveBusy, warmVariant, type WebpCacheOptions } from './image-cache.js';

const HEX = /^[a-f0-9]{32}$/;
// The widths the pages ask for (access logs: posters/covers at 480 and 240;
// the music page's srcset is 160/320/480).
const WARM_WIDTHS = [240, 480];
const MUSIC_WIDTHS = [160, 240, 320, 480];
const RECHECK_MS = 6 * 60 * 60 * 1000;
const CONCURRENCY = Math.max(1, Math.min(4, Number(process.env.AERIE_ARTWORK_CONCURRENCY) || Math.floor(os.cpus().length / 8) || 1));

export function jellyfinVariant(id: string, type: string, rawTag: unknown, width: number, avif = false): WebpCacheOptions {
  // Tagged entries never expire, so only a real Jellyfin image tag (32-hex)
  // may enter the cache key; anything else is treated as untagged (7-day TTL).
  const tag = typeof rawTag === 'string' && HEX.test(rawTag.toLowerCase()) ? rawTag.toLowerCase() : '';
  return {
    namespace: 'jellyfin',
    key: `${id}:${type}:${tag || 'untagged'}`,
    width,
    quality: type.toLowerCase() === 'backdrop' ? 76 : 80,
    maxAgeMs: tag ? undefined : 7 * 86400_000,
    avif,
    source: () => fetchImage(jf.directImageUrl(id, type, width)),
  };
}

export function coverVersion(value: unknown): number {
  const v = Number(value);
  return Number.isSafeInteger(v) && v > 0 ? v : 0;
}

export function coverVariant(id: string, width: number, version: number, avif = false): WebpCacheOptions {
  return {
    namespace: 'audiobookshelf',
    // Unversioned URLs keep the old key and its weekly refresh.
    key: version ? `${id}:v${version}` : id,
    width,
    quality: 80,
    maxAgeMs: version ? undefined : 7 * 86400_000,
    avif,
    // Loaded lazily: the Jellyfin image route shares this module.
    source: async () => fetchImage((await import('./audiobookshelf.js')).directCoverUrl(id)),
  };
}

export interface WarmStatus {
  running: boolean;
  startedAt?: string;
  finishedAt?: string;
  lastFullPassAt?: string;
  seen: number;
  made: number;
  failed: number;
}

const statusFile = () => path.join(config.dataDir, 'artwork-warm-status.json');
let status: WarmStatus = { running: false, seen: 0, made: 0, failed: 0 };
let controller: AbortController | undefined;
let lastRun = 0;

export function warmStatus(): WarmStatus { return { ...status }; }

async function* library(): AsyncGenerator<() => WebpCacheOptions[]> {
  if (jf.configured()) {
    for await (const { id, tag, type } of jf.primaryArtwork()) {
      const widths = type.startsWith('Music') ? MUSIC_WIDTHS : WARM_WIDTHS;
      yield () => widths.map(w => jellyfinVariant(id, 'Primary', tag, w));
    }
  }
  const abs = await import('./audiobookshelf.js');
  if (abs.configured()) {
    for (const lib of await abs.libraries()) {
      for (const book of await abs.listLibraryItems(lib.id)) {
        const version = coverVersion(new URLSearchParams(String(book.coverUrl || '').split('?')[1] || '').get('v'));
        yield () => WARM_WIDTHS.map(w => coverVariant(book.id, w, version));
      }
    }
  }
}

// One item = its widths, sharing a single download of the original at the
// largest width (Jellyfin scales on its side; smaller ones are resized from it).
async function warmItem(variants: WebpCacheOptions[]) {
  variants = [...variants].sort((a, b) => b.width - a.width);
  let original: Buffer | undefined;
  const source = async () => original ??= Buffer.from(await (variants[0].source as () => Promise<Buffer>)());
  let made = false;
  for (const v of variants) {
    while (interactiveBusy()) await new Promise(r => setTimeout(r, 100));
    if (await warmVariant({ ...v, source }) === 'made') made = true;
  }
  return made;
}

export async function runWarmer(signal?: AbortSignal): Promise<WarmStatus> {
  status = { ...status, running: true, startedAt: new Date().toISOString(), finishedAt: undefined, seen: 0, made: 0, failed: 0 };
  const workers = new Set<Promise<void>>();
  try {
    for await (const item of library()) {
      if (signal?.aborted) break;
      status.seen++;
      const task = warmItem(item())
        .then(made => { if (made) status.made++; }, () => { status.failed++; })
        .finally(() => workers.delete(task));
      workers.add(task);
      if (workers.size >= CONCURRENCY) await Promise.race(workers);
      if (status.seen % 200 === 0) await save();
    }
    await Promise.allSettled(workers);
    if (!signal?.aborted) status.lastFullPassAt = new Date().toISOString();
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
    await save();
  }
  return warmStatus();
}

async function save() {
  try { await fsp.writeFile(statusFile(), JSON.stringify(status, null, 2)); } catch { /* status is informational */ }
}

/** Scheduler hook: run when due (first pass after start, then every RECHECK_MS). */
export async function tick(now = Date.now()) {
  if (status.running || (lastRun && now - lastRun < RECHECK_MS)) return;
  if (!lastRun) {
    try { Object.assign(status, JSON.parse(await fsp.readFile(statusFile(), 'utf8')), { running: false }); } catch { /* first run */ }
  }
  lastRun = now;
  controller = new AbortController();
  try {
    const result = await runWarmer(controller.signal);
    // Mostly failures = the library service is not up (yet): try again at the next tick.
    if (result.failed * 2 > result.seen) lastRun = now - RECHECK_MS;
    console.log(`[artwork] pass done: ${result.seen} items, ${result.made} new, ${result.failed} failed`);
  } catch (error) {
    lastRun = now - RECHECK_MS;
    console.warn('[artwork] pass failed', error);
  } finally {
    controller = undefined;
  }
}

export function stop() { controller?.abort(); }
