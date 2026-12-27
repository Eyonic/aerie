import React, { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import QRCode from 'qrcode';
import { api, setToken } from '../lib/api';
import { hasNativeDeviceIdentity, nativeIdentity, pairCurrentNativeDevice, type NativeIdentity } from '../lib/native-device';
import { activityLabel } from '../lib/activity-label';
import { toast, useAuth } from '../lib/store';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { Badge, ConfirmModal, Modal, PageHeader, PageLoader } from '../components/ui';

import { currentLocale } from '../lib/i18n';
function CapabilityCard({ enabled, to, icon, title, description }: {
  enabled: boolean;
  to: string;
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  if (enabled) return (
    <Link to={to} className="card card-hover p-4">
      {icon}<p className="font-semibold text-white mt-3">{title}</p><p className="text-xs muted mt-1">{description}</p>
    </Link>
  );
  return (
    <div className="card p-4 opacity-60" aria-disabled="true">
      {icon}<div className="flex items-center gap-2 mt-3"><p className="font-semibold text-slate-300">{title}</p><Badge color="slate">Not enabled</Badge></div>
      <p className="text-xs muted mt-1">Ask an administrator to enable this feature for your account.</p>
    </div>
  );
}

export default function DeviceHub() {
  const { user } = useAuth();
  const filesEnabled = user?.features?.files !== false;
  const syncEnabled = user?.features?.sync !== false;
  const [loading, setLoading] = useState(true);
  const [online, setOnline] = useState<{ currentDeviceId: string; devices: any[] }>({ currentDeviceId: '', devices: [] });
  const [trusted, setTrusted] = useState<any[]>([]);
  const [identity, setIdentity] = useState<NativeIdentity | null>(null);
  const [drive, setDrive] = useState<{ items: any[]; mountUrl: string; username: string } | null>(null);
  const [pairing, setPairing] = useState<any>(null);
  const [pairQr, setPairQr] = useState('');
  const [pairOpen, setPairOpen] = useState(false);
  const [newCredential, setNewCredential] = useState<any>(null);
  const [drivePasswordCopied, setDrivePasswordCopied] = useState(false);
  const [loadFailed, setLoadFailed] = useState({ online: false, trusted: false });
  const [revoking, setRevoking] = useState<{ title: string; message: string; run: () => Promise<unknown> } | null>(null);
  const [busy, setBusy] = useState('');
  const acknowledgedCredentialId = useRef<string | null>(null);

  const load = async () => {
    const [fabric, trust, credentials, native] = await Promise.all([
      api.deviceFabric.devices().catch(() => null),
      api.deviceTrust.list().catch(() => null),
      filesEnabled ? api.drive.credentials().catch(() => null) : Promise.resolve(null),
      nativeIdentity().catch(() => null),
    ]);
    // A failed refresh keeps the last known lists instead of showing them as empty.
    if (fabric) setOnline(fabric);
    if (trust) setTrusted(trust);
    if (credentials) setDrive(credentials);
    setLoadFailed({ online: !fabric, trusted: !trust });
    setIdentity(native); setLoading(false);
  };
  useEffect(() => { load(); const timer = setInterval(load, 30_000); return () => clearInterval(timer); }, [filesEnabled]);

  useEffect(() => {
    const id = String(newCredential?.id || '');
    if (!id) return;
    let pageHiding = false;
    const revokeOnPageHide = () => {
      if (acknowledgedCredentialId.current === id) return;
      pageHiding = true;
      api.drive.revokeCredentialOnUnload(id);
    };
    const clearAfterHistoryRestore = (event: PageTransitionEvent) => {
      if (!event.persisted || !pageHiding) return;
      setNewCredential(current => String(current?.id || '') === id ? null : current);
      toast('Unsaved app password revoked', 'warning', 'Create a new app password when you are ready to save it.');
    };
    window.addEventListener('pagehide', revokeOnPageHide);
    window.addEventListener('pageshow', clearAfterHistoryRestore);
    return () => {
      window.removeEventListener('pagehide', revokeOnPageHide);
      window.removeEventListener('pageshow', clearAfterHistoryRestore);
      if (!pageHiding && acknowledgedCredentialId.current !== id) {
        void api.drive.revokeCredential(id).catch(() => undefined);
      }
    };
  }, [newCredential?.id]);

  useEffect(() => {
    if (!pairing?.qrPayload) { setPairQr(''); return; }
    QRCode.toDataURL(pairing.qrPayload, { width: 220, margin: 1, errorCorrectionLevel: 'M' }).then(setPairQr).catch(() => {});
    const timer = setInterval(async () => {
      try {
        const status = await api.deviceTrust.pairing(pairing.id);
        setPairing((old: any) => ({ ...old, ...status }));
        if (status.status === 'expired' || status.status === 'cancelled') clearInterval(timer);
        if (status.status === 'completed') { clearInterval(timer); toast('Device paired', 'success'); load(); }
      } catch { /* expires visibly */ }
    }, 2000);
    return () => clearInterval(timer);
  }, [pairing?.id]);

  const trustThisDevice = async () => {
    if (!identity) return;
    setBusy('self-pair');
    try {
      const created = await api.deviceTrust.createPairing({
        name: identity.name || (identity.type === 'android' ? 'Aerie Android' : 'Aerie Desktop'),
        type: identity.type || 'native',
        capabilities: (identity.capabilities || ['sync', 'handoff', 'secure-storage'])
          .filter(capability => syncEnabled || capability !== 'sync'),
      });
      const session = await pairCurrentNativeDevice(created.code, identity.name);
      setToken(session.token);
      toast('This device is now trusted', 'success');
      await load();
    } catch (error: any) { toast('Pairing failed', 'error', error?.message); }
    finally { setBusy(''); }
  };

  const pairAnother = async () => {
    setBusy('pair');
    try {
      const created = await api.deviceTrust.createPairing({
        name: 'New Aerie device', type: 'native', capabilities: syncEnabled ? ['sync', 'handoff', 'secure-storage'] : ['handoff', 'secure-storage'],
      });
      setPairing(created); setPairOpen(true);
    } catch (error: any) { toast('Could not start pairing', 'error', error?.message); }
    finally { setBusy(''); }
  };

  const createDrivePassword = async () => {
    if (!filesEnabled) return;
    setBusy('drive');
    try {
      const result = await api.drive.createCredential(`Aerie Drive ${new Date().toLocaleDateString(currentLocale())}`);
      acknowledgedCredentialId.current = null;
      setDrivePasswordCopied(false);
      setNewCredential(result);
      await load();
    } catch (error: any) { toast('Could not create Drive password', 'error', error?.message); }
    finally { setBusy(''); }
  };

  const closePairing = () => {
    const open = pairing;
    setPairOpen(false);
    setPairing(null);
    if (open?.id && open?.status !== 'completed') api.deviceTrust.cancelPairing(open.id).catch(() => {});
  };

  const revoke = async (run: () => Promise<unknown>) => {
    try { await run(); toast('Access removed', 'success'); }
    catch { toast('Could not remove access', 'error', 'Check your connection and try again.'); }
    await load();
  };

  const copy = (value: string, label = 'Copied') => navigator.clipboard.writeText(value)
    .then(() => { toast(label, 'success'); return true; })
    .catch(() => { toast('Copy failed', 'error'); return false; });

  const acknowledgeDrivePassword = () => {
    const id = String(newCredential?.id || '');
    if (!id) return;
    acknowledgedCredentialId.current = id;
    setNewCredential(null);
    setDrivePasswordCopied(false);
  };

  if (loading) return <PageLoader />;
  const currentTrusted = !!identity?.deviceId && trusted.some(device => device.id === identity.deviceId && !device.revokedAt);
  const pairOver = pairing?.status === 'expired' || pairing?.status === 'cancelled';
  const driveMountUrl = drive?.mountUrl ? new URL(drive.mountUrl, location.origin).toString().replace(/\/$/, '') : '';

  return (
    <div className="animate-fade-in">
      <PageHeader title="Devices & Continuity" subtitle="See which of your devices are online, and pair your phone or computer"
        icon={<NavIcon.Device size={26} />} actions={<button className="btn-primary" onClick={pairAnother} disabled={!!busy}><Icon.Plus size={16} /> Pair a device</button>} />

      <div className="grid sm:grid-cols-3 gap-3 mb-6">
        <CapabilityCard enabled={syncEnabled} to="/sync" icon={<Icon.Refresh className="text-brand-500" />}
          title="Folder Sync" description="Keep folders the same on your computer and in Aerie" />
        <CapabilityCard enabled={filesEnabled} to="/time-machine" icon={<Icon.Clock className="text-brand-500" />}
          title="Time Machine" description="Look back in time and restore older files" />
        <div className="card p-4"><Icon.Wifi className="text-accent-green" /><p className="font-semibold text-white mt-3">Aerie Mesh</p><p className="text-xs muted mt-1">{online.devices.some(d => d.meshEndpoints?.length) ? 'A paired device at home is ready for direct transfer' : 'Direct transfer starts when a paired device is on your home network'}</p></div>
      </div>

      {hasNativeDeviceIdentity() && !currentTrusted && (
        <div className="card p-4 mb-6 flex items-center gap-4 !border-brand-500/50">
          <div className="w-11 h-11 rounded-xl bg-brand-500/15 text-brand-300 grid place-items-center"><Icon.Shield size={22} /></div>
          <div className="min-w-0 flex-1"><p className="font-semibold text-white">Trust this app</p><p className="text-sm muted">This device stays signed in safely and can sync in the background.</p></div>
          <button className="btn-primary" onClick={trustThisDevice} disabled={busy === 'self-pair'}>{busy === 'self-pair' ? 'Pairing…' : 'Trust this device'}</button>
        </div>
      )}

      <section className="card p-5 mb-6">
        <div className="flex items-center justify-between gap-3 mb-4"><div><h2 className="font-semibold text-white">Online now</h2><p className="text-xs muted">Use the send button at the top to continue on one of these devices.</p></div><span className="shrink-0 whitespace-nowrap"><Badge color="green">{online.devices.length} online</Badge></span></div>
        <div className="divide-y divide-white/[0.06]">
          {online.devices.map(device => (
            <div key={device.id} className="py-3 flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-white/[0.05] grid place-items-center text-slate-300">{device.type === 'android' ? <Icon.Phone size={18} /> : <Icon.Desktop size={18} />}</div>
              <div className="min-w-0 flex-1"><p className="text-sm font-medium text-white">{device.name} {device.id === online.currentDeviceId && <span className="text-xs text-brand-300">(this device)</span>}</p><p className="text-xs muted truncate">{activityLabel(device.activity)}</p></div>
              {device.trusted && <Badge color="green">Trusted</Badge>}{device.meshEndpoints?.length > 0 && <Badge color="cyan">Mesh</Badge>}
            </div>
          ))}
          {!online.devices.length && <p className="text-sm muted py-6 text-center">{loadFailed.online ? 'Could not load your devices. Aerie tries again by itself.' : 'No devices online yet.'}</p>}
        </div>
      </section>

      <section className="card p-5 mb-6">
        <div className="flex items-center justify-between mb-4"><div><h2 className="font-semibold text-white">Trusted devices</h2><p className="text-xs muted">Lost a device? Remove its access here; your password stays the same.</p></div></div>
        <div className="divide-y divide-white/[0.06]">
          {trusted.map(device => <div key={device.id} className="py-3 flex items-center gap-3"><Icon.Shield size={18} className="text-accent-green" /><div className="flex-1 min-w-0"><p className="text-sm text-white">{device.name}</p><p className="text-[11px] font-mono muted truncate">{device.fingerprint}</p></div><button className="btn-secondary !py-1.5" aria-label={`Remove ${device.name}`} onClick={() => setRevoking({ title: `Remove ${device.name}?`, message: 'It is signed out of Aerie and has to be paired again.', run: () => api.deviceTrust.revoke(device.id) })}>Remove</button></div>)}
          {!trusted.length && <p className="text-sm muted py-6 text-center">{loadFailed.trusted ? 'Could not load your paired devices. Aerie tries again by itself.' : 'No paired devices yet.'}</p>}
        </div>
      </section>

      {filesEnabled ? <section className="card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-4"><div><h2 className="font-semibold text-white">Aerie Drive</h2><p className="text-xs muted">See your Aerie files as a drive on your computer (WebDAV).</p></div><button className="btn-primary" onClick={createDrivePassword} disabled={busy === 'drive'}>Create app password</button></div>
        {drive && <div className="grid sm:grid-cols-2 gap-3 bg-ink-900 rounded-xl p-4 mb-4"><div><p className="text-xs muted">Server</p><button className="text-sm text-brand-300 break-all text-left" onClick={() => copy(driveMountUrl)}>{driveMountUrl}</button></div><div><p className="text-xs muted">Username</p><button className="text-sm text-white" onClick={() => copy(drive.username)}>{drive.username}</button></div></div>}
        <div className="divide-y divide-white/[0.06]">{drive?.items.map(item => <div key={item.id} className="py-3 flex items-center gap-3"><Icon.Cloud size={17} /><div className="flex-1"><p className="text-sm text-white">{item.name}</p><p className="text-xs muted">Last used {item.lastUsedAt ? new Date(item.lastUsedAt).toLocaleString(currentLocale()) : 'never'}</p></div><button className="btn-secondary !py-1.5" aria-label={`Remove ${item.name}`} onClick={() => setRevoking({ title: `Remove ${item.name}?`, message: 'The computer that uses this app password can no longer open your files.', run: () => api.drive.revokeCredential(item.id) })}>Remove</button></div>)}</div>
      </section> : <section className="card p-5 opacity-60" aria-disabled="true">
        <div className="flex items-center gap-2"><h2 className="font-semibold text-slate-300">Aerie Drive</h2><Badge color="slate">Not enabled</Badge></div>
        <p className="text-xs muted mt-1">Aerie Drive requires Files access. Ask an administrator to enable it for your account.</p>
      </section>}

      <Modal open={pairOpen} onClose={closePairing} title="Pair another device" size="sm">
        <div className="text-center">{pairOver ? <p className="text-sm text-white py-4">This code no longer works.</p> : <>{pairQr && <img src={pairQr} alt="Aerie device pairing QR code" className="w-52 h-52 bg-paper p-2 rounded-xl mx-auto" />}<p className="text-2xl font-mono tracking-widest text-white mt-4">{pairing?.code}</p><p className="text-sm muted mt-2">Scan with Aerie or enter this code on the other device. It expires in five minutes.</p></>}
          {pairOver ? <button className="btn-primary" onClick={pairAnother} disabled={busy === 'pair'}>Make a new code</button>
            : <Badge color={pairing?.status === 'completed' ? 'green' : 'amber'}>{pairing?.status === 'completed' ? 'Paired' : pairing?.status === 'claimed' ? 'Connecting…' : 'Waiting for the other device'}</Badge>}</div>
      </Modal>

      <ConfirmModal open={!!revoking} onClose={() => setRevoking(null)} onConfirm={() => { if (revoking) void revoke(revoking.run); }}
        title={revoking?.title || ''} message={revoking?.message} confirmLabel="Remove" danger />

      <Modal open={!!newCredential} onClose={() => {}} dismissible={false} title="Aerie Drive app password" size="sm"
        footer={<button className="btn-primary" onClick={acknowledgeDrivePassword}>I saved this password</button>}>
        <p className="text-sm text-accent-amber mb-3">This password is shown once. Save it now, for example in your password manager. If you leave this page first, Aerie removes it again.</p>
        <button className="w-full text-left bg-ink-950 rounded-xl p-3 font-mono text-sm text-white break-all" onClick={() => copy(newCredential?.password || '', 'Password copied')}>{newCredential?.password}</button>
        <button className="btn-secondary w-full mt-3" onClick={() => copy(newCredential?.password || '', 'Password copied').then(setDrivePasswordCopied)}>
          {drivePasswordCopied ? <><Icon.Check size={15} /> Copied</> : <><Icon.Copy size={15} /> Copy password</>}
        </button>
      </Modal>
    </div>
  );
}
