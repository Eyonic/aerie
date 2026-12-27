// Phone-side plumbing carried over from v1: the app's sync strip (token mode)
// and the "connected phones" list (session mode).
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../../lib/icons';
import { Spinner } from '../../components/ui';
import { cx } from '../../lib/utils';
import { bridgeStatus, nativeBridge, stepsApi, type BridgeStatus, type DeviceToken, type StepSource } from '../../lib/steps-api';
import { syncedAgo } from '../../lib/steprace';

const SYNC_OVERDUE_MS = 24 * 3600_000;

/** True when a member has to do something before steps arrive; a missed sync alone repairs itself. */
export function stepsNeedAttention(status: BridgeStatus | null, now = Date.now()): boolean {
  if (!status) return false;
  if (status.permission !== 'granted') return true;
  if (status.lastSyncAt && !status.sources.length && !status.stepsSource && /^1\.[2-9]/.test(status.appVersion)) return true;
  return !!status.lastError && !status.syncing && now - (status.lastSyncAt || 0) > SYNC_OVERDUE_MS;
}

/** The phone's step sync. On Home (`quiet`) it only shows when something is really wrong. */
export function NativeStrip({ onSynced, quiet }: { onSynced: () => void; quiet?: boolean }) {
  const bridge = nativeBridge();
  const [status, setStatus] = useState<BridgeStatus | null>(() => bridgeStatus());
  const wasSyncing = useRef(false);
  useEffect(() => {
    const tick = () => {
      const next = bridgeStatus();
      if (wasSyncing.current && next && !next.syncing) onSynced();
      wasSyncing.current = !!next?.syncing;
      setStatus(next);
    };
    const timer = window.setInterval(tick, 2000);
    return () => window.clearInterval(timer);
  }, [onSynced]);
  if (!bridge || (quiet && !stepsNeedAttention(status))) return null;
  const permission = status?.permission || 'granted';
  return (
    <>
    <StepSources status={status} />
    <div className="card p-3 mb-4 flex items-center gap-x-3 gap-y-2 flex-wrap text-sm" aria-live="polite">
      <span className={cx('w-2 h-2 rounded-full shrink-0', status?.lastError || permission !== 'granted' ? 'bg-accent-amber' : 'bg-accent-green')} />
      <span className="text-slate-300 min-w-[11rem] flex-1">
        {permission === 'unavailable' ? 'Health Connect isn’t available on this phone'
          : permission === 'denied' ? 'StepRace can’t read your steps yet'
            : status?.syncing ? 'Syncing your steps…'
              : `This phone ${syncedAgo(status?.lastSyncAt ?? null)}`}
        {status?.lastError && permission === 'granted' && !status.syncing && <span className="block text-xs text-accent-amber truncate">{status.lastError}</span>}
      </span>
      {permission === 'denied' && <button type="button" className="btn-primary !py-1.5 !px-3 text-sm" onClick={() => bridge.requestPermission?.()}>Allow step access</button>}
      {permission === 'granted' && <button type="button" className="btn-secondary !py-1.5 !px-3 text-sm" disabled={status?.syncing}
        onClick={() => { bridge.syncNow?.(); wasSyncing.current = true; setStatus(current => (current ? { ...current, syncing: true } : current)); }}>
        {status?.syncing ? <Spinner size={14} /> : <Icon.Refresh size={14} />} Sync now</button>}
      <button type="button" className="btn-ghost !py-1.5 !px-3 text-sm" onClick={() => bridge.openHealthConnect?.()}>Open Health Connect</button>
    </div>
    </>
  );
}

/**
 * Which apps write steps into Health Connect on this phone. Only the biggest
 * one is counted (never the sum), so a watch and a phone can't double up — and
 * an empty list is the answer to "why are my steps zero?".
 */
