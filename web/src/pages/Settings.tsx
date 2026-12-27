import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { accountErrorMessage, cx, formatRelative, initials, copyText } from '../lib/utils';
import { useAuth, toast } from '../lib/store';
import { PageLoader, EmptyState, PageHeader, ConfirmModal, Modal, Spinner, Badge } from '../components/ui';
import { TONE, textOn } from '../lib/tones';
import type {
  User, Device, Notification, AiMode, TranslationCapabilities, TranslationPreferences, TranslationProvider,
} from '../lib/model';
import { appearanceFrom, applyAppearance, cacheAppearance, DEFAULT_APPEARANCE, type AppearancePrefs } from '../lib/preferences';
import { NotificationSettings } from '../components/NotificationSettings';
import { PhotoAiSettings } from '../components/PhotoAi';
import { prepareAvatar } from '../lib/avatar-image';

type TabKey = 'profile' | 'security' | 'devices' | 'ai' | 'notifications' | 'preferences';

// Reasonable, forgiving email check (rejects clearly-invalid input, not RFC-exhaustive).
const isValidEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

const TABS: { key: TabKey; label: string; icon: React.ReactNode; hint: string }[] = [
  { key: 'profile', label: 'Profile', icon: <Icon.Settings size={17} />, hint: 'Name, email & avatar' },
  { key: 'security', label: 'Security', icon: <Icon.Shield size={17} />, hint: 'Password & sign-in codes' },
  { key: 'devices', label: 'Devices', icon: <Icon.Device size={17} />, hint: 'Signed-in devices' },
  { key: 'ai', label: 'AI & Privacy', icon: <Icon.Robot size={17} />, hint: 'Data & AI controls' },
  { key: 'notifications', label: 'Notifications', icon: <Icon.Bell size={17} />, hint: 'Alerts & activity' },
  { key: 'preferences', label: 'Preferences', icon: <Icon.Bolt size={17} />, hint: 'Views & appearance' },
];

const AVATAR_COLORS = ['#6366f1', '#ec4899', '#22d3ee', '#f59e0b', '#10b981', '#a855f7', '#ef4444', '#3b82f6', '#8b5cf6', '#14b8a6', '#f97316', '#e11d48'];

function Section({ title, subtitle, children, footer }: { title: string; subtitle?: string; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <div className="card overflow-hidden animate-fade-in">
      <div className="px-6 pt-5 pb-4 border-b border-white/[0.05]">
        <h2 className="text-base font-semibold text-white">{title}</h2>
        {subtitle && <p className="text-sm muted mt-0.5">{subtitle}</p>}
      </div>
      <div className="p-6">{children}</div>
      {footer && <div className="px-6 py-4 border-t border-white/[0.05] bg-white/[0.015] flex items-center justify-end gap-3">{footer}</div>}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-sm font-medium text-slate-300 mb-1.5">{label}</span>
      {children}
      {hint && <span className="block text-xs text-slate-500 mt-1.5">{hint}</span>}
    </label>
  );
}

function Avatar({ name, color, size = 72, src }: { name: string; color: string; size?: number; src?: string | null }) {
  if (src) {
    return <img src={src} alt={name} className="rounded-2xl object-cover shrink-0 bg-ink-800"
      style={{ width: size, height: size }} />;
  }
  return (
    <div className={cx('rounded-2xl grid place-items-center font-bold shrink-0', textOn(color))}
      style={{ width: size, height: size, background: color, fontSize: size * 0.36 }}>
      {initials(name || '?')}
    </div>
  );
}

// ---------------- Profile ----------------
function ProfileTab({ user }: { user: User }) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [email, setEmail] = useState(user.email || '');
  const [color, setColor] = useState(user.avatarColor || '#6366f1');
  const [saving, setSaving] = useState(false);
  const [uploadingPic, setUploadingPic] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const setUser = useAuth.getState().setUser;

  const pickPhoto = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file
    if (!file) return;
    // Some phone file pickers give no type; the server checks the content anyway.
    if (file.type && !file.type.startsWith('image/')) { toast('Choose a photo or picture', 'warning'); return; }
    setUploadingPic(true);
    try {
      const picture = await prepareAvatar(file);
      if (picture.size > 12 * 1024 * 1024) { toast('That picture is too large', 'warning', 'Choose one smaller than 12 MB.'); return; }
      setUser(await api.settings.avatar.upload(picture));
      toast('Profile picture updated', 'success');
    } catch (e: any) {
      toast('Could not upload picture', 'error', e?.message === 'invalid_image' ? 'This picture cannot be read. Try a JPG or PNG.' : accountErrorMessage(e?.message));
    } finally { setUploadingPic(false); }
  };
  const removePhoto = async () => {
    setUploadingPic(true);
    try { setUser(await api.settings.avatar.remove()); toast('Profile picture removed', 'info'); }
    catch (e: any) { toast('Could not remove picture', 'error', accountErrorMessage(e?.message)); }
    finally { setUploadingPic(false); }
  };

  const dirty = displayName !== user.displayName || (email || '') !== (user.email || '') || color !== (user.avatarColor || '#6366f1');
  const emailInvalid = !!email.trim() && !isValidEmail(email.trim());

  const save = async () => {
    if (!displayName.trim()) { toast('Display name is required', 'warning'); return; }
    if (emailInvalid) { toast('Enter a valid email address', 'warning', 'For example: you@example.com'); return; }
    setSaving(true);
    try {
      const updated = await api.settings.profile({ displayName: displayName.trim(), email: email.trim() || null, avatarColor: color });
      setUser(updated);
      // Show what was stored, but keep anything typed while it was saving.
      setDisplayName(v => v === displayName ? updated.displayName : v); setEmail(v => v === email ? updated.email || '' : v);
      toast('Profile saved', 'success');
    } catch (e: any) {
      toast('Could not save profile', 'error', accountErrorMessage(e?.message));
    } finally { setSaving(false); }
  };

  return (
    <Section title="Profile" subtitle="How you appear across Aerie."
      footer={<>
        <button className="btn-ghost" disabled={!dirty || saving} onClick={() => { setDisplayName(user.displayName); setEmail(user.email || ''); setColor(user.avatarColor || '#6366f1'); }}>Reset</button>
        <button className="btn-primary" disabled={!dirty || saving || emailInvalid} onClick={save}>{saving ? <Spinner size={16} /> : 'Save changes'}</button>
      </>}>
      <div className="flex flex-col sm:flex-row gap-6">
        <div className="flex sm:flex-col items-center gap-4 sm:w-40">
          <div className="relative group shrink-0">
            <Avatar name={displayName} color={color} size={84} src={user.avatarUrl ? api.url(user.avatarUrl) : undefined} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={uploadingPic}
              aria-label="Change profile picture"
              className="absolute inset-0 rounded-2xl bg-ink-950/75 opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity grid place-items-center text-white">
              {uploadingPic ? <Spinner size={20} /> : <Icon.Upload size={22} />}
            </button>
          </div>
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={pickPhoto} />
          <div className="min-w-0 sm:text-center">
            <p className="text-sm font-medium text-white truncate max-w-[9rem]">{displayName || 'Unnamed'}</p>
            <p className="text-xs muted">@{user.username}</p>
            <div className="flex items-center sm:justify-center gap-4 sm:gap-2 mt-1 sm:mt-2">
              <button type="button" className="py-2 sm:py-0 text-sm sm:text-xs text-brand-400 hover:underline disabled:opacity-50" disabled={uploadingPic} onClick={() => fileRef.current?.click()}>
                {uploadingPic ? 'Please wait…' : user.avatarUrl ? 'Change' : 'Upload photo'}
              </button>
              {user.avatarUrl && <button type="button" className="py-2 sm:py-0 text-sm sm:text-xs text-slate-400 hover:text-accent-red disabled:opacity-50" disabled={uploadingPic} onClick={removePhoto}>Remove</button>}
            </div>
          </div>
        </div>
        <div className="flex-1 space-y-5">
          <Field label="Display name">
            <input className="input" value={displayName} onChange={e => setDisplayName(e.target.value)} placeholder="Your name" maxLength={60} />
          </Field>
          <Field label="Email" hint={emailInvalid ? undefined : 'Optional. Aerie does not send email; only your admin can see this.'}>
            <input className={cx('input', emailInvalid && 'ring-1 ring-accent-red')} type="email" value={email}
              onChange={e => setEmail(e.target.value)} placeholder="you@example.com"
              aria-invalid={emailInvalid} />
            {emailInvalid && <span className="block text-xs text-accent-red mt-1.5 flex items-center gap-1"><Icon.Warning size={12} /> That doesn't look like a valid email address.</span>}
          </Field>
          <div role="group" aria-label="Avatar color">
            <span className="block text-sm font-medium text-slate-300 mb-1.5">Avatar color</span>
            <div className="flex flex-wrap gap-2.5 mt-1">
              {AVATAR_COLORS.map(c => (
                <button key={c} type="button" aria-pressed={color === c} onClick={() => setColor(c)} aria-label={`Select color ${c}`}
                  className={cx('w-8 h-8 rounded-full transition-transform hover:scale-110 grid place-items-center ring-offset-2 ring-offset-ink-850',
                    color === c ? 'ring-2 ring-white scale-110' : 'ring-0')}
                  style={{ background: c }}>
                  {color === c && <Icon.Check size={15} className={textOn(c)} />}
                </button>
              ))}
            </div>
            <span className="block text-xs text-slate-500 mt-1.5">{user.avatarUrl ? 'Shown behind your initials when you have no picture.' : 'The color behind your initials.'}</span>
          </div>
        </div>
      </div>
    </Section>
  );
}

