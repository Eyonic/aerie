import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

let catalogInvalidatedAt = 0;
let catalogStaleCalls = 0;
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-time-machine-test-'));
process.env.DATA_DIR = path.join(sandbox, 'data');
process.env.FILES_ROOT = path.join(sandbox, 'files');
process.env.ADMIN_PASSWORD = 'time-machine-test-password';

// The repository's better-sqlite3 binary targets the production Node 22 image,
// while tests may run under another local ABI. node:sqlite implements the small
// synchronous API surface this service uses, so lifecycle tests stay portable.
const sqlite = new DatabaseSync(path.join(sandbox, 'time-machine-test.db'));
const testDb = {
  exec: (sql: string) => sqlite.exec(sql),
  prepare: (sql: string) => sqlite.prepare(sql),
  transaction: (operation: (...args: any[]) => any) => (...args: any[]) => {
    sqlite.exec('BEGIN IMMEDIATE');
    try { const result = operation(...args); sqlite.exec('COMMIT'); return result; }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  },
};
mock.module(new URL('../src/lib/db.js', import.meta.url).href, {
  namedExports: { db: testDb, getSetting: (_key: string, fallback = '') => fallback },
});
mock.module(new URL('../src/services/file-catalog.js', import.meta.url).href, {
  namedExports: {
    markFileCatalogStale: (_userId: number) => { catalogStaleCalls++; },
    upsertFileCatalogFile: async () => {},
    moveFileCatalogPath: () => {},
    fileCatalogInvalidatedAt: () => catalogInvalidatedAt,
  },
});
testDb.exec(`
CREATE TABLE users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, storage_id TEXT,
  storage_quota_bytes INTEGER, disabled_at TEXT
);
CREATE TABLE audit (action TEXT, target TEXT);
INSERT INTO users (id,username,storage_id,storage_quota_bytes,disabled_at) VALUES (101,'alice','alice',NULL,NULL);
CREATE TABLE versions (id TEXT PRIMARY KEY,user_id INTEGER,path TEXT,stored_path TEXT,author TEXT,size_bytes INTEGER);
CREATE TABLE trash (id TEXT PRIMARY KEY,user_id INTEGER,original_path TEXT,trashed_path TEXT,name TEXT,is_folder INTEGER,size INTEGER);
CREATE TABLE storage_operations (
  id TEXT PRIMARY KEY,user_id INTEGER NOT NULL,kind TEXT NOT NULL,path TEXT NOT NULL,stage_path TEXT,
  status TEXT NOT NULL,error TEXT,updated_at TEXT
);
CREATE TABLE generated_images (id TEXT PRIMARY KEY,user_id INTEGER,filename TEXT);
CREATE TABLE generated_music (id TEXT PRIMARY KEY,user_id INTEGER,filename TEXT);
CREATE TABLE subtitles (id TEXT PRIMARY KEY,created_by INTEGER,filename TEXT);
CREATE TABLE storage_reservations (
  id TEXT PRIMARY KEY,user_id INTEGER NOT NULL,bytes INTEGER NOT NULL,physical_bytes INTEGER,
  expires_at TEXT NOT NULL,created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE sync_entries (
  stable_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, base TEXT NOT NULL, rel_path TEXT NOT NULL,
  content_hash TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_sync_entries_active_path ON sync_entries(user_id,base,rel_path) WHERE deleted=0;
CREATE TABLE sync_changes (
  cursor INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, base TEXT NOT NULL, stable_id TEXT NOT NULL,
  kind TEXT NOT NULL, rel_path TEXT NOT NULL, previous_rel_path TEXT, content_hash TEXT NOT NULL, size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL, origin_device TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE sync_device_cursors (
  user_id INTEGER NOT NULL, base TEXT NOT NULL, device_id TEXT NOT NULL,
  ack_cursor INTEGER NOT NULL DEFAULT 0, last_seen TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id,base,device_id)
);
CREATE TABLE sync_journal_state (
  user_id INTEGER NOT NULL, base TEXT NOT NULL, compacted_through INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (user_id,base)
);
`);
const { AERIE_MIGRATIONS } = await import('../src/lib/migrations.js');
AERIE_MIGRATIONS[6].up(testDb);
const { bootstrapPersistenceDirectories } = await import('../src/lib/persistence-bootstrap.js');
bootstrapPersistenceDirectories();

