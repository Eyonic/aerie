import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { db, getSetting, setSetting } from '../lib/db.js';
import type { User } from '../lib/model.js';
import { config } from '../config.js';
import * as storage from './storage.js';
import { shouldIndexLocation } from './policy.js';

export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.avif', '.bmp', '.tiff']);
/** Phone videos under Photos/ join the timeline (kept in photo_videos, never in photo counts). */
export const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.3gp']);

// Listeners for "this account's library changed" (photo-ai picks up new photos).
const changeListeners: ((userId: number) => void)[] = [];
export function onLibraryChanged(listener: (userId: number) => void) { changeListeners.push(listener); }
function libraryChanged(userId: number) {
  for (const listener of changeListeners) { try { listener(userId); } catch { /* best-effort */ } }
}

// ---- HEIC/HEIF fallback decoder ----------------------------------------------
// sharp's prebuilt libvips reads HEIF headers but ships no HEVC decoder, and the
// image's Debian ffmpeg (5.1) cannot demux HEIF either. The runtime image does
// carry pillow-heif (bundled libheif + libde265) in the iw3 Python venv, so HEIC
// photos (iPhone default) are decoded there into a JPEG that sharp then handles.
const HEIF_EXT = new Set(['.heic', '.heif']);
export function isHeif(name: string): boolean { return HEIF_EXT.has(path.extname(name).toLowerCase()); }
const HEIF_SCRIPT = [
  'import sys, io',
  'import pillow_heif',
  'from PIL import Image',
  'pillow_heif.register_heif_opener()',
  'im = Image.open(sys.argv[1])',
  'edge = int(sys.argv[2])',
  'im.thumbnail((edge, edge))',
  'out = io.BytesIO()',
  "im.convert('RGB').save(out, 'JPEG', quality=92)",
  'sys.stdout.buffer.write(out.getvalue())',
].join('\n');
let heifActive = 0;
const heifQueue: (() => void)[] = [];
/** Decodes a HEIC/HEIF file to JPEG (longest edge ≤ maxEdge). Two at a time: each is a Python process. */
export async function decodeHeif(file: string, maxEdge = 2560): Promise<Buffer> {
  if (heifActive >= 2) await new Promise<void>(resolve => heifQueue.push(resolve));
  heifActive++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const python = process.env.HEIF_PYTHON || '/opt/iw3-venv/bin/python';
      const proc = spawn(python, ['-I', '-c', HEIF_SCRIPT, file, String(Math.max(16, Math.min(8192, Math.round(maxEdge))))],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let size = 0;
      let stderr = '';
      const timer = setTimeout(() => proc.kill('SIGKILL'), 60_000);
      proc.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 200_000_000) proc.kill('SIGKILL'); else chunks.push(chunk); });
      proc.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 2000) stderr += chunk.toString(); });
      proc.on('error', error => { clearTimeout(timer); reject(error); });
      proc.on('close', code => {
        clearTimeout(timer);
        const out = Buffer.concat(chunks);
        if (code === 0 && out.length > 0) resolve(out);
        else reject(Object.assign(new Error(`heif_decode_failed${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`), { status: 415 }));
      });
    });
  } finally {
    heifActive--;
    heifQueue.shift()?.();
  }
}
/** A sharp pipeline for any photo; HEIF goes through the fallback decoder first. */
async function photoPipeline(file: string, maxEdge: number): Promise<ReturnType<typeof sharp>> {
  if (isHeif(file)) {
    try { return sharp(await decodeHeif(file, maxEdge), { failOn: 'none' }); }
    catch { /* no decoder here: let sharp try (a libvips build with HEVC can) */ }
  }
  return sharp(file, { failOn: 'none' }).rotate();
}

/** Upright JPEG of a photo, longest edge ≤ maxEdge, in memory (ML analysis, face crops). */
export async function renderJpeg(user: User, relPath: string, maxEdge: number): Promise<Buffer> {
  const src = await resolvePhoto(user.username, relPath);
  const image = await photoPipeline(src, maxEdge);
  return image.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 }).toBuffer();
}
const running = new Map<number, Promise<number>>();
const lastScan = new Map<number, string>();

