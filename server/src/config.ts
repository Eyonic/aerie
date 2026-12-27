// Central config. Every backend integration is OPTIONAL: leave its URL unset
// and the matching feature reports "not configured" in the UI instead of
// breaking. Values resolve live on every read: in-app Integrations settings
// (DB-backed overrides) win over env vars (see the env example in the repo
// root). Boot-level values (port, paths, JWT) stay env-only — they can't
// change without a restart anyway.
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { getOverride } from './lib/overrides.js';

const env = process.env;

// Override-aware lookup used for everything the Integrations page can manage.
export const cfgVal = (key: string, dflt = ''): string =>
  getOverride(key) ?? env[key] ?? dflt;

// JWT secret: use JWT_SECRET when provided; otherwise generate one once and
// persist it under the data dir so sessions survive restarts. Never fall back
// to a well-known string — that would make every unconfigured install forgeable.
function jwtSecret(dataDir: string): string {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  const file = path.join(dataDir, '.jwt-secret');
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    const secret = crypto.randomBytes(32).toString('hex');
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, secret, { mode: 0o600 });
      console.warn('JWT_SECRET not set — generated one and saved it to ' + file);
    } catch {
      console.warn('JWT_SECRET not set and ' + file + ' not writable — sessions reset on restart.');
    }
    return secret;
  }
}

const dataDir = env.DATA_DIR || '/data';

export const config = {
  port: parseInt(env.PORT || '8200', 10),
  // Trust exactly one reverse-proxy hop only when the operator opts in. This
  // keeps client IP/protocol decisions from accepting arbitrary X-Forwarded-*.
  trustProxy: env.TRUST_PROXY === '1' ? 1 : false,
  corsOrigins: (env.CORS_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean),
  jwtSecret: jwtSecret(dataDir),
  // Public HTTPS address of this Aerie server (optional). Shown in UI hints
  // for features that need a secure context (casting, mic, PWA install).
  get publicUrl() { return cfgVal('PUBLIC_URL'); },
  // Secondary/LAN address (optional). Together with publicUrl these are the
  // failover origins the native apps learn from /api/health.
  get lanUrl() { return cfgVal('LAN_URL'); },
  dataDir,
  // 'cloudbox.db' is the legacy (pre-rename) filename — kept so existing
  // installs keep opening their data. Do NOT rename to aerie.db.
  get dbPath() { return path.join(this.dataDir, 'cloudbox.db'); },
  get versionsDir() { return path.join(this.dataDir, 'versions'); },
  get generatedDir() { return path.join(this.dataDir, 'generated'); },
  get subtitlesDir() { return path.join(this.dataDir, 'subtitles'); },
  get stereoDir() { return path.join(this.dataDir, 'stereo'); },
  get stereoEnabled() { return env.AERIE_STEREO_ENABLED === '1'; },
  get stereoPython() { return env.AERIE_STEREO_PYTHON || '/opt/iw3-venv/bin/python'; },
  get thumbsDir() { return path.join(this.dataDir, 'thumbs'); },
  get downloadsDir() { return env.DOWNLOADS_DIR || path.join(this.dataDir, 'downloads'); },

  // Per-user file storage root. Each user gets FILES_ROOT/<immutable storage_id>
  // so renames cannot orphan data and usernames never become path components.
  filesRoot: env.FILES_ROOT || '/files',

  // Shared media library roots (read-mostly, imported into sections)
  mediaRoot: env.MEDIA_ROOT || '/media',
  // The audiobook library's folders as Aerie sees them (for "In library" badges on requests).
  get audiobooksDir() { return cfgVal('AUDIOBOOKS_DIR', '') || path.join(this.mediaRoot, 'Audiobooks'); },

  // Backend services — unset URL = integration disabled.
  jellyfin: {
    get url() { return cfgVal('JELLYFIN_URL'); },
    get apiKey() { return cfgVal('JELLYFIN_API_KEY'); },
  },
  audiobookshelf: {
    get url() { return cfgVal('ABS_URL'); },
    get apiKey() { return cfgVal('ABS_API_KEY'); },
  },
  jellyseerr: {
    get url() { return cfgVal('JELLYSEERR_URL'); },
    get apiKey() { return cfgVal('JELLYSEERR_API_KEY'); },
  },
  lidarr: {
    get url() { return cfgVal('LIDARR_URL'); },
    get apiKey() { return cfgVal('LIDARR_API_KEY'); },
  },
  // Audiobook requests: AudioBook Bay for discovery, bookarr (Deluge) to download.
  audiobookbay: {
    get url() { return cfgVal('ABB_URL', 'https://audiobookbay.lu'); },
    get bookarrUrl() { return cfgVal('BOOKARR_URL'); },
    get seekerUrl() { return cfgVal('SEEKER_URL'); },
    get label() { return cfgVal('BOOKARR_LABEL', 'bookarr'); },
    /** HTTP proxy used when AudioBook Bay cannot be reached directly (e.g. the VPN container's Privoxy). */
    get proxyUrl() { return cfgVal('ABB_PROXY_URL'); },
  },
  ollama: {
    get url() { return cfgVal('OLLAMA_URL'); },
    get model() { return cfgVal('OLLAMA_MODEL', 'llama3.2:latest'); },
  },
  deepseek: {
    get url() { return cfgVal('DEEPSEEK_URL', 'https://api.deepseek.com'); },
    get apiKey() { return cfgVal('DEEPSEEK_API_KEY'); },
    get model() { return cfgVal('DEEPSEEK_MODEL', 'deepseek-chat'); },
    /** Smaller, quicker model for background picks (recommendations, ranking). */
    get fastModel() { return cfgVal('DEEPSEEK_FAST_MODEL', 'deepseek-flash'); },
  },
  sd: {
    // AI image backend (ComfyUI on this port by convention)
    get url() { return cfgVal('SD_URL'); },
  },
  acestep: {
    get url() { return cfgVal('ACESTEP_URL'); },
  },
  whisper: {
    get url() { return cfgVal('WHISPER_URL'); },
  },
  // Photos content search + face grouping: an Immich machine-learning server
  // (deploy/aerie-ml.sh). It has no auth — publish it on the LAN only.
  ml: {
    get url() { return cfgVal('ML_URL'); },
    /** Multilingual CLIP model: understands Dutch and English queries. */
    get clipModel() { return cfgVal('ML_CLIP_MODEL', 'ViT-B-16-SigLIP2__webli'); },
    get faceModel() { return cfgVal('ML_FACE_MODEL', 'buffalo_l'); },
  },
  // Optional off-app admin alerts via ntfy (https://ntfy.sh or self-hosted).
  ntfy: {
    get url() { return cfgVal('NTFY_URL'); },
    get topic() { return cfgVal('NTFY_TOPIC'); },
    get token() { return cfgVal('NTFY_TOKEN'); },
  },
  // Legacy single-target setting, used only to seed accounts that have never
  // saved the newer per-user translation preferences.
  get translateLang() { return cfgVal('TRANSLATE_LANG', ''); },
  // Optional "jellyfinPrefix=ourPrefix,..." map for finding Jellyfin's files on our mount.
  get mediaPathMap() { return cfgVal('MEDIA_PATH_MAP', ''); },
  server: {
    // Legacy LAN IPv4 fallback used to derive the Chromecast discovery /24.
    // This is not the HTTP bind address; Aerie listens according to PORT.
    get host() { return cfgVal('SERVER_HOST') || cfgVal('TOWER_HOST'); },
  },
} as const;

export type Config = typeof config;