// ---------------- Security ----------------
const MIN_PASSWORD = 12;

function SecurityTab() {
  const [cur, setCur] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);

  const [curError, setCurError] = useState('');
  const missing = MIN_PASSWORD - next.length;
  const strength = useMemo(() => {
    if (next.length < MIN_PASSWORD) return 0;
    const variety = [/[A-Z]/.test(next) && /[a-z]/.test(next), /\d/.test(next), /[^A-Za-z0-9]/.test(next), next.length >= 16];
    return 1 + Math.min(3, variety.filter(Boolean).length);
  }, [next]);
  const strengthLabel = strength ? ['Weak', 'Fair', 'Good', 'Strong'][strength - 1] : `Too short: ${missing} more character${missing === 1 ? '' : 's'}`;
  const strengthColor = [TONE.error, TONE.error, TONE.warning, TONE.sea, TONE.done][strength];

  const save = async () => {
    if (saving) return;
    if (!cur) { toast('Enter your current password', 'warning'); return; }
    if (next.length < MIN_PASSWORD) { toast('New password must be at least 12 characters', 'warning'); return; }
    if (next !== confirm) { toast('Passwords do not match', 'warning'); return; }
    if (next === cur) { toast('New password must differ from the current one', 'warning'); return; }
    setSaving(true); setCurError('');
    try {
      await api.settings.password(cur, next);
      toast('Password changed', 'success', 'Your other devices were signed out.');
      setCur(''); setNext(''); setConfirm('');
    } catch (e: any) {
      if (e?.message === 'wrong_password') setCurError('That is not your current password.');
      else toast('Could not change password', 'error', e?.message === 'unauthorized' ? 'Your session expired. Please sign in again.' : accountErrorMessage(e?.message));
    } finally { setSaving(false); }
  };

  return (
    <div className="space-y-6">
      <Section title="Change password" subtitle="At least 12 characters. A few random words work well. Your other devices are signed out."
        footer={<button className="btn-primary" disabled={saving || !cur || !next || !confirm} onClick={save}>{saving ? <Spinner size={16} /> : 'Update password'}</button>}>
        <div className="max-w-md space-y-5" onKeyDown={e => { if (e.key === 'Enter') void save(); }}>
          <Field label="Current password">
            <input className={cx('input', curError && 'ring-1 ring-accent-red')} type="password" autoComplete="current-password" value={cur}
              aria-invalid={!!curError} onChange={e => { setCur(e.target.value); setCurError(''); }} />
            {curError && <span role="alert" className="block text-xs text-accent-red mt-1.5">{curError}</span>}
          </Field>
          <Field label="New password">
            <input className="input" type="password" autoComplete="new-password" value={next} onChange={e => setNext(e.target.value)} />
            {next && (
              <div className="mt-2">
                <div className="h-1.5 rounded-full bg-white/[0.06] overflow-hidden flex gap-1">
                  {[0, 1, 2, 3].map(i => (
                    <div key={i} className="flex-1 rounded-full transition-colors" style={{ background: i < strength ? strengthColor : 'transparent' }} />
                  ))}
                </div>
                <p className="text-xs mt-1.5" style={{ color: strengthColor }}>{strengthLabel}</p>
              </div>
            )}
          </Field>
          <Field label="Confirm new password" hint={confirm ? undefined : 'Type the new password once more.'}>
            <input className={cx('input', confirm && confirm !== next && 'ring-1 ring-accent-red')} type="password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)} />
            {confirm && confirm !== next && <span className="block text-xs text-accent-red mt-1.5">The two passwords are not the same yet.</span>}
          </Field>
        </div>
      </Section>
      <TwoFactorSection />
    </div>
  );
}