export interface NativePhoto {
  path: string;
  takenAt: string | null;
  width: number | null;
  height: number | null;
  size: number;
  camera: string | null;
  lat: number | null;
  lon: number | null;
  favorite: boolean;
  /** File mtime (ms): changes when the photo is replaced, so clients can version thumbnail URLs. */
  mtime?: number;
  /** Timeline only: 'video' for phone videos (absent = photo). */
  kind?: 'video';
  /** Video length in seconds. */
  duration?: number | null;
}

function isImageName(name: string): boolean {
  return IMAGE_EXT.has(path.extname(name).toLowerCase());
}
export function isVideoName(name: string): boolean {
  return VIDEO_EXT.has(path.extname(name).toLowerCase());
}

/** Like assertPhotoPath, for a video under Photos/. */
export function assertVideoPath(relPath: string): string {
  const raw = String(relPath || '');
  if (!raw || raw.startsWith('/') || raw.includes('\\') || raw.split('/').some(p => p === '..' || p === '.')) {
    throw Object.assign(new Error('bad_path'), { status: 400 });
  }
  const clean = path.posix.normalize(raw);
  if (!clean.startsWith('Photos/') || !isVideoName(clean)) throw Object.assign(new Error('bad_path'), { status: 400 });
  return clean;
}

export function assertPhotoPath(relPath: string): string {
  const raw = String(relPath || '');
  if (!raw || raw.startsWith('/') || raw.includes('\\') || raw.split('/').some(p => p === '..' || p === '.')) {
    throw Object.assign(new Error('bad_path'), { status: 400 });
  }
  const clean = path.posix.normalize(raw);
  if (!clean.startsWith('Photos/') || clean === 'Photos' || !isImageName(clean)) {
    throw Object.assign(new Error('bad_path'), { status: 400 });
  }
  return clean;
}

export function resolvePhoto(username: string, relPath: string): Promise<string> {
  return storage.resolveAsync(username, assertPhotoPath(relPath));
}

function rowToItem(row: any): NativePhoto {
  if (row.kind === 'video') {
    return {
      path: row.rel_path, takenAt: row.taken_at, width: row.width ?? null, height: row.height ?? null,
      size: row.size || 0, camera: null, lat: null, lon: null, favorite: false,
      mtime: Number(row.mtime || 0), kind: 'video', duration: row.duration ?? null,
    };
  }
  return {
    path: row.rel_path,
    takenAt: row.taken_at,
    width: row.width ?? null,
    height: row.height ?? null,
    size: row.size || 0,
    camera: row.camera ?? null,
    lat: row.lat ?? null,
    lon: row.lon ?? null,
    favorite: !!row.favorite,
    mtime: Number(row.mtime || 0),
  };
}

function fallbackTakenAt(st: fs.Stats): string {
  return st.mtime.toISOString();
}

function readU16(b: Buffer, off: number, le: boolean) { return le ? b.readUInt16LE(off) : b.readUInt16BE(off); }
function readU32(b: Buffer, off: number, le: boolean) { return le ? b.readUInt32LE(off) : b.readUInt32BE(off); }

function exifValueOffset(b: Buffer, tiff: number, entry: number, le: boolean, bytes: number): number | null {
  const value = entry + 8;
  if (bytes <= 4) return value;
  const off = readU32(b, value, le);
  const abs = tiff + off;
  return abs >= 0 && abs + bytes <= b.length ? abs : null;
}

function readAscii(b: Buffer, tiff: number, entry: number, le: boolean): string | null {
  if (entry < 0 || entry + 12 > b.length) return null;
  const type = readU16(b, entry + 2, le);
  const count = readU32(b, entry + 4, le);
  if (type !== 2 || count < 1 || count > 4096) return null;
  const off = exifValueOffset(b, tiff, entry, le, count);
  if (off == null) return null;
  return b.subarray(off, off + count).toString('ascii').replace(/\0+$/, '').trim() || null;
}