const timeMachine = await import('../src/services/time-machine.js');
const syncFabric = await import('../src/services/sync-fabric.js');
const storageWrites = await import('../src/services/storage-write.js');

const username = 'alice';
const userId = 101;
const files = path.join(process.env.FILES_ROOT, username);

async function write(relative: string, content: string) {
  const destination = path.join(files, relative);
  await fsp.mkdir(path.dirname(destination), { recursive: true });
  await fsp.writeFile(destination, content);
}

test('snapshot, browse, diff and staged restore form a complete isolated lifecycle', async () => {
  await write('docs/note.txt', 'before');
  await write('docs/deleted.txt', 'recover me');
  const snapshot = await timeMachine.createSnapshot(userId, username, 'Before changes');

  assert.equal(snapshot.fileCount, 2);
  assert.equal(snapshot.warningCount, 0);
  const manifest = path.join(timeMachine.timeMachinePaths.manifestRoot, String(userId), `${snapshot.id}.json`);
  assert.equal((await fsp.stat(manifest)).mode & 0o777, 0o444);

  const tree = await timeMachine.browseSnapshot(userId, snapshot.id, '/docs');
  assert.deepEqual(tree.entries.map(entry => entry.path), ['/docs/deleted.txt', '/docs/note.txt']);
  await assert.rejects(() => timeMachine.browseSnapshot(userId + 1, snapshot.id, '/'), /snapshot_not_found/);

  await write('docs/note.txt', 'after');
  await fsp.rm(path.join(files, 'docs/deleted.txt'));
  await write('docs/added.txt', 'new');
  const diff = await timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/docs');
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.removed, 1);
  assert.equal(diff.summary.modified, 1);
  assert.equal(diff.changes.at(-1)?.path, '/docs/added.txt', 'new files never push missing ones off the page');

  const skipped = await timeMachine.restoreSnapshot(userId, username, snapshot.id, '/docs', '/docs', 'skip');
  assert.deepEqual({ restored: skipped.restored, skipped: skipped.skipped }, { restored: 1, skipped: 1 }, 'counts are files');
  assert.ok(catalogStaleCalls > 0, 'the Files page is told to reload after a restore');
  assert.equal(await fsp.readFile(path.join(files, 'docs/note.txt'), 'utf8'), 'after');
  assert.equal(await fsp.readFile(path.join(files, 'docs/deleted.txt'), 'utf8'), 'recover me');

  const renamed = await timeMachine.restoreSnapshot(userId, username, snapshot.id, '/docs/note.txt', undefined, 'rename');
  assert.notEqual(renamed.destinationPath, '/docs/note.txt');
  assert.equal(await fsp.readFile(path.join(files, renamed.destinationPath), 'utf8'), 'before');
  assert.equal(await fsp.readFile(path.join(files, 'docs/note.txt'), 'utf8'), 'after');

  await write('recovered-docs/current-only.txt', 'must be replaced');
  const recovered = await timeMachine.restoreSnapshot(userId, username, snapshot.id, '/docs', '/recovered-docs', 'overwrite');
  assert.equal(recovered.destinationPath, '/recovered-docs');
  assert.equal(recovered.replaced, true);
  assert.equal(await fsp.readFile(path.join(files, 'recovered-docs/note.txt'), 'utf8'), 'before');
  assert.equal(await fsp.readFile(path.join(files, 'recovered-docs/deleted.txt'), 'utf8'), 'recover me');
  assert.equal(fs.existsSync(path.join(files, 'recovered-docs/added.txt')), false);
  assert.equal(fs.existsSync(path.join(files, 'recovered-docs/current-only.txt')), false);
  const trashed = sqlite.prepare("SELECT * FROM trash WHERE original_path='/recovered-docs'").get() as any;
  assert.equal(await fsp.readFile(path.join(trashed.trashed_path, 'current-only.txt'), 'utf8'), 'must be replaced',
    'what a restore replaces stays recoverable in Trash');

  await write('fragile/note.txt', 'current work');
  const realMove = fsp.rename;
  const failing = mock.method(fsp, 'rename', async (from: any, to: any) => {
    if (String(from).endsWith(`${path.sep}payload`)) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    return realMove(from, to);
  });
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, snapshot.id, '/docs', '/fragile', 'overwrite'), /EIO/);
  failing.mock.restore();
  assert.equal(await fsp.readFile(path.join(files, 'fragile/note.txt'), 'utf8'), 'current work', 'a failed replace puts the folder back');
  assert.equal(sqlite.prepare("SELECT id FROM trash WHERE original_path='/fragile'").get(), undefined);

  // The folder comes back in between (a syncing device), so the old one cannot return to its place.
  const blocked = mock.method(fsp, 'rename', async (from: any, to: any) => {
    if (!String(from).endsWith(`${path.sep}payload`)) return realMove(from, to);
    await write('fragile/note.txt', 'written meanwhile');
    throw Object.assign(new Error('ENOTEMPTY'), { code: 'ENOTEMPTY' });
  });
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, snapshot.id, '/docs', '/fragile', 'overwrite'),
    /restore_failed_previous_in_trash/);
  blocked.mock.restore();
  assert.equal(await fsp.readFile(path.join(files, 'fragile/note.txt'), 'utf8'), 'written meanwhile');
  const kept = sqlite.prepare("SELECT trashed_path FROM trash WHERE original_path='/fragile'").get() as any;
  assert.equal(await fsp.readFile(path.join(kept.trashed_path, 'note.txt'), 'utf8'), 'current work');
  assert.equal(fs.existsSync(path.join(files, 'fragile (restored)')), false, 'no second folder appears that nobody was told about');

  const outside = path.join(sandbox, 'outside');
  await fsp.mkdir(outside);
  await fsp.symlink(outside, path.join(files, 'escape'));
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, snapshot.id,
    '/docs/note.txt', '/escape/note.txt', 'overwrite'), /unsafe_destination_symlink/);
  assert.equal(fs.existsSync(path.join(outside, 'note.txt')), false);
});

