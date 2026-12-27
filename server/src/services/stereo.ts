import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { config } from '../config.js';
import { db, notify } from '../lib/db.js';
import { rowToUser } from '../lib/auth.js';
import {
  buildCastCompatibilityArgs, buildIw3Args, progressFromIw3, STEREO_PROFILE as PROFILE,
  type StereoKind, type StereoPayload,
} from '../lib/stereo-profile.js';
import type { JellyfinContentFeature } from './content-access.js';
import { assertContentFeature } from './content-access.js';
import { authorizeSubtitleItem, resolveMediaPath } from './subtitles.js';
import * as writes from './storage-write.js';

export type { StereoKind, StereoPayload } from '../lib/stereo-profile.js';
type StereoTask = { id: string; userId: number; payload: StereoPayload };

const PREVIEW_SECONDS = 30;
const queue: StereoTask[] = [];
const processes = new Map<string, ChildProcess>();
let active = false;

const uid = (prefix: string) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
const now = () => new Date().toISOString();
const fullPath = (filename: string) => path.join(config.stereoDir, path.basename(filename));

function owner(userId: number) {
  const row = db.prepare('SELECT * FROM users WHERE id=? AND disabled_at IS NULL').get(userId) as any;
  if (!row) throw Object.assign(new Error('account_deactivated'), { status: 403 });
  return rowToUser(row);
}

function assertStillAllowed(userId: number, feature: JellyfinContentFeature): void {
  assertContentFeature(owner(userId), feature);
}

export function stereoAvailable(): boolean {
  return config.stereoEnabled && fs.existsSync(config.stereoPython);
}

export function list(itemId: string, userId: number) {
  return db.prepare(`SELECT id,item_id itemId,kind,profile,start_sec startSec,duration_sec durationSec,
      size_bytes sizeBytes,created_at createdAt
    FROM stereo_renditions WHERE item_id=? AND created_by=?
    ORDER BY CASE kind WHEN 'full' THEN 0 ELSE 1 END,created_at DESC`).all(itemId, userId);
}

export function ownedRendition(id: string, userId: number, itemId?: string) {
  return db.prepare(`SELECT * FROM stereo_renditions WHERE id=? AND created_by=?${itemId ? ' AND item_id=?' : ''}`)
    .get(...(itemId ? [id, userId, itemId] : [id, userId])) as any;
}

export function renditionPath(row: any): string {
  return fullPath(String(row.filename || ''));
}

export function castRenditionPath(row: any): string {
  return fullPath(`${path.basename(String(row.id || ''))}.cast.mp4`);
}

async function probeMedia(source: string): Promise<{ duration: number; width: number; height: number }> {
  return new Promise(resolve => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'format=duration:stream=width,height', '-of', 'json', source]);
    let output = '';
    child.stdout.on('data', chunk => { if (output.length < 4096) output += chunk; });
    child.once('error', () => resolve({ duration: 0, width: 0, height: 0 }));
    child.once('close', () => {
      try {
        const parsed = JSON.parse(output);
        resolve({
          duration: Math.max(0, Number(parsed?.format?.duration) || 0),
          width: Math.max(0, Number(parsed?.streams?.[0]?.width) || 0),
          height: Math.max(0, Number(parsed?.streams?.[0]?.height) || 0),
        });
      } catch { resolve({ duration: 0, width: 0, height: 0 }); }
    });
  });
}

function setProgress(jobId: string, value: number, userId: number, feature: JellyfinContentFeature): void {
  assertStillAllowed(userId, feature);
  const updated = db.prepare("UPDATE jobs SET progress=? WHERE id=? AND status='running'")
    .run(Math.max(0, Math.min(0.99, value)), jobId);
  if (!updated.changes) throw new Error('stereo_job_cancelled');
}