function readRational(b: Buffer, off: number, le: boolean): number | null {
  if (off + 8 > b.length) return null;
  const n = readU32(b, off, le), d = readU32(b, off + 4, le);
  return d ? n / d : null;
}

function readGpsCoord(b: Buffer, tiff: number, entry: number, le: boolean): number | null {
  const type = readU16(b, entry + 2, le);
  const count = readU32(b, entry + 4, le);
  if (type !== 5 || count < 3) return null;
  const off = exifValueOffset(b, tiff, entry, le, count * 8);
  if (off == null) return null;
  const d = readRational(b, off, le), m = readRational(b, off + 8, le), s = readRational(b, off + 16, le);
  return d == null || m == null || s == null ? null : d + (m / 60) + (s / 3600);
}

function parseExifDate(v: string | null): string | null {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(v || '');
  if (!m) return null;
  // Cameras without a clock write 0000:00:00, which Date() rolls into 1899.
  if (Number(m[1]) < 1900 || Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[3]) < 1 || Number(m[3]) > 31) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function findIfd(b: Buffer, tiff: number, ifd: number, le: boolean, wanted: number): number | null {
  if (ifd < 0 || ifd + 2 > b.length) return null;
  const n = readU16(b, ifd, le);
  for (let i = 0; i < n; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > b.length) break;
    if (readU16(b, entry, le) === wanted) return entry;
  }
  return null;
}

function parseExif(exif?: Buffer): { takenAt?: string; camera?: string; lat?: number; lon?: number } {
  if (!exif || exif.length < 14) return {};
  const tiff = exif.subarray(0, 6).toString('ascii') === 'Exif\0\0' ? 6 : 0;
  const endian = exif.subarray(tiff, tiff + 2).toString('ascii');
  const le = endian === 'II';
  if (!le && endian !== 'MM') return {};
  if (readU16(exif, tiff + 2, le) !== 42) return {};
  const ifd0 = tiff + readU32(exif, tiff + 4, le);
  const make = readAscii(exif, tiff, findIfd(exif, tiff, ifd0, le, 0x010f) ?? -1, le);
  const model = readAscii(exif, tiff, findIfd(exif, tiff, ifd0, le, 0x0110) ?? -1, le);
  const exifPtr = findIfd(exif, tiff, ifd0, le, 0x8769);
  const gpsPtr = findIfd(exif, tiff, ifd0, le, 0x8825);
  let takenAt: string | null = null, lat: number | null = null, lon: number | null = null;
  if (exifPtr) {
    const sub = tiff + readU32(exif, exifPtr + 8, le);
    takenAt = parseExifDate(readAscii(exif, tiff, findIfd(exif, tiff, sub, le, 0x9003) ?? -1, le));
  }
  if (gpsPtr) {
    const gps = tiff + readU32(exif, gpsPtr + 8, le);
    const latRef = readAscii(exif, tiff, findIfd(exif, tiff, gps, le, 1) ?? -1, le);
    const latEntry = findIfd(exif, tiff, gps, le, 2);
    const lonRef = readAscii(exif, tiff, findIfd(exif, tiff, gps, le, 3) ?? -1, le);
    const lonEntry = findIfd(exif, tiff, gps, le, 4);
    lat = latEntry ? readGpsCoord(exif, tiff, latEntry, le) : null;
    lon = lonEntry ? readGpsCoord(exif, tiff, lonEntry, le) : null;
    if (lat != null && latRef === 'S') lat = -lat;
    if (lon != null && lonRef === 'W') lon = -lon;
  }
  const camera = [make, model].filter(Boolean).join(' ') || undefined;
  return { takenAt: takenAt || undefined, camera, lat: lat ?? undefined, lon: lon ?? undefined };
}

