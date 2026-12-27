// Per-user settings (profile, AI mode, preferences).
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import sharp from 'sharp';
import { rowToUser, verifySecondFactor, type AuthedRequest } from '../lib/auth.js';
import { db, audit } from '../lib/db.js';
import { config } from '../config.js';
import crypto from 'node:crypto';
import { aiModeWithin, validateAiMode, validateEmail, validatePassword } from '../lib/validation.js';
import { seal, unseal } from '../services/secrets.js';
import {
  translationCapabilities, translationPreferencesFromSettings, validateTranslationPreferences,
} from '../services/translation-preferences.js';
import { revokeTrustedDevicesForUser } from '../services/device-trust.js';
import { closeStreams } from '../services/events.js';
import { avatarFile, avatarsDir, sendAvatar } from '../services/avatars.js';

const r = Router();

const avatarUpload = multer({ dest: path.join(config.dataDir, 'tmp'), limits: { fileSize: 12 * 1024 * 1024 } });

r.get('/', (req: AuthedRequest, res) => {
  const row = db.prepare('SELECT settings FROM users WHERE id=?').get(req.user!.id) as any;
  let prefs: any = {}; try { prefs = JSON.parse(row?.settings || '{}'); } catch { /* */ }
  prefs.translation = translationPreferencesFromSettings(prefs);
  res.json({ user: req.user, preferences: prefs, translationCapabilities: translationCapabilities(req.user!) });
});

r.patch('/profile', (req: AuthedRequest, res) => {
  const { displayName, email, avatarColor, aiMode } = req.body || {};
  const fields: string[] = []; const vals: any[] = [];
  let selectedAiMode: ReturnType<typeof validateAiMode> | undefined;
  try {
    if (displayName !== undefined) {
      const clean = String(displayName).trim().slice(0, 120);
      if (!clean) throw new Error('display_name_required');
      fields.push('display_name=?'); vals.push(clean);
    }
    if (email !== undefined) { fields.push('email=?'); vals.push(validateEmail(email)); }
    if (avatarColor !== undefined) {
      const color = String(avatarColor);
      if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error('avatar_color_invalid');
      fields.push('avatar_color=?'); vals.push(color.toLowerCase());
    }
    if (aiMode !== undefined) {
      selectedAiMode = validateAiMode(aiMode);
      const ceiling = (db.prepare('SELECT ai_mode_max FROM users WHERE id=?').get(req.user!.id) as any)?.ai_mode_max;
      if (!aiModeWithin(selectedAiMode, ceiling)) return res.status(403).json({ error: 'ai_mode_not_permitted', aiModeMax: ceiling });
      fields.push('ai_mode=?'); vals.push(selectedAiMode);
    }
  } catch (error: any) { return res.status(400).json({ error: error?.message || 'invalid_profile' }); }
  if (fields.length) db.prepare(`UPDATE users SET ${fields.join(',')} WHERE id=?`).run(...vals, req.user!.id);
  if (selectedAiMode === 'local_only' || selectedAiMode === 'disabled') {
    const row = db.prepare('SELECT settings FROM users WHERE id=?').get(req.user!.id) as any;
    let preferences: any = {}; try { preferences = JSON.parse(row?.settings || '{}'); } catch { /* */ }
    if (translationPreferencesFromSettings(preferences).provider === 'external') {
      preferences.translation = { ...translationPreferencesFromSettings(preferences), provider: 'local' };
      db.prepare('UPDATE users SET settings=? WHERE id=?').run(JSON.stringify(preferences), req.user!.id);
    }
  }
  res.json(rowToUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.user!.id)));
});

// Upload a profile picture: re-encoded through sharp (256×256 webp, centre-cropped)
// which also strips EXIF and neutralizes anything that isn't a real image.
function avatarSingle(req: AuthedRequest, res: any, next: any) {
  // Multer failures are the client's fault (too large / wrong field), not a 500.
  avatarUpload.single('file')(req, res, (error: any) => {
    if (!error) return next();
    if (error?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'avatar_too_large', maxBytes: 12 * 1024 * 1024 });
    if (error instanceof multer.MulterError) return res.status(400).json({ error: 'no_file' });
    next(error);
  });
}

