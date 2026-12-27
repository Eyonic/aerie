import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-backup-test-'));
process.env.DATA_DIR = path.join(sandbox, 'unused-default-data');
process.env.FILES_ROOT = path.join(sandbox, 'unused-default-files');
process.env.JWT_SECRET = 'backup-test-jwt';

const backup = await import('../src/services/backup.js');
type BackupCallbacks = import('../src/services/backup.js').BackupCallbacks;

function pathsFor(name: string) {
  const root = path.join(sandbox, name);
  return {
    root,
    paths: {
      dataDir: path.join(root, 'data'),
      dbPath: path.join(root, 'data', 'cloudbox.db'),
      filesRoot: path.join(root, 'files'),
      downloadsDir: path.join(root, 'downloads'),
      backupDir: path.join(root, 'data', 'backups'),
    },
  };
}

function callbacks(dbPath: string): BackupCallbacks {
  return {
    async snapshotDatabase(destination) { await fsp.copyFile(dbPath, destination); },
    async validateDatabase(databasePath) {
      const contents = await fsp.readFile(databasePath, 'utf8');
      if (!contents.startsWith('TEST-SQLITE:')) throw new Error('sqlite_integrity_check_failed:test fixture');
    },
  };
}

async function seed(name: string) {
  const fixture = pathsFor(name);
  await Promise.all([
    fsp.mkdir(path.join(fixture.paths.dataDir, 'generated'), { recursive: true }),
    fsp.mkdir(path.join(fixture.paths.dataDir, 'thumbs'), { recursive: true }),
    fsp.mkdir(path.join(fixture.paths.filesRoot, 'alice', 'Documents'), { recursive: true }),
    fsp.mkdir(fixture.paths.downloadsDir, { recursive: true }),
  ]);
  await Promise.all([
    fsp.writeFile(fixture.paths.dbPath, 'TEST-SQLITE:before'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'before'),
    fsp.writeFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'generated-before'),
    fsp.writeFile(path.join(fixture.paths.dataDir, '.jwt-secret'), 'secret-before', { mode: 0o600 }),
    fsp.writeFile(path.join(fixture.paths.dataDir, 'thumbs', 'cache.webp'), 'cache-before'),
    fsp.writeFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'download-before'),
  ]);
  return fixture;
}

test.after(async () => {
  await fsp.rm(sandbox, { recursive: true, force: true });
});

test('creates one truthful, portable and fully verified recovery bundle', async () => {
  const fixture = await seed('create');
  await Promise.all([
    fsp.mkdir(path.join(fixture.paths.filesRoot, '.uploads-tmp'), { recursive: true }),
    fsp.mkdir(path.join(fixture.paths.filesRoot, '.sync-uploads-tmp'), { recursive: true }),
    fsp.mkdir(path.join(fixture.paths.filesRoot, '.aerie-restore-stage-orphan'), { recursive: true }),
    fsp.mkdir(path.join(fixture.paths.dataDir, 'download-copies'), { recursive: true }),
  ]);
  await Promise.all([
    fsp.writeFile(path.join(fixture.paths.filesRoot, '.uploads-tmp', 'partial.bin'), 'partial'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, '.sync-uploads-tmp', 'partial.bin'), 'partial'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, '.aerie-restore-stage-orphan', 'partial.bin'), 'partial'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', '.aerie-copy-orphan.tmp'), 'partial'),
  ]);
  await fsp.writeFile(path.join(fixture.paths.dataDir, 'download-copies', 'private-export'), 'private');
  const result = await backup.createBackup({
    paths: fixture.paths,
    ...callbacks(fixture.paths.dbPath),
    now: new Date('2026-07-22T01:02:03.000Z'),
  });

  assert.match(result.name, /^aerie-2026-07-22T01-02-03-000Z-[a-f0-9]{8}\.aerie-backup\.tar\.gz$/);
  assert.equal(result.manifest.format, 'aerie-recovery-bundle');
  assert.ok(result.manifest.entries.some(entry => entry.path === 'payload/database/cloudbox.db'));
  assert.ok(result.manifest.entries.some(entry => entry.path.endsWith('/alice/Documents/note.txt')));
  assert.ok(result.manifest.entries.some(entry => entry.path.endsWith('/generated/image.webp')));
  assert.ok(result.manifest.entries.some(entry => entry.path.endsWith('/.jwt-secret')));
  assert.ok(result.manifest.entries.some(entry => entry.path.endsWith('/offline.bin')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/thumbs/')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/download-copies/')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/backups/')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/.uploads-tmp')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/.sync-uploads-tmp')));
  assert.ok(!result.manifest.entries.some(entry => entry.path.includes('/.aerie-')));

  const artifact = path.join(fixture.paths.backupDir, result.name);
  const verified = await backup.verifyBackupArtifact(artifact);
  assert.equal(verified.sha256, result.sha256);
  assert.equal(verified.manifest.integrity.entryCount, verified.manifest.entries.length);

  const history = await backup.listBackupHistory(fixture.paths);
  assert.equal(history.length, 1);
  assert.equal(history[0].success, true);
  assert.equal(history[0].kind, 'recovery_bundle');
  const statuses = await backup.backupStatuses(fixture.paths);
  assert.deepEqual(statuses.map(status => status.key), ['db', 'offsite']);
  assert.equal(statuses[0].success, true);
  assert.match(statuses[0].note || '', /database|user files/i);
  assert.equal(statuses[1].success, false);
  assert.match(statuses[1].note || '', /Not configured/);
});

