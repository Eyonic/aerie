import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatBytes, formatRelative } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { normalizeInternalRoute } from '../lib/internal-route';
import { EmptyState, PageHeader, PageLoader } from '../components/ui';
import type { Notification } from '../lib/model';

type Job = { link?: string; retryable?: boolean; acknowledgedAt?: string; id: string; type: string; status: string; prompt?: string; progress: number; error?: string; createdAt: string; finishedAt?: string };
type Conflict = { id: string; base: string; relPath: string; deviceSize?: number; serverSize?: number; updatedAt?: string };

const jobTitle = (job: Job) => {
  const action = String(job.prompt || '').split(':')[0];
  if (job.type === 'subtitles') return action === 'translate' ? 'Translate subtitles' : action === 'sync' ? 'Synchronize subtitles' : 'Generate AI subtitles';
  if (job.type === 'dedup') return action === 'remove' ? 'Remove duplicate files' : 'Scan duplicate files';
  if (job.type === 'music') return 'Generate AI music';
  if (job.type === 'image') return 'Generate AI image';
  return job.prompt || job.type;
};

const jobLink = (job: Job) => job.link || (job.type === 'dedup' ? '/sync'
  : job.type === 'music' ? '/music-studio'
    : job.type === 'image' ? '/ai-images'
      : '/jobs');

/** Some tools store a bare code such as `music_generation_failed`; show it as words. */
const jobError = (error?: string) => {
  if (!error) return '';
  if (!/^[a-z0-9]+(_[a-z0-9]+)+$/.test(error)) return error;
  const words = error.replace(/_/g, ' ').replace(/\bai\b/g, 'AI');
  return `${words[0].toUpperCase()}${words.slice(1)}.`;
};

/** The same dots as in the bell menu. Whether a message was read shows in its title. */
const NOTE_DOT: Record<string, string> = { success: 'bg-accent-green', warning: 'bg-accent-amber', error: 'bg-accent-red' };
const isJobNotice = (job: Job, note: Notification) => note.level === 'error' && !!note.link && note.link === jobLink(job);

function ToneIcon({ tone }: { tone: 'error' | 'warning' | 'success' | 'info' }) {
  return <div className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-xl',
    tone === 'error' ? 'bg-accent-red/15 text-accent-red'
      : tone === 'warning' ? 'bg-accent-amber/15 text-accent-amber'
        : tone === 'success' ? 'bg-accent-green/15 text-accent-green' : 'bg-brand-500/15 text-brand-400')}>
    {tone === 'error' ? <Icon.Close size={18} /> : tone === 'warning' ? <Icon.Warning size={18} /> : tone === 'success' ? <Icon.Check size={18} /> : <Icon.Bell size={18} />}
  </div>;
}