// ---------------- Two-factor authentication ----------------
function TwoFactorSection() {
  const [status, setStatus] = useState<{ enabled: boolean; recoveryCodesRemaining: number } | null>(null);

  // Enable / setup flow
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupLoading, setSetupLoading] = useState(false);
  const [secret, setSecret] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [code, setCode] = useState('');
  const [codeError, setCodeError] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);
  const [setupPassword, setSetupPassword] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [recoveryAcknowledgementRequired, setRecoveryAcknowledgementRequired] = useState(false);

  // Disable flow
  const [disableOpen, setDisableOpen] = useState(false);
  const [password, setPassword] = useState('');
  const [disableCode, setDisableCode] = useState('');
  const [disabling, setDisabling] = useState(false);

  const [statusError, setStatusError] = useState(false);
  const load = async () => {
    setStatusError(false);
    try { setStatus(await api.settings.twoFa.status()); }
    // Never fall back to "disabled": that misreports the account's security.
    catch { setStatusError(true); }
  };
  useEffect(() => { load(); }, []);

  const startSetup = async () => {
    setCode(''); setCodeError(''); setSecret(''); setQrDataUrl(''); setCopied(false); setSetupPassword(''); setRecoveryCodes([]); setRecoveryAcknowledgementRequired(false);
    setSetupOpen(true);
  };

  const beginSetup = async () => {
    if (!setupPassword) { setCodeError('Enter your account password first.'); return; }
    setSetupLoading(true); setCodeError('');
    try {
      const { secret, otpauth } = await api.settings.twoFa.setup(setupPassword);
      setSecret(secret);
      try { setQrDataUrl(await QRCode.toDataURL(otpauth, { margin: 1, width: 200 })); }
      catch { setQrDataUrl(''); }
    } catch (e: any) {
      if (e?.message === 'wrong_password') setCodeError('Your account password is incorrect.');
      else { toast('Could not start 2FA setup', 'error', accountErrorMessage(e?.message)); setSetupOpen(false); }
    } finally { setSetupLoading(false); }
  };

  const verify = async () => {
    if (code.length !== 6) { setCodeError('Enter the 6-digit code from your app.'); return; }
    setVerifying(true); setCodeError('');
    try {
      const result = await api.settings.twoFa.enable(code);
      setRecoveryCodes(result.recoveryCodes || []);
      setRecoveryAcknowledgementRequired(true);
      toast('Two-factor authentication enabled', 'success', 'Save the recovery codes before closing this window.');
      await load();
    } catch (e: any) {
      if (e?.message === 'invalid_code') setCodeError('That code is incorrect. Check your app and try again.');
      else { setCodeError('Could not verify the code. Try again.'); toast('Could not enable 2FA', 'error', accountErrorMessage(e?.message)); }
    } finally { setVerifying(false); }
  };

  const disable = async () => {
    if (!password) { toast('Enter your account password', 'warning'); return; }
    if (!disableCode.trim()) { toast('Enter an authenticator or recovery code', 'warning'); return; }
    setDisabling(true);
    try {
      await api.settings.twoFa.disable(password, disableCode.trim());
      toast('Two-factor authentication disabled', 'success');
      setDisableOpen(false); setPassword(''); setDisableCode('');
      await load();
    } catch (e: any) {
      toast('Could not disable 2FA', 'error', accountErrorMessage(e?.message, 'Check your password and code, then try again.'));
    } finally { setDisabling(false); }
  };

  const copySecret = async () => {
    if (await copyText(secret)) {
      setCopied(true); setTimeout(() => setCopied(false), 1600);
    } else { toast('Could not copy', 'error', 'Copy the key manually.'); }
  };

  const closeSetup = () => {
    if (verifying || recoveryAcknowledgementRequired) return;
    setSetupOpen(false);
  };

  const acknowledgeRecoveryCodes = () => {
    // Clearing the one-time material from component state is part of the
    // acknowledgement; the server deliberately cannot show these codes again.
    setRecoveryCodes([]);
    setRecoveryAcknowledgementRequired(false);
    setSecret('');
    setQrDataUrl('');
    setCode('');
    setSetupPassword('');
    setSetupOpen(false);
  };

  return (
    <Section title="Two-factor authentication" subtitle="Signing in also asks for a code from an app on your phone, so a stolen password is not enough.">
      {status === null && statusError ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-slate-300">
          <Icon.Warning size={18} className="text-accent-amber shrink-0" /><span className="flex-1 min-w-0">Couldn't load your two-factor status.</span>
          <button type="button" className="btn-secondary" onClick={() => { void load(); }}>Retry</button>
        </div>
      ) : status === null ? (
        <div className="grid place-items-center py-4 text-brand-400"><Spinner size={22} /></div>
      ) : (
        <div className="flex flex-col sm:flex-row sm:items-center gap-4">
          <div className={cx('w-11 h-11 rounded-xl grid place-items-center shrink-0', status.enabled ? 'bg-accent-green/15 text-accent-green' : 'bg-white/[0.06] text-slate-400')}>
            <Icon.Shield size={20} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-sm font-medium text-white">Authenticator app</p>
              {status.enabled
                ? <Badge color="green"><Icon.Check size={11} /> On</Badge>
                : <Badge color="slate">Off</Badge>}
            </div>
            <p className="text-xs muted mt-0.5">
              {status.enabled
                ? `Signing in also asks for a code from your app. ${status.recoveryCodesRemaining} recovery code${status.recoveryCodesRemaining === 1 ? '' : 's'} left.${status.recoveryCodesRemaining < 3 ? ' Turn it off and on again to get new ones.' : ''}`
                : 'Signing in only asks for your password.'}
            </p>
          </div>
          {status.enabled
            ? <button className="btn-danger shrink-0" onClick={() => { setPassword(''); setDisableCode(''); setDisableOpen(true); }}>Disable 2FA</button>
            : <button className="btn-primary shrink-0" onClick={startSetup}>Enable 2FA</button>}
        </div>
      )}

      {/* Enable / setup */}
      <Modal open={setupOpen} onClose={closeSetup} dismissible={!verifying && !recoveryAcknowledgementRequired}
        title="Enable two-factor authentication" size="sm"
        footer={<>
          {!recoveryAcknowledgementRequired && <button className="btn-secondary" disabled={verifying} onClick={closeSetup}>Cancel</button>}
          {recoveryAcknowledgementRequired ? <button className="btn-primary" onClick={acknowledgeRecoveryCodes}>I saved these codes</button> :
           secret ? <button className="btn-primary" disabled={verifying || setupLoading || code.length !== 6} onClick={verify}>{verifying ? <Spinner size={16} /> : 'Verify & enable'}</button> :
           <button className="btn-primary" disabled={setupLoading || !setupPassword} onClick={beginSetup}>{setupLoading ? <Spinner size={16} /> : 'Continue'}</button>}
        </>}>
        {setupLoading ? (
          <div className="grid place-items-center py-10 text-brand-400"><Spinner size={26} /></div>
        ) : recoveryAcknowledgementRequired ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-accent-amber/30 bg-accent-amber/10 p-3 text-sm text-white">Each recovery code works once. Store them somewhere separate from this server; they cannot be shown again.</div>
            <div className="grid grid-cols-2 gap-2">{recoveryCodes.map(value => <code key={value} className="rounded-lg bg-ink-800 px-2 py-2 text-center text-xs text-slate-200 select-all">{value}</code>)}</div>
            {recoveryCodes.length > 0 && <button className="btn-secondary w-full" onClick={() => copyText(recoveryCodes.join('\n')).then(ok => toast(ok ? 'Recovery codes copied' : 'Copy failed', ok ? 'success' : 'error'))}><Icon.Copy size={15} /> Copy all codes</button>}
          </div>
        ) : !secret ? (
          <div className="space-y-4">
            <p className="text-sm muted">Enter your Aerie password to start. You need an authenticator app, such as Google Authenticator.</p>
            <Field label="Account password"><input className="input" type="password" autoComplete="current-password" value={setupPassword} onChange={e => { setSetupPassword(e.target.value); setCodeError(''); }} onKeyDown={e => { if (e.key === 'Enter') void beginSetup(); }} /></Field>
            {codeError && <p className="text-xs text-accent-red">{codeError}</p>}
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-sm muted">Scan this code with an authenticator app (Google Authenticator, 1Password, Authy), then enter the 6-digit code to confirm. Is the app on this same phone? Copy the key below and paste it there.</p>
            <div className="flex flex-col items-center gap-2">
              {qrDataUrl ? (
                <img src={qrDataUrl} alt="Aerie 2FA QR code" width={200} height={200} className="rounded-xl bg-paper p-2 max-w-full" />
              ) : (
                <div className="w-[200px] max-w-full aspect-square rounded-xl bg-white/[0.04] border border-white/[0.06] grid place-items-center text-center px-4">
                  <p className="text-xs muted">QR unavailable — add the key below to your app manually.</p>
                </div>
              )}
              <p className="text-[11px] text-slate-500">Aerie · authenticator</p>
            </div>
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-1.5">Or enter this key manually</span>
              <div className="flex items-center gap-2">
                <code className="flex-1 min-w-0 font-mono text-sm text-slate-200 bg-ink-800 rounded-lg px-3 py-2 break-all select-all">{secret}</code>
                <button className="btn-secondary !px-3 shrink-0" onClick={copySecret} aria-label="Copy secret key">
                  {copied ? <Icon.Check size={15} /> : <Icon.Copy size={15} />}
                </button>
              </div>
            </div>
            <div>
              <span className="block text-xs font-medium text-slate-400 mb-1.5">6-digit verification code</span>
              <input className={cx('input text-center text-2xl font-mono tracking-[0.4em]', codeError && 'ring-1 ring-accent-red')}
                inputMode="numeric" autoComplete="one-time-code" placeholder="000000"
                value={code}
                onChange={e => { setCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setCodeError(''); }}
                onKeyDown={e => { if (e.key === 'Enter' && code.length === 6) verify(); }} />
              {codeError && <p className="text-xs text-accent-red mt-1.5 flex items-center gap-1"><Icon.Warning size={12} /> {codeError}</p>}
            </div>
          </div>
        )}
      </Modal>

      {/* Disable */}
      <Modal open={disableOpen} onClose={() => !disabling && setDisableOpen(false)} title="Disable two-factor authentication" size="sm"
        footer={<>
          <button className="btn-secondary" disabled={disabling} onClick={() => setDisableOpen(false)}>Cancel</button>
          <button className="btn-danger" disabled={disabling || !password || !disableCode.trim()} onClick={disable}>{disabling ? <Spinner size={16} /> : 'Disable 2FA'}</button>
        </>}>
        <div className="space-y-4">
          <p className="text-sm muted">Turning off two-factor authentication makes your account less secure. Confirm with your account password and a current code.</p>
          <Field label="Account password">
            <input className="input" type="password" autoComplete="current-password" value={password}
              onChange={e => setPassword(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && password && disableCode.trim()) disable(); }} />
          </Field>
          <Field label="Authenticator or recovery code">
            <input className="input font-mono uppercase" autoComplete="one-time-code" maxLength={14} placeholder="000000" value={disableCode}
              onChange={e => setDisableCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 14))}
              onKeyDown={e => { if (e.key === 'Enter' && password && disableCode.trim()) disable(); }} />
          </Field>
        </div>
      </Modal>
    </Section>
  );
}

