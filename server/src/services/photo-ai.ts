// Photos content search ("strand", "hond", "birthday cake") and face grouping.
//
// A self-hosted Immich machine-learning server (deploy/aerie-ml.sh, ML_URL)
// turns each photo into a multilingual CLIP vector and finds faces with an
// embedding per face. Everything here is per account: vectors, faces, people
// and the in-memory search matrices are keyed by user id and never mixed.
// Aerie works unchanged when ML_URL is unset — search answers 503 and the
// indexer stays idle.
//
// Indexing is a low-priority background loop (2 photos in flight across all
// accounts, round-robin so one big library does not starve the others). It
// reads the cached 480px thumbnail for CLIP and, when faces are on, one
// 1440px render for both models in a single request. Failures retry with
// backoff up to MAX_ATTEMPTS; an unreachable ML server pauses the loop.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { db } from '../lib/db.js';
import type { User } from '../lib/model.js';
import { config } from '../config.js';
import * as photolib from './photolib.js';
import { outboundJson, OutboundHttpError } from './outbound-http.js';

const MAX_ATTEMPTS = 3;
// Photos in flight across all accounts (raise while the ML server runs on the GPU).
const IN_FLIGHT = Math.max(1, Math.min(8, Number(process.env.AERIE_ML_CONCURRENCY) || 2));
const ROUND = 8;              // photos per account before the next account gets a turn
const FACE_EDGE = 1440;       // render size for face detection (and the crops)
const PAUSE_MS = 5 * 60_000;  // after the ML server stops answering
// Face clustering (Immich's defaults): a face with ≥ MIN_FACES neighbours
// within MAX_DISTANCE (cosine) founds or joins a person.
const MAX_DISTANCE = 0.5;
const MIN_FACES = 3;
const MIN_FACE_PX = 36;       // smaller faces are kept but never clustered (too blurry to trust)
// Search: a photo matches when it scores close to the best match and above an
// absolute floor (calibrated per model family on real phone photos).
const SEARCH_LIMIT_MAX = 200;

export function configured(): boolean { return !!config.ml.url; }
const clipModel = () => config.ml.clipModel;
const faceModel = () => config.ml.faceModel;

// ---- per-account settings ----------------------------------------------------

export interface PhotoAiPrefs { search: boolean; faces: boolean; facesPromptDismissed: boolean }

export function prefs(userId: number): PhotoAiPrefs {
  const row = db.prepare('SELECT * FROM photo_ai_users WHERE user_id=?').get(userId) as any;
  return {
    search: row ? !!row.search_enabled : true,
    faces: row ? !!row.faces_enabled : false,
    facesPromptDismissed: row ? !!row.faces_prompt_dismissed : false,
  };
}

function ensureUserRow(userId: number) {
  db.prepare('INSERT OR IGNORE INTO photo_ai_users (user_id) VALUES (?)').run(userId);
}

export function setPrefs(userId: number, patch: Partial<PhotoAiPrefs>): PhotoAiPrefs {
  ensureUserRow(userId);
  const before = prefs(userId);
  const next = { ...before };
  if (typeof patch.search === 'boolean') next.search = patch.search;
  if (typeof patch.faces === 'boolean') next.faces = patch.faces;
  if (typeof patch.facesPromptDismissed === 'boolean') next.facesPromptDismissed = patch.facesPromptDismissed;
  // Answering the one-time offer either way dismisses it.
  if (typeof patch.faces === 'boolean') next.facesPromptDismissed = true;
  db.prepare(`UPDATE photo_ai_users SET search_enabled=?,faces_enabled=?,faces_prompt_dismissed=?,updated_at=datetime('now')
    WHERE user_id=?`).run(next.search ? 1 : 0, next.faces ? 1 : 0, next.facesPromptDismissed ? 1 : 0, userId);
  if (before.search && !next.search) purgeSearch(userId);
  if (before.faces && !next.faces) purgeFaces(userId);
  if ((!before.search && next.search) || (!before.faces && next.faces)) kick();
  return next;
}

/** Turning content search off drops this account's photo vectors. */
export function purgeSearch(userId: number) {
  db.prepare('UPDATE photo_ai SET clip=NULL,clip_model=NULL WHERE user_id=?').run(userId);
  db.prepare('DELETE FROM photo_ai WHERE user_id=? AND clip_model IS NULL AND faces_model IS NULL').run(userId);
  matrices.delete(userId);
}

/** Turning face recognition off deletes every face, person and crop of this account. */
export function purgeFaces(userId: number) {
  db.transaction(() => {
    db.prepare('DELETE FROM photo_faces WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM photo_people WHERE user_id=?').run(userId);
    db.prepare('UPDATE photo_ai SET faces_model=NULL,face_count=0 WHERE user_id=?').run(userId);
    db.prepare('DELETE FROM photo_ai WHERE user_id=? AND clip_model IS NULL AND faces_model IS NULL').run(userId);
    db.prepare('UPDATE photo_ai_users SET faces_dirty=0,cluster_cursor=0 WHERE user_id=?').run(userId);
  })();
  void fsp.rm(faceCropDir(userId), { recursive: true, force: true }).catch(() => {});
}

// ---- ML client -----------------------------------------------------------------

type Entries = Record<string, unknown>;

