import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { pwa } from '../lib/pwa';
import { formatBytes, formatDate, cx } from '../lib/utils';
import { PageHeader, Badge, Spinner } from '../components/ui';
import { toast } from '../lib/store';

type Plat = {
  key: string; label: string; kind: string; available: boolean; url: string | null;
  filename: string | null; sizeBytes: number; sha256: string | null; version: string | null;
  build: number | null; certificateSha256: string | null; minServerVersion: string | null;
  publishedAt: string | null; notes: string | null; signatureAlgorithm: string | null;
  signatureKeyId: string | null; signature: string | null; verified: boolean; signatureVerified: boolean;
};

type DesktopUpdateState = {
  platform: string;
  currentVersion: string;
  currentBuild: number;
  checking: boolean;
  canRollback: boolean;
  lastCheckAt: number | null;
};

// Absolute, TOKENLESS download URL. The /downloads/* installers are served as public
// static files (a browser download can't send auth headers), so the QR must point at the
// plain path — embedding the logged-in user's ?token=… would leak their credentials to
// anyone who scans the code.
function absUrl(path: string): string {
  try { return new URL(path, window.location.origin).href; } catch { return path; }
}

// Scannable QR code for a download link.
function QrCode({ url, onPhone }: { url: string; onPhone: boolean }) {
  const [data, setData] = useState('');
  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: 'M' })
      .then(d => { if (alive) setData(d); })
      .catch(() => { if (alive) setData(''); });
    return () => { alive = false; };
  }, [url]);
  return (
    <div className="mt-3 flex items-center gap-3">
      <div className="w-[76px] h-[76px] rounded-lg bg-paper p-1 grid place-items-center shrink-0">
        {data ? <img src={data} alt="Scan to download" className="w-full h-full" /> : <Spinner size={16} />}
      </div>
      <p className="text-[11px] text-slate-500 leading-snug">{onPhone ? 'Scan this with another phone to install it there too.' : 'Scan this with your phone to download it there.'}</p>
    </div>
  );
}

function detectOS(): string {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return 'android';
  // An iPad calls itself a Mac; only the touch screen tells them apart.
  if (/iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/win/i.test(ua)) return 'windows';
  // Browsers on large Android tablets ask for the desktop site and then call themselves Linux.
  if (/linux/i.test(ua) && navigator.maxTouchPoints > 1 && window.matchMedia?.('(pointer: coarse)').matches) return 'android';
  if (/linux/i.test(ua)) return 'linux';
  if (/mac/i.test(ua)) return 'mac';
  return 'other';
}

const ICON: Record<string, React.ReactNode> = {
  windows: <Icon.Desktop size={26} />, linux: <Icon.Desktop size={26} />, 'linux-deb': <Icon.Desktop size={26} />,
  android: <Icon.Phone size={26} />, pwa: <Icon.Cloud size={26} />, steprace: <Icon.Steps size={26} />, frost: <Icon.Phone size={26} />,
};
// Separate family apps next to Aerie itself.
const COMPANIONS = new Set(['steprace', 'frost']);
const DESCRIPTION: Record<string, string> = {
  android: 'Aerie for your phone or tablet, with camera backup, music in the background and notifications.',
  steprace: 'The family step race. Sends the steps from your watch or phone to Aerie. Needs Android 14 or newer.',
  frost: 'Recipes in Dutch for the GreenPan Frost ice cream machine: soft serve, sorbet, milkshakes and slush. Needs Android 8 or newer.',
};
const KIND: Record<string, string> = { android: 'Android app', steprace: 'Android app', frost: 'Android app' };

const APP_STEPS: Record<string, string[]> = {
  android: [
    'Open the downloaded file. You find it in your notifications or in the Downloads folder.',
    'If Android asks, allow your browser to install apps, then go back.',
    'Tap Install, open Aerie and sign in with your own name.',
  ],
  windows: [
    'Open the downloaded file from your Downloads folder.',
    'If Windows shows a warning, choose “More info”, then “Run anyway”.',
    'Aerie starts by itself. Sign in with your own name.',
  ],
  linux: [
    'Allow the downloaded .AppImage to run: right-click it, then Properties, then Permissions.',
    'Open it and sign in with your own name.',
  ],
};
const BROWSER_STEPS: Record<string, string[]> = {
  ios: ['Open Aerie in Safari.', 'Tap the Share button (a square with an arrow up).', 'Choose “Add to Home Screen”, then “Add”.'],
  android: ['Open the menu of your browser (the three dots).', 'Choose “Add to Home screen” or “Install app”.', 'Aerie is now between your other apps.'],
  other: ['Open the menu of your browser.', 'Choose “Install Aerie” or “Install app”. In Safari on a Mac: File, then “Add to Dock”.', 'No such choice? Then use the download for your computer below, or keep using Aerie in the browser.'],
};

