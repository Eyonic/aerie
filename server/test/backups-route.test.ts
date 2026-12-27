import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const sandbox = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-backups-route-'));
process.env.DATA_DIR = path.join(sandbox, 'data');
process.env.FILES_ROOT = path.join(sandbox, 'files');
process.env.JWT_SECRET = 'backups-route-test-jwt';

const { db } = await import('../src/lib/db.js');
const { createDurableScheduleStore } = await import('../src/lib/durable-schedule.js');
const { BACKUP_INTERRUPTED_BY_SHUTDOWN } = await import('../src/services/backup.js');
const { backupConfiguration } = await import('../src/routes/backups.js');

test.after(async () => { db.close(); await fsp.rm(sandbox, { recursive: true, force: true }); });

test('a failed nightly backup is reported until the next one succeeds; a restart is not a failure', () => {
  const task = 'nightly-recovery-bundle';
  const store = createDurableScheduleStore(db);
  const at = Date.parse('2026-12-27T02:00:00.000Z');
  assert.equal(backupConfiguration().running, false);
  assert.equal(backupConfiguration().lastFailure, null);
  store.ensure(task, 'k', at, at);
  store.claim(task, 'me', at, 60_000);
  store.fail(task, 'me', at + 1000, at + 2000, 'source_changed_during_backup:payload/files/a');
  assert.deepEqual(backupConfiguration().lastFailure, { at: new Date(at + 1000).toISOString(), error: 'source_changed_during_backup:payload/files/a' });
  store.claim(task, 'me', at + 2000, 60_000);
  store.fail(task, 'me', at + 3000, at + 3000, BACKUP_INTERRUPTED_BY_SHUTDOWN);
  assert.equal(backupConfiguration().lastFailure, null);
  store.claim(task, 'me', at + 3000, 60_000);
  store.fail(task, 'me', at + 3000, at + 3000, 'backup_already_running');
  assert.equal(backupConfiguration().lastFailure, null);
  store.claim(task, 'me', at + 3000, 60_000);
  store.complete(task, 'me', at + 4000, at + 90_000);
  assert.equal(backupConfiguration().lastFailure, null);
});
