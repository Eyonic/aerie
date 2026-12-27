import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { SNAPSHOT_SUFFIX, readObjectManifest, objectSnapshotTar, activeSnapshotReads } from '../services/backup-objects.js';
// Comprehensive recovery bundles. A backup is one portable tar.gz containing
// a WAL-safe SQLite snapshot, user files and durable generated/config data,
// with an internal manifest plus whole-archive and per-file SHA-256 checksums.
import { Router } from 'express';
import { requireAdmin, type AuthedRequest } from '../lib/auth.js';
import { audit, db, notify } from '../lib/db.js';
import { createDurableScheduleStore } from '../lib/durable-schedule.js';
import {
  backupPaths,
  backupRetention,
  backupRunning,
  BACKUP_INTERRUPTED_BY_SHUTDOWN,
  backupStatuses as serviceBackupStatuses,
  cancelPendingRestore,
  createBackup,
  listBackupHistory,
  pendingRestore,
  stageRestore,
} from '../services/backup.js';
import { sqliteBackupCallbacks } from '../services/sqlite-backup.js';
import { automationEnabled } from '../services/automations.js';
import { localScheduleTime, nextNightlyBackup, serverTimeZone } from '../lib/backup-schedule.js';
import type { BackupConfiguration } from '../lib/model.js';

const r = Router();
r.use(requireAdmin);

export async function backupStatuses() {
  return serviceBackupStatuses();
}

// The scheduler keeps the error until its next attempt starts.
function nightlyFailure(): BackupConfiguration['lastFailure'] {
  try {
    const state = createDurableScheduleStore(db).get('nightly-recovery-bundle');
    if (state?.status !== 'retry' || !state.lastError || state.lastError === BACKUP_INTERRUPTED_BY_SHUTDOWN
      || state.lastError === 'backup_already_running') return null;
    return { at: new Date(state.updatedAtMs).toISOString(), error: state.lastError };
  } catch { return null; }
}

export function backupConfiguration(now = new Date()): BackupConfiguration {
  const enabled = automationEnabled('nightly-recovery-bundle');
  return {
    retention: backupRetention(),
    running: backupRunning(),
    lastFailure: enabled ? nightlyFailure() : null,
    nightly: {
      enabled,
      localTime: localScheduleTime(),
      timeZone: serverTimeZone(),
      nextRunAt: enabled ? nextNightlyBackup(now).toISOString() : null,
    },
  };
}

function restoreErrorStatus(error: unknown): number | null {
  const message = String((error as any)?.message || error);
  if (message.includes('backup_not_found') || message.includes('ENOENT')) return 404;
  if (message.includes('restore_not_pending')) return 404;
  if (message.includes('ENOSPC') || message.includes('Not enough free space')) return 507;
  if (message.includes('source_changed') || message.includes('restore_requires_manual') || message.includes('restore_already') || message.includes('backup_already_running')) return 409;
  if (message.includes('invalid_backup_name')) return 400;
  if (message.includes('integrity') || message.includes('checksum') || message.includes('manifest')
    || message.includes('unsupported') || message.includes('sqlite_') || message.includes('backup_object_')) return 422;
  return null;
}

r.get('/', async (_req, res, next) => {
  try { res.json(await backupStatuses()); } catch (error) { next(error); }
});

r.get('/configuration', (_req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'no-store');
    res.json(backupConfiguration());
  } catch (error) { next(error); }
});

r.get('/export/:name', async (req, res, next) => {
  try {
    const name = String(req.params.name);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,240}$/.test(name)) return res.status(400).json({ error: 'invalid_backup_name' });
    const artifact = path.join(backupPaths().backupDir, name);
    if (name.endsWith(SNAPSHOT_SUFFIX)) {
      activeSnapshotReads.set(artifact, (activeSnapshotReads.get(artifact) || 0) + 1);
      try {
      const manifest = await readObjectManifest(artifact);
      res.attachment(name.replace(SNAPSHOT_SUFFIX, '.aerie-backup.tar.gz'));
      await pipeline(objectSnapshotTar(artifact, manifest), createGzip({ level: 1 }), res);
      } finally { const readers = (activeSnapshotReads.get(artifact) || 1) - 1; if (readers) activeSnapshotReads.set(artifact, readers); else activeSnapshotReads.delete(artifact); }
    } else if (name.endsWith('.aerie-backup.tar.gz')) {
      const stat = await fs.promises.lstat(artifact);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('backup_not_found');
      res.attachment(name); await pipeline(fs.createReadStream(artifact), res);
    } else res.status(404).json({ error: 'backup_not_found' });
  } catch (error) {
    // A cancelled download is not a fault; there is nobody left to answer.
    if (res.headersSent && ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(String((error as any)?.code))) return;
    next(error);
  }
});

