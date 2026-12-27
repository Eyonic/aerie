// In-app integration setup (admin only) — lets the operator configure every
// backend service (Jellyfin, Jellyseerr, Lidarr, ABS, AI engines, server
// addresses) from the UI instead of env vars. Values persist in the
// settings table and take effect IMMEDIATELY (config resolves overrides on
// every read). Env vars remain the fallback, so env-managed installs (e.g.
// the Unraid gen-env flow) keep working with nothing saved here.
import { Router } from 'express';
import { requireAdmin, type AuthedRequest } from '../lib/auth.js';
import { getSetting, setSetting, audit } from '../lib/db.js';
import { setOverride, hasOverride } from '../lib/overrides.js';
import { config, cfgVal } from '../config.js';
import net from 'node:net';
import { isSealed, seal, unseal } from '../services/secrets.js';
import { outboundText, validateOutboundUrl } from '../services/outbound-http.js';
import * as ntfy from '../services/ntfy.js';

const r = Router();
r.use(requireAdmin);

const SETTING_PREFIX = 'integration.';

// Everything the page may manage. `secret: true` = write-only (never echoed
// back; GET only reports whether a value exists).
const FIELDS: { key: string; secret?: boolean }[] = [
  { key: 'JELLYFIN_URL' }, { key: 'JELLYFIN_API_KEY', secret: true },
  { key: 'ABS_URL' }, { key: 'ABS_API_KEY', secret: true },
  { key: 'JELLYSEERR_URL' }, { key: 'JELLYSEERR_API_KEY', secret: true },
  { key: 'LIDARR_URL' }, { key: 'LIDARR_API_KEY', secret: true },
  { key: 'ABB_URL' }, { key: 'BOOKARR_URL' }, { key: 'SEEKER_URL' }, { key: 'BOOKARR_LABEL' }, { key: 'ABB_PROXY_URL' },
  { key: 'OLLAMA_URL' }, { key: 'OLLAMA_MODEL' },
  { key: 'DEEPSEEK_URL' }, { key: 'DEEPSEEK_API_KEY', secret: true }, { key: 'DEEPSEEK_MODEL' },
  { key: 'SD_URL' }, { key: 'ACESTEP_URL' }, { key: 'WHISPER_URL' },
  { key: 'ML_URL' }, { key: 'ML_CLIP_MODEL' },
  { key: 'PUBLIC_URL' }, { key: 'LAN_URL' }, { key: 'TRANSLATE_LANG' },
  { key: 'CAST_SUBNET' }, { key: 'SERVER_HOST' },
  { key: 'NTFY_URL' }, { key: 'NTFY_TOPIC' }, { key: 'NTFY_TOKEN', secret: true },
];
const FIELD_MAP = new Map(FIELDS.map(f => [f.key, f]));

// Only http(s) URLs (or empty) for *_URL fields — a saved value lands in
// server-side fetches, so keep junk and exotic schemes out.
function validValue(key: string, value: string): boolean {
  if (value === '') return true;
  if (value.length > 500) return false;
  if (key === 'NTFY_TOPIC') return /^[A-Za-z0-9_-]{1,64}$/.test(value);
  if (key === 'CAST_SUBNET') return net.isIPv4(value) || net.isIPv4(`${value}.0`);
  if (/_URL$/.test(key)) {
    try { validateOutboundUrl(value); return true; }
    catch { return false; }
  }
  // Keys travel in HTTP headers: a stray space or invisible character from copying would only fail later.
  if (FIELD_MAP.get(key)?.secret) return /^[\x21-\x7e]+$/.test(value);
  return !/[\r\n]/.test(value);
}

// Service paths are appended to these addresses, so a pasted closing slash would give "//path".
function cleanValue(key: string, raw: unknown): string {
  const value = String(raw ?? '').trim();
  return /_URL$/.test(key) ? value.replace(/\/+$/, '') : value;
}

// Current values: non-secret fields echo their effective value + where it came
// from; secrets only report presence.
r.get('/', (_req, res) => {
  const out: Record<string, { value?: string; set: boolean; source: 'app' | 'env' | 'none' }> = {};
  for (const f of FIELDS) {
    const effective = cfgVal(f.key);
    const source = hasOverride(f.key) ? 'app' : (process.env[f.key] ? 'env' : 'none');
    out[f.key] = f.secret
      ? { set: !!effective, source: effective ? source : 'none' }
      : { value: effective, set: !!effective, source: effective ? source : 'none' };
  }
  res.json({ fields: out });
});

