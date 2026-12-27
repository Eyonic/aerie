// StepRace: the family step game. Rendered twice: inside the normal layout at
// /steps, and as a chrome-less public shell at /steprace that the StepRace
// Android app embeds (authenticated by its own scoped StepToken through
// lib/steps-api — never by the Aerie session store). This file is only the thin
// loader/sign-in shell; the game UI lives in pages/steprace/*.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { PageHeader, PageLoader } from '../components/ui';
import { bridgeToken, nativeBridge, stepsApi, StepsApiError, type StepRaceData, type StepSummary } from '../lib/steps-api';
import { GameShell } from './steprace/Shell';

// ---------------- page ----------------

export default function StepRace({ standalone = false }: { standalone?: boolean }) {
  const [params] = useSearchParams();
  const embed = standalone && params.get('embed') === '1';
  const tokenMode = !!bridgeToken();
  const [summary, setSummary] = useState<StepSummary | null>(null);
  const [race, setRace] = useState<StepRaceData | null>(null);
  const [month, setMonth] = useState<string | null>(null); // null = current
  const [raceLoading, setRaceLoading] = useState(false);
  const [raceFailed, setRaceFailed] = useState(false); // the picked month could not be loaded
  const [problem, setProblem] = useState<'signin' | 'error' | null>(null);
  const [refreshKey, setRefreshKey] = useState(0); // bumps after every successful reload so the game layer refreshes with it
  const monthRef = useRef(month);
  monthRef.current = month;

  const refresh = useCallback(async (showRaceSpinner = false) => {
    const wanted = monthRef.current;
    if (showRaceSpinner) { setRaceLoading(true); setRaceFailed(false); }
    try {
      const [nextSummary, nextRace] = await Promise.all([stepsApi.summary(), stepsApi.race(wanted || undefined)]);
      if (wanted !== monthRef.current) return; // a newer month was picked meanwhile
      setSummary(nextSummary); setRace(nextRace); setProblem(null); setRaceFailed(false); setRefreshKey(key => key + 1);
    } catch (error) {
      if (wanted !== monthRef.current) return;
      if (showRaceSpinner) setRaceFailed(true);
      if (error instanceof StepsApiError && error.status === 401) setProblem('signin');
      else setProblem(current => current || 'error');
    } finally { if (wanted === monthRef.current) setRaceLoading(false); }
  }, []);

  useEffect(() => { void refresh(true); }, [month, refresh]);
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') void refresh(); };
    const timer = window.setInterval(onVisible, 60_000);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('online', onVisible);
    // The Android app calls this when a background/manual sync has uploaded.
    window.__stepRaceSynced = () => { void refresh(); };
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('online', onVisible);
      delete window.__stepRaceSynced;
    };
  }, [refresh]);

  const body = problem === 'signin' ? (
    <div className="card p-6 text-center max-w-sm mx-auto mt-10">
      <div className="w-12 h-12 mx-auto rounded-2xl bg-brand-500/15 border border-brand-500/20 grid place-items-center text-brand-300"><Icon.Steps size={24} /></div>
      {tokenMode ? <>
        <h2 className="mt-3 font-semibold text-white">This phone was disconnected</h2>
        <p className="text-sm text-slate-400 mt-1">Its StepRace access was removed or the account is disabled. Sign in again to reconnect.</p>
        <button type="button" className="btn-primary mt-4" onClick={() => nativeBridge()?.logout?.()}>Sign in again</button>
      </> : <>
        <h2 className="mt-3 font-semibold text-white">Sign in to see the race</h2>
        <p className="text-sm text-slate-400 mt-1">StepRace uses your family’s Aerie accounts.</p>
        <a href="/steps" className="btn-primary mt-4 inline-flex">Sign in to Aerie</a>
      </>}
    </div>
  ) : !summary || !race ? (
    problem === 'error'
      ? <div className="card p-6 text-center max-w-sm mx-auto mt-10"><p className="text-sm text-slate-300">Couldn’t load the steps right now.</p>
        <button type="button" className="btn-secondary mt-3" onClick={() => void refresh()}>Try again</button></div>
      : <div className="py-16 grid place-items-center"><PageLoader /></div>
  ) : null;

  if (summary && race && problem !== 'signin') {
    return <GameShell summary={summary} race={race} month={month} raceLoading={raceLoading} raceFailed={raceFailed} refreshKey={refreshKey} standalone={standalone} embed={embed} tokenMode={tokenMode}
      onMonth={setMonth} onRetryRace={() => void refresh(true)} onRefresh={() => void refresh()} />;
  }
  if (!standalone) {
    return (
      <div className="animate-fade-in max-w-5xl">
        <PageHeader title="Steps" subtitle="Everyone’s steps, and this month’s family race." icon={<NavIcon.Steps size={26} />} />
        {body}
      </div>
    );
  }
  return (
    <div className="h-full overflow-y-auto bg-ink-950 text-slate-200">
      <main className="mx-auto w-full max-w-5xl px-4 pb-10" style={{ paddingTop: 'calc(var(--aerie-safe-top) + 1rem)', paddingBottom: 'calc(var(--aerie-safe-bottom) + 2.5rem)' }}>
        {!embed && (
          <header className="flex items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-ink-700 grid place-items-center text-brand-500"><Icon.Steps size={19} /></div>
              <h1 className="text-lg font-bold text-white tracking-tight">StepRace</h1>
            </div>
            <a href="/" className="text-xs text-slate-400 hover:text-white">Open Aerie</a>
          </header>
        )}
        {body}
      </main>
    </div>
  );
}