export async function indexFile(user: User, relPath: string): Promise<NativePhoto | null> {
  const clean = assertPhotoPath(relPath);
  const real = await resolvePhoto(user.username, clean);
  const st = await fsp.stat(real);
  if (!st.isFile()) return null;
  let width: number | null = null, height: number | null = null, camera: string | null = null;
  let lat: number | null = null, lon: number | null = null, takenAt: string | null = fallbackTakenAt(st);
  try {
    const meta = await sharp(real, { failOn: 'none' }).metadata();
    // EXIF orientations 5-8 are quarter turns: the displayed image is h x w.
    const turned = (meta.orientation || 1) >= 5;
    width = (turned ? meta.height : meta.width) ?? null;
    height = (turned ? meta.width : meta.height) ?? null;
    const exif = parseExif(meta.exif);
    takenAt = exif.takenAt || takenAt;
    camera = exif.camera || null;
    if (shouldIndexLocation()) {
      lat = exif.lat ?? null;
      lon = exif.lon ?? null;
    }
  } catch { /* unsupported image: keep filesystem metadata */ }
  db.prepare(`INSERT INTO photo_index
    (user_id,rel_path,taken_at,width,height,size,camera,lat,lon,mtime)
    VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,rel_path) DO UPDATE SET
      taken_at=excluded.taken_at,width=excluded.width,height=excluded.height,size=excluded.size,
      camera=excluded.camera,lat=excluded.lat,lon=excluded.lon,mtime=excluded.mtime`)
    .run(user.id, clean, takenAt, width, height, st.size, camera, lat, lon, Math.floor(st.mtimeMs));
  const saved = db.prepare('SELECT favorite FROM photo_index WHERE user_id=? AND rel_path=?').get(user.id, clean) as any;
  libraryChanged(user.id);
  return rowToItem({ rel_path: clean, taken_at: takenAt, width, height, size: st.size, camera, lat, lon, favorite: saved?.favorite || 0, mtime: Math.floor(st.mtimeMs) });
}

async function walkPhotos(dir: string, root: string, out: string[], videos: string[] = []): Promise<void> {
  let entries: fs.Dirent[];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkPhotos(full, root, out, videos);
    else if (e.isFile() && isImageName(e.name)) out.push(path.relative(root, full).split(path.sep).join('/'));
    else if (e.isFile() && isVideoName(e.name)) videos.push(path.relative(root, full).split(path.sep).join('/'));
  }
}

// ---- Phone videos in the timeline -------------------------------------------
// ffprobe gives duration, display size and the camera's creation time (UTC).
function probeVideo(file: string): Promise<{ duration: number | null; width: number | null; height: number | null; takenAt: string | null }> {
  return new Promise(resolve => {
    const empty = { duration: null, width: null, height: null, takenAt: null };
    let out = '';
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
        'format=duration:format_tags=creation_time:stream=width,height:stream_tags=rotate:stream_side_data=rotation',
        '-of', 'json', file], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { return resolve(empty); }
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15_000);
    proc.stdout!.on('data', (d: Buffer) => { if (out.length < 64_000) out += d.toString(); });
    proc.on('error', () => { clearTimeout(timer); resolve(empty); });
    proc.on('close', () => {
      clearTimeout(timer);
      try {
        const data = JSON.parse(out);
        const stream = data.streams?.[0] || {};
        const rotation = Math.abs(Number(stream.tags?.rotate ?? stream.side_data_list?.find((s: any) => s.rotation != null)?.rotation ?? 0)) % 180;
        const w = Number(stream.width) || null, h = Number(stream.height) || null;
        const created = data.format?.tags?.creation_time ? new Date(data.format.tags.creation_time) : null;
        // Cameras without a clock write 1970/1904 epochs.
        const takenAt = created && !Number.isNaN(created.getTime()) && created.getFullYear() >= 1990 ? created.toISOString() : null;
        const duration = Number(data.format?.duration);
        resolve({ duration: Number.isFinite(duration) ? Math.round(duration * 10) / 10 : null,
          width: rotation === 90 ? h : w, height: rotation === 90 ? w : h, takenAt });
      } catch { resolve(empty); }
    });
  });
}