async function runIw3(jobId: string, args: string[], userId: number, feature: JellyfinContentFeature): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(config.stereoPython, args, {
      cwd: '/opt/nunif',
      env: { ...process.env, PYTHONPATH: '/opt/nunif', NUNIF_HOME: '/data/iw3-cache', PYTHONUNBUFFERED: '1' },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    processes.set(jobId, child);
    let diagnostic = '';
    let raw = 0;
    let conversionStarted = false;
    const output = (buffer: Buffer) => {
      const text = buffer.toString('utf8');
      diagnostic = (diagnostic + text).slice(-16_384);
      const parsed = progressFromIw3(raw, conversionStarted, text);
      raw = parsed.raw;
      conversionStarted = parsed.conversionStarted;
      if (parsed.progress != null) {
        try { setProgress(jobId, parsed.progress, userId, feature); }
        catch (error) { stopProcess(child); reject(error); }
      }
    };
    child.stdout?.on('data', output);
    child.stderr?.on('data', output);
    child.once('error', error => reject(error));
    child.once('close', (code, signal) => {
      processes.delete(jobId);
      if (code === 0) resolve();
      else {
        console.error(`[stereo ${jobId}] iw3 exited code=${code} signal=${signal || 'none'}\n${diagnostic}`);
        const status = (db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId) as any)?.status;
        reject(new Error(status === 'cancelled' ? 'stereo_job_cancelled' : 'stereo_generation_failed'));
      }
    });
  });
}

async function runCastCompatibility(jobId: string, args: string[], userId: number, feature: JellyfinContentFeature): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    processes.set(jobId, child);
    let diagnostic = '';
    child.stderr?.on('data', chunk => { diagnostic = (diagnostic + chunk.toString('utf8')).slice(-16_384); });
    const permissionTimer = setInterval(() => {
      try { setProgress(jobId, 0.99, userId, feature); }
      catch (error) { stopProcess(child); reject(error); }
    }, 5_000);
    permissionTimer.unref();
    child.once('error', error => reject(error));
    child.once('close', (code, signal) => {
      clearInterval(permissionTimer);
      processes.delete(jobId);
      if (code === 0) resolve();
      else {
        console.error(`[stereo ${jobId}] cast encode exited code=${code} signal=${signal || 'none'}\n${diagnostic}`);
        const status = (db.prepare('SELECT status FROM jobs WHERE id=?').get(jobId) as any)?.status;
        reject(new Error(status === 'cancelled' ? 'stereo_job_cancelled' : 'stereo_cast_encode_failed'));
      }
    });
  });
}

function stopProcess(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === 'win32') child.kill('SIGTERM');
    else process.kill(-child.pid, 'SIGTERM');
  } catch { try { child.kill('SIGTERM'); } catch { /* already gone */ } }
}

