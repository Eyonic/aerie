// Quests tab: Daily · Weekly · Fitness (plan + guided workout) · Badges.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GameIcon, GenderIcon } from './GameIcon';
import { Icon } from '../../lib/icons';
import { cx } from '../../lib/utils';
import { friendlyError, gameApi, isMissing, type Achievement, type Exercise, type Quest, type Quests } from '../../lib/steprace-api';
import { formatClock, questCard, resetsIn, sortQuests } from '../../lib/steprace-game';
import { exercisePose, type Pose } from '../../lib/steprace-cosmetics';
import { haptic, useFx } from '../../lib/steprace-fx';
import { Bar, Empty, FullScreen, LoadError, NeedsUpdate, Segmented, Sheet, Skeleton, useGame } from './ui';

type QuestTab = 'daily' | 'weekly' | 'fitness' | 'badges';

// ---- exercise illustration ----
const POSES: Record<Pose, { anim: string; lines: string[]; head: [number, number]; ground?: boolean; extra?: string }> = {
  generic: { anim: 'sr-bob', head: [32, 12], lines: ['M32 18V40', 'M32 24 22 34', 'M32 24 42 34', 'M32 40 24 58', 'M32 40 40 58'] },
  squat: { anim: 'sr-squat', head: [30, 16], lines: ['M30 22 28 40', 'M29 27H46', 'M28 40 42 44 38 58', 'M28 40 38 46 32 58'] },
  pushup: { anim: 'sr-press', head: [12, 33], ground: true, lines: ['M17 35 52 47', 'M23 37V53', 'M52 47 60 53'] },
  plank: { anim: 'sr-pulse', head: [12, 35], ground: true, lines: ['M17 37 52 47', 'M23 39V52H33', 'M52 47 60 53'] },
  lunge: { anim: 'sr-squat', head: [30, 12], lines: ['M30 18V38', 'M30 24 24 32 30 36', 'M30 38 44 44V58', 'M30 38 20 50 10 56'] },
  calf: { anim: 'sr-hop', head: [32, 10], ground: true, lines: ['M32 16V38', 'M32 22 25 33', 'M32 22 39 33', 'M32 38 29 53', 'M32 38 35 53'] },
  stairs: { anim: 'sr-hop', head: [26, 10], extra: 'M34 58H44V50H54V42H62', lines: ['M26 16V36', 'M26 22 18 30', 'M26 22 35 28', 'M26 36 22 56', 'M26 36 38 40 38 50'] },
  stretch: { anim: 'sr-reach', head: [32, 14], lines: ['M32 20V40', 'M32 24 24 8', 'M32 24 42 9', 'M32 40 25 58', 'M32 40 39 58'] },
  jump: { anim: 'sr-hop', head: [32, 12], ground: true, lines: ['M32 18V38', 'M32 23 18 14', 'M32 23 46 14', 'M32 38 20 52', 'M32 38 44 52'] },
};
export function ExerciseFigure({ code, className, still }: { code: string; className?: string; still?: boolean }) {
  const pose = POSES[exercisePose(code)] || POSES.generic;
  return (
    <svg viewBox="0 0 64 64" className={cx('overflow-visible', className)} fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-pose={exercisePose(code)}>
      {pose.ground && <path d="M4 56H60" strokeWidth="2" opacity="0.3" />}
      {pose.extra && <path d={pose.extra} strokeWidth="2.5" opacity="0.4" />}
      <g className={still ? undefined : pose.anim} style={{ transformBox: 'fill-box' }}>
        <circle cx={pose.head[0]} cy={pose.head[1]} r="5.5" fill="currentColor" stroke="none" />
        {pose.lines.map(line => <path key={line} d={line} />)}
      </g>
    </svg>
  );
}
const volume = (exercise: Exercise) => `${exercise.sets > 1 ? `${exercise.sets} × ` : ''}${exercise.seconds ? formatClock(exercise.seconds) : `${exercise.reps ?? '–'} reps`}`;

