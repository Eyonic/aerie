// Always-mounted helper for off-app notifications (see lib/push-client.ts):
// activity pings, the desktop app's notification poller, in-app navigation for
// taps on native notifications, and — inside the Android app only — a one-time,
// polite request to allow notifications after the first real in-app event
// (never at first launch).
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth } from '../lib/store';
import { normalizeInternalRoute } from '../lib/internal-route';
import { useLanguage } from '../lib/i18n';
import { Icon } from '../lib/icons';
import {
  androidBridge, androidPromptDismissed, androidPushEnable, androidPushStatus, desktopBridge, onAndroidPushStatus,
  startActivityPings, startDesktopPushAgent,
} from '../lib/push-client';

const TEXT = {
  en: { title: 'Get notified when Aerie is closed?', body: 'Only for things you care about — ready requests, shares and your finished jobs. Quiet at night.', yes: 'Turn on', no: 'Not now' },
  nl: { title: 'Meldingen ontvangen als Aerie dicht is?', body: 'Alleen wat ertoe doet: klaarstaande aanvragen, gedeelde items en je afgeronde taken. ’s Nachts stil.', yes: 'Aanzetten', no: 'Niet nu' },
};

export function PushAgent() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { lang } = useLanguage();
  const [ask, setAsk] = useState(false);

  useEffect(() => startActivityPings(), []);

  // Native notification taps navigate inside the SPA instead of reloading.
  useEffect(() => {
    const win = window as any;
    win.__aerieNavigate = (raw: unknown) => {
      const route = normalizeInternalRoute(raw);
      if (route) navigate(route);
      return !!route;
    };
    const off = desktopBridge()?.onNavigate?.((raw: unknown) => { win.__aerieNavigate(raw); });
    return () => { if (win.__aerieNavigate) delete win.__aerieNavigate; if (typeof off === 'function') off(); };
  }, [navigate]);

  useEffect(() => (user?.id ? startDesktopPushAgent(user.id) : undefined), [user?.id]);

  // Android: ask once, after the first notification the user actually sees in-app.
  useEffect(() => {
    if (!androidBridge()) return;
    const offStatus = onAndroidPushStatus(() => setAsk(false));
    const offEvents = api.notifications.subscribe(() => {
      const status = androidPushStatus();
      if (status && status.permission === 'prompt' && !status.asked && !status.disabled) setAsk(true);
    });
    return () => { offStatus(); offEvents(); };
  }, []);

  if (!ask) return null;
  const t = TEXT[lang === 'nl' ? 'nl' : 'en'];
  return (
    <div role="dialog" aria-label={t.title}
      className="fixed left-4 right-4 bottom-24 z-[60] mx-auto max-w-md rounded-2xl border border-ink-600 bg-ink-850 p-4 shadow-float">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl grid place-items-center bg-brand-500/15 text-brand-300 shrink-0"><Icon.Bell size={18} /></div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-white">{t.title}</p>
          <p className="text-xs muted mt-1 leading-relaxed">{t.body}</p>
          <div className="flex gap-2 mt-3">
            <button className="btn-primary !py-1.5 !px-3 text-sm" onClick={() => { setAsk(false); androidPushEnable(); }}>{t.yes}</button>
            <button className="btn-secondary !py-1.5 !px-3 text-sm" onClick={() => { setAsk(false); androidPromptDismissed(); }}>{t.no}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