async function generate(task: StereoTask): Promise<string> {
  if (!stereoAvailable()) throw new Error('stereo_worker_unavailable');
  const feature = await authorizeSubtitleItem(task.userId, task.payload.itemId);
  const source = await resolveMediaPath(task.payload.itemId);
  if (/^https?:\/\//i.test(source)) throw new Error('stereo_source_not_mounted');
  const sourceStat = await fsp.stat(source);
  if (!sourceStat.isFile()) throw new Error('stereo_source_not_file');
  const media = await probeMedia(source);
  const { duration } = media;
  if (!duration) throw new Error('stereo_source_duration_unknown');
  if (task.payload.kind === 'preview' && task.payload.startSec >= duration) throw new Error('stereo_preview_out_of_range');

  const user = owner(task.userId);
  const expectedBytes = task.payload.kind === 'preview'
    ? Math.min(2 * 1024 ** 3, Math.max(256 * 1024 ** 2, Math.ceil(sourceStat.size * PREVIEW_SECONDS / duration * 2)))
    : Math.max(2 * 1024 ** 3, Math.ceil(sourceStat.size * 6));
  const reservation = await writes.reserveStorageOperation(user, expectedBytes, expectedBytes, config.stereoDir);
  let supplementalReservation: writes.StorageReservation | undefined;
  const id = uid('stereo');
  const filename = `${id}.mp4`;
  const castFilename = `${id}.cast.mp4`;
  const destination = fullPath(filename);
  const castDestination = fullPath(castFilename);
  const temporary = fullPath(`.${id}.working.mp4`);
  const castTemporary = fullPath(`.${id}.cast.working.mp4`);
  const sceneCache = fullPath(`.${id}.scenes.json`);
  const refreshTimer = setInterval(() => writes.refreshStorageReservation(reservation), 30 * 60_000);
  refreshTimer.unref();
  try {
    await runIw3(task.id, buildIw3Args(source, temporary, sceneCache, task.payload), task.userId, feature);
    assertStillAllowed(task.userId, feature);
    const outputStat = await fsp.stat(temporary);
    if (!outputStat.isFile() || outputStat.size < 1024) throw new Error('stereo_output_invalid');
    let castOutputBytes = 0;
    if (task.payload.kind === 'full') {
      await runCastCompatibility(task.id,
        buildCastCompatibilityArgs(temporary, castTemporary, media.width, media.height), task.userId, feature);
      const castStat = await fsp.stat(castTemporary);
      if (!castStat.isFile() || castStat.size < 1024) throw new Error('stereo_cast_output_invalid');
      castOutputBytes = castStat.size;
    }
    setProgress(task.id, 0.99, task.userId, feature);
    const totalOutputBytes = outputStat.size + castOutputBytes;
    // The bytes now physically exist, so stop double-counting that headroom.
    // CRF output is data-dependent; if it exceeded the conservative forecast,
    // reserve the exact quota delta before making the rendition visible.
    writes.settleStorageReservationPhysical(reservation);
    if (totalOutputBytes > reservation.bytes) {
      supplementalReservation = await writes.reserveStorageOperation(user, totalOutputBytes - reservation.bytes, 0);
    }
    try {
      await fsp.rename(temporary, destination);
      if (task.payload.kind === 'full') await fsp.rename(castTemporary, castDestination);
    } catch (error) {
      await Promise.all([
        fsp.rm(destination, { force: true }).catch(() => {}),
        fsp.rm(castDestination, { force: true }).catch(() => {}),
      ]);
      throw error;
    }
    const old = db.prepare('SELECT id,filename FROM stereo_renditions WHERE item_id=? AND created_by=? AND kind=?')
      .get(task.payload.itemId, task.userId, task.payload.kind) as any;
    try {
      db.transaction(() => {
        if (old) db.prepare('DELETE FROM stereo_renditions WHERE id=?').run(old.id);
        db.prepare(`INSERT INTO stereo_renditions
          (id,item_id,kind,filename,profile,start_sec,duration_sec,size_bytes,created_by,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
          id, task.payload.itemId, task.payload.kind, filename, JSON.stringify(PROFILE), task.payload.startSec,
          task.payload.kind === 'preview' ? Math.min(PREVIEW_SECONDS, duration - task.payload.startSec) : duration,
          totalOutputBytes, task.userId, now(),
        );
      })();
    } catch (error) {
      await Promise.all([
        fsp.rm(destination, { force: true }).catch(() => {}),
        fsp.rm(castDestination, { force: true }).catch(() => {}),
      ]);
      throw error;
    }
    if (old) await Promise.all([
      fsp.rm(fullPath(old.filename), { force: true }).catch(() => {}),
      fsp.rm(castRenditionPath(old), { force: true }).catch(() => {}),
    ]);
    return id;
  } finally {
    clearInterval(refreshTimer);
    writes.releaseStorage(supplementalReservation);
    writes.releaseStorage(reservation);
    await Promise.all([
      fsp.rm(temporary, { force: true }).catch(() => {}),
      fsp.rm(castTemporary, { force: true }).catch(() => {}),
      fsp.rm(sceneCache, { force: true }).catch(() => {}),
    ]);
  }
}

function drain(): void {
  if (active) return;
  const task = queue.shift();
  if (!task) return;
  active = true;
  const claimed = db.prepare(`UPDATE jobs SET status='running',progress=0,error=NULL,finished_at=NULL
    WHERE id=? AND status='queued' AND EXISTS (SELECT 1 FROM users WHERE id=jobs.user_id AND disabled_at IS NULL)`).run(task.id);
  if (!claimed.changes) { active = false; queueMicrotask(drain); return; }
  void generate(task).then(renditionId => {
    const completed = db.prepare(`UPDATE jobs SET status='done',progress=1,result_urls=?,finished_at=datetime('now')
      WHERE id=? AND status='running'`).run(JSON.stringify([renditionId]), task.id);
    if (completed.changes) notify(task.userId, '3D movie ready', 'Your red/cyan rendition is ready to watch.', 'success', undefined, { category: 'jobs' });
  }).catch(error => {
    const status = (db.prepare('SELECT status FROM jobs WHERE id=?').get(task.id) as any)?.status;
    if (status === 'cancelled') return;
    const code = String(error?.message || 'stereo_generation_failed');
    db.prepare("UPDATE jobs SET status='error',error=?,finished_at=datetime('now') WHERE id=? AND status='running'")
      .run(/^[a-z][a-z0-9_]{1,100}$/i.test(code) ? code : 'stereo_generation_failed', task.id);
    notify(task.userId, '3D conversion failed', 'Aerie could not create this 3D rendition.', 'error', undefined, { category: 'jobs' });
  }).finally(() => { active = false; drain(); });
}

export function enqueue(itemId: string, userId: number, kind: StereoKind, startSec = 0): string {
  if (!stereoAvailable()) throw Object.assign(new Error('stereo_worker_unavailable'), { status: 503 });
  const safeStart = Number.isFinite(Number(startSec)) ? Math.max(0, Number(startSec)) : 0;
  const duplicate = db.prepare(`SELECT 1 FROM jobs WHERE user_id=? AND type='stereo' AND status IN ('queued','running')
    AND prompt=? LIMIT 1`).get(userId, `${kind}:${itemId}`);
  if (duplicate) throw Object.assign(new Error('stereo_job_already_active'), { status: 409 });
  const pending = db.prepare("SELECT COUNT(*) count FROM jobs WHERE user_id=? AND type='stereo' AND status IN ('queued','running')")
    .get(userId) as any;
  if (Number(pending?.count || 0) >= 3) throw Object.assign(new Error('too_many_active_stereo_jobs'), { status: 429 });
  const payload: StereoPayload = { kind, itemId, startSec: safeStart };
  const id = uid('job');
  db.prepare('INSERT INTO jobs (id,user_id,type,status,prompt,payload,progress) VALUES (?,?,?,?,?,?,0)')
    .run(id, userId, 'stereo', 'queued', `${kind}:${itemId}`, JSON.stringify(payload));
  queue.push({ id, userId, payload });
  drain();
  return id;
}

export function cancel(jobId: string, userId: number): boolean {
  const changed = db.prepare(`UPDATE jobs SET status='cancelled',error=NULL,finished_at=datetime('now')
    WHERE id=? AND user_id=? AND type='stereo' AND status IN ('queued','running')`).run(jobId, userId);
  const child = processes.get(jobId);
  if (child) stopProcess(child);
  return changed.changes > 0;
}

export function recoverStereoJobs(): void {
  const rows = db.prepare(`SELECT j.id,j.user_id userId,j.payload FROM jobs j JOIN users u ON u.id=j.user_id
    WHERE j.type='stereo' AND j.status IN ('queued','running') AND u.disabled_at IS NULL
    ORDER BY j.created_at,j.rowid`).all() as any[];
  for (const row of rows) {
    try {
      const payload = JSON.parse(String(row.payload || '')) as StereoPayload;
      if (!payload.itemId || !['preview', 'full'].includes(payload.kind)) throw new Error('invalid payload');
      db.prepare("UPDATE jobs SET status='queued',progress=0,error=NULL,finished_at=NULL WHERE id=?").run(row.id);
      queue.push({ id: row.id, userId: row.userId, payload });
    } catch {
      db.prepare("UPDATE jobs SET status='error',error='stereo_job_cannot_resume',finished_at=datetime('now') WHERE id=?").run(row.id);
    }
  }
  drain();
}