// ---- self-report counters ----
function RepCounter({ quest, onDone, onClose }: { quest: Quest; onDone: (amount: number) => Promise<void>; onClose: () => void }) {
  const [count, setCount] = useState(Math.min(quest.progress, quest.target));
  const [busy, setBusy] = useState(false);
  const full = count >= quest.target;
  return (
    <Sheet title={quest.title} onClose={onClose}>
      <p className="text-sm text-slate-400">{quest.description}</p>
      <button type="button" aria-label={`Count one rep. ${count} of ${quest.target} done`} disabled={full}
        onClick={() => { setCount(current => Math.min(quest.target, current + 1)); haptic(count + 1 >= quest.target ? 60 : 10); }}
        className="sr-press-fx mt-4 mx-auto w-44 h-44 rounded-full grid place-items-center bg-brand-500 border-4 border-ink-600 outline-none focus-visible:ring-4 focus-visible:ring-white disabled:bg-accent-green">
        <span className="text-center"><span className="block text-5xl font-black text-ink-950 tabular-nums">{count}</span><span className="block text-xs font-semibold text-ink-950">of {quest.target} · tap per rep</span></span>
      </button>
      <div className="mt-3 flex justify-center gap-2">
        <button type="button" className="btn-ghost text-sm" onClick={() => setCount(current => Math.max(0, current - 1))} disabled={count <= 0}>−1</button>
        <button type="button" className="btn-ghost text-sm" onClick={() => setCount(quest.target)} disabled={full}>I did them all</button>
      </div>
      <button type="button" className="btn-primary w-full justify-center mt-4" disabled={busy || count <= quest.progress}
        onClick={async () => { setBusy(true); await onDone(count); setBusy(false); }}>{busy ? 'Saving…' : full ? 'Complete quest' : 'Save progress'}</button>
    </Sheet>
  );
}

function useCountdown(seconds: number, running: boolean, onEnd: () => void, resetKey = '') {
  const [left, setLeft] = useState(seconds);
  const end = useRef(onEnd); end.current = onEnd;
  const leftRef = useRef(seconds);
  useEffect(() => { setLeft(seconds); leftRef.current = seconds; }, [seconds, resetKey]);
  useEffect(() => {
    if (!running) return;
    // Wall-clock based so a throttled background tab cannot stretch the timer.
    const until = Date.now() + leftRef.current * 1000;
    const timer = window.setInterval(() => {
      const next = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      leftRef.current = next; setLeft(next);
      if (next <= 0) { window.clearInterval(timer); end.current(); }
    }, 250);
    return () => window.clearInterval(timer);
  }, [running, seconds, resetKey]);
  return left;
}

function TimerSheet({ quest, onDone, onClose }: { quest: Quest; onDone: (amount: number) => Promise<void>; onClose: () => void }) {
  const total = Math.max(1, quest.target - Math.min(quest.progress, quest.target - 1));
  const [running, setRunning] = useState(false);
  const [finished, setFinished] = useState(false);
  const [busy, setBusy] = useState(false);
  const left = useCountdown(total, running, () => { setRunning(false); setFinished(true); haptic(120); });
  useScreenOn(running);
  return (
    <Sheet title={quest.title} onClose={onClose}>
      <p className="text-sm text-slate-400">{quest.description}</p>
      <div className="mt-4 mx-auto w-44 h-44 rounded-full grid place-items-center border-4 border-brand-500 bg-ink-900" role="timer" aria-label={`${left} seconds left`}>
        <span className="text-5xl font-black text-white tabular-nums">{formatClock(left)}</span>
      </div>
      {finished
        ? <button type="button" className="btn-primary w-full justify-center mt-5" disabled={busy} onClick={async () => { setBusy(true); await onDone(quest.target); setBusy(false); }}>{busy ? 'Saving…' : 'Complete quest'}</button>
        : <button type="button" className="btn-primary w-full justify-center mt-5" onClick={() => { setRunning(current => !current); haptic(15); }}>{running ? 'Pause' : left < total ? 'Resume' : 'Start timer'}</button>}
    </Sheet>
  );
}

