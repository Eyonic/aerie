import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { toast } from '../lib/store';
import { cx, formatBytes, formatRelative } from '../lib/utils';
import {
  timeMachineApi,
  type TimeMachineDiff,
  type TimeMachineEntry,
  type TimeMachineRetention,
  type TimeMachineSnapshot,
  type TimeMachineTask,
} from '../lib/time-machine-api';
import { Badge, ConfirmModal, EmptyState, Modal, PageHeader, PageLoader, Spinner } from '../components/ui';
import { getToken } from '../lib/api';

import { currentLocale } from '../lib/i18n';
type RestoreMode = 'skip' | 'rename' | 'overwrite';

const parentPath = (value: string) => value === '/' ? '/' : value.slice(0, value.lastIndexOf('/')) || '/';
const nameOf = (value: string) => value === '/' ? 'All files' : value.slice(value.lastIndexOf('/') + 1);
type CompareProgress = { scannedFiles: number; scannedBytes: number; hashedFiles: number; hashedBytes: number; currentPath: string | null };
type CompareRunning = { status: 'running'; startedAt: string; progress: CompareProgress; baselineFiles: number };

// "Compare with current" walks the live tree on the server. Ask with ?wait so a
// slow compare answers 202 + progress instead of holding the request; polling
// keeps the server scan alive, leaving the page lets it stop.
async function fetchCompare(id: string, path: string, signal: AbortSignal): Promise<TimeMachineDiff | CompareRunning> {
  const params = new URLSearchParams({ path, against: 'current', limit: '1000', wait: '8' });
  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(`/api/time-machine/snapshots/${encodeURIComponent(id)}/diff?${params}`, { headers, signal });
  if (!response.ok) {
    let message = response.statusText || 'request_failed';
    try { message = (await response.json()).error || message; } catch { /* non-JSON failure */ }
    throw new Error(message);
  }
  return response.json();
}

export function compareProgressText(progress: CompareProgress, baselineFiles: number): string {
  const checked = progress.scannedFiles.toLocaleString(currentLocale());
  const of = baselineFiles > 0 ? ` of ~${baselineFiles.toLocaleString(currentLocale())}` : '';
  const hashed = progress.hashedFiles > 0 ? ` · re-reading ${progress.hashedFiles.toLocaleString(currentLocale())} touched ${progress.hashedFiles === 1 ? 'file' : 'files'}` : '';
  return `Checked ${checked}${of} ${progress.scannedFiles === 1 ? 'file' : 'files'}${hashed}`;
}

const PLAIN_ERRORS: Record<string, string> = {
  time_machine_busy: 'Another snapshot or restore is still running. Try again when it is finished.',
  storage_quota_exceeded: 'There is not enough free space in your cloud. Emptying the Trash in Files can help.',
  storage_device_full: 'The server does not have enough free disk space for this.',
  snapshot_path_not_found: 'This item is not in this snapshot.',
  snapshot_not_found: 'This snapshot no longer exists.',
  snapshot_object_missing: 'The saved copy of a file is missing, so nothing was restored.',
  snapshot_object_corrupt: 'The saved copy of a file is damaged, so nothing was restored.',
  snapshot_integrity_failed: 'This snapshot is damaged and cannot be used.',
  destination_parent_not_directory: 'Part of that location is a file, not a folder. Choose another place.',
  unsafe_destination_symlink: 'That location goes through a link. Choose a normal folder.',
  unsafe_symlink: 'That location goes through a link. Choose a normal folder.',
  restore_failed_previous_in_trash: 'The restore stopped halfway. What was there before is safe in the Trash in Files.',
  root_restore_requires_new_destination: 'Type a new folder name to restore everything into.',
  cannot_replace_storage_root: 'Your whole cloud cannot be replaced at once. Choose a folder.',
  invalid_path: 'That location is not valid.',
  reserved_path: 'That location is not valid.',
};
const errorMessage = (error: any, fallback: string) => {
  const raw = String(error?.message || error || fallback);
  // Server errors (5xx, such as a full cloud) arrive as "code (reference …)".
  return PLAIN_ERRORS[raw.replace(/ \(reference [^)]*\)$/, '')] || raw.replace(/_/g, ' ');
};
// The connection dropped or a proxy gave up; the server itself may still be busy.
const lostAnswer = (error: any) => error instanceof TypeError || [502, 504, 524].includes(Number(error?.status));

