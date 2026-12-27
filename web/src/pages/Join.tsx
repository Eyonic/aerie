import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { useAuth } from '../lib/store';
import { Spinner } from '../components/ui';
import { PasswordInput } from '../components/PasswordInput';

import { currentLocale } from '../lib/i18n';
type InviteDetails = { displayName: string; email: string | null; role: 'admin' | 'user'; expiresAt: string };

function friendlyError(error: any): string {
  const code = String(error?.message || '');
  if (code === 'username_taken') return 'That username is already in use. Choose another.';
  if (code === 'username_length') return 'Use a username between 3 and 64 characters.';
  if (code === 'username_invalid') return 'Use letters, numbers, dots, dashes or underscores; start with a letter or number.';
  if (code === 'password_too_short') return 'Use a password of at least 12 characters.';
  if (code === 'password_too_long') return 'Use a password of at most 1024 characters.';
  if (code === 'password_invalid') return 'A password cannot be only spaces.';
  if (code === 'invite_not_found') return 'This invitation is invalid, expired, revoked or already used.';
  if (!error?.status) return 'Aerie cannot be reached. Check your connection and try again.';
  return 'The account could not be created. Check the details and try again.';
}

export default function Join() {
  const { token = '' } = useParams();
  const navigate = useNavigate();
  const { user, loading: authLoading, logout, login } = useAuth();
  const [invite, setInvite] = useState<InviteDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<'' | 'gone' | 'offline'>('');
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true); setProblem('');
    api.invite.inspect(token).then(details => {
      if (!active) return;
      setInvite(details);
      setDisplayName(details.displayName || '');
    }).catch(error => { if (active) setProblem(error?.status === 404 ? 'gone' : 'offline'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [token, attempt]);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError('');
    if (password.length < 12) return setError('Use a password of at least 12 characters.');
    if (password !== confirm) return setError('The passwords do not match.');
    setBusy(true); setShown(false);
    try {
      await api.invite.accept(token, { username: username.trim(), displayName: displayName.trim(), password });
      // The account exists from here on: a failed automatic sign-in must not
      // read as "could not be created" (retrying would hit a spent invitation).
      let signedIn = false;
      try { signedIn = (await login(username.trim(), password)) === 'ok'; } catch { /* sign in manually */ }
      if (signedIn) navigate('/', { replace: true });
      else navigate('/login', { replace: true, state: { notice: 'Your account was created. Please sign in.' } });
      // Still busy on purpose: this page stays up until the next one has loaded.
    } catch (err: any) { setError(friendlyError(err)); setBusy(false); }
  };

  if (loading || authLoading) return <div className="min-h-full grid place-items-center bg-ink-950"><Spinner size={28} /></div>;
  // Right after creating the account the new member is signed in here too.
  if (user && !busy) return <div className="min-h-full grid place-items-center bg-ink-950 p-5"><div className="card w-full max-w-md p-6 text-center">
    <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-ink-950 border border-ink-600 text-brand-500"><Icon.Admin size={26} /></div>
    <h1 className="mt-4 text-2xl font-bold text-white">You’re already signed in</h1>
    <p className="mt-2 text-sm muted">This invitation creates a different household account. Sign out of {user.displayName} before continuing.</p>
    <button className="btn-primary mt-5 w-full" onClick={() => void logout()}>Sign out and continue</button>
  </div></div>;
  if (problem === 'offline') return <div className="min-h-full grid place-items-center bg-ink-950 p-5"><div className="card w-full max-w-md p-6 text-center">
    <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-ink-950 border border-ink-600 text-accent-amber"><Icon.Warning size={26} /></div>
    <h1 className="mt-4 text-2xl font-bold text-white">Aerie cannot be reached</h1>
    <p className="mt-2 text-sm muted">Your invitation could not be checked. Look at your connection and try again.</p>
    <button className="btn-primary mt-5" onClick={() => setAttempt(value => value + 1)}>Try again</button>
  </div></div>;
  if (problem || !invite) return <div className="min-h-full grid place-items-center bg-ink-950 p-5"><div className="card w-full max-w-md p-6 text-center">
    <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl bg-ink-950 border border-ink-600 text-accent-amber"><Icon.Warning size={26} /></div>
    <h1 className="mt-4 text-2xl font-bold text-white">Invitation unavailable</h1>
    <p className="mt-2 text-sm muted">It may have expired, been revoked, or already been used. Ask your Aerie administrator for a new link.</p>
    <button className="btn-secondary mt-5" onClick={() => navigate('/login')}>Go to sign in</button>
  </div></div>;

  return <div className="min-h-full grid place-items-center bg-ink-950 p-5">
    <form onSubmit={submit} className="card w-full max-w-lg p-6 sm:p-8">
      <div className="flex items-center gap-3">
        <div className="grid h-12 w-12 shrink-0 place-items-center overflow-hidden rounded-2xl border border-ink-600 bg-ink-950"><img src="/logo.png?v=4" alt="Aerie" className="h-full w-full object-contain" /></div>
        <div><p className="text-sm font-semibold text-slate-300">Private household invitation</p><h1 className="text-2xl leading-tight font-bold text-white">Create your Aerie account</h1></div>
      </div>
      <p className="mt-4 text-sm muted">Choose your own username and password. This link expires {new Date(invite.expiresAt).toLocaleString(currentLocale())} and can be used only once.</p>
      {invite.role === 'admin' && <div role="note" className="mt-4 rounded-xl border border-accent-amber/50 bg-ink-900 p-3 text-sm text-white"><Icon.Warning size={16} className="mr-2 inline text-accent-amber" />This invitation grants administrator access.</div>}
      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <label className="block text-sm font-semibold text-white">Display name<input name="name" className="input mt-1.5" value={displayName} onChange={event => setDisplayName(event.target.value)} maxLength={120} autoComplete="name" required /></label>
        <label className="block text-sm font-semibold text-white">Username<input name="username" className="input mt-1.5" value={username} onChange={event => setUsername(event.target.value.replace(/\s/g, ''))} title="Letters, numbers, dots, dashes and underscores, starting with a letter or number" spellCheck={false} minLength={3} maxLength={64} pattern="[A-Za-z0-9][A-Za-z0-9._\-]*" autoCapitalize="none" autoCorrect="off" autoComplete="username" required /></label>
        <div><label htmlFor="join-password" className="mb-1.5 block text-sm font-semibold text-white">Password</label><PasswordInput id="join-password" name="password" shown={shown} onShownChange={setShown} value={password} onChange={event => setPassword(event.target.value)} minLength={12} maxLength={1024} autoComplete="new-password" required /><span className="mt-1 block text-xs font-normal text-slate-400">At least 12 characters; a few words in a row work well.</span></div>
        <label className="block text-sm font-semibold text-white">Confirm password<input name="confirm-password" className="input mt-1.5" type={shown ? 'text' : 'password'} autoCapitalize="none" autoCorrect="off" spellCheck={false} value={confirm} onChange={event => setConfirm(event.target.value)} minLength={12} maxLength={1024} autoComplete="new-password" required /></label>
      </div>
      {error && <p role="alert" className="mt-4 text-sm text-accent-red">{error}</p>}
      <button className="btn-primary mt-6 w-full py-3" disabled={busy}>{busy ? <Spinner size={17} /> : <><Icon.Check size={17} /> Create account</>}</button>
      <p className="mt-4 text-center text-xs text-slate-400">Your password is sent only to this Aerie server and stored as a secure hash.</p>
    </form>
  </div>;
}
