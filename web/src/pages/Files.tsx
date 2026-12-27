import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { enqueueUploads } from '../lib/upload-queue';
import { useBackToClose } from '../lib/back-close';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatBytes, formatRelative, formatDate, copyText, plural } from '../lib/utils';
import { useAuth, usePlayerControls, toast, useToasts } from '../lib/store';
import { Spinner, PageLoader, EmptyState, PageHeader, Modal, Menu, ProgressBar, Badge, ConfirmModal } from '../components/ui';
import { SharedSpaces } from '../components/SharedSpaces';
import type { AccountSharePermission, CraftApp, FileEntry, FileListing, StorageUsage, FileKind, Share } from '../lib/model';
import { TONE } from '../lib/tones';
import { appsFor, craftApps, studioUrl } from '../lib/craft';

import { currentLocale } from '../lib/i18n';
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Tab = 'files' | 'recent' | 'starred' | 'shared' | 'trash';

const TABS: { key: Tab; label: string; icon: React.ReactNode }[] = [
  { key: 'files', label: 'My Files', icon: <Icon.Folder size={17} /> },
  { key: 'recent', label: 'Recent', icon: <Icon.Clock size={17} /> },
  { key: 'starred', label: 'Starred', icon: <Icon.Star size={17} /> },
  { key: 'shared', label: 'Shared', icon: <Icon.Share size={17} /> },
  { key: 'trash', label: 'Trash', icon: <Icon.Trash size={17} /> },
];

function kindIcon(kind: FileKind, size = 20) {
  switch (kind) {
    case 'folder': return <Icon.Folder size={size} />;
    case 'image': return <Icon.Image size={size} />;
    case 'video': return <Icon.Video size={size} />;
    case 'audio': return <Icon.Music size={size} />;
    case 'spreadsheet': case 'csv': return <Icon.Sheet size={size} />;
    case 'document': case 'markdown': case 'text': case 'pdf': return <Icon.Doc size={size} />;
    case 'code': return <Icon.Doc size={size} />;
    case 'archive': return <Icon.Doc size={size} />;
    default: return <Icon.Doc size={size} />;
  }
}

// Tint used for the icon tile per kind, keeps the grid colourful but cohesive.
function kindColor(kind: FileKind): string {
  switch (kind) {
    case 'folder': return TONE.clay;
    case 'image': return TONE.ochre;
    case 'video': return TONE.steel;
    case 'audio': return TONE.bone;
    case 'spreadsheet': case 'csv': return TONE.done;
    case 'document': case 'markdown': case 'text': return TONE.sea;
    case 'pdf': return TONE.rose;
    case 'code': return TONE.sea;
    default: return TONE.quiet;
  }
}

const IMG_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i;
const TEXT_KINDS: FileKind[] = ['text', 'markdown', 'code'];

function isThumbable(e: FileEntry) {
  return e.kind === 'image' || e.kind === 'video';
}

// In the Android app a download is handed to the phone's own browser, which has
// no Aerie session, so a plain /api/files/raw link answers 401 there and nothing
// is saved. The app asks for a short-lived ticket link instead; browsers keep
// the direct link, which their own session cookie authorises.
async function nativeDownload(path: string) {
  try {
    const link = await api.files.downloadLink(path);
    window.location.assign(new URL(link.url, window.location.origin).toString());
    const mb = link.sizeBytes > 0 ? `${Math.max(1, Math.round(link.sizeBytes / 1048576))} MB` : '';
    toast('Download started', 'success', [link.filename, mb, 'see your downloads'].filter(Boolean).join(' · '));
  } catch (e: any) {
    toast('Download failed', 'error', e?.message);
  }
}

function triggerDownload(path: string) {
  if ((window as any).CloudBoxNative) { void nativeDownload(path); return; }
  const a = document.createElement('a');
  a.href = api.files.rawUrl(path, true);
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const FILE_ERRORS: Record<string, string> = {
  already_exists: 'There is already something with this name in that folder.',
  restore_destination_exists: 'There is already something with this name in the original folder. Rename or move that one first.',
  invalid_name: 'This name cannot be used. Leave out / and \\ and other special signs.',
  invalid_move_destination: 'A folder cannot be moved into itself.',
  invalid_copy_destination: 'A folder cannot be copied into itself.',
  not_found: 'It is no longer there. It may have been moved or deleted.',
  destination_not_folder: 'That folder no longer exists.',
  trash_content_missing: 'The contents are no longer in Trash.',
  storage_quota_exceeded: 'Your storage is full. Delete something first.',
  storage_device_full: 'The storage is full.',
};
function fileError(error: any): string {
  if (error instanceof TypeError) return 'No connection. Check your internet and try again.';
  return FILE_ERRORS[error?.message] || error?.message || 'Please try again.';
}

// Long-press → enter/toggle selection on touch devices. Suppresses the tap that
// follows so a long-press never also opens the item.
function useLongPress(onLong: () => void, onRightClick: () => void, ms = 420) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  const touching = useRef(false);
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  const fire = () => { clear(); fired.current = true; onLong(); try { (navigator as any).vibrate?.(15); } catch {} };
  const end = () => { touching.current = false; clear(); };
  return {
    fired,
    // Android also sends a context menu event for the same long press: it must
    // not switch the selection back off.
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      if (!touching.current && (e.nativeEvent as PointerEvent).pointerType !== 'touch') onRightClick();
      else if (!fired.current) fire();
    },
    handlers: {
      onTouchStart: () => { touching.current = true; fired.current = false; clear(); timer.current = setTimeout(fire, ms); },
      onTouchMove: clear,
      onTouchEnd: end,
      onTouchCancel: end,
    },
  };
}

// ---------------------------------------------------------------------------
// Folder picker (used for Move / Copy)
// ---------------------------------------------------------------------------

/** "/a/b/c.txt" → "/a/b"; the root for anything at top level or unknown. */
export function parentFolder(entryPath?: string): string {
  const parts = (entryPath || '').split('/').filter(Boolean);
  return parts.length > 1 ? '/' + parts.slice(0, -1).join('/') : '/';
}