r.get('/history' , async (_req, res, next) => {
  try { res.json(await listBackupHistory()); } catch (error) { next(error); }
});

r.post('/run', async (req: AuthedRequest, res, next) => {
  try {
    const paths = backupPaths();
    const result = await createBackup({ paths, incremental: true, ...sqliteBackupCallbacks(paths.dbPath) });
    notify(
      req.user!.id,
      'Backup complete',
      'Verified recovery bundle includes the database, user files and available durable app data.',
      'success',
      '/backups',
      { category: 'system', push: false },
    );
    res.json({
      ok: true,
      name: result.name,
      // A snapshot artifact is only its manifest; report the protected content
      // size, exactly as /history does for the same bundle.
      sizeBytes: result.name.endsWith(SNAPSHOT_SUFFIX) ? result.manifest.components.reduce((sum, c) => sum + c.sizeBytes, 0) : result.sizeBytes,
      createdAt: result.createdAt,
      sha256: result.sha256,
      components: result.manifest.components,
    });
  } catch (error) {
    const status = restoreErrorStatus(error);
    if (status) return res.status(status).json({ error: String((error as any)?.message || error) });
    next(error);
  }
});

// Never replace the database under the running process. This validates the
// requested artifact and writes a durable handoff marker. The container
// entrypoint applies it in maintenance mode before Node opens SQLite again.
r.post('/restore', async (req: AuthedRequest, res, next) => {
  try {
    const paths = backupPaths();
    const request = await stageRestore(String(req.body?.name || ''), req.user!.id, {
      paths,
      validateDatabase: sqliteBackupCallbacks(paths.dbPath).validateDatabase,
    });
    audit(req.user!.id, req.user!.username, 'backup_restore_staged', request.artifact, req.ip);
    notify(
      req.user!.id,
      'Restore staged',
      'The verified restore will be applied before SQLite opens on the next container restart.',
      'warning',
      '/backups',
      { category: 'system', push: false },
    );
    res.status(202).json({
      ok: true,
      staged: true,
      restored: request.artifact,
      note: 'Restore validated and staged safely. Restart the Aerie container to apply it before the database opens.',
    });
  } catch (error) {
    const status = restoreErrorStatus(error);
    if (status) return res.status(status).json({ error: String((error as any)?.message || error) });
    next(error);
  }
});

// A staged restore rolls the whole instance back at the NEXT start, whoever triggers it (deploy, host reboot).
// It therefore has to stay visible after a page reload, and withdrawable, until that restart happens.
r.get('/restore/pending', async (_req, res, next) => {
  try {
    const request = await pendingRestore().catch(() => ({ artifact: null, requestedAt: null, kind: null, invalid: true } as const));
    res.json({ pending: request ? { artifact: request.artifact, requestedAt: request.requestedAt, kind: request.kind, invalid: 'invalid' in request } : null });
  } catch (error) { next(error); }
});

r.delete('/restore/pending', async (req: AuthedRequest, res, next) => {
  try {
    const cancelled = await cancelPendingRestore();
    audit(req.user!.id, req.user!.username, 'backup_restore_cancelled', cancelled.artifact || undefined, req.ip);
    notify(req.user!.id, 'Staged restore cancelled', 'The next restart will keep the current database and files.', 'info', '/backups', { category: 'system', push: false });
    res.json({ ok: true, cancelled: cancelled.artifact });
  } catch (error) {
    const status = restoreErrorStatus(error);
    if (status) return res.status(status).json({ error: String((error as any)?.message || error) });
    next(error);
  }
});

export default r;