type NativeApp = { version: string | null; build: number | null };
function readNativeApp(): NativeApp | null {
  if (!window.CloudBoxNative) return null;
  try {
    const value = JSON.parse(window.CloudBoxNative.appVersion?.() || '{}');
    return {
      version: typeof value?.version === 'string' ? value.version : null,
      build: Number.isSafeInteger(value?.build) ? Number(value.build) : null,
    };
  } catch { return { version: null, build: null }; }
}

const isSignedDesktop = (p: Plat) => p.verified && p.signatureVerified
  && (p.key === 'windows' || p.key === 'linux' || p.key === 'linux-deb')
  && p.signatureAlgorithm === 'Ed25519' && !!p.signatureKeyId && !!p.signature;
const isSignedAndroid = (p: Plat) => p.verified && p.key === 'android' && !!p.certificateSha256;

export default function GetApps() {
  const [plats, setPlats] = useState<Plat[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [canInstall, setCanInstall] = useState(pwa.canInstall());
  const [standalone] = useState(pwa.isStandalone());
  const [desktopUpdate, setDesktopUpdate] = useState<DesktopUpdateState | null>(null);
  const [desktopUpdateBusy, setDesktopUpdateBusy] = useState(false);
  const [desktopUpdateProgress, setDesktopUpdateProgress] = useState<{ receivedBytes: number; totalBytes: number } | null>(null);
  const [nativeApp] = useState(readNativeApp);
  const [steps, setSteps] = useState<string[] | null>(null);
  const os = detectOS();

  const loadApps = async () => {
    setLoading(true);
    setLoadError(false);
    try { setPlats((await api.apps()).platforms); }
    catch { setLoadError(true); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    void loadApps();
    void window.aerieDesktopUpdater?.status().then(status => setDesktopUpdate(status)).catch(() => {});
    const stopPwa = pwa.onChange(() => setCanInstall(pwa.canInstall()));
    const stopProgress = window.aerieDesktopUpdater?.onProgress(progress => {
      setDesktopUpdateProgress(progress.totalBytes > 0 && !progress.complete
        ? { receivedBytes: progress.receivedBytes, totalBytes: progress.totalBytes }
        : null);
    });
    return () => { stopPwa(); stopProgress?.(); };
  }, []);

  const checkDesktopUpdate = async () => {
    const updater = window.aerieDesktopUpdater;
    if (!updater || desktopUpdateBusy) return;
    setDesktopUpdateBusy(true);
    try {
      await updater.check();
      setDesktopUpdate(await updater.status());
      await loadApps();
    } catch {
      toast('Update check unavailable', 'error', 'The desktop app could not start its secure update check.');
    } finally {
      setDesktopUpdateBusy(false);
      setDesktopUpdateProgress(null);
    }
  };

  const doInstall = async () => {
    const ok = await pwa.install();
    if (ok) toast('Aerie installed', 'success', 'Find it on your home screen or app launcher.');
    else if (!pwa.canInstall()) setSteps(BROWSER_STEPS[os] || BROWSER_STEPS.other);
  };

  const primary = plats.find(p => p.key === os && p.available);
  const inDesktopApp = Boolean(window.aerieDesktopUpdater);
  const inApp = Boolean(nativeApp) || inDesktopApp;
  const installed = nativeApp
    ? nativeApp
    : desktopUpdate ? { version: desktopUpdate.currentVersion, build: desktopUpdate.currentBuild } : null;
  const isOwnApp = (p: Plat) => nativeApp ? p.key === 'android' : inDesktopApp && p.key === os;
  const hasUpdate = (p: Plat) => isOwnApp(p) && installed?.build != null && p.build != null
    && p.build > installed.build && (nativeApp ? isSignedAndroid(p) : isSignedDesktop(p));
  const isCurrent = (p: Plat) => isOwnApp(p) && installed?.build != null && p.build != null && p.build <= installed.build;
  const update = plats.find(hasUpdate);
  const upToDate = plats.some(isCurrent);
  const firstLoad = loading && !plats.length;
  const heroTitle = update ? 'An update is ready' : inApp ? 'You are using the Aerie app'
    : standalone ? 'Aerie is on this device' : 'Install Aerie as an app';
  const heroText = update
    ? `Version ${update.version || update.build} is ready${installed?.version ? `, you have ${installed.version}` : ''}. ${nativeApp
      ? 'Aerie gets updates by itself and asks you before it installs them. If you don’t want to wait, download it here.'
      : 'Choose “Update” on the card marked “Your device” below.'}`
    : inApp
      ? firstLoad ? 'Looking for updates…' : loadError ? 'Aerie looks for updates by itself and asks you before it installs them.' : 'You have nothing to install. Aerie looks for updates by itself and asks you before it installs them.'
      : standalone
        ? `You added it from your browser, so you can keep using it like this.${primary ? ` The app for ${primary.label} is also in the list below.` : ''}`
      : os === 'ios'
        ? 'On an iPhone or iPad you add Aerie from Safari. It then opens from your home screen like any other app, and there is nothing to download.'
        : firstLoad ? 'Looking for the best choice for this device…'
        : primary
          ? `The Aerie app for ${primary.label} is the best choice for this device. Rather not download anything? You can also add Aerie from your browser.`
          : 'Add Aerie from your browser. It then opens in its own window like any other app, and there is nothing to download.';

  return (
    <div className="animate-fade-in max-w-5xl">
      <PageHeader title="Get the Apps" subtitle="Aerie on your phone, tablet and computer." icon={<NavIcon.GetApps size={26} />} />

      {/* Hero install card */}
      <div className="card p-6 md:p-8 mb-6 relative overflow-hidden">
        <div className="relative flex flex-col md:flex-row md:items-center gap-6">
          <div className="w-20 h-20 rounded-3xl bg-brand-500 grid place-items-center shrink-0">
            <Icon.Cloud size={40} className="text-ink-950" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-xl font-bold text-white">{heroTitle}</h2>
            <p className="muted text-sm mt-1 max-w-xl">{heroText}</p>
            <div className="flex flex-wrap items-center gap-3 mt-4">
              {update ? (
                nativeApp && <a href={update.url!} download className="btn-primary" onClick={() => setSteps([...APP_STEPS.android.slice(0, 2), 'Tap Update. You stay signed in.'])}><Icon.Download size={18} /> Download update</a>
              ) : inApp && firstLoad ? (
                <Spinner size={22} />
              ) : inApp || standalone ? (
                <Badge color="green"><Icon.Check size={13} /> {upToDate ? `Up to date${installed?.version ? ` · version ${installed.version}` : ''}` : 'Already installed'}</Badge>
              ) : loading ? (
                <Spinner size={22} />
              ) : (
                <>
                  {primary && (
                    <a href={primary.url!} download className="btn-primary" onClick={() => setSteps(APP_STEPS[os] || null)}>
                      <Icon.Download size={18} /> Download for {primary.label}
                    </a>
                  )}
                  <button className={primary || !canInstall ? 'btn-secondary' : 'btn-primary'} onClick={() => void doInstall()}>
                    {!primary && <Icon.Download size={18} />} {canInstall ? 'Install from the browser' : primary ? 'Add from the browser' : 'Show me how'}
                  </button>
                </>
              )}
            </div>
            {steps && (
              <div role="status" className="mt-4 max-w-xl">
                <p className="text-sm font-semibold text-white">What to do now</p>
                <ol className="mt-1.5 text-sm text-slate-300 space-y-1.5 list-decimal pl-5">
                  {steps.map(step => <li key={step}>{step}</li>)}
                </ol>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Native downloads */}
      <h3 className="section-title mb-3">Apps to download</h3>
      {loading ? (
        <div className="grid place-items-center py-12 text-brand-400"><Spinner size={28} /></div>
      ) : loadError ? (
        <div className="card p-6 text-center" role="alert">
          <p className="font-semibold text-white">The list of apps did not load</p>
          <p className="text-sm muted mt-1">Check your connection and try again. The rest of Aerie keeps working.</p>
          <button className="btn-secondary mt-4" onClick={() => void loadApps()}><Icon.Refresh size={16} /> Try again</button>
        </div>
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {plats.map(p => {
            const currentDesktop = Boolean(desktopUpdate && p.key === os && (os === 'windows' || os === 'linux'));
            const updateAvailable = hasUpdate(p);
            return (
              <div key={p.key} className={cx('card p-5 card-hover min-w-0', p.key === os && 'ring-1 ring-brand-500')}>
              <div className="flex items-center gap-3 mb-3">
                <div className="w-11 h-11 rounded-xl bg-white/[0.05] grid place-items-center text-slate-300">{ICON[p.key] || <Icon.Download size={24} />}</div>
                <div className="min-w-0">
                  <p className="font-semibold text-white flex items-center gap-2 flex-wrap">
                    {p.label} {p.key === os && <Badge color="brand">Your device</Badge>}
                    {updateAvailable && <Badge color="amber">Update available</Badge>}
                    {isCurrent(p) && <Badge color="green">Up to date</Badge>}
                  </p>
                  <p className="text-xs muted">{KIND[p.key] || p.kind}</p>
                </div>
              </div>
              {DESCRIPTION[p.key] && <p className="text-xs text-slate-400 mb-3">{DESCRIPTION[p.key]}</p>}
              {p.available ? (
                <>
                  {currentDesktop ? (
                    <>
                      <button type="button" className="btn-primary w-full justify-center" disabled={desktopUpdateBusy}
                        onClick={() => void checkDesktopUpdate()}>
                        {desktopUpdateBusy ? <Spinner size={17} /> : <Icon.Refresh size={17} />}
                        {desktopUpdateProgress
                          ? `Downloading ${Math.round((desktopUpdateProgress.receivedBytes / desktopUpdateProgress.totalBytes) * 100)}%`
                          : updateAvailable ? 'Update' : desktopUpdateBusy ? 'Checking…' : 'Check for updates'}
                      </button>
                      <a href={p.url!} download className="mt-1 block py-2 text-center text-xs text-slate-400 hover:text-slate-300">
                        Download the file instead
                      </a>
                    </>
                  ) : (
                    <a href={p.url!} download className={cx(isCurrent(p) ? 'btn-secondary' : 'btn-primary', 'w-full justify-center')}>
                      <Icon.Download size={17} /> {updateAvailable ? 'Download update' : isCurrent(p) ? 'Download again' : 'Download'}
                    </a>
                  )}
                  <p className="text-xs text-slate-400 mt-2 text-center">
                    {[p.version && `Version ${p.version}`, p.publishedAt && formatDate(p.publishedAt), formatBytes(p.sizeBytes)].filter(Boolean).join(' · ')}
                  </p>
                  <p className="text-[11px] text-slate-500 mt-0.5 text-center break-all">{p.filename}</p>
                  {p.verified && (
                    <div className="flex justify-center mt-2">
                      <Badge color="green"><Icon.Check size={12} />
                        {isSignedDesktop(p) || isSignedAndroid(p) ? 'Signed and checked' : 'File checked'}
                      </Badge>
                    </div>
                  )}
                  {p.notes && <p className="text-[11px] text-slate-400 mt-2">{p.notes}</p>}
                  {p.sha256 && (
                    <button
                      type="button"
                      className="block w-full py-1.5 text-[11px] text-slate-500 hover:text-slate-400 mt-1 text-center"
                      title={`SHA-256: ${p.sha256} — click to copy`}
                      onClick={() => navigator.clipboard.writeText(p.sha256!).then(
                        () => toast('Checksum copied', 'success'),
                        () => toast('Couldn’t copy checksum', 'error'),
                      )}
                    >Copy checksum <span className="font-mono">{p.sha256.slice(0, 8)}…</span></button>
                  )}
                  {KIND[p.key] && <QrCode url={absUrl(p.url!)} onPhone={os === 'android' || os === 'ios'} />}
                </>
              ) : (
                <div className="text-center py-2">
                  <Badge color="slate">Not available yet</Badge>
                  <p className="text-[11px] text-slate-500 mt-2">{COMPANIONS.has(p.key) ? 'There is no download at the moment.' : 'Until then, add Aerie from your browser.'}</p>
                </div>
              )}
              </div>
            );
          })}
        </div>
      )}

      {/* Per-platform install hints */}
      <div className="grid grid-cols-[minmax(0,1fr)] md:grid-cols-2 gap-4 mt-6">
        <div className="card p-5">
          <h4 className="font-semibold text-white mb-2 flex items-center gap-2"><Icon.Phone size={18} /> Phone (Android / iPhone)</h4>
          <ul className="text-sm muted space-y-1.5 list-disc pl-5">
            <li><b className="text-slate-300">Android:</b> tap Download, open the file and tap Install. If Android asks, allow your browser to install apps.</li>
            <li><b className="text-slate-300">iPhone and iPad:</b> open Aerie in Safari, tap Share, then “Add to Home Screen”.</li>
            <li>To back up your photos, open Folder Sync in the Android app and turn on camera backup.</li>
          </ul>
        </div>
        <div className="card p-5">
          <h4 className="font-semibold text-white mb-2 flex items-center gap-2"><Icon.Desktop size={18} /> Desktop (Windows / Linux)</h4>
          <ul className="text-sm muted space-y-1.5 list-disc pl-5">
            <li><b className="text-slate-300">Windows:</b> download the installer and open it. After that Aerie finds its own updates.</li>
            <li><b className="text-slate-300">Linux:</b> use the AppImage on any Linux, or the .deb on Debian and Ubuntu.</li>
            <li><b className="text-slate-300">Mac:</b> add Aerie from your browser. In Safari: File, then “Add to Dock”.</li>
          </ul>
        </div>
      </div>
    </div>
  );
}