// Save: empty string clears the app override (falls back to env).
r.put('/', (req: AuthedRequest, res) => {
  const body = req.body || {};
  const applied: string[] = [];
  for (const [key, raw] of Object.entries(body)) {
    if (!FIELD_MAP.has(key)) return res.status(400).json({ error: `unknown_field:${key}` });
    const value = cleanValue(key, raw);
    if (!validValue(key, value)) return res.status(400).json({ error: `invalid_value:${key}` });
  }
  for (const [key, raw] of Object.entries(body)) {
    const value = cleanValue(key, raw);
    const field = FIELD_MAP.get(key)!;
    setSetting(SETTING_PREFIX + key, field.secret && value ? seal(value, `integration:${key}`) : value);
    setOverride(key, value);
    applied.push(key);
  }
  // A changed AudioBook Bay address/proxy/index is tried right away (loaded lazily:
  // the catalogue is not needed for any other integration).
  if (applied.some(k => ['ABB_URL', 'ABB_PROXY_URL', 'SEEKER_URL'].includes(k))) {
    void import('../services/audiobook-catalog.js').then(c => c.checkSoon()).catch(() => {});
  }
  // Never log values — some are secrets.
  audit(req.user!.id, req.user!.username, 'integrations_updated', applied.join(','));
  res.json({ ok: true, applied });
});

// Connection tests — server-side probes so the browser never needs LAN access
// or API keys. Uses the EFFECTIVE config (override > env), i.e. "test what
// would actually be used right now".
type Probe = { ok: boolean; detail: string };
const NO_ADDRESS: Probe = { ok: false, detail: 'No address saved yet' };
const NO_KEY: Probe = { ok: false, detail: 'No API key saved yet' };
const NOT_THIS: Probe = { ok: false, detail: 'Something answers here, but it is not this service. Check the address and port' };

const base = (url: string) => url.replace(/\/+$/, '');

const TESTS: Record<string, () => Promise<Probe>> = {
  jellyfin: () => probeJson(config.jellyfin.url, `/System/Info?api_key=${encodeURIComponent(config.jellyfin.apiKey)}`,
    d => `Jellyfin ${d.Version || ''} — "${d.ServerName || 'ok'}"`, { key: config.jellyfin.apiKey }),
  abs: () => probeJson(config.audiobookshelf.url, '/api/libraries',
    d => count((d.libraries || []).length, 'library', 'libraries'),
    { key: config.audiobookshelf.apiKey, headers: { Authorization: `Bearer ${config.audiobookshelf.apiKey}` } }),
  // /status answers without a key, so the key itself is checked with /auth/me.
  jellyseerr: async () => {
    const { url, apiKey: key } = config.jellyseerr;
    const up = await probeJson(url, '/api/v1/status', d => `Jellyseerr ${d.version || 'ok'}`, { key });
    if (!up.ok) return up;
    return probeJson(url, '/api/v1/auth/me', () => up.detail, { key, headers: { 'X-Api-Key': key } });
  },
  lidarr: () => probeJson(config.lidarr.url, '/api/v1/system/status',
    d => `Lidarr ${d.version || 'ok'}`, { key: config.lidarr.apiKey, headers: { 'X-Api-Key': config.lidarr.apiKey } }),
  bookarr: () => probeJson(config.audiobookbay.bookarrUrl, '/health/db',
    d => `bookarr ${d.database || 'ok'}`),
  ollama: () => probeJson(config.ollama.url, '/api/tags',
    d => `${count((d.models || []).length, 'model')} available`),
  deepseek: () => probeJson(config.deepseek.url, '/models',
    d => count((d.data || []).length, 'model'),
    { key: config.deepseek.apiKey, headers: { Authorization: `Bearer ${config.deepseek.apiKey}` } }),
  comfyui: () => probeJson(config.sd.url, '/system_stats',
    d => `ComfyUI up (${d.devices?.[0]?.name || 'gpu'})`),
  acestep: () => probeText(config.acestep.url, '/health', body => /^\s*</.test(body) ? null : 'Music engine up'),
  whisper: () => tcpProbe(config.whisper.url, 10300, 'Whisper (Wyoming) port open'),
  ml: () => probeText(config.ml.url, '/ping', body => body.trim() === 'pong' ? `Photos ML up (${config.ml.clipModel})` : null),
  // Sends one real (low-priority) test push to the configured topic.
  ntfy: async () => {
    if (!ntfy.configured()) return { ok: false, detail: 'Fill in and save the server and the topic first' };
    try {
      await ntfy.push('Aerie test alert', 'Admin alerts from Aerie will arrive here.', 'info', { throwOnError: true });
      return { ok: true, detail: `Test push sent to "${config.ntfy.topic}"` };
    } catch (e) { return failure(e); }
  },
};

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function statusFailure(status: number): Probe {
  if (status === 401 || status === 403) return { ok: false, detail: 'The server answers, but refuses access. Check the key' };
  if (status === 404) return NOT_THIS;
  return { ok: false, detail: `The server answers with an error (HTTP ${status})` };
}