test('restore is checksum-validated, staged, and only applied during the restart handoff', async () => {
  const fixture = await seed('restore');
  const result = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) });

  await Promise.all([
    fsp.writeFile(fixture.paths.dbPath, 'TEST-SQLITE:after'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'after'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'new.txt'), 'remove-on-restore'),
    fsp.writeFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'generated-after'),
    fsp.writeFile(path.join(fixture.paths.dataDir, 'thumbs', 'cache.webp'), 'cache-after'),
    fsp.writeFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'download-after'),
  ]);

  const staged = await backup.stageRestore(result.name, 7, {
    paths: fixture.paths,
    validateDatabase: callbacks(fixture.paths.dbPath).validateDatabase,
  });
  assert.equal(staged.kind, 'recovery_bundle');
  assert.equal(await fsp.readFile(fixture.paths.dbPath, 'utf8'), 'TEST-SQLITE:after', 'live DB must not be overwritten');
  assert.equal(await fsp.readFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'utf8'), 'after');

  const applied = await backup.applyPendingRestore({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), retention: 20 });
  assert.equal(applied.applied, true);
  assert.equal(applied.artifact, result.name);
  assert.match(applied.safetyBackup || '', /^pre-restore-/);
  assert.equal(await fsp.readFile(fixture.paths.dbPath, 'utf8'), 'TEST-SQLITE:before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'utf8'), 'before');
  await assert.rejects(fsp.stat(path.join(fixture.paths.filesRoot, 'alice', 'new.txt')), /ENOENT/);
  assert.equal(await fsp.readFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'utf8'), 'generated-before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'utf8'), 'download-before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.dataDir, 'thumbs', 'cache.webp'), 'utf8'), 'cache-after',
    'regenerable cache is deliberately outside the restore set');

  const backupDirEntries = await fsp.readdir(fixture.paths.backupDir);
  assert.ok(backupDirEntries.some(name => name.startsWith('restore-applied-')));
  assert.ok(backupDirEntries.some(name => name.startsWith('pre-restore-') && name.endsWith('.aerie-backup.tar.gz')));
  assert.equal((await backup.applyPendingRestore({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) })).applied, false);
});