export default function Jobs() {
  const navigate = useNavigate();
  const user = useAuth(state => state.user);
  const [loadError, setLoadError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const [conflicts, setConflicts] = useState<Conflict[]>([]);

  const load = async () => {
    const [jobResult, notificationResult, conflictResult] = await Promise.allSettled([
      api.jobs.list(), api.notifications.list(), user?.features?.sync === false ? Promise.resolve({ items: [] }) : api.sync.conflicts(),
    ]);
    setLoadError(jobResult.status === 'rejected');
    if (jobResult.status === 'fulfilled') setJobs(jobResult.value.items || []);
    if (notificationResult.status === 'fulfilled') setNotifications(notificationResult.value || []);
    if (conflictResult.status === 'fulfilled') setConflicts(conflictResult.value.items || []);
  };

  useEffect(() => {
    void load();
    const refresh = () => { if (!document.hidden) void load(); };
    const timer = setInterval(refresh, 5000);
    document.addEventListener('visibilitychange', refresh);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [user?.features?.sync]);

  const activeJobs = useMemo(() => (jobs || []).filter(job => job.status === 'queued' || job.status === 'running'), [jobs]);
  const failedJobs = useMemo(() => (jobs || []).filter(job => job.status === 'error' && !job.acknowledgedAt), [jobs]);
  // A failed job also raises an error notification pointing at the same tool;
  // the job card (with the error text and Retry) already covers it, so the
  // notification is not listed — or counted — a second time.
  const attentionNotifications = useMemo(() => notifications.filter(note => !note.read && (note.level === 'warning'
    || (note.level === 'error' && !failedJobs.some(job => isJobNotice(job, note))))), [notifications, failedJobs]);
  const recentJobs = useMemo(() => (jobs || []).filter(job => job.status === 'done' || !!job.acknowledgedAt).slice(0, 12), [jobs]);
  const attentionCount = conflicts.length + failedJobs.length + attentionNotifications.length;

  const openNotification = async (note: Notification) => {
    try { await api.notifications.read(note.id); } catch { /* navigation remains useful */ }
    setNotifications(old => old.map(item => item.id === note.id ? { ...item, read: true } : item));
    const destination = normalizeInternalRoute(note.link);
    if (destination) navigate(destination);
  };

  const markAllRead = async () => {
    try {
      await api.notifications.read();
      setNotifications(old => old.map(note => ({ ...note, read: true })));
    } catch (error: any) { toast('Could not mark the messages as read', 'error', error?.message); }
  };

  const resolveConflict = async (conflict: Conflict, action: 'device' | 'server' | 'dismiss') => {
    if (busy) return; setBusy(conflict.id);
    try {
      await api.sync.resolveConflict(conflict.id, action);
      setConflicts(old => old.filter(item => item.id !== conflict.id));
      toast('Conflict resolved', 'success', action === 'device' ? 'The device copy will be used.' : action === 'server' ? 'The server copy was kept.' : 'The conflict was dismissed.');
    } catch (error: any) { toast('Could not resolve conflict', 'error', error?.message); }
    finally { setBusy(null); }
  };

  const jobAction = async (job: Job, action: 'retry' | 'acknowledge') => {
    if (busy) return; setBusy(job.id);
    try {
      await api.jobs[action](job.id);
      // Dealing with the job also settles the failure notification it raised.
      await Promise.all(notifications.filter(note => !note.read && isJobNotice(job, note))
        .map(note => api.notifications.read(note.id).catch(() => undefined)));
      await load();
    }
    catch (error: any) { toast('Could not update job', 'error', error?.message); }
    finally { setBusy(null); }
  };
  if (jobs === null && !loadError) return <PageLoader />;

  return <div className="animate-fade-in">
    {loadError && <div className="card p-4 mb-4 flex flex-wrap items-center justify-between gap-3 text-sm" role="alert"><span>{jobs ? 'Could not refresh. You see the last known state.' : 'Could not load your jobs. This page keeps trying.'}</span><button className="btn-secondary" onClick={() => void load()}>Retry</button></div>}
    <PageHeader title="Action Centre" subtitle={attentionCount ? `${attentionCount} item${attentionCount === 1 ? '' : 's'} need attention` : 'Messages and running work'} icon={<NavIcon.Bell size={26} />}
      actions={notifications.some(note => !note.read) ? <button className="btn-secondary" onClick={() => void markAllRead()}>Mark all read</button> : undefined} />

    {!attentionCount && !activeJobs.length && !notifications.length && !recentJobs.length ? !jobs ? null : <EmptyState icon={<Icon.Check size={30} />} title="Nothing needs your attention" subtitle="Sync conflicts, failed work and important system messages will appear here." /> : <div className="space-y-7">
      {(attentionCount > 0) && <section>
        <h2 className="section-title mb-3">Needs attention</h2>
        <div className="space-y-3">
          {conflicts.map(conflict => <div key={`conflict:${conflict.id}`} className="card p-4">
            <div className="flex items-start gap-3"><ToneIcon tone="warning" /><div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold text-white">Choose which copy to keep</p><p className="mt-0.5 truncate text-xs muted">{conflict.relPath} · device {formatBytes(conflict.deviceSize || 0)} · server {formatBytes(conflict.serverSize || 0)}</p>
              <div className="mt-3 flex flex-wrap gap-2"><button className="btn-secondary !py-1.5" disabled={!!busy} onClick={() => void resolveConflict(conflict, 'device')}>Keep device</button><button className="btn-secondary !py-1.5" disabled={!!busy} onClick={() => void resolveConflict(conflict, 'server')}>Keep server</button><button className="btn-ghost !py-1.5" onClick={() => navigate('/sync')}>Inspect</button><button className="btn-ghost !py-1.5" disabled={!!busy} onClick={() => void resolveConflict(conflict, 'dismiss')}>Dismiss</button></div>
            </div></div>
          </div>)}
          {failedJobs.map(job => <div key={`failed:${job.type}:${job.id}`} className="card p-4">
            <div className="flex items-start gap-3"><ToneIcon tone="error" /><div className="min-w-0 flex-1"><p className="text-sm font-semibold text-white">{jobTitle(job)} failed</p><p className="mt-1 break-words text-xs text-accent-red">{jobError(job.error) || 'Open it to try again.'}</p>
              <div className="mt-3 flex gap-2">{job.link && <button className="btn-secondary" onClick={() => navigate(job.link!)}>Open item</button>}
                {job.retryable && <button className="btn-primary" disabled={!!busy} onClick={() => void jobAction(job, 'retry')}>Retry</button>}
                <button className="btn-ghost" disabled={!!busy} onClick={() => void jobAction(job, 'acknowledge')}>Dismiss</button></div>
            </div></div></div>)}
          {attentionNotifications.map(note => <button key={`note:${note.id}`} onClick={() => void openNotification(note)} className="card flex w-full items-start gap-3 p-4 text-left card-hover"><ToneIcon tone={note.level === 'error' ? 'error' : 'warning'} /><span className="min-w-0 flex-1"><span className="block text-sm font-semibold text-white">{note.title}</span><span className="mt-0.5 block text-xs muted">{note.body}</span></span>{normalizeInternalRoute(note.link) && <Icon.ChevronRight size={17} className="mt-2 shrink-0 text-slate-500" />}</button>)}
        </div>
      </section>}

      {activeJobs.length > 0 && <section><h2 className="section-title mb-3">In progress</h2><div className="space-y-3">{activeJobs.map(job => {
        const pct = Math.round(Math.max(0, Math.min(1, job.progress || 0)) * 100);
        return <div key={`active:${job.type}:${job.id}`} className="card p-4"><div className="flex items-center gap-3"><ToneIcon tone="info" /><div className="min-w-0 flex-1"><div className="flex justify-between gap-2"><p className="truncate text-sm font-semibold text-white">{jobTitle(job)}</p><span className="text-xs text-brand-300">{job.status === 'queued' ? 'Queued' : `${pct}%`}</span></div><div className="mt-2 h-2 overflow-hidden rounded-full bg-white/[0.07]"><div className="h-full bg-brand-500 transition-all" style={{ width: `${Math.max(2, pct)}%` }} /></div></div></div></div>;
      })}</div></section>}

      {(notifications.length > 0 || recentJobs.length > 0) && <section><h2 className="section-title mb-3">Recent</h2><div className="divide-y divide-white/[0.05] overflow-hidden rounded-2xl border border-white/[0.07] bg-white/[0.02]">
        {notifications.filter(note => !attentionNotifications.some(item => item.id === note.id)).slice(0, 15).map(note => <button key={note.id} onClick={() => void openNotification(note)} className="flex w-full items-center gap-3 p-3 text-left hover:bg-white/[0.035]"><span className={cx('h-2 w-2 shrink-0 rounded-full', NOTE_DOT[note.level] || 'bg-white')} /><span className="min-w-0 flex-1"><span className={cx('block truncate text-sm', note.read ? 'text-slate-300' : 'font-semibold text-white')}>{note.title}</span><span className="block truncate text-xs muted">{note.body}</span></span><span className="shrink-0 text-[11px] text-slate-500">{formatRelative(note.ts)}</span></button>)}
        {recentJobs.map(job => {
          const row = <>{job.status === 'error' ? <Icon.Close size={15} className="shrink-0 text-accent-red" /> : <Icon.Check size={15} className="shrink-0 text-accent-green" />}<span className="min-w-0 flex-1"><span className="block truncate text-sm text-slate-300">{jobTitle(job)}{job.status === 'error' ? ' failed' : ''}</span>{job.status === 'error' && job.error && <span className="block truncate text-xs text-accent-red/80" title={jobError(job.error)}>{jobError(job.error)}</span>}</span><span className="shrink-0 text-[11px] text-slate-500">{formatRelative(job.finishedAt || job.createdAt)}</span></>;
          const key = `done:${job.type}:${job.id}`;
          return job.link
            ? <button key={key} onClick={() => navigate(job.link!)} className="flex w-full items-center gap-3 p-3 text-left hover:bg-white/[0.035]">{row}</button>
            : <div key={key} className="flex items-center gap-3 p-3">{row}</div>;
        })}
      </div></section>}
    </div>}
  </div>;
}