// Plain words, and only for known codes: a raw error text could carry an address with a key in it.
function failure(e: any): Probe {
  if (e?.upstreamStatus) return statusFailure(e.upstreamStatus);
  switch (e?.code) {
    case 'timeout': return { ok: false, detail: 'No answer in time. Is the service running?' };
    case 'redirect_rejected': return { ok: false, detail: 'This address forwards to another one. Enter that address instead' };
    case 'invalid_url': case 'unsupported_protocol': case 'embedded_credentials':
      return { ok: false, detail: 'This address is not valid' };
    case 'response_too_large': return NOT_THIS;
    default: return { ok: false, detail: 'Cannot be reached. Check the address and whether the service is running' };
  }
}

async function probeText(url: string, path: string, describe: (body: string) => string | null, headers: Record<string, string> = {}): Promise<Probe> {
  if (!/^https?:\/\//i.test(url)) return NO_ADDRESS;
  try {
    const res = await outboundText(base(url) + path, { headers, timeoutMs: 6_000, maxBytes: 1024 * 1024, requireOk: false });
    if (res.status < 200 || res.status >= 300) return statusFailure(res.status);
    const detail = describe(res.body);
    return detail ? { ok: true, detail } : NOT_THIS;
  } catch (e) { return failure(e); }
}

// `key` is given for services that need one: '' means it was never saved.
function probeJson(url: string, path: string, describe: (d: any) => string, opts: { key?: string; headers?: Record<string, string> } = {}): Promise<Probe> {
  if (/^https?:\/\//i.test(url) && opts.key === '') return Promise.resolve(NO_KEY);
  return probeText(url, path, body => {
    let data: any;
    try { data = JSON.parse(body); } catch { return null; }
    return data && typeof data === 'object' ? describe(data) : null;
  }, opts.headers);
}

function tcpProbe(url: string, defaultPort: number, okMsg: string): Promise<Probe> {
  return new Promise(resolve => {
    let host = '', port = defaultPort;
    try { const u = validateOutboundUrl(url); host = u.hostname; port = Number(u.port) || defaultPort; }
    catch { return resolve(NO_ADDRESS); }
    const sock = net.connect({ host, port, timeout: 4000 });
    sock.on('connect', () => { sock.destroy(); resolve({ ok: true, detail: okMsg }); });
    sock.on('error', () => resolve(failure(null)));
    sock.on('timeout', () => { sock.destroy(); resolve(failure({ code: 'timeout' })); });
  });
}

r.post('/test/:service', async (req, res) => {
  // Own keys only: "constructor"/"__proto__" would otherwise resolve to Object.prototype members.
  const t = Object.hasOwn(TESTS, req.params.service) ? TESTS[req.params.service] : undefined;
  if (!t) return res.status(400).json({ error: 'unknown_service' });
  res.json(await t());
});

export default r;

// Called once at startup (from index.ts, after the DB is open) to re-apply
// saved settings into the override store.
export function loadIntegrationOverrides() {
  for (const f of FIELDS) {
    const stored = getSetting(SETTING_PREFIX + f.key, '');
    if (!stored) continue;
    try {
      const value = f.secret ? unseal(stored, `integration:${f.key}`) : stored;
      setOverride(f.key, value);
      if (f.secret && !isSealed(stored)) setSetting(SETTING_PREFIX + f.key, seal(value, `integration:${f.key}`));
    } catch (error: any) {
      console.error(`[integrations] ${f.key} could not be decrypted: ${String(error?.message || error)}`);
    }
  }
}