test('a staged restore stays visible until it is cancelled, and a cancelled restore is never applied', async () => {
  const fixture = await seed('restore-cancel');
  const result = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) });
  await fsp.writeFile(fixture.paths.dbPath, 'TEST-SQLITE:after');

  assert.equal(await backup.pendingRestore({ paths: fixture.paths }), null);
  await assert.rejects(() => backup.cancelPendingRestore({ paths: fixture.paths }), /restore_not_pending/);

  const staged = await backup.stageRestore(result.name, 7, { paths: fixture.paths });
  const pending = await backup.pendingRestore({ paths: fixture.paths });
  assert.equal(pending?.artifact, result.name);
  assert.equal(pending?.id, staged.id);
  assert.equal(pending?.requestedAt, staged.requestedAt);

  assert.deepEqual(await backup.cancelPendingRestore({ paths: fixture.paths }), { artifact: result.name });
  assert.equal(await backup.pendingRestore({ paths: fixture.paths }), null);
  const applied = await backup.applyPendingRestore({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) });
  assert.equal(applied.applied, false);
  assert.equal(await fsp.readFile(fixture.paths.dbPath, 'utf8'), 'TEST-SQLITE:after', 'cancelled restore must leave live data alone');
  assert.ok((await fsp.readdir(fixture.paths.backupDir)).includes(result.name), 'cancelling keeps the backup itself');

  // An unreadable marker would otherwise block every later restore; it can still be withdrawn.
  await fsp.writeFile(path.join(fixture.paths.backupDir, 'pending-restore.json'), '{broken');
  await assert.rejects(() => backup.pendingRestore({ paths: fixture.paths }), /restore_request_invalid/);
  assert.deepEqual(await backup.cancelPendingRestore({ paths: fixture.paths }), { artifact: null });
  await backup.stageRestore(result.name, 7, { paths: fixture.paths });
});

test('tampering and unsafe restore names are rejected before a handoff marker is written', async () => {
  const fixture = await seed('tamper');
  const result = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) });
  const artifact = path.join(fixture.paths.backupDir, result.name);
  const handle = await fsp.open(artifact, 'r+');
  try {
    const byte = Buffer.alloc(1);
    await handle.read(byte, 0, 1, 12);
    byte[0] ^= 0xff;
    await handle.write(byte, 0, 1, 12);
  } finally { await handle.close(); }

  await assert.rejects(() => backup.verifyBackupArtifact(artifact), /checksum|incorrect header check|invalid/i);
  await assert.rejects(() => backup.stageRestore('../cloudbox.db', 1, { paths: fixture.paths }), /invalid_backup_name/);
  await assert.rejects(() => backup.stageRestore(result.name, 1, { paths: fixture.paths }), /checksum|header|invalid/i);
  const markers = backup.backupInternals.markerPaths(backup.backupPaths(fixture.paths));
  await assert.rejects(fsp.stat(markers.pending), /ENOENT/);
});

test('a failed post-swap database check restores every live component from rollback', async () => {
  const fixture = await seed('rollback');
  const baseCallbacks = callbacks(fixture.paths.dbPath);
  const result = await backup.createBackup({ paths: fixture.paths, ...baseCallbacks });
  await Promise.all([
    fsp.writeFile(fixture.paths.dbPath, 'TEST-SQLITE:live-after'),
    fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'live-after'),
    fsp.writeFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'generated-live-after'),
    fsp.writeFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'download-live-after'),
  ]);
  await backup.stageRestore(result.name, 9, { paths: fixture.paths });

  await assert.rejects(() => backup.applyPendingRestore({
    paths: fixture.paths,
    snapshotDatabase: baseCallbacks.snapshotDatabase,
    validateDatabase: async databasePath => {
      await baseCallbacks.validateDatabase(databasePath);
      if (path.resolve(databasePath) === path.resolve(fixture.paths.dbPath)) throw new Error('simulated_post_swap_failure');
    },
  }), /simulated_post_swap_failure/);

  assert.equal(await fsp.readFile(fixture.paths.dbPath, 'utf8'), 'TEST-SQLITE:live-after');
  assert.equal(await fsp.readFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'utf8'), 'live-after');
  assert.equal(await fsp.readFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'utf8'), 'generated-live-after');
  assert.equal(await fsp.readFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'utf8'), 'download-live-after');
  const backupDirEntries = await fsp.readdir(fixture.paths.backupDir);
  assert.ok(backupDirEntries.some(name => name.startsWith('restore-failed-')));
  assert.equal(backupDirEntries.includes('restore-maintenance.json'), false);
});