async function predict(entries: Entries, input: { image?: Buffer; text?: string }, timeoutMs = 120_000): Promise<any> {
  const base = config.ml.url.replace(/\/+$/, '');
  const form = new FormData();
  form.set('entries', JSON.stringify(entries));
  if (input.image) form.set('image', new Blob([new Uint8Array(input.image)]), 'image.jpg');
  else form.set('text', input.text || '');
  const res = await outboundJson<any>(`${base}/predict`, { method: 'POST', body: form, timeoutMs, maxBytes: 32 * 1024 * 1024 });
  return res.body;
}

function isUnreachable(error: unknown): boolean {
  if (error instanceof OutboundHttpError) {
    if (['network_error', 'timeout', 'aborted', 'invalid_url', 'unsupported_protocol'].includes(error.code)) return true;
    // 5xx from the ML server = it is up but broken (e.g. model download failed): pause too.
    return error.code === 'upstream_status' && (error.upstreamStatus || 0) >= 500;
  }
  return false;
}

/** Parses an embedding ("[0.1, …]" string or array) into a unit-length Float32Array. */
export function parseVector(value: unknown): Float32Array {
  const list = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(list) || !list.length) throw new Error('ml_bad_embedding');
  const vec = Float32Array.from(list as number[]);
  let norm = 0;
  for (let i = 0; i < vec.length; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] /= norm;
  return vec;
}
export function vectorToBlob(vec: Float32Array): Buffer { return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength); }
export function blobToVector(blob: Buffer): Float32Array {
  // SQLite buffers are not guaranteed to be 4-byte aligned: copy.
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}
function dot(a: Float32Array, aOff: number, b: Float32Array, bOff: number, dim: number): number {
  let s = 0;
  for (let i = 0; i < dim; i++) s += a[aOff + i] * b[bOff + i];
  return s;
}

// ---- indexer ---------------------------------------------------------------------

interface WorkerState { running: boolean; pausedUntil: number; lastError: string | null; stopping: boolean }
const worker: WorkerState = { running: false, pausedUntil: 0, lastError: null, stopping: false };
let kickTimer: NodeJS.Timeout | null = null;

/** Starts the background indexer (debounced); no-op when ML is not configured. */
export function kick(delayMs = 2_000) {
  if (!configured() || worker.stopping || kickTimer) return;
  kickTimer = setTimeout(() => {
    kickTimer = null;
    if (!worker.running) void runLoop();
  }, delayMs);
  kickTimer.unref?.();
}

/** Re-checks a paused/idle indexer (called by the scheduler). */
export function tick() {
  if (worker.pausedUntil && Date.now() < worker.pausedUntil) return;
  kick(0);
}

export function stop() {
  worker.stopping = true;
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
}

photolib.onLibraryChanged(() => kick(5_000));

function activeUsers(): User[] {
  const rows = db.prepare(`SELECT u.* FROM users u LEFT JOIN photo_ai_users a ON a.user_id=u.id
    WHERE u.disabled_at IS NULL AND (a.user_id IS NULL OR a.search_enabled=1 OR a.faces_enabled=1)
      AND EXISTS (SELECT 1 FROM photo_index p WHERE p.user_id=u.id) ORDER BY u.id`).all() as any[];
  // Only id/username/features are needed here; importing lib/auth would pull the
  // whole auth stack into the scheduler's module graph.
  return rows.map(row => {
    let features: any = {};
    try { features = JSON.parse(row.features || '{}'); } catch { /* defaults */ }
    return { id: row.id, username: row.username, features } as unknown as User;
  }).filter(user => (user as any).features?.photos !== false);
}

interface Pending { rel_path: string; mtime: number; size: number; clip_model: string | null; faces_model: string | null; has_row: number; src_mtime: number | null; src_size: number | null }

function pendingFor(userId: number, limit: number): Pending[] {
  const p = prefs(userId);
  if (!p.search && !p.faces) return [];
  return db.prepare(`SELECT i.rel_path, i.mtime, i.size, a.clip_model, a.faces_model, a.src_mtime, a.src_size,
      (a.rel_path IS NOT NULL) has_row
    FROM photo_index i LEFT JOIN photo_ai a ON a.user_id=i.user_id AND a.rel_path=i.rel_path
    WHERE i.user_id=@user AND (
        a.rel_path IS NULL OR a.src_mtime != i.mtime OR a.src_size != i.size
        OR (@search AND (a.clip_model IS NULL OR a.clip_model != @clip))
        OR (@faces AND (a.faces_model IS NULL OR a.faces_model != @face)))
      AND (a.rel_path IS NULL OR a.src_mtime != i.mtime OR (a.attempts < @max AND a.next_try_at <= @now))
    ORDER BY i.taken_at DESC, i.rel_path ASC LIMIT @limit`).all({
    user: userId, search: p.search ? 1 : 0, faces: p.faces ? 1 : 0, clip: clipModel(), face: faceModel(),
    max: MAX_ATTEMPTS, now: Date.now(), limit,
  }) as Pending[];
}

