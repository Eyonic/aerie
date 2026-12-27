import React, { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/store';
import { Icon } from '../lib/icons';
import { Spinner } from '../components/ui';
import { VaseArt } from '../components/VaseArt';
import { PasswordInput } from '../components/PasswordInput';

const RETURNED_AT = 'aerie_login_returned_at';
/** Same-origin app paths only. */
const safePath = (value: unknown) => typeof value === 'string' && /^\/(?![/\\])[^\t\r\n]*$/.test(value) && !value.startsWith('/login') ? value : '';

/** A session that turns out to be fine goes straight back, but a page that keeps refusing it must not bounce forever. */
function bouncedJustNow(): boolean {
  try {
    const last = Number(sessionStorage.getItem(RETURNED_AT)) || 0;
    sessionStorage.setItem(RETURNED_AT, String(Date.now()));
    return Date.now() - last < 20_000;
  } catch { return true; }
}

export default function Login() {
  const { login, user, unreachable, signOutWaiting, init } = useAuth();
  const nav = useNavigate();
  const location = useLocation();
  const routeState = location.state as { from?: unknown; notice?: unknown } | null;
  // Return to the page that required sign-in; ?from= is set when a session ended while using Aerie.
  const endedAt = safePath(new URLSearchParams(location.search).get('from'));
  const from = safePath(routeState?.from) || endedAt || '/';
  const notice = typeof routeState?.notice === 'string' ? routeState.notice : '';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [need2fa, setNeed2fa] = useState(false);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  const [shown, setShown] = useState(false);
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const submitted = useRef(false);

  useEffect(() => {
    if (user) nav(endedAt && !submitted.current && bouncedJustNow() ? '/' : from, { replace: true });
  }, [user]);

  // The server gave no answer at start: the session may still be good, so keep asking.
  useEffect(() => {
    if (!unreachable || loading || user) return;
    // One check at a time: a newer one cancels the older, so a slow server would never get to answer.
    let asking = false, stopped = false, timer = 0;
    const again = async () => {
      if (asking) return;
      window.clearTimeout(timer);
      asking = true;
      await init();
      asking = false;
      if (!stopped) timer = window.setTimeout(again, 5_000);
    };
    timer = window.setTimeout(again, 5_000);
    window.addEventListener('online', again);
    return () => { stopped = true; window.clearTimeout(timer); window.removeEventListener('online', again); };
  }, [unreachable, loading, user, init]);

  const refocus = (field: React.RefObject<HTMLInputElement | null>) => { field.current?.focus(); field.current?.select(); };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    // Some password managers fill the boxes without telling the page: read what is really in them.
    const name = (usernameRef.current?.value || username).trim();
    const secret = passwordRef.current?.value || password;
    setUsername(name); setPassword(secret);
    if (!name) { setErr('Enter your username.'); return refocus(usernameRef); }
    if (!secret) { setErr('Enter your password.'); return refocus(passwordRef); }
    if (need2fa && !code.trim()) { setErr('Enter the code from your authentication app.'); return refocus(codeRef); }
    setErr(''); setLoading(true); setShown(false);
    submitted.current = true;
    try {
      // Once signed in, the effect above opens the page.
      if (await login(name, secret, need2fa ? code.trim() : undefined) === 'needs2fa') setNeed2fa(true);
    } catch (error: any) {
      if (error?.status === 429 || error?.message === 'login_rate_limited') {
        const seconds = Number(error?.retryAfterSeconds) || 0;
        const wait = seconds >= 90 ? `${Math.ceil(seconds / 60)} minutes` : seconds > 1 ? `${seconds} seconds` : 'a moment';
        setErr(`Too many sign-in attempts. Try again in ${wait}.`);
      } else if (error?.status === 401 || error?.status === 400) {
        setErr(need2fa ? 'That code is not right or was already used. Try the newest one.' : 'Wrong username or password.');
        refocus(need2fa ? codeRef : passwordRef);
      } else if (error?.status) setErr('Aerie has a problem and could not sign you in. Try again in a moment.');
      else setErr('Aerie cannot be reached. Check your connection and try again.');
    }
    finally { setLoading(false); }
  };

  return (
    <div className="min-h-full grid lg:grid-cols-2">
      {/* Left: brand panel */}
      <div className="hidden lg:flex relative overflow-hidden p-12 xl:p-14 flex-col justify-between max-h-screen bg-ink-900 border-r border-ink-600 text-white">
        <div className="relative flex items-center gap-3">
          <div className="w-12 h-12 rounded-2xl bg-ink-950 overflow-hidden grid place-items-center"><img src="/logo.png?v=4" alt="" className="w-full h-full object-contain" /></div>
          <span className="font-display text-[1.75rem] font-extrabold">Aerie</span>
        </div>
        <VaseArt name="signIn" className="relative my-6 w-full min-h-0 flex-1 object-contain" />
        <div className="relative">
          <h1 className="font-display text-4xl xl:text-5xl font-extrabold leading-[1.05]">Your entire private cloud,<br />in one place.</h1>
          <p className="mt-4 text-slate-300 text-lg leading-snug font-medium max-w-xl">Files, photos, movies, music, audiobooks, documents and AI — all inside one private app on your own server.</p>
          <div className="flex flex-wrap gap-2 mt-8">
            {['Files', 'Photos', 'Movies', 'Music', 'Audiobooks', 'AI Studio', 'Documents'].map(t => (
              <span key={t} className="px-3 py-1.5 rounded border border-edge text-slate-300 text-sm font-semibold">{t}</span>
            ))}
          </div>
        </div>
        <p className="relative mt-6 text-sm font-medium text-slate-400">Your server · private &amp; secure</p>
      </div>

      {/* Right: form */}
      <div className="flex items-center justify-center p-6 min-h-screen lg:min-h-full">
        <form onSubmit={submit} className="w-full max-w-sm animate-fade-in">
          <div className="lg:hidden flex items-center gap-3 mb-8 justify-center">
            <div className="w-11 h-11 rounded-2xl bg-ink-950 border border-ink-600 overflow-hidden grid place-items-center"><img src="/logo.png?v=4" alt="Aerie" className="w-full h-full object-contain" /></div>
            <span className="font-display text-2xl font-extrabold text-white">Aerie</span>
          </div>
          <h2 className="text-[2rem] leading-tight font-bold text-white">Welcome back</h2>
          <p className="muted text-[0.9375rem] mt-1 mb-7">Sign in to your private cloud.</p>

          <label htmlFor="login-username" className="block text-sm font-semibold text-white mb-1.5">Username</label>
          <input id="login-username" name="username" className="input mb-4" ref={usernameRef} value={username} onChange={e => { setUsername(e.target.value); setNeed2fa(false); setCode(''); }}
            placeholder="username" autoFocus autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} enterKeyHint="next" />

          <label htmlFor="login-password" className="block text-sm font-semibold text-white mb-1.5">Password</label>
          <PasswordInput id="login-password" name="password" ref={passwordRef} shown={shown} onShownChange={setShown} value={password}
            onChange={e => { setPassword(e.target.value); setNeed2fa(false); setCode(''); }} placeholder="••••••••" autoComplete="current-password" enterKeyHint="go" />

          {need2fa && (
            <div className="mt-4 animate-fade-in">
              <label htmlFor="login-auth-code" className="block text-sm font-semibold text-white mb-1.5">Authentication or recovery code</label>
              <input id="login-auth-code" name="code" ref={codeRef} className="input tracking-[0.22em] text-center text-lg uppercase" value={code} onChange={e => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 14))}
                placeholder="000000" inputMode="text" autoComplete="one-time-code" autoCorrect="off" spellCheck={false} enterKeyHint="go" autoFocus maxLength={14} />
              <p className="text-xs text-slate-400 mt-1.5">Use the 6-digit code from your app or one saved recovery code.</p>
            </div>
          )}

          {notice && !err && <p role="status" className="text-accent-green text-sm mt-3">{notice}</p>}
          {!notice && !err && (unreachable || endedAt) && <p role="status" className="text-slate-300 text-sm mt-3">
            {unreachable ? signOutWaiting ? 'You are signed out here. Aerie cannot be reached right now and finishes signing out by itself when it is back.' : 'Aerie cannot be reached right now. Trying again by itself…' : 'You were signed out. Sign in to go back to where you were.'}</p>}
          {err && <p role="alert" className="text-accent-red text-sm mt-3">{err}</p>}

          <button type="submit" disabled={loading} className="btn-primary w-full mt-6 py-3">
            {loading ? <Spinner size={18} /> : need2fa ? <>Verify <Icon.ChevronRight size={18} /></> : <>Sign in <Icon.ChevronRight size={18} /></>}
          </button>
          <p className="text-center text-xs text-slate-400 mt-6">Protected by Aerie · all data stays on your server</p>
        </form>
      </div>
    </div>
  );
}