test('retention keeps only the newest complete artifacts and their sidecars', async () => {
  const fixture = await seed('retention');
  for (let day = 1; day <= 4; day++) {
    await fsp.writeFile(fixture.paths.dbPath, `TEST-SQLITE:day-${day}`);
    await backup.createBackup({
      paths: fixture.paths,
      ...callbacks(fixture.paths.dbPath),
      now: new Date(`2026-07-0${day}T03:00:00.000Z`),
      retention: 2,
    });
  }
  const names = await fsp.readdir(fixture.paths.backupDir);
  const artifacts = names.filter(name => name.endsWith('.aerie-backup.tar.gz'));
  assert.equal(artifacts.length, 2);
  assert.ok(artifacts.every(name => names.includes(`${name}.sha256`) && names.includes(`${name}.meta.json`)));
  assert.equal(names.some(name => name.includes('2026-07-01')), false);
  assert.equal(names.some(name => name.includes('2026-07-02')), false);
});

test('stale backup staging cleanup removes only old, inactive Aerie staging entries', async () => {
  const fixture = await seed('stale-staging-cleanup');
  await fsp.mkdir(fixture.paths.backupDir, { recursive: true });
  const nowMs = Date.now();
  const staleTime = new Date(nowMs - backup.backupInternals.STALE_STAGING_AGE_MS - 60_000);
  const freshTime = new Date(nowMs - 60 * 60 * 1000);
  const stalePartial = `.aerie-2026-07-01T01-02-03-000Z-deadbeef.aerie-backup.tar.gz.partial-${process.pid}`;
  const staleChecksum = `${stalePartial}.sha256`;
  const staleWork = '.backup-work-Ab12Cd';
  const activeWork = '.backup-work-CuRr01';
  const activePartial = `.aerie-2026-07-01T02-03-04-000Z-feedface.aerie-backup.tar.gz.partial-${process.pid}`;
  const freshPartial = '.aerie-2026-07-02T01-02-03-000Z-cafebabe.aerie-backup.tar.gz.partial-4322';
  const symlinkPartial = '.aerie-2026-07-03T01-02-03-000Z-acde1234.aerie-backup.tar.gz.partial-4323';
  const unknownDirectory = '.backup-work-not-six-characters';
  const completeArtifact = 'aerie-2026-07-04T01-02-03-000Z-acde4321.aerie-backup.tar.gz';
  const outsideTarget = path.join(fixture.root, 'outside-target');
  const direct = (name: string) => path.join(fixture.paths.backupDir, name);

  await Promise.all([
    fsp.writeFile(direct(stalePartial), 'orphaned archive bytes'),
    fsp.writeFile(direct(staleChecksum), 'orphaned checksum'),
    fsp.mkdir(direct(staleWork)),
    fsp.mkdir(direct(activeWork)),
    fsp.writeFile(direct(activePartial), 'active archive bytes'),
    fsp.writeFile(direct(freshPartial), 'in progress'),
    fsp.mkdir(direct(unknownDirectory)),
    fsp.writeFile(direct(completeArtifact), 'complete archive'),
    fsp.writeFile(direct(`${completeArtifact}.sha256`), 'complete checksum'),
    fsp.writeFile(direct(`${completeArtifact}.meta.json`), 'complete metadata'),
    fsp.writeFile(outsideTarget, 'must remain'),
  ]);
  await fsp.symlink(outsideTarget, direct(symlinkPartial));
  await Promise.all([
    fsp.utimes(direct(stalePartial), staleTime, staleTime),
    fsp.utimes(direct(staleChecksum), staleTime, staleTime),
    fsp.utimes(direct(staleWork), staleTime, staleTime),
    fsp.utimes(direct(activeWork), staleTime, staleTime),
    fsp.utimes(direct(activePartial), staleTime, staleTime),
    fsp.utimes(direct(freshPartial), freshTime, freshTime),
    fsp.utimes(direct(unknownDirectory), staleTime, staleTime),
    fsp.utimes(direct(completeArtifact), staleTime, staleTime),
    fsp.utimes(direct(`${completeArtifact}.sha256`), staleTime, staleTime),
    fsp.utimes(direct(`${completeArtifact}.meta.json`), staleTime, staleTime),
    fsp.lutimes(direct(symlinkPartial), staleTime, staleTime),
  ]);

  const removed = await backup.backupInternals.cleanupStaleBackupStaging(
    backup.backupPaths(fixture.paths),
    nowMs,
    [direct(activeWork), direct(activePartial)],
  );
  assert.deepEqual(removed.sort(), [staleChecksum, stalePartial, staleWork].sort());
  await Promise.all([
    assert.rejects(fsp.lstat(direct(stalePartial)), /ENOENT/),
    assert.rejects(fsp.lstat(direct(staleChecksum)), /ENOENT/),
    assert.rejects(fsp.lstat(direct(staleWork)), /ENOENT/),
  ]);
  for (const retained of [
    activeWork,
    activePartial,
    freshPartial,
    unknownDirectory,
    completeArtifact,
    `${completeArtifact}.sha256`,
    `${completeArtifact}.meta.json`,
    symlinkPartial,
  ]) assert.ok(await fsp.lstat(direct(retained)));
  assert.equal((await fsp.lstat(direct(symlinkPartial))).isSymbolicLink(), true);
  assert.equal(await fsp.readFile(outsideTarget, 'utf8'), 'must remain');
});