async function runLoop() {
  if (worker.running || !configured()) return;
  worker.running = true;
  try {
    while (!worker.stopping && configured()) {
      const users = activeUsers();
      let didWork = false;
      for (const user of users) {
        if (worker.stopping) break;
        const batch = pendingFor(user.id, ROUND);
        if (!batch.length) continue;
        didWork = true;
        let next = 0;
        let unreachable: unknown = null;
        await Promise.all(Array.from({ length: IN_FLIGHT }, async () => {
          while (next < batch.length && !unreachable && !worker.stopping) {
            const item = batch[next++];
            try { await processPhoto(user, item); }
            catch (error) {
              if (isUnreachable(error)) { unreachable = error; break; }
              recordFailure(user.id, item, error);
            }
          }
        }));
        if (unreachable) {
          worker.pausedUntil = Date.now() + PAUSE_MS;
          worker.lastError = 'ml_unreachable';
          console.warn('[photo-ai] ML server unreachable — indexing paused', String((unreachable as any)?.code || unreachable));
          return;
        }
        if (prefs(user.id).faces) await clusterNewFaces(user.id);
      }
      worker.pausedUntil = 0;
      worker.lastError = null;
      if (!didWork) {
        // Queue drained: the deferred clustering pass for accounts with new faces.
        for (const user of users) {
          if (worker.stopping) break;
          const row = db.prepare('SELECT faces_dirty,faces_enabled FROM photo_ai_users WHERE user_id=?').get(user.id) as any;
          if (row?.faces_enabled && row.faces_dirty) await reclusterUser(user.id);
        }
        writeStatusFile(users);
        break;
      }
      // Low priority: let request handling breathe between rounds.
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } catch (error) {
    worker.lastError = String((error as any)?.message || error).slice(0, 200);
    console.warn('[photo-ai]', worker.lastError);
  } finally {
    worker.running = false;
  }
}

// The host-side deploy/aerie-ml.sh `watch` mode reads this to move the ML
// server from the GPU (first full index) back to the CPU. Sticky once true.
const STATUS_FILE = () => path.join(config.dataDir, 'photo-ai-status.json');
function writeStatusFile(users: User[]) {
  try {
    let initialComplete = false;
    try { initialComplete = JSON.parse(fs.readFileSync(STATUS_FILE(), 'utf8')).initialComplete === true; } catch { /* first write */ }
    const accounts = users.map(user => { const p = progress(user.id); return { id: user.id, total: p.total, indexed: p.indexed, failed: p.failed }; });
    if (!initialComplete && accounts.length) {
      initialComplete = true;
      console.log(`[photo-ai] initial index complete (${accounts.reduce((n, a) => n + a.indexed, 0)} photos, ${accounts.length} accounts)`);
    }
    const body = JSON.stringify({ initialComplete, updatedAt: new Date().toISOString(), model: clipModel(), accounts }, null, 1);
    const tmp = `${STATUS_FILE()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, STATUS_FILE());
  } catch (error) { console.warn('[photo-ai] status file', String((error as any)?.message || error)); }
}

export function initialIndexComplete(): boolean {
  try { return JSON.parse(fs.readFileSync(STATUS_FILE(), 'utf8')).initialComplete === true; } catch { return false; }
}

function recordFailure(userId: number, item: Pending, error: unknown) {
  const message = String((error as any)?.code || (error as any)?.message || error).slice(0, 200);
  const changed = !item.has_row || item.src_mtime !== item.mtime || item.src_size !== item.size;
  db.prepare(`INSERT INTO photo_ai (user_id,rel_path,src_mtime,src_size,attempts,error,next_try_at)
    VALUES (?,?,?,?,1,?,?)
    ON CONFLICT(user_id,rel_path) DO UPDATE SET
      attempts=CASE WHEN ? THEN 1 ELSE photo_ai.attempts+1 END, error=excluded.error,
      next_try_at=excluded.next_try_at, src_mtime=excluded.src_mtime, src_size=excluded.src_size,
      clip=CASE WHEN ? THEN NULL ELSE photo_ai.clip END, clip_model=CASE WHEN ? THEN NULL ELSE photo_ai.clip_model END`)
    .run(userId, item.rel_path, item.mtime, item.size, message, Date.now() + 15 * 60_000, changed ? 1 : 0, changed ? 1 : 0, changed ? 1 : 0);
}

async function processPhoto(user: User, item: Pending) {
  const p = prefs(user.id);
  const changed = !item.has_row || item.src_mtime !== item.mtime || item.src_size !== item.size;
  const needClip = p.search && (changed || item.clip_model !== clipModel());
  const needFaces = p.faces && (changed || item.faces_model !== faceModel());
  const entries: Entries = {};
  if (needClip) entries.clip = { visual: { modelName: clipModel() } };
  if (needFaces) entries['facial-recognition'] = {
    detection: { modelName: faceModel(), options: { minScore: 0.7 } },
    recognition: { modelName: faceModel() },
  };
  let image: Buffer;
  if (needFaces) image = await photolib.renderJpeg(user, item.rel_path, FACE_EDGE);
  else if (needClip) image = await fsp.readFile(await photolib.thumb(user, item.rel_path));
  else {
    // Only a stale model of a disabled feature: just record the file identity.
    markCurrent(user.id, item);
    return;
  }
  const result = await predict(entries, { image });
  const clip = needClip ? parseVector(result.clip) : null;
  const width = Number(result.imageWidth) || 1, height = Number(result.imageHeight) || 1;
  const faces = needFaces && Array.isArray(result['facial-recognition']) ? result['facial-recognition'] : [];
  db.transaction(() => {
    // The photo may have been deleted while the ML server was busy.
    if (!db.prepare('SELECT 1 FROM photo_index WHERE user_id=? AND rel_path=?').get(user.id, item.rel_path)) return;
    db.prepare(`INSERT INTO photo_ai (user_id,rel_path,src_mtime,src_size,attempts,error,next_try_at,indexed_at)
      VALUES (?,?,?,?,0,NULL,0,datetime('now'))
      ON CONFLICT(user_id,rel_path) DO UPDATE SET src_mtime=excluded.src_mtime,src_size=excluded.src_size,
        attempts=0,error=NULL,next_try_at=0,indexed_at=excluded.indexed_at`).run(user.id, item.rel_path, item.mtime, item.size);
    if (changed && !needClip) db.prepare('UPDATE photo_ai SET clip=NULL,clip_model=NULL WHERE user_id=? AND rel_path=?').run(user.id, item.rel_path);
    if (changed && !needFaces) {
      db.prepare('DELETE FROM photo_faces WHERE user_id=? AND rel_path=?').run(user.id, item.rel_path);
      db.prepare('UPDATE photo_ai SET faces_model=NULL,face_count=0 WHERE user_id=? AND rel_path=?').run(user.id, item.rel_path);
    }
    if (clip) {
      db.prepare('UPDATE photo_ai SET clip=?,clip_model=? WHERE user_id=? AND rel_path=?')
        .run(vectorToBlob(clip), clipModel(), user.id, item.rel_path);
    }
    if (needFaces) {
      db.prepare('DELETE FROM photo_faces WHERE user_id=? AND rel_path=?').run(user.id, item.rel_path);
      const insert = db.prepare(`INSERT INTO photo_faces (user_id,rel_path,x1,y1,x2,y2,score,quality,model,embedding)
        VALUES (?,?,?,?,?,?,?,?,?,?)`);
      let count = 0;
      for (const face of faces) {
        const box = face?.boundingBox || {};
        const x1 = clamp01(Number(box.x1) / width), y1 = clamp01(Number(box.y1) / height);
        const x2 = clamp01(Number(box.x2) / width), y2 = clamp01(Number(box.y2) / height);
        if (!(x2 > x1 && y2 > y1)) continue;
        const minSide = Math.min((x2 - x1) * width, (y2 - y1) * height);
        const score = Number(face.score) || 0;
        const quality = score * Math.min(1, minSide / 96);
        insert.run(user.id, item.rel_path, x1, y1, x2, y2, score, minSide < MIN_FACE_PX ? -quality : quality,
          faceModel(), vectorToBlob(parseVector(face.embedding)));
        count++;
      }
      db.prepare('UPDATE photo_ai SET faces_model=?,face_count=? WHERE user_id=? AND rel_path=?')
        .run(faceModel(), count, user.id, item.rel_path);
      if (count) db.prepare('UPDATE photo_ai_users SET faces_dirty=1 WHERE user_id=?').run(user.id);
    }
  })();
  if (clip) matrices.get(user.id)?.stale.add(item.rel_path);
}

function markCurrent(userId: number, item: Pending) {
  db.prepare(`INSERT INTO photo_ai (user_id,rel_path,src_mtime,src_size) VALUES (?,?,?,?)
    ON CONFLICT(user_id,rel_path) DO UPDATE SET src_mtime=excluded.src_mtime,src_size=excluded.src_size`)
    .run(userId, item.rel_path, item.mtime, item.size);
}

function clamp01(v: number) { return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0; }

// ---- progress --------------------------------------------------------------------

export function progress(userId: number) {
  const p = prefs(userId);
  const total = photolib.countPhotos(userId);
  const row = db.prepare(`SELECT
      SUM(CASE WHEN clip_model=@clip THEN 1 ELSE 0 END) searchable,
      SUM(CASE WHEN faces_model=@face THEN 1 ELSE 0 END) facesDone,
      SUM(CASE WHEN attempts>=@max THEN 1 ELSE 0 END) failed
    FROM photo_ai WHERE user_id=@user`).get({ user: userId, clip: clipModel(), face: faceModel(), max: MAX_ATTEMPTS }) as any;
  const searchable = Number(row?.searchable || 0), facesDone = Number(row?.facesDone || 0), failed = Number(row?.failed || 0);
  const people = p.faces ? (db.prepare(`SELECT COUNT(*) c FROM photo_people WHERE user_id=? AND hidden=0
      AND EXISTS (SELECT 1 FROM photo_faces f WHERE f.person_id=photo_people.id)`).get(userId) as any).c : 0;
  const needed = (p.search ? total : 0) + (p.faces ? total : 0);
  const done = (p.search ? Math.min(searchable, total) : 0) + (p.faces ? Math.min(facesDone, total) : 0);
  return {
    configured: configured(),
    search: p.search, faces: p.faces, facesPromptDismissed: p.facesPromptDismissed,
    total, searchable, facesDone, failed, people,
    // "Indexing photos 1234/9393": the slower of the enabled passes.
    indexed: needed ? Math.min(p.search ? searchable : total, p.faces ? facesDone : total) : total,
    indexing: configured() && done + failed * ((p.search ? 1 : 0) + (p.faces ? 1 : 0)) < needed,
    paused: !!worker.pausedUntil && Date.now() < worker.pausedUntil,
    model: clipModel(),
  };
}

// ---- search ----------------------------------------------------------------------

interface Matrix { model: string; dim: number; paths: string[]; vectors: Float32Array; stale: Set<string>; usedAt: number }
const matrices = new Map<number, Matrix>();
const MATRIX_IDLE_MS = 20 * 60_000;

function loadMatrix(userId: number): Matrix {
  const cached = matrices.get(userId);
  if (cached && cached.model === clipModel() && cached.stale.size === 0) { cached.usedAt = Date.now(); return cached; }
  const rows = db.prepare('SELECT rel_path, clip FROM photo_ai WHERE user_id=? AND clip_model=? AND clip IS NOT NULL')
    .all(userId, clipModel()) as any[];
  const dim = rows.length ? (rows[0].clip as Buffer).byteLength / 4 : 0;
  const vectors = new Float32Array(rows.length * dim);
  const paths: string[] = [];
  let n = 0;
  for (const row of rows) {
    const vec = blobToVector(row.clip);
    if (vec.length !== dim) continue;
    vectors.set(vec, n * dim);
    paths.push(row.rel_path);
    n++;
  }
  const matrix: Matrix = { model: clipModel(), dim, paths, vectors: vectors.subarray(0, n * dim), stale: new Set(), usedAt: Date.now() };
  matrices.set(userId, matrix);
  return matrix;
}

/** Drops idle per-account matrices (called by the scheduler). */
export function sweepCaches() {
  const now = Date.now();
  for (const [userId, matrix] of matrices) if (now - matrix.usedAt > MATRIX_IDLE_MS) matrices.delete(userId);
  for (const [key, entry] of textCache) if (now - entry.at > 6 * 60 * 60_000) textCache.delete(key);
}

/** A deleted photo must disappear from results right away (its row is gone by cascade). */
export function forget(userId: number, relPath: string) {
  const matrix = matrices.get(userId);
  if (matrix && matrix.paths.includes(relPath)) matrix.stale.add(relPath);
}

const textCache = new Map<string, { vec: Float32Array; at: number }>();
async function embedText(text: string, language: string): Promise<Float32Array> {
  const key = `${clipModel()}\n${language}\n${text}`;
  const hit = textCache.get(key);
  if (hit) return hit.vec;
  const result = await predict({ clip: { textual: { modelName: clipModel(), options: { language } } } }, { text }, 30_000);
  const vec = parseVector(result.clip);
  if (textCache.size > 500) textCache.delete(textCache.keys().next().value!);
  textCache.set(key, { vec, at: Date.now() });
  return vec;
}

/** Score floor and "close to the best" margin per model family (sigmoid vs softmax CLIP). */
export function searchThresholds(model: string): { floor: number; margin: number } {
  // SigLIP(2): calibrated on a small photo set with Dutch and English queries.
  if (/siglip/i.test(model)) return { floor: 0.065, margin: 0.045 };
  return { floor: 0.18, margin: 0.08 };
}

export interface ParsedQuery { text: string; years: number[]; personIds: string[]; personNames: string[] }

/** "Zoë," and "zoe's" both compare as "zoe". */
const foldWord = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').replace(/['’]s$/, '');
const foldName = (name: string) => name.split(/\s+/).map(foldWord).filter(Boolean).join(' ');
// Says nothing about the picture once a name or year is taken out ("photos of Emma in 2023").
const FILLER = new Set(['', 'en', 'and', 'met', 'with', 'in', 'uit', 'from', 'van', 'of', 'foto', 'fotos', 'photo', 'photos', 'pictures'].concat(foldWord("foto's")));

/** Splits "Emma strand 2023" into person names, years and the free text for CLIP. */
export function parseQuery(raw: string, people: { id: string; name: string }[]): ParsedQuery {
  let words = String(raw || '').split(/\s+/).filter(Boolean);
  const years: number[] = [];
  words = words.filter(word => {
    const year = foldWord(word);
    if (!/^(?:19|20)\d{2}$/.test(year)) return true;
    years.push(Number(year));
    return false;
  });
  // People with the same name are one person to whoever searches: all their groups count.
  const byName = new Map<string, { ids: string[]; name: string }>();
  for (const person of people) {
    const key = foldName(person.name);
    if (!key) continue;
    const entry = byName.get(key) || { ids: [], name: person.name.trim() };
    entry.ids.push(person.id);
    byName.set(key, entry);
  }
  const personIds: string[] = [], personNames: string[] = [];
  // Longest names first so "Anna Maria" wins over "Anna".
  for (const [key, entry] of [...byName].sort((a, b) => b[0].length - a[0].length)) {
    const name = key.split(' ');
    const folded = words.map(foldWord);
    const at = folded.findIndex((_w, i) => name.every((part, k) => folded[i + k] === part));
    if (at < 0) continue;
    personIds.push(...entry.ids);
    personNames.push(entry.name);
    words.splice(at, name.length);
  }
  if ((years.length || personIds.length) && words.every(word => FILLER.has(foldWord(word)))) words = [];
  return { text: words.join(' '), years, personIds, personNames };
}

export async function search(user: User, rawQuery: string, opts: { offset?: number; limit?: number; language?: string } = {}) {
  const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
  const limit = Math.max(1, Math.min(Number(opts.limit) || 60, SEARCH_LIMIT_MAX));
  const query = String(rawQuery || '').slice(0, 200);
  const p = prefs(user.id);
  const people = p.faces ? db.prepare("SELECT id,name FROM photo_people WHERE user_id=? AND name!='' AND hidden=0").all(user.id) as any[] : [];
  const parsed = parseQuery(query, people);
  if (!parsed.text && !parsed.years.length && !parsed.personIds.length) return { items: [], total: 0, nextOffset: null, parsed };

  // Metadata filters first (cheap, exact).
  let allowed: Set<string> | null = null;
  const intersect = (paths: string[]) => {
    const next = new Set(paths);
    allowed = allowed ? new Set([...allowed].filter(x => next.has(x))) : next;
  };
  const facesOf = db.prepare('SELECT DISTINCT rel_path FROM photo_faces WHERE user_id=? AND person_id=?');
  for (const name of parsed.personNames.map(foldName)) {
    const ids = people.filter(person => parsed.personIds.includes(person.id) && foldName(person.name) === name).map(person => person.id);
    intersect(ids.flatMap(id => (facesOf.all(user.id, id) as any[]).map(r => r.rel_path)));
  }
  if (parsed.years.length) {
    const marks = parsed.years.map(() => '?').join(',');
    intersect((db.prepare(`SELECT rel_path FROM photo_index WHERE user_id=? AND substr(taken_at,1,4) IN (${marks})`)
      .all(user.id, ...parsed.years.map(String)) as any[]).map(r => r.rel_path));
  }

  let ranked: { path: string; score: number | null }[];
  if (parsed.text) {
    if (!configured()) throw Object.assign(new Error('ml_not_configured'), { status: 503 });
    if (!p.search) throw Object.assign(new Error('photo_search_disabled'), { status: 409 });
    const vec = await embedText(parsed.text, opts.language === 'nl' ? 'nl' : 'en');
    const matrix = loadMatrix(user.id);
    if (matrix.dim && matrix.dim !== vec.length) throw Object.assign(new Error('ml_model_mismatch'), { status: 409 });
    const scores: { path: string; score: number }[] = [];
    for (let i = 0; i < matrix.paths.length; i++) {
      const rel = matrix.paths[i];
      if (allowed && !(allowed as Set<string>).has(rel)) continue;
      if (matrix.stale.has(rel)) continue;
      scores.push({ path: rel, score: dot(matrix.vectors, i * matrix.dim, vec, 0, matrix.dim) });
    }
    scores.sort((a, b) => b.score - a.score);
    const { floor, margin } = searchThresholds(matrix.model);
    const best = scores[0]?.score ?? 0;
    // With a person/year filter the candidate set is already narrow: rank, don't cut.
    const cut = allowed ? -Infinity : Math.max(floor, best - margin);
    ranked = scores.filter(s => s.score >= cut);
  } else {
    // Newest first across all pages, so sort before the page is cut out.
    ranked = (db.prepare('SELECT rel_path FROM photo_index WHERE user_id=? ORDER BY taken_at DESC, rel_path ASC').all(user.id) as any[])
      .filter(r => allowed?.has(r.rel_path)).map(r => ({ path: r.rel_path, score: null }));
  }
  const total = ranked.length;
  const pagePaths = ranked.slice(offset, offset + limit);
  const rows = new Map<string, any>();
  if (pagePaths.length) {
    const marks = pagePaths.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT rel_path path,taken_at takenAt,width,height,size,camera,lat,lon,favorite,mtime
        FROM photo_index WHERE user_id=? AND rel_path IN (${marks})`).all(user.id, ...pagePaths.map(x => x.path)) as any[]) {
      rows.set(row.path, { ...row, favorite: !!row.favorite });
    }
  }
  const items = pagePaths.filter(x => rows.has(x.path)).map(x => ({ ...rows.get(x.path), score: x.score }));
  return { items, total, nextOffset: offset + limit < total ? offset + limit : null, parsed: { ...parsed, personIds: undefined } };
}