// ---------------- Devices ----------------
// Pick an icon from the explicit device type OR, when the type is generic
// (heartbeats register every browser as 'web'), from the platform/name string
// so a phone, tablet and laptop don't all show the same glyph.
function deviceKind(d: Pick<Device, 'type' | 'name'>): 'phone' | 'tablet' | 'desktop' | 'web' {
  if (d.type === 'phone' || d.type === 'tablet' || d.type === 'desktop') return d.type;
  const s = `${d.name || ''}`.toLowerCase();
  if (/\b(ipad|tablet|kindle|sm-t|tab\b)/.test(s)) return 'tablet';
  if (/\b(iphone|ipod|android|pixel|galaxy|oneplus|xiaomi|huawei|phone|mobile)/.test(s)) return 'phone';
  if (/\b(mac|macintel|imac|macbook|win32|win64|windows|linux|x11|x86|cros|chromebook|ubuntu|desktop)/.test(s)) return 'desktop';
  return 'web';
}

function DeviceIcon({ device }: { device: Pick<Device, 'type' | 'name'> }) {
  const kind = deviceKind(device);
  if (kind === 'phone') return <Icon.Phone size={20} />;
  if (kind === 'tablet') return <Icon.Device size={20} />;
  if (kind === 'desktop') return <Icon.Desktop size={20} />;
  return <Icon.Monitor size={20} />;
}

function DevicesTab() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState(false);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const [revokingOthers, setRevokingOthers] = useState(false);

  const load = async () => {
    setError(false);
    try { setDevices(await api.devices.list()); }
    catch { setDevices([]); setError(true); }
  };
  useEffect(() => { load(); }, []);

  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    try {
      await api.devices.revoke(revoking.id);
      setDevices(d => (d || []).filter(x => x.id !== revoking.id));
      toast('Device signed out', 'success', revoking.name);
    } catch (e: any) {
      toast('Could not revoke device', 'error', e?.message);
    } finally { setBusy(false); setRevoking(null); }
  };

  if (devices === null) return <PageLoader />;

  return (
    <Section title="Devices" subtitle="Everything currently signed in to your account.">
      {devices.length === 0 ? (
        <EmptyState icon={<Icon.Device size={28} />} title={error ? 'Devices unavailable' : 'No devices'}
          subtitle={error ? 'Device management is not configured on this server.' : 'Sign in from a phone or desktop to see it here.'} />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2">
          {devices.map(d => (
            <div key={d.id} className="card card-hover !rounded-xl p-4 flex items-center gap-4">
              <div className="w-11 h-11 rounded-xl bg-brand-500/15 text-brand-300 grid place-items-center shrink-0">
                <DeviceIcon device={d} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-white truncate">{d.name}</p>
                  {d.current ? <Badge color="brand">Current</Badge> : d.trusted && <Badge color="green">Active</Badge>}
                </div>
                <p className="text-xs muted mt-0.5 flex items-center gap-1.5">
                  <Icon.Clock size={12} /> {formatRelative(d.lastSeen)}
                  {d.ip && <span className="text-slate-500">· {d.ip}</span>}
                  {d.backupStatus && <span className="text-slate-500">· backup {d.backupStatus}</span>}
                </p>
              </div>
              <button className="btn-ghost !px-3 !text-accent-red hover:!bg-accent-red/10 shrink-0" aria-label="Sign out this device" onClick={() => setRevoking(d)}>
                <Icon.Logout size={15} />
                <span className="hidden sm:inline">Sign out</span>
              </button>
            </div>
          ))}
        </div>
      )}
      {devices.some(d => !d.current) && <div className="mt-4 flex justify-end"><button className="btn-secondary" disabled={revokingOthers} onClick={async () => { setRevokingOthers(true); try { await api.devices.revokeOthers(); await load(); toast('Other sessions signed out', 'success'); } finally { setRevokingOthers(false); } }}><Icon.Logout size={15} /> {revokingOthers ? 'Signing out…' : 'Sign out all other devices'}</button></div>}
      <ConfirmModal open={!!revoking} onClose={() => !busy && setRevoking(null)} onConfirm={revoke} danger
        title="Sign out device" confirmLabel={busy ? 'Revoking…' : 'Sign out'}
        message={`"${revoking?.name}" will be signed out immediately and must re-authenticate to access your cloud.`} />
    </Section>
  );
}

