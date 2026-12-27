// Settings → Notifications: what may reach you while Aerie is closed. Everything
// keeps landing in the in-app bell regardless of these switches.
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useAuth, toast } from '../lib/store';
import { useLanguage } from '../lib/i18n';
import { Icon } from '../lib/icons';
import { cx, formatRelative } from '../lib/utils';
import { Spinner } from './ui';
import { publicUrlSync } from '../lib/serverinfo';
import type { PushCategory, PushDevice, PushPrefs } from '../lib/model';
import {
  androidPushDisable, androidPushEnable, androidPushStatus, disableDesktopPush, disableWebPush, enableDesktopPush,
  enableWebPush, localDevice, onAndroidPushStatus, pushChannel, webPushSubscribed, type AndroidPushStatus,
} from '../lib/push-client';

type Lang = 'en' | 'nl';
const CATEGORY_TEXT: Record<Lang, Record<PushCategory, [string, string]>> = {
  en: {
    requests: ['Requests', 'When a movie, series, album or audiobook you asked for is ready to play.'],
    shares: ['Shared with you', 'When someone shares a folder, file or photo album with you.'],
    jobs: ['Your jobs', 'When something you started finishes or fails (subtitles, AI images or music, cleanups) and you have left the app.'],
    photos: ['Memories', 'Photo memories like "on this day". At most once a week.'],
    system: ['System alerts', 'Admins only: a service is down, storage is almost full, a backup failed.'],
    account: ['Account security', 'A new sign-in to your account or a password change. Always on, even at night.'],
  },
  nl: {
    requests: ['Aanvragen', 'Als een film, serie, album of luisterboek dat je aanvroeg klaarstaat.'],
    shares: ['Met je gedeeld', 'Als iemand een map, bestand of fotoalbum met je deelt.'],
    jobs: ['Je taken', 'Als iets dat je startte klaar is of mislukt (ondertitels, AI-beelden of -muziek, opruimen) en je de app hebt verlaten.'],
    photos: ['Herinneringen', 'Fotoherinneringen zoals "op deze dag". Hooguit één keer per week.'],
    system: ['Systeemmeldingen', 'Alleen beheerders: een dienst ligt plat, opslag is bijna vol, een back-up mislukte.'],
    account: ['Accountbeveiliging', 'Een nieuwe aanmelding op je account of een wachtwoordwijziging. Altijd aan, ook ’s nachts.'],
  },
};

