import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { toast } from '../lib/store';
import { formatBytes, cx } from '../lib/utils';
import { PageHeader, Badge, Spinner, EmptyState, ConfirmModal } from '../components/ui';
import { TONE } from '../lib/tones';
import type { BackupConfiguration, BackupStatus } from '../lib/model';

import { currentLocale } from '../lib/i18n';
const STALE_MS = 30 * 60 * 60 * 1000; // ~30h: a nightly backup older than this is stale

interface HistoryRow {
  name: string;
  sizeBytes?: number;
  createdAt: string;
  success: boolean;
  kind?: 'recovery_bundle' | 'legacy_database';
  note?: string;
}

// The server answers with short codes; say what happened and what to do.
function explain(error: unknown): string {
  const message = String((error as any)?.message || error || '');
  const rules: Array<[RegExp, string]> = [
    [/already_running/, 'A backup is already running.'],
    [/free space|ENOSPC/i, 'The server does not have enough free space. Existing backups are kept.'],
    [/source_changed/, 'A file kept changing while it was being copied. Try again in a few minutes.'],
    [/restore_already_pending/, 'Another restore is already waiting for a restart. Cancel that one first.'],
    [/restore_requires_manual|restore_already_in_progress/, 'An earlier restore did not finish. It has to be repaired on the server first.'],
    [/backup_not_found/, 'This backup no longer exists. Refresh the list.'],
    [/ENOENT/, 'A file on the server was moved or deleted in the meantime. Try again.'],
    [/sqlite_/, 'The database did not pass its check.'],
    [/backup_object_|checksum|integrity|manifest|unsupported/, 'This backup is damaged or incomplete, so it cannot be used.'],
    [/failed to fetch|networkerror|load failed/i, 'The server could not be reached. Check your connection and try again.'],
  ];
  return rules.find(([pattern]) => pattern.test(message))?.[1] || message || 'Please try again.';
}

// No answer from Aerie itself: the connection dropped, or a proxy gave up waiting while the server works on.
function unanswered(error: any): boolean {
  const status = Number(error?.status || 0);
  return !status || (status >= 502 && status <= 504) || status >= 520;
}

type Pill = { label: string; color: 'green' | 'red' | 'amber'; dot: string };

// Backups are timestamped by the Aerie host, whose wall clock can drift from
// the viewer's browser. Comparing a server timestamp to the browser's Date.now()
// makes a just-created backup read "10m ago" instead of "just now". We pass in a
// measured server↔browser skew (ms) so ages are computed against the server clock,
// and defensively coerce a naive (timezone-less) timestamp to UTC.
function relative(iso: string | null | undefined, skew = 0): string {
  if (!iso) return '—';
  const norm = /[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso}Z`;
  const t = new Date(norm).getTime();
  if (isNaN(t)) return '—';
  const s = Math.round((Date.now() + skew - t) / 1000);
  if (s < 60) return 'just now';
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24); if (d < 7) return `${d}d ago`;
  return new Date(norm).toLocaleDateString(currentLocale(), { year: 'numeric', month: 'short', day: 'numeric' });
}

// The backend exposes the comprehensive recovery bundle under the historical
// `db` key for compatibility with older clients.
function isRealBackup(b: BackupStatus): boolean {
  return b.key === 'db' && !!b.lastRun && b.success;
}

// Only a failure that no later backup has made up for.
function openFailure(b: BackupStatus, configuration: BackupConfiguration | null) {
  const failure = b.key === 'db' ? configuration?.lastFailure : null;
  return failure && (!b.lastRun || new Date(failure.at).getTime() > new Date(b.lastRun).getTime()) ? failure : null;
}

function statusOf(b: BackupStatus, nightlyEnabled: boolean, skew = 0): Pill {
  if (b.key !== 'db') {
    // Not independently backed up. Off-site is simply not configured.
    if (b.key === 'offsite' || (!b.nextRun && !b.lastRun)) return { label: 'Not configured', color: 'amber', dot: TONE.warning };
    return { label: 'Not scheduled', color: 'amber', dot: TONE.warning };
  }
  if (!b.lastRun) return { label: 'Pending', color: 'amber', dot: TONE.warning };
  if (!b.success) return { label: 'Failed', color: 'red', dot: TONE.error };
  if (!nightlyEnabled) return { label: 'Verified', color: 'green', dot: TONE.done };
  const normalized = /[zZ]|[+-]\d{2}:?\d{2}$/.test(b.lastRun) ? b.lastRun : `${b.lastRun}Z`;
  const age = Date.now() + skew - new Date(normalized).getTime();
  if (age > STALE_MS) return { label: 'Stale', color: 'amber', dot: TONE.warning };
  return { label: 'Healthy', color: 'green', dot: TONE.done };
}

function formatNextRun(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'unknown';
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${sameDay ? 'Today' : 'Tomorrow'} ${time}`;
}