// ---------------- AI & Privacy ----------------
const AI_MODES: { key: AiMode; label: string; desc: string; icon: React.ReactNode; color: string }[] = [
  { key: 'local_only', label: 'Local provider only', color: TONE.done, icon: <Icon.Cpu size={18} />, desc: 'Only use the AI your admin set up as local. Nothing is sent to a cloud AI service.' },
  { key: 'ask_before_send', label: 'Ask before sending', color: TONE.warning, icon: <Icon.Shield size={18} />, desc: 'Use the local AI first. Aerie asks you before anything is sent to a cloud AI service.' },
  { key: 'external_allowed', label: 'External allowed', color: TONE.clay, icon: <Icon.Cloud size={18} />, desc: 'Aerie may use cloud AI services without asking. Best results, but the text or pictures you use it on can leave your server.' },
  { key: 'disabled', label: 'Disabled', color: TONE.quiet, icon: <Icon.Close size={18} />, desc: 'Turn off all AI features across Aerie. No prompts, suggestions, or generation.' },
];

const AI_MODE_ORDER: AiMode[] = ['disabled', 'local_only', 'ask_before_send', 'external_allowed'];

const COMMON_TRANSLATION_LANGUAGES = [
  'en', 'nl', 'de', 'fr', 'es', 'it', 'pt', 'pl', 'cs', 'da', 'sv', 'no', 'tr', 'uk', 'ar', 'hi', 'ja', 'ko', 'zh',
];

function canonicalLanguage(value: string): string | null {
  const raw = value.trim().replace(/_/g, '-');
  if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(raw)) return null;
  try { return Intl.getCanonicalLocales(raw)[0] || null; } catch { return null; }
}

function languageLabel(code: string): string {
  try { return new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }).of(code) || code; }
  catch { return code; }
}

function translationSettingsError(value: unknown): string {
  const message = String(value || 'Translation settings could not be saved.');
  if (message === 'external_translation_provider_unavailable') return 'The configured cloud provider is unavailable or external AI is not permitted for this account.';
  if (message === 'local_translation_provider_unavailable') return 'The local AI provider is not configured.';
  if (message === 'ai_disabled' || message === 'feature_disabled') return 'AI features are disabled for this account.';
  if (message === 'translation_language_required') return 'Choose at least one target language.';
  if (message === 'translation_language_limit') return 'Choose no more than 12 target languages.';
  if (message === 'translation_language_invalid' || message === 'translation_languages_invalid') return 'One of the target language codes is invalid.';
  return message;
}