function StepSources({ status }: { status: BridgeStatus | null }) {
  const [open, setOpen] = useState(false);
  const bridge = nativeBridge();
  if (!status || status.permission !== 'granted') return null;
  const sources = status.sources;
  const counted = sources.find(item => item.package === status.stepsSource) || null;
  const silent = sources.length > 0 && sources.every(item => item.todaySteps <= 0);
  // Older app builds don't report sources at all; say nothing rather than guess.
  if (!sources.length && !status.stepsSource) {
    if (!/^1\.[2-9]/.test(status.appVersion)) return null;
    return (
      <div className="card p-3 mb-4 text-sm border border-accent-amber/30">
        <p className="font-semibold text-accent-amber">No app is sending steps to this phone</p>
        <p className="muted mt-1">Health Connect has no step data here, so StepRace has nothing to count. Open your watch app — Samsung Health, Nothing X or CMF Watch — go to its Health Connect settings and turn <b>Steps</b> on.</p>
        <button type="button" className="btn-secondary !py-1.5 !px-3 text-sm mt-2" onClick={() => bridge?.openHealthConnect?.()}>Open Health Connect</button>
      </div>
    );
  }
  if (!sources.length) return null;
  return (
    <div className="card p-3 mb-4 text-sm">
      <button type="button" className="w-full flex items-center gap-2 text-left" onClick={() => setOpen(value => !value)} aria-expanded={open}>
        <Icon.Steps size={16} className="text-brand-400 shrink-0" />
        <span className="flex-1 min-w-0 truncate">
          {silent ? <span className="text-accent-amber">Step apps found, but none counted steps today</span>
            : <>Counting <b>{counted?.label || 'the highest source'}</b>{sources.length > 1 ? ` of ${sources.length} step apps` : ''}</>}
        </span>
        <Icon.ChevronRight size={16} className={cx('shrink-0 transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <>
          <ul className="mt-2 grid gap-1">
            {[...sources].sort((a, b) => b.todaySteps - a.todaySteps).map((item: StepSource) => (
              <li key={item.package} className={cx('flex items-center gap-2 justify-between rounded-lg px-2 py-1.5',
                item.package === status.stepsSource ? 'bg-ink-700 text-white' : 'text-slate-400')}>
                <span className="truncate">{item.label}</span>
                <span className="tabular-nums shrink-0">{item.todaySteps.toLocaleString('en-US')}{item.package === status.stepsSource && <span className="text-brand-400 ml-1">• counted</span>}</span>
              </li>
            ))}
          </ul>
          <p className="muted text-xs mt-2">Only the highest source counts, so a phone and a watch measuring the same walk never add up.</p>
          {silent && <button type="button" className="btn-secondary !py-1.5 !px-3 text-sm mt-2" onClick={() => bridge?.openHealthConnect?.()}>Open Health Connect</button>}
        </>
      )}
    </div>
  );
}

export function ConnectedPhones() {
  const [tokens, setTokens] = useState<DeviceToken[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [failed, setFailed] = useState<'load' | 'remove' | null>(null);
  const load = useCallback(() => { stepsApi.deviceTokens().then(list => { setTokens(list); setFailed(current => (current === 'load' ? null : current)); }).catch(() => setFailed('load')); }, []);
  useEffect(load, [load]);
  const revoke = async (id: string) => {
    setBusy(id); setFailed(null);
    try { await stepsApi.revokeDeviceToken(id); } catch { setFailed('remove'); }
    setBusy(null); setConfirming(null); load();
  };
  return (
    <div className="grid gap-4 md:grid-cols-2 mt-6">
      <section className="card p-4 flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-ink-700 grid place-items-center text-brand-500 shrink-0"><Icon.Phone size={20} /></div>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-white">Install the StepRace app on your phone to add your steps</h3>
          <p className="text-xs text-slate-400 mt-1">It reads your watch’s daily steps from Health Connect and uploads them here. Android 14+.</p>
          <Link to="/get-apps" className="btn-secondary !py-1.5 !px-3 text-sm mt-3 inline-flex"><Icon.Download size={14} /> Get the app</Link>
        </div>
      </section>
      <section className="card p-4">
        <h3 className="text-sm font-semibold text-white">Connected phones</h3>
        {failed === 'remove' && <p className="text-xs text-accent-amber mt-1" role="alert">That phone wasn’t disconnected. Try again.</p>}
        {tokens === null && failed ? <p className="text-xs text-slate-400 mt-1" role="alert">Couldn’t load your phones. <button type="button" className="px-1 py-2 font-semibold text-brand-300 underline" onClick={() => { setFailed(null); load(); }}>Try again</button></p>
          : tokens === null ? <div className="py-3"><Spinner size={16} /></div>
          : tokens.length === 0 ? <p className="text-xs text-slate-500 mt-1">No phone is uploading steps for your account yet.</p>
            : <ul className="mt-2 divide-y divide-white/[0.06]">
              {tokens.map(token => (
                <li key={token.id} className="py-2 flex items-center gap-3">
                  <Icon.Phone size={16} className="text-slate-500 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-slate-200 truncate">{token.deviceName}</div>
                    <div className="text-[11px] text-slate-500">{token.lastUsedAt ? `Last used ${syncedAgo(token.lastUsedAt).replace(/^synced /, '')}` : 'Never used'}</div>
                  </div>
                  {confirming === token.id
                    ? <button type="button" className="btn-danger !py-1 !px-2.5 text-xs" disabled={busy === token.id} onClick={() => revoke(token.id)}>{busy === token.id ? 'Removing…' : 'Disconnect?'}</button>
                    : <button type="button" className="icon-btn" aria-label={`Disconnect ${token.deviceName}`} onClick={() => setConfirming(token.id)}><Icon.Trash size={16} /></button>}
                </li>
              ))}
            </ul>}
      </section>
    </div>
  );
}