const T = {
  en: {
    title: 'Push notifications', subtitle: 'What may reach your phone or computer while Aerie is closed. Everything still appears in the bell.',
    quiet: 'Quiet hours', quietDesc: 'Held until the end of quiet hours, then sent as one summary. Security alerts still come through.',
    from: 'From', to: 'until', cap: 'Daily limit', capDesc: 'At most this many pushes a day; the rest waits for the next summary.',
    calm: 'Aerie never pushes things you did yourself, nothing while you are using Aerie, and bursts become one message.',
    test: 'Send me a test notification', testSent: (n: number) => n ? `Test sent to ${n} device${n === 1 ? '' : 's'}` : 'Test sent — no devices are set up yet',
    devices: 'Devices that receive notifications', noDevices: 'No devices yet.', remove: 'Remove',
    thisDevice: 'This device', enable: 'Turn on', disable: 'Turn off', on: 'On', off: 'Off',
    android: { granted: 'Notifications are allowed for the Aerie app on this phone.', denied: 'Notifications are blocked in Android settings for Aerie.', prompt: 'Allow Aerie to show notifications on this phone.' },
    desktop: 'The Aerie desktop app shows notifications while its window is minimised or in the background.',
    webpush: 'Get notifications from this browser, even with the Aerie tab closed.',
    insecure: (url: string) => `Desktop notifications work in the Aerie desktop app or via ${url}`,
    unsupported: 'This browser cannot show notifications.',
    denied: 'Notifications are blocked for this site in your browser settings.',
    kinds: { android: 'Android phone', desktop: 'Desktop app', webpush: 'Browser' },
    lastSeen: 'last seen', loadFailed: 'Notification settings could not be loaded.', retry: 'Try again', failed: 'That did not work', failedHint: 'Check your connection and try again.',
  },
  nl: {
    title: 'Pushmeldingen', subtitle: 'Wat je telefoon of computer mag bereiken als Aerie dicht is. Alles blijft ook in de bel staan.',
    quiet: 'Stille uren', quietDesc: 'Wordt vastgehouden tot het einde van de stille uren en dan als één samenvatting gestuurd. Beveiligingsmeldingen komen wel door.',
    from: 'Van', to: 'tot', cap: 'Daglimiet', capDesc: 'Hooguit zoveel meldingen per dag; de rest wacht op de volgende samenvatting.',
    calm: 'Aerie meldt nooit wat je zelf deed, niets terwijl je Aerie gebruikt, en een reeks wordt één bericht.',
    test: 'Stuur me een testmelding', testSent: (n: number) => n ? `Test verstuurd naar ${n} apparaat${n === 1 ? '' : 'en'}` : 'Test verstuurd — nog geen apparaten ingesteld',
    devices: 'Apparaten die meldingen krijgen', noDevices: 'Nog geen apparaten.', remove: 'Verwijderen',
    thisDevice: 'Dit apparaat', enable: 'Aanzetten', disable: 'Uitzetten', on: 'Aan', off: 'Uit',
    android: { granted: 'Meldingen zijn toegestaan voor de Aerie-app op deze telefoon.', denied: 'Meldingen voor Aerie zijn geblokkeerd in de Android-instellingen.', prompt: 'Sta Aerie toe meldingen te tonen op deze telefoon.' },
    desktop: 'De Aerie-desktopapp toont meldingen als het venster geminimaliseerd of op de achtergrond is.',
    webpush: 'Ontvang meldingen in deze browser, ook als het Aerie-tabblad dicht is.',
    insecure: (url: string) => `Desktopmeldingen werken in de Aerie-desktopapp of via ${url}`,
    unsupported: 'Deze browser kan geen meldingen tonen.',
    denied: 'Meldingen zijn voor deze site geblokkeerd in je browserinstellingen.',
    kinds: { android: 'Android-telefoon', desktop: 'Desktopapp', webpush: 'Browser' },
    lastSeen: 'laatst gezien', loadFailed: 'De meldingsinstellingen konden niet worden geladen.', retry: 'Opnieuw', failed: 'Dat is niet gelukt', failedHint: 'Controleer je verbinding en probeer het opnieuw.',
  },
};

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}
      className={cx('w-11 h-6 rounded-full relative transition-colors shrink-0 disabled:opacity-50', on ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge')}>
      <span className={cx('absolute top-0.5 w-5 h-5 rounded-full transition-all', on ? 'left-[calc(100%-1.375rem)] bg-ink-950' : 'left-0.5 bg-white')} />
    </button>
  );
}