test('creating a backup clears stale staging before it writes the new bundle', async () => {
  const fixture = await seed('stale-staging-create-hook');
  await fsp.mkdir(fixture.paths.backupDir, { recursive: true });
  const orphan = path.join(fixture.paths.backupDir, '.backup-work-Zz91Qp');
  await fsp.mkdir(orphan);
  const staleTime = new Date(Date.now() - backup.backupInternals.STALE_STAGING_AGE_MS - 60_000);
  await fsp.utimes(orphan, staleTime, staleTime);

  await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath) });
  await assert.rejects(fsp.lstat(orphan), /ENOENT/);
});

test('graceful cancellation removes only active staging and preserves finalized backups', async t => {
  const fixture = await seed('graceful-cancellation');
  const finalized = await backup.createBackup({
    paths: fixture.paths,
    ...callbacks(fixture.paths.dbPath),
    now: new Date('2026-07-23T01:00:00.000Z'),
  });
  const finalizedArtifact = path.join(fixture.paths.backupDir, finalized.name);

  const slowFile = path.join(fixture.paths.filesRoot, 'slow.bin');
  const chunk = Buffer.alloc(64 * 1024, 0x5a);
  await fsp.writeFile(slowFile, Buffer.alloc(chunk.length * 16));
  const originalCreateReadStream = fs.createReadStream;
  let signalSlowReadStarted!: () => void;
  const slowReadStarted = new Promise<void>(resolve => { signalSlowReadStarted = resolve; });
  t.mock.method(fs, 'createReadStream', ((file: fs.PathLike, options?: any) => {
    if (path.resolve(String(file)) !== path.resolve(slowFile)) {
      return originalCreateReadStream(file, options);
    }
    signalSlowReadStarted();
    return Readable.from((async function* () {
      for (let index = 0; index < 16; index++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        yield chunk;
      }
    })()) as any;
  }) as any);

  const pending = backup.createBackup({
    paths: fixture.paths,
    ...callbacks(fixture.paths.dbPath),
    now: new Date('2026-07-24T01:00:00.000Z'),
  });
  await slowReadStarted;
  const during = await fsp.readdir(fixture.paths.backupDir);
  assert.ok(during.some(name => name.includes('.partial-')), 'the active archive should still be staged');
  const rejected = assert.rejects(pending, new RegExp(backup.BACKUP_INTERRUPTED_BY_SHUTDOWN));
  assert.equal(
    await backup.abortActiveBackup(new Error(backup.BACKUP_INTERRUPTED_BY_SHUTDOWN)),
    true,
  );
  await rejected;
  assert.equal(await backup.abortActiveBackup(), false, 'cancellation should be idempotent after cleanup');

  const after = await fsp.readdir(fixture.paths.backupDir);
  assert.equal(after.some(name => name.startsWith('.backup-work-') || name.includes('.partial-')), false);
  assert.deepEqual(after.filter(name => name.endsWith(backup.backupInternals.ARCHIVE_SUFFIX)), [finalized.name]);
  assert.ok(after.includes(`${finalized.name}.sha256`));
  assert.ok(after.includes(`${finalized.name}.meta.json`));
  assert.equal((await backup.verifyBackupArtifact(finalizedArtifact)).sha256, finalized.sha256);
});