async function indexVideo(user: User, rel: string, real: string, st: fs.Stats): Promise<void> {
  const meta = await probeVideo(real);
  db.prepare(`INSERT INTO photo_videos (user_id,rel_path,taken_at,width,height,duration,size,mtime)
    VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id,rel_path) DO UPDATE SET taken_at=excluded.taken_at,width=excluded.width,height=excluded.height,
      duration=excluded.duration,size=excluded.size,mtime=excluded.mtime`)
    .run(user.id, rel, meta.takenAt || fallbackTakenAt(st), meta.width, meta.height, meta.duration, st.size, Math.floor(st.mtimeMs));
}

async function syncVideos(user: User, root: string, found: string[]): Promise<void> {
  const live = new Set(found);
  const old = db.prepare('SELECT size,mtime FROM photo_videos WHERE user_id=? AND rel_path=?');
  const pending: string[] = [];
  for (const rel of found) {
    try {
      const st = await fsp.stat(path.join(root, rel));
      const row = old.get(user.id, rel) as any;
      if (!row || row.size !== st.size || row.mtime !== Math.floor(st.mtimeMs)) pending.push(rel);
    } catch { /* vanished mid-scan */ }
  }
  // A few probes at a time: a first scan can meet hundreds of phone videos.
  let next = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (next < pending.length) {
      const rel = pending[next++];
      try {
        const real = path.join(root, rel);
        await indexVideo(user, rel, real, await fsp.stat(real));
      } catch { /* per-file failure must not abort scans */ }
    }
  }));
  const del = db.prepare('DELETE FROM photo_videos WHERE user_id=? AND rel_path=?');
  for (const row of db.prepare('SELECT rel_path FROM photo_videos WHERE user_id=?').all(user.id) as any[]) {
    if (!live.has(row.rel_path)) del.run(user.id, row.rel_path);
  }
}

export function countVideos(userId: number): number {
  return (db.prepare('SELECT COUNT(*) c FROM photo_videos WHERE user_id=?').get(userId) as any).c || 0;
}

export function resolveVideo(username: string, relPath: string): Promise<string> {
  return storage.resolveAsync(username, assertVideoPath(relPath));
}

/** Drops a video from the timeline (after it was moved to trash). */
export function forgetVideo(userId: number, relPath: string) {
  db.prepare('DELETE FROM photo_videos WHERE user_id=? AND rel_path=?').run(userId, relPath);
}

async function runScan(user: User): Promise<number> {
  const root = await storage.userRootAsync(user.username);
  const photosRoot = path.join(root, 'Photos');
  const found: string[] = [];
  const videos: string[] = [];
  await walkPhotos(photosRoot, root, found, videos);
  const live = new Set(found);
  // Unchanged files are normally skipped, so photos indexed while location
  // indexing was off would never gain coordinates. Re-read them once per user
  // after the policy is switched on.
  const backfillKey = `photo_location_backfill:${user.id}`;
  const backfill = shouldIndexLocation() && getSetting(backfillKey, '0') !== '1';
  for (const rel of found) {
    try {
      const st = await fsp.stat(path.join(root, rel));
      const old = db.prepare('SELECT size,mtime,lat FROM photo_index WHERE user_id=? AND rel_path=?').get(user.id, rel) as any;
      if (!old || old.size !== st.size || old.mtime !== Math.floor(st.mtimeMs) || (backfill && old.lat == null)) await indexFile(user, rel);
    } catch { /* per-file failure must not abort scans */ }
  }
  if (backfill) setSetting(backfillKey, '1');
  else if (!shouldIndexLocation() && getSetting(backfillKey, '0') === '1') setSetting(backfillKey, '0');
  const rows = db.prepare('SELECT rel_path FROM photo_index WHERE user_id=?').all(user.id) as any[];
  const del = db.prepare('DELETE FROM photo_index WHERE user_id=? AND rel_path=?');
  for (const row of rows) if (!live.has(row.rel_path)) del.run(user.id, row.rel_path);
  await syncVideos(user, root, videos);
  const count = countPhotos(user.id);
  lastScan.set(user.id, new Date().toISOString());
  libraryChanged(user.id);
  return count;
}

