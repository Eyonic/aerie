import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { pairCurrentNativeDevice, hasNativeDeviceIdentity } from '../lib/native-device';
import { setToken } from '../lib/api';
import { Icon } from '../lib/icons';
import { useAuth } from '../lib/store';

// The desktop app wraps the server's code in its own text, so look for the code inside it.
function friendlyError(error: any): string {
  const text = String(error?.message || '');
  if (/invalid_or_expired|invalid_pairing_code|pairing_not_found|challenge_already_used|pairing_already_claimed/.test(text)) return 'This code is wrong, used or expired. A code works for 5 minutes: make a new one in Aerie under Devices.';
  if (/pairing_locked|too_many/.test(text)) return 'Too many tries. Wait a moment, then make a new code in Aerie under Devices.';
  if (/device_already_paired/.test(text)) return 'This device is already paired with an account. Remove it in Aerie under Devices first.';
  if (/failed to fetch|network|ECONN|ENOTFOUND|timeout/i.test(text)) return 'Aerie cannot be reached. Check your connection and try again.';
  return 'Pairing did not work. Try again, or make a new code in Aerie under Devices.';
}

export default function PairDevice() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [code, setCode] = useState((params.get('code') || params.get('pairing') || '').toUpperCase());
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const available = hasNativeDeviceIdentity();

  const pair = async () => {
    setBusy(true); setError('');
    try {
      const session = await pairCurrentNativeDevice(code);
      setToken(session.token);
      if (session.user) useAuth.getState().setUser(session.user);
      navigate('/devices', { replace: true });
    } catch (e: any) { setError(friendlyError(e)); }
    finally { setBusy(false); }
  };

  const ready = code.replace(/[^A-Z0-9]/g, '').length === 8;
  useEffect(() => { if (available && ready) void pair(); }, []);

  return (
    <div className="min-h-full grid place-items-center bg-ink-950 p-5">
      <div className="card w-full max-w-md p-6 text-center">
        <div className="w-14 h-14 rounded-2xl bg-ink-950 border border-ink-600 text-brand-500 grid place-items-center mx-auto"><Icon.Shield size={28} /></div>
        <h1 className="text-2xl font-bold text-white mt-4">Pair this device</h1>
        <p className="text-sm muted mt-1">This links the Aerie app on this device to your account.</p>
        {!available ? <div className="mt-5 rounded-xl border border-accent-amber/50 bg-ink-900 text-white p-3 text-sm">Open this link in the Aerie app for Android or PC. A browser cannot be paired; there you simply sign in.</div> : <form onSubmit={event => { event.preventDefault(); if (ready && !busy) void pair(); }}>
          <label htmlFor="pairing-code" className="block text-sm font-semibold text-white text-left mt-5 mb-1.5">Pairing code</label>
          <input id="pairing-code" name="pairing-code" value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="ABCD-EFGH"
            className="input text-center text-xl font-mono tracking-widest" autoCapitalize="characters" autoCorrect="off" autoComplete="one-time-code" />
          {error && <p role="alert" className="text-sm text-accent-red mt-3">{error}</p>}
          <button className="btn-primary w-full mt-4" type="submit" disabled={busy || !ready}>{busy ? 'Pairing…' : 'Pair securely'}</button>
        </form>}
      </div>
    </div>
  );
}
