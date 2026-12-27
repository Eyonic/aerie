import React, { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatBytes, formatRelative, plural } from '../lib/utils';
import { toast } from '../lib/store';
import { EmptyState, PageHeader, ConfirmModal, Modal, Spinner } from '../components/ui';

type DesktopSyncFolder = { id: string; label: string; localPath: string; mode: 'up' | 'two'; enabled: boolean; lastSync?: string | null; lastError?: string };
type DesktopSyncStatus = { id: string; state?: string; pending?: number; uploaded?: number; downloaded?: number; conflicts?: number; lastSync?: string | null; lastError?: string };
type ServerSyncBase = { base: string; files: number; bytes: number; lastChange: number };
type DedupJobType = 'scan' | 'remove';
type DedupState = { type: DedupJobType | null; status: string; progress: number; error?: string; result?: any; jobId?: string };

function parseNativeJson<T>(raw: string | undefined, fallback: T): T {
  try { return raw ? JSON.parse(raw) : fallback; } catch { return fallback; }
}

/** The apps report short codes; people get a sentence. */
export function syncReason(code: string | undefined | null): string {
  const value = String(code || '').trim();
  const status = Number(/^(?:http|upload|download)_(\d{3})$/.exec(value)?.[1] || 0);
  if (value === 'unauthorized' || status === 401) return 'Sign in again: the saved session expired.';
  if (status === 403) return 'This account may not use Folder Sync.';
  if (status === 413 || status === 507) return 'A file is too big, or your storage is full.';
  if (status === 409) return 'A file changed during the sync. The next run tries again.';
  if (status >= 500) return 'The server could not do this now. The next run tries again.';
  if (value === 'unsafe_sync_root' || value.includes('ENOENT')) return 'The folder, or a file in it, was not found on this device. Was it moved?';
  if (/EACCES|EPERM/.test(value)) return 'This device does not allow Aerie to read or write a file in this folder.';
  if (value.includes('ENOSPC')) return 'This device has no free space left.';
  if (value === 'server_url_missing' || value === 'not_configured') return 'Open Aerie and sign in once to finish the setup.';
  if (/^(fetch failed|request_deadline|.*_idle_timeout|(Unable_to_resolve|Failed_to_connect|timeout).*)$/.test(value)) return 'No connection to Aerie. The next run tries again.';
  if (/^\S*_\S*$/.test(value)) return 'The last sync did not finish. The next run tries again.';
  return value;
}

function LoadError({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 justify-between">
      <p className="text-sm text-slate-300">{text}</p>
      <button className="btn-secondary" onClick={onRetry}><Icon.Refresh size={15} /> Try again</button>
    </div>
  );
}

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <div className="card overflow-hidden animate-fade-in">
      <div className="px-6 pt-5 pb-4 border-b border-white/[0.05]">
        <h2 className="text-base font-semibold text-white">{title}</h2>
        {subtitle && <p className="text-sm muted mt-0.5">{subtitle}</p>}
      </div>
      <div className="p-6">{children}</div>
    </div>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className={cx('w-11 h-6 rounded-full relative transition-colors shrink-0', on ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge')}>
      <span className={cx('absolute top-0.5 w-5 h-5 rounded-full transition-all', on ? 'left-[22px] bg-ink-950' : 'left-0.5 bg-white')} />
    </button>
  );
}

function SyncStatusText({ folder, status }: { folder: DesktopSyncFolder; status: DesktopSyncStatus | undefined }) {
  const state = status?.state || (folder.enabled ? 'idle' : 'off');
  if (!folder.enabled) return <span className="text-slate-500 flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-slate-600" /> Off</span>;
  if (state === 'uploading') return <span className="text-brand-300 flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse" /> Uploading {status?.pending || 0}...</span>;
  if (state === 'downloading') return <span className="text-brand-300 flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse" /> Downloading {status?.pending || 0}...</span>;
  if (state === 'scanning') return <span className="text-brand-300 flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse" /> Scanning...</span>;
  if (state === 'error' || folder.lastError || status?.lastError) return <span title={syncReason(status?.lastError || folder.lastError)} className="text-accent-red flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-accent-red" /> Error</span>;
  const ts = status?.lastSync || folder.lastSync;
  return <span className="text-accent-green flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-accent-green" /> Synced{ts ? ` · ${formatRelative(ts)}` : ''}</span>;
}