// ---- faces: clustering --------------------------------------------------------------

interface FaceSet { ids: number[]; persons: (string | null)[]; rejected: (string | null)[]; manual: boolean[]; clusterable: boolean[]; vectors: Float32Array; dim: number }

function loadFaces(userId: number): FaceSet {
  const rows = db.prepare(`SELECT id, person_id, rejected_person_id, assigned_by, quality, embedding FROM photo_faces
    WHERE user_id=? AND model=? ORDER BY id`).all(userId, faceModel()) as any[];
  const dim = rows.length ? (rows[0].embedding as Buffer).byteLength / 4 : 0;
  const set: FaceSet = { ids: [], persons: [], rejected: [], manual: [], clusterable: [], vectors: new Float32Array(rows.length * dim), dim };
  let n = 0;
  for (const row of rows) {
    const vec = blobToVector(row.embedding);
    if (vec.length !== dim) continue;
    set.vectors.set(vec, n * dim);
    set.ids.push(row.id); set.persons.push(row.person_id); set.rejected.push(row.rejected_person_id);
    set.manual.push(row.assigned_by === 'user'); set.clusterable.push(Number(row.quality) > 0);
    n++;
  }
  return set;
}

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * One Immich-style pass over `candidates` (indexes into the face set):
 * a face with ≥ MIN_FACES neighbours within MAX_DISTANCE joins the nearest
 * neighbour's person or founds a new one; the rest are deferred. With
 * `assignDeferred`, deferred faces join the nearest person among their
 * neighbours (no new people).
 */
