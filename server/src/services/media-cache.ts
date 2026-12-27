// Aerie's own copy of slow upstream answers (Jellyfin library pages, recently
// added, item details for Continue watching). A page reads the copy at once;
// when the copy is older than its freshness window it is still served, and the
// upstream is asked again in the background. Kept in SQLite, so it survives
// restarts and deploys (the first visit after one is instant too).
// The database is loaded on first use: modules that read through this cache
// (jellyfin.ts) must still load where no database is configured (unit tests),
// and then the cache simply lives in memory.
type Db = { prepare: (q: string) => any };
let dbPromise: Promise<Db | null> | null = null;
const database = () => (dbPromise ??= import('../lib/db.js').then(m => (m as any).db ?? null, () => null));

const KEEP_MS = 30 * 24 * 3600_000;     // a copy this old is never served
const MAX_BYTES = 4 * 1024 * 1024;      // bigger answers are only kept in memory
const memory = new Map<string, { at: number; value: unknown }>();
const pending = new Map<string, Promise<unknown>>();

async function read(key: string): Promise<{ at: number; value: unknown } | null> {
  const hit = memory.get(key);
  if (hit) return hit;
  try {
    const db = await database();
    const row = db?.prepare('SELECT value, updated_at FROM media_cache WHERE key=?').get(key) as { value: string; updated_at: number } | undefined;
    if (!row) return null;
    const entry = { at: row.updated_at, value: JSON.parse(row.value) };
    memory.set(key, entry);
    return entry;
  } catch { return null; }
}

async function write(key: string, value: unknown) {
  const at = Date.now();
  memory.set(key, { at, value });
  if (memory.size > 2000) for (const k of [...memory.keys()].slice(0, 500)) memory.delete(k);
  try {
    const json = JSON.stringify(value);
    if (json.length > MAX_BYTES) return;
    (await database())?.prepare('INSERT INTO media_cache (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(key, json, at);
  } catch { /* the copy is an optimisation only */ }
}

/** Forget a copy (the upstream said the thing is gone). */
export function forget(key: string) {
  memory.delete(key);
  void database().then(db => db?.prepare('DELETE FROM media_cache WHERE key=?').run(key)).catch(() => {});
}

/** Forget every copy whose key starts with `prefix` (after an edit in Aerie). */
export function forgetPrefix(prefix: string) {
  for (const k of [...memory.keys()]) if (k.startsWith(prefix)) memory.delete(k);
  void database().then(db => db?.prepare('DELETE FROM media_cache WHERE substr(key, 1, ?) = ?').run(prefix.length, prefix)).catch(() => {});
}

function refresh<T>(key: string, load: () => Promise<T>, onError?: (e: unknown) => void): Promise<T> {
  let job = pending.get(key) as Promise<T> | undefined;
  if (!job) {
    job = load().then(async value => { await write(key, value); return value; });
    job.catch(e => onError?.(e)).finally(() => pending.delete(key));
    pending.set(key, job);
  }
  return job;
}

// After an upstream was too slow or failed, nobody waits for it again for this long.
const WAIT_PAUSE_MS = 30_000;
let noWaitUntil = 0;

async function newerWithin<T>(job: Promise<T>, waitMs: number, copy: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const giveUp = () => { noWaitUntil = Date.now() + WAIT_PAUSE_MS; return copy; };
  try {
    return await Promise.race([job.catch(giveUp), new Promise<T>(resolve => { timer = setTimeout(() => resolve(giveUp()), waitMs); })]);
  } finally { clearTimeout(timer); }
}

/**
 * The cached answer for `key`: fresh → as is; older than `freshMs` → as is,
 * with a background refresh; missing → wait for the upstream once.
 * `onRefreshError` sees background failures (e.g. to forget a deleted item).
 * With `waitMs`, a much older copy (10 × `freshMs`) first gives the refresh that
 * long to arrive, so the first visit in days shows what was added since.
 */
export async function cached<T>(key: string, freshMs: number, load: () => Promise<T>, onRefreshError?: (e: unknown) => void, waitMs = 0): Promise<T> {
  const hit = await read(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < KEEP_MS) {
    if (age > freshMs) {
      const job = refresh(key, load, onRefreshError);
      if (waitMs && age > freshMs * 10 && Date.now() >= noWaitUntil) return newerWithin(job, waitMs, hit.value as T);
      void job.catch(() => {});
    }
    return hit.value as T;
  }
  return refresh(key, load);
}

/** Drop copies nobody asked for in a long time (scheduler housekeeping). */
export function prune() {
  void database().then(db => db?.prepare('DELETE FROM media_cache WHERE updated_at < ?').run(Date.now() - KEEP_MS)).catch(() => {});
}

export function _resetForTests() { memory.clear(); pending.clear(); noWaitUntil = 0; }
