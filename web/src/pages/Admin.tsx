import React, { useState, useEffect, useMemo } from 'react';
import QRCode from 'qrcode';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { accountErrorMessage, copyText, cx, formatRelative, initials, colorFor, parseUtcTs } from '../lib/utils';
import { useAuth, toast } from '../lib/store';
import { PageLoader, EmptyState, PageHeader, Modal, ConfirmModal, Badge, Spinner } from '../components/ui';
import { TONE, textOn } from '../lib/tones';
import type { User, UserFeatures, AuditEvent, Role, AiMode, HouseholdInvite } from '../lib/model';

import { currentLocale } from '../lib/i18n';
type Tab = 'users' | 'settings' | 'audit';

const ROLE_COLOR: Record<Role, 'brand' | 'slate'> = { admin: 'brand', user: 'slate' };
const AI_MODES: { value: AiMode; label: string }[] = [
  { value: 'local_only', label: 'Local provider only' },
  { value: 'ask_before_send', label: 'Ask before send' },
  { value: 'external_allowed', label: 'External allowed' },
  { value: 'disabled', label: 'Disabled' },
];
const AI_LABEL = (m: AiMode) => AI_MODES.find(x => x.value === m)?.label ?? m;

// Storage quotas are entered and stored as decimal GB (bytes = GB * 1e9), so
// display them with the SAME decimal unit — never formatBytes(), which uses
// binary GiB and would turn a saved 25 GB into a mismatched "23.3 GB".
function formatQuota(bytes: number): string {
  const gb = bytes / 1e9;
  if (gb >= 1000) return `${parseFloat((gb / 1000).toFixed(1))} TB`;
  if (gb < 1) return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
  return `${parseFloat(gb.toFixed(gb < 10 && gb % 1 !== 0 ? 1 : 0))} GB`;
}
// Form value for a stored quota: keeps decimals (0.4 GB must not show as 0).
const quotaGbInput = (bytes: number | null | undefined) => bytes == null ? '' : String(parseFloat((bytes / 1e9).toFixed(3)));
// '' → unlimited (null); a positive number → bytes; anything else is rejected.
function parseQuotaGb(raw: string): number | null | undefined {
  if (raw.trim() === '') return null;
  const bytes = Math.round(Number(raw) * 1e9);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}
// Codes only the control panel can get back; the rest is shared with Settings.
const ADMIN_ERRORS: Record<string, string> = {
  max_upload_invalid: 'The largest upload must be a whole number between 1 and 1048576 MB.',
  allowed_file_types_invalid: 'Write the file types as extensions with commas between them, such as jpg, png, pdf. Use * for any type.',
  cannot_deactivate_self: 'You cannot deactivate your own account.',
  already_deactivated: 'This account was already deactivated.',
  already_active: 'This account is already active.',
  invite_not_found: 'This invitation was already used, revoked or expired.',
};
const adminError = (error: any, fallback?: string) => ADMIN_ERRORS[error?.message] ?? accountErrorMessage(error?.message, fallback);

function LoadFailed({ what, onRetry }: { what: string; onRetry: () => void }) {
  return (
    <div role="alert">
      <EmptyState icon={<Icon.Refresh size={28} />} title={`Could not load the ${what}`} subtitle="Check the connection and try again."
        action={<button className="btn-secondary" onClick={onRetry}>Try again</button>} />
    </div>
  );
}

/** A form with typed input asks before a stray tap, Escape or Back throws it away. */
function useSafeClose(changed: boolean, saving: boolean, onClose: () => void) {
  const [asking, setAsking] = useState(false);
  const close = () => {
    if (saving) return false;
    if (changed) { setAsking(true); return false; }
    onClose();
  };
  const question = <ConfirmModal open={asking} onClose={() => setAsking(false)} onConfirm={onClose} danger
    title="Discard what you filled in?" confirmLabel="Discard" message="Nothing has been saved yet." />;
  return { close, question };
}

const QUOTA_HINT = 'Blank = unlimited. Decimals allowed (0.5 = 500 MB).';

// ---- shared small form pieces ----------------------------------------------
function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-sm font-medium text-slate-200">{label}</span>
      {hint && <span className="block text-xs text-slate-500 mt-0.5 mb-1.5">{hint}</span>}
      <div className={hint ? '' : 'mt-1.5'}>{children}</div>
    </label>
  );
}