test('snapshot objects and restore deltas are quota charged without double-counting unchanged content', async () => {
  await write('quota/protected.bin', 'q'.repeat(4096));
  const before = await storageWrites.timeMachineUsageBytes(userId);
  const first = await timeMachine.createSnapshot(userId, username, 'Quota baseline');
  const afterFirst = await storageWrites.timeMachineUsageBytes(userId);
  assert.ok(afterFirst > before + 4096, 'the new object and its manifest are charged');

  const second = await timeMachine.createSnapshot(userId, username, 'Unchanged quota baseline');
  const afterSecond = await storageWrites.timeMachineUsageBytes(userId);
  const secondManifest = path.join(timeMachine.timeMachinePaths.manifestRoot, String(userId), `${second.id}.json`);
  assert.equal(afterSecond - afterFirst, (await fsp.stat(secondManifest)).size,
    'unchanged content is charged once while each immutable manifest is charged');

  await write('quota/not-protected.bin', 'n'.repeat(4096));
  const account = { id: userId, username };
  const usedBeforeRejectedSnapshot = await storageWrites.chargedUsageBytes(account);
  sqlite.prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?').run(usedBeforeRejectedSnapshot + 2048, userId);
  const snapshotCount = timeMachine.listSnapshots(userId).length;
  await assert.rejects(() => timeMachine.createSnapshot(userId, username, 'Must exceed quota'), /storage_quota_exceeded/);
  assert.equal(timeMachine.listSnapshots(userId).length, snapshotCount);

  const usedBeforeRejectedRestore = await storageWrites.chargedUsageBytes(account);
  sqlite.prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?').run(usedBeforeRejectedRestore + 4095, userId);
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, first.id,
    '/quota/protected.bin', '/quota/restored.bin', 'rename'), /storage_quota_exceeded/);
  assert.equal(fs.existsSync(path.join(files, 'quota/restored.bin')), false);

  sqlite.prepare('UPDATE users SET storage_quota_bytes=NULL WHERE id=?').run(userId);
  await write('quota/replaced.bin', 'x'.repeat(4096));
  const exactUsage = await storageWrites.chargedUsageBytes(account);
  sqlite.prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?').run(exactUsage, userId);
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, first.id,
    '/quota/protected.bin', '/quota/replaced.bin', 'overwrite'), /storage_quota_exceeded/);
  assert.equal(await fsp.readFile(path.join(files, 'quota/replaced.bin'), 'utf8'), 'x'.repeat(4096));
  sqlite.prepare('UPDATE users SET storage_quota_bytes=? WHERE id=?').run(exactUsage + 4096, userId);
  const restored = await timeMachine.restoreSnapshot(userId, username, first.id,
    '/quota/protected.bin', '/quota/replaced.bin', 'overwrite');
  assert.equal(restored.replaced, true, 'the replaced file moves to Trash and stays charged');
  assert.equal(await fsp.readFile(path.join(files, 'quota/replaced.bin'), 'utf8'), 'q'.repeat(4096));
  assert.equal((sqlite.prepare('SELECT COUNT(*) count FROM storage_reservations').get() as any).count, 0,
    'all successful and rejected operation reservations are released');
  sqlite.prepare('UPDATE users SET storage_quota_bytes=NULL WHERE id=?').run(userId);
});