// ---- quest card ----
function QuestCardView({ quest, onChange }: { quest: Quest; onChange: (quest: Quest) => void }) {
  const game = useGame();
  const fx = useFx();
  const card = questCard(quest);
  const [busy, setBusy] = useState(false);
  const [counter, setCounter] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const complete = async (amount?: number) => {
    setBusy(true);
    try { const next = await gameApi.completeQuest(quest.id, amount); onChange(next); setCounter(false); haptic(25); if (next.status === 'completed') { fx.toast('Quest complete — claim your reward!', 'ok'); void game.refreshMe(); } }
    catch (error) { fx.toast(friendlyError(error, 'Couldn’t save that. Try again.'), 'error'); }
    setBusy(false);
  };
  const claim = async () => {
    setBusy(true);
    try { const result = await gameApi.claimQuest(quest.id); onChange(result.quest); game.setMe(result.me); fx.reward({ ...result.reward, levelUp: result.levelUp }, button.current); }
    catch (error) { fx.toast(friendlyError(error, 'Couldn’t claim that. Try again.'), 'error'); }
    setBusy(false);
  };
  return (
    <li className={cx('card p-3.5 flex gap-3', card.action === 'claim' && '!border-accent-amber/60')}>
      <span className={cx('w-11 h-11 shrink-0 rounded-2xl bg-white/[0.06] grid place-items-center text-2xl', card.claimed && 'opacity-60')} aria-hidden="true"><GameIcon name={card.claimed ? 'check' : quest.icon || 'star'} size={44} /></span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <h3 className={cx('flex-1 min-w-0 font-semibold text-[15px] leading-snug break-words', card.claimed ? 'text-slate-400' : 'text-white')}>{quest.title}</h3>
          {quest.ai === true && <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-ink-700 border border-ink-500 text-[10px] font-bold text-slate-300 whitespace-nowrap"><GameIcon name="✨" /> AI quest</span>}
        </div>
        {quest.description && <p className="text-xs text-slate-400 mt-0.5 break-words">{quest.description}</p>}
        <Bar fraction={card.fraction} tone={card.done ? 'green' : 'brand'} className={cx('mt-2', card.claimed && 'opacity-60')} label={`${quest.title} progress`} />
        <div className="mt-2 flex items-center gap-2 flex-wrap">
          <span className="text-[11px] text-slate-400 tabular-nums mr-auto">{card.progressLabel}</span>
          <span className="text-[11px] font-bold text-brand-300 bg-ink-700 px-1.5 py-0.5 rounded-md tabular-nums">+{quest.xp} XP</span>
          <span className="text-[11px] font-bold text-accent-amber bg-ink-700 px-1.5 py-0.5 rounded-md tabular-nums">+{quest.coins} <GameIcon name="🪙" /></span>
        </div>
        {card.action !== 'none' && (
          <button ref={button} type="button" disabled={busy} onClick={card.action === 'claim' ? claim : card.action === 'complete' ? () => complete() : () => setCounter(true)}
            className={cx('mt-2.5 w-full justify-center sr-press-fx', card.action === 'claim' ? 'btn-primary font-bold' : 'btn-secondary')}>
            {busy ? 'Working…' : card.action === 'claim' ? 'Claim reward' : card.action === 'timer' ? `Start ${formatClock(quest.target)} timer` : card.action === 'count' ? 'Count my reps' : 'Mark as done'}
          </button>
        )}
      </div>
      {counter && card.action === 'count' && <RepCounter quest={quest} onDone={complete} onClose={() => setCounter(false)} />}
      {counter && card.action === 'timer' && <TimerSheet quest={quest} onDone={complete} onClose={() => setCounter(false)} />}
    </li>
  );
}

function QuestList({ quests, onChange, reset, emptyText }: { quests: Quest[]; onChange: (quest: Quest) => void; reset?: string; emptyText: string }) {
  if (!quests.length) return <Empty icon="🧭" title="No quests right now" text={emptyText} />;
  return <>
    {reset && <p className="text-[11px] text-slate-500 mb-2 text-right">New quests in {reset}</p>}
    <ul className="grid gap-2.5 md:grid-cols-2">{sortQuests(quests).map(quest => <QuestCardView key={quest.id} quest={quest} onChange={onChange} />)}</ul>
  </>;
}

/** Keeps the phone's screen on while an exercise clock runs (ignored where the browser cannot do it). */
function useScreenOn(on: boolean) {
  useEffect(() => {
    if (!on || !navigator.wakeLock) return;
    let lock: WakeLockSentinel | null = null, over = false;
    const hold = () => { if (document.visibilityState === 'visible') navigator.wakeLock.request('screen').then(next => { if (over) void next.release(); else lock = next; }).catch(() => undefined); };
    hold();
    document.addEventListener('visibilitychange', hold); // the system drops the lock when the page is hidden
    return () => { over = true; document.removeEventListener('visibilitychange', hold); void lock?.release().catch(() => undefined); };
  }, [on]);
}

// ---- guided workout ----
type Phase = { kind: 'work' | 'rest'; exercise: number; set: number };
const REST_SECONDS = 20;
function Workout({ exercises, title, onClose }: { exercises: Exercise[]; title: string; onClose: (finished: boolean) => void }) {
  const fx = useFx();
  const [phase, setPhase] = useState<Phase>({ kind: 'work', exercise: 0, set: 1 });
  const [running, setRunning] = useState(false);
  const [finished, setFinished] = useState(false);
  const exercise = exercises[phase.exercise];
  useScreenOn(!finished);
  const phaseRef = useRef(phase); phaseRef.current = phase;
  const next = useCallback(() => {
    haptic(80);
    const current = phaseRef.current, now = exercises[current.exercise];
    if (current.kind === 'work') {
      if (current.set >= now.sets && current.exercise >= exercises.length - 1) { setRunning(false); setFinished(true); return; }
      setPhase({ kind: 'rest', exercise: current.exercise, set: current.set }); setRunning(true);
      return;
    }
    const upcomingPhase: Phase = current.set < now.sets ? { kind: 'work', exercise: current.exercise, set: current.set + 1 } : { kind: 'work', exercise: current.exercise + 1, set: 1 };
    setPhase(upcomingPhase); setRunning(!!exercises[upcomingPhase.exercise]?.seconds); // timed sets start themselves after a rest
  }, [exercises]);
  useEffect(() => { if (finished) fx.confetti(); }, [finished, fx]);
  const timed = phase.kind === 'rest' ? REST_SECONDS : exercise?.seconds || 0;
  const left = useCountdown(timed, running && timed > 0 && !finished, next, `${phase.kind}-${phase.exercise}-${phase.set}`);
  if (!exercise) return null;
  const upcoming = phase.kind === 'rest' ? (phase.set < exercise.sets ? exercise : exercises[phase.exercise + 1]) : null;
  const done = exercises.slice(0, phase.exercise).reduce((sum, item) => sum + item.sets, 0) + phase.set - (phase.kind === 'work' ? 1 : 0);
  const totalSets = exercises.reduce((sum, item) => sum + item.sets, 0);
  return (
    <FullScreen label={`${title} workout`} onClose={() => onClose(finished)} className="!bg-ink-950">
      <div className="h-full flex flex-col max-w-md mx-auto px-5" style={{ paddingTop: 'calc(var(--aerie-safe-top, 0px) + 0.75rem)', paddingBottom: 'calc(var(--aerie-safe-bottom, 0px) + 1rem)' }}>
        <div className="flex items-center gap-3">
          <button type="button" aria-label="Close workout" className="w-10 h-10 grid place-items-center rounded-full bg-white/[0.07] text-lg" onClick={() => onClose(finished)}>✕</button>
          <Bar fraction={finished ? 1 : done / Math.max(1, totalSets)} className="flex-1" tone="green" label="Workout progress" />
          <span className="text-xs text-slate-400 tabular-nums">{Math.min(phase.exercise + 1, exercises.length)}/{exercises.length}</span>
        </div>
        {finished ? (
          <div className="flex-1 grid place-items-center text-center">
            <div className="sr-pop"><div className="text-7xl" aria-hidden="true"><GameIcon name="trophy" size={80} /></div><h2 className="mt-3 text-2xl font-black">Workout complete!</h2><p className="mt-1 text-sm text-slate-400">Great job. Now mark your fitness quests as done to collect the rewards.</p>
              <button type="button" className="btn-primary mt-6 px-8" onClick={() => onClose(true)}>Finish</button></div>
          </div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col items-center justify-center text-center" aria-live="polite">
            <p className={cx('text-xs font-bold', phase.kind === 'rest' ? 'text-accent-green' : 'text-brand-400')}>{phase.kind === 'rest' ? 'Rest' : `Set ${phase.set} of ${exercise.sets}`}</p>
            <h2 className="mt-1 text-2xl font-black break-words max-w-full">{phase.kind === 'rest' ? `Next: ${upcoming?.name || 'done'}` : exercise.name}</h2>
            <ExerciseFigure key={`${phase.kind}-${phase.exercise}`} code={phase.kind === 'rest' ? upcoming?.code || '' : exercise.code} still={phase.kind === 'rest'} className={cx('w-40 h-40 mt-3', phase.kind === 'rest' ? 'text-slate-500' : 'text-brand-500')} />
            {timed > 0
              ? <div className="mt-2 text-6xl font-black tabular-nums" role="timer" aria-label={`${left} seconds left`}>{formatClock(left)}</div>
              : <div className="mt-2 text-5xl font-black tabular-nums">{exercise.reps ?? '–'} <span className="text-xl font-bold text-slate-400">reps</span></div>}
            {phase.kind === 'work' && exercise.tip && <p className="mt-3 text-sm text-slate-300 max-w-xs break-words"><GameIcon name="💡" /> {exercise.tip}</p>}
          </div>
        )}
        {!finished && (
          <div className="grid gap-2">
            {timed > 0 && phase.kind === 'work' && <button type="button" className="btn-primary w-full justify-center !py-3.5 text-base" onClick={() => { setRunning(current => !current); haptic(15); }}>{running ? 'Pause' : left < timed ? 'Resume' : 'Start'}</button>}
            {timed === 0 && <button type="button" className="btn-primary w-full justify-center !py-3.5 text-base" onClick={next}>Done — next</button>}
            {(phase.kind === 'rest' || timed > 0) && <button type="button" className="btn-ghost w-full justify-center" onClick={next}>{phase.kind === 'rest' ? 'Skip rest' : 'Skip'}</button>}
          </div>
        )}
      </div>
    </FullScreen>
  );
}

function FitnessPanel({ data, onChange }: { data: Quests['fitness']; onChange: (quest: Quest) => void }) {
  const game = useGame();
  const fx = useFx();
  const [workout, setWorkout] = useState(false);
  const plan = data.plan;
  const profile = game.me?.profile;
  const tier = profile?.tier || plan?.tier, sex = profile?.sex || plan?.sex;
  const exercises = plan?.exercises || [];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="flex items-center gap-2 flex-wrap">
        <button type="button" onClick={() => game.openProfile('profile')} aria-label="Edit fitness level and profile" className="tap inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-ink-700 border border-edge text-xs font-bold text-white capitalize sr-press-fx"><GameIcon name="💪" /> {tier || 'Pick a level'} ✎</button>
        <button type="button" onClick={() => game.openProfile('profile')} aria-label="Edit sex and profile" className="tap inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-ink-700 border border-edge text-xs font-bold text-white capitalize sr-press-fx"><GenderIcon sex={sex} /> {sex || 'Not set'} ✎</button>
      </div>
      <section className="card p-4" aria-label="Today’s plan">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0"><h2 className="font-bold text-white break-words">{plan?.title || 'Today’s plan'}</h2>
            {plan?.source === 'ai' && <p className="text-xs text-slate-300 mt-0.5"><GameIcon name="✨" /> Today’s plan was written by AI — no equipment needed</p>}</div>
          {!!plan?.minutes && <span className="shrink-0 text-xs font-semibold text-slate-300 bg-white/[0.06] px-2 py-1 rounded tabular-nums">≈ {plan.minutes} min</span>}
        </div>
        {exercises.length === 0 ? <p className="text-sm text-slate-400 mt-3">No plan for today yet. Set your fitness level to get one.</p> : <>
          <ol className="mt-3 grid gap-2">
            {exercises.map((exercise, index) => (
              <li key={`${exercise.code}-${index}`} className="flex items-center gap-3 rounded-2xl bg-white/[0.03] border border-white/[0.06] p-2.5">
                <GameIcon name={exercise.icon || ({ squat: 'leg', pushup: 'arm', lunge: 'walk', plank: 'meditate', calf: 'foot', stairs: 'stairs', stretch: 'stretch', jump: 'star', generic: 'stretch' }[exercisePose(exercise.code)])} size={48} />
                <div className="min-w-0 flex-1"><div className="flex items-baseline justify-between gap-2"><h3 className="font-semibold text-white text-sm break-words min-w-0">{exercise.name || 'Exercise'}</h3><span className="text-xs font-bold text-brand-200 tabular-nums shrink-0">{volume(exercise)}</span></div>
                  {exercise.tip && <p className="text-xs text-slate-400 mt-0.5 break-words">{exercise.tip}</p>}</div>
              </li>
            ))}
          </ol>
          <button type="button" className="btn-primary w-full justify-center mt-3 !py-3 sr-press-fx" onClick={() => { setWorkout(true); haptic(20); }}><Icon.Play size={20} aria-hidden="true" /> Start workout</button>
        </>}
      </section>
      <section aria-label="Fitness quests"><h2 className="text-sm font-bold text-white mb-2">Fitness quests</h2><QuestList quests={data.quests || []} onChange={onChange} emptyText="Fitness quests appear once your plan is ready." /></section>
      {workout && <Workout exercises={exercises} title={plan?.title || 'Workout'} onClose={finished => { setWorkout(false); if (finished) fx.toast('Nice work! Mark your fitness quests as done.', 'ok'); }} />}
    </div>
  );
}