function FolderPicker({ open, title, onClose, onPick, actionLabel, initialPath = '/', moving = [] }:
  { open: boolean; title: string; onClose: () => void; onPick: (dir: string) => void; actionLabel: string;
    /** Where browsing starts: the folder the user is in, not Home. */
    initialPath?: string;
    /** Items being moved: they cannot go into themselves or to where they already are. */
    moving?: string[] }) {
  const [path, setPath] = useState('/');
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    api.files.list(path, 'name', 'asc')
      .then(next => { if (active) setListing(next); })
      .catch(() => { if (active) { setListing(null); setFailed(true); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [path, open]);

  useEffect(() => { if (open) setPath(initialPath || '/'); }, [open]);

  const folders = (listing?.entries || []).filter(e => e.isFolder && !moving.includes(e.path));
  const alreadyHere = moving.length > 0 && moving.every(p => parentFolder(p) === path);

  return (
    <Modal open={open} onClose={onClose} title={title} size="md"
      footer={<>
        <button className="btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={loading || failed || alreadyHere} onClick={() => onPick(path)}>{actionLabel} here</button>
      </>}>
      <div className="flex items-center gap-1 flex-wrap text-sm mb-3">
        {(listing?.breadcrumbs || [{ name: 'Home', path: '/' }]).map((b, i) => (
          <React.Fragment key={b.path}>
            {i > 0 && <Icon.ChevronRight size={13} className="text-slate-500" />}
            <button className={cx('px-1.5 py-0.5 rounded hover:bg-white/[0.06]', b.path === path ? 'text-white font-medium' : 'text-slate-400')}
              onClick={() => setPath(b.path)}>{i === 0 ? 'Home' : b.name}</button>
          </React.Fragment>
        ))}
      </div>
      <div className="rounded-xl border border-white/[0.06] bg-ink-900/60 max-h-72 overflow-y-auto min-h-[8rem]">
        {loading ? (
          <div className="grid place-items-center py-10 text-brand-400"><Spinner /></div>
        ) : failed ? (
          <div className="grid place-items-center py-10 text-center text-sm muted">This folder could not be loaded.</div>
        ) : folders.length === 0 ? (
          <div className="grid place-items-center py-10 text-center text-sm muted">No subfolders here</div>
        ) : folders.map(f => (
          <button key={f.path} onClick={() => setPath(f.path)}
            className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left hover:bg-white/[0.05] transition-colors border-b border-white/[0.03] last:border-0">
            <Icon.Folder size={17} className="text-brand-400 shrink-0" />
            <span className="text-sm text-slate-200 truncate flex-1">{f.name}</span>
            <Icon.ChevronRight size={15} className="text-slate-500" />
          </button>
        ))}
      </div>
      <p className="text-xs muted mt-3">Destination: <span className="text-slate-300 font-mono">{path}</span>{alreadyHere && ' · it is already here, choose another folder'}</p>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Preview modal
// ---------------------------------------------------------------------------

function PreviewModal({ entry, onClose }: { entry: FileEntry; onClose: () => void }) {
  const nav = useNavigate();
  const player = usePlayerControls();
  const [text, setText] = useState<string | null>(null);
  const wantsText = TEXT_KINDS.includes(entry.kind);
  const [loadingText, setLoadingText] = useState(wantsText);
  const [imageState, setImageState] = useState<'full' | 'thumb' | 'failed'>('full');

  useEffect(() => {
    if (!wantsText) return;
    setLoadingText(true);
    api.files.content(entry.path)
      .then(r => setText(r.content))
      .catch(() => setText(null))
      .finally(() => setLoadingText(false));
  }, [entry.path, wantsText]);

  const raw = api.files.rawUrl(entry.path);

  const body = (() => {
    if (imageState !== 'failed' && (entry.kind === 'image' || IMG_EXT.test(entry.name))) {
      return <div className="grid place-items-center bg-ink-950 rounded-xl overflow-hidden">
        {/* Phone photos such as HEIC do not open in every browser; their thumbnail does. */}
        <img src={imageState === 'full' ? raw : api.files.thumbUrl(entry.path)} className="max-h-[65vh] w-auto object-contain" alt={entry.name}
          onError={() => setImageState(state => state === 'full' ? 'thumb' : 'failed')} />
      </div>;
    }
    if (entry.kind === 'video') {
      return <video src={raw} controls autoPlay className="w-full max-h-[65vh] rounded-xl bg-black" />;
    }
    if (entry.kind === 'audio') {
      return <div className="py-10 px-6 grid place-items-center bg-ink-900/60 rounded-xl">
        <div className="w-20 h-20 rounded-2xl bg-ink-700 grid place-items-center text-brand-500 mb-5"><Icon.Music size={34} /></div>
        <p className="text-sm text-slate-300 text-center mb-4">Play this file in Aerie’s persistent player so it keeps playing while you browse.</p>
        <button className="btn-primary" onClick={() => {
          player.playTrack({ id: entry.id, title: entry.name, subtitle: entry.parent, streamUrl: raw, kind: 'music' });
          onClose();
        }}><Icon.Play size={16} /> Play audio</button>
      </div>;
    }
    if (entry.kind === 'pdf') {
      return <iframe src={raw} title={entry.name} className="w-full h-[65vh] rounded-xl bg-paper" />;
    }
    if (wantsText) {
      if (loadingText) return <div className="grid place-items-center py-16 text-brand-400"><Spinner /></div>;
      return <pre className="text-[13px] leading-relaxed text-slate-200 bg-ink-950 rounded-xl p-4 max-h-[65vh] overflow-auto whitespace-pre-wrap font-mono border border-white/[0.05]">{text ?? 'Unable to load file contents.'}</pre>;
    }
    // Fallback download card
    return (
      <div className="grid place-items-center text-center py-12 px-6 bg-ink-900/60 rounded-xl">
        <div className="w-16 h-16 rounded-2xl grid place-items-center mb-4" style={{ background: `${kindColor(entry.kind)}22`, color: kindColor(entry.kind) }}>{kindIcon(entry.kind, 30)}</div>
        <p className="text-white font-medium">{entry.name}</p>
        <p className="muted text-sm mt-1">{formatBytes(entry.size)} · No inline preview available</p>
        <button className="btn-primary mt-5" onClick={() => triggerDownload(entry.path)}><Icon.Download size={16} /> Download</button>
      </div>
    );
  })();

  const [craft, setCraft] = useState<CraftApp[]>([]);
  useEffect(() => { let on = true; craftApps().then(a => { if (on) setCraft(a); }); return () => { on = false; }; }, []);
  const craftMatches = appsFor(craft, entry.name);
  const craftButtons = craftMatches.slice(0, 2).map(a => (
    <button key={a.id} className="btn-secondary" onClick={() => nav(studioUrl(a.id, entry.path))} title={`Open in ${a.name}`}>
      <Icon.Edit size={15} /> <span className="hidden sm:inline">{a.name}</span>
    </button>
  ));

  const openActions: React.ReactNode = (() => {
    if (entry.kind === 'document' || entry.kind === 'markdown' || entry.kind === 'text') {
      return <button className="btn-secondary" onClick={() => nav(`/documents?path=${encodeURIComponent(entry.path)}`)}><Icon.Edit size={15} /> <span className="hidden sm:inline">Open in editor</span></button>;
    }
    if (entry.kind === 'spreadsheet' || entry.kind === 'csv') {
      return <button className="btn-secondary" onClick={() => nav(`/spreadsheets?path=${encodeURIComponent(entry.path)}`)}><Icon.Edit size={15} /> <span className="hidden sm:inline">Open in editor</span></button>;
    }
    if (entry.kind === 'image') {
      return <>
        {craftButtons}
        <button className="btn-secondary" onClick={() => nav(`/image-editor?path=${encodeURIComponent(entry.path)}`)}><Icon.Crop size={15} /> <span className="hidden sm:inline">AI Retouch</span></button>
        <button className="btn-secondary" onClick={() => nav('/ai-images')}><Icon.Sparkles size={15} /> <span className="hidden sm:inline">AI Studio</span></button>
      </>;
    }
    if (entry.kind === 'audio') {
      return <><button className="btn-secondary" onClick={() => {
        player.playTrack({ id: entry.id, title: entry.name, subtitle: entry.parent, streamUrl: raw, kind: 'music' });
        onClose();
      }}><Icon.Play size={15} /> <span className="hidden sm:inline">Play in player</span></button>{craftButtons}</>;
    }
    // Video, PDF, SVG, PSD …: whichever Craft app opens it.
    return craftButtons.length ? <>{craftButtons}</> : null;
  })();

  return (
    <Modal open onClose={onClose} title={entry.name} size="xl"
      footer={<>
        {openActions}
        <button className="btn-secondary" onClick={() => triggerDownload(entry.path)}><Icon.Download size={15} /> <span className="hidden sm:inline">Download</span></button>
        <button className="btn-primary" onClick={onClose}>Done</button>
      </>}>
      <div className="flex items-center gap-3 mb-4 text-xs">
        <Badge color="slate">{entry.kind}</Badge>
        <span className="muted">{formatBytes(entry.size)}</span>
        <span className="text-slate-500">·</span>
        <span className="muted">Modified {formatRelative(entry.modifiedAt)}</span>
      </div>
      {body}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Share modal
// ---------------------------------------------------------------------------

const EXPIRY_OPTS: { label: string; days: number }[] = [
  { label: 'Never', days: 0 },
  { label: '1 day', days: 1 },
  { label: '7 days', days: 7 },
  { label: '30 days', days: 30 },
];

function ShareModal({ entry, onClose, onChanged }: { entry: FileEntry; onClose: () => void; onChanged: () => void }) {
  const currentUser = useAuth(state => state.user);
  const [mode, setMode] = useState<'household' | 'link'>('household');
  const [people, setPeople] = useState<{ id: number; username: string; displayName: string; avatarColor: string }[]>([]);
  const [recipientId, setRecipientId] = useState<number | null>(null);
  const [permission, setPermission] = useState<AccountSharePermission>('viewer');
  const [accountCreating, setAccountCreating] = useState(false);
  const [accountSharedWith, setAccountSharedWith] = useState<string | null>(null);
  const [allowDownload, setAllowDownload] = useState(true);
  const [usePassword, setUsePassword] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [expiryDays, setExpiryDays] = useState(0);
  const [creating, setCreating] = useState(false);
  // The server's own minimum. Without it an empty field would make an open link.
  const passwordMissing = usePassword && password.trim().length < 8;
  const [share, setShare] = useState<Share | null>(null);

  // Always show the full absolute public URL now that /s/:id share pages work,
  // even if the backend returns a relative path.
  const publicUrl = share ? `${window.location.origin}/s/${share.id}` : '';

  useEffect(() => {
    let active = true;
    api.users().then(users => {
      if (!active) return;
      const available = users.filter(user => user.id !== currentUser?.id);
      setPeople(available);
      setRecipientId(value => value ?? available[0]?.id ?? null);
    }).catch(() => { if (active) setPeople([]); });
    return () => { active = false; };
  }, [currentUser?.id]);

  const createAccountShare = async () => {
    if (!recipientId) return;
    setAccountCreating(true);
    try {
      const grant = await api.accountShares.create(entry.path, recipientId, permission);
      setAccountSharedWith(grant.recipient?.displayName || people.find(person => person.id === recipientId)?.displayName || 'Household member');
      onChanged();
      toast('Shared with household member', 'success', permission === 'editor' ? 'They can now view and edit this shared space.' : 'They can now view this shared space.');
    } catch (error: any) {
      toast('Could not share with this person', 'error', error?.message === 'already_shared_with_recipient'
        ? 'This item is already shared with that household member.' : error?.message);
    } finally { setAccountCreating(false); }
  };

  const create = async () => {
    if (passwordMissing) return;
    setCreating(true);
    try {
      const expiresAt = expiryDays ? new Date(Date.now() + expiryDays * 86400000).toISOString() : null;
      const s = await api.shares.create({
        path: entry.path, name: entry.name, type: 'link', permission: 'view', allowDownload,
        password: usePassword ? password.trim() : undefined,
        expiresAt,
      });
      setShare(s);
      onChanged();
      toast('Share link created', 'success');
    } catch {
      toast('Could not create share link', 'error', 'Please try again. If it keeps failing, public links may be switched off on this server.');
    } finally {
      setCreating(false);
    }
  };

  const copyLink = async () => {
    if (!publicUrl) return;
    const ok = await copyText(publicUrl);
    toast(ok ? 'Link copied' : 'Copy failed', ok ? 'success' : 'error');
  };

  return (
    <Modal open onClose={onClose} title={`Share “${entry.name}”`} size="md"
      footer={mode === 'household'
        ? accountSharedWith
          ? <button className="btn-primary" onClick={onClose}>Done</button>
          : <><button className="btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn-primary" onClick={createAccountShare} disabled={accountCreating || !recipientId}>
                {accountCreating ? <Spinner size={16} /> : <Icon.Share size={15} />} Share privately
              </button></>
        : share
          ? <button className="btn-primary" onClick={onClose}>Done</button>
          : <><button className="btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn-primary" onClick={create} disabled={creating || passwordMissing}>{creating ? <Spinner size={16} /> : <Icon.Link size={15} />} Create link</button></>}>
      <div className="flex rounded-xl bg-ink-950 p-1 mb-4" role="tablist" aria-label="Sharing method">
        <button role="tab" aria-selected={mode === 'household'} onClick={() => setMode('household')}
          className={cx('flex-1 rounded-lg px-3 py-2 text-sm transition-colors', mode === 'household' ? 'bg-white font-semibold text-ink-950' : 'text-slate-400 hover:text-white')}>Household member</button>
        <button role="tab" aria-selected={mode === 'link'} onClick={() => setMode('link')}
          className={cx('flex-1 rounded-lg px-3 py-2 text-sm transition-colors', mode === 'link' ? 'bg-white font-semibold text-ink-950' : 'text-slate-400 hover:text-white')}>Public link</button>
      </div>

      {mode === 'household' ? accountSharedWith ? (
        <div className="animate-fade-in rounded-xl border border-accent-green/20 bg-accent-green/10 p-4">
          <div className="flex items-center gap-2 text-accent-green"><Icon.Check size={18} /><p className="font-medium">Shared with {accountSharedWith}</p></div>
          <p className="text-sm text-slate-300 mt-2">Access is private to their Aerie account and can be changed or revoked from Shared.</p>
        </div>
      ) : (
        <div className="space-y-4">
          {people.length ? <>
            <div><label className="section-title block mb-2" htmlFor="share-recipient">Person</label>
              <select id="share-recipient" className="input" value={recipientId || ''} onChange={event => setRecipientId(Number(event.target.value))}>
                {people.map(person => <option key={person.id} value={person.id}>{person.displayName} (@{person.username})</option>)}
              </select></div>
            <div><span className="section-title block mb-2">Access</span><div className="grid grid-cols-2 gap-2">
              <button onClick={() => setPermission('viewer')} aria-pressed={permission === 'viewer'} className={cx('rounded-xl border p-3 text-left', permission === 'viewer' ? 'border-brand-500 bg-ink-700' : 'border-edge bg-ink-900')}>
                <span className="text-sm text-white block">Viewer</span><span className="text-xs muted">Open and download</span></button>
              <button onClick={() => setPermission('editor')} aria-pressed={permission === 'editor'} className={cx('rounded-xl border p-3 text-left', permission === 'editor' ? 'border-brand-500 bg-ink-700' : 'border-edge bg-ink-900')}>
                <span className="text-sm text-white block">Editor</span><span className="text-xs muted">Add and change items</span></button>
            </div></div>
            <div className="rounded-xl border border-white/[0.06] bg-ink-900/60 px-3 py-2.5 text-xs text-slate-300">
              Access inherits through every item inside this {entry.isFolder ? 'folder' : 'file'}. Changes use your storage quota, versions, and recoverable Trash.
            </div>
          </> : <div className="rounded-xl border border-white/[0.06] p-4 text-sm muted">There are no other active household accounts to share with.</div>}
        </div>
      ) : share ? (
        <div className="animate-fade-in">
          <p className="text-sm muted mb-2">Anyone with this link can access “{share.name}”.</p>
          <div className="flex items-center gap-2 rounded-xl border border-white/[0.08] bg-ink-950 p-2">
            <Icon.Link size={16} className="text-brand-400 ml-1 shrink-0" />
            <input readOnly value={publicUrl} onFocus={e => e.target.select()}
              className="flex-1 bg-transparent text-sm text-slate-200 outline-none font-mono truncate min-w-0" />
            <button className="btn-secondary !py-1.5 !px-3 shrink-0" onClick={copyLink}><Icon.Copy size={14} /> Copy</button>
          </div>
          <div className="flex items-center gap-2 mt-4 flex-wrap text-xs">
            <Badge color="cyan">{share.permission}</Badge>
            {share.allowDownload ? <Badge color="slate">Download allowed</Badge> : <Badge color="amber">No download</Badge>}
            {share.hasPassword && <Badge color="amber"><Icon.Shield size={11} /> Password</Badge>}
            {share.expiresAt && <Badge color="slate"><Icon.Clock size={11} /> Expires {formatDate(share.expiresAt)}</Badge>}
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="rounded-xl border border-white/[0.06] bg-ink-900/60 px-3 py-2.5 text-sm text-slate-300">
            With a public link people can look, not change anything. To let a family member make changes, use Household member.
          </div>

          <div>
            <label className="section-title block mb-2">Link expires</label>
            <div className="flex gap-2 flex-wrap">
              {EXPIRY_OPTS.map(o => (
                <button key={o.days} onClick={() => setExpiryDays(o.days)}
                  className={cx('chip', expiryDays === o.days && 'chip-on')}>{o.label}</button>
              ))}
            </div>
          </div>

          <label className="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" checked={allowDownload} onChange={e => setAllowDownload(e.target.checked)}
              className="w-4 h-4 rounded accent-brand-500" />
            <span className="text-sm text-slate-300">Allow downloads</span>
          </label>

          <div>
            <label className="flex items-center gap-3 cursor-pointer">
              <input type="checkbox" checked={usePassword} onChange={e => setUsePassword(e.target.checked)}
                className="w-4 h-4 rounded accent-brand-500" />
              <span className="text-sm text-slate-300">Password protect</span>
            </label>
            {usePassword && (<>
              <div className="mt-2.5 relative animate-fade-in">
                <Icon.Shield size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input type={showPassword ? 'text' : 'password'} value={password} onChange={e => setPassword(e.target.value)} autoFocus
                  autoComplete="new-password" maxLength={256} aria-describedby="share-password-hint" aria-label="Share password" placeholder="Set a password" className="input w-full !pl-9 !pr-10" />
                <button type="button" className="absolute right-1.5 top-1/2 -translate-y-1/2 icon-btn !w-8 !h-8" onClick={() => setShowPassword(v => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'} aria-pressed={showPassword}><Icon.Eye size={15} /></button>
              </div>
              <p id="share-password-hint" className="text-xs muted mt-1.5">Use at least 8 characters.</p>
            </>)}
          </div>
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Version history modal
// ---------------------------------------------------------------------------

function VersionsModal({ entry, onClose, onRestored }: { entry: FileEntry; onClose: () => void; onRestored: () => void }) {
  const [versions, setVersions] = useState<any[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setVersions(null);
    setLoadError(false);
    api.files.versions(entry.path)
      .then(items => { if (alive) setVersions(items); })
      .catch(() => { if (alive) setLoadError(true); });
    return () => { alive = false; };
  }, [entry.path]);

  const restore = async (id: string) => {
    setBusy(id);
    try {
      // Resolve the revision immediately before the write. This works for
      // binary and large files without trying to open them in the text API.
      const current = await api.files.revision(entry.path);
      await api.files.restoreVersion(entry.path, id, current.revision);
      toast('Version restored', 'success');
      onRestored();
      onClose();
    } catch (error: any) {
      toast(error?.message === 'revision_conflict' ? 'File changed before restore' : 'Restore failed', 'error',
        error?.message === 'revision_conflict'
          ? 'Nothing was overwritten. Refresh version history and try again.'
          : error?.message);
    } finally { setBusy(null); }
  };

  return (
    <Modal open onClose={onClose} title={`Version history — ${entry.name}`} size="md">
      {loadError ? (
        <EmptyState icon={<Icon.Warning size={26} />} title="Couldn't load version history"
          subtitle="Check your connection and try opening version history again." />
      ) : versions === null ? (
        <div className="grid place-items-center py-10 text-brand-400"><Spinner /></div>
      ) : versions.length === 0 ? (
        <EmptyState icon={<Icon.Clock size={26} />} title="No previous versions" subtitle="Versions appear here once this file is edited." />
      ) : (
        <div className="divide-y divide-white/[0.05]">
          {versions.map((v, i) => (
            <div key={v.id || i} className="flex items-center gap-3 py-3">
              <div className="w-9 h-9 rounded-lg bg-white/[0.05] grid place-items-center text-slate-400 shrink-0"><Icon.Clock size={16} /></div>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-white truncate">{v.author || 'Edit'}</p>
                <p className="text-xs muted">{formatDate(v.createdAt)} · {formatBytes(v.sizeBytes || 0)}</p>
              </div>
              <button className="btn-secondary !py-1.5" disabled={busy !== null} onClick={() => restore(v.id)}>
                {busy === v.id ? <Spinner size={14} /> : <Icon.Refresh size={14} />} Restore
              </button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

// Recursively walk dropped DataTransferItem entries (files + folders) into a
// flat list of files with their relative paths, so folder drops keep structure.
function collectDropEntries(roots: any[]): Promise<{ files: File[]; rel: string[] }> {
  const files: File[] = [];
  const rel: string[] = [];
  const walk = (entry: any, prefix: string): Promise<void> => new Promise(resolve => {
    if (!entry) return resolve();
    if (entry.isFile) {
      entry.file((f: File) => { files.push(f); rel.push(prefix + entry.name); resolve(); }, () => resolve());
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const batch = () => reader.readEntries(async (es: any[]) => {
        if (!es.length) return resolve();
        for (const e of es) await walk(e, prefix + entry.name + '/');
        batch();
      }, () => resolve());
      batch();
    } else resolve();
  });
  return (async () => {
    for (const r of roots) await walk(r, '');
    return { files, rel };
  })();
}

let _uidSeq = 0;
const uid = () => `u${Date.now().toString(36)}_${_uidSeq++}`;

export default function Files() {
  const nav = useNavigate();
  const player = usePlayerControls();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') as Tab) || 'files';
  const path = params.get('path') || '/';
  const page = Math.max(0, Number(params.get('page')) || 0);
  const setPage = (value: number) => setParams(old => { const p = new URLSearchParams(old); p.set('page', String(value)); return p; });

  const [listing, setListing] = useState<FileListing | null>(null);
  const [craft, setCraft] = useState<CraftApp[]>([]);
  useEffect(() => { let on = true; craftApps().then(a => { if (on) setCraft(a); }); return () => { on = false; }; }, []);
  const [flatEntries, setFlatEntries] = useState<FileEntry[]>([]); // recent / starred
  const [shares, setShares] = useState<Share[]>([]);
  const [shareGeneration, setShareGeneration] = useState(0);
  const [trash, setTrash] = useState<any[]>([]);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [usageFailed, setUsageFailed] = useState(false);
  const loadUsage = () => {
    setUsageFailed(false);
    api.files.usage().then(setUsage).catch(() => setUsageFailed(true));
  };
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);

  const [view, setView] = useState<'grid' | 'list'>(() => (localStorage.getItem('cb_files_view') as any) || 'grid');
  const [sort, setSort] = useState<'name' | 'size' | 'modified'>('name');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dragOver, setDragOver] = useState(false);

  // modals
  const [newFolder, setNewFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [rename, setRename] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [preview, setPreview] = useState<FileEntry | null>(null);
  useEffect(() => {
    const item = params.get('item'); if (!item) return;
    let active = true;
    api.files.entry(item).then(entry => { if (active) setPreview(entry); })
      .catch(() => { if (active) toast('Could not open that file', 'error'); })
      // Leaving ?item= behind reopens the file on the next page and makes the same search hit do nothing.
      .finally(() => { if (active) setParams(old => { const p = new URLSearchParams(old); p.delete('item'); return p; }, { replace: true }); });
    return () => { active = false; };
  }, [params]);
  const [shareEntry, setShareEntry] = useState<FileEntry | null>(null);
  const [versionsEntry, setVersionsEntry] = useState<FileEntry | null>(null);
  const [confirmDel, setConfirmDel] = useState<{ paths: string[]; label: string } | null>(null);
  const [purgeTrashConfirm, setPurgeTrashConfirm] = useState<{ id: string; name: string } | null>(null);
  const [emptyTrashConfirm, setEmptyTrashConfirm] = useState(false);
  const [picker, setPicker] = useState<{ mode: 'move' | 'copy'; paths: string[] } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const loadSequenceRef = useRef(0);

  useEffect(() => { localStorage.setItem('cb_files_view', view); }, [view]);

  useEffect(() => { setSelected(new Set()); setQuery(''); }, [tab, path]);

  // ---- data loading --------------------------------------------------------
  const requestKey = `${tab}:${tab === 'files' ? `${path}:${sort}:${dir}:${page}:${query}` : ''}`;
  const activeRequestKeyRef = useRef(requestKey);
  activeRequestKeyRef.current = requestKey;
  const load = useCallback(async () => {
    // An action that started on a previous folder/tab can finish after
    // navigation. Its captured refresh must not supersede the new view.
    if (requestKey !== activeRequestKeyRef.current) return;
    const sequence = ++loadSequenceRef.current;
    const isCurrent = () => sequence === loadSequenceRef.current && requestKey === activeRequestKeyRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      if (tab === 'files') {
        const next = await api.files.list(path, sort, dir, { offset: page * 100, limit: 100, query });
        if (!isCurrent()) return;
        setListing(next);
      } else if (tab === 'recent') {
        const next = await api.files.recent(48);
        if (!isCurrent()) return;
        setFlatEntries(next);
      } else if (tab === 'starred') {
        const next = await api.files.starred();
        if (!isCurrent()) return;
        setFlatEntries(next);
      } else if (tab === 'shared') {
        const next = await api.shares.list();
        if (!isCurrent()) return;
        setShares(next);
      } else if (tab === 'trash') {
        const next = await api.files.trash();
        if (!isCurrent()) return;
        setTrash(next);
      }
      if (isCurrent()) setLoadedKey(requestKey);
    } catch (error: any) {
      if (!isCurrent()) return;
      setLoadError(fileError(error));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [tab, path, sort, dir, page, query, requestKey]);

  // Undo runs seconds later, perhaps in another folder: it refreshes what is on screen then.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => { const timer = setTimeout(() => void load(), query ? 200 : 0); return () => clearTimeout(timer); }, [load]);
  useEffect(() => { setSelected(new Set()); }, [page, query, sort, dir]);
  useEffect(loadUsage, []);

  // ---- navigation ----------------------------------------------------------
  const go = (nextTab: Tab, nextPath?: string) => {
    const p: Record<string, string> = { tab: nextTab };
    if (nextTab === 'files') p.path = nextPath ?? '/';
    setParams(p);
  };
  const openFolder = (p: string) => setParams({ tab: 'files', path: p });

  // ---- entries for current list-based tabs --------------------------------
  const rawEntries: FileEntry[] = tab === 'files' ? (listing?.entries || []) : (tab === 'recent' || tab === 'starred') ? flatEntries : [];
  const hasCurrentData = loadedKey === requestKey;
  const entries = useMemo(() => {
    let e = rawEntries;
    if (query.trim() && tab !== 'files') {
      const q = query.toLowerCase();
      e = e.filter(x => x.name.toLowerCase().includes(q));
    }
    if (tab !== 'files') {
      // client sort for flat views (newest first)
      e = [...e].sort((a, b) => new Date(b.modifiedAt).getTime() - new Date(a.modifiedAt).getTime());
    }
    return e;
  }, [rawEntries, query, tab]);

  // ---- selection -----------------------------------------------------------
  const toggleSelect = (p: string) => setSelected(s => {
    const n = new Set(s);
    n.has(p) ? n.delete(p) : n.add(p);
    return n;
  });
  const clearSelection = () => setSelected(new Set());
  const selectedEntries = entries.filter(e => selected.has(e.path));
  const allSelected = entries.length > 0 && selected.size >= entries.length;
  const toggleSelectAll = () => setSelected(allSelected ? new Set() : new Set(entries.map(e => e.path)));

  useBackToClose(selected.size > 0, clearSelection);
  // Esc clears an active selection.
  useEffect(() => {
    if (selected.size === 0) return;
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') clearSelection(); };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [selected.size]);

  // ---- actions -------------------------------------------------------------
  const doUpload = async (files: File[], relativePaths?: string[]) => {
    if (!files.length) return;
    if (tab !== 'files') go('files', path);
    enqueueUploads(path, files, relativePaths);
  };
  useEffect(() => {
    // Hundreds of small files finish within seconds: refresh at most once a second, always after the last one.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { timer = undefined; void loadRef.current(); loadUsage(); };
    const schedule = () => { timer ??= setTimeout(refresh, 1000); };
    window.addEventListener('aerie:upload-complete', schedule);
    return () => { window.removeEventListener('aerie:upload-complete', schedule); clearTimeout(timer); };
  }, []);

  const onFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files: File[] = e.target.files ? Array.from(e.target.files) : [];
    const rel = files.map((f: any) => f.webkitRelativePath || f.name);
    doUpload(files, rel);
    e.target.value = '';
  };

  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (tab !== 'files') return;
    const dt = e.dataTransfer;
    // Prefer entry traversal so dropped folders keep their structure.
    if (dt.items && dt.items.length && (dt.items[0] as any).webkitGetAsEntry) {
      const roots: any[] = [];
      for (let i = 0; i < dt.items.length; i++) {
        const en = (dt.items[i] as any).webkitGetAsEntry?.();
        if (en) roots.push(en);
      }
      if (roots.length) {
        const { files, rel } = await collectDropEntries(roots);
        // If nothing had folder structure, rel === names which is harmless.
        if (files.length) doUpload(files, rel);
        return;
      }
    }
    const files: File[] = dt.files ? Array.from(dt.files) : [];
    if (files.length) doUpload(files);
  };

  const busyRef = useRef(false);
  // Shown inside the dialog: a toast would sit dimmed behind it.
  const [nameError, setNameError] = useState('');
  useEffect(() => { setNameError(''); }, [newFolder, rename, newFolderName, renameValue]);
  const createFolder = async () => {
    const name = newFolderName.trim();
    if (!name || busyRef.current) return;
    busyRef.current = true;
    try {
      await api.files.mkdir(path, name);
      toast('Folder created', 'success');
      setNewFolder(false);
      setNewFolderName('');
    } catch (error) {
      setNameError(fileError(error));
      return;
    } finally { busyRef.current = false; }
    // Not part of "busy": on a slow line the next new folder or rename must not be ignored.
    await loadRef.current();
  };

  const doRename = async () => {
    if (!rename) return;
    const nv = renameValue.trim();
    if (!nv || nv === rename.name) { setRename(null); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await api.files.rename(rename.path, nv);
      toast('Renamed', 'success');
      setRename(null);
      clearSelection();
    } catch (error) {
      setNameError(fileError(error));
      return;
    } finally { busyRef.current = false; }
    await loadRef.current();
  };

  const doStar = async (e: FileEntry) => {
    try {
      await api.files.star(e.path, !e.starred);
      toast(e.starred ? 'Removed star' : 'Starred', 'success');
      await load();
    } catch {
      toast('Action failed', 'error');
    }
  };

  const doDelete = async (paths: string[]) => {
    try {
      await api.files.delete(paths);
      toast(`Moved ${plural(paths.length, 'item')} to Trash`, 'success', undefined, { label: 'Undo', onClick: () => void undoDelete(paths) });
      clearSelection();
    } catch (error) {
      toast('Delete failed', 'error', fileError(error));
    }
    // Also after an error: part of the selection may already be gone.
    await loadRef.current();
    loadUsage();
  };
  const undoDelete = async (paths: string[]) => {
    try {
      const wanted = new Set(paths);
      // Trash is newest first, so the first match for a path is the one just deleted.
      for (const item of await api.files.trash()) {
        if (wanted.delete(item.originalPath)) await api.files.restore(item.id);
      }
      if (wanted.size) toast('Not everything could be put back', 'warning', 'Look in Trash for the rest.');
      else toast('Put back', 'success');
    } catch (error) {
      toast('Could not undo', 'error', fileError(error));
    }
    await loadRef.current();
    loadUsage();
  };
  const undoMove = async (paths: string[], dest: string) => {
    try {
      const byFolder = new Map<string, string[]>();
      for (const p of paths) byFolder.set(parentFolder(p), [...(byFolder.get(parentFolder(p)) || []), p]);
      for (const [folder, items] of byFolder) {
        await api.files.move(items.map(p => `${dest === '/' ? '' : dest}/${p.split('/').pop()}`), folder);
      }
      toast('Put back', 'success');
    } catch (error) {
      toast('Could not undo', 'error', fileError(error));
    }
    await loadRef.current();
  };

  // A second tap while the first is still running would fail on files that are already gone.
  const transferRef = useRef(false);
  const doMoveCopy = async (dest: string) => {
    if (!picker || transferRef.current) return;
    transferRef.current = true;
    const { mode, paths } = picker;
    try {
      if (mode === 'move') await api.files.move(paths, dest);
      else await api.files.copy(paths, dest);
      const where = `To ${dest === '/' ? 'Home' : dest.split('/').pop()}`;
      if (mode === 'move') toast(`Moved ${plural(paths.length, 'item')}`, 'success', where, { label: 'Undo', onClick: () => void undoMove(paths, dest) });
      else toast(`Copied ${plural(paths.length, 'item')}`, 'success', where);
      setPicker(null);
      clearSelection();
    } catch (error) {
      toast(`${mode === 'move' ? 'Move' : 'Copy'} failed`, 'error', fileError(error));
    } finally { transferRef.current = false; }
    // Also after an error: part of the selection may already have gone over.
    await loadRef.current();
  };

  const bulkDownload = (paths: string[]) => {
    if (paths.length < selected.size) toast('Folders cannot be downloaded', 'info', paths.length ? 'Only the files are downloaded.' : 'Open the folder and choose the files in it.');
    // The phone's download manager needs a moment to take each handed-over link.
    const gap = (window as any).CloudBoxNative ? 1500 : 200;
    paths.forEach((p, i) => setTimeout(() => triggerDownload(p), i * gap));
  };

  // trash actions
  const restoreTrash = async (id: string) => {
    try { await api.files.restore(id); toast('Restored', 'success'); await load(); loadUsage(); }
    catch (error) { toast('Restore failed', 'error', fileError(error)); }
  };
  const purgeTrash = async (id?: string) => {
    try { await api.files.purge(id); toast(id ? 'Deleted forever' : 'Trash emptied', 'success'); await load(); }
    catch { toast('Delete failed', 'error'); }
  };
  const removeShare = async (id: string) => {
    try { await api.shares.remove(id); toast('Share revoked', 'success'); await load(); }
    catch { toast('Failed to revoke', 'error'); }
  };

  const onEntryClick = (e: FileEntry) => {
    if (selected.size > 0) { toggleSelect(e.path); return; }
    if (e.isFolder) openFolder(e.path);
    else setPreview(e);
  };

  // per-entry context menu items
  const menuItems = (e: FileEntry) => [
    { label: e.isFolder ? 'Open' : 'Preview', icon: e.isFolder ? <Icon.Folder size={15} /> : <Icon.Eye size={15} />, onClick: () => onEntryClick(e) },
    // Same Creative Studio hand-off as the preview's "Open in" buttons.
    ...(!e.isFolder ? appsFor(craft, e.name).slice(0, 2).map(a => ({ label: `Open in ${a.name}`, icon: <Icon.Edit size={15} />, onClick: () => nav(studioUrl(a.id, e.path)) })) : []),
    ...(!e.isFolder ? [{ label: 'Download', icon: <Icon.Download size={15} />, onClick: () => triggerDownload(e.path) }] : []),
    { label: 'Rename', icon: <Icon.Edit size={15} />, onClick: () => { setRename(e); setRenameValue(e.name); } },
    { label: e.starred ? 'Unstar' : 'Star', icon: <Icon.Star size={15} filled={e.starred} />, onClick: () => doStar(e) },
    { label: 'Move to…', icon: <Icon.Folder size={15} />, onClick: () => setPicker({ mode: 'move', paths: [e.path] }) },
    { label: 'Copy to…', icon: <Icon.Copy size={15} />, onClick: () => setPicker({ mode: 'copy', paths: [e.path] }) },
    { label: 'Share', icon: <Icon.Share size={15} />, onClick: () => setShareEntry(e) },
    ...(!e.isFolder ? [{ label: 'Version history', icon: <Icon.Clock size={15} />, onClick: () => setVersionsEntry(e) }] : []),
    { label: 'Delete', icon: <Icon.Trash size={15} />, onClick: () => setConfirmDel({ paths: [e.path], label: e.name }), danger: true },
  ];

  // ---- toolbar -------------------------------------------------------------
  const sortLabel = { name: 'Name', size: 'Size', modified: 'Modified' }[sort];

  const headerActions = (
    <div className="flex items-center gap-2">
      <button type="button" className="btn-secondary" aria-label="New folder" onClick={() => setNewFolder(true)}><Icon.Plus size={16} /> <span className="hidden sm:inline">New Folder</span></button>
      {/* Phones/tablets upload with the floating button (one upload control per
          screen); the menu with folder upload is for desktop. */}
      <div className={cx(tab === 'files' && 'hidden lg:block')}>
        <Menu trigger={<button type="button" className="btn-primary" aria-label="Upload"><Icon.Upload size={16} /> <span className="hidden sm:inline">Upload</span></button>}
          items={[
            { label: 'Upload files', icon: <Icon.Upload size={15} />, onClick: () => fileInputRef.current?.click() },
            { label: 'Upload folder', icon: <Icon.Folder size={15} />, onClick: () => folderInputRef.current?.click() },
          ]} />
      </div>
    </div>
  );

  // ---------------------------------------------------------------------------
  return (
    <div className="animate-fade-in">
      <PageHeader title="Files" subtitle="Your private cloud storage" icon={<NavIcon.Files size={26} />} actions={headerActions} />

      {/* hidden inputs */}
      <input ref={fileInputRef} type="file" multiple hidden onChange={onFileInput} />
      <input ref={folderInputRef} type="file" hidden onChange={onFileInput}
        // @ts-ignore - non-standard directory upload attributes
        webkitdirectory="" directory="" />

      {/* Segmented tabs */}
      {/* Phones: all five tabs in one row (icon over label) — Shared/Trash used to
          scroll off-screen. Wider screens keep the pill row. */}
      <div className="grid grid-cols-5 gap-1 sm:flex sm:items-center sm:gap-1.5 sm:overflow-x-auto pb-1 mb-5" aria-label="File views">
        {TABS.map(t => (
          <button key={t.key} type="button" onClick={() => go(t.key)} aria-current={tab === t.key ? 'page' : undefined}
            className={cx('min-w-0 flex flex-col sm:flex-row items-center gap-0.5 sm:gap-2 px-1 sm:px-3.5 py-1.5 sm:py-2 rounded-xl border border-transparent text-[11px] sm:text-sm font-medium whitespace-nowrap transition-colors',
              tab === t.key ? 'bg-white text-ink-950' : 'text-slate-400 hover:text-white hover:bg-ink-700')}>
            {t.icon} <span className="max-w-full truncate">{t.label}</span>
          </button>
        ))}
      </div>

      <div className="grid lg:grid-cols-[1fr_20rem] gap-6 items-start">
        {/* MAIN COLUMN ------------------------------------------------------ */}
        <div className="min-w-0">
          {/* Toolbar row: breadcrumbs + controls */}
          <div className="flex items-center justify-between gap-3 mb-4 flex-wrap">
            <div className="flex items-center gap-1 flex-wrap min-w-0">
              {tab === 'files' ? (
                (listing?.breadcrumbs || [{ name: 'Home', path: '/' }]).map((b, i, arr) => (
                  <React.Fragment key={b.path}>
                    {i > 0 && <Icon.ChevronRight size={14} className="text-slate-500 shrink-0" />}
                    <button onClick={() => openFolder(b.path)}
                      className={cx('px-1.5 py-1 rounded-lg text-sm truncate max-w-[10rem] hover:bg-white/[0.06] transition-colors',
                        i === arr.length - 1 ? 'text-white font-semibold' : 'text-slate-400')}>
                      {i === 0 ? 'Home' : b.name}
                    </button>
                  </React.Fragment>
                ))
              ) : (
                <h2 className="text-lg font-semibold text-white">{TABS.find(t => t.key === tab)?.label}</h2>
              )}
            </div>

            <div className="flex items-center gap-2">
              {/* search within */}
              {(tab === 'files' || tab === 'recent' || tab === 'starred') && (
                <div className="relative">
                  <Icon.Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                  <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Filter…"
                    className="input !py-1.5 !pl-9 !pr-3 w-32 sm:w-44 text-sm" />
                </div>
              )}
              {tab === 'files' && (
                <Menu trigger={<button type="button" aria-label={`Sort: ${sortLabel}`} className="btn-secondary !py-2"><Icon.Filter size={15} /> <span className="hidden sm:inline">{sortLabel}</span></button>}
                  items={[
                    { label: 'Name', icon: <Icon.Doc size={15} />, onClick: () => setSort('name') },
                    { label: 'Size', icon: <Icon.Cloud size={15} />, onClick: () => setSort('size') },
                    { label: 'Modified', icon: <Icon.Clock size={15} />, onClick: () => setSort('modified') },
                    { label: dir === 'asc' ? 'Descending' : 'Ascending', icon: <Icon.ChevronDown size={15} />, onClick: () => setDir(d => d === 'asc' ? 'desc' : 'asc'), divider: true },
                  ]} />
              )}
              {/* view toggle */}
              {tab !== 'shared' && tab !== 'trash' && (
                <div className="flex items-center rounded-xl bg-white/[0.05] border border-white/[0.06] p-0.5">
                  <button type="button" aria-label="Grid view" aria-pressed={view === 'grid'} onClick={() => setView('grid')} className={cx('icon-btn !w-8 !h-8', view === 'grid' && '!bg-white !text-ink-950')}><Icon.Grid size={16} /></button>
                  <button type="button" aria-label="List view" aria-pressed={view === 'list'} onClick={() => setView('list')} className={cx('icon-btn !w-8 !h-8', view === 'list' && '!bg-white !text-ink-950')}><Icon.List size={16} /></button>
                </div>
              )}
            </div>
          </div>

          {/* Selection bar */}
          {selected.size > 0 && (
            <div className="glass-strong rounded-xl p-2 mb-4 flex items-center gap-1.5 sm:gap-2 animate-scale-in shadow-float sticky top-2 z-20">
              <button type="button" className="icon-btn shrink-0" onClick={clearSelection} title="Clear selection" aria-label="Clear selection"><Icon.Close size={16} /></button>
              <span className="text-sm font-medium text-white px-0.5 whitespace-nowrap">{selected.size}<span className="hidden sm:inline"> selected</span></span>
              {(tab === 'files' || tab === 'recent' || tab === 'starred') && (
                <button className="btn-ghost !py-1.5 !px-2 shrink-0" onClick={toggleSelectAll} title={allSelected ? 'Deselect this page' : 'Select this page'} aria-label={allSelected ? 'Deselect this page' : 'Select this page'}>
                  <Icon.Check size={15} /> <span className="hidden md:inline">{allSelected ? 'None' : 'All'}</span>
                </button>
              )}
              <div className="flex-1 min-w-0" />
              <div className="flex items-center gap-1.5 sm:gap-2 overflow-x-auto">
                <button className="btn-ghost !py-1.5 !px-2 shrink-0" onClick={() => bulkDownload(selectedEntries.filter(e => !e.isFolder).map(e => e.path))} title="Download"><Icon.Download size={15} /> <span className="hidden sm:inline">Download</span></button>
                <button className="btn-ghost !py-1.5 !px-2 shrink-0" onClick={() => setPicker({ mode: 'move', paths: [...selected] })} title="Move"><Icon.Folder size={15} /> <span className="hidden sm:inline">Move</span></button>
                <button className="btn-ghost !py-1.5 !px-2 shrink-0" onClick={() => setPicker({ mode: 'copy', paths: [...selected] })} title="Copy"><Icon.Copy size={15} /> <span className="hidden sm:inline">Copy</span></button>
                {selected.size === 1 && <button className="btn-ghost !py-1.5 !px-2 shrink-0" onClick={() => selectedEntries[0] && setShareEntry(selectedEntries[0])} title="Share"><Icon.Share size={15} /> <span className="hidden sm:inline">Share</span></button>}
                <button className="btn-danger !py-1.5 !px-2 shrink-0" onClick={() => setConfirmDel({ paths: [...selected], label: `${selected.size} item${selected.size > 1 ? 's' : ''}` })} title="Delete"><Icon.Trash size={15} /> <span className="hidden sm:inline">Delete</span></button>
              </div>
            </div>
          )}

          {/* CONTENT AREA (drop target) */}
          <div
            onDragOver={e => { if (tab === 'files') { e.preventDefault(); setDragOver(true); } }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
            onDrop={onDrop}
            className={cx('relative rounded-2xl transition-all min-h-[16rem]',
              dragOver && 'ring-2 ring-brand-500 ring-offset-2 ring-offset-ink-950')}>

            {loadError && (
              <div role="alert" className="mb-3 rounded-xl border border-accent-red/25 bg-accent-red/10 px-4 py-3 flex flex-wrap items-center gap-3">
                <Icon.Warning size={17} className="text-accent-red shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-white">Couldn't refresh this view</p>
                  <p className="text-xs text-slate-400">{loadError}</p>
                </div>
                <button className="btn-secondary !py-1.5" onClick={() => { void load(); if (!usage) loadUsage(); }}><Icon.Refresh size={14} /> Retry</button>
              </div>
            )}

            {dragOver && (
              <div className="absolute inset-0 z-20 grid place-items-center rounded-2xl bg-ink-950/90 pointer-events-none">
                <div className="text-center">
                  <Icon.Upload size={38} className="text-brand-400 mx-auto mb-2" />
                  <p className="text-white font-semibold">Drop to upload</p>
                  <p className="muted text-sm">to {path}</p>
                </div>
              </div>
            )}

            {loading && !hasCurrentData ? (
              <PageLoader />
            ) : loadError && !hasCurrentData ? null : tab === 'trash' ? (
              <TrashView items={trash} onRestore={restoreTrash}
                onPurge={item => setPurgeTrashConfirm({ id: String(item.id), name: String(item.name || 'this item') })}
                onEmpty={() => setEmptyTrashConfirm(true)} />
            ) : tab === 'shared' ? (
              <SharedSpaces publicShares={shares} refreshKey={shareGeneration}
                onRevokePublic={removeShare} onOpenOwned={p => openFolder(p)} />
            ) : entries.length === 0 ? (
              <EmptyState
                icon={tab === 'starred' ? <Icon.Star size={28} /> : tab === 'recent' ? <Icon.Clock size={28} /> : <Icon.Folder size={28} />}
                title={query ? 'No matches' : tab === 'starred' ? 'No starred files' : tab === 'recent' ? 'Nothing recent' : 'This folder is empty'}
                subtitle={query ? 'Try a different search term.' : tab === 'files' ? 'Use the Upload button, or drag files here on a computer.' : 'Files you star or open will show up here.'}
                action={tab === 'files' && !query ? <button className="btn-primary" onClick={() => fileInputRef.current?.click()}><Icon.Upload size={16} /> Upload files</button> : undefined}
              />
            ) : view === 'grid' ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5 gap-3">
                {entries.map(e => (
                  <FileGridCard key={e.id} entry={e} selected={selected.has(e.path)}
                    anySelected={selected.size > 0}
                    onOpen={() => onEntryClick(e)} onToggle={() => toggleSelect(e.path)}
                    onLongPress={() => toggleSelect(e.path)}
                    menu={menuItems(e)} />
                ))}
              </div>
            ) : (
              <div className="card !p-0 overflow-hidden">
                <div className="hidden sm:flex items-center gap-3 px-4 py-2.5 border-b border-white/[0.06] text-xs font-medium text-slate-500">
                  <div className="w-5" />
                  <div className="w-8" />
                  <div className="flex-1">Name</div>
                  <div className="w-24 text-right">Size</div>
                  <div className="w-28 text-right">Modified</div>
                  <div className="w-9" />
                </div>
                <div className="divide-y divide-white/[0.04]">
                  {entries.map(e => (
                    <FileListRow key={e.id} entry={e} selected={selected.has(e.path)}
                      anySelected={selected.size > 0}
                      onOpen={() => onEntryClick(e)} onToggle={() => toggleSelect(e.path)}
                      onLongPress={() => toggleSelect(e.path)}
                      menu={menuItems(e)} />
                  ))}
                </div>
              </div>
            )}
          </div>
          {tab === 'files' && hasCurrentData && (listing?.total || 0) > 100 && <nav aria-label="Folder pages" className="flex items-center justify-between gap-3 py-4">
            <button className="btn-secondary" disabled={loading || (listing?.offset || 0) === 0} onClick={() => setPage(Math.max(0, Math.floor((listing?.offset || 0) / 100) - 1))}>Previous</button>
            <span className="muted text-sm">{(listing?.offset || 0) + 1}–{Math.min((listing?.offset || 0) + 100, listing?.total || 0)} of {listing?.total} · selection applies to this page</span>
            <button className="btn-secondary" disabled={loading || (listing?.offset || 0) + 100 >= (listing?.total || 0)} onClick={() => setPage(Math.floor((listing?.offset || 0) / 100) + 1)}>Next</button>
          </nav>}
        </div>

        {/* SIDE COLUMN — storage --------------------------------------------- */}
        <div className="space-y-5 hidden lg:block sticky top-4">
          <StorageCard usage={usage} failed={usageFailed} />
        </div>
      </div>

      {/* Mobile storage card */}
      {/* Bottom room so the card can scroll clear of the fixed upload FAB. */}
      <div className={cx('lg:hidden mt-6', tab === 'files' && 'pb-20')}><StorageCard usage={usage} failed={usageFailed} /></div>

      {/* Mobile / tablet upload FAB */}
      {tab === 'files' && (
        <button aria-label="Upload files" onClick={() => fileInputRef.current?.click()}
          className="lg:hidden fixed right-5 z-30 w-14 h-14 rounded-full bg-brand-500 hover:bg-brand-400 text-ink-950 grid place-items-center shadow-float active:scale-95 transition-transform"
          // Sit above the mobile bottom tab bar (and the mini player when present) so
          // taps on the "AI" tab underneath never hit the FAB.
          style={{ bottom: player.current ? '10rem' : '5.5rem' }}>
          <Icon.Upload size={24} />
        </button>
      )}

      {/* ---- Modals ---- */}
      <Modal open={newFolder} onClose={() => setNewFolder(false)} title="New folder" size="sm"
        footer={<>
          <button className="btn-secondary" onClick={() => setNewFolder(false)}>Cancel</button>
          <button className="btn-primary" onClick={createFolder}>Create</button>
        </>}>
        <input autoFocus value={newFolderName} onChange={e => setNewFolderName(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && createFolder()}
          placeholder="Folder name" className="input w-full" />
        {nameError && <p role="alert" className="text-sm text-accent-red mt-2">{nameError}</p>}
      </Modal>

      <Modal open={!!rename} onClose={() => setRename(null)} title="Rename" size="sm"
        footer={<>
          <button className="btn-secondary" onClick={() => setRename(null)}>Cancel</button>
          <button className="btn-primary" onClick={doRename}>Rename</button>
        </>}>
        <input autoFocus value={renameValue} aria-label="New name"
          // The part after the dot stays, so the file keeps opening.
          onFocus={e => { const dot = rename?.isFolder ? -1 : e.target.value.lastIndexOf('.'); e.target.setSelectionRange(0, dot > 0 ? dot : e.target.value.length); }}
          onChange={e => setRenameValue(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && doRename()} className="input w-full" />
        {nameError && <p role="alert" className="text-sm text-accent-red mt-2">{nameError}</p>}
      </Modal>

      {preview && <PreviewModal key={preview.path} entry={preview} onClose={() => setPreview(null)} />}
      {shareEntry && <ShareModal entry={shareEntry} onClose={() => setShareEntry(null)}
        onChanged={() => { setShareGeneration(value => value + 1); if (tab === 'shared') void load(); }} />}
      {versionsEntry && <VersionsModal entry={versionsEntry} onClose={() => setVersionsEntry(null)} onRestored={load} />}

      <FolderPicker open={!!picker} title={picker?.mode === 'move' ? 'Move to folder' : 'Copy to folder'}
        actionLabel={picker?.mode === 'move' ? 'Move' : 'Copy'}
        initialPath={tab === 'files' ? path : parentFolder(picker?.paths[0])}
        moving={picker?.mode === 'move' ? picker.paths : undefined}
        onClose={() => setPicker(null)} onPick={doMoveCopy} />

      <ConfirmModal open={!!confirmDel} onClose={() => setConfirmDel(null)}
        onConfirm={() => confirmDel && doDelete(confirmDel.paths)}
        title="Move to Trash?" message={`“${confirmDel?.label}” will be moved to Trash. You can restore it later.`}
        confirmLabel="Move to Trash" danger />

      <ConfirmModal open={emptyTrashConfirm} onClose={() => setEmptyTrashConfirm(false)}
        onConfirm={() => purgeTrash()}
        title="Empty Trash?" message="All items in Trash will be permanently deleted. This cannot be undone."
        confirmLabel="Empty Trash" danger />

      <ConfirmModal open={!!purgeTrashConfirm} onClose={() => setPurgeTrashConfirm(null)}
        onConfirm={() => purgeTrashConfirm && purgeTrash(purgeTrashConfirm.id)}
        title="Delete this item forever?"
        message={`“${purgeTrashConfirm?.name}” will be permanently deleted and cannot be restored.`}
        confirmLabel="Delete forever" danger />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Persistent upload panel
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Grid card
// ---------------------------------------------------------------------------

function FileGridCard({ entry, selected, anySelected, onOpen, onToggle, onLongPress, menu }:
  { entry: FileEntry; selected: boolean; anySelected: boolean; onOpen: () => void; onToggle: () => void; onLongPress: () => void; menu: any[] }) {
  const [imgOk, setImgOk] = useState(true);
  const showThumb = isThumbable(entry) && imgOk;
  const lp = useLongPress(onLongPress, onToggle);
  const activate = () => {
    if (lp.fired.current) { lp.fired.current = false; return; }
    onOpen();
  };
  const activationLabel = anySelected
    ? `${selected ? 'Deselect' : 'Select'} ${entry.name}`
    : `${entry.isFolder ? 'Open folder' : 'Open file'} ${entry.name}`;
  return (
    <div
      onContextMenu={lp.onContextMenu}
      className={cx('group relative card card-hover cursor-pointer !p-0 overflow-hidden select-none focus-within:!border-edge',
        selected && '!border-brand-500 ring-1 ring-brand-500')}>
      {/* checkbox */}
      <button type="button" aria-label={`${selected ? 'Deselect' : 'Select'} ${entry.name}`} aria-pressed={selected}
        onContextMenu={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onToggle(); }}
        className={cx('absolute top-2 left-2 z-10 w-6 h-6 rounded-md grid place-items-center transition-all',
          selected ? 'bg-brand-500 text-ink-950' : 'bg-ink-950/75 text-white opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100',
          anySelected ? 'opacity-100' : '[@media(hover:none)]:pointer-events-none')}>
        {selected ? <Icon.Check size={14} /> : <span className="w-3 h-3 rounded-[3px] border border-white" />}
      </button>
      {/* kebab */}
      <div className="absolute top-2 right-2 z-10 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
        onContextMenu={e => e.stopPropagation()} onClick={e => e.stopPropagation()}>
        <Menu trigger={<button type="button" aria-label={`Actions for ${entry.name}`} aria-haspopup="menu"
          className="w-7 h-7 [@media(hover:none)]:w-9 [@media(hover:none)]:h-9 rounded-lg bg-ink-950/75 grid place-items-center text-white hover:bg-ink-950"><Icon.More size={16} /></button>} items={menu} />
      </div>

      <button type="button" aria-label={activationLabel} aria-pressed={anySelected ? selected : undefined} onClick={activate} {...lp.handlers}
        className="block w-full text-left focus-visible:-outline-offset-[3px]">
        {/* thumbnail / icon */}
        <span className="relative aspect-[4/3] grid place-items-center overflow-hidden bg-ink-900">
          {showThumb ? (
            <>
              <img src={api.files.thumbUrl(entry.path)} loading="lazy" onError={() => setImgOk(false)}
                className="w-full h-full object-cover" alt="" />
              {entry.kind === 'video' && (
                <span className="absolute inset-0 grid place-items-center pointer-events-none">
                  <span className="w-9 h-9 rounded-full bg-ink-950/75 grid place-items-center text-white">
                    <Icon.Play size={16} />
                  </span>
                </span>
              )}
            </>
          ) : (
            <span className="w-14 h-14 rounded-2xl grid place-items-center" style={{ background: `${kindColor(entry.kind)}22`, color: kindColor(entry.kind) }}>
              {kindIcon(entry.kind, 26)}
            </span>
          )}
        </span>
        {/* label */}
        <span className="block px-3 py-2.5 border-t border-white/[0.05]">
          <span className="flex items-center gap-1.5">
            <span className="shrink-0" style={{ color: kindColor(entry.kind) }}>{kindIcon(entry.kind, 14)}</span>
            <span className="text-sm text-white truncate flex-1">{entry.name}</span>
            {entry.starred && <Icon.Star size={13} filled className="text-accent-amber shrink-0" />}
          </span>
          <span className="block text-xs muted mt-0.5">{entry.isFolder ? plural(entry.itemCount ?? 0, 'item') : formatBytes(entry.size)}</span>
        </span>
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// List row
// ---------------------------------------------------------------------------

function FileListRow({ entry, selected, anySelected, onOpen, onToggle, onLongPress, menu }:
  { entry: FileEntry; selected: boolean; anySelected: boolean; onOpen: () => void; onToggle: () => void; onLongPress: () => void; menu: any[] }) {
  const lp = useLongPress(onLongPress, onToggle);
  const [imgOk, setImgOk] = useState(true);
  const showThumb = isThumbable(entry) && imgOk;
  const activate = () => {
    if (lp.fired.current) { lp.fired.current = false; return; }
    onOpen();
  };
  const activationLabel = anySelected
    ? `${selected ? 'Deselect' : 'Select'} ${entry.name}`
    : `${entry.isFolder ? 'Open folder' : 'Open file'} ${entry.name}`;
  return (
    <div onContextMenu={lp.onContextMenu}
      className={cx('group flex items-center gap-3 px-4 py-2.5 cursor-pointer transition-colors hover:bg-white/[0.03] focus-within:bg-white/[0.03] select-none', selected && 'bg-brand-500/10')}>
      <button type="button" aria-label={`${selected ? 'Deselect' : 'Select'} ${entry.name}`} aria-pressed={selected}
        onContextMenu={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onToggle(); }}
        className={cx('w-5 h-5 rounded-md grid place-items-center shrink-0 transition-all',
          selected ? 'bg-brand-500 text-ink-950' : cx('border border-edge text-transparent group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100', anySelected ? 'opacity-100' : 'opacity-0'))}>
        <Icon.Check size={13} />
      </button>
      <button type="button" aria-label={activationLabel} aria-pressed={anySelected ? selected : undefined} onClick={activate} {...lp.handlers}
        className="flex items-center gap-3 flex-1 min-w-0 text-left rounded-lg">
        {showThumb ? (
          <span className="relative w-8 h-8 rounded-lg overflow-hidden shrink-0 bg-ink-900 grid place-items-center">
            <img src={api.files.thumbUrl(entry.path)} loading="lazy" onError={() => setImgOk(false)}
              className="w-full h-full object-cover" alt="" />
            {entry.kind === 'video' && (
              <span className="absolute inset-0 grid place-items-center pointer-events-none">
                <span className="w-4 h-4 rounded-full bg-ink-950/75 grid place-items-center text-white"><Icon.Play size={9} /></span>
              </span>
            )}
          </span>
        ) : (
          <span className="w-8 h-8 rounded-lg grid place-items-center shrink-0" style={{ background: `${kindColor(entry.kind)}1f`, color: kindColor(entry.kind) }}>
            {kindIcon(entry.kind, 17)}
          </span>
        )}
        <span className="min-w-0 flex-1 flex items-center gap-2">
          <span className="text-sm text-white truncate">{entry.name}</span>
          {entry.starred && <Icon.Star size={13} filled className="text-accent-amber shrink-0" />}
        </span>
        <span className="w-24 text-right text-xs muted hidden sm:block tabular-nums">{entry.isFolder ? plural(entry.itemCount ?? 0, 'item') : formatBytes(entry.size)}</span>
        <span className="w-28 text-right text-xs text-slate-500 hidden sm:block">{formatRelative(entry.modifiedAt)}</span>
      </button>
      <div onContextMenu={e => e.stopPropagation()} onClick={e => e.stopPropagation()} className="w-9 grid place-items-center">
        <Menu trigger={<button type="button" aria-label={`Actions for ${entry.name}`} aria-haspopup="menu"
          className="icon-btn !w-8 !h-8 opacity-80 group-hover:opacity-100 group-focus-within:opacity-100"><Icon.More size={16} /></button>} items={menu} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Trash view
// ---------------------------------------------------------------------------

function TrashView({ items, onRestore, onPurge, onEmpty }:
  { items: any[]; onRestore: (id: string) => void; onPurge: (item: any) => void; onEmpty: () => void }) {
  if (items.length === 0) {
    return <EmptyState icon={<Icon.Trash size={28} />} title="Trash is empty" subtitle="Deleted files land here and can be restored." />;
  }
  return (
    <div>
      <div className="flex items-center justify-between mb-3">
        <p className="text-sm muted">{plural(items.length, 'item')} in Trash</p>
        <button className="btn-danger !py-1.5" onClick={onEmpty}><Icon.Trash size={15} /> Empty Trash</button>
      </div>
      <div className="card !p-0 overflow-hidden divide-y divide-white/[0.04]">
        {items.map((it, i) => {
          const kind: FileKind = it.kind || (it.isFolder ? 'folder' : 'other');
          return (
            <div key={it.id || i} className="flex items-center gap-3 px-4 py-3 hover:bg-white/[0.03] transition-colors">
              <span className="w-9 h-9 rounded-lg grid place-items-center shrink-0" style={{ background: `${kindColor(kind)}1f`, color: kindColor(kind) }}>{kindIcon(kind, 17)}</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-white truncate">{it.name}</p>
                <p className="text-xs muted truncate">{it.originalPath || it.parent || it.path || ''} {it.deletedAt && `· deleted ${formatRelative(it.deletedAt)}`}</p>
              </div>
              {it.size != null && <span className="text-xs muted hidden sm:block">{formatBytes(it.size)}</span>}
              <button className="btn-secondary !py-1.5" onClick={() => onRestore(it.id)}><Icon.Refresh size={14} /> Restore</button>
              <button className="icon-btn text-accent-red hover:bg-accent-red/10" aria-label={`Permanently delete ${it.name}`}
                onClick={() => onPurge(it)}><Icon.Trash size={16} /></button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Storage card
// ---------------------------------------------------------------------------

const KIND_META: Record<string, { label: string; color: string }> = {
  image: { label: 'Photos', color: TONE.ochre },
  video: { label: 'Videos', color: TONE.steel },
  audio: { label: 'Audio', color: TONE.bone },
  document: { label: 'Documents', color: TONE.sea },
  spreadsheet: { label: 'Sheets', color: TONE.done },
  pdf: { label: 'PDFs', color: TONE.rose },
  archive: { label: 'Archives', color: TONE.quiet },
  other: { label: 'Other', color: TONE.edge },
};

function StorageCard({ usage, failed }: { usage: StorageUsage | null; failed: boolean }) {
  if (!usage) {
    return (
      <div className="card p-5">
        <div className="flex items-center gap-2 mb-3"><Icon.Cloud size={18} className="text-slate-500" /><h3 className="font-semibold text-white">Storage</h3></div>
        {failed ? <p className="text-sm muted">Could not be loaded right now.</p>
          : <div className="grid place-items-center py-6 text-slate-500"><Spinner size={20} /></div>}
      </div>
    );
  }
  const pct = usage.quotaBytes ? (usage.usedBytes / usage.quotaBytes) * 100 : Math.min(92, (usage.usedBytes / 1e12) * 20);
  const kinds = Object.entries(usage.byKind).sort((a, b) => b[1].bytes - a[1].bytes);
  const total = usage.usedBytes || 1;
  return (
    <div className="card p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="font-semibold text-white">Storage</h3>
        <Icon.Cloud size={18} className="text-slate-500" />
      </div>
      <div className="flex items-end justify-between mb-1">
        <p className="text-2xl font-bold text-white tracking-tight">{formatBytes(usage.usedBytes)}</p>
        <p className="text-xs muted mb-1">of {usage.quotaBytes ? formatBytes(usage.quotaBytes) : 'unlimited'}</p>
      </div>
      {/* segmented bar */}
      <div className="h-2.5 rounded-full bg-white/[0.06] overflow-hidden flex mt-2">
        {kinds.map(([k, v]) => (
          <div key={k} style={{ width: `${(v.bytes / total) * pct}%`, background: (KIND_META[k]?.color || TONE.edge) }} className="h-full first:rounded-l-full transition-all" title={`${k}: ${formatBytes(v.bytes)}`} />
        ))}
      </div>
      <p className="text-xs muted mt-2">{plural(usage.fileCount, 'file')} · {pct.toFixed(0)}% used</p>

      <div className="mt-4 space-y-2.5">
        {kinds.slice(0, 6).map(([k, v]) => {
          const meta = KIND_META[k] || { label: k, color: TONE.edge };
          return (
            <div key={k} className="flex items-center gap-2.5 text-sm">
              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: meta.color }} />
              <span className="capitalize text-slate-300 flex-1 truncate">{meta.label}</span>
              <span className="text-slate-500 text-xs">{v.count.toLocaleString(currentLocale())}</span>
              <span className="text-slate-400 text-xs w-16 text-right tabular-nums">{formatBytes(v.bytes)}</span>
            </div>
          );
        })}
        {kinds.length === 0 && <p className="text-sm muted">No files yet.</p>}
      </div>
    </div>
  );
}