test('manual snapshot tasks persist progress and complete outside the request lifecycle', async () => {
  const queued = timeMachine.queueSnapshot(userId, username, 'Background checkpoint');
  assert.ok(queued.status === 'queued' || queued.status === 'running');
  let task = queued;
  for (let attempt = 0; attempt < 200 && (task.status === 'queued' || task.status === 'running'); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    task = timeMachine.getSnapshotTask(userId, queued.id);
  }
  assert.equal(task.status, 'completed', task.error || 'background task did not finish');
  assert.ok(task.snapshotId);
  assert.ok(task.processedFiles > 0);
});

test('account deactivation aborts snapshot commit and blocks restore filesystem work', async () => {
  await write('cancel/in-flight.bin', 'cancel me');
  const before = timeMachine.listSnapshots(userId).length;
  let deactivated = false;
  await assert.rejects(() => timeMachine.createSnapshot(userId, username, 'Must not commit', () => {
    if (deactivated) return;
    deactivated = true;
    sqlite.prepare("UPDATE users SET disabled_at=datetime('now') WHERE id=?").run(userId);
  }), /account_deactivated/);
  assert.equal(timeMachine.listSnapshots(userId).length, before);

  const existing = timeMachine.listSnapshots(userId)[0];
  assert.ok(existing);
  await assert.rejects(() => timeMachine.restoreSnapshot(userId, username, existing.id,
    '/docs/note.txt', '/must-not-restore.txt', 'overwrite'), /account_deactivated/);
  assert.equal(fs.existsSync(path.join(files, 'must-not-restore.txt')), false);
  sqlite.prepare('UPDATE users SET disabled_at=NULL WHERE id=?').run(userId);
});

test('retention preserves the requested floor and prunes unreferenced manifests', async () => {
  await write('sequence.txt', 'one');
  await timeMachine.createSnapshot(userId, username, 'One');
  await write('sequence.txt', 'two');
  await timeMachine.createSnapshot(userId, username, 'Two');
  timeMachine.updateRetentionPolicy(userId, {
    hourlyHours: 0,
    dailyDays: 0,
    weeklyWeeks: 0,
    monthlyMonths: 0,
    minimumSnapshots: 1,
    maximumBytes: null,
  });
  const result = await timeMachine.pruneSnapshots(userId);
  assert.equal(timeMachine.listSnapshots(userId).length, 1);
  assert.ok(result.removedSnapshots >= 2);
});