const TIER_STYLE = { bronze: 'border-brand-500', silver: 'border-slate-400', gold: 'border-accent-amber' } as const;
function Badges() {
  const [list, setList] = useState<Achievement[] | null | 'error' | 'missing'>(null);
  const load = useCallback(() => { setList(null); gameApi.achievements().then(setList).catch(error => setList(isMissing(error) ? 'missing' : 'error')); }, []);
  useEffect(load, [load]);
  if (list === null) return <div className="grid grid-cols-3 gap-2">{Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="h-28" />)}</div>;
  if (list === 'missing') return <NeedsUpdate what="Badges" />;
  if (list === 'error') return <LoadError onRetry={load} />;
  if (!list.length) return <Empty icon="🏅" title="No badges yet" text="Keep walking — they’ll show up here." />;
  const unlocked = list.filter(item => item.unlockedAt).length;
  return <>
    <p className="text-xs text-slate-400 mb-2 tabular-nums">{unlocked} of {list.length} unlocked</p>
    <ul className="grid grid-cols-2 sm:grid-cols-3 gap-2">
      {[...list].sort((a, b) => Number(!!b.unlockedAt) - Number(!!a.unlockedAt)).map(item => (
        <li key={item.code} className={cx('rounded-2xl border p-3 text-center bg-ink-850 min-w-0', item.unlockedAt ? TIER_STYLE[item.tier] || TIER_STYLE.bronze : 'border-ink-600')}>
          <div className={cx('text-3xl', !item.unlockedAt && 'grayscale opacity-60')} aria-hidden="true"><GameIcon name={item.icon || 'medal'} size={48} /></div>
          <h3 className="mt-1 text-xs font-bold text-white break-words">{item.title}</h3>
          <p className="text-[11px] text-slate-400 break-words">{item.description}</p>
          {item.unlockedAt ? <p className="mt-1 text-[11px] font-bold text-accent-green">Unlocked</p>
            : <><Bar fraction={item.progress / Math.max(1, item.target)} className="mt-2 !h-1.5" label={`${item.title} progress`} /><p className="mt-1 text-[10px] text-slate-500 tabular-nums">{Math.min(item.progress, item.target).toLocaleString('en-US')} / {item.target.toLocaleString('en-US')}</p></>}
        </li>
      ))}
    </ul>
  </>;
}