function DesktopSyncSection() {
  const [folders, setFolders] = useState<DesktopSyncFolder[]>([]);
  const [statuses, setStatuses] = useState<DesktopSyncStatus[]>([]);
  const [bases, setBases] = useState<ServerSyncBase[] | 'error' | null>(null);
  const [mirrorOpen, setMirrorOpen] = useState(false);
  const [removeFor, setRemoveFor] = useState<DesktopSyncFolder | null>(null);

  const bridge = window.aerieSync;
  const load = async () => {
    if (!bridge) return;
    try { setFolders(await bridge.list()); setStatuses(await bridge.status()); } catch { /* desktop bridge unavailable */ }
  };
  useEffect(() => {
    if (!bridge) return;
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [bridge]);
  if (!bridge) return null;
  const byId = new Map(statuses.map(s => [s.id, s]));
  const change = async (work: Promise<DesktopSyncFolder[]>) => {
    try { setFolders(await work); }
    catch (e: any) { toast('That did not work', 'error', syncReason(e?.message)); }
  };

  const openMirror = async () => {
    setMirrorOpen(true);
    setBases(null);
    try { setBases((await api.sync.bases()).bases || []); }
    catch { setBases('error'); }
  };

  return (
    <Section title="Folder sync — this computer" subtitle="A backup only adds and updates files. A two-way folder also copies renames and deletes. If a file changed in two places, both versions are kept.">
      <div className="space-y-2">
        {folders.length === 0 ? (
          <EmptyState icon={<Icon.Folder size={28} />} title="No synced folders" subtitle="Choose a local folder to back up or mirror a folder already on the server." />
        ) : folders.map(f => (
          <div key={f.id} className="flex items-center gap-3 rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
            <div className="w-10 h-10 rounded-lg bg-brand-500/15 text-brand-300 grid place-items-center shrink-0"><Icon.Folder size={19} /></div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <p className="text-sm font-medium text-white truncate">{f.label}</p>
                <span className={cx('rounded px-2 py-0.5 text-[11px] shrink-0', f.mode === 'two' ? 'bg-brand-500/20 text-brand-200' : 'bg-slate-500/15 text-slate-300')}>{f.mode === 'two' ? 'Two-way' : 'Backup'}</span>
              </div>
              <p className="text-xs text-slate-500 truncate">{f.localPath}</p>
              {f.enabled && (byId.get(f.id)?.lastError || f.lastError) && <p className="text-xs text-accent-red mt-0.5">{syncReason(byId.get(f.id)?.lastError || f.lastError)}</p>}
            </div>
            <div className="hidden sm:block text-xs min-w-[9rem]"><SyncStatusText folder={f} status={byId.get(f.id)} /></div>
            <Toggle label={`Sync ${f.label}`} on={f.enabled} onChange={v => change(bridge.toggle(f.id, v))} />
            <button className="icon-btn text-slate-400 hover:text-accent-red hover:bg-accent-red/10" title="Remove" aria-label={`Remove ${f.label}`} onClick={() => setRemoveFor(f)}><Icon.Trash size={16} /></button>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 mt-5">
        <button className="btn-primary" onClick={() => change(bridge.add())}><Icon.Plus size={15} /> Add folder</button>
        <button className="btn-secondary" onClick={openMirror}><Icon.Download size={15} /> Mirror a server folder...</button>
        <button className="btn-secondary" onClick={() => { bridge.syncNow().then(load, (e: any) => toast('Could not sync now', 'error', syncReason(e?.message))); setTimeout(load, 500); }}><Icon.Refresh size={15} /> Sync now</button>
      </div>
      <Modal open={mirrorOpen} onClose={() => setMirrorOpen(false)} title="Mirror a server folder" size="md">
        <div className="space-y-2">
          {bases === null ? <div className="grid place-items-center py-8 text-brand-400"><Spinner size={26} /></div>
            : bases === 'error' ? <LoadError text="Could not load the folders on the server." onRetry={openMirror} />
            : bases.length === 0 ? <p className="text-sm muted">No server sync folders found.</p> : bases.map(b => (
            <button key={b.base} className="w-full flex items-center gap-3 rounded-xl p-3 hover:bg-white/[0.04] text-left" onClick={async () => { await change(bridge.addFromServer(b.base)); setMirrorOpen(false); await load(); }}>
              <Icon.Folder size={18} className="text-brand-300 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm text-white truncate">{b.base.replace(/^Sync\//, '')}</span>
                <span className="block text-xs muted">{plural(b.files, 'file')}</span>
              </span>
            </button>
          ))}
        </div>
      </Modal>
      <ConfirmModal open={!!removeFor} onClose={() => setRemoveFor(null)} onConfirm={() => { if (removeFor) void change(bridge.remove(removeFor.id)); }}
        title="Stop syncing this folder?" message={`"${removeFor?.label || ''}" no longer syncs. The files on this computer and in Aerie all stay.`} confirmLabel="Remove" danger />
    </Section>
  );
}

function PhoneSyncSection() {
  const native = window.CloudBoxNative;
  const [folders, setFolders] = useState<any[]>([]);
  const [status, setStatus] = useState<any>({});
  const [removeFor, setRemoveFor] = useState<any>(null);
  const hasSync = !!native?.syncList;
  const progress = status?.progress;
  const progressText = progress && typeof progress.done === 'number' && typeof progress.total === 'number'
    ? `Syncing ${progress.done} of ${progress.total}${progress.folder ? ` — ${progress.folder}` : ''}`
    : '';
  const pct = progress?.total ? Math.round((progress.done / progress.total) * 100) : 0;
  const resultCode = String(status?.lastResult || '');
  const resultText = resultCode.startsWith('uploaded ') ? (Number(resultCode.slice(9)) ? `${plural(Number(resultCode.slice(9)), 'file')} uploaded` : 'Everything is up to date')
    : resultCode === 'unauthorized' ? 'Sign in again — the saved session expired'
      : resultCode === 'deadline' ? 'Paused overnight; remaining files continue next run'
        : resultCode === 'cancelled' ? 'Last sync was cancelled'
          : resultCode === 'interrupted' ? 'The previous sync was interrupted; it is safe to run again'
            : resultCode === 'attention_required' ? 'One or more folders need access again'
              : resultCode === 'sync_incomplete' ? 'Some folders could not finish and will retry'
          : resultCode === 'not_configured' ? 'Server or login is not configured'
            : resultCode === 'schedule_failed' ? 'Android could not schedule the nightly job'
              : resultCode === 'sync_failed' ? 'Last sync failed'
                : syncReason(resultCode) || 'Waiting for the first run';
  const resultError = ['unauthorized', 'not_configured', 'schedule_failed', 'sync_failed', 'sync_incomplete', 'attention_required'].includes(resultCode);
  const lastRun = Number(status?.lastRun || 0);
  const nextRun = Number(status?.nextRun || 0);
  const load = () => {
    if (!hasSync) return;
    setFolders(parseNativeJson(native?.syncList?.(), { folders: [] }).folders || []);
    setStatus(parseNativeJson(native?.syncStatus?.(), { running: false, folders: [] }));
  };
  useEffect(() => {
    if (!hasSync) return;
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [hasSync]);
  if (!hasSync) return null;
  return (
    <Section title="Folder sync — this phone" subtitle="Folders sync both ways at night, while the phone charges on Wi-Fi. Camera backup only adds photos.">
      <div className="grid sm:grid-cols-3 gap-2 mb-4">
        <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
          <p className="text-xs muted">Status</p>
          <p className={cx('text-sm mt-1', status.running ? 'text-brand-300' : resultError ? 'text-accent-red' : 'text-slate-200')}>{status.running ? 'Syncing now' : resultText}</p>
        </div>
        <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
          <p className="text-xs muted">Last run</p>
          <p className="text-sm text-slate-200 mt-1">{lastRun ? formatRelative(new Date(lastRun).toISOString()) : 'Never'}</p>
        </div>
        <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
          <p className="text-xs muted">Next run</p>
          <p className="text-sm text-slate-200 mt-1">{nextRun ? new Date(nextRun).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : 'After a folder is added'}</p>
          <p className="text-[11px] muted mt-0.5">Waits for charging + Wi-Fi</p>
        </div>
      </div>
      {progressText && (
        <div className="mb-4">
          <div className="text-sm text-brand-300 flex items-center gap-1.5 mb-2"><span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse" /> {progressText}</div>
          <div className="h-2 rounded-full bg-white/[0.07] overflow-hidden"><div className="h-full bg-brand-500 transition-all" style={{ width: `${pct}%` }} /></div>
        </div>
      )}
      <div className="space-y-2">
        {folders.length === 0 ? (
          <EmptyState icon={<Icon.Phone size={28} />} title="No phone folders" subtitle="Add a folder to keep it in sync automatically while charging." />
        ) : folders.map(f => (
          <div key={f.uri} className="flex items-center gap-3 rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
            <div className="w-10 h-10 rounded-lg bg-brand-500/15 text-brand-300 grid place-items-center shrink-0"><Icon.Folder size={19} /></div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2"><p className="text-sm font-medium text-white truncate">{f.label}</p><span className={cx('rounded px-2 py-0.5 text-[11px] shrink-0', f.mode === 'backup' ? 'bg-slate-500/15 text-slate-300' : 'bg-brand-500/20 text-brand-200')}>{f.mode === 'backup' ? 'Backup' : 'Two-way'}</span></div>
              <p className={cx('text-xs flex items-center gap-1.5', progress?.folder === f.label ? 'text-brand-300' : f.health?.state === 'permission_required' || f.health?.state === 'error' ? 'text-accent-red' : f.health?.state === 'warning' ? 'text-accent-amber' : 'muted')}>
                {progress?.folder === f.label && <span className="w-2 h-2 rounded-full bg-brand-400 animate-pulse shrink-0" />}
                <span className="min-w-0 break-words">{progress?.folder === f.label ? progressText : (syncReason(f.health?.message) || (status.running ? 'Waiting for this folder...' : 'Syncs the next time the phone charges on Wi-Fi'))}</span>
              </p>
            </div>
            {f.health?.state === 'permission_required' && <button className="btn-ghost shrink-0" onClick={() => native?.syncAdd?.()}>Grant access</button>}
            <button className="icon-btn text-slate-400 hover:text-accent-red hover:bg-accent-red/10" title="Remove" aria-label={`Remove ${f.label}`} onClick={() => setRemoveFor(f)}><Icon.Trash size={16} /></button>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-2 mt-5">
        <button className="btn-primary" onClick={() => { native?.syncAdd?.(); setTimeout(load, 1200); setTimeout(load, 3500); }}><Icon.Plus size={15} /> Add folder</button>
        {native?.syncAddCamera && <button className="btn-secondary" onClick={() => { native.syncAddCamera?.(); setTimeout(load, 1500); setTimeout(load, 4000); }}><Icon.Photos size={15} /> Enable camera backup</button>}
        <button className="btn-secondary" onClick={() => { native?.syncNow?.(); setTimeout(load, 1000); }}><Icon.Refresh size={15} /> Sync now</button>
        {status.running && status.manual && native?.syncCancel && <button className="btn-ghost" onClick={() => { native.syncCancel?.(); setTimeout(load, 500); }}>Cancel sync</button>}
      </div>
      <p className="text-xs text-slate-500 mt-3">The first sync starts right away, later ones run at night. Camera backup never removes anything from your phone.</p>
      <ConfirmModal open={!!removeFor} onClose={() => setRemoveFor(null)} onConfirm={() => { native?.syncRemove?.(removeFor.uri); load(); }}
        title="Stop syncing this folder?" message={`"${removeFor?.label || ''}" no longer syncs. The files on this phone and in Aerie all stay.`} confirmLabel="Remove" danger />
    </Section>
  );
}

function SyncConflictsSection() {
  const [items, setItems] = useState<any[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState('');
  const load = () => api.sync.conflicts().then(r => { setItems(r.items || []); setFailed(false); }).catch(() => setFailed(true));
  useEffect(() => { load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, []);
  const resolve = async (id: string, action: 'device' | 'server' | 'dismiss') => {
    setBusy(id);
    try { await api.sync.resolveConflict(id, action); setItems(old => (old || []).filter(x => x.id !== id)); toast('Choice saved', 'success', action === 'device' ? 'The device version uploads on its next sync. The old one stays in the file\u2019s version history.' : action === 'server' ? 'Aerie keeps its version. The file on the device is not changed.' : 'Both files stay as they are. You are asked again if one changes.'); }
    catch { toast('Could not save your choice', 'error', 'Please try again.'); }
    finally { setBusy(''); }
  };
  if (items === null && !failed) return null;
  const when = (ms: unknown) => Number(ms) > 0 ? `, ${new Date(Number(ms)).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
  return <Section title="Sync conflict centre" subtitle="Choose what to keep when a file changed in two places.">
    {items === null ? <LoadError text="Could not check for conflicts." onRetry={load} /> : !items.length ? <p className="text-sm text-accent-green flex items-center gap-2"><Icon.Check size={16} /> No unresolved conflicts.</p> : <div className="space-y-3">{items.map(c => <div key={c.id} className="rounded-xl border border-accent-amber/20 bg-accent-amber/[0.04] p-4">
      <div className="flex items-start gap-3"><Icon.Warning size={18} className="text-accent-amber mt-0.5 shrink-0" /><div className="min-w-0 flex-1"><p className="text-sm font-medium text-white break-words">{c.relPath}</p><p className="text-xs muted truncate">{baseDisplayName(c.base)}</p><p className="text-xs muted">On the device: {formatBytes(c.deviceSize || 0)}{when(c.deviceMtime)}</p><p className="text-xs muted">In Aerie: {formatBytes(c.serverSize || 0)}{when(c.serverMtime)}</p></div></div>
      <div className="flex flex-wrap gap-2 mt-3 ml-7"><button className="btn-secondary !py-1.5" disabled={busy === c.id} onClick={() => resolve(c.id, 'device')}>Keep device copy</button><button className="btn-secondary !py-1.5" disabled={busy === c.id} onClick={() => resolve(c.id, 'server')}>Keep server copy</button><button className="btn-ghost !py-1.5" disabled={busy === c.id} onClick={() => resolve(c.id, 'dismiss')}>Dismiss</button></div>
    </div>)}</div>}
  </Section>;
}

function baseDisplayName(base: string): string {
  return base.replace(/^\/?Sync\//, '') || base.replace(/^\//, '') || 'Sync';
}

function filePathForBase(base: string): string {
  return base.startsWith('/') ? base : `/${base}`;
}

function ServerSyncSection() {
  const nav = useNavigate();
  const [bases, setBases] = useState<ServerSyncBase[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = async () => {
    setFailed(false);
    try { setBases((await api.sync.bases()).bases || []); }
    catch { setFailed(true); }
  };
  useEffect(() => { load(); }, []);

  return (
    <Section title="Synced on the server" subtitle="Folders already backed up to Aerie.">
      {failed ? <LoadError text="Could not load your synced folders." onRetry={load} /> : bases === null ? (
        <div className="grid place-items-center py-8 text-brand-400"><Spinner size={26} /></div>
      ) : bases.length === 0 ? (
        <EmptyState icon={<Icon.Folder size={28} />} title="Nothing synced yet" subtitle="Synced folders will appear here after your devices upload them." />
      ) : (
        <div className="space-y-2">
          {bases.map(b => {
            const path = filePathForBase(b.base);
            const lastChange = b.lastChange ? formatRelative(new Date(b.lastChange).toISOString()) : '—';
            return (
              <div key={b.base} className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl bg-white/[0.025] border border-white/[0.05] p-3">
                <div className="w-10 h-10 rounded-lg bg-brand-500/15 text-brand-300 grid place-items-center shrink-0"><Icon.Folder size={19} /></div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-white truncate">{baseDisplayName(b.base)}</p>
                  <p className="text-xs muted mt-0.5">{plural(b.files, 'file')} · {formatBytes(b.bytes)}</p>
                </div>
                <p className="text-xs text-slate-500 sm:w-36 sm:text-right shrink-0">last change {lastChange}</p>
                <button className="btn-ghost shrink-0" onClick={() => nav(`/files?path=${encodeURIComponent(path)}`)}>
                  <Icon.Files size={15} /> Open in Files
                </button>
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function DuplicateFilesSection() {
  const [state, setState] = useState<DedupState>({ type: null, status: 'idle', progress: 0 });
  const [confirmOpen, setConfirmOpen] = useState(false);
  const running = !!state.jobId && (state.status === 'queued' || state.status === 'running');
  const pct = Math.round(Math.max(0, Math.min(1, state.progress || 0)) * 100);

  const loadLast = async () => {
    try { setState(await api.dedup.last()); }
    catch (e: any) { toast('Could not load duplicate status', 'error', e?.message); }
  };

  const startScan = async () => {
    try {
      const r = await api.dedup.scan();
      setState({ type: 'scan', status: 'queued', progress: 0, jobId: r.jobId });
    } catch (e: any) { toast('Could not start duplicate scan', 'error', e?.message); }
  };

  const startRemove = async () => {
    try {
      const r = await api.dedup.remove();
      setState({ type: 'remove', status: 'queued', progress: 0, jobId: r.jobId });
    } catch (e: any) { toast('Could not remove duplicates', 'error', e?.message); }
  };

  useEffect(() => { loadLast(); }, []);
  useEffect(() => {
    if (!running || !state.jobId) return;
    const tick = async () => {
      try {
        const j = await api.dedup.job(state.jobId!);
        setState(s => ({ ...s, status: j.status, progress: j.progress || 0, error: j.error, result: j.result }));
      } catch (e: any) {
        // A short hiccup is retried on the next tick; a job that is gone never comes back.
        if (e?.status === 404) setState(s => ({ ...s, status: 'error', error: 'The scan was stopped. Please start it again.' }));
      }
    };
    tick();
    const t = setInterval(tick, 2000);
    return () => clearInterval(t);
  }, [running, state.jobId]);

  let body: React.ReactNode;
  if (running) {
    const label = `${state.type === 'remove' ? 'Removing' : 'Scanning'}… ${pct}%`;
    body = (
      <div>
        <div className="flex items-center justify-between text-sm mb-2">
          <span className="text-brand-300">{label}</span>
          <span className="text-slate-500">{state.status === 'queued' ? 'Queued' : 'Running'}</span>
        </div>
        <div className="h-2 rounded-full bg-white/[0.08] overflow-hidden">
          <div className="h-full bg-brand-500 transition-all" style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  } else if (state.status === 'error') {
    body = (
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
        <p className="text-sm text-accent-red">{state.error || 'Duplicate job failed.'}</p>
        <button className="btn-secondary" onClick={startScan}><Icon.Refresh size={15} /> Scan again</button>
      </div>
    );
  } else if (state.type === 'remove' && state.status === 'done') {
    body = (
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 justify-between">
        <p className="text-sm text-white">Moved {plural(state.result?.removed || 0, 'file')} ({formatBytes(state.result?.bytesMovedToTrash || 0)}) to trash. Empty trash to reclaim that space.</p>
        <button className="btn-secondary" onClick={startScan}><Icon.Refresh size={15} /> Scan again</button>
      </div>
    );
  } else if (state.type === 'scan' && state.status === 'done' && (state.result?.sets || 0) > 0) {
    const thumbs = (state.result?.samples || []).map((s: any) => s.keepThumb).filter(Boolean).slice(0, 8);
    body = (
      <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] p-4">
        <div className="flex flex-col lg:flex-row lg:items-center gap-4 justify-between">
          <div className="min-w-0">
            <p className="text-lg font-semibold text-white">
              {state.result.sets} duplicate sets · {formatBytes(state.result.bytesRemovable || 0)} reclaimable after emptying trash · {plural(state.result.removable || 0, 'file')}
            </p>
            {thumbs.length > 0 && (
              <div className="flex gap-2 mt-3 overflow-hidden">
                {thumbs.map((src: string, i: number) => (
                  <img key={`${src}-${i}`} src={api.url(src)} className="w-14 h-14 rounded-lg object-cover bg-white/[0.04] border border-white/[0.06]" />
                ))}
              </div>
            )}
          </div>
          <button className="btn-danger shrink-0" onClick={() => setConfirmOpen(true)}><Icon.Trash size={15} /> Remove duplicates</button>
        </div>
      </div>
    );
  } else if (state.type === 'scan' && state.status === 'done') {
    body = <p className="text-sm text-accent-green">No duplicates found — your library is tidy.</p>;
  } else {
    body = <button className="btn-primary" onClick={startScan}><Icon.Search size={15} /> Scan for duplicates</button>;
  }

  return (
    <Section title="Duplicate files" subtitle="Find photos and videos stored more than once. Copies move to Files trash and won't sync back; empty trash when you're ready to reclaim the space.">
      {body}
      <ConfirmModal open={confirmOpen} onClose={() => setConfirmOpen(false)} onConfirm={startRemove}
        title="Remove duplicate files" message="Extra copies are moved to Files trash and flagged so your devices won't upload them again." confirmLabel="Remove duplicates" danger />
    </Section>
  );
}

function SetupCard() {
  return (
    <div className="glass rounded-2xl px-5 py-4 border !border-brand-500/50">
      <div className="flex flex-col sm:flex-row sm:items-center gap-4">
        <div className="w-10 h-10 rounded-xl grid place-items-center bg-brand-500/20 text-brand-300 shrink-0">
          <Icon.Refresh size={20} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-white">Set it up on your devices</p>
          <div className="mt-2 grid gap-2 text-sm text-slate-300">
            <p className="flex items-center gap-2"><Icon.Desktop size={16} className="text-brand-300 shrink-0" /> Desktop app — back up or two-way mirror any folder</p>
            <p className="flex items-center gap-2"><Icon.Phone size={16} className="text-brand-300 shrink-0" /> Android app — uploads your chosen folders every night while charging</p>
          </div>
        </div>
        <Link to="/get-apps" className="btn-primary shrink-0"><Icon.Download size={15} /> Get the apps</Link>
      </div>
    </div>
  );
}

export default function FolderSync() {
  const hasDesktop = !!window.aerieSync;
  const hasPhone = !!window.CloudBoxNative?.syncList;

  return (
    <div className="animate-fade-in space-y-6">
      <PageHeader
        title="Folder Sync"
        subtitle="Keep folders the same on all your devices. Camera backups only add photos, they never delete."
        icon={<NavIcon.Refresh size={26} />}
      />
      <DesktopSyncSection />
      <PhoneSyncSection />
      {!hasDesktop && !hasPhone && <SetupCard />}
      <SyncConflictsSection />
      <DuplicateFilesSection />
      <ServerSyncSection />
    </div>
  );
}