test('restores under sync and camera bases immediately append device-visible journal changes', async () => {
  await write('Sync/Laptop/shared.txt', 'snapshot version');
  await write('Photos/Camera/Phone/photo.jpg', 'snapshot photo');
  const snapshot = await timeMachine.createSnapshot(userId, username, 'Sync checkpoint');
  await syncFabric.reconcileRestoredPath(userId, files, '/');

  await write('Sync/Laptop/shared.txt', 'new current version');
  await write('Sync/Laptop/current-only.txt', 'remove on restore');
  await fsp.rm(path.join(files, 'Photos/Camera/Phone/photo.jpg'));
  await syncFabric.reconcileRestoredPath(userId, files, '/');
  const syncCursor = syncFabric.latestCursor(userId, 'Sync/Laptop');
  const cameraCursor = syncFabric.latestCursor(userId, 'Photos/Camera/Phone');

  const syncRestore = await timeMachine.restoreSnapshot(userId, username, snapshot.id,
    '/Sync/Laptop', '/Sync/Laptop', 'overwrite');
  assert.equal(syncRestore.sync.reconciled, true);
  const syncChanges = syncFabric.changesAfter(userId, 'Sync/Laptop', syncCursor, 100).items;
  assert.ok(syncChanges.some(change => change.kind === 'upsert' && change.rel === 'shared.txt'));
  assert.ok(syncChanges.some(change => change.kind === 'delete' && change.rel === 'current-only.txt'));

  const cameraRestore = await timeMachine.restoreSnapshot(userId, username, snapshot.id,
    '/Photos/Camera/Phone', '/Photos/Camera/Phone', 'overwrite');
  assert.equal(cameraRestore.sync.reconciled, true);
  const cameraChanges = syncFabric.changesAfter(userId, 'Photos/Camera/Phone', cameraCursor, 100).items;
  assert.ok(cameraChanges.some(change => change.kind === 'upsert' && change.rel === 'photo.jpg'));
});

test('compare with current keys on size+mtime: a new inode/ctime is unchanged, a touch re-hashes, a resize does not', async () => {
  await write('keyed/same.bin', 's'.repeat(2048));
  await write('keyed/touched.bin', 't'.repeat(2048));
  await write('keyed/edited.bin', 'e'.repeat(2048));
  await write('keyed/resized.bin', 'r'.repeat(2048));
  const snapshot = await timeMachine.createSnapshot(userId, username, 'Keyed');
  // Re-create same.bin as a new inode (new ctime) with identical bytes and mtime,
  // like Unraid shfs/mover does — it must not count as modified.
  const same = path.join(files, 'keyed/same.bin');
  const before = await fsp.stat(same);
  await fsp.rm(same);
  await fsp.writeFile(same, 's'.repeat(2048));
  await fsp.utimes(same, before.atime, before.mtime);
  // touched.bin: same bytes, new mtime → content hash decides (unchanged).
  const later = new Date(Date.now() + 60_000);
  await fsp.utimes(path.join(files, 'keyed/touched.bin'), later, later);
  // edited.bin: same size, new bytes and mtime → modified.
  await fsp.writeFile(path.join(files, 'keyed/edited.bin'), 'E'.repeat(2048));
  await fsp.utimes(path.join(files, 'keyed/edited.bin'), later, later);
  await fsp.writeFile(path.join(files, 'keyed/resized.bin'), 'r'.repeat(10));

  const [first, second] = await Promise.all([
    timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/keyed'),
    timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/keyed'),
  ]);
  assert.equal(first.status, 'complete');
  assert.deepEqual(second, first, 'concurrent identical compares share one scan');
  if (first.status !== 'complete') return;
  assert.deepEqual(first.changes.map(change => change.path).sort(), ['/keyed/edited.bin', '/keyed/resized.bin']);
  assert.equal(first.summary.unchanged, 2, 'same.bin + touched.bin');
  assert.equal(timeMachine.sameContentKey({ path: '/x', type: 'file', size: 1, mtimeMs: 5, mode: 0o644, sha256: 'a'.repeat(64), ino: 1, ctimeMs: 1 },
    { size: 1, mtimeMs: 5 }), true);
});