function StatTile({ icon, label, value, sub }: { icon: React.ReactNode; label: string; value: string; sub?: string }) {
  return (
    <div className="card p-4 sm:p-5">
      <div className="w-9 h-9 sm:w-10 sm:h-10 rounded-xl grid place-items-center bg-ink-700 text-slate-400">{icon}</div>
      <p className="text-xl sm:text-2xl font-bold text-white mt-3 tracking-tight truncate" title={value}>{value}</p>
      <p className="text-sm muted">{label}</p>
      {sub && <p className="text-xs text-slate-500 mt-1 break-words">{sub}</p>}
    </div>
  );
}

function StatusCard({ b, skew, configuration }: { b: BackupStatus; skew: number; configuration: BackupConfiguration | null }) {
  const failure = openFailure(b, configuration);
  const st: Pill = failure ? { label: 'Last run failed', color: 'red', dot: TONE.error } : statusOf(b, configuration?.nightly.enabled ?? false, skew);
  const real = isRealBackup(b);
  const lastRunLabel = b.lastRun ? relative(b.lastRun, skew) : 'Never';
  const sizeLabel = real && b.sizeBytes != null ? formatBytes(b.sizeBytes) : '—';
  const nextRunText = b.key !== 'db'
    ? 'Not scheduled'
    : !configuration
      ? 'Unavailable'
      : configuration.nightly.enabled
        ? `${configuration.nightly.localTime} · ${configuration.nightly.timeZone}`
        : 'Automation off';
  const note = b.note || (b.key !== 'db' ? 'Not independently backed up yet — the nightly job snapshots the database.' : undefined);
  return (
    <div className="card card-hover p-5 flex flex-col">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-10 h-10 rounded-xl grid place-items-center bg-white/[0.04] text-slate-300 shrink-0">
            <Icon.Backup size={20} />
          </div>
          <div className="min-w-0">
            <p className="font-semibold text-white leading-snug break-words">{b.name}</p>
            <p className="text-xs text-slate-500 truncate font-mono">{b.key}</p>
          </div>
        </div>
        <div className="shrink-0">
          <Badge color={st.color}>
            <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: st.dot }} />
              {st.label}
            </span>
          </Badge>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3">
        <div className="rounded-xl bg-white/[0.02] border border-white/[0.05] px-3 py-2.5">
          <p className="text-xs text-slate-500">Last run</p>
          <p className="text-sm text-slate-200 mt-0.5 truncate">{lastRunLabel}</p>
        </div>
        <div className="rounded-xl bg-white/[0.02] border border-white/[0.05] px-3 py-2.5">
          <p className="text-xs text-slate-500">Size</p>
          <p className="text-sm text-slate-200 mt-0.5 truncate">{sizeLabel}</p>
        </div>
        <div className="rounded-xl bg-white/[0.02] border border-white/[0.05] px-3 py-2.5">
          <p className="text-xs text-slate-500">Next run</p>
          <p className="text-sm text-slate-200 mt-0.5 truncate">{nextRunText}</p>
        </div>
        <div className="rounded-xl bg-white/[0.02] border border-white/[0.05] px-3 py-2.5">
          <p className="text-xs text-slate-500">Health</p>
          <p className={cx('text-sm mt-0.5', st.color === 'green' ? 'text-accent-green' : st.color === 'red' ? 'text-accent-red' : 'text-accent-amber')}>{st.label}</p>
        </div>
      </div>

      {failure && <p role="alert" className="text-xs text-accent-red mt-3 leading-relaxed">The nightly backup failed {relative(failure.at, skew)}: {explain(failure.error)} Aerie tries again by itself every 15 minutes.</p>}
      {note && <p className="text-xs text-slate-500 mt-3 leading-relaxed">{note}</p>}
    </div>
  );
}