test('incremental snapshots reuse data, export portably, and restore every protected component', async () => {
  const fixture = await seed('incremental');
  const first = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true, prune: false });
  assert.ok((first.manifest as any).storage.addedBytes > 0);
  const objectsBefore = await fsp.readdir(path.join(fixture.paths.backupDir, 'objects'));
  const second = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true, prune: false });
  assert.equal((second.manifest as any).storage.addedBytes, 0);
  assert.deepEqual(await fsp.readdir(path.join(fixture.paths.backupDir, 'objects')), objectsBefore);
  const artifact = path.join(fixture.paths.backupDir, first.name);
  await backup.verifyBackupArtifact(artifact);
  const { objectSnapshotTar } = await import('../src/services/backup-objects.js');
  const { createGzip } = await import('node:zlib');
  const { pipeline } = await import('node:stream/promises');
  const portable = path.join(fixture.paths.backupDir, 'portable.aerie-backup.tar.gz');
  await pipeline(objectSnapshotTar(artifact, first.manifest), createGzip(), fs.createWriteStream(portable));
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(await fsp.readFile(portable)).digest('hex');
  await backup.verifyBackupArtifact(portable, digest);
  await fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'after');
  await fsp.writeFile(fixture.paths.dbPath, 'TEST-SQLITE:after');
  await fsp.writeFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'after');
  await fsp.writeFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'after');
  await backup.stageRestore(first.name, 7, { paths: fixture.paths });
  await backup.applyPendingRestore({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), retention: 20 });
  assert.equal(await fsp.readFile(fixture.paths.dbPath, 'utf8'), 'TEST-SQLITE:before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'utf8'), 'before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.dataDir, 'generated', 'image.webp'), 'utf8'), 'generated-before');
  assert.equal(await fsp.readFile(path.join(fixture.paths.downloadsDir, 'offline.bin'), 'utf8'), 'download-before');
  await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, second.name));
});

