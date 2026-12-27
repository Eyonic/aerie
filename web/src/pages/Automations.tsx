import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatRelative } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { Badge, EmptyState, PageHeader, PageLoader } from '../components/ui';
import { currentLocale } from '../lib/i18n';
import type { Automation } from '../lib/model';

const TASK_STYLE: Record<string, {
  icon: React.ReactNode;
  detail: string;
}> = {
  'health-alerts': {
    icon: <Icon.Monitor size={20} />,
    detail: 'The limits and the on/off switch for messages are on the Monitoring page.',
  },
  'nightly-recovery-bundle': {
    icon: <Icon.Backup size={20} />,
    detail: 'Counts as done only when the backup was made and checked.',
  },
  'auto-request-sweep': {
    icon: <Icon.Robot size={20} />,
    detail: 'Only for members who have automatic requests on, and never more than their weekly limit.',
  },
  'time-machine-scheduler': {
    icon: <Icon.Clock size={20} />,
    detail: 'Only for accounts with Time Machine on, when a new snapshot is due.',
  },
  'audiobook-catalog-sync': {
    icon: <Icon.Book size={20} />,
    detail: 'While this is paused, the list of new audiobooks is not updated.',
  },
  'audiobook-identify': {
    icon: <Icon.Book size={20} />,
    detail: 'While this is paused, newly added audiobooks may not show as In library.',
  },
  'request-ready-alerts': {
    icon: <Icon.Bell size={20} />,
    detail: 'While this is paused, members get no message when their request is ready.',
  },
};

function lastRun(value?: string): string {
  return value ? formatRelative(value) : 'Not yet';
}

function Toggle({ automation, busy, onClick }: {
  automation: Automation;
  busy: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      aria-label={`${automation.enabled ? 'Pause' : 'Enable'} ${automation.name}`}
      aria-pressed={automation.enabled}
      className={cx(
        'relative before:absolute before:-inset-2.5 w-12 h-7 rounded-full transition-colors shrink-0 disabled:opacity-60',
        automation.enabled ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge',
      )}
    >
      <span className={cx(
        'absolute top-1 left-1 w-5 h-5 rounded-full transition-transform grid place-items-center',
        automation.enabled ? 'translate-x-5 bg-ink-950' : 'bg-white',
      )}>
        {busy && <span className="w-2.5 h-2.5 rounded-full border-2 border-brand-500 border-t-transparent animate-spin" />}
      </span>
    </button>
  );
}

function TaskCard({ automation, busy, onToggle }: {
  automation: Automation;
  busy: boolean;
  onToggle: () => void;
}) {
  const style = TASK_STYLE[automation.id] || {
    icon: <Icon.Bolt size={20} />,
    detail: 'Aerie does this by itself in the background.',
  };
  return (
    <article className={cx('card p-5 flex flex-col gap-4')}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div
            className="w-11 h-11 rounded-xl grid place-items-center shrink-0 bg-ink-700 text-slate-400"
          >
            {style.icon}
          </div>
          <div className="min-w-0">
            <h2 className="font-semibold text-white leading-snug">{automation.name}</h2>
            <div className="mt-1">
              <Badge color={automation.enabled ? 'green' : 'slate'}>{automation.enabled ? 'On' : 'Paused'}</Badge>
            </div>
          </div>
        </div>
        <Toggle automation={automation} busy={busy} onClick={onToggle} />
      </div>

      <div className="space-y-2.5">
        <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] px-3.5 py-3">
          <p className="text-xs text-slate-500">Schedule</p>
          <p className="text-sm text-slate-200 mt-1">{automation.trigger}</p>
        </div>
        <div className="rounded-xl bg-white/[0.025] border border-white/[0.05] px-3.5 py-3">
          <p className="text-xs text-slate-500">What it does</p>
          <p className="text-sm text-slate-200 mt-1 leading-relaxed">{automation.action}</p>
        </div>
      </div>

      <p className="text-xs text-slate-500 leading-relaxed">{style.detail}</p>
      <div className="grid grid-cols-2 gap-3 mt-auto pt-1">
        <div>
          <p className="text-lg font-semibold text-white">{automation.runCount.toLocaleString(currentLocale())}</p>
          <p className="text-xs text-slate-500">times done</p>
        </div>
        <div>
          <p className="text-sm font-medium text-white mt-1 truncate" title={automation.lastRun || undefined}>{lastRun(automation.lastRun)}</p>
          <p className="text-xs text-slate-500 mt-0.5">last time</p>
        </div>
      </div>
    </article>
  );
}