export default function Backups() {
  const [targets, setTargets] = useState<BackupStatus[] | null>(null);
  const [configuration, setConfiguration] = useState<BackupConfiguration | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [confirm, setConfirm] = useState<HistoryRow | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  // Server truth, not React state: a staged restore must stay visible (and cancellable) across reloads until the restart applies it.
  const [pendingRestore, setPendingRestore] = useState<{ artifact: string | null; requestedAt: string | null; invalid?: boolean } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [serverSkew, setServerSkew] = useState(0); // ms: (server clock) − (browser clock)

  // Measure the server↔browser clock offset from the HTTP Date header so relative
  // times are computed against the same clock the backups were stamped with.
  const syncClock = async () => {
    try {
      const res = await fetch('/api/backups/history', {
        method: 'HEAD', cache: 'no-store', credentials: 'same-origin',
      });
      const h = res.headers.get('date');
      const server = h ? new Date(h).getTime() : NaN;
      if (!isNaN(server)) setServerSkew(server - Date.now());
    } catch { /* best-effort — fall back to the browser clock */ }
  };

  const load = async () => {
    setLoading(true); setLoadError(null);
    try {
      const [list, hist, config, staged] = await Promise.all([
        api.backups.list(),
        api.backups.history(),
        api.backups.configuration(),
        api.backups.pendingRestore().catch(() => null),
      ]);
      setPendingRestore(staged?.pending ?? null);
      setTargets(Array.isArray(list) ? (list as BackupStatus[]) : []);
      setHistory(Array.isArray(hist) ? (hist as HistoryRow[]) : []);
      setConfiguration(config);
    } catch (error: any) {
      const status = Number(error?.status || 0);
      const detail = String(error?.message || error || 'request_failed').replace(/_/g, ' ');
      setLoadError(status === 403
        ? 'Access denied (403). Backup status and recovery bundles are available only to administrators.'
        : `Backup data could not be loaded${status ? ` (${status})` : ''}: ${detail}`);
    } finally { setLoading(false); }
  };

  useEffect(() => { void syncClock(); void load(); }, []);

  // A backup started last night, in another window or before a reload is just as busy as one started here.
  const elsewhere = !running && !!configuration?.running;
  useEffect(() => {
    if (!elsewhere) return;
    const timer = window.setInterval(() => {
      api.backups.configuration().then(next => { if (!next.running) void load(); }).catch(() => undefined);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [elsewhere]);
  const busy = running || elsewhere;

  const runNow = async () => {
    setRunning(true);
    const before = history[0]?.name;
    const startedAt = Date.now() + serverSkew - 60_000;
    try {
      const res: any = await api.backups.run();
      // Anchor the clock skew to the just-created backup so it reads "just now"
      // immediately, regardless of host clock drift.
      const t = res?.createdAt ? new Date(res.createdAt).getTime() : NaN;
      if (!isNaN(t)) setServerSkew(t - Date.now());
      // The server emits a live "Backup complete" notification (SSE → toast in
      // the top bar). Don't fire a second toast here or the user sees a duplicate.
      await load();
    } catch (e: any) {
      const msg = String(e?.message || e || '');
      if (msg.includes('403') || /forbidden/i.test(msg)) {
        toast('Not allowed', 'warning', 'Only administrators can trigger a backup.');
      } else {
        // A lost connection does not stop the backup on the server: ask before calling it failed.
        const now = await api.backups.configuration().catch(() => null);
        if (now) setConfiguration(now);
        const newest = now && !now.running && unanswered(e) ? (await api.backups.history().catch(() => []))[0] as HistoryRow | undefined : undefined;
        if (now?.running) toast('A backup is running', 'info', 'It continues on the server. This page updates when it is done.');
        else if (!now && unanswered(e)) toast('Connection lost', 'warning', 'The backup may still be running on the server. Refresh in a few minutes to see the result.');
        else if (newest?.success && newest.name !== before && new Date(newest.createdAt).getTime() >= startedAt) {
          toast('Backup complete', 'success', 'It finished while the connection was lost.');
          await load();
        } else { toast('Backup failed', 'error', explain(e)); if (now) await load(); }
      }
    } finally {
      setRunning(false);
    }
  };

  const cancelRestore = async () => {
    setCancelling(true);
    try {
      await api.backups.cancelRestore();
      setPendingRestore(null);
      toast('Staged restore cancelled', 'success', 'The next restart keeps the current data.');
    } catch (e: any) {
      // 404 = already applied or cancelled elsewhere; re-read the truth either way.
      if (e?.status !== 404) toast('Could not cancel the restore', 'error', explain(e));
      await load();
    } finally { setCancelling(false); }
  };

  const doRestore = async (row: HistoryRow) => {
    setRestoring(row.name);
    try {
      await api.backups.restore(row.name);
      setPendingRestore({ artifact: row.name, requestedAt: new Date().toISOString() });
      toast('Restore staged', 'success', 'Restart Aerie when you are ready to apply it.');
      await load();
    } catch (e: any) {
      const msg = String(e?.message || e || '');
      if (msg.includes('403') || /forbidden/i.test(msg)) {
        toast('Not allowed', 'warning', 'Only administrators can restore a backup.');
      } else {
        if (!unanswered(e)) toast('Restore not staged', 'error', `${explain(e)} Nothing was changed.`);
        // Without an answer the server may still be checking, and stage the restore afterwards.
        else toast('Connection lost', 'warning', 'The server may still be checking this backup. Refresh in a few minutes to see whether the restore was staged.');
      }
    } finally {
      setRestoring(null);
    }
  };

  const summary = useMemo(() => {
    const list = targets || [];
    // Newest first. An unusable newest backup must not hide the good one before it.
    const good = history.filter(row => row.success);
    const lastSuccess = good[0]?.createdAt || list.find(isRealBackup)?.lastRun;
    return { lastSuccess, latest: good[0], count: good.length };
  }, [targets, history]);

  const nightly = configuration?.nightly;
  const nextRunLabel = nightly?.nextRunAt ? formatNextRun(nightly.nextRunAt) : null;

  if (!targets && loading) {
    return <div className="grid place-items-center h-full min-h-[50vh] text-brand-400"><Spinner size={34} /></div>;
  }

  if (!targets) return (
    <div className="animate-fade-in">
      <PageHeader title="Backups" subtitle="Verified recovery bundles for your database, files, versions, and durable app data." icon={<NavIcon.Backup size={26} />} />
      <div className="card">
        <EmptyState icon={<Icon.Warning size={28} />} title="Backups could not be loaded" subtitle={loadError || 'The backup service is unavailable.'}
          action={<button className="btn-primary" disabled={loading} onClick={() => void load()}>
            {loading ? <Spinner size={15} /> : <Icon.Refresh size={15} />} Retry
          </button>} />
      </div>
    </div>
  );

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Backups"
        subtitle="Verified recovery bundles for your database, files, versions, and durable app data."
        icon={<NavIcon.Backup size={26} />}
        actions={
          <button className="btn-primary" onClick={runNow} disabled={busy} title="Capture a snapshot now">
            {busy ? <Spinner size={16} /> : <Icon.Refresh size={16} />}
            <span className="ml-1">{busy ? 'Running…' : 'Run backup now'}</span>
          </button>
        }
      />

      {loadError && (
        <div role="alert" className="rounded-xl border border-accent-red/25 bg-accent-red/[0.07] px-4 py-3 mb-6 flex items-start gap-3">
          <Icon.Warning size={17} className="text-accent-red shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">Backup data may be out of date</p><p className="text-xs text-slate-400 mt-0.5">{loadError}</p></div>
          <button className="btn-secondary !py-1.5" disabled={loading} onClick={() => void load()}>{loading ? <Spinner size={14} /> : <Icon.Refresh size={14} />} Retry</button>
        </div>
      )}

      {/* Restore info banner */}
      {pendingRestore && (
        <div className="glass rounded-2xl px-5 py-4 mb-6 flex items-start gap-3 border !border-brand-500">
          <div className="w-9 h-9 rounded-xl grid place-items-center bg-brand-500/20 text-brand-300 shrink-0">
            <Icon.Info size={18} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-white">Restore staged — restart required</p>
            <p className="text-sm text-slate-300 mt-0.5 leading-relaxed">
              {pendingRestore.invalid ? 'A staged restore request exists but cannot be read. Cancel it to keep the next restart safe.'
                : <><span className="font-mono text-slate-200 break-all">{pendingRestore.artifact}</span>{pendingRestore.requestedAt ? ` was staged ${new Date(pendingRestore.requestedAt).toLocaleString(currentLocale())}.` : ' is staged.'} The NEXT restart of the Aerie container — including an update or host reboot — replaces the current database and files with it. Cancel if that is no longer what you want.</>}
            </p>
          </div>
          <button className="btn-secondary shrink-0 !py-1.5" onClick={cancelRestore} disabled={cancelling}>
            {cancelling ? <Spinner size={14} /> : <Icon.Close size={14} />}Cancel restore
          </button>
        </div>
      )}

      {/* Summary tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4 mb-6">
        <StatTile
          icon={<Icon.Check size={20} />}
          label="Last successful backup"
          value={summary.lastSuccess ? relative(summary.lastSuccess, serverSkew) : 'None yet'}
        />
        <StatTile
          icon={<Icon.Cloud size={20} />}
          label="Latest recovery bundle"
          value={summary.latest?.sizeBytes != null ? formatBytes(summary.latest.sizeBytes) : '—'}
          sub={summary.count ? `Latest of ${summary.count} recovery bundle${summary.count === 1 ? '' : 's'}` : 'No recovery bundle yet'}
        />
        <StatTile
          icon={<Icon.Clock size={20} />}
          label="Nightly automation"
          value={!nightly ? 'Unavailable' : nightly.enabled ? `${nightly.localTime} nightly` : 'Disabled'}
          sub={!nightly
            ? 'Schedule details could not be loaded'
            : nightly.enabled
              ? `Server time · ${nightly.timeZone}${nextRunLabel ? ` · next ${nextRunLabel} your time` : ''}`
              : 'Switch on Nightly recovery bundle in System Tasks'}
        />
        <StatTile
          icon={<Icon.Shield size={20} />}
          label="Retention"
          value={configuration ? `Last ${configuration.retention} kept` : 'Unavailable'}
          sub={configuration ? 'Older recovery bundles are pruned' : 'Retention details could not be loaded'}
        />
      </div>

      <div className="card p-4 mb-6 text-sm muted">New backups store unchanged file contents once and share them across snapshots. Sizes below show the full protected data, not extra disk space per run. Export creates a portable full archive. Existing full archives are retained during the transition.</div>
      {/* Reassuring banner */}
      <div className="glass rounded-2xl px-5 py-4 mb-6 flex items-start gap-3 border border-accent-amber/30">
        <div className="w-9 h-9 rounded-xl grid place-items-center bg-accent-amber/15 text-accent-amber shrink-0">
          <Icon.Warning size={18} />
        </div>
        <div>
          <p className="text-sm font-medium text-white">A backup isn't trusted until it's been restored in a test.</p>
          <p className="text-xs text-slate-400 mt-0.5">Periodically restore a recent snapshot to prove your backups actually work before you need them.</p>
        </div>
      </div>

      {/* Status cards */}
      <h2 className="section-title mb-3">Backup status</h2>
      {targets.length === 0 ? (
        <div className="card p-2 mb-8">
          <EmptyState
            icon={<Icon.Backup size={28} />}
            title="No backup targets configured"
            subtitle="Backup destinations will appear here once configured."
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 mb-8">
          {targets.map(b => <StatusCard key={b.key} b={b} skew={serverSkew} configuration={configuration} />)}
        </div>
      )}

      {/* History */}
      <div className="flex items-center justify-between mb-3">
        <h2 className="section-title">Backup history</h2>
        <button className="btn-ghost" onClick={() => void load()} disabled={loading} title="Refresh">
          {loading ? <Spinner size={16} /> : <Icon.Refresh size={16} />}
        </button>
      </div>
      <div className="card !p-0 overflow-hidden">
        {history.length === 0 ? (
          <EmptyState
            icon={<Icon.Clock size={28} />}
            title="No backup runs yet"
            subtitle="Completed snapshots will appear here with their status, size, and a restore action."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm min-w-[560px]">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-white/[0.06]">
                  <th className="font-medium px-4 sm:px-5 py-3">Recovery bundle</th>
                  <th className="font-medium px-4 sm:px-5 py-3">Size</th>
                  <th className="font-medium px-4 sm:px-5 py-3">When</th>
                  <th className="font-medium px-4 sm:px-5 py-3">Status</th>
                  <th className="font-medium px-4 sm:px-5 py-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h, i) => (
                  <tr key={h.name ?? i} className="border-b border-white/[0.04] last:border-0 hover:bg-white/[0.02]">
                    <td className="px-4 sm:px-5 py-3">
                      <div className="flex items-center gap-2.5">
                        <Icon.Backup size={16} className="text-slate-500 shrink-0" />
                        <span className="text-slate-200 font-mono text-xs truncate max-w-[220px]" title={h.name}>{h.name}</span>
                      </div>
                      {!h.success && h.note && <p className="text-xs text-slate-400 mt-1 max-w-[260px]">{h.note}</p>}
                    </td>
                    <td className="px-4 sm:px-5 py-3 text-slate-400 whitespace-nowrap">{h.sizeBytes != null ? formatBytes(h.sizeBytes) : '—'}</td>
                    <td className="px-4 sm:px-5 py-3 text-slate-400 whitespace-nowrap">{h.createdAt ? relative(h.createdAt, serverSkew) : '—'}</td>
                    <td className="px-4 sm:px-5 py-3">
                      {h.success
                        ? <Badge color="green">Success</Badge>
                        : h.kind === 'legacy_database' ? <Badge color="amber">Database only</Badge>
                          : <Badge color="red">Not usable</Badge>}
                    </td>
                    <td className="px-4 sm:px-5 py-3 text-right whitespace-nowrap">
                      {h.success && h.kind === 'recovery_bundle' && <a className="btn-secondary !py-1.5 !px-3 text-xs mr-2 align-middle" href={`/api/backups/export/${encodeURIComponent(h.name)}`}>Export</a>}
                      <button
                        className="btn-secondary !py-1.5 !px-3 text-xs align-middle"
                        onClick={() => setConfirm(h)}
                        disabled={!h.success || !!restoring || !!pendingRestore}
                        title={pendingRestore ? 'Another restore is already waiting for a restart' : h.success ? 'Validate and stage this recovery bundle' : 'Unverified bundles cannot be restored'}
                      >
                        {restoring === h.name ? <Spinner size={14} /> : <Icon.Refresh size={14} />}
                        <span className="ml-1">{restoring === h.name ? 'Checking…' : 'Restore'}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmModal
        open={!!confirm}
        onClose={() => setConfirm(null)}
        onConfirm={() => { if (confirm) doRestore(confirm); }}
        title="Stage this recovery bundle?"
        message={`Aerie first checks the backup from ${confirm ? new Date(confirm.createdAt).toLocaleString(currentLocale(), { dateStyle: 'medium', timeStyle: 'short' }) : ''}; that can take several minutes. Nothing changes until Aerie restarts. Then everyone's files, versions and the database go back to that moment, and anything newer is only kept in a safety backup made just before.`}
        confirmLabel="Validate and stage"
        danger
      />
    </div>
  );
}