r.post('/avatar', avatarSingle, async (req: AuthedRequest, res) => {
  const f = (req as any).file;
  if (!f) return res.status(400).json({ error: 'no_file' });
  const destination = avatarFile(req.user!.id);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.mkdir(avatarsDir, { recursive: true, mode: 0o700 });
    await sharp(f.path, { limitInputPixels: 40_000_000, failOn: 'error' })
      .rotate().resize(256, 256, { fit: 'cover' }).webp({ quality: 88 }).toFile(temporary);
    await fs.promises.rename(temporary, destination);
    const version = Date.now();
    db.prepare('UPDATE users SET avatar_version=? WHERE id=?').run(version, req.user!.id);
    audit(req.user!.id, req.user!.username, 'avatar_updated');
    res.json(rowToUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.user!.id)));
  } catch {
    res.status(400).json({ error: 'invalid_image' });
  } finally {
    fs.promises.unlink(f.path).catch(() => {});
    fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
});

r.delete('/avatar', async (req: AuthedRequest, res, next) => {
  try {
    await fs.promises.rm(avatarFile(req.user!.id), { force: true });
    db.prepare('UPDATE users SET avatar_version=0 WHERE id=?').run(req.user!.id);
    res.json(rowToUser(db.prepare('SELECT * FROM users WHERE id=?').get(req.user!.id)));
  } catch (error) { next(error); }
});

// Serve any user's avatar (authed context: topbar, admin list, shares). The ?v=
// stamp in the URL makes it safely long-cacheable.
r.get('/avatar/:id', (req, res, next) => { sendAvatar(req.params.id, res).catch(next); });

r.post('/password', async (req: AuthedRequest, res, nextHandler) => {
  try {
    const { current, next } = req.body || {};
    const row = db.prepare('SELECT password_hash FROM users WHERE id=?').get(req.user!.id) as any;
    if (typeof current !== 'string' || typeof next !== 'string') return res.status(400).json({ error: 'password_required' });
    if (!(await bcrypt.compare(current, row.password_hash))) return res.status(403).json({ error: 'wrong_password' });
    let clean: string;
    try { clean = validatePassword(next); } catch (error: any) { return res.status(400).json({ error: error.message }); }
    if (await bcrypt.compare(clean, row.password_hash)) return res.status(400).json({ error: 'password_unchanged' });
    db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(await bcrypt.hash(clean, 12), req.user!.id);
    db.prepare("UPDATE auth_sessions SET revoked_at=datetime('now') WHERE user_id=? AND id<>?")
      .run(req.user!.id, req.sessionId || '');
    revokeTrustedDevicesForUser(req.user!.id, req.sessionId);
    closeStreams(req.user!.id, req.sessionId);
    audit(req.user!.id, req.user!.username, 'password_changed');
    const userId = req.user!.id;
    void import('../lib/db.js').then(m => m.notify?.(userId, 'Your password was changed', 'Other devices were signed out. If this was not you, contact your Aerie admin.',
      'warning', '/settings?tab=security', { category: 'account' })).catch(() => { /* best effort */ });
    res.json({ ok: true });
  } catch (error) { nextHandler(error); }
});

// ---- Two-factor auth (TOTP / authenticator app) ----
r.get('/2fa', (req: AuthedRequest, res) => {
  const row = db.prepare('SELECT totp_enabled,totp_recovery_codes FROM users WHERE id=?').get(req.user!.id) as any;
  let recoveryCodesRemaining = 0;
  try { recoveryCodesRemaining = JSON.parse(row?.totp_recovery_codes || '[]').length; } catch { /* */ }
  res.json({ enabled: !!row?.totp_enabled, recoveryCodesRemaining });
});

// Replacing or removing an ACTIVE factor needs proof of that factor (TOTP or a
// recovery code), not just the password — otherwise a stolen password/session
// is enough to take 2FA off the account. Returns false after answering.
async function confirmAccountChange(req: AuthedRequest, res: any): Promise<boolean> {
  const { password, code } = req.body || {};
  const account = db.prepare('SELECT * FROM users WHERE id=?').get(req.user!.id) as any;
  if (typeof password !== 'string') { res.status(400).json({ error: 'password_required' }); return false; }
  if (!(await bcrypt.compare(password, account.password_hash))) {
    res.status(403).json({ error: 'wrong_password' });
    return false;
  }
  if (!account.totp_enabled || !account.totp_secret) return true;
  if (typeof code !== 'string' || !code) { res.status(400).json({ error: 'code_required' }); return false; }
  let factor: ReturnType<typeof verifySecondFactor> = null;
  try { factor = verifySecondFactor(account, code); } catch { /* unreadable secret: only an admin reset can recover */ }
  if (!factor) {
    audit(req.user!.id, req.user!.username, '2fa_change_denied', undefined, req.ip);
    res.status(403).json({ error: 'invalid_code' });
    return false;
  }
  return true;
}