export default function Automations() {
  const { user } = useAuth();
  const [items, setItems] = useState<Automation[] | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = () => {
    setLoadError('');
    api.automations.list().then(setItems).catch(() => setLoadError('The server did not answer. Check the connection and try again.'));
  };
  useEffect(() => { if (user?.role === 'admin') load(); }, [user?.role]);

  const summary = useMemo(() => {
    const rows = items || [];
    return {
      active: rows.filter(item => item.enabled).length,
      runs: rows.reduce((total, item) => total + item.runCount, 0),
    };
  }, [items]);

  async function toggle(automation: Automation) {
    setBusyId(automation.id);
    setItems(current => current?.map(item => item.id === automation.id
      ? { ...item, enabled: !item.enabled }
      : item) || current);
    try {
      const updated = await api.automations.toggle(automation.id);
      setItems(current => current?.map(item => item.id === updated.id ? updated : item) || current);
      toast(updated.enabled ? 'System task enabled' : 'System task paused', 'success', updated.name);
    } catch {
      setItems(current => current?.map(item => item.id === automation.id ? automation : item) || current);
      toast('Could not update system task', 'error', 'Nothing was changed. Please try again.');
    } finally {
      setBusyId(null);
    }
  }

  if (user?.role !== 'admin') {
    return (
      <EmptyState
        icon={<Icon.Shield size={30} />}
        title="Administrator access required"
        subtitle="Only administrators can change what the server does in the background."
      />
    );
  }
  if (!items && loadError) return (
    <EmptyState icon={<Icon.Warning size={30} />} title="Could not load the system tasks" subtitle={loadError}
      action={<button className="btn-secondary" onClick={load}><Icon.Refresh size={15} /> Try again</button>} />
  );
  if (!items) return <PageLoader />;

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="System tasks"
        subtitle="What the server does by itself in the background."
        icon={<NavIcon.Bolt size={26} />}
      />

      <div className="glass rounded-2xl px-5 py-4 mb-6 flex flex-wrap items-center gap-5">
        <div className="flex items-start gap-3 max-w-2xl">
          <div className="w-10 h-10 rounded-xl grid place-items-center bg-brand-500/15 text-brand-400 shrink-0">
            <Icon.Info size={19} />
          </div>
          <div>
            <p className="text-sm font-medium text-white">Switch a task off to pause it.</p>
            <p className="text-xs text-slate-400 mt-1 leading-relaxed">
              A paused task does not start again until you switch it back on. Work that is already running is finished first.
            </p>
          </div>
        </div>
        <div className="flex gap-6 ml-auto">
          <div><p className="text-2xl font-bold text-white">{summary.active}/{items.length}</p><p className="text-xs muted">tasks on</p></div>
          <div><p className="text-2xl font-bold text-white">{summary.runs.toLocaleString(currentLocale())}</p><p className="text-xs muted">times done</p></div>
        </div>
      </div>

      {items.length === 0 ? (
        <EmptyState
          icon={<Icon.Bolt size={30} />}
          title="No system tasks found"
          subtitle="The server has no background tasks in its list. Restart Aerie to restore them."
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {items.map(item => (
            <TaskCard
              key={item.id}
              automation={item}
              busy={busyId === item.id}
              onToggle={() => toggle(item)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