export function scan(user: User): Promise<number> {
  const existing = running.get(user.id);
  if (existing) return existing;
  const p = runScan(user).finally(() => running.delete(user.id));
  running.set(user.id, p);
  return p;
}

export function countPhotos(userId: number): number {
  return (db.prepare('SELECT COUNT(*) c FROM photo_index WHERE user_id=?').get(userId) as any).c || 0;
}

export function status(userId: number) {
  return { enabled: true, count: countPhotos(userId), videos: countVideos(userId), lastScan: lastScan.get(userId) || null };
}

export function timeline(user: User, opts: { cursor?: string; limit?: number; videos?: boolean }) {
  const limit = Math.max(1, Math.min(Number(opts.limit) || 200, 500));
  let cursor: { takenAt: string; path: string } | null = null;
  if (opts.cursor) {
    try { cursor = JSON.parse(Buffer.from(opts.cursor, 'base64url').toString('utf8')); } catch { cursor = null; }
    // The cursor is client-supplied; non-string fields would reach SQLite as unbindable values.
    if (!cursor || typeof cursor.takenAt !== 'string' || typeof cursor.path !== 'string') throw Object.assign(new Error('bad_cursor'), { status: 400 });
  }
  // Photos and phone videos share one keyset-paged stream (videos: opt-out).
  const media = opts.videos === false
    ? `SELECT rel_path,taken_at,width,height,size,camera,lat,lon,favorite,mtime,NULL duration,'image' kind FROM photo_index WHERE user_id=@user`
    : `SELECT rel_path,taken_at,width,height,size,camera,lat,lon,favorite,mtime,NULL duration,'image' kind FROM photo_index WHERE user_id=@user
       UNION ALL
       SELECT rel_path,taken_at,width,height,size,NULL,NULL,NULL,0,mtime,duration,'video' FROM photo_videos WHERE user_id=@user`;
  const rows = cursor
    ? db.prepare(`SELECT * FROM (${media}) WHERE (taken_at < @at OR (taken_at = @at AND rel_path > @path))
        ORDER BY taken_at DESC, rel_path ASC LIMIT @limit`).all({ user: user.id, at: cursor.takenAt, path: cursor.path, limit: limit + 1 }) as any[]
    : db.prepare(`SELECT * FROM (${media}) ORDER BY taken_at DESC, rel_path ASC LIMIT @limit`).all({ user: user.id, limit: limit + 1 }) as any[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(rowToItem),
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify({ takenAt: last.taken_at, path: last.rel_path })).toString('base64url')
      : null,
  };
}

export function months(userId: number) {
  return db.prepare(`SELECT substr(taken_at,1,7) month, COUNT(*) count
    FROM photo_index WHERE user_id=? AND taken_at IS NOT NULL GROUP BY month ORDER BY month DESC`).all(userId);
}

// Geotagged photos for the Places map (newest first). Capped so a huge library
// stays responsive on the client; the map clusters them anyway.
export function geo(userId: number) {
  if (!shouldIndexLocation()) return [];
  return (db.prepare(`SELECT rel_path path, lat, lon, taken_at takenAt, width, height, size, camera, favorite, mtime
    FROM photo_index WHERE user_id=? AND lat IS NOT NULL AND lon IS NOT NULL
    ORDER BY taken_at DESC, rel_path ASC LIMIT 5000`).all(userId) as any[]).map(row => ({ ...row, favorite: !!row.favorite }));
}

// Browsers cannot render these even though sharp can decode them.
const PREVIEW_EXT = new Set(['.tiff', '.heic', '.heif']);
export function needsPreview(relPath: string): boolean {
  return PREVIEW_EXT.has(path.extname(relPath).toLowerCase());
}