export function QuestsTab() {
  const game = useGame();
  const [tab, setTab] = useState<QuestTab>('daily');
  const [data, setData] = useState<Quests | null | 'error' | 'missing'>(null);
  const changes = useRef(0); // an answer asked for before a claim must not bring the old card back
  const load = useCallback(() => {
    const seen = ++changes.current;
    gameApi.quests().then(next => { if (seen === changes.current) setData(next); })
      .catch(error => { if (seen === changes.current) setData(current => (current && typeof current !== 'string' ? current : isMissing(error) ? 'missing' : 'error')); });
  }, []);
  useEffect(load, [load, game.summary]); // new steps, or a new day: progress and quests follow without leaving the tab
  if (game.v2 === false || data === 'missing') return <NeedsUpdate what="Quests" />;
  const patch = (quest: Quest) => { changes.current += 1; setData(current => {
    if (!current || typeof current === 'string') return current;
    const swap = (list: Quest[]) => (list || []).map(item => (item.id === quest.id ? quest : item));
    return { ...current, daily: swap(current.daily), weekly: swap(current.weekly), fitness: { ...current.fitness, quests: swap(current.fitness?.quests) } };
  }); };
  const ready = data && typeof data !== 'string' ? data : null;
  const claimable = (list: Quest[] | undefined) => (list || []).filter(quest => quest.status === 'completed').length;
  return (
    <div>
      <Segmented label="Quest type" value={tab} onChange={setTab} className="mb-3" options={[
        { key: 'daily', label: 'Daily', badge: claimable(ready?.daily) }, { key: 'weekly', label: 'Weekly', badge: claimable(ready?.weekly) },
        { key: 'fitness', label: 'Fitness', badge: claimable(ready?.fitness?.quests) }, { key: 'badges', label: 'Badges' }]} />
      <div key={tab} className="sr-rise">
        {tab === 'badges' ? <Badges />
          : data === 'error' ? <LoadError onRetry={() => { setData(null); load(); }} />
            : !ready ? <div className="grid gap-2.5"><Skeleton className="h-28" /><Skeleton className="h-28" /><Skeleton className="h-28" /></div>
              : tab === 'daily' ? <QuestList quests={ready.daily || []} onChange={patch} reset={resetsIn(ready.resetsAt?.daily)} emptyText="Fresh quests arrive every morning." />
                : tab === 'weekly' ? <QuestList quests={ready.weekly || []} onChange={patch} reset={resetsIn(ready.resetsAt?.weekly)} emptyText="Weekly quests start every Monday." />
                  : <FitnessPanel data={ready.fitness || { plan: { title: '', tier: null, sex: null, minutes: 0, exercises: [] }, quests: [] }} onChange={patch} />}
      </div>
    </div>
  );
}