test('snapshot export completes with zero-byte files and survives a cancelled download', async () => {
  const fixture = await seed('incremental-empty');
  await fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'empty.txt'), '');
  await fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'large.bin'), Buffer.alloc(4 * 1024 * 1024, 7));
  const created = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true, prune: false });
  assert.ok(created.manifest.entries.some(entry => entry.path.endsWith('/empty.txt') && entry.type === 'file' && entry.size === 0));
  const artifact = path.join(fixture.paths.backupDir, created.name);
  const { objectSnapshotTar } = await import('../src/services/backup-objects.js');
  const { createGzip } = await import('node:zlib');
  const { pipeline } = await import('node:stream/promises');
  const { createHash } = await import('node:crypto');
  const portable = path.join(fixture.paths.backupDir, 'empty.aerie-backup.tar.gz');
  // Used to wait forever on the empty entry; the test timeout is the assertion.
  await pipeline(objectSnapshotTar(artifact, created.manifest), createGzip(), fs.createWriteStream(portable), { signal: AbortSignal.timeout(20_000) });
  await backup.verifyBackupArtifact(portable, createHash('sha256').update(await fsp.readFile(portable)).digest('hex'));

  // A client hanging up destroys the pack while an entry is open. An entry
  // without an 'error' listener used to crash the whole process; node:test
  // fails this test on any uncaught exception.
  // The last variant has no file bodies, so the open entry at abort time is the
  // buffered manifest.json one (held open by backpressure), not a piped file.
  const manifestOnly = { ...created.manifest, entries: created.manifest.entries.filter(entry => entry.type !== 'file'), padding: 'x'.repeat(8 * 1024 * 1024) };
  const aborted = objectSnapshotTar(artifact, manifestOnly);
  const closed = new Promise<Error>(resolve => aborted.once('error', resolve));
  aborted.on('data', (chunk: Buffer) => {
    if (chunk.length > 1024 * 1024) aborted.destroy(Object.assign(new Error('client went away'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
  });
  assert.match((await closed).message, /client went away/);
  await new Promise(resolve => setTimeout(resolve, 50));
  for (const readBeforeAbort of [0, 1, 40]) {
    const pack = objectSnapshotTar(artifact, created.manifest);
    let chunks = 0;
    await assert.rejects(pipeline(pack, async function* (source) {
      for await (const _chunk of source) if (chunks++ >= readBeforeAbort) throw Object.assign(new Error('client went away'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
    }), /client went away/);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

test('crash guard ignores stream aborts and stays fatal for everything else', async () => {
  const { installCrashGuard, isBenignStreamAbort } = await import('../src/services/crash-guard.js');
  for (const code of ['ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ECONNRESET', 'EPIPE']) assert.equal(isBenignStreamAbort(Object.assign(new Error('x'), { code })), true);
  for (const value of [new Error('boom'), Object.assign(new Error('x'), { code: 'SQLITE_CORRUPT' }), null, undefined, 'EPIPE']) assert.equal(isBenignStreamAbort(value), false);
  const handlers = new Map<string, (error: unknown) => void>();
  const exits: number[] = [];
  installCrashGuard({ on(event: string, handler: (error: unknown) => void) { handlers.set(event, handler); return this; } } as any, code => { exits.push(code); }, () => {});
  handlers.get('uncaughtException')!(Object.assign(new Error('aborted'), { code: 'ERR_STREAM_PREMATURE_CLOSE' }));
  handlers.get('unhandledRejection')!(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
  assert.deepEqual(exits, []);
  handlers.get('uncaughtException')!(new Error('boom'));
  handlers.get('unhandledRejection')!(new Error('boom'));
  assert.deepEqual(exits, [1, 1]);
});

test('incremental integrity and retention preserve old archives and reachable objects', async () => {
  const fixture = await seed('incremental-integrity');
  const full = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), prune: false });
  const create = () => backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true, retention: 2 });
  const first = await create();
  await fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt'), 'changed');
  const second = await create(); const third = await create();
  await assert.rejects(fsp.stat(path.join(fixture.paths.backupDir, first.name)), /ENOENT/);
  await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, full.name));
  await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, second.name));
  const entry = third.manifest.entries.find(entry => entry.path.endsWith('/note.txt'))!;
  await fsp.writeFile(path.join(fixture.paths.backupDir, 'objects', entry.sha256!), 'tampered');
  await assert.rejects(backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, third.name)), /checksum|size_mismatch/);
  // The original is still there, so the next run stores it again instead of failing every night.
  await create();
  await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, third.name));
});