async function clusterPass(userId: number, set: FaceSet, candidates: number[], assignDeferred: boolean): Promise<number> {
  const { dim, vectors } = set;
  const minDot = 1 - MAX_DISTANCE;
  const update = db.prepare("UPDATE photo_faces SET person_id=? WHERE id=? AND user_id=? AND person_id IS NULL AND assigned_by='auto'");
  const createPerson = db.prepare('INSERT INTO photo_people (id,user_id) VALUES (?,?)');
  const deferred: number[] = [];
  let assigned = 0;
  let sinceYield = 0;
  const visit = (i: number, allowCreate: boolean) => {
    let count = 1;
    let bestPerson: string | null = null, bestDot = -1;
    const off = i * dim;
    for (let j = 0; j < set.ids.length; j++) {
      if (j === i || !set.clusterable[j]) continue;
      const d = dot(vectors, off, vectors, j * dim, dim);
      if (d < minDot) continue;
      count++;
      const person = set.persons[j];
      if (person && person !== set.rejected[i] && d > bestDot) { bestDot = d; bestPerson = person; }
    }
    sinceYield += set.ids.length;
    if (count < MIN_FACES && allowCreate) return false;
    let person = bestPerson;
    if (!person) {
      if (!allowCreate) return true;
      person = crypto.randomUUID();
      createPerson.run(person, userId);
    }
    if (update.run(person, set.ids[i], userId).changes) { set.persons[i] = person; assigned++; }
    return true;
  };
  for (const i of candidates) {
    if (worker.stopping) break;
    if (set.persons[i] || set.manual[i] || !set.clusterable[i]) continue;
    if (!visit(i, true)) deferred.push(i);
    if (sinceYield > 4_000_000) { sinceYield = 0; await yieldLoop(); }
  }
  if (assignDeferred) {
    for (const i of deferred) {
      if (worker.stopping) break;
      if (!set.persons[i]) visit(i, false);
      if (sinceYield > 4_000_000) { sinceYield = 0; await yieldLoop(); }
    }
  }
  return assigned;
}