const isAutomatic = (snapshot: TimeMachineSnapshot) => snapshot.label === 'Automatic snapshot';
const snapshotDate = (snapshot: TimeMachineSnapshot) => new Date(snapshot.createdAt)
  .toLocaleString(currentLocale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const snapshotTitle = (snapshot: TimeMachineSnapshot) => isAutomatic(snapshot) || !snapshot.label ? snapshotDate(snapshot) : snapshot.label;
const plural = (count: number, one: string) => `${count.toLocaleString(currentLocale())} ${one}${count === 1 ? '' : 's'}`;

/** What differs inside each folder shown, so a lost file can be found without opening every folder. */
export function folderChanges(diff: TimeMachineDiff | null, parent: string): Map<string, { missing: number; changed: number }> {
  const result = new Map<string, { missing: number; changed: number }>();
  const prefix = parent === '/' ? '/' : `${parent}/`;
  for (const { path, change, before } of diff?.changes || []) {
    if (change === 'added' || before?.type === 'directory' || !path.startsWith(prefix)) continue;
    const slash = path.indexOf('/', prefix.length);
    if (slash < 0) continue;
    const folder = path.slice(0, slash);
    const counts = result.get(folder) || { missing: 0, changed: 0 };
    if (change === 'removed') counts.missing++; else counts.changed++;
    result.set(folder, counts);
  }
  return result;
}

function ChangeBadge({ change }: { change?: string }) {
  if (!change) return null;
  const details: Record<string, { label: string; color: 'green' | 'red' | 'amber' | 'cyan' }> = {
    added: { label: 'Added since', color: 'green' },
    removed: { label: 'Missing now', color: 'red' },
    modified: { label: 'Changed', color: 'amber' },
    'type-changed': { label: 'Type changed', color: 'cyan' },
  };
  const item = details[change];
  return item ? <Badge color={item.color}>{item.label}</Badge> : null;
}

function FolderBadge({ counts, partial }: { counts: { missing: number; changed: number }; partial: boolean }) {
  const more = partial ? '+' : '';
  return counts.missing ? <Badge color="red">{counts.missing}{more} missing</Badge> : <Badge color="amber">{counts.changed}{more} changed</Badge>;
}

function EntryIcon({ entry }: { entry: TimeMachineEntry }) {
  return (
    <div className={cx('w-9 h-9 rounded-xl grid place-items-center shrink-0',
      entry.type === 'directory' ? 'bg-brand-500/15 text-brand-300' : 'bg-white/[0.05] text-slate-400')}>
      {entry.type === 'directory' ? <Icon.Folder size={18} /> : entry.type === 'symlink' ? <Icon.Link size={17} /> : <Icon.Doc size={17} />}
    </div>
  );
}

function SnapshotList({ snapshots, selected, onSelect }: {
  snapshots: TimeMachineSnapshot[];
  selected: string | null;
  onSelect: (snapshot: TimeMachineSnapshot) => void;
}) {
  return (
    <aside className="card overflow-hidden lg:sticky lg:top-4 lg:self-start">
      <div className="px-4 py-3 border-b border-white/[0.06]">
        <p className="text-xs text-slate-500 font-semibold">Timeline</p>
      </div>
      <div className="max-h-[32vh] lg:max-h-[65vh] overflow-y-auto p-2">
        {snapshots.map(snapshot => (
          <button key={snapshot.id} aria-current={selected === snapshot.id || undefined} onClick={() => onSelect(snapshot)}
            className={cx('w-full text-left rounded-xl px-3 py-3 transition-colors border',
              selected === snapshot.id ? 'bg-ink-700 border-ink-500' : 'border-transparent hover:bg-ink-700')}>
            <div className="flex items-start gap-2.5">
              <span className={cx('mt-1.5 w-2 h-2 rounded-full shrink-0', selected === snapshot.id ? 'bg-brand-500' : 'bg-slate-600')} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-white truncate">
                  {snapshotTitle(snapshot)}
                </span>
                <span className="block text-xs text-slate-500 mt-0.5">{isAutomatic(snapshot) ? 'Automatic · ' : ''}{formatRelative(snapshot.createdAt)} · {plural(snapshot.fileCount, 'file')}</span>
                {snapshot.warningCount > 0 && <span className="block text-[11px] text-accent-amber mt-1">{snapshot.warningCount} skipped item{snapshot.warningCount === 1 ? '' : 's'}</span>}
              </span>
            </div>
          </button>
        ))}
      </div>
    </aside>
  );
}

function RetentionEditor({ open, policy, policyError, onRetryPolicy, onClose, onSaved, onPruned }: {
  open: boolean;
  policy: TimeMachineRetention | null;
  policyError: string | null;
  onRetryPolicy: () => Promise<unknown>;
  onClose: () => void;
  onSaved: (policy: TimeMachineRetention) => void;
  onPruned: () => Promise<void>;
}) {
  const [draft, setDraft] = useState<TimeMachineRetention | null>(policy);
  const [saving, setSaving] = useState(false);
  const [pruning, setPruning] = useState(false);
  const [retryingPolicy, setRetryingPolicy] = useState(false);
  const [confirmPrune, setConfirmPrune] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; retry: 'save' | 'apply' | 'refresh' } | null>(null);
  useEffect(() => {
    if (!open) return;
    setDraft(policy);
    setActionError(null);
    setConfirmPrune(false);
  }, [open, policy]);

  const retryPolicy = async () => {
    setRetryingPolicy(true);
    try { await onRetryPolicy(); }
    finally { setRetryingPolicy(false); }
  };

  if (!draft) return (
    <Modal open={open} onClose={onClose} title="Automatic snapshots and retention" size="sm">
      {policyError ? (
        <div role="alert" className="rounded-xl border border-accent-red/25 bg-accent-red/[0.07] p-4">
          <p className="text-sm font-medium text-white">Retention settings could not be loaded</p>
          <p className="text-xs text-slate-400 mt-1">{policyError}</p>
          <button className="btn-secondary mt-3" disabled={retryingPolicy} onClick={() => void retryPolicy()}>
            {retryingPolicy ? <Spinner size={15} /> : <Icon.Refresh size={15} />} Retry
          </button>
        </div>
      ) : <div className="grid place-items-center py-10"><Spinner /></div>}
    </Modal>
  );
  const number = (key: keyof TimeMachineRetention, value: string) => setDraft({ ...draft, [key]: Math.max(0, Number(value) || 0) });
  const field = (label: string, key: keyof TimeMachineRetention, suffix: string) => (
    <label className="block">
      <span className="text-xs text-slate-400">{label}</span>
      <span className="mt-1 flex items-center rounded-xl bg-ink-900 border border-edge overflow-hidden focus-within:border-white focus-within:ring-1 focus-within:ring-white">
        <input className="input aerie-plain-focus border-0 rounded-none bg-transparent flex-1" type="number" min="0"
          value={String(draft[key] ?? '')} onChange={event => number(key, event.target.value)} />
        <span className="text-xs text-slate-500 px-3">{suffix}</span>
      </span>
    </label>
  );
  const save = async () => {
    setSaving(true); setActionError(null);
    try {
      const saved = await timeMachineApi.saveRetention(draft);
      setDraft(saved); onSaved(saved); toast('Retention saved', 'success'); onClose();
    } catch (error: any) {
      setActionError({ message: `The policy was not saved: ${errorMessage(error, 'Please try again.')}`, retry: 'save' });
    }
    finally { setSaving(false); }
  };
  const applyNow = async () => {
    setPruning(true); setActionError(null);
    let stage: 'save' | 'apply' = 'save';
    try {
      const saved = await timeMachineApi.saveRetention(draft);
      setDraft(saved); onSaved(saved);
      stage = 'apply';
      const result = await timeMachineApi.prune();
      toast('Old snapshots removed', 'success', `${plural(result.removedSnapshots, 'snapshot')} removed, ${formatBytes(result.removedBytes)} freed.`);
      try { await onPruned(); }
      catch (error: any) {
        setActionError({ message: `Retention was applied, but the timeline could not refresh: ${errorMessage(error, 'Please retry the refresh.')}`, retry: 'refresh' });
      }
    } catch (error: any) {
      setActionError({
        message: stage === 'save'
          ? `Nothing was pruned because the policy could not be saved: ${errorMessage(error, 'Please try again.')}`
          : `The policy was saved, but old snapshots could not be pruned: ${errorMessage(error, 'Please try again.')}`,
        retry: 'apply',
      });
    }
    finally { setPruning(false); }
  };
  const retryAction = async () => {
    if (!actionError) return;
    if (actionError.retry === 'save') return save();
    if (actionError.retry === 'apply') return applyNow();
    setPruning(true); setActionError(null);
    try { await onPruned(); }
    catch (error: any) {
      setActionError({ message: `The timeline still could not refresh: ${errorMessage(error, 'Please try again.')}`, retry: 'refresh' });
    } finally { setPruning(false); }
  };
  const busy = saving || pruning;
  const close = () => { if (!busy) onClose(); };
  return (
    <>
    <Modal open={open} onClose={close} dismissible={!busy} title="Automatic snapshots and retention" size="lg" footer={<>
      <button className="btn-secondary mr-auto" disabled={busy} onClick={() => setConfirmPrune(true)}>{pruning ? <Spinner size={15} /> : <Icon.Trash size={15} />} Apply now</button>
      <button className="btn-ghost" disabled={busy} onClick={close}>Cancel</button>
      <button className="btn-primary" disabled={busy} onClick={() => void save()}>{saving && <Spinner size={15} />} Save policy</button>
    </>}>
      <div className="flex items-center justify-between rounded-xl bg-white/[0.025] border border-white/[0.06] p-4 mb-5">
        <div><p className="text-sm font-medium text-white">Automatic snapshots</p><p className="text-xs muted mt-0.5">Runs even when no browser is open.</p></div>
        <button type="button" role="switch" aria-checked={draft.enabled} aria-label="Automatic snapshots"
          onClick={() => setDraft({ ...draft, enabled: !draft.enabled })}
          className={cx('w-11 h-6 rounded-full relative transition-colors', draft.enabled ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge')}>
          <span className={cx('absolute top-0.5 w-5 h-5 rounded-full transition-all', draft.enabled ? 'left-[22px] bg-ink-950' : 'left-0.5 bg-white')} />
        </button>
      </div>
      <div className="grid sm:grid-cols-2 gap-4">
        {field('Take a snapshot every', 'intervalHours', 'hours')}
        {field('Keep every snapshot for', 'hourlyHours', 'hours')}
        {field('Keep one snapshot per day for', 'dailyDays', 'days')}
        {field('Keep one snapshot per week for', 'weeklyWeeks', 'weeks')}
        {field('Keep one snapshot per month for', 'monthlyMonths', 'months')}
        {field('Always retain at least', 'minimumSnapshots', 'snapshots')}
      </div>
      <label className="block mt-4">
        <span className="text-xs text-slate-400">Total size limit for all snapshots (optional)</span>
        <span className="mt-1 flex items-center rounded-xl bg-ink-900 border border-edge overflow-hidden focus-within:border-white focus-within:ring-1 focus-within:ring-white">
          <input className="input aerie-plain-focus border-0 rounded-none bg-transparent flex-1" type="number" min="0" placeholder="Unlimited"
            value={draft.maximumBytes === null ? '' : String(Math.round(draft.maximumBytes / 1024 / 1024 / 1024))}
            onChange={event => setDraft({ ...draft, maximumBytes: Number(event.target.value) > 0 ? Number(event.target.value) * 1024 ** 3 : null })} />
          <span className="text-xs text-slate-500 px-3">GB</span>
        </span>
      </label>
      {actionError && (
        <div role="alert" className="mt-4 rounded-xl border border-accent-red/25 bg-accent-red/[0.07] p-3 flex items-start gap-3">
          <Icon.Warning size={16} className="text-accent-red shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm text-slate-200">{actionError.message}</p></div>
          <button className="btn-secondary !py-1.5" disabled={busy} onClick={() => void retryAction()}><Icon.Refresh size={14} /> Retry</button>
        </div>
      )}
      <p className="text-xs text-slate-500 mt-4 leading-relaxed">Files that did not change are stored only once, so snapshots use less space than their size suggests. The size limit never removes the smallest number of snapshots you always keep.</p>
    </Modal>
    <ConfirmModal open={confirmPrune} onClose={() => setConfirmPrune(false)} title="Remove old snapshots now?" danger
      confirmLabel="Save and remove"
      message="Aerie saves these settings and then permanently deletes the snapshots they no longer keep. Your current files are not touched. This cannot be undone."
      onConfirm={() => { void applyNow(); }} />
    </>
  );
}

export default function TimeMachine() {
  const [snapshots, setSnapshots] = useState<TimeMachineSnapshot[] | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [currentPath, setCurrentPath] = useState('/');
  const [tree, setTree] = useState<{ entry: TimeMachineEntry; entries: TimeMachineEntry[]; warnings: string[] } | null>(null);
  const [diff, setDiff] = useState<TimeMachineDiff | null>(null);
  const [compareRunning, setCompareRunning] = useState<CompareRunning | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareRetry, setCompareRetry] = useState(0);
  const [loadingTree, setLoadingTree] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const [treeRetry, setTreeRetry] = useState(0);
  const [creating, setCreating] = useState(false);
  const [snapshotTask, setSnapshotTask] = useState<TimeMachineTask | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollRetry, setPollRetry] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [restoreEntry, setRestoreEntry] = useState<TimeMachineEntry | null>(null);
  const [restoreMode, setRestoreMode] = useState<RestoreMode>('rename');
  const [destination, setDestination] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreResult, setRestoreResult] = useState<Awaited<ReturnType<typeof timeMachineApi.restore>> | null>(null);
  const [deleteSnapshot, setDeleteSnapshot] = useState<TimeMachineSnapshot | null>(null);
  const [retention, setRetention] = useState<TimeMachineRetention | null>(null);
  const [retentionOpen, setRetentionOpen] = useState(false);

  const loadSnapshots = async (prefer?: string) => {
    const result = await timeMachineApi.snapshots();
    setSnapshots(result.snapshots);
    const next = prefer && result.snapshots.some(item => item.id === prefer) ? prefer
      : selectedId && result.snapshots.some(item => item.id === selectedId) ? selectedId : result.snapshots[0]?.id || null;
    setSelectedId(next);
  };

  const loadRetention = async () => {
    setRetentionError(null);
    try {
      setRetention(await timeMachineApi.retention());
      return true;
    } catch (error: any) {
      setRetentionError(errorMessage(error, 'Retention settings are unavailable.'));
      return false;
    }
  };

  const loadInitial = async () => {
    setInitialLoading(true); setLoadError(null);
    const [snapshotResult, taskResult] = await Promise.allSettled([
      loadSnapshots(),
      timeMachineApi.latestTask().then(({ task }) => {
        if (task && (task.status === 'queued' || task.status === 'running')) {
          setSnapshotTask(task); setCreating(true);
        } else {
          setSnapshotTask(null); setCreating(false);
          if (task?.status === 'failed') setSnapshotError(task.error || 'The most recent snapshot failed.');
        }
      }),
      loadRetention(),
    ]);
    const errors: string[] = [];
    if (snapshotResult.status === 'rejected') errors.push(`Timeline: ${errorMessage(snapshotResult.reason, 'could not load')}`);
    if (taskResult.status === 'rejected') errors.push(`Snapshot status: ${errorMessage(taskResult.reason, 'could not load')}`);
    setLoadError(errors.length ? errors.join(' · ') : null);
    setInitialLoading(false);
  };

  useEffect(() => {
    void loadInitial();
  }, []);

  useEffect(() => {
    const taskId = snapshotTask?.id;
    if (!taskId || (snapshotTask?.status !== 'queued' && snapshotTask?.status !== 'running')) return;
    let active = true;
    let timer: number | undefined;
    let delay = 1000;
    let stopped = false;
    const poll = async () => {
      try {
        const { task } = await timeMachineApi.task(taskId);
        if (!active) return;
        setPollError(null);
        delay = 1000;
        if (task.status === 'completed') {
          stopped = true;
          setCreating(false);
          try {
            await loadSnapshots(task.snapshotId || undefined);
            if (active) {
              // No toast here: the server's "Time Machine snapshot complete" notification already
              // toasts through the live stream, and two near-identical toasts stacked up.
              setCurrentPath('/'); setSnapshotTask(null); setSnapshotError(null);
            }
          } catch (error: any) {
            if (active) {
              setSnapshotTask(null);
              setLoadError(`The snapshot completed, but the timeline could not refresh: ${errorMessage(error, 'Please retry.')}`);
            }
          }
        } else if (task.status === 'failed') {
          stopped = true;
          setCreating(false); setSnapshotTask(null);
          setSnapshotError(task.error || 'The background capture did not complete.');
        } else setSnapshotTask(task);
      } catch (error: any) {
        if (active) {
          setPollError(errorMessage(error, 'Could not read snapshot progress.'));
          delay = Math.min(delay * 2, 15_000);
        }
      } finally {
        if (active && !stopped) timer = window.setTimeout(poll, delay);
      }
    };
    void poll();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [snapshotTask?.id, pollRetry]);

  // The snapshot tree is a manifest read (fast) and is shown at once; the
  // comparison with the live files loads independently with progress.
  useEffect(() => {
    if (!selectedId) { setTree(null); setTreeError(null); return; }
    let active = true;
    setLoadingTree(true);
    setTreeError(null);
    setTree(null);
    timeMachineApi.tree(selectedId, currentPath)
      .then(nextTree => { if (active) setTree(nextTree); })
      .catch((error: any) => { if (active) { setTree(null); setTreeError(error?.message === 'snapshot_path_not_found' ? error.message : errorMessage(error, 'Could not open this snapshot.')); } })
      .finally(() => { if (active) setLoadingTree(false); });
    return () => { active = false; };
  }, [selectedId, currentPath, treeRetry]);

  useEffect(() => {
    setDiff(null); setCompareRunning(null); setCompareError(null);
    if (!selectedId) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const poll = async () => {
      try {
        const result = await fetchCompare(selectedId, currentPath, controller.signal);
        if (controller.signal.aborted) return;
        if ((result as CompareRunning).status === 'running') {
          setCompareRunning(result as CompareRunning);
          timer = window.setTimeout(poll, 1000);
        } else { setCompareRunning(null); setDiff(result as TimeMachineDiff); }
      } catch (error: any) {
        if (controller.signal.aborted) return;
        setCompareRunning(null);
        setCompareError(errorMessage(error, 'The comparison could not be completed.'));
      }
    };
    void poll();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [selectedId, currentPath, treeRetry, compareRetry]);

  const selectedSnapshot = snapshots?.find(item => item.id === selectedId) || null;
  const changeByPath = useMemo(() => new Map((diff?.changes || []).map(change => [change.path, change.change])), [diff]);
  const changesByFolder = useMemo(() => folderChanges(diff, currentPath), [diff, currentPath]);
  const breadcrumbs = useMemo(() => {
    const values = [{ name: 'All files', path: '/' }];
    let running = '';
    for (const part of currentPath.split('/').filter(Boolean)) { running += `/${part}`; values.push({ name: part, path: running }); }
    return values;
  }, [currentPath]);

  const create = async () => {
    setCreating(true); setSnapshotError(null); setPollError(null);
    try {
      const result = await timeMachineApi.create(label.trim() || undefined);
      setSnapshotTask(result.task);
      setCreateOpen(false); setLabel('');
      toast('Snapshot started', 'info', 'You can leave this page; capture continues on the server.');
    } catch (error: any) {
      setCreating(false);
      setSnapshotError(errorMessage(error, 'The snapshot could not be started.'));
    }
  };

  const openRestore = (entry: TimeMachineEntry) => {
    setRestoreEntry(entry); setRestoreMode('rename'); setDestination(entry.path === '/' ? '' : entry.path);
    setRestoreError(null); setRestoreResult(null);
  };
  // Everything at once only goes into a new folder, never over the current files.
  const needsNewFolder = restoreEntry?.path === '/' && !destination.trim().replace(/^\/+/, '');
  const chosenMode: RestoreMode = needsNewFolder ? 'rename' : restoreMode;
  const goneNow = !!restoreEntry && changeByPath.get(restoreEntry.path) === 'removed' && destination.trim() === restoreEntry.path;

  const restore = async () => {
    if (!selectedId || !restoreEntry) return;
    setRestoring(true); setRestoreError(null);
    try {
      const result = await timeMachineApi.restore(selectedId, {
        path: restoreEntry.path,
        destinationPath: destination.trim() || undefined,
        mode: chosenMode,
      });
      setRestoreResult(result);
      setCompareRetry(value => value + 1);
    } catch (error: any) {
      setRestoreError(lostAnswer(error)
        ? 'The connection was lost before the server answered. The restore may still be running: wait for the notification, or check Files, before you try again.'
        : errorMessage(error, 'Please try again.'));
    }
    finally { setRestoring(false); }
  };

  if (snapshots === null && initialLoading) return <PageLoader />;
  if (snapshots === null) return (
    <div className="animate-fade-in">
      <PageHeader title="Time Machine" subtitle="Browse your cloud as it was, compare changes, and restore safely." icon={<NavIcon.TimeMachine size={26} />} />
      <div className="card">
        <EmptyState icon={<Icon.Warning size={30} />} title="Time Machine could not be loaded" subtitle={loadError || 'The snapshot service is unavailable.'}
          action={<button className="btn-primary" disabled={initialLoading} onClick={() => void loadInitial()}>
            {initialLoading ? <Spinner size={15} /> : <Icon.Refresh size={15} />} Retry
          </button>} />
      </div>
    </div>
  );
  return (
    <div className="animate-fade-in">
      <PageHeader title="Time Machine" subtitle="Browse your cloud as it was, compare changes, and restore safely." icon={<NavIcon.TimeMachine size={26} />}
        actions={<>
          <button className="btn-secondary" onClick={() => setRetentionOpen(true)}><Icon.Settings size={15} /> Retention</button>
          <button className="btn-primary" disabled={creating} onClick={() => setCreateOpen(true)}>{creating ? <Spinner size={15} /> : <Icon.Plus size={15} />} {creating ? 'Snapshot running' : 'Snapshot now'}</button>
        </>} />

      {loadError && (
        <div role="alert" className="rounded-xl border border-accent-red/25 bg-accent-red/[0.07] px-4 py-3 mb-4 flex items-start gap-3">
          <Icon.Warning size={17} className="text-accent-red shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">Some Time Machine data could not be loaded</p><p className="text-xs text-slate-400 mt-0.5">{loadError}</p></div>
          <button className="btn-secondary !py-1.5" disabled={initialLoading} onClick={() => void loadInitial()}>{initialLoading ? <Spinner size={14} /> : <Icon.Refresh size={14} />} Retry</button>
        </div>
      )}

      {retentionError && (
        <div role="alert" className="rounded-xl border border-accent-amber/25 bg-accent-amber/[0.07] px-4 py-3 mb-4 flex items-start gap-3">
          <Icon.Warning size={17} className="text-accent-amber shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">Retention settings are unavailable</p><p className="text-xs text-slate-400 mt-0.5">{retentionError}</p></div>
          <button className="btn-secondary !py-1.5" onClick={() => void loadRetention()}><Icon.Refresh size={14} /> Retry</button>
        </div>
      )}

      {snapshotError && (
        <div role="alert" className="rounded-xl border border-accent-red/25 bg-accent-red/[0.07] px-4 py-3 mb-4 flex items-start gap-3">
          <Icon.Warning size={17} className="text-accent-red shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">Snapshot failed</p><p className="text-xs text-slate-400 mt-0.5">{snapshotError}</p></div>
          <button className="btn-secondary !py-1.5" onClick={() => { setSnapshotError(null); setCreateOpen(true); }}><Icon.Refresh size={14} /> Try again</button>
        </div>
      )}

      {pollError && snapshotTask && (
        <div role="status" className="rounded-xl border border-accent-amber/25 bg-accent-amber/[0.07] px-4 py-3 mb-4 flex items-start gap-3">
          <Icon.Warning size={17} className="text-accent-amber shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">Waiting to reconnect to snapshot progress</p><p className="text-xs text-slate-400 mt-0.5">{pollError} Automatic retries slow down after each failure.</p></div>
          <button className="btn-secondary !py-1.5" onClick={() => { setPollError(null); setPollRetry(value => value + 1); }}><Icon.Refresh size={14} /> Retry now</button>
        </div>
      )}

      {snapshotTask && (snapshotTask.status === 'queued' || snapshotTask.status === 'running') && (
        <div className="glass rounded-2xl px-4 py-3 mb-4 border !border-brand-500/50 flex items-center gap-3">
          <Spinner size={18} className="text-brand-300 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-white">{snapshotTask.status === 'queued' ? 'Snapshot queued' : `Protecting ${snapshotTask.processedFiles} ${snapshotTask.processedFiles === 1 ? 'file' : 'files'} · ${formatBytes(snapshotTask.processedBytes)}`}</p>
            <p className="text-xs text-slate-500 truncate mt-0.5">{snapshotTask.currentPath || 'Getting ready…'}</p>
          </div>
          <span className="text-xs text-slate-500">Safe to leave</span>
        </div>
      )}

      {!snapshots.length ? (
        <div className="card">
          <EmptyState icon={<Icon.Clock size={30} />} title="No snapshots yet"
            subtitle="A snapshot remembers all your files as they are now, so you can get them back later. Files that do not change are stored only once."
            action={<button className="btn-primary" disabled={creating} onClick={() => setCreateOpen(true)}>{creating ? 'Snapshot running…' : 'Create first snapshot'}</button>} />
        </div>
      ) : (
        <div className="grid lg:grid-cols-[18rem_minmax(0,1fr)] gap-4">
          <SnapshotList snapshots={snapshots} selected={selectedId} onSelect={snapshot => setSelectedId(snapshot.id)} />
          {/* A div, not <main>: the app shell's #main-content is already the page's main landmark. */}
          <div className="min-w-0 space-y-4">
            {selectedSnapshot && (
              <section className="card p-4 sm:p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-lg font-semibold text-white">{snapshotTitle(selectedSnapshot)}</p>
                    <p className="text-xs muted mt-1">{isAutomatic(selectedSnapshot) ? 'Automatic snapshot' : selectedSnapshot.label ? snapshotDate(selectedSnapshot) : 'Made by hand'} · {plural(selectedSnapshot.fileCount, 'file')} · {formatBytes(selectedSnapshot.totalBytes)}</p>
                  </div>
                  <div className="flex gap-2">
                    <button className="btn-secondary" disabled={!tree || loadingTree} onClick={() => tree && openRestore(tree.entry)}><Icon.Refresh size={15} /> Restore this folder</button>
                    <button className="icon-btn text-slate-400 hover:text-accent-red" title="Delete snapshot" aria-label="Delete snapshot" onClick={() => setDeleteSnapshot(selectedSnapshot)}><Icon.Trash size={16} /></button>
                  </div>
                </div>
                {!diff && compareError && (
                  <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-white/[0.025] border border-white/[0.05] px-3 py-2 text-sm text-slate-400">
                    <Icon.Warning size={15} className="text-accent-amber" />
                    <span className="flex-1 min-w-0">Comparison with your current files failed: {compareError}</span>
                    <button className="btn-ghost text-xs" onClick={() => setCompareRetry(value => value + 1)}><Icon.Refresh size={14} /> Retry</button>
                  </div>
                )}
                {!diff && !compareError && (
                  <div className="mt-4 flex items-center gap-3 rounded-xl bg-white/[0.025] border border-white/[0.05] px-3 py-2 text-sm text-slate-400" role="status">
                    <Spinner size={15} />
                    <span className="min-w-0 truncate">Comparing with your current files…{compareRunning ? ` ${compareProgressText(compareRunning.progress, compareRunning.baselineFiles)}` : ''}</span>
                  </div>
                )}
                {diff && (
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 mt-4">
                    {[
                      ['Added since', diff.summary.added, 'text-accent-green'],
                      ['Missing now', diff.summary.removed, 'text-accent-red'],
                      ['Modified', diff.summary.modified, 'text-accent-amber'],
                      ['Type changed', diff.summary.typeChanged, 'text-accent-cyan'],
                      ['Unchanged', diff.summary.unchanged, 'text-slate-300'],
                    ].map(([title, value, color]) => <div key={String(title)} className="rounded-xl bg-white/[0.025] border border-white/[0.05] px-3 py-2">
                      <p className={cx('text-lg font-semibold', String(color))}>{value}</p><p className="text-[11px] text-slate-500">{title}</p>
                    </div>)}
                  </div>
                )}
              </section>
            )}

            <section className="card overflow-hidden min-h-[24rem]">
              <div className="px-4 py-3 border-b border-white/[0.06] flex flex-wrap items-center gap-1 text-sm">
                {breadcrumbs.map((crumb, index) => <React.Fragment key={crumb.path}>
                  {index > 0 && <Icon.ChevronRight size={14} className="text-slate-500" />}
                  <button className={cx('px-2 py-1 rounded-lg hover:bg-white/[0.05]', index === breadcrumbs.length - 1 ? 'text-white' : 'text-slate-400')}
                    onClick={() => setCurrentPath(crumb.path)}>{crumb.name}</button>
                </React.Fragment>)}
              </div>
              {loadingTree ? <div className="h-64 grid place-items-center text-brand-400"><Spinner size={28} /></div> : treeError === 'snapshot_path_not_found' ? (
                <EmptyState icon={<Icon.Folder size={28} />} title="This folder is not in this snapshot" subtitle="It did not exist yet, or was already gone, when this snapshot was taken."
                  action={<button className="btn-secondary" onClick={() => setCurrentPath('/')}>Show all files</button>} />
              ) : treeError ? (
                <EmptyState icon={<Icon.Warning size={28} />} title="This snapshot could not be opened" subtitle={treeError}
                  action={<button className="btn-secondary" onClick={() => setTreeRetry(value => value + 1)}><Icon.Refresh size={15} /> Retry</button>} />
              ) : !tree ? null : (
                <div>
                  {currentPath !== '/' && <button onClick={() => setCurrentPath(parentPath(currentPath))}
                    className="w-full flex items-center gap-3 px-4 py-3 border-b border-white/[0.045] hover:bg-white/[0.025] text-left">
                    <div className="w-9 h-9 rounded-xl grid place-items-center bg-white/[0.04] text-slate-400"><Icon.ChevronLeft size={17} /></div>
                    <span className="text-sm text-slate-300">Back to {nameOf(parentPath(currentPath))}</span>
                  </button>}
                  {!tree.entries.length ? <EmptyState icon={<Icon.Folder size={28} />} title="This folder was empty" subtitle="There were no items here when the snapshot was taken." />
                    : tree.entries.map(entry => (
                      <div key={entry.path} className="flex items-center gap-3 px-4 py-3 border-b border-white/[0.045] last:border-0 hover:bg-white/[0.025]">
                        <button className="flex items-center gap-3 min-w-0 flex-1 text-left" onClick={() => entry.type === 'directory' ? setCurrentPath(entry.path) : openRestore(entry)}>
                          <EntryIcon entry={entry} />
                          <span className="min-w-0 flex-1">
                            <span className="text-sm text-white break-words line-clamp-2 sm:line-clamp-1">{nameOf(entry.path)}</span>
                            <span className="block text-xs text-slate-500 mt-0.5">{entry.type === 'directory' ? 'Folder' : entry.type === 'symlink' ? `Link to ${entry.linkTarget}` : formatBytes(entry.size)}</span>
                          </span>
                        </button>
                        {changesByFolder.has(entry.path) && changeByPath.get(entry.path) !== 'removed'
                          ? <FolderBadge counts={changesByFolder.get(entry.path)!} partial={!!diff && diff.total > diff.changes.length} />
                          : <ChangeBadge change={changeByPath.get(entry.path)} />}
                        <button className="btn-ghost text-xs" onClick={() => openRestore(entry)}><Icon.Refresh size={14} /> Restore</button>
                      </div>
                    ))}
                  {tree.warnings.length > 0 && <div className="m-4 rounded-xl border border-accent-amber/20 bg-accent-amber/[0.06] p-3">
                    <p className="text-xs font-medium text-accent-amber">{tree.warnings.length} item{tree.warnings.length === 1 ? '' : 's'} could not be captured</p>
                    <p className="text-[11px] text-slate-500 mt-1 truncate" title={tree.warnings.join('\n')}>{tree.warnings[0]}</p>
                  </div>}
                </div>
              )}
            </section>
          </div>
        </div>
      )}

      <Modal open={createOpen} onClose={() => !creating && setCreateOpen(false)} title="Take a snapshot" size="sm" footer={<>
        <button className="btn-ghost" disabled={creating} onClick={() => setCreateOpen(false)}>Cancel</button>
        <button className="btn-primary" disabled={creating} onClick={create}>{creating ? <Spinner size={15} /> : <Icon.Clock size={15} />} {creating ? 'Protecting files…' : 'Create snapshot'}</button>
      </>}>
        <label className="block text-sm text-slate-300">Label <span className="text-slate-500">(optional)</span>
          <input className="input w-full mt-2" maxLength={120} autoFocus placeholder="Before laptop migration" value={label} onChange={event => setLabel(event.target.value)} />
        </label>
        <p className="text-xs muted mt-3 leading-relaxed">Aerie remembers all your files as they are now. Only you can see your snapshots.</p>
      </Modal>

      <Modal open={!!restoreEntry} onClose={() => !restoring && setRestoreEntry(null)} dismissible={!restoring}
        title={restoreResult ? 'Restore finished' : restoreEntry ? `Restore ${nameOf(restoreEntry.path)}` : 'Restore'} size="md" footer={restoreResult ? <>
        <Link className="btn-secondary" to={`/files?path=${encodeURIComponent(parentPath(restoreResult.destinationPath))}`}>Show in Files</Link>
        <button className="btn-primary" onClick={() => setRestoreEntry(null)}>Done</button>
      </> : <>
        <button className="btn-ghost" disabled={restoring} onClick={() => setRestoreEntry(null)}>Cancel</button>
        <button className={chosenMode === 'overwrite' ? 'btn-danger' : 'btn-primary'} disabled={restoring} onClick={restore}>
          {restoring && <Spinner size={15} />} {restoring ? 'Restoring…' : chosenMode === 'overwrite' ? 'Replace' : 'Restore'}</button>
      </>}>
        {restoreResult ? (
          <div role="status" className="text-sm text-slate-300 space-y-2">
            <p>{restoreResult.restored ? `${plural(restoreResult.restored, 'file')} restored to` : restoreResult.skipped ? 'Nothing had to be restored in' : 'Restored to'} <span className="text-white break-words">{restoreResult.destinationPath}</span></p>
            {restoreResult.skipped > 0 && <p>{plural(restoreResult.skipped, 'item')} already there {restoreResult.skipped === 1 ? 'was' : 'were'} left as {restoreResult.skipped === 1 ? 'it is' : 'they are'}.</p>}
            {restoreResult.replaced && <p>What was there before is in the <Link className="text-brand-300 underline" to="/files?tab=trash">Trash</Link>.</p>}
            {restoreResult.sync?.reconciled === false && <p className="text-xs muted">Your synced devices will get these files the next time they sync.</p>}
          </div>
        ) : <>
        {selectedSnapshot && <p className="text-xs muted mb-3">From the snapshot of {snapshotDate(selectedSnapshot)}</p>}
        <label className="block text-sm text-slate-300">Restore to
          <input className="input w-full mt-2 font-mono text-sm" disabled={restoring} placeholder="A new folder, made for you" value={destination} onChange={event => setDestination(event.target.value)} />
        </label>
        {goneNow && <p className="text-xs muted mt-2">This is missing from your files now, so it goes back to its old place.</p>}
        <div role="radiogroup" aria-label="If something is already there" className="grid gap-2 mt-4">
          <p className="text-xs muted">If something is already there</p>
          {([
            ['rename', 'Keep both', needsNewFolder ? 'Everything goes into a new folder. Your current files stay as they are.' : 'Nothing is changed. The restored copy gets a name with today\'s date.'],
            ['skip', 'Only bring back what is missing', 'Files that are there now stay exactly as they are.'],
            ['overwrite', 'Replace', restoreEntry?.type === 'directory'
              ? 'The whole folder goes back to how it was. The current folder, with anything added since, moves to Trash.'
              : 'The older version takes its place. The current file moves to Trash.'],
          ] as [RestoreMode, string, string][]).map(([mode, title, subtitle]) => (
            <button key={mode} type="button" role="radio" aria-checked={chosenMode === mode} disabled={restoring || (needsNewFolder && mode !== 'rename')}
              onClick={() => setRestoreMode(mode)} className={cx('rounded-xl border p-3 text-left transition-colors disabled:opacity-50',
              chosenMode === mode ? 'border-brand-500 bg-ink-700' : 'border-edge hover:bg-ink-700')}>
              <span className="flex items-start gap-3"><span className={cx('mt-1 w-3.5 h-3.5 rounded-full border grid place-items-center shrink-0', chosenMode === mode ? 'border-brand-500' : 'border-edge')}>
                {chosenMode === mode && <span className="w-1.5 h-1.5 rounded-full bg-brand-500" />}
              </span><span><span className="block text-sm text-white">{title}</span><span className="block text-xs muted mt-0.5">{subtitle}</span></span></span>
            </button>
          ))}
        </div>
        {restoring && <p role="status" className="text-xs muted mt-3">A large folder can take a few minutes.</p>}
        {restoreError && <p role="alert" className="text-sm text-accent-red mt-3"><Icon.Warning size={14} className="inline mr-1" />{restoreError}</p>}
        </>}
      </Modal>

      <ConfirmModal open={!!deleteSnapshot} onClose={() => setDeleteSnapshot(null)} title="Delete this snapshot?" danger confirmLabel="Delete snapshot"
        message="Your current files are not touched, but you can no longer go back to this moment. This cannot be undone."
        onConfirm={async () => {
          if (!deleteSnapshot) return;
          try { await timeMachineApi.remove(deleteSnapshot.id); setSelectedId(null); setCurrentPath('/'); await loadSnapshots(); toast('Snapshot deleted', 'success'); }
          catch (error: any) { toast('Could not delete snapshot', 'error', errorMessage(error, 'Please try again.')); }
          finally { setDeleteSnapshot(null); }
        }} />
      <RetentionEditor open={retentionOpen} policy={retention} policyError={retentionError} onRetryPolicy={loadRetention}
        onClose={() => setRetentionOpen(false)} onSaved={setRetention}
        onPruned={() => loadSnapshots()} />
    </div>
  );
}