test('a snapshot with missing stored files is not reported as good, and the next run repairs it', async () => {
  const fixture = await seed('incremental-missing');
  const create = () => backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true });
  const first = await create();
  assert.equal((await backup.backupStatuses(fixture.paths))[0].success, true);
  const entry = first.manifest.entries.find(item => item.path.endsWith('/note.txt'))!;
  await fsp.rm(path.join(fixture.paths.backupDir, 'objects', entry.sha256!));
  assert.equal((await backup.backupStatuses(fixture.paths))[0].success, false);
  assert.match((await backup.listBackupHistory(fixture.paths))[0].note!, /missing/);
  await assert.rejects(backup.stageRestore(first.name, 1, { paths: fixture.paths }), /backup_object_missing/);
  const second = await create();
  assert.equal((await backup.backupStatuses(fixture.paths))[0].success, true);
  for (const name of [first.name, second.name]) await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, name));
  // A file only the newest backup has: the older one is still whole and stays good.
  await fsp.writeFile(path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'new.txt'), 'only in the third');
  const third = await create();
  const added = third.manifest.entries.find(item => item.path.endsWith('/new.txt'))!;
  await fsp.rm(path.join(fixture.paths.backupDir, 'objects', added.sha256!));
  const good = async () => (await backup.listBackupHistory(fixture.paths)).filter(row => row.success).map(row => row.name).sort();
  assert.deepEqual(await good(), [first.name, second.name].sort());
  // A file they all share: none of them is good.
  await fsp.rm(path.join(fixture.paths.backupDir, 'objects'), { recursive: true });
  assert.equal((await backup.backupStatuses(fixture.paths))[0].success, false);
  assert.deepEqual(await good(), []);
});

test('an export of a damaged snapshot breaks off instead of delivering a bad archive', async () => {
  const fixture = await seed('damaged-export');
  const created = await backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true });
  const entry = created.manifest.entries.find(item => item.path.endsWith('/note.txt'))!;
  await fsp.writeFile(path.join(fixture.paths.backupDir, 'objects', entry.sha256!), 'x'.repeat(entry.size));
  const { objectSnapshotTar } = await import('../src/services/backup-objects.js');
  await assert.rejects(async () => {
    for await (const _chunk of objectSnapshotTar(path.join(fixture.paths.backupDir, created.name), created.manifest)) { /* read all */ }
  }, /checksum_mismatch/);
});

test('a file saved while it is copied is copied again; one that never settles fails the run', async t => {
  const fixture = await seed('changing-source');
  const note = path.join(fixture.paths.filesRoot, 'alice', 'Documents', 'note.txt');
  const original = fs.createReadStream;
  let changes = 1;
  t.mock.method(fs, 'createReadStream', ((file: fs.PathLike, options?: any) => {
    if (String(file) === note && changes-- > 0) fs.writeFileSync(note, `saved again ${changes} ${'x'.repeat(Math.abs(changes) + 1)}`);
    return original(file, options);
  }) as any);
  const run = () => backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true });
  const created = await run();
  const entry = created.manifest.entries.find(item => item.path.endsWith('/note.txt'))!;
  assert.equal(await fsp.readFile(path.join(fixture.paths.backupDir, 'objects', entry.sha256!), 'utf8'), await fsp.readFile(note, 'utf8'));
  await backup.verifyBackupArtifact(path.join(fixture.paths.backupDir, created.name));
  await fsp.writeFile(note, 'new');
  changes = 100;
  await assert.rejects(run(), /source_changed_during_backup:payload\/files\/alice/);
});

test('trouble tidying old backups keeps the new one, and copies cut off by a crash are cleared', async () => {
  const fixture = await seed('tidy');
  const create = () => backup.createBackup({ paths: fixture.paths, ...callbacks(fixture.paths.dbPath), incremental: true });
  await create();
  const objects = path.join(fixture.paths.backupDir, 'objects');
  const old = new Date(Date.now() - 48 * 3600_000);
  const cutOff = [path.join(objects, `.partial-${'a'.repeat(8)}-0000-4000-8000-${'b'.repeat(12)}`),
    path.join(fixture.paths.backupDir, '.aerie-2026-07-01T03-00-00-000Z-0123abcd.aerie-snapshot.json.partial-12')];
  for (const file of cutOff) { await fsp.writeFile(file, 'half'); await fsp.utimes(file, old, old); }
  await fsp.mkdir(path.join(objects, 'c'.repeat(64))); // not a regular object: collecting it throws
  const second = await create();
  assert.ok((await backup.listBackupHistory(fixture.paths)).some(row => row.name === second.name && row.success));
  for (const file of cutOff) await assert.rejects(fsp.stat(file), /ENOENT/);
});