function AiTab({ user }: { user: User }) {
  const [mode, setMode] = useState<AiMode>(user.aiMode);
  const [saving, setSaving] = useState(false);
  const [translation, setTranslation] = useState<TranslationPreferences | null>(null);
  const [savedTranslation, setSavedTranslation] = useState<TranslationPreferences | null>(null);
  const [translationCaps, setTranslationCaps] = useState<TranslationCapabilities | null>(null);
  const [translationSaving, setTranslationSaving] = useState(false);
  const [translationLoadError, setTranslationLoadError] = useState(false);
  const [customLanguage, setCustomLanguage] = useState('');
  const setUser = useAuth.getState().setUser;

  const loadTranslation = async (preserveEdits = false) => {
    setTranslationLoadError(false);
    try {
      const result = await api.settings.get();
      const current = result.preferences?.translation as TranslationPreferences;
      const capabilities = result.translationCapabilities;
      setTranslation(previous => {
        if (!preserveEdits || !previous) return current;
        return {
          ...previous,
          provider: previous.provider === 'external' && !capabilities.externalAllowed ? current.provider : previous.provider,
        };
      });
      setSavedTranslation(current);
      setTranslationCaps(capabilities);
    } catch { setTranslationLoadError(true); }
  };
  useEffect(() => { void loadTranslation(); }, []);

  const pick = async (m: AiMode) => {
    if (m === mode || saving) return;
    const prev = mode;
    setMode(m); setSaving(true);
    try {
      const updated = await api.settings.profile({ aiMode: m });
      setUser(updated);
      toast('AI privacy mode updated', 'success', AI_MODES.find(x => x.key === m)?.label);
      await loadTranslation(true);
    } catch (e: any) {
      setMode(prev);
      toast('Could not update AI mode', 'error', accountErrorMessage(e?.message));
    } finally { setSaving(false); }
  };

  const setProvider = (provider: TranslationProvider) => {
    const aiAllowed = mode !== 'disabled' && user.features?.ai !== false;
    if (!translation || !aiAllowed
      || (provider === 'local' && !translationCaps?.localConfigured)
      || (provider === 'external' && (mode === 'local_only' || !translationCaps?.externalAllowed))) return;
    setTranslation({ ...translation, provider });
  };

  const toggleLanguage = (code: string) => {
    if (!translation) return;
    const canonical = canonicalLanguage(code);
    if (!canonical) return;
    const present = translation.languages.some(language => language.toLowerCase() === canonical.toLowerCase());
    if (present && translation.languages.length === 1) { toast('Keep at least one translation language', 'warning'); return; }
    if (!present && translation.languages.length >= 12) { toast('Translation language limit reached', 'warning', 'Choose up to 12 languages.'); return; }
    setTranslation({ ...translation, languages: present
      ? translation.languages.filter(language => language.toLowerCase() !== canonical.toLowerCase())
      : [...translation.languages, canonical] });
  };

  const addCustomLanguage = () => {
    const language = canonicalLanguage(customLanguage);
    if (!language) { toast('Invalid language code', 'warning', 'Use a short code such as en, nl or pt-BR.'); return; }
    if (!translation?.languages.some(item => item.toLowerCase() === language.toLowerCase())) toggleLanguage(language);
    setCustomLanguage('');
  };

  const saveTranslation = async () => {
    if (!translation) return;
    setTranslationSaving(true);
    try {
      const result = await api.settings.preferences({ translation });
      const saved = result.preferences.translation as TranslationPreferences;
      setTranslation(saved); setSavedTranslation(saved);
      toast('Translation settings saved', 'success');
    } catch (error: any) { toast('Could not save translation settings', 'error', translationSettingsError(error?.message)); }
    finally { setTranslationSaving(false); }
  };

  // Least → most permissive; the administrator's ceiling caps what can be picked.
  const ceilingRank = user.aiModeMax ? AI_MODE_ORDER.indexOf(user.aiModeMax) : -1;
  const accountAiAllowed = mode !== 'disabled' && user.features?.ai !== false;
  const localAvailable = accountAiAllowed && !!translationCaps?.localConfigured;
  const externalAvailable = accountAiAllowed && mode !== 'local_only' && !!translationCaps?.externalAllowed;
  const externalUnavailableMessage = !translationCaps?.externalConfigured
    ? `${translationCaps?.externalName || 'The cloud provider'} is not configured on this server.`
    : mode === 'local_only'
      ? 'Choose “Ask before sending” or “External allowed” above to permit cloud translation.'
      : mode === 'disabled' || user.features?.ai === false
        ? 'AI features are disabled for this account.'
        : 'External AI is disabled by the server administrator.';

  return <div className="space-y-6">
    <Section title="AI & Privacy" subtitle="Control if and how your data is used by AI features.">
      <div className="grid gap-3 sm:grid-cols-2">
        {AI_MODES.map(m => {
          const active = mode === m.key;
          const blocked = !active && ceilingRank >= 0 && AI_MODE_ORDER.indexOf(m.key) > ceilingRank;
          return (
            <button key={m.key} type="button" aria-pressed={active} onClick={() => pick(m.key)} disabled={saving || blocked}
              title={blocked ? 'Not allowed for this account by your administrator' : undefined}
              className={cx('text-left card !rounded-xl p-4 border transition-all', blocked && 'opacity-50 cursor-not-allowed',
                active ? '!border-brand-500 !bg-ink-700' : 'card-hover')}>
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg grid place-items-center shrink-0" style={{ background: `${m.color}22`, color: m.color }}>{m.icon}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">{m.label}</span>
                    <span className={cx('w-4 h-4 rounded-full border grid place-items-center shrink-0', active ? 'border-brand-500 bg-brand-500' : 'border-edge')}>
                      {active && <span className="w-1.5 h-1.5 rounded-full bg-ink-950" />}
                    </span>
                  </div>
                  <p className="text-xs muted mt-1 leading-relaxed">{m.desc}</p>
                </div>
              </div>
            </button>
          );
        })}
      </div>
      <p className="text-xs text-slate-500 mt-4 flex items-center gap-1.5"><Icon.Info size={13} /> Changes apply immediately across all AI features.{ceilingRank >= 0 && ceilingRank < AI_MODE_ORDER.length - 1 ? ' Greyed-out modes are not allowed for this account by your administrator.' : ''}</p>
    </Section>
    <Section title="Translation" subtitle="Choose where translations run and which target languages appear in editors and subtitle tools."
      footer={<button className="btn-primary" disabled={!translation || translationSaving || JSON.stringify(translation) === JSON.stringify(savedTranslation)} onClick={() => void saveTranslation()}>{translationSaving ? <Spinner size={16} /> : 'Save translation settings'}</button>}>
      {!translation || !translationCaps ? translationLoadError ? (
        <div className="rounded-xl border border-accent-red/30 bg-accent-red/10 p-4" role="alert">
          <p className="text-sm font-medium text-white">Translation settings could not be loaded.</p>
          <p className="mt-1 text-xs text-slate-400">Your existing settings were not changed.</p>
          <button type="button" className="btn-secondary mt-3" onClick={() => void loadTranslation()}>Try again</button>
        </div>
      ) : <div className="grid place-items-center py-8" role="status" aria-label="Loading translation settings"><Spinner /></div> : <div className="space-y-6">
        {translationLoadError && <div className="rounded-xl border border-accent-amber/30 bg-accent-amber/10 p-3 text-xs text-accent-amber" role="alert">The latest translation availability could not be checked. Your unsaved choices are still shown.</div>}
        {!accountAiAllowed && <div className="rounded-xl border border-accent-amber/30 bg-accent-amber/10 p-3 text-xs text-accent-amber" role="status">AI features are disabled for this account. You can keep language choices ready, but translation actions will remain unavailable until AI is enabled.</div>}
        <div>
          <p className="mb-2 text-sm font-medium text-slate-200">Translation engine</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <button type="button" disabled={!localAvailable} aria-pressed={translation.provider === 'local'} onClick={() => setProvider('local')} className={cx('card !rounded-xl p-4 text-left border disabled:cursor-not-allowed disabled:opacity-50', translation.provider === 'local' ? '!border-brand-500 !bg-ink-700' : '!border-edge')}>
              <div className="flex items-center gap-3"><span className="grid h-9 w-9 place-items-center rounded-lg bg-accent-green/15 text-accent-green"><Icon.Cpu size={18} /></span><span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">{translationCaps.localName}</span><span className="block text-xs muted">Runs through your configured local endpoint.</span></span>{translation.provider === 'local' && <Icon.Check size={17} className="text-brand-300" />}</div>
              {!translationCaps.localConfigured && <p className="mt-2 text-xs text-accent-amber">A local provider is not configured yet.</p>}
            </button>
            <button type="button" disabled={!externalAvailable} aria-pressed={translation.provider === 'external'} onClick={() => setProvider('external')} className={cx('card !rounded-xl p-4 text-left border disabled:cursor-not-allowed disabled:opacity-50', translation.provider === 'external' ? '!border-brand-500 !bg-ink-700' : '!border-edge')}>
              <div className="flex items-center gap-3"><span className="grid h-9 w-9 place-items-center rounded-lg bg-brand-500/15 text-brand-300"><Icon.Cloud size={18} /></span><span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">{translationCaps.externalName}</span><span className="block text-xs muted">Sends only the text being translated to the configured provider.</span></span>{translation.provider === 'external' && <Icon.Check size={17} className="text-brand-300" />}</div>
              {externalAvailable && <p className="mt-2 text-xs text-slate-500">Saving this choice gives standing permission to use this provider for translations. Change back to Local at any time.</p>}
              {!externalAvailable && <p className="mt-2 text-xs text-accent-amber">{externalUnavailableMessage}</p>}
            </button>
          </div>
        </div>
        <div>
          <div className="mb-2"><p className="text-sm font-medium text-slate-200">Target languages</p><p className="text-xs muted">Every selected language becomes a separate Translate action; nothing is guessed from the source language.</p></div>
          <div className="flex flex-wrap gap-2">{COMMON_TRANSLATION_LANGUAGES.map(code => {
            const active = translation.languages.some(language => language.toLowerCase() === code.toLowerCase());
            return <button type="button" key={code} aria-pressed={active} onClick={() => toggleLanguage(code)} className={cx('rounded border px-3 py-1.5 text-sm transition', active ? 'border-white bg-white font-semibold text-ink-950' : 'border-edge text-slate-300 hover:bg-ink-700 hover:text-white')}>{active && <Icon.Check size={13} className="mr-1 inline" />}{languageLabel(code)}</button>;
          })}</div>
          {translation.languages.filter(code => !COMMON_TRANSLATION_LANGUAGES.some(common => common.toLowerCase() === code.toLowerCase())).length > 0 && <div className="mt-2 flex flex-wrap gap-2">{translation.languages.filter(code => !COMMON_TRANSLATION_LANGUAGES.some(common => common.toLowerCase() === code.toLowerCase())).map(code => <button type="button" key={code} aria-pressed="true" onClick={() => toggleLanguage(code)} className="rounded border border-white bg-white px-3 py-1.5 text-sm font-semibold text-ink-950"><Icon.Check size={13} className="mr-1 inline" />{languageLabel(code)} ({code})</button>)}</div>}
          <div className="mt-3 flex max-w-md gap-2"><input className="input" value={customLanguage} onChange={event => setCustomLanguage(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); addCustomLanguage(); } }} placeholder="Add language code, e.g. pt-BR" aria-label="Custom translation language code" /><button type="button" className="btn-secondary shrink-0" onClick={addCustomLanguage}>Add</button></div>
          <p className="mt-2 text-xs text-slate-500" aria-live="polite">Selected: {translation.languages.map(code => `${languageLabel(code)} (${code})`).join(', ')}</p>
        </div>
      </div>}
    </Section>
  </div>;
}