/** Clusters faces added since the last pass (cheap: new faces × all faces). */
async function clusterNewFaces(userId: number) {
  const row = db.prepare('SELECT cluster_cursor FROM photo_ai_users WHERE user_id=?').get(userId) as any;
  const cursor = Number(row?.cluster_cursor || 0);
  const set = loadFaces(userId);
  const candidates: number[] = [];
  for (let i = 0; i < set.ids.length; i++) if (set.ids[i] > cursor) candidates.push(i);
  if (!candidates.length) return;
  await clusterPass(userId, set, candidates, false);
  db.prepare('UPDATE photo_ai_users SET cluster_cursor=? WHERE user_id=?').run(set.ids[set.ids.length - 1], userId);
}

/** Full pass over every unassigned face, then deferred faces join their nearest person. */
export async function reclusterUser(userId: number) {
  const set = loadFaces(userId);
  const candidates: number[] = [];
  for (let i = 0; i < set.ids.length; i++) if (!set.persons[i]) candidates.push(i);
  await clusterPass(userId, set, candidates, true);
  cleanupPeople(userId);
  db.prepare('UPDATE photo_ai_users SET faces_dirty=0,cluster_cursor=? WHERE user_id=?').run(set.ids[set.ids.length - 1] || 0, userId);
}

/** People left without faces (photos deleted, faces moved) disappear. */
function cleanupPeople(userId: number) {
  db.prepare('DELETE FROM photo_people WHERE user_id=? AND NOT EXISTS (SELECT 1 FROM photo_faces f WHERE f.person_id=photo_people.id)').run(userId);
  db.prepare(`UPDATE photo_people SET cover_face_id=NULL WHERE user_id=? AND cover_face_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM photo_faces f WHERE f.id=photo_people.cover_face_id AND f.person_id=photo_people.id)`).run(userId);
}