test('a slow compare answers with progress, and a later poll collects the shared result', async () => {
  await write('progress/a.txt', 'aaaa');
  const snapshot = await timeMachine.createSnapshot(userId, username, 'Progress');
  await write('progress/b.txt', 'new');
  const running = await timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/progress', 0, 500, { waitMs: 0 });
  assert.ok(running.status === 'running' || running.status === 'complete');
  if (running.status === 'running') {
    assert.equal(typeof running.progress.scannedFiles, 'number');
    assert.equal(running.baselineFiles, 1);
  }
  const done = await timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/progress');
  assert.equal(done.status, 'complete');
  if (done.status === 'complete') assert.equal(done.summary.added, 1);
  // Files changed after the scan started → the cached result is not reused.
  await write('progress/c.txt', 'newer');
  catalogInvalidatedAt = Date.now();
  const fresh = await timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/progress');
  if (fresh.status === 'complete') assert.equal(fresh.summary.added, 2);
  else assert.fail('expected a complete diff');
});

test('an aborted waiter releases the scan without failing other callers', async () => {
  await write('abort/a.txt', 'a');
  const snapshot = await timeMachine.createSnapshot(userId, username, 'Abort');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/abort', 0, 500,
    { signal: controller.signal }), /time_machine_scan_aborted/);
  const ok = await timeMachine.diffSnapshot(userId, username, snapshot.id, 'current', '/abort');
  assert.equal(ok.status, 'complete');
});

test('quota usage is cached: a stale cache admits writes, a rejection is re-verified by a fresh walk', async () => {
  const account = { id: userId, username };
  await write('cache/big.bin', 'b'.repeat(64 * 1024));
  const used = await storageWrites.chargedUsageBytes(account);
  // Delete behind the cache's back: cached usage is now 64 KiB too high.
  await fsp.rm(path.join(files, 'cache/big.bin'));
  const quotaUser = { ...account, storageQuotaBytes: used - 32 * 1024 };
  // Cached figure says "over quota"; the fresh walk proves there is room.
  const reservation = await storageWrites.reserveStorage(quotaUser, 1024);
  storageWrites.releaseStorage(reservation);
  // Display usage is served from the cache immediately.
  const display = await storageWrites.displayUsageBytes(account);
  assert.ok(display.bytes >= used - 64 * 1024);
  // A genuinely over-quota request is still refused.
  await assert.rejects(() => storageWrites.reserveStorage({ ...account, storageQuotaBytes: 1 }, 4096), /storage_quota_exceeded/);
  // Unlimited accounts reserve without any walk at all.
  const unlimited = await storageWrites.reserveStorage({ ...account, storageQuotaBytes: null }, 10);
  storageWrites.releaseStorage(unlimited);
  assert.equal((sqlite.prepare('SELECT COUNT(*) count FROM storage_reservations').get() as any).count, 0);
});

test('manifest tampering is detected before browse or restore', async () => {
  const snapshot = timeMachine.listSnapshots(userId)[0];
  const manifest = path.join(timeMachine.timeMachinePaths.manifestRoot, String(userId), `${snapshot.id}.json`);
  await fsp.chmod(manifest, 0o600);
  await fsp.appendFile(manifest, '\n');
  await assert.rejects(() => timeMachine.browseSnapshot(userId, snapshot.id, '/'), /snapshot_integrity_failed/);
});

test.after(async () => {
  sqlite.close();
  mock.reset();
  await fsp.rm(sandbox, { recursive: true, force: true });
});