function Select({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) {
  return (
    <div className="relative">
      <select value={value} onChange={e => onChange(e.target.value)}
        className="input appearance-none pr-9 cursor-pointer">
        {options.map(o => <option key={o.value} value={o.value} className="bg-ink-900 text-white">{o.label}</option>)}
      </select>
      <Icon.ChevronDown size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-500 pointer-events-none" />
    </div>
  );
}

// =============================================================================
// USERS TAB
// =============================================================================
const ACCESS_FEATURES: { key: Exclude<keyof UserFeatures, 'autoRequest'>; label: string; desc: string }[] = [
  { key: 'files', label: 'Files', desc: 'Personal files and folders' },
  { key: 'photos', label: 'Photos', desc: 'Photo library and uploads' },
  { key: 'videos', label: 'Personal videos', desc: 'Personal video library' },
  { key: 'movies', label: 'Movies', desc: 'Movie library and playback' },
  { key: 'tv', label: 'TV shows', desc: 'Series library and playback' },
  { key: 'music', label: 'Music', desc: 'Albums, artists and songs' },
  { key: 'audiobooks', label: 'Audiobooks', desc: 'Audiobooks and podcasts' },
  { key: 'requests', label: 'Media requests', desc: 'Request movies and music' },
  { key: 'create', label: 'Documents', desc: 'Documents and spreadsheets' },
  { key: 'ai', label: 'AI tools', desc: 'Assistant and generation studios' },
  { key: 'sync', label: 'Folder sync', desc: 'Device sync and deduplication' },
];
type AccessKey = typeof ACCESS_FEATURES[number]['key'];
interface UserForm { username: string; displayName: string; email: string; password: string; role: Role; quotaGb: string; aiMode: AiMode; access: Record<AccessKey, boolean>; }
const defaultAccess = () => Object.fromEntries(ACCESS_FEATURES.map(f => [f.key, true])) as Record<AccessKey, boolean>;
const emptyForm = (): UserForm => ({ username: '', displayName: '', email: '', password: '', role: 'user', quotaGb: '', aiMode: 'ask_before_send', access: defaultAccess() });

function UserModal({ open, onClose, editing, onSaved }: { open: boolean; onClose: () => void; editing: User | null; onSaved: () => void }) {
  const [form, setForm] = useState<UserForm>(() => emptyForm());
  const [saving, setSaving] = useState(false);
  const [initial, setInitial] = useState<UserForm>(form);
  const [resetStage, setResetStage] = useState<'idle' | 'confirm' | 'busy' | 'done'>('idle');
  const me = useAuth(state => state.user);
  const isEdit = !!editing;

  useEffect(() => {
    if (!open) return;
    setResetStage('idle');
    if (editing) {
      // The admin's AI mode is the member's ceiling; show that, not the member's own (possibly stricter) pick.
      const start: UserForm = {
        username: editing.username,
        displayName: editing.displayName,
        email: editing.email ?? '',
        password: '',
        role: editing.role,
        quotaGb: quotaGbInput(editing.storageQuotaBytes),
        aiMode: editing.aiModeMax ?? editing.aiMode,
        access: Object.fromEntries(ACCESS_FEATURES.map(f => [f.key, editing.features?.[f.key] !== false])) as Record<AccessKey, boolean>,
      };
      setInitial(start); setForm(start);
    } else { const start = emptyForm(); setInitial(start); setForm(start); }
  }, [open, editing]);
  const changed = JSON.stringify(form) !== JSON.stringify(initial);
  const { close, question } = useSafeClose(changed, saving, onClose);

  const set = <K extends keyof UserForm>(k: K, v: UserForm[K]) => setForm(f => ({ ...f, [k]: v }));

  async function save() {
    if (saving) return;
    if (!form.username.trim() || !form.displayName.trim()) { toast('Missing fields', 'warning', 'Username and display name are required.'); return; }
    if (!isEdit && !form.password) { toast('Password required', 'warning', 'Set an initial password for the new user.'); return; }
    if (form.password && form.password.length < 12) { toast('Password too short', 'warning', 'Passwords must be at least 12 characters long.'); return; }
    const quotaBytes = parseQuotaGb(form.quotaGb);
    if (quotaBytes === undefined) { toast('Invalid storage quota', 'warning', 'Enter a size greater than zero, or leave it blank for unlimited.'); return; }
    setSaving(true);
    try {
      const payload: any = {
        username: form.username.trim(),
        displayName: form.displayName.trim(),
        email: form.email.trim() || null,
        role: form.role,
        features: form.access,
      };
      // On edit, quota and AI ceiling are sent only when the admin touched them:
      // re-saving a displayed (rounded) value must never rewrite the stored one.
      if (!isEdit || form.quotaGb.trim() !== initial.quotaGb) payload.storageQuotaBytes = quotaBytes;
      if (!isEdit || form.aiMode !== initial.aiMode) payload.aiMode = form.aiMode;
      if (form.password) payload.password = form.password;
      if (isEdit) await api.admin.updateUser(editing!.id, payload);
      else await api.admin.createUser(payload);
      toast(isEdit ? 'User updated' : 'User created', 'success', `${form.displayName} is all set.`);
      onSaved();
      onClose();
    } catch (e: any) {
      toast('Save failed', 'error', adminError(e, 'Could not save the user.'));
    } finally { setSaving(false); }
  }

  async function resetTwoFactor() {
    if (!editing) return;
    if (resetStage !== 'confirm') { setResetStage('confirm'); return; }
    setResetStage('busy');
    try {
      await api.admin.resetTwoFactor(editing.id);
      toast('Two-factor authentication reset', 'success', `${editing.displayName} now signs in with a password only.`);
      onSaved();
      // Other edits in this form are not saved yet: keep it open for them.
      if (changed) setResetStage('done'); else onClose();
    } catch (e: any) {
      toast('Could not reset 2FA', 'error', accountErrorMessage(e?.message));
      setResetStage('idle');
    }
  }

  return (<>
    <Modal open={open} onClose={close} title={isEdit ? `Edit ${editing?.displayName}` : 'Add user'} size="md"
      footer={
        <>
          <button className="btn-ghost" onClick={close} disabled={saving}>Cancel</button>
          <button className="btn-primary" type="submit" form="admin-user-form" disabled={saving}>
            {saving && <Spinner size={16} />} {isEdit ? 'Save changes' : 'Create user'}
          </button>
        </>
      }>
      <form id="admin-user-form" noValidate className="grid sm:grid-cols-2 gap-4" onSubmit={e => { e.preventDefault(); void save(); }}>
        <Field label="Username"><input className="input" value={form.username} disabled={isEdit} autoCapitalize="none" autoCorrect="off" spellCheck={false}
          onChange={e => set('username', e.target.value)} placeholder="jdoe" /></Field>
        <Field label="Display name"><input className="input" value={form.displayName}
          onChange={e => set('displayName', e.target.value)} placeholder="Jane Doe" /></Field>
        <Field label="Email"><input className="input" type="email" value={form.email}
          onChange={e => set('email', e.target.value)} placeholder="jane@home.local" /></Field>
        <Field label={isEdit ? 'New password' : 'Password'} hint={isEdit ? `Leave blank to keep the current one. A new password signs out ${editing?.id === me?.id ? 'your other devices' : 'all their devices'}.` : 'At least 12 characters'}>
          <input className="input" type="password" autoComplete="new-password" value={form.password}
            onChange={e => set('password', e.target.value)}
            placeholder={isEdit ? '' : 'Set an initial password'} /></Field>
        <Field label="Role" hint="An admin can change every account and all settings.">
          <Select value={form.role} onChange={v => set('role', v as Role)}
            options={[{ value: 'user', label: 'User' }, { value: 'admin', label: 'Admin' }]} /></Field>
        <Field label="Storage quota (GB)" hint={QUOTA_HINT}>
          <input className="input" type="number" min={0} step="any" value={form.quotaGb}
            onChange={e => set('quotaGb', e.target.value)} placeholder="Unlimited" /></Field>
        <div className="sm:col-span-2">
          <Field label="AI mode (maximum)" hint="The member can choose this mode or a stricter one in their own settings.">
            <Select value={form.aiMode} onChange={v => set('aiMode', v as AiMode)} options={AI_MODES} />
          </Field>
        </div>
        {isEdit && editing?.twoFactorEnabled && editing.id !== me?.id && resetStage !== 'done' && (
          <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
            <div className="min-w-0"><p className="text-sm text-slate-200">Two-factor authentication is on</p><p className="text-[11px] text-slate-500">Reset it only if they lost their authenticator and recovery codes.</p></div>
            <button type="button" className="btn-danger !py-1.5" disabled={resetStage === 'busy'} onClick={() => void resetTwoFactor()}>
              {resetStage === 'busy' ? <Spinner size={15} /> : resetStage === 'confirm' ? 'Click again to confirm' : 'Reset 2FA'}
            </button>
          </div>
        )}
        <div className="sm:col-span-2">
          <p className="text-sm font-medium text-slate-200 mb-2">Library access</p>
          <div className="grid sm:grid-cols-2 gap-2">
            {ACCESS_FEATURES.map(feature => <label key={feature.key} className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5">
              <div className="min-w-0"><p className="text-sm text-slate-200">{feature.label}</p><p className="text-[11px] text-slate-500 truncate">{feature.desc}</p></div>
              <Toggle label={`${feature.label} access`} on={form.access[feature.key]} onChange={v => set('access', { ...form.access, [feature.key]: v })} />
            </label>)}
          </div>
        </div>
      </form>
    </Modal>
    {question}
  </>);
}

interface InviteForm { displayName: string; email: string; role: Role; quotaGb: string; aiMode: AiMode; expiresInHours: string; access: Record<AccessKey, boolean>; }
const emptyInviteForm = (): InviteForm => ({ displayName: '', email: '', role: 'user', quotaGb: '', aiMode: 'ask_before_send', expiresInHours: '48', access: defaultAccess() });

function InviteModal({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: () => void }) {
  const [form, setForm] = useState<InviteForm>(() => emptyInviteForm());
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<{ url: string; qr: string; invite: HouseholdInvite } | null>(null);
  const set = <K extends keyof InviteForm>(key: K, value: InviteForm[K]) => setForm(old => ({ ...old, [key]: value }));

  useEffect(() => {
    if (!open) return;
    setForm(emptyInviteForm());
    setResult(null);
  }, [open]);

  const create = async () => {
    setSaving(true);
    try {
      const quota = parseQuotaGb(form.quotaGb);
      if (quota === undefined) { toast('Invalid storage quota', 'warning', 'Enter a size greater than zero, or leave it blank for unlimited.'); return; }
      const created = await api.admin.createInvite({
        displayName: form.displayName.trim(), email: form.email.trim() || null, role: form.role,
        storageQuotaBytes: quota, aiMode: form.aiMode, features: form.access,
        expiresInHours: Number(form.expiresInHours),
      });
      const url = new URL(`/join/${created.token}`, window.location.origin).toString();
      const qr = await QRCode.toDataURL(url, { width: 220, margin: 1, errorCorrectionLevel: 'M' });
      setResult({ url, qr, invite: created.invite });
      onCreated();
    } catch (error: any) { toast('Could not create invitation', 'error', adminError(error)); }
    finally { setSaving(false); }
  };

  const { close, question } = useSafeClose(!result && JSON.stringify(form) !== JSON.stringify(emptyInviteForm()), saving, onClose);
  // The link is shown once: only Done closes it, never a stray tap or Back.
  if (result) return <><Modal open={open} onClose={close} title="Invitation ready" size="md" dismissible={false}>
    <div className="text-center">
      <div className="mx-auto w-fit rounded-2xl bg-paper p-3"><img src={result.qr} alt="QR code for the one-time invitation" className="h-[220px] w-[220px]" /></div>
      <p className="mt-4 text-sm text-slate-300">Have {result.invite.displayName || 'the new member'} scan this code, or securely send the link below.</p>
      <div className="mt-3 flex items-center gap-2 rounded-xl border border-edge bg-ink-900 p-2">
        <input className="min-w-0 flex-1 bg-transparent px-2 text-xs text-slate-300 outline-none" value={result.url} readOnly aria-label="Invitation link" />
        <button className="btn-secondary shrink-0 !py-1.5" onClick={async () => {
          const copied = await copyText(result.url);
          toast(copied ? 'Invitation link copied' : 'Copy failed', copied ? 'success' : 'error');
        }}><Icon.Copy size={14} /> Copy</button>
      </div>
      <div className="mt-4 rounded-xl border border-accent-amber/20 bg-accent-amber/[0.06] p-3 text-left text-xs text-white">The secret link is shown only now. It expires {new Date(result.invite.expiresAt).toLocaleString(currentLocale())} and stops working immediately after one account is created.</div>
      <button className="btn-primary mt-5 w-full" onClick={close}>Done</button>
    </div>
  </Modal>{question}</>;

  return <><Modal open={open} onClose={close} title="Invite a household member" size="lg" dismissible={!saving}
    footer={<><button className="btn-ghost" disabled={saving} onClick={close}>Cancel</button><button className="btn-primary" disabled={saving} onClick={() => void create()}>{saving && <Spinner size={15} />} Create secure invitation</button></>}>
    <p className="mb-5 text-sm muted">They choose their own username and password. Aerie stores only a hash of the one-time invitation secret.</p>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Display name" hint="Optional; they can change it before joining"><input className="input" value={form.displayName} onChange={event => set('displayName', event.target.value)} maxLength={120} placeholder="Jane Doe" /></Field>
      <Field label="Email" hint="Optional label; Aerie does not send email"><input className="input" type="email" value={form.email} onChange={event => set('email', event.target.value)} placeholder="jane@home.local" /></Field>
      <Field label="Role"><Select value={form.role} onChange={value => set('role', value as Role)} options={[{ value: 'user', label: 'User' }, { value: 'admin', label: 'Administrator' }]} /></Field>
      <Field label="Invitation expires"><Select value={form.expiresInHours} onChange={value => set('expiresInHours', value)} options={[{ value: '24', label: 'In 24 hours' }, { value: '48', label: 'In 2 days' }, { value: '168', label: 'In 7 days' }, { value: '720', label: 'In 30 days' }]} /></Field>
      <Field label="Storage quota (GB)" hint={QUOTA_HINT}><input className="input" type="number" min={0} step="any" value={form.quotaGb} onChange={event => set('quotaGb', event.target.value)} placeholder="Unlimited" /></Field>
      <Field label="AI mode (maximum)"><Select value={form.aiMode} onChange={value => set('aiMode', value as AiMode)} options={AI_MODES} /></Field>
      <div className="sm:col-span-2">
        <p className="mb-2 text-sm font-medium text-slate-200">Library access</p>
        <div className="grid gap-2 sm:grid-cols-2">{ACCESS_FEATURES.map(feature => <label key={feature.key} className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2.5"><div className="min-w-0"><p className="text-sm text-slate-200">{feature.label}</p><p className="truncate text-[11px] text-slate-500">{feature.desc}</p></div><Toggle label={`${feature.label} access`} on={form.access[feature.key]} onChange={value => set('access', { ...form.access, [feature.key]: value })} /></label>)}</div>
      </div>
    </div>
  </Modal>{question}</>;
}

function UserAvatar({ u }: { u: User }) {
  const c = u.avatarColor || colorFor(u.username);
  return (
    <div className={cx('w-9 h-9 rounded-full grid place-items-center text-sm font-semibold shrink-0', textOn(c))}
      style={{ background: c }}>
      {initials(u.displayName || u.username)}
    </div>
  );
}

function UsersTab({ me }: { me: User }) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [invites, setInvites] = useState<HouseholdInvite[]>([]);
  const [q, setQ] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [toDeactivate, setToDeactivate] = useState<User | null>(null);
  const [toRevoke, setToRevoke] = useState<HouseholdInvite | null>(null);
  const [restoring, setRestoring] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);

  // A failed refresh keeps the list that is already on screen.
  async function load() {
    setFailed(false);
    await Promise.all([
      api.admin.users().then(setUsers).catch(() => { setFailed(true); toast('Could not load users', 'error'); }),
      api.admin.invites().then(pending => setInvites(pending.items || [])).catch(() => toast('Could not load invitations', 'error')),
    ]);
  }
  useEffect(() => { load(); }, []);

  const filtered = useMemo(() => {
    if (!users) return [];
    const s = q.trim().toLowerCase();
    if (!s) return users;
    return users.filter(u => [u.displayName, u.username, u.email].filter(Boolean).some(x => x!.toLowerCase().includes(s)));
  }, [users, q]);

  async function doDeactivate() {
    if (!toDeactivate) return;
    try {
      await api.admin.deactivateUser(toDeactivate.id);
      toast('Account deactivated', 'success', `${toDeactivate.displayName} no longer has access. Their data is preserved.`);
      setToDeactivate(null);
      load();
    } catch (e: any) { toast('Deactivation failed', 'error', adminError(e)); load(); }
  }

  async function restore(user: User) {
    setRestoring(user.id);
    try {
      await api.admin.restoreUser(user.id);
      toast('Account restored', 'success', `${user.displayName} can sign in again.`);
      load();
    } catch (e: any) { toast('Restore failed', 'error', adminError(e)); load(); }
    finally { setRestoring(null); }
  }

  async function revokeInvite(invite: HouseholdInvite) {
    try {
      await api.admin.revokeInvite(invite.id);
      setInvites(old => old.map(item => item.id === invite.id ? { ...item, status: 'revoked', revokedAt: new Date().toISOString() } : item));
      toast('Invitation revoked', 'success');
    } catch (error: any) { toast('Could not revoke invitation', 'error', adminError(error)); load(); }
  }

  if (!users) return failed ? <LoadFailed what="members" onRetry={() => void load()} /> : <PageLoader />;

  return (
    <div className="animate-fade-in">
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div className="relative min-w-[14rem] flex-1 sm:max-w-sm">
          <Icon.Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
          <input className="input pl-9" placeholder="Search users…" aria-label="Search users" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <div className="muted text-sm ml-auto hidden sm:block">
          {users.filter(user => !user.disabledAt).length} active
          {users.some(user => user.disabledAt) ? ` · ${users.filter(user => user.disabledAt).length} deactivated` : ''}
        </div>
        <button className="btn-primary" onClick={() => { setEditing(null); setModalOpen(true); }}>
          <Icon.Plus size={16} /> Add user
        </button>
        <button className="btn-secondary" onClick={() => setInviteOpen(true)}><Icon.Link size={16} /> Invite</button>
      </div>

      {invites.some(invite => invite.status === 'active') && <section className="card mb-5 p-4">
        <div className="mb-3"><h2 className="text-sm font-semibold text-white">Pending invitations</h2><p className="text-xs muted">One-time links waiting for a household member.</p></div>
        <div className="space-y-2">{invites.filter(invite => invite.status === 'active').map(invite => <div key={invite.id} className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
          <div className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-brand-500/15 text-brand-400"><Icon.Link size={16} /></div>
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-white">{invite.displayName || invite.email || 'Household member'}</p><p className="text-xs muted">{invite.role}{invite.createdByUsername ? ` · invited by @${invite.createdByUsername}` : ''} · expires {new Date(invite.expiresAt).toLocaleString(currentLocale())}</p></div>
          <button className="btn-ghost !py-1.5 text-accent-red" onClick={() => setToRevoke(invite)}>Revoke</button>
        </div>)}</div>
      </section>}

      {filtered.length === 0 ? (
        <EmptyState icon={<Icon.Admin size={28} />} title="No users found" subtitle="Try a different search, or add a new account." />
      ) : (
        <>
        {/* Mobile: stacked cards */}
        <div className="md:hidden space-y-3">
          {filtered.map(u => (
            <div key={u.id} className={cx('card p-4', u.disabledAt && 'opacity-70')}>
              <div className="flex items-center gap-3">
                <UserAvatar u={u} />
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-white flex items-center gap-2">
                    <span className="truncate">{u.displayName}</span>
                    {u.id === me.id && <span className="text-[11px] text-brand-400 bg-brand-500/10 px-1.5 py-0.5 rounded shrink-0">You</span>}
                    {u.disabledAt && <span className="text-[11px] text-slate-300 bg-slate-500/15 px-1.5 py-0.5 rounded shrink-0">Deactivated</span>}
                  </div>
                  <div className="text-xs text-slate-500 font-mono truncate">@{u.username}{u.email ? ` · ${u.email}` : ''}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button className="icon-btn" title="Edit" aria-label={`Edit ${u.displayName}`} onClick={() => { setEditing(u); setModalOpen(true); }}>
                    <Icon.Edit size={16} />
                  </button>
                  {u.disabledAt ? (
                    <button className="icon-btn text-slate-400 hover:text-accent-green disabled:opacity-30"
                      title="Restore account" aria-label={`Restore ${u.displayName}`} disabled={restoring === u.id} onClick={() => restore(u)}>
                      <Icon.Refresh size={16} />
                    </button>
                  ) : (
                    <button className="icon-btn text-slate-400 hover:text-accent-red disabled:opacity-30"
                      title={u.id === me.id ? "You can't deactivate yourself" : 'Deactivate account'} aria-label={`Deactivate ${u.displayName}`} disabled={u.id === me.id}
                      onClick={() => setToDeactivate(u)}>
                      <Icon.Pause size={16} />
                    </button>
                  )}
                </div>
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                <Badge color={ROLE_COLOR[u.role]}>{u.role}</Badge>
                <span className="chip">{u.storageQuotaBytes == null ? 'Unlimited' : formatQuota(u.storageQuotaBytes)}</span>
                <span className="chip">AI: {AI_LABEL(u.aiMode)}</span>
              </div>
            </div>
          ))}
        </div>
        {/* Desktop: table */}
        <div className="card !p-0 overflow-hidden hidden md:block">
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[720px]">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-white/[0.06]">
                  <th className="font-medium px-5 py-3">User</th>
                  <th className="font-medium px-4 py-3">Username</th>
                  <th className="font-medium px-4 py-3">Email</th>
                  <th className="font-medium px-4 py-3">Role</th>
                  <th className="font-medium px-4 py-3">Quota</th>
                  <th className="font-medium px-4 py-3">AI mode</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(u => (
                  <tr key={u.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02] transition-colors">
                    <td className="px-5 py-3">
                      <div className="flex items-center gap-3">
                        <UserAvatar u={u} />
                        <div className="min-w-0">
                          <div className="font-medium text-white flex items-center gap-2">
                            {u.displayName}
                            {u.id === me.id && <span className="text-[11px] text-brand-400 bg-brand-500/10 px-1.5 py-0.5 rounded">You</span>}
                            {u.disabledAt && <span className="text-[11px] text-slate-300 bg-slate-500/15 px-1.5 py-0.5 rounded">Deactivated</span>}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3 text-slate-400 font-mono text-xs">@{u.username}</td>
                    <td className="px-4 py-3 text-slate-400">{u.email || <span className="text-slate-500">—</span>}</td>
                    <td className="px-4 py-3"><Badge color={ROLE_COLOR[u.role]}>{u.role}</Badge></td>
                    <td className="px-4 py-3 text-slate-300">{u.storageQuotaBytes == null ? <span className="text-slate-500">Unlimited</span> : formatQuota(u.storageQuotaBytes)}</td>
                    <td className="px-4 py-3 text-slate-400">{AI_LABEL(u.aiMode)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button className="icon-btn" title="Edit" aria-label={`Edit ${u.displayName}`} onClick={() => { setEditing(u); setModalOpen(true); }}>
                          <Icon.Edit size={16} />
                        </button>
                        {u.disabledAt ? (
                          <button className="icon-btn text-slate-400 hover:text-accent-green disabled:opacity-30"
                            title="Restore account" aria-label={`Restore ${u.displayName}`} disabled={restoring === u.id} onClick={() => restore(u)}>
                            <Icon.Refresh size={16} />
                          </button>
                        ) : (
                          <button className="icon-btn text-slate-400 hover:text-accent-red disabled:opacity-30 disabled:hover:text-slate-400"
                            title={u.id === me.id ? "You can't deactivate yourself" : 'Deactivate account'} aria-label={`Deactivate ${u.displayName}`} disabled={u.id === me.id}
                            onClick={() => setToDeactivate(u)}>
                            <Icon.Pause size={16} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        </>
      )}

      <UserModal open={modalOpen} onClose={() => setModalOpen(false)} editing={editing} onSaved={load} />
      <InviteModal open={inviteOpen} onClose={() => setInviteOpen(false)} onCreated={load} />
      <ConfirmModal open={!!toDeactivate} onClose={() => setToDeactivate(null)} onConfirm={doDeactivate} danger
        title="Deactivate account?" confirmLabel="Deactivate account"
        message={`${toDeactivate?.displayName} will be signed out immediately. Public shares and background work will pause, while files, snapshots, settings, and history remain intact for restoration.`} />
      <ConfirmModal open={!!toRevoke} onClose={() => setToRevoke(null)} onConfirm={() => { if (toRevoke) void revokeInvite(toRevoke); }} danger
        title="Revoke invitation?" confirmLabel="Revoke invitation"
        message={`The one-time link for ${toRevoke?.displayName || toRevoke?.email || 'this household member'} stops working immediately. You can send a new invitation at any time.`} />
    </div>
  );
}

// =============================================================================
// SETTINGS TAB
// =============================================================================
interface SettingsShape {
  publicSharingEnabled: boolean;
  externalAiEnabled: boolean;
  locationIndexing: boolean;
  maxUploadMb: number;
  allowedFileTypes: string;
}
const SETTINGS_DEFAULTS: SettingsShape = {
  publicSharingEnabled: false, externalAiEnabled: false, locationIndexing: false,
  maxUploadMb: 2048, allowedFileTypes: '*',
};

function settingsFromApi(value: any): SettingsShape {
  return {
    publicSharingEnabled: value?.publicSharingEnabled ?? SETTINGS_DEFAULTS.publicSharingEnabled,
    externalAiEnabled: value?.externalAiEnabled ?? SETTINGS_DEFAULTS.externalAiEnabled,
    locationIndexing: value?.locationIndexing ?? SETTINGS_DEFAULTS.locationIndexing,
    maxUploadMb: value?.maxUploadMb ?? SETTINGS_DEFAULTS.maxUploadMb,
    allowedFileTypes: value?.allowedFileTypes ?? SETTINGS_DEFAULTS.allowedFileTypes,
  };
}

const TOGGLES: { key: keyof SettingsShape; icon: keyof typeof Icon; title: string; desc: string }[] = [
  { key: 'publicSharingEnabled', icon: 'Share', title: 'Public sharing links', desc: 'Allow members to create links that unauthenticated visitors can open. Off prevents new public-link access.' },
  { key: 'externalAiEnabled', icon: 'Sparkles', title: 'External AI providers', desc: 'Permit language-AI features to use configured cloud models when a member opts in. Off restricts those requests to the configured local provider endpoint.' },
  { key: 'locationIndexing', icon: 'Cloud', title: 'Location indexing', desc: 'Read GPS metadata to build a map and place albums. Coordinates remain in Aerie and are cleared from the index when this is disabled.' },
];

function Toggle({ label, on, onChange }: { label: string; on: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" onClick={() => onChange(!on)} role="switch" aria-checked={on} aria-label={label}
      className={cx('relative w-11 h-6 rounded-full transition-colors shrink-0', on ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge')}>
      <span className={cx('absolute top-0.5 left-0.5 w-5 h-5 rounded-full transition-transform', on ? 'translate-x-5 bg-ink-950' : 'bg-white')} />
    </button>
  );
}

function SettingsTab() {
  const [settings, setSettings] = useState<SettingsShape | null>(null);
  // Last-persisted values — used to send only changed keys (so the audit trail
  // records the precise setting(s) touched, not all six every time).
  const [baseline, setBaseline] = useState<SettingsShape | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirmErase, setConfirmErase] = useState(false);

  // Never show made-up values after a failed load: saving would compare against them.
  const load = () => {
    setFailed(false);
    api.admin.settings()
      .then((s: any) => { const merged = settingsFromApi(s); setSettings(merged); setBaseline(merged); })
      .catch(() => setFailed(true));
  };
  useEffect(load, []);

  const set = <K extends keyof SettingsShape>(k: K, v: SettingsShape[K]) => setSettings(s => s ? { ...s, [k]: v } : s);

  async function save(eraseConfirmed = false) {
    if (!settings || !baseline) return;
    if (!Number.isFinite(settings.maxUploadMb) || settings.maxUploadMb < 1) {
      toast('Invalid upload size', 'warning', 'Max upload size must be at least 1 MB.');
      return;
    }
    const changed: Partial<SettingsShape> = {};
    (Object.keys(settings) as (keyof SettingsShape)[]).forEach(k => {
      if (settings[k] !== baseline[k]) (changed as any)[k] = settings[k];
    });
    if (Object.keys(changed).length === 0) {
      toast('Nothing to save', 'info', 'No settings have changed.');
      return;
    }
    if (changed.locationIndexing === false && !eraseConfirmed) { setConfirmErase(true); return; }
    setSaving(true);
    try {
      await api.admin.saveSettings(changed);
      setBaseline(settings);
      toast('Settings saved', 'success', 'The changes are now in effect.');
    } catch (e: any) { toast('Save failed', 'error', adminError(e)); }
    finally { setSaving(false); }
  }

  if (!settings) return failed ? <LoadFailed what="settings" onRetry={load} /> : <PageLoader />;

  return (
    <div className="animate-fade-in max-w-3xl space-y-6">
      <div className="card p-1.5">
        {TOGGLES.map((t, i) => {
          const Ic = Icon[t.icon];
          const on = settings[t.key] as boolean;
          return (
            <div key={t.key} className={cx('flex items-start gap-4 p-4 rounded-xl', i !== TOGGLES.length - 1 && 'border-b border-white/[0.04]')}>
              <div className={cx('w-10 h-10 rounded-xl grid place-items-center shrink-0 transition-colors', on ? 'bg-brand-500/15 text-brand-400' : 'bg-ink-800 text-slate-500')}>
                <Ic size={18} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="font-medium text-white">{t.title}</div>
                <p className="muted text-sm mt-0.5 leading-relaxed">{t.desc}</p>
              </div>
              <Toggle label={t.title} on={on} onChange={v => set(t.key, v)} />
            </div>
          );
        })}
        <div className="flex items-start gap-4 p-4 rounded-xl border-t border-white/[0.04]">
          <div className="w-10 h-10 rounded-xl grid place-items-center shrink-0 bg-ink-800 text-slate-500">
            <Icon.Eye size={18} />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-white">Face recognition</span>
              <Badge color="slate">Per account</Badge>
            </div>
            <p className="muted text-sm mt-0.5 leading-relaxed">Everybody decides this for their own photos, in Photos under People. It is off until they turn it on, and it all stays on this server.</p>
          </div>
        </div>
      </div>

      <div className="card p-5 grid sm:grid-cols-2 gap-5">
        <Field label="Max upload size (MB)" hint="Largest single file members may upload.">
          <input className="input" type="number" min={1}
            value={Number.isFinite(settings.maxUploadMb) ? settings.maxUploadMb : ''}
            onChange={e => set('maxUploadMb', parseInt(e.target.value, 10))} />
        </Field>
        <Field label="Allowed file types" hint="Comma-separated extensions, or * for any.">
          <input className="input" value={settings.allowedFileTypes}
            onChange={e => set('allowedFileTypes', e.target.value)} placeholder="*  or  jpg, png, pdf" />
        </Field>
      </div>

      <div className="flex items-center gap-3">
        <button className="btn-primary" onClick={() => void save()} disabled={saving}>
          {saving && <Spinner size={16} />} Save settings
        </button>
        <span className="muted text-xs flex items-center gap-1.5"><Icon.Shield size={13} /> Privacy-first defaults minimize external data sharing.</span>
      </div>
      <ConfirmModal open={confirmErase} onClose={() => setConfirmErase(false)} onConfirm={() => void save(true)} danger
        title="Erase photo places?" confirmLabel="Save and erase"
        message="Turning off location indexing removes the places of everybody's photos from Aerie right away. The photos themselves do not change." />
    </div>
  );
}

// =============================================================================
// AUDIT LOG TAB
// =============================================================================
function actionMeta(action: string): { icon: keyof typeof Icon; color: string } {
  const a = action.toLowerCase();
  if (a.includes('login') || a.includes('auth')) return { icon: 'Shield', color: TONE.steel };
  if (a.includes('logout')) return { icon: 'Logout', color: TONE.quiet };
  if (a.includes('delete') || a.includes('remove') || a.includes('purge') || a.includes('deactiv')) return { icon: 'Trash', color: TONE.error };
  if (a.includes('restore')) return { icon: 'Refresh', color: TONE.done };
  if (a.includes('create') || a.includes('add') || a.includes('mkdir')) return { icon: 'Plus', color: TONE.done };
  if (a.includes('upload')) return { icon: 'Upload', color: TONE.sea };
  if (a.includes('download')) return { icon: 'Download', color: TONE.sea };
  if (a.includes('update') || a.includes('edit') || a.includes('rename') || a.includes('save') || a.includes('settings')) return { icon: 'Edit', color: TONE.ochre };
  if (a.includes('share')) return { icon: 'Share', color: TONE.clay };
  if (a.includes('move') || a.includes('copy')) return { icon: 'Files', color: TONE.quiet };
  return { icon: 'Info', color: TONE.quiet };
}
const humanize = (s: string) => s.replace(/[._]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

// Friendly labels for settings keys logged in admin_setting_changed targets.
const SETTING_LABELS: Record<string, string> = {
  publicSharingEnabled: 'Public sharing',
  externalAiEnabled: 'External AI providers',
  faceRecognition: 'Face recognition',
  locationIndexing: 'Location indexing',
  maxUploadMb: 'Max upload size',
  allowedFileTypes: 'Allowed file types',
};
const settingLabel = (k: string) => SETTING_LABELS[k] || humanize(k.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));

// Render an audit event's Target consistently: resolve numeric user IDs
// (admin_user_updated / _deleted) to usernames, and turn the raw JSON key
// array in admin_setting_changed into a readable list.
function formatTarget(e: AuditEvent, userMap: Record<number, string>): React.ReactNode {
  const t = e.target;
  if (!t) return <span className="text-slate-500">—</span>;
  if (e.action === 'admin_user_updated' || e.action === 'admin_user_deleted'
    || e.action === 'admin_user_deactivated' || e.action === 'admin_user_restored' || e.action === 'admin_2fa_reset') {
    const id = Number(t);
    if (Number.isInteger(id) && String(id) === t.trim()) {
      return userMap[id] || `User #${id}`;
    }
    return t;
  }
  if (e.action === 'admin_setting_changed') {
    try {
      const keys = JSON.parse(t);
      if (Array.isArray(keys) && keys.length) return keys.map(k => settingLabel(String(k))).join(', ');
    } catch { /* fall through to generic */ }
    // No usable key detail — don't imply every setting changed.
    return 'Settings updated';
  }
  return t;
}

const AUDIT_PAGE = 200;
const AUDIT_MAX = 500; // the server never returns more than this

function AuditTab() {
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [userMap, setUserMap] = useState<Record<number, string>>({});
  const [q, setQ] = useState('');
  const [limit, setLimit] = useState(AUDIT_PAGE);
  const [loadingMore, setLoadingMore] = useState(false);
  // Whether the last fetch returned a full page — i.e. more rows may exist.
  const [hasMore, setHasMore] = useState(false);

  const [failed, setFailed] = useState(false);

  const load = () => {
    setFailed(false);
    api.activity(AUDIT_PAGE).then(e => { setEvents(e); setHasMore(e.length >= AUDIT_PAGE); }).catch(() => setFailed(true));
  };
  useEffect(() => {
    load();
    // Used to resolve numeric user-IDs in targets back to usernames.
    api.admin.users()
      .then(us => setUserMap(Object.fromEntries(us.map(u => [u.id, u.username]))))
      .catch(() => {});
  }, []);

  async function loadMore() {
    const next = Math.min(limit + AUDIT_PAGE, AUDIT_MAX);
    setLoadingMore(true);
    try {
      const e = await api.activity(next);
      setEvents(e);
      setLimit(next);
      setHasMore(e.length >= next && next < AUDIT_MAX);
    } catch { toast('Could not load more', 'error'); }
    finally { setLoadingMore(false); }
  }

  const filtered = useMemo(() => {
    if (!events) return [];
    const sorted = [...events].sort((a, b) => +new Date(b.ts) - +new Date(a.ts));
    const s = q.trim().toLowerCase();
    if (!s) return sorted;
    return sorted.filter(e => [e.username, e.action, e.target, e.ip].filter(Boolean).some(x => String(x).toLowerCase().includes(s)));
  }, [events, q]);

  if (!events) return failed ? <LoadFailed what="audit log" onRetry={load} /> : <PageLoader />;
  const more = hasMore && (
    <button className="btn-ghost" onClick={loadMore} disabled={loadingMore}>
      {loadingMore && <Spinner size={16} />} {q ? 'Search older events' : 'Load more'}
    </button>
  );

  return (
    <div className="animate-fade-in">
      <div className="flex items-center gap-3 mb-4">
        <div className="relative flex-1 max-w-sm">
          <Icon.Filter size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
          <input className="input pl-9" placeholder="Filter by user, action, target, IP…" aria-label="Filter the audit log" value={q} onChange={e => setQ(e.target.value)} />
        </div>
        <div className="muted text-sm ml-auto hidden sm:block">{filtered.length} event{filtered.length !== 1 && 's'}</div>
      </div>

      {events.length === 0 ? (
        <EmptyState icon={<Icon.Clock size={28} />} title="No activity yet" subtitle="Audit events will appear here as members use Aerie." />
      ) : filtered.length === 0 ? (
        <EmptyState icon={<Icon.Search size={28} />} title="No matching events" subtitle={hasMore ? `Searched the last ${events.length} events.` : 'Try a different filter term.'} action={more || undefined} />
      ) : (
        <>
        {/* Mobile: stacked cards */}
        <div className="md:hidden space-y-2.5">
          {filtered.map(e => {
            const m = actionMeta(e.action);
            const Ic = Icon[m.icon];
            return (
              <div key={e.id} className="card p-3.5">
                <div className="flex items-start gap-3">
                  <span className="w-8 h-8 rounded-lg grid place-items-center shrink-0 mt-0.5" style={{ background: `${m.color}22`, color: m.color }}>
                    <Ic size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-slate-200 truncate">{humanize(e.action)}</span>
                      <span className="text-xs text-slate-500 shrink-0 whitespace-nowrap" title={new Date(parseUtcTs(e.ts)).toLocaleString(currentLocale())}>{formatRelative(parseUtcTs(e.ts))}</span>
                    </div>
                    {e.target && <p className="text-xs text-slate-400 font-mono truncate mt-0.5" title={e.target}>{formatTarget(e, userMap)}</p>}
                    <p className="text-[11px] text-slate-500 font-mono mt-1">{e.username || '—'}{e.ip ? ` · ${e.ip}` : ''}</p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        {/* Desktop: table */}
        <div className="card !p-0 overflow-hidden hidden md:block">
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[760px]">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-white/[0.06]">
                  <th className="font-medium px-5 py-3">Action</th>
                  <th className="font-medium px-4 py-3">User</th>
                  <th className="font-medium px-4 py-3">Target</th>
                  <th className="font-medium px-4 py-3">IP</th>
                  <th className="font-medium px-4 py-3 text-right">When</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(e => {
                  const m = actionMeta(e.action);
                  const Ic = Icon[m.icon];
                  return (
                    <tr key={e.id} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02] transition-colors">
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-2.5">
                          <span className="w-7 h-7 rounded-lg grid place-items-center shrink-0" style={{ background: `${m.color}22`, color: m.color }}>
                            <Ic size={14} />
                          </span>
                          <span className="font-medium text-slate-200">{humanize(e.action)}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-slate-300 font-mono text-xs">{e.username || '—'}</td>
                      <td className="px-4 py-3 text-slate-400 font-mono text-xs max-w-[280px] truncate" title={e.target}>{formatTarget(e, userMap)}</td>
                      <td className="px-4 py-3 text-slate-500 font-mono text-xs">{e.ip || '—'}</td>
                      <td className="px-4 py-3 text-slate-400 text-right whitespace-nowrap" title={new Date(parseUtcTs(e.ts)).toLocaleString(currentLocale())}>{formatRelative(parseUtcTs(e.ts))}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        {more && <div className="flex justify-center mt-4">{more}</div>}
        {!hasMore && events.length >= AUDIT_PAGE && (
          <p className="text-center muted text-xs mt-4">{events.length >= AUDIT_MAX ? `Only the last ${AUDIT_MAX} events are shown here.` : 'End of the audit trail.'}</p>
        )}
        </>
      )}
    </div>
  );
}

// =============================================================================
// ROOT
// =============================================================================
const TABS: { id: Tab; label: string; icon: keyof typeof Icon }[] = [
  { id: 'users', label: 'Users', icon: 'Admin' },
  { id: 'settings', label: 'Settings', icon: 'Settings' },
  { id: 'audit', label: 'Audit Log', icon: 'Clock' },
];

export default function Admin() {
  const { user } = useAuth();
  const [tab, setTab] = useState<Tab>('users');

  if (!user || user.role !== 'admin') {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Admin" subtitle="Control panel" icon={<NavIcon.Admin size={26} />} />
        <div className="mt-10">
          <EmptyState icon={<Icon.Shield size={30} />} title="Admins only"
            subtitle="You don't have permission to view the control panel. Ask an administrator if you need access." />
        </div>
      </div>
    );
  }

  return (
    <div className="animate-fade-in">
      <PageHeader title="Control panel" subtitle="Manage members, privacy, and the audit trail for your private cloud."
        icon={<NavIcon.Admin size={26} />} />

      <div className="flex items-center gap-1 p-1 rounded-xl bg-ink-900 border border-white/[0.05] w-fit max-w-full overflow-x-auto mb-6">
        {TABS.map(t => {
          const Ic = Icon[t.icon];
          const active = tab === t.id;
          return (
            <button key={t.id} onClick={() => setTab(t.id)} aria-pressed={active}
              className={cx('flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-all shrink-0',
                active ? 'bg-white font-semibold text-ink-950' : 'text-slate-400 hover:text-white hover:bg-ink-700')}>
              <Ic size={16} /> {t.label}
            </button>
          );
        })}
      </div>

      {tab === 'users' && <UsersTab me={user} />}
      {/* Settings stays mounted so in-progress edits survive a tab switch
          (they were previously discarded on unmount). */}
      <div className={cx(tab !== 'settings' && 'hidden')}><SettingsTab /></div>
      {tab === 'audit' && <AuditTab />}
    </div>
  );
}