function Row({ title, desc, children }: { title: string; desc: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3.5 border-b border-white/[0.05] last:border-0">
      <div className="min-w-0">
        <p className="text-sm font-medium text-white">{title}</p>
        <div className="text-xs muted mt-0.5">{desc}</div>
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function ThisDevice({ lang, userId, onChanged }: { lang: Lang; userId: number; onChanged: () => void }) {
  const t = T[lang];
  const channel = pushChannel();
  const [android, setAndroid] = useState<AndroidPushStatus | null>(() => androidPushStatus());
  const [desktopOn, setDesktopOn] = useState(() => !localDevice('desktop', userId).disabled);
  const [webOn, setWebOn] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => onAndroidPushStatus(status => { setAndroid(status); onChanged(); }), []);
  useEffect(() => { if (channel === 'webpush') webPushSubscribed(userId).then(setWebOn); }, [userId]);

  let desc: React.ReactNode = '';
  let control: React.ReactNode = null;
  if (channel === 'android') {
    const enabled = !!android && !android.disabled && android.permission === 'granted';
    desc = android?.disabled ? t.off : t.android[android?.permission || 'prompt'];
    control = <Switch on={enabled} label={t.thisDevice} onChange={next => { if (next) androidPushEnable(); else androidPushDisable(); setTimeout(() => { setAndroid(androidPushStatus()); onChanged(); }, 1500); }} />;
  } else if (channel === 'desktop') {
    desc = t.desktop;
    control = <Switch on={desktopOn} label={t.thisDevice} disabled={busy} onChange={async next => {
      setBusy(true);
      try { if (next) await enableDesktopPush(userId); else await disableDesktopPush(userId); setDesktopOn(next); onChanged(); }
      catch { toast(t.failed, 'error', t.failedHint); }
      finally { setBusy(false); }
    }} />;
  } else if (channel === 'webpush') {
    const blocked = typeof Notification !== 'undefined' && Notification.permission === 'denied';
    desc = blocked ? t.denied : t.webpush;
    control = <Switch on={webOn} label={t.thisDevice} disabled={busy || (blocked && !webOn)} onChange={async next => {
      setBusy(true);
      try {
        if (next) {
          const result = await enableWebPush(userId);
          if (result === 'ok') setWebOn(true);
          else toast(result === 'denied' ? t.denied : t.failed, 'error');
        } else { await disableWebPush(userId); setWebOn(false); }
        onChanged();
      } catch { toast(t.failed, 'error', t.failedHint); } finally { setBusy(false); }
    }} />;
  } else {
    const secure = publicUrlSync();
    desc = channel === 'insecure' ? t.insecure(secure && secure.startsWith('https://') ? secure : 'HTTPS') : t.unsupported;
  }
  return <Row title={t.thisDevice} desc={desc}>{control}</Row>;
}

export function NotificationSettings() {
  const { user } = useAuth();
  const { lang: rawLang } = useLanguage();
  const lang: Lang = rawLang === 'nl' ? 'nl' : 'en';
  const t = T[lang];
  const [prefs, setPrefs] = useState<PushPrefs | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [devices, setDevices] = useState<PushDevice[]>([]);
  const [testing, setTesting] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);

  const loadDevices = () => api.notifications.devices().then(r => setDevices(r.devices)).catch(() => {});
  const load = () => {
    setLoadFailed(false);
    api.notifications.prefs().then(r => { setPrefs(r.prefs); setIsAdmin(r.isAdmin); }).catch(() => setLoadFailed(true));
    loadDevices();
  };
  useEffect(load, []);

  const save = async (patch: Partial<PushPrefs>, optimistic: PushPrefs) => {
    const previous = prefs;
    setPrefs(optimistic);
    try { setPrefs((await api.notifications.savePrefs(patch)).prefs); }
    catch { setPrefs(previous); toast(t.failed, 'error', t.failedHint); }
  };

  if (!prefs && loadFailed) return (
    <div role="alert" className="card p-6 flex flex-wrap items-center gap-3 text-sm text-slate-300">
      <Icon.Warning size={18} className="text-accent-amber shrink-0" /><span className="flex-1 min-w-0">{t.loadFailed}</span>
      <button type="button" className="btn-secondary" onClick={load}>{t.retry}</button>
    </div>
  );
  if (!prefs || !user) return <div className="card p-6 grid place-items-center"><Spinner size={20} /></div>;
  const categories = (Object.keys(CATEGORY_TEXT.en) as PushCategory[]).filter(c => c !== 'system' || isAdmin);

  return (
    <div className="card overflow-hidden animate-fade-in">
      <div className="px-6 pt-5 pb-4 border-b border-white/[0.05]">
        <h2 className="text-base font-semibold text-white">{t.title}</h2>
        <p className="text-sm muted mt-0.5">{t.subtitle}</p>
      </div>
      <div className="px-6 py-2">
        <ThisDevice lang={lang} userId={user.id} onChanged={loadDevices} />
        {categories.map(category => {
          const [title, desc] = CATEGORY_TEXT[lang][category];
          return (
            <Row key={category} title={title} desc={desc}>
              <Switch on={prefs.categories[category]} label={title} disabled={category === 'account'}
                onChange={on => save({ categories: { ...prefs.categories, [category]: on } }, { ...prefs, categories: { ...prefs.categories, [category]: on } })} />
            </Row>
          );
        })}
        <Row title={t.quiet} desc={t.quietDesc}>
          <Switch on={prefs.quiet.enabled} label={t.quiet} onChange={on => save({ quiet: { ...prefs.quiet, enabled: on } }, { ...prefs, quiet: { ...prefs.quiet, enabled: on } })} />
        </Row>
        {prefs.quiet.enabled && (
          <div className="flex flex-wrap items-center gap-2 pb-3.5 border-b border-white/[0.05] text-sm text-slate-300">
            <span>{t.from}</span>
            <input type="time" className="input !w-auto !py-1.5" value={prefs.quiet.start} aria-label={`${t.quiet} ${t.from}`}
              onChange={e => /^\d\d:\d\d$/.test(e.target.value) && save({ quiet: { ...prefs.quiet, start: e.target.value } }, { ...prefs, quiet: { ...prefs.quiet, start: e.target.value } })} />
            <span>{t.to}</span>
            <input type="time" className="input !w-auto !py-1.5" value={prefs.quiet.end} aria-label={`${t.quiet} ${t.to}`}
              onChange={e => /^\d\d:\d\d$/.test(e.target.value) && save({ quiet: { ...prefs.quiet, end: e.target.value } }, { ...prefs, quiet: { ...prefs.quiet, end: e.target.value } })} />
          </div>
        )}
        <Row title={t.cap} desc={t.capDesc}>
          <select className="input !w-auto !py-1.5" value={prefs.dailyCap} aria-label={t.cap}
            onChange={e => { const n = Number(e.target.value); save({ dailyCap: n }, { ...prefs, dailyCap: n }); }}>
            {[2, 4, 6, 10, 20].map(n => <option key={n} value={n}>{n}</option>)}
          </select>
        </Row>
        <p className="text-xs muted py-3.5">{t.calm}</p>
      </div>
      <div className="px-6 py-4 border-t border-white/[0.05]">
        <p className="text-sm font-medium text-white mb-2">{t.devices}</p>
        {devices.length === 0 ? <p className="text-xs muted">{t.noDevices}</p> : (
          <ul className="space-y-2">
            {devices.map(device => (
              <li key={device.id} className="flex items-center gap-3 rounded-xl bg-white/[0.02] px-3 py-2">
                <span className="text-slate-400">{device.kind === 'android' ? <Icon.Device size={16} /> : <Icon.Bell size={16} />}</span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-white truncate">{device.name}</p>
                  <p className="text-[11px] text-slate-500">{t.kinds[device.kind]}{device.lastSeenAt ? ` · ${t.lastSeen} ${formatRelative(new Date(device.lastSeenAt).toISOString())}` : ''}</p>
                </div>
                <button className="btn-ghost !py-1 !px-2 text-xs" onClick={async () => {
                  await api.notifications.removeDevice(device.id).catch(() => toast(t.failed, 'error', t.failedHint));
                  loadDevices();
                }}>{t.remove}</button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="px-6 py-4 border-t border-white/[0.05] bg-white/[0.015] flex items-center justify-end">
        <button className="btn-secondary" disabled={testing} onClick={async () => {
          setTesting(true);
          try { const r = await api.notifications.test(); toast(t.testSent(r.deliveredTo), r.deliveredTo ? 'success' : 'warning'); loadDevices(); }
          catch { toast(t.failed, 'error', t.failedHint); }
          finally { setTesting(false); }
        }}>{testing ? <Spinner size={16} /> : <><Icon.Bell size={15} /> {t.test}</>}</button>
      </div>
    </div>
  );
}