// Uploads carry the client's (past) mtime, so "cache newer than source" says
// nothing about whether the cache was made from this file. The key therefore
// covers the content identity, and deletes drop the entry explicitly.
function cacheFile(userId: number, clean: string, st: fs.Stats | null, kind: 'thumb' | 'preview'): string {
  const identity = st ? `${clean}\n${st.size}\n${Math.floor(st.mtimeMs)}${kind === 'preview' ? '\npreview' : ''}` : clean;
  return path.join(config.thumbsDir, 'photos', String(userId), crypto.createHash('sha1').update(identity).digest('hex') + '.webp');
}

async function cachedRender(user: User, relPath: string, kind: 'thumb' | 'preview'): Promise<string> {
  const clean = assertPhotoPath(relPath);
  const src = await resolvePhoto(user.username, clean);
  const st = await fsp.stat(src);
  const dest = cacheFile(user.id, clean, st, kind);
  try { if ((await fsp.stat(dest)).size > 0) return dest; } catch { /* cache miss */ }
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // Entries written before the key covered size+mtime were named after the path alone.
  await fsp.rm(cacheFile(user.id, clean, null, kind), { force: true }).catch(() => {});
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    // HEIF decodes are already upright (libheif applies the HEIF transforms).
    const image = await photoPipeline(src, kind === 'thumb' ? 960 : 2560);
    await (kind === 'thumb'
      ? image.resize({ width: 480, withoutEnlargement: true }).webp({ quality: 70 })
      : image.resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 })).toFile(tmp);
    await fsp.rename(tmp, dest);
    return dest;
  } catch {
    throw Object.assign(new Error('unsupported_media'), { status: 415 });
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

export function thumb(user: User, relPath: string): Promise<string> { return cachedRender(user, relPath, 'thumb'); }
export function preview(user: User, relPath: string): Promise<string> { return cachedRender(user, relPath, 'preview'); }

/** Call before the photo is moved or replaced: the cache key needs its current stat. */
export async function dropCached(user: User, relPath: string): Promise<void> {
  const clean = assertPhotoPath(relPath);
  const st = await resolvePhoto(user.username, clean).then(real => fsp.stat(real)).catch(() => null);
  const files = [cacheFile(user.id, clean, null, 'thumb')];
  if (st) files.push(cacheFile(user.id, clean, st, 'thumb'), cacheFile(user.id, clean, st, 'preview'));
  await Promise.all(files.map(file => fsp.rm(file, { force: true }).catch(() => {})));
}

/** Metadata alone proves nothing: sharp reads HEIC headers but ships no HEVC decoder. */
export async function assertDecodable(file: string, name = file): Promise<void> {
  if (isHeif(name)) {
    // Upload temp files have no extension: the caller passes the original name.
    const decoded = await decodeHeif(file, 64).catch(() => null);
    if (decoded && (await sharp(decoded).metadata().catch(() => null))?.width) return;
    throw Object.assign(new Error('unsupported_image_format'), { status: 415 });
  }
  const open = () => sharp(file, { failOn: 'error', limitInputPixels: 200_000_000 });
  const metadata = await open().metadata().catch(() => { throw Object.assign(new Error('invalid_image'), { status: 415 }); });
  if (!metadata.format || !metadata.width || !metadata.height) throw Object.assign(new Error('invalid_image'), { status: 415 });
  // Lenient on purpose: a slightly damaged photo that still renders is worth keeping.
  await sharp(file, { failOn: 'none', limitInputPixels: 200_000_000 }).resize({ width: 16, height: 16, fit: 'inside' }).raw().toBuffer()
    .catch(() => { throw Object.assign(new Error('unsupported_image_format'), { status: 415 }); });
}

// ---- "On this day" memories -------------------------------------------------
// taken_at holds the EXIF wall-clock time converted with the SERVER's zone
// (parseExifDate builds a local Date), so the server's local getters give the
// original calendar day back. Matching is by month/day in earlier years only.

export interface MemoryDay { year: number; month: number; day: number }
export interface MemoryGroup { year: number; yearsAgo: number; items: NativePhoto[] }

const DAY_MS = 86_400_000;

/** "YYYY-MM-DD" from the client (its local today), or the server's today. */
export function parseMemoryDay(value: unknown, now = new Date()): MemoryDay {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (m) {
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    const check = new Date(year, month - 1, day);
    if (year >= 1900 && year <= 2200 && check.getMonth() === month - 1 && check.getDate() === day) return { year, month, day };
  }
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

/** Calendar distance in days between a photo's month/day and today's, ignoring the year (wraps over New Year). */
export function memoryDayDistance(taken: Date, today: MemoryDay): number {
  const y = taken.getFullYear();
  const photoDay = Date.UTC(y, taken.getMonth(), taken.getDate());
  let best = Infinity;
  for (const k of [-1, 0, 1]) {
    // A 29 February "today" in a non-leap photo year lands on 1 March: close enough.
    const anchor = Date.UTC(y + k, today.month - 1, today.day);
    best = Math.min(best, Math.abs(Math.round((anchor - photoDay) / DAY_MS)));
  }
  return best;
}

/**
 * Picks memories from candidate rows: photos from earlier years taken on today's
 * month/day; when there are none, within ±`spread` days. Grouped by year (newest
 * first), each year's photos in time order, at most `limit` photos overall.
 */
export function pickMemories(rows: any[], today: MemoryDay, opts: { limit?: number; spread?: number } = {}): MemoryGroup[] {
  const limit = Math.max(1, Math.min(Number(opts.limit) || 60, 200));
  const spread = opts.spread ?? 3;
  const dated = rows.flatMap(row => {
    const taken = row?.taken_at ? new Date(row.taken_at) : null;
    if (!taken || Number.isNaN(taken.getTime()) || taken.getFullYear() >= today.year) return [];
    return [{ row, taken, distance: memoryDayDistance(taken, today) }];
  });
  let chosen = dated.filter(entry => entry.distance === 0);
  if (!chosen.length) chosen = dated.filter(entry => entry.distance <= spread);
  chosen.sort((a, b) => b.taken.getFullYear() - a.taken.getFullYear() || a.distance - b.distance
    || a.taken.getTime() - b.taken.getTime() || String(a.row.rel_path).localeCompare(String(b.row.rel_path)));
  const groups = new Map<number, MemoryGroup>();
  for (const entry of chosen.slice(0, limit)) {
    const year = entry.taken.getFullYear();
    if (!groups.has(year)) groups.set(year, { year, yearsAgo: today.year - year, items: [] });
    groups.get(year)!.items.push(rowToItem(entry.row));
  }
  for (const group of groups.values()) group.items.sort((a, b) => String(a.takenAt).localeCompare(String(b.takenAt)));
  return [...groups.values()];
}

/** UTC "MM-DD" keys that can hold a local day within ±days of today (UTC offsets shift by at most a day). */
export function memoryCandidateKeys(today: MemoryDay, days: number): string[] {
  const keys = new Set<string>();
  for (let offset = -(days + 1); offset <= days + 1; offset++) {
    const d = new Date(Date.UTC(2000, today.month - 1, today.day + offset)); // 2000: leap year keeps 29 Feb
    keys.add(`${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`);
  }
  return [...keys];
}

export function memories(userId: number, opts: { date?: unknown; limit?: unknown } = {}): { date: string; exact: boolean; groups: MemoryGroup[] } {
  const today = parseMemoryDay(opts.date);
  const spread = 3;
  const keys = memoryCandidateKeys(today, spread);
  const rows = db.prepare(`SELECT * FROM photo_index WHERE user_id=? AND taken_at IS NOT NULL
      AND substr(taken_at,6,5) IN (${keys.map(() => '?').join(',')}) AND substr(taken_at,1,4) < ?
    ORDER BY taken_at DESC LIMIT 5000`).all(userId, ...keys, String(today.year + 1)) as any[];
  const groups = pickMemories(rows, today, { limit: Number(opts.limit) || 60, spread });
  const exact = groups.some(group => group.items.some(item => item.takenAt && memoryDayDistance(new Date(item.takenAt), today) === 0));
  const date = `${today.year}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
  return { date, exact, groups };
}