// ---- faces: people API ----------------------------------------------------------------

function notFound(): never { throw Object.assign(new Error('person_not_found'), { status: 404 }); }

function personRow(userId: number, personId: string) {
  const row = db.prepare('SELECT * FROM photo_people WHERE id=? AND user_id=?').get(String(personId), userId) as any;
  if (!row) notFound();
  return row;
}

export function listPeople(userId: number, opts: { hidden?: boolean } = {}) {
  const rows = db.prepare(`SELECT p.id, p.name, p.hidden, p.cover_face_id,
      COUNT(f.id) faces, COUNT(DISTINCT f.rel_path) photos,
      (SELECT id FROM photo_faces b WHERE b.person_id=p.id ORDER BY b.quality DESC, b.id LIMIT 1) best_face
    FROM photo_people p JOIN photo_faces f ON f.person_id=p.id AND f.user_id=p.user_id
    WHERE p.user_id=? ${opts.hidden ? '' : 'AND p.hidden=0'}
    GROUP BY p.id
    ORDER BY (p.name='') ASC, photos DESC, p.name COLLATE NOCASE`).all(userId) as any[];
  return rows.map(row => ({
    id: row.id, name: row.name, hidden: !!row.hidden,
    faceId: row.cover_face_id || row.best_face, faces: row.faces, photos: row.photos,
  }));
}

export function personPhotos(userId: number, personId: string) {
  personRow(userId, personId);
  return (db.prepare(`SELECT DISTINCT p.rel_path path,p.taken_at takenAt,p.width,p.height,p.size,p.camera,p.lat,p.lon,p.favorite,p.mtime
    FROM photo_index p JOIN photo_faces f ON f.user_id=p.user_id AND f.rel_path=p.rel_path
    WHERE f.user_id=? AND f.person_id=? ORDER BY p.taken_at DESC, p.rel_path ASC LIMIT 5000`).all(userId, personId) as any[])
    .map(row => ({ ...row, favorite: !!row.favorite }));
}