// ---------------- Notifications ----------------
const LEVEL_STYLE: Record<Notification['level'], { color: string; icon: React.ReactNode }> = {
  info: { color: TONE.sea, icon: <Icon.Info size={15} /> },
  success: { color: TONE.done, icon: <Icon.Check size={15} /> },
  warning: { color: TONE.warning, icon: <Icon.Warning size={15} /> },
  error: { color: TONE.error, icon: <Icon.Warning size={15} /> },
};

function NotificationsTab() {
  const [items, setItems] = useState<Notification[] | null>(null);
  const [busy, setBusy] = useState(false);

  const [loadFailed, setLoadFailed] = useState(false);
  const load = async () => {
    setLoadFailed(false);
    try { setItems(await api.notifications.list()); }
    catch { setLoadFailed(true); }
  };
  useEffect(() => { load(); }, []);

  const markAll = async () => {
    setBusy(true);
    try {
      await api.notifications.read();
      setItems(n => (n || []).map(x => ({ ...x, read: true })));
      toast('All notifications marked read', 'success');
    } catch (e: any) {
      toast('Could not update notifications', 'error', e?.message);
    } finally { setBusy(false); }
  };

  if (items === null && loadFailed) return <LoadFailed what="notifications" onRetry={() => { void load(); }} />;
  if (items === null) return <PageLoader />;
  const unread = items.filter(n => !n.read).length;

  return (
    <div className="space-y-6">
    <NotificationSettings />
    <Section title="Notifications" subtitle={unread ? `${unread} unread` : 'You are all caught up.'}
      footer={items.length > 0 ? <button className="btn-secondary" disabled={busy || unread === 0} onClick={markAll}>{busy ? <Spinner size={16} /> : <><Icon.Check size={15} /> Mark all read</>}</button> : undefined}>
      {items.length === 0 ? (
        <EmptyState icon={<Icon.Bell size={28} />} title="No notifications" subtitle="Alerts about backups, uploads and activity will appear here." />
      ) : (
        <div className="space-y-2 -my-1">
          {items.map(n => {
            const s = LEVEL_STYLE[n.level];
            return (
              <div key={n.id} className={cx('flex items-start gap-3 rounded-xl p-3.5 transition-colors', n.read ? 'bg-transparent' : 'bg-ink-700')}>
                <div className="w-8 h-8 rounded-lg grid place-items-center shrink-0 mt-0.5" style={{ background: `${s.color}22`, color: s.color }}>{s.icon}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className={cx('text-sm truncate', n.read ? 'text-slate-300' : 'text-white font-medium')}>{n.title}</p>
                    {!n.read && <span className="w-2 h-2 rounded-full bg-brand-400 shrink-0" />}
                  </div>
                  {n.body && <p className="text-xs muted mt-0.5 leading-relaxed">{n.body}</p>}
                  <p className="text-[11px] text-slate-500 mt-1">{formatRelative(n.ts)}</p>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Section>
    </div>
  );
}

// ---------------- Preferences ----------------
// Only controls that produce a real, observable effect live here. Both are applied
// app-wide by toggling classes on <html> (persist across SPA navigation) backed by an
// injected stylesheet, and are cached to localStorage in addition to the server.
type Prefs = AppearancePrefs;
const DEFAULT_PREFS: Prefs = { ...DEFAULT_APPEARANCE };

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className={cx('w-11 h-6 rounded-full relative transition-colors shrink-0', on ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge')}>
      <span className={cx('absolute top-0.5 w-5 h-5 rounded-full transition-all', on ? 'left-[calc(100%-1.375rem)] bg-ink-950' : 'left-0.5 bg-white')} />
    </button>
  );
}

const AUTO_LABELS = { movie: 'movies', tv: 'series', artist: 'artists', audiobook: 'audiobooks' } as const;

function PrefRow({ title, desc, children }: { title: string; desc: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-4 border-b border-white/[0.05] last:border-0">
      <div className="min-w-0">
        <p className="text-sm font-medium text-white">{title}</p>
        <div className="text-xs muted mt-0.5">{desc}</div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div role="alert">
      <EmptyState icon={<Icon.Warning size={28} />} title={`Couldn't load ${what}`} subtitle="Check your connection and try again."
        action={<button type="button" className="btn-primary" onClick={onRetry}><Icon.Refresh size={16} /> Retry</button>} />
    </div>
  );
}

function PreferencesTab() {
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [autoRequest, setAutoRequest] = useState<boolean | null>(null);
  const [autoWeek, setAutoWeek] = useState<Record<string, { thisWeek: number; cap: number }> | null>(null);
  const [saving, setSaving] = useState(false);
  const [unsaved, setUnsaved] = useState(false);
  const [autoSaving, setAutoSaving] = useState(false);
  const { user } = useAuth();
  const setUser = useAuth.getState().setUser;

  const [loadFailed, setLoadFailed] = useState(false);
  const loadPrefs = () => {
    setLoadFailed(false);
    api.settings.get()
      .then(r => {
        const merged: Prefs = appearanceFrom(r.preferences);
        applyAppearance(merged); cacheAppearance(merged);
        setPrefs(merged);
      })
      // Showing defaults here would let the next toggle save them over the
      // real (unloaded) preferences and reset the cached appearance.
      .catch(() => setLoadFailed(true));
  };
  useEffect(() => {
    loadPrefs();
    api.autorequest.status()
      .then(s => { setAutoRequest(s.enabled); setAutoWeek(s.kinds || null); })
      .catch(() => setAutoRequest(user?.features?.autoRequest !== false));
  }, []);

  // Every change shows at once and is saved in the order it was made. After a failed
  // save the button offers to try again.
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(0);
  const store = (patch: Partial<Prefs>) => {
    pending.current += 1; setSaving(true);
    queue.current = queue.current.then(async () => {
      try { await api.settings.preferences(patch); if (Object.keys(patch).length > 1) setUnsaved(false); }
      catch {
        setUnsaved(true);
        toast('Could not save your preferences', 'error', 'Check your connection, then tap Save preferences.');
      } finally { pending.current -= 1; if (!pending.current) setSaving(false); }
    });
  };
  const update = (patch: Partial<Prefs>) => {
    if (!prefs) return;
    const nextP = { ...prefs, ...patch };
    applyAppearance(nextP); cacheAppearance(nextP); setPrefs(nextP);
    store(unsaved ? nextP : patch);
  };

  const toggleAutoRequest = async (enabled: boolean) => {
    setAutoRequest(enabled);
    setAutoSaving(true);
    try {
      const res = await api.autorequest.setEnabled(enabled);
      setAutoRequest(res.enabled);
      if (user) setUser({ ...user, features: { ...(user.features || {}), autoRequest: res.enabled } });
      toast(res.enabled ? 'Auto-add enabled' : 'Auto-add disabled', res.enabled ? 'success' : 'info');
    } catch (e: any) {
      setAutoRequest(!enabled);
      toast('Could not update auto-add', 'error', accountErrorMessage(e?.message));
    } finally {
      setAutoSaving(false);
    }
  };

  if (!prefs && loadFailed) return <LoadFailed what="preferences" onRetry={loadPrefs} />;
  if (!prefs) return <PageLoader />;

  return (
    <div className="space-y-6">
      <Section title="Preferences" subtitle="Tune the look and feel of Aerie."
        footer={<button className="btn-primary" disabled={saving || !unsaved} onClick={() => store(prefs)}>{saving ? <><Spinner size={16} /> Saving…</> : unsaved ? 'Save preferences' : <><Icon.Check size={15} /> Saved</>}</button>}>
        <div>
          <PrefRow title="Compact density" desc="Tighten spacing and text size across the whole app.">
            <Toggle label="Compact density" on={prefs.compact} onChange={v => update({ compact: v })} />
          </PrefRow>
          <PrefRow title="Reduce motion" desc="Minimize animations and transitions everywhere.">
            <Toggle label="Reduce motion" on={prefs.reduceMotion} onChange={v => update({ reduceMotion: v })} />
          </PrefRow>
          <PrefRow title="High contrast" desc="Strengthen borders, focus indicators and text contrast.">
            <Toggle label="High contrast" on={prefs.highContrast} onChange={v => update({ highContrast: v })} />
          </PrefRow>
          <PrefRow title="Larger text" desc="Increase interface text and controls without browser zoom.">
            <Toggle label="Larger text" on={prefs.largeText} onChange={v => update({ largeText: v })} />
          </PrefRow>
          <PrefRow title="Interface language" desc="Use Aerie in English or Dutch.">
            <select className="input !w-36" value={prefs.language} onChange={e => update({ language: e.target.value as 'en' | 'nl' })}><option value="en">English</option><option value="nl">Nederlands</option></select>
          </PrefRow>
          <PrefRow title="Auto-add movies, shows, music & audiobooks I'll like"
            desc={<>Every week up to 3 movies, 1 series, 3 music artists and 5 audiobooks, picked from what you watch and listen to. You'll get a notification for each.
              {autoWeek && autoRequest && (
                <span className="block mt-1 text-[11px] text-slate-400">
                  This week: {(['movie', 'tv', 'artist', 'audiobook'] as const).map(k => `${autoWeek[k]?.thisWeek ?? 0}/${autoWeek[k]?.cap ?? 0} ${AUTO_LABELS[k]}`).join(' · ')}
                </span>
              )}</>}>
            {autoRequest === null ? <Spinner size={16} /> : (
              <div className={cx(autoSaving && 'opacity-60 pointer-events-none')}>
                <Toggle label="Auto-add movies, shows, music and audiobooks" on={autoRequest} onChange={toggleAutoRequest} />
              </div>
            )}
          </PrefRow>
        </div>
        <div className="mt-5 flex items-start gap-2.5 rounded-xl bg-ink-800/60 p-3.5">
          <Icon.Info size={16} className="text-brand-400 shrink-0 mt-0.5" />
          <p className="text-xs muted leading-relaxed">Changes are saved right away and also apply on your other devices the next time you open Aerie there.</p>
        </div>
      </Section>
      {user?.features?.photos !== false && <PhotoAiSettings />}
      </div>
  );
}

// ---------------- Page ----------------
export default function Settings() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab') as TabKey | null;
  const active: TabKey = TABS.some(t => t.key === tabParam) ? (tabParam as TabKey) : 'profile';

  const setTab = (key: TabKey) => {
    const p = new URLSearchParams(params);
    p.set('tab', key);
    setParams(p, { replace: true });
  };

  // On a phone the chosen tab can sit outside the row; bring it into view.
  const chipsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = chipsRef.current, chip = row?.querySelector<HTMLElement>('[aria-current]');
    if (row && chip) row.scrollLeft = chip.offsetLeft - row.offsetLeft - (row.clientWidth - chip.offsetWidth) / 2;
  }, [active, !!user]);

  if (!user) return <PageLoader />;

  return (
    <div className="animate-fade-in">
      <PageHeader title="Settings" subtitle="Manage your account, devices and preferences." icon={<NavIcon.Settings size={26} />} />

      <div className="grid grid-cols-1 lg:grid-cols-[240px_1fr] gap-6 mt-6">
        {/* Tab list */}
        <nav className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <div className="hidden lg:block space-y-1">
            {TABS.map(t => (
              <button key={t.key} type="button" aria-current={active === t.key ? 'page' : undefined} onClick={() => setTab(t.key)}
                className={cx('w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-left transition-colors',
                  active === t.key ? 'bg-white text-ink-950' : 'text-slate-400 hover:text-white hover:bg-ink-700')}>
                <span className={cx('shrink-0', active !== t.key && 'text-slate-500')}>{t.icon}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-medium">{t.label}</span>
                  <span className={cx('block text-xs truncate', active === t.key ? 'text-slate-700' : 'text-slate-500')}>{t.hint}</span>
                </span>
                {active === t.key && <Icon.ChevronRight size={16} className="shrink-0" />}
              </button>
            ))}
          </div>
          {/* Mobile chips */}
          <div ref={chipsRef} className="lg:hidden flex gap-2 overflow-x-auto pb-1 -mx-1 px-1 min-w-0">
            {TABS.map(t => (
              <button key={t.key} type="button" aria-current={active === t.key ? 'page' : undefined} onClick={() => setTab(t.key)}
                className={cx('chip whitespace-nowrap flex items-center gap-1.5', active === t.key && 'chip-on')}>
                {t.icon}{t.label}
              </button>
            ))}
          </div>
        </nav>

        {/* Panel */}
        <div className="min-w-0">
          {active === 'profile' && <ProfileTab user={user} />}
          {active === 'security' && <SecurityTab />}
          {active === 'devices' && <DevicesTab />}
          {active === 'ai' && <AiTab user={user} />}
          {active === 'notifications' && <NotificationsTab />}
          {active === 'preferences' && <PreferencesTab />}
        </div>
      </div>
    </div>
  );
}
