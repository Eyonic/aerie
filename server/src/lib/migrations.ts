import crypto from 'node:crypto';
import { durableScheduleSchema } from './durable-schedule.js';

export interface MigrationDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): { all(...params: any[]): any[]; get(...params: any[]): any; run(...params: any[]): any };
  transaction<T extends (...args: any[]) => any>(operation: T): T;
}

export interface DatabaseMigration {
  version: number;
  name: string;
  fingerprint: string;
  up(database: MigrationDatabase): void;
}

function checksum(migration: DatabaseMigration): string {
  return crypto.createHash('sha256')
    .update(`${migration.version}\n${migration.name}\n${migration.fingerprint}`)
    .digest('hex');
}

function addColumn(database: MigrationDatabase, table: string, column: string, definition: string) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item: any) => item.name === column)) {
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

const commonReadIndexes = `
CREATE INDEX IF NOT EXISTS idx_users_active_role ON users(disabled_at,role,id);
CREATE INDEX IF NOT EXISTS idx_trash_user_deleted ON trash(user_id,deleted_at DESC);
CREATE INDEX IF NOT EXISTS idx_shares_user_created ON shares(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_versions_user_path_created ON versions(user_id,path,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_user_status_created ON jobs(user_id,status,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(type,status,created_at);
CREATE INDEX IF NOT EXISTS idx_generated_images_user_created ON generated_images(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_generated_images_workflow ON generated_images(user_id,workflow,created_at);
CREATE INDEX IF NOT EXISTS idx_generated_music_user_created ON generated_music(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_generated_music_queue ON generated_music(status,created_at);
CREATE INDEX IF NOT EXISTS idx_audit_user_ts ON audit(user_id,ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts DESC);
CREATE INDEX IF NOT EXISTS idx_devices_user_seen ON devices(user_id,last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_ts ON notifications(user_id,ts DESC);
CREATE INDEX IF NOT EXISTS idx_subtitles_creator_created ON subtitles(created_by,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_play_history_user_last ON play_history(user_id,last_ts DESC);
`;

export const AERIE_MIGRATIONS: DatabaseMigration[] = [
  {
    version: 1,
    name: 'baseline-security-storage-and-durable-scheduler',
    fingerprint: [
      'users:totp_secret,totp_pending_secret,totp_enabled,totp_recovery_codes,features,storage_id,disabled_at,avatar_version',
      'jobs:payload',
      'upload_sessions:reservation_id',
      'storage_reservations:physical_bytes',
      'scheduled_tasks:v1',
      'common-read-indexes:v1',
    ].join('|'),
    up(database) {
      addColumn(database, 'users', 'totp_secret', 'TEXT');
      addColumn(database, 'users', 'totp_pending_secret', 'TEXT');
      addColumn(database, 'users', 'totp_enabled', 'INTEGER NOT NULL DEFAULT 0');
      addColumn(database, 'users', 'totp_recovery_codes', "TEXT NOT NULL DEFAULT '[]'");
      addColumn(database, 'users', 'features', "TEXT NOT NULL DEFAULT '{}'");
      addColumn(database, 'users', 'storage_id', 'TEXT');
      addColumn(database, 'users', 'disabled_at', 'TEXT');
      addColumn(database, 'users', 'avatar_version', 'INTEGER NOT NULL DEFAULT 0');
      addColumn(database, 'jobs', 'payload', 'TEXT');
      addColumn(database, 'upload_sessions', 'reservation_id', 'TEXT');
      addColumn(database, 'storage_reservations', 'physical_bytes', 'INTEGER');
      database.exec(durableScheduleSchema);
      database.exec(commonReadIndexes);
    },
  },
  {
    version: 2,
    name: 'household-shared-spaces',
    fingerprint: [
      'account_shares:v1',
      'permission:viewer|editor',
      'soft-revocation:v1',
      'active-owner-recipient-root-unique:v1',
      'recipient-owner-active-indexes:v1',
    ].join('|'),
    up(database) {
      // Account-to-account grants are intentionally separate from the public
      // `shares` capability table.  Public links remain anonymous, read-only
      // capabilities; household grants always have an authenticated recipient.
      database.exec(`
        CREATE TABLE IF NOT EXISTS account_shares (
          id TEXT PRIMARY KEY,
          owner_user_id INTEGER NOT NULL,
          recipient_user_id INTEGER NOT NULL,
          root_path TEXT NOT NULL,
          permission TEXT NOT NULL CHECK(permission IN ('viewer','editor')),
          created_by_user_id INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          revoked_at TEXT,
          FOREIGN KEY(owner_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY(recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY(created_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
          CHECK(owner_user_id <> recipient_user_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_account_shares_active_unique
          ON account_shares(owner_user_id,recipient_user_id,root_path)
          WHERE revoked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_account_shares_recipient_active
          ON account_shares(recipient_user_id,revoked_at,created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_account_shares_owner_active
          ON account_shares(owner_user_id,revoked_at,created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_account_shares_owner_path
          ON account_shares(owner_user_id,root_path,revoked_at);
      `);
    },
  },
  {
    version: 3,
    name: 'bounded-content-search-index',
    fingerprint: [
      'content_search_entries:generation-v1',
      'content_search_state:active-generation-v1',
      'content_search_fts:name|path|body',
      'content-search-user-generation-indexes:v1',
    ].join('|'),
    up(database) {
      // Content reconciliation writes a new generation while queries continue
      // to use the last complete one. Switching the active generation and
      // pruning its predecessor happen in one transaction, so an interrupted
      // scan can never replace a usable index with a partial result.
      database.exec(`
        CREATE TABLE IF NOT EXISTS content_search_entries (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          scan_id TEXT NOT NULL,
          path TEXT NOT NULL,
          parent TEXT NOT NULL,
          name TEXT NOT NULL,
          extension TEXT NOT NULL,
          kind TEXT NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          body TEXT NOT NULL,
          body_truncated INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
          UNIQUE(user_id,scan_id,path)
        );
        CREATE INDEX IF NOT EXISTS idx_content_search_generation
          ON content_search_entries(user_id,scan_id,path);
        CREATE INDEX IF NOT EXISTS idx_content_search_filter
          ON content_search_entries(user_id,scan_id,kind,mtime_ms DESC,path);

        CREATE TABLE IF NOT EXISTS content_search_state (
          user_id INTEGER PRIMARY KEY,
          active_scan_id TEXT,
          last_started_ms REAL NOT NULL DEFAULT 0,
          last_completed_ms REAL NOT NULL DEFAULT 0,
          invalidated_at_ms REAL NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'idle',
          last_error TEXT,
          indexed_count INTEGER NOT NULL DEFAULT 0,
          skipped_count INTEGER NOT NULL DEFAULT 0,
          truncated_count INTEGER NOT NULL DEFAULT 0,
          indexed_chars INTEGER NOT NULL DEFAULT 0,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS content_search_fts USING fts5(
          name,
          path,
          body,
          content='content_search_entries',
          content_rowid='id',
          tokenize='unicode61 remove_diacritics 2'
        );
        CREATE TRIGGER IF NOT EXISTS content_search_fts_insert
        AFTER INSERT ON content_search_entries BEGIN
          INSERT INTO content_search_fts(rowid,name,path,body)
            VALUES (new.id,new.name,new.path,new.body);
        END;
        CREATE TRIGGER IF NOT EXISTS content_search_fts_delete
        AFTER DELETE ON content_search_entries BEGIN
          INSERT INTO content_search_fts(content_search_fts,rowid,name,path,body)
            VALUES ('delete',old.id,old.name,old.path,old.body);
        END;
        CREATE TRIGGER IF NOT EXISTS content_search_fts_update
        AFTER UPDATE OF name,path,body ON content_search_entries BEGIN
          INSERT INTO content_search_fts(content_search_fts,rowid,name,path,body)
            VALUES ('delete',old.id,old.name,old.path,old.body);
          INSERT INTO content_search_fts(rowid,name,path,body)
            VALUES (new.id,new.name,new.path,new.body);
        END;
      `);
    },
  },
  {
    version: 4,
    name: 'photo-albums-and-favourites',
    fingerprint: [
      'photo_index:favorite-v1',
      'photo_albums:v1',
      'photo_album_items:v1',
      'album-owner-and-photo-integrity:v1',
    ].join('|'),
    up(database) {
      addColumn(database, 'photo_index', 'favorite', 'INTEGER NOT NULL DEFAULT 0');
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_photo_favorites
          ON photo_index(user_id,favorite,taken_at DESC,rel_path);

        CREATE TABLE IF NOT EXISTS photo_albums (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          cover_path TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,
          UNIQUE(id,user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_photo_albums_user_updated
          ON photo_albums(user_id,updated_at DESC,name);

        CREATE TABLE IF NOT EXISTS photo_album_items (
          album_id TEXT NOT NULL,
          user_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          added_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY(album_id,rel_path),
          FOREIGN KEY(album_id,user_id) REFERENCES photo_albums(id,user_id) ON DELETE CASCADE,
          FOREIGN KEY(user_id,rel_path) REFERENCES photo_index(user_id,rel_path) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_photo_album_items_photo
          ON photo_album_items(user_id,rel_path,album_id);
      `);
    },
  },
  {
    version: 5,
    name: 'one-time-household-invitations',
    fingerprint: [
      'user_invites:v1',
      'sha256-token-only:v1',
      'expiry-revocation-single-use:v1',
      'preset-role-quota-ai-features:v1',
    ].join('|'),
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS user_invites (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          created_by_user_id INTEGER NOT NULL,
          display_name TEXT NOT NULL DEFAULT '',
          email TEXT,
          role TEXT NOT NULL CHECK(role IN ('admin','user')),
          storage_quota_bytes INTEGER,
          ai_mode TEXT NOT NULL,
          features TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL,
          used_at TEXT,
          used_by_user_id INTEGER,
          revoked_at TEXT,
          FOREIGN KEY(created_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY(used_by_user_id) REFERENCES users(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_user_invites_active
          ON user_invites(revoked_at,used_at,expires_at,created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_user_invites_creator
          ON user_invites(created_by_user_id,created_at DESC);
      `);
    },
  },
  {
    version: 6,
    name: 'private-household-photo-album-sharing',
    fingerprint: [
      'photo_album_shares:v1',
      'authenticated-recipient-view-only:v1',
      'soft-revocation:v1',
      'owner-album-recipient-active-unique:v1',
    ].join('|'),
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS photo_album_shares (
          id TEXT PRIMARY KEY,
          album_id TEXT NOT NULL,
          owner_user_id INTEGER NOT NULL,
          recipient_user_id INTEGER NOT NULL,
          created_by_user_id INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          revoked_at TEXT,
          FOREIGN KEY(album_id,owner_user_id) REFERENCES photo_albums(id,user_id) ON DELETE CASCADE,
          FOREIGN KEY(recipient_user_id) REFERENCES users(id) ON DELETE CASCADE,
          FOREIGN KEY(created_by_user_id) REFERENCES users(id) ON DELETE CASCADE,
          CHECK(owner_user_id <> recipient_user_id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_photo_album_shares_active_unique
          ON photo_album_shares(album_id,owner_user_id,recipient_user_id) WHERE revoked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_photo_album_shares_recipient
          ON photo_album_shares(recipient_user_id,revoked_at,created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_photo_album_shares_owner
          ON photo_album_shares(owner_user_id,album_id,revoked_at,created_at DESC);
      `);
    },
  },
  {
    version: 7,
    name: 'trusted-device-fabric-and-time-machine',
    fingerprint: [
      'trusted-devices:v1',
      'device-pairings-challenges-sessions:v1',
      'device-presence-messages-mesh-tickets:v1',
      'time-machine-immutable-snapshots-retention-tasks:v1',
      'adopt-existing-import-time-tables-without-rewrite:v1',
      'audit-action-target-index:v1',
    ].join('|'),
    up(database) {
      // These definitions deliberately match the feature-owned bootstrap SQL
      // shipped before migration 7. CREATE IF NOT EXISTS adopts those tables
      // and their rows in place; it does not rebuild or rewrite user data.
      database.exec(`
        CREATE INDEX IF NOT EXISTS idx_audit_action_target ON audit(action,target);

        CREATE TABLE IF NOT EXISTS trusted_devices (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          public_key TEXT NOT NULL,
          public_key_fingerprint TEXT NOT NULL,
          key_algorithm TEXT NOT NULL,
          capabilities TEXT NOT NULL DEFAULT '[]',
          paired_by_session_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_seen TEXT NOT NULL DEFAULT (datetime('now')),
          revoked_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_trusted_devices_active_key
          ON trusted_devices(user_id, public_key_fingerprint) WHERE revoked_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_trusted_devices_user
          ON trusted_devices(user_id, last_seen DESC);

        CREATE TABLE IF NOT EXISTS device_pairings (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          code_digest TEXT NOT NULL UNIQUE,
          requested_name TEXT NOT NULL,
          requested_type TEXT NOT NULL,
          requested_capabilities TEXT NOT NULL DEFAULT '[]',
          device_id TEXT,
          device_name TEXT,
          device_type TEXT,
          public_key TEXT,
          public_key_fingerprint TEXT,
          key_algorithm TEXT,
          capabilities TEXT,
          paired_by_session_id TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL,
          claimed_at TEXT,
          completed_at TEXT,
          cancelled_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_device_pairings_user
          ON device_pairings(user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS device_challenges (
          id TEXT PRIMARY KEY,
          device_id TEXT NOT NULL,
          pairing_id TEXT,
          purpose TEXT NOT NULL CHECK (purpose IN ('pair','authenticate')),
          nonce TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL,
          consumed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_device_challenges_device
          ON device_challenges(device_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS device_session_links (
          session_id TEXT PRIMARY KEY REFERENCES auth_sessions(id) ON DELETE CASCADE,
          device_id TEXT NOT NULL REFERENCES trusted_devices(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_device_session_links_device
          ON device_session_links(device_id);

        CREATE TABLE IF NOT EXISTS device_presence (
          device_id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id TEXT,
          name TEXT NOT NULL,
          type TEXT NOT NULL,
          capabilities TEXT NOT NULL DEFAULT '[]',
          activity TEXT,
          mesh_endpoints TEXT NOT NULL DEFAULT '[]',
          last_seen TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_device_presence_user ON device_presence(user_id,last_seen DESC);

        CREATE TABLE IF NOT EXISTS device_messages (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          source_device_id TEXT NOT NULL,
          target_device_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL,
          delivered_at TEXT,
          acknowledged_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_device_messages_target
          ON device_messages(user_id,target_device_id,acknowledged_at,created_at);

        CREATE TABLE IF NOT EXISTS mesh_tickets (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          source_device_id TEXT NOT NULL,
          target_device_id TEXT NOT NULL,
          resource TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS time_machine_snapshots (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          label TEXT,
          manifest_path TEXT NOT NULL UNIQUE,
          manifest_hash TEXT NOT NULL,
          entry_count INTEGER NOT NULL,
          file_count INTEGER NOT NULL,
          total_bytes INTEGER NOT NULL,
          warning_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_time_machine_snapshots_user_created
          ON time_machine_snapshots(user_id, created_at DESC);
        CREATE TRIGGER IF NOT EXISTS time_machine_snapshots_no_update
        BEFORE UPDATE ON time_machine_snapshots
        BEGIN
          SELECT RAISE(ABORT, 'time_machine_snapshots_are_immutable');
        END;

        CREATE TABLE IF NOT EXISTS time_machine_retention (
          user_id INTEGER PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 1,
          interval_hours INTEGER NOT NULL DEFAULT 24,
          hourly_hours INTEGER NOT NULL DEFAULT 48,
          daily_days INTEGER NOT NULL DEFAULT 30,
          weekly_weeks INTEGER NOT NULL DEFAULT 12,
          monthly_months INTEGER NOT NULL DEFAULT 12,
          minimum_snapshots INTEGER NOT NULL DEFAULT 3,
          maximum_bytes INTEGER,
          last_snapshot_at TEXT
        );

        CREATE TABLE IF NOT EXISTS time_machine_tasks (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'queued',
          label TEXT,
          current_path TEXT,
          processed_files INTEGER NOT NULL DEFAULT 0,
          processed_bytes INTEGER NOT NULL DEFAULT 0,
          snapshot_id TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          started_at TEXT,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_time_machine_tasks_user_created
          ON time_machine_tasks(user_id, created_at DESC);
      `);
    },
  },
  {
    version: 8,
    name: 'removable-stereo-renditions',
    fingerprint: [
      'stereo_renditions:v1',
      'kind:preview|full',
      'one-rendition-per-user-item-kind:v1',
      'creator-item-index:v1',
    ].join('|'),
    up(database) {
      database.exec(`
        CREATE TABLE IF NOT EXISTS stereo_renditions (
          id TEXT PRIMARY KEY,
          item_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('preview','full')),
          filename TEXT NOT NULL UNIQUE,
          profile TEXT NOT NULL,
          start_sec REAL NOT NULL DEFAULT 0,
          duration_sec REAL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          UNIQUE(item_id,created_by,kind)
        );
        CREATE INDEX IF NOT EXISTS idx_stereo_renditions_creator_item
          ON stereo_renditions(created_by,item_id,created_at DESC);
      `);
    },
  },
  {
    version: 9,
    name: 'recoverable-jobs-and-subtitle-segments',
    fingerprint: 'jobs:acknowledged_at|subtitle_segments:job-key-transcript-language:v1',
    up(database) {
      addColumn(database, 'jobs', 'acknowledged_at', 'TEXT');
      database.exec(`CREATE TABLE IF NOT EXISTS subtitle_segments (
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        segment_key TEXT NOT NULL,
        transcript TEXT NOT NULL,
        language TEXT,
        PRIMARY KEY(job_id,segment_key)
      )`);
    },
  },
  {
    version: 10,
    name: 'admin-ai-ceiling-and-totp-replay-guard',
    fingerprint: 'users:ai_mode_max,totp_last_step',
    up(database) {
      // NULL ceiling = accounts that predate the ceiling keep their current freedom
      // until an administrator next sets an AI mode for them.
      addColumn(database, 'users', 'ai_mode_max', 'TEXT');
      addColumn(database, 'users', 'totp_last_step', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    version: 11,
    name: 'media-favorites',
    fingerprint: 'media_favorites:user-item-type:v1',
    up(database) {
      // Jellyfin is one shared household account, so "My list" is Aerie-owned
      // per-user state exactly like playback_progress.
      database.exec(`
        CREATE TABLE IF NOT EXISTS media_favorites (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('Movie','Series')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (user_id, item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_media_favorites_user ON media_favorites(user_id, created_at DESC);
      `);
    },
  },
  {
    version: 12,
    name: 'steprace-days-and-device-tokens',
    fingerprint: 'step_days:user-day:v1;step_tokens:sha256:v1',
    up(database) {
      // One replaceable daily aggregate per user; the monthly race is computed
      // from these rows, so a "reset" never deletes anything. Device tokens are
      // stored only as SHA-256 and authenticate nothing outside /api/steps.
      database.exec(`
        CREATE TABLE IF NOT EXISTS step_days (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
          steps INTEGER NOT NULL CHECK(steps >= 0),
          source TEXT NOT NULL DEFAULT 'health-connect',
          device TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (user_id, day)
        );
        CREATE INDEX IF NOT EXISTS idx_step_days_day ON step_days(day);
        CREATE TABLE IF NOT EXISTS step_tokens (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          device_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_step_tokens_user ON step_tokens(user_id, revoked_at);
      `);
    },
  },
  {
    version: 13,
    name: 'steprace-v2-game-social',
    fingerprint: 'step_days:+distance,calories,active,hours,goal;profiles;events-ledger:unique-user-kind-ref;quests;achievements;items;chests;gifts;moments;chat;nudges;ai_quests:v1',
    up(database) {
      // Existing day rows keep NULL goal (= the v1 10k goal they were walked under).
      addColumn(database, 'step_days', 'distance_m', 'INTEGER');
      addColumn(database, 'step_days', 'calories', 'INTEGER');
      addColumn(database, 'step_days', 'active_min', 'INTEGER');
      addColumn(database, 'step_days', 'hours', 'TEXT');
      addColumn(database, 'step_days', 'goal', 'INTEGER');
      // XP and coins are never stored as balances: they are SUMs over step_events,
      // whose UNIQUE(user,kind,ref) makes every grant idempotent under recomputation.
      database.exec(`
        CREATE TABLE IF NOT EXISTS step_profiles (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          tier TEXT CHECK(tier IN ('beginner','medium','expert')),
          sex TEXT CHECK(sex IN ('male','female')),
          height_cm INTEGER, weight_kg INTEGER, birth_year INTEGER, daily_goal INTEGER,
          onboarded INTEGER NOT NULL DEFAULT 0,
          equipped_frame TEXT, equipped_trail TEXT, equipped_emote TEXT, equipped_theme TEXT,
          announced_level INTEGER NOT NULL DEFAULT 1,
          chat_last_read_id INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS step_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL, ref TEXT NOT NULL,
          xp INTEGER NOT NULL DEFAULT 0, coins INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          UNIQUE (user_id, kind, ref)
        );
        CREATE TABLE IF NOT EXISTS step_quests (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          period TEXT NOT NULL CHECK(period IN ('day','week')),
          period_key TEXT NOT NULL, slot INTEGER NOT NULL,
          grp TEXT NOT NULL CHECK(grp IN ('daily','fitness','weekly')),
          kind TEXT NOT NULL, code TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, icon TEXT NOT NULL,
          target INTEGER NOT NULL, unit TEXT NOT NULL, xp INTEGER NOT NULL, coins INTEGER NOT NULL,
          self_report INTEGER NOT NULL DEFAULT 0, ai INTEGER NOT NULL DEFAULT 0,
          progress INTEGER NOT NULL DEFAULT 0, completed_at TEXT, claimed_at TEXT, created_at TEXT NOT NULL,
          UNIQUE (user_id, period, period_key, slot)
        );
        CREATE TABLE IF NOT EXISTS step_achievements (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          code TEXT NOT NULL, unlocked_at TEXT NOT NULL,
          PRIMARY KEY (user_id, code)
        );
        CREATE TABLE IF NOT EXISTS step_items (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          code TEXT NOT NULL, source TEXT NOT NULL, acquired_at TEXT NOT NULL,
          PRIMARY KEY (user_id, code)
        );
        CREATE TABLE IF NOT EXISTS step_chests (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          day TEXT NOT NULL, coins INTEGER NOT NULL, xp INTEGER NOT NULL, item_code TEXT, opened_at TEXT NOT NULL,
          PRIMARY KEY (user_id, day)
        );
        CREATE TABLE IF NOT EXISTS step_gifts (
          id TEXT PRIMARY KEY,
          from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          to_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK(kind IN ('coins','item','cheer')),
          amount INTEGER, item_code TEXT, message TEXT, day TEXT NOT NULL,
          created_at TEXT NOT NULL, opened_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_step_gifts_to ON step_gifts(to_user_id, opened_at);
        CREATE INDEX IF NOT EXISTS idx_step_gifts_from ON step_gifts(from_user_id, day);
        CREATE TABLE IF NOT EXISTS step_moments (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          caption TEXT, sticker_kind TEXT, sticker_value INTEGER, day TEXT NOT NULL,
          created_at TEXT NOT NULL, expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_step_moments_expiry ON step_moments(expires_at);
        CREATE TABLE IF NOT EXISTS step_moment_views (
          moment_id TEXT NOT NULL REFERENCES step_moments(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          viewed_at TEXT NOT NULL,
          PRIMARY KEY (moment_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS step_moment_reactions (
          moment_id TEXT NOT NULL REFERENCES step_moments(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          emoji TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (moment_id, user_id, emoji)
        );
        CREATE TABLE IF NOT EXISTS step_chat (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK(kind IN ('text','image','system')),
          user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          subject_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          text TEXT, has_image INTEGER NOT NULL DEFAULT 0, meta TEXT,
          dedup_key TEXT UNIQUE, created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_step_chat_user_time ON step_chat(user_id, created_at);
        CREATE TABLE IF NOT EXISTS step_chat_reactions (
          message_id INTEGER NOT NULL REFERENCES step_chat(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          emoji TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (message_id, user_id, emoji)
        );
        CREATE TABLE IF NOT EXISTS step_nudges (
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          day TEXT NOT NULL, nudge TEXT NOT NULL, created_ms INTEGER NOT NULL,
          PRIMARY KEY (user_id, day, nudge)
        );
        CREATE TABLE IF NOT EXISTS step_ai_quests (
          period_key TEXT NOT NULL, tier TEXT NOT NULL, sex TEXT NOT NULL, kind TEXT NOT NULL,
          payload TEXT NOT NULL, created_at TEXT NOT NULL,
          PRIMARY KEY (period_key, tier, sex, kind)
        );
      `);
    },
  },
  {
    version: 14,
    name: 'audiobook-catalog',
    fingerprint: 'abb_books:slug-or-hash-id,info_hash,trackers,hash_tries,title_key,first/last_seen;abb_book_categories:v1',
    up(database) {
      // Aerie's own copy of AudioBook Bay listings (feed + search + the seeker
      // index), so browsing, category sorting and requests keep working when
      // the site is down. Rows are only ever added or refreshed, never pruned.
      database.exec(`
        CREATE TABLE IF NOT EXISTS abb_books (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL, title_key TEXT NOT NULL,
          author TEXT, narrator TEXT, cover_url TEXT, language TEXT,
          format TEXT, bitrate TEXT, size TEXT, summary TEXT,
          posted_at TEXT, info_hash TEXT, trackers TEXT, hash_tries INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS abb_books_posted ON abb_books(posted_at DESC);
        CREATE INDEX IF NOT EXISTS abb_books_hash ON abb_books(info_hash);
        CREATE INDEX IF NOT EXISTS abb_books_title ON abb_books(title_key);
        CREATE TABLE IF NOT EXISTS abb_book_categories (
          book_id TEXT NOT NULL REFERENCES abb_books(id) ON DELETE CASCADE,
          category TEXT NOT NULL,
          PRIMARY KEY (book_id, category)
        );
        CREATE INDEX IF NOT EXISTS abb_book_categories_cat ON abb_book_categories(category);
      `);
    },
  },
  {
    version: 15,
    name: 'media-cache',
    fingerprint: 'media_cache:key,value,updated_at:v1',
    up(database) {
      // Aerie's own copy of Jellyfin answers (library pages, recently added,
      // resume items): pages read it instantly, Jellyfin only refreshes it.
      database.exec(`
        CREATE TABLE IF NOT EXISTS media_cache (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS media_cache_updated ON media_cache(updated_at);
      `);
    },
  },
  {
    version: 16,
    name: 'photo-ai-search-faces-videos',
    fingerprint: 'photo_ai_users;photo_ai:clip-blob,faces_model,attempts;photo_people;photo_faces:bbox,embedding,person;photo_videos:v1',
    up(database) {
      // Photos content search + face grouping (services/photo-ai.ts) and phone
      // videos in the timeline. Everything is per account; vectors and faces
      // follow their photo_index row (cascade), so deleting a photo drops them.
      database.exec(`
        CREATE TABLE IF NOT EXISTS photo_ai_users (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          search_enabled INTEGER NOT NULL DEFAULT 1,
          faces_enabled INTEGER NOT NULL DEFAULT 0,
          faces_prompt_dismissed INTEGER NOT NULL DEFAULT 0,
          faces_dirty INTEGER NOT NULL DEFAULT 0,
          cluster_cursor INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS photo_ai (
          user_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          src_mtime INTEGER NOT NULL DEFAULT 0,
          src_size INTEGER NOT NULL DEFAULT 0,
          clip_model TEXT,
          clip BLOB,
          faces_model TEXT,
          face_count INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0,
          error TEXT,
          next_try_at INTEGER NOT NULL DEFAULT 0,
          indexed_at TEXT,
          PRIMARY KEY(user_id, rel_path),
          FOREIGN KEY(user_id, rel_path) REFERENCES photo_index(user_id, rel_path) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_photo_ai_clip ON photo_ai(user_id, clip_model);
        CREATE TABLE IF NOT EXISTS photo_people (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL DEFAULT '',
          hidden INTEGER NOT NULL DEFAULT 0,
          cover_face_id INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_photo_people_user ON photo_people(user_id, hidden, name);
        CREATE TABLE IF NOT EXISTS photo_faces (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          x1 REAL NOT NULL, y1 REAL NOT NULL, x2 REAL NOT NULL, y2 REAL NOT NULL,
          score REAL NOT NULL DEFAULT 0,
          quality REAL NOT NULL DEFAULT 0,
          model TEXT NOT NULL,
          embedding BLOB NOT NULL,
          person_id TEXT REFERENCES photo_people(id) ON DELETE SET NULL,
          assigned_by TEXT NOT NULL DEFAULT 'auto',
          rejected_person_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY(user_id, rel_path) REFERENCES photo_index(user_id, rel_path) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_photo_faces_photo ON photo_faces(user_id, rel_path);
        CREATE INDEX IF NOT EXISTS idx_photo_faces_person ON photo_faces(user_id, person_id);
        CREATE TABLE IF NOT EXISTS photo_videos (
          user_id INTEGER NOT NULL,
          rel_path TEXT NOT NULL,
          taken_at TEXT,
          width INTEGER, height INTEGER,
          duration REAL,
          size INTEGER NOT NULL DEFAULT 0,
          mtime INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(user_id, rel_path)
        );
        CREATE INDEX IF NOT EXISTS idx_photo_videos_taken ON photo_videos(user_id, taken_at DESC);
      `);
    },
  },
  {
    version: 17,
    name: 'push-notifications',
    fingerprint: 'notifications.category;notification_prefs;push_devices;push_outbox;push_items:v1',
    up(database) {
      // Off-app notifications (services/push.ts): per-user policy prefs, the
      // devices that receive pushes (Android poller, desktop app, Web Push
      // browsers), the policy outbox and the delivered, coalesced items that
      // devices fetch by cursor. The in-app bell keeps using `notifications`.
      addColumn(database, 'notifications', 'category', 'TEXT');
      database.exec(`
        CREATE TABLE IF NOT EXISTS notification_prefs (
          user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
          prefs TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS push_devices (
          id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          name TEXT NOT NULL,
          endpoint TEXT, p256dh TEXT, auth TEXT,
          floor_seq INTEGER NOT NULL DEFAULT 0,
          cursor INTEGER NOT NULL DEFAULT 0,
          failures INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS push_devices_user ON push_devices(user_id);
        CREATE UNIQUE INDEX IF NOT EXISTS push_devices_endpoint ON push_devices(endpoint) WHERE endpoint IS NOT NULL;
        CREATE TABLE IF NOT EXISTS push_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          notification_id TEXT,
          category TEXT NOT NULL,
          title TEXT NOT NULL, body TEXT, link TEXT,
          created_ms INTEGER NOT NULL,
          due_ms INTEGER NOT NULL,
          held INTEGER NOT NULL DEFAULT 0,
          state TEXT NOT NULL DEFAULT 'pending',
          reason TEXT,
          push_seq INTEGER
        );
        CREATE INDEX IF NOT EXISTS push_outbox_due ON push_outbox(state, due_ms);
        CREATE INDEX IF NOT EXISTS push_outbox_user ON push_outbox(user_id, created_ms);
        CREATE TABLE IF NOT EXISTS push_items (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          category TEXT NOT NULL,
          title TEXT NOT NULL, body TEXT, link TEXT,
          count INTEGER NOT NULL DEFAULT 1,
          kind TEXT NOT NULL DEFAULT 'single',
          counts_toward_cap INTEGER NOT NULL DEFAULT 1,
          created_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS push_items_user ON push_items(user_id, seq);
      `);
    },
  },
  {
    version: 18,
    name: 'library-book-identity',
    fingerprint: 'library_books:key,unit,asin,score,transcript,candidates:v1',
    up(database) {
      // What each audiobook on the share really is (services/book-identify.ts):
      // one row per book — a single-book folder, or one file of a folder that
      // holds a whole series — matched against Audible's catalogue, with the
      // first minutes transcribed when the names alone are not convincing.
      database.exec(`
        CREATE TABLE IF NOT EXISTS library_books (
          key TEXT PRIMARY KEY,
          abs_item_id TEXT,
          name_hint TEXT NOT NULL,
          fingerprint TEXT NOT NULL,
          duration_sec REAL,
          transcript TEXT, transcribed_at INTEGER,
          asin TEXT, title TEXT, author TEXT, narrator TEXT, series TEXT, series_n REAL, language TEXT, runtime_min INTEGER,
          score INTEGER, candidates TEXT,
          checked_at INTEGER, tries INTEGER NOT NULL DEFAULT 0,
          seen_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS library_books_score ON library_books(score);
        CREATE INDEX IF NOT EXISTS library_books_checked ON library_books(checked_at);
      `);
    },
  },
  {
    version: 19,
    name: 'library-book-method',
    fingerprint: 'library_books:method,evidence,deep_at:v1',
    up(database) {
      // How a book was identified: 'audible' (a catalogue product matched) or
      // 'name' (the file name's book, confirmed to exist by Audible's series or
      // another catalogue), 'ai' (suggested from the names/intro, then confirmed).
      // deep_at: when minutes 5-15 were transcribed for a book still unknown.
      database.exec(`ALTER TABLE library_books ADD COLUMN method TEXT;
        ALTER TABLE library_books ADD COLUMN evidence TEXT;
        ALTER TABLE library_books ADD COLUMN deep_at INTEGER;
        UPDATE library_books SET method = 'audible' WHERE score >= 90;`);
    },
  },
  {
    version: 20,
    name: 'library-book-recheck-unknown',
    fingerprint: 'library_books:recheck-none:v1',
    up(database) {
      // 1.22.1 also searches a series by name alone and trusts the narrator announcing
      // the book: books still unknown are checked again now, not in 14 days.
      database.exec(`UPDATE library_books SET method = NULL WHERE method = 'none';`);
    },
  },
];

export function migrateDatabase(
  database: MigrationDatabase,
  migrations: DatabaseMigration[] = AERIE_MIGRATIONS,
): number {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  if (ordered.some((item, index) => item.version !== index + 1)) {
    throw new Error('database_migration_sequence_invalid');
  }
  const latest = ordered.at(-1)?.version || 0;
  const initialVersion = Number((database.prepare('PRAGMA user_version').get() as any)?.user_version || 0);
  if (initialVersion > latest) throw new Error('database_schema_newer_than_server');
  const known = new Map(ordered.map(item => [item.version, item]));
  const applied = database.prepare('SELECT version,name,checksum FROM schema_migrations ORDER BY version').all() as any[];
  for (const row of applied) {
    const migration = known.get(Number(row.version));
    if (!migration) throw new Error('database_schema_newer_than_server');
    if (row.name !== migration.name || row.checksum !== checksum(migration)) {
      throw new Error(`database_migration_checksum_mismatch_${migration.version}`);
    }
  }

  const appliedVersions = new Set(applied.map(row => Number(row.version)));
  for (const migration of ordered) {
    if (appliedVersions.has(migration.version)) continue;
    database.transaction(() => {
      migration.up(database);
      database.prepare('INSERT INTO schema_migrations (version,name,checksum) VALUES (?,?,?)')
        .run(migration.version, migration.name, checksum(migration));
      database.exec(`PRAGMA user_version = ${migration.version}`);
    })();
  }

  const current = Number((database.prepare('PRAGMA user_version').get() as any)?.user_version || 0);
  if (current > latest) throw new Error('database_schema_newer_than_server');
  if (current !== latest) database.exec(`PRAGMA user_version = ${latest}`);
  return latest;
}