export function updatePerson(userId: number, personId: string, patch: { name?: unknown; hidden?: unknown; coverFaceId?: unknown }) {
  const row = personRow(userId, personId);
  const name = patch.name === undefined ? row.name : String(patch.name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  const hidden = patch.hidden === undefined ? row.hidden : (patch.hidden === true ? 1 : 0);
  let cover = row.cover_face_id;
  if (patch.coverFaceId !== undefined) {
    const face = db.prepare('SELECT id FROM photo_faces WHERE id=? AND user_id=? AND person_id=?').get(Number(patch.coverFaceId), userId, personId) as any;
    if (!face) throw Object.assign(new Error('face_not_found'), { status: 404 });
    cover = face.id;
  }
  db.prepare("UPDATE photo_people SET name=?,hidden=?,cover_face_id=?,updated_at=datetime('now') WHERE id=? AND user_id=?")
    .run(name, hidden, cover, personId, userId);
  return listPeople(userId, { hidden: true }).find(p => p.id === personId) || { id: personId, name, hidden: !!hidden, faceId: cover, faces: 0, photos: 0 };
}

/** Moves every face of `fromIds` into `intoId`, then deletes the emptied people. */
export function mergePeople(userId: number, intoId: string, fromIds: unknown) {
  const into = personRow(userId, intoId);
  const sources = (Array.isArray(fromIds) ? fromIds : []).map(String).filter(id => id !== into.id).slice(0, 50);
  if (!sources.length) throw Object.assign(new Error('nothing_to_merge'), { status: 400 });
  let moved = 0;
  db.transaction(() => {
    for (const id of sources) {
      const from = personRow(userId, id);
      moved += db.prepare("UPDATE photo_faces SET person_id=?,assigned_by='user' WHERE user_id=? AND person_id=?").run(into.id, userId, from.id).changes;
      if (!into.name && from.name) db.prepare('UPDATE photo_people SET name=? WHERE id=? AND user_id=?').run(from.name, into.id, userId);
      db.prepare('DELETE FROM photo_people WHERE id=? AND user_id=?').run(from.id, userId);
    }
  })();
  return { moved };
}

/** "Not this person": the faces of this person in these photos are detached and never re-attached to them. */
export function removeFromPerson(userId: number, personId: string, paths: unknown, faceIds?: unknown) {
  personRow(userId, personId);
  let removed = 0;
  const detach = db.prepare(`UPDATE photo_faces SET person_id=NULL,rejected_person_id=?,assigned_by='user'
    WHERE user_id=? AND person_id=? AND rel_path=?`);
  const detachFace = db.prepare(`UPDATE photo_faces SET person_id=NULL,rejected_person_id=?,assigned_by='user'
    WHERE user_id=? AND person_id=? AND id=?`);
  db.transaction(() => {
    for (const rel of (Array.isArray(paths) ? paths : []).slice(0, 1000)) removed += detach.run(personId, userId, personId, String(rel)).changes;
    for (const id of (Array.isArray(faceIds) ? faceIds : []).slice(0, 1000)) removed += detachFace.run(personId, userId, personId, Number(id)).changes;
  })();
  cleanupPeople(userId);
  return { removed };
}

/** Faces found in one photo (for the lightbox "people in this photo" row). */
export function photoFaces(userId: number, relPath: string) {
  return (db.prepare(`SELECT f.id, f.x1, f.y1, f.x2, f.y2, f.person_id personId, p.name, p.hidden
    FROM photo_faces f LEFT JOIN photo_people p ON p.id=f.person_id AND p.user_id=f.user_id
    WHERE f.user_id=? AND f.rel_path=? ORDER BY f.x1`).all(userId, relPath) as any[])
    .map(row => ({ ...row, hidden: !!row.hidden, name: row.name || '' }));
}

// ---- faces: crops ---------------------------------------------------------------------

function faceCropDir(userId: number) { return path.join(config.thumbsDir, 'faces', String(userId)); }

/** Square crop around one face, served only to the account that owns it. */
export async function faceCrop(user: User, faceId: number): Promise<string> {
  const face = db.prepare('SELECT * FROM photo_faces WHERE id=? AND user_id=?').get(Math.floor(faceId), user.id) as any;
  if (!face) throw Object.assign(new Error('face_not_found'), { status: 404 });
  // Face ids are never reused (AUTOINCREMENT), so the id is a safe cache key.
  const dest = path.join(faceCropDir(user.id), `${face.id}.webp`);
  try { if ((await fsp.stat(dest)).size > 0) return dest; } catch { /* miss */ }
  const jpeg = await photolib.renderJpeg(user, face.rel_path, FACE_EDGE);
  const meta = await sharp(jpeg).metadata();
  const W = meta.width || 1, H = meta.height || 1;
  const cx = (face.x1 + face.x2) / 2 * W, cy = (face.y1 + face.y2) / 2 * H;
  const side = Math.max((face.x2 - face.x1) * W, (face.y2 - face.y1) * H) * 1.6;
  const size = Math.max(8, Math.min(Math.round(side), W, H));
  const left = Math.round(Math.min(Math.max(0, cx - size / 2), W - size));
  const top = Math.round(Math.min(Math.max(0, cy - size / 2), H - size));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await sharp(jpeg).extract({ left, top, width: size, height: size }).resize(192, 192).webp({ quality: 80 }).toFile(tmp);
    await fsp.rename(tmp, dest);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
  return dest;
}

export function faceCropExists(file: string) { return fs.existsSync(file); }

/** Tests: cancel pending kicks, wait for a running pass, then run one full pass. */
async function drain() {
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
  while (worker.running) await new Promise(resolve => setTimeout(resolve, 20));
  await runLoop();
  if (kickTimer) { clearTimeout(kickTimer); kickTimer = null; }
}

export const photoAiTestApi = { worker, matrices, clusterPass, loadFaces, processPhoto, pendingFor, runLoop: drain, textCache };
