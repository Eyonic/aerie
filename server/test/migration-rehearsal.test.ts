import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import Database from 'better-sqlite3';
import { AERIE_MIGRATIONS } from '../src/lib/migrations.js';

const execute = promisify(execFile);

test('migration rehearsal runs canonical v10 schema and directory bootstrap without the HTTP server', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-rehearsal-'));
  const sourceDir = path.join(root, 'source');
  const stageDir = path.join(root, 'stage');
  const source = path.join(sourceDir, 'cloudbox.db');
  try {
    await fsp.mkdir(sourceDir, { recursive: true });
    const old = new Database(source);
    old.pragma('user_version = 6');
    old.close();

    const result = await execute(process.execPath, ['--import', 'tsx', 'src/migration-rehearsal.ts'], {
      cwd: path.resolve('.'),
      env: {
        ...process.env,
        AERIE_MIGRATION_SOURCE: source,
        AERIE_MIGRATION_STAGE: stageDir,
        ADMIN_PASSWORD: 'migration-rehearsal-test-password',
        JWT_SECRET: 'migration-rehearsal-test-secret',
      },
      timeout: 30_000,
    });
    const output = result.stdout.trim().split('\n').at(-1) || '{}';
    assert.deepEqual(JSON.parse(output), { ok: true, userVersion: AERIE_MIGRATIONS.length, bootstrapDirectories: 12 });
    assert.doesNotMatch(result.stdout + result.stderr, /listening|scheduler started/i);

    for (const directory of [
      'versions', 'generated', 'subtitles', 'stereo', 'thumbs', 'downloads', 'files',
      'time-machine/manifests', 'time-machine/objects', 'time-machine/tmp',
      'files/.aerie-time-machine-tmp',
    ]) {
      assert.equal((await fsp.lstat(path.join(stageDir, directory))).isDirectory(), true, directory);
    }
    const migrated = new Database(path.join(stageDir, 'cloudbox.db'), { readonly: true });
    try {
      assert.equal(migrated.pragma('user_version', { simple: true }), AERIE_MIGRATIONS.length);
      for (const table of ['trusted_devices', 'device_presence', 'time_machine_snapshots', 'stereo_renditions', 'media_favorites', 'step_days', 'step_tokens',
        'step_profiles', 'step_events', 'step_quests', 'step_achievements', 'step_items', 'step_chests', 'step_gifts', 'step_moments',
        'step_moment_views', 'step_moment_reactions', 'step_chat', 'step_chat_reactions', 'step_nudges', 'step_ai_quests']) {
        assert.ok(migrated.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table), table);
      }
      const userColumns = (migrated.prepare('PRAGMA table_info(users)').all() as any[]).map(column => column.name);
      for (const column of ['ai_mode_max', 'totp_last_step']) assert.ok(userColumns.includes(column), column);
    } finally { migrated.close(); }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