r.post('/2fa/setup', async (req: AuthedRequest, res) => {
  if (!(await confirmAccountChange(req, res))) return;
  const totp = await import('../services/totp.js');
  const secret = totp.generateSecret();
  // A separate pending field prevents setup from disabling/replacing an
  // already-active factor before the new secret has been verified.
  db.prepare('UPDATE users SET totp_pending_secret=? WHERE id=?')
    .run(seal(secret, `totp-pending:${req.user!.id}`), req.user!.id);
  res.json({ secret, otpauth: totp.otpauthUri(secret, req.user!.email || req.user!.username) });
});

r.post('/2fa/enable', async (req: AuthedRequest, res) => {
  const { code } = req.body || {};
  const row = db.prepare('SELECT totp_pending_secret FROM users WHERE id=?').get(req.user!.id) as any;
  if (!row?.totp_pending_secret) return res.status(400).json({ error: 'no_pending_secret' });
  const totp = await import('../services/totp.js');
  let secret: string;
  try { secret = unseal(row.totp_pending_secret, `totp-pending:${req.user!.id}`); }
  catch { return res.status(400).json({ error: 'pending_secret_unavailable' }); }
  const step = totp.verifyStep(secret, String(code || ''));
  if (step === null) return res.status(400).json({ error: 'invalid_code' });
  const recoveryCodes = Array.from({ length: 10 }, () => totp.generateRecoveryCode());
  const hashes = recoveryCodes.map(totp.recoveryCodeHash);
  // The enrolment code is spent too: it must not double as the next login code.
  db.prepare(`UPDATE users SET totp_secret=?,totp_pending_secret=NULL,totp_enabled=1,totp_recovery_codes=?,totp_last_step=? WHERE id=?`)
    .run(seal(secret, `totp:${req.user!.id}`), JSON.stringify(hashes), step, req.user!.id);
  audit(req.user!.id, req.user!.username, '2fa_enabled');
  res.json({ ok: true, enabled: true, recoveryCodes });
});

r.post('/2fa/disable', async (req: AuthedRequest, res) => {
  if (!(await confirmAccountChange(req, res))) return;
  db.prepare("UPDATE users SET totp_enabled=0,totp_secret=NULL,totp_pending_secret=NULL,totp_recovery_codes='[]' WHERE id=?").run(req.user!.id);
  audit(req.user!.id, req.user!.username, '2fa_disabled');
  res.json({ ok: true, enabled: false });
});

r.patch('/preferences', (req: AuthedRequest, res) => {
  const row = db.prepare('SELECT settings FROM users WHERE id=?').get(req.user!.id) as any;
  let prefs: any = {}; try { prefs = JSON.parse(row?.settings || '{}'); } catch { /* */ }
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ error: 'invalid_preferences' });
  const patch = { ...req.body };
  if (patch.translation !== undefined) {
    let translation;
    try { translation = validateTranslationPreferences(patch.translation); }
    catch (error: any) { return res.status(error?.status || 400).json({ error: error?.message || 'translation_preferences_invalid' }); }
    if (translation.provider === 'external' && !translationCapabilities(req.user!).externalAllowed) {
      return res.status(409).json({ error: 'external_translation_provider_unavailable' });
    }
    patch.translation = translation;
  }
  prefs = { ...prefs, ...patch };
  const encoded = JSON.stringify(prefs);
  if (Buffer.byteLength(encoded) > 64 * 1024) return res.status(413).json({ error: 'preferences_too_large' });
  db.prepare('UPDATE users SET settings=? WHERE id=?').run(encoded, req.user!.id);
  if (patch.translation !== undefined) audit(req.user!.id, req.user!.username, 'translation_preferences_updated', undefined, req.ip, {
    provider: patch.translation.provider, languages: patch.translation.languages,
  });
  res.json({ preferences: prefs });
});

export default r;
