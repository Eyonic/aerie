// Home tab: today's goal ring, stat tiles, hourly + history charts, streak and
// bests, the daily chest, and the family leaderboard.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GameIcon, IconText } from './GameIcon';
import { Icon } from '../../lib/icons';
import { cx } from '../../lib/utils';
import { TONE } from '../../lib/tones';
import type { SummaryUser } from '../../lib/steps-api';
import { friendlyError, gameApi, isMissing, type GameUserExtras, type History, type HistoryRange, type ShopItem } from '../../lib/steprace-api';
import { racing, DAILY_GOAL, dayLabel, formatSteps, monthLabel, shortDayLabel, syncedAgo } from '../../lib/steprace';
import { approx, formatDistance, padHistoryDays } from '../../lib/steprace-game';
import { CountUp, haptic, useFx } from '../../lib/steprace-fx';
import { BarChart, type ChartBar } from './Charts';
import { Bar, GameAvatar, Segmented, Skeleton, useGame } from './ui';

type Metric = 'today' | 'week' | 'month';
type BoardUser = SummaryUser & GameUserExtras;

function BigRing({ steps, goal, protectedStreak }: { steps: number; goal: number; protectedStreak?: boolean }) {
  const size = 232, stroke = 16, radius = (size - stroke) / 2, around = 2 * Math.PI * radius;
  const [drawn, setDrawn] = useState(0);
  const fraction = Math.min(1, steps / Math.max(1, goal));
  useEffect(() => { const frame = requestAnimationFrame(() => setDrawn(fraction)); return () => cancelAnimationFrame(frame); }, [fraction]);
  const done = steps >= goal, left = Math.max(0, goal - steps);
  return (
    <div className="relative mx-auto grid place-items-center w-full max-w-[232px] aspect-square" role="img" aria-label={`${formatSteps(steps)} of ${formatSteps(goal)} steps today, ${Math.round(fraction * 100)} percent`}>
      <svg viewBox={`0 0 ${size} ${size}`} className="absolute inset-0 w-full h-full -rotate-90" aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" className="stroke-ink-600" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={done ? TONE.done : TONE.clay} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${around * drawn} ${around}`}
          className="transition-[stroke-dasharray] duration-[1200ms] ease-out motion-reduce:transition-none" />
      </svg>
      <div className="relative text-center px-6" aria-hidden="true">
        <div className="text-[11px] font-semibold text-slate-400">Today</div>
        <CountUp value={steps} className="block text-[44px] leading-none font-black text-white tabular-nums tracking-tight" />
        <div className="mt-1 text-sm text-slate-400 tabular-nums">of {formatSteps(goal)} steps</div>
        <div className={cx('mt-2 inline-block px-2.5 py-1 rounded text-xs font-bold', done ? 'bg-accent-green/15 text-accent-green' : 'bg-ink-700 text-slate-300')}>{done ? <>Goal reached <GameIcon name="party" /></> : protectedStreak ? 'Your pace, your day' : `${formatSteps(left)} to go`}</div>
      </div>
    </div>
  );
}

const Tile = ({ icon, label, value }: { icon: string; label: string; value: string }) => (
  <div className="rounded-2xl bg-white/[0.04] border border-white/[0.06] px-2 py-3 text-center min-w-0">
    <div className="text-xl" aria-hidden="true"><GameIcon name={icon} size={22} /></div>
    <div className="mt-0.5 text-[15px] font-bold text-white tabular-nums truncate">{value}</div>
    <div className="text-[11px] text-slate-400 truncate">{label}</div>
  </div>
);

const weekdayShort = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }).slice(0, 2);
export function historyBars(history: History, today: string, weekStart?: string): ChartBar[] {
  if (history.range === 'year') return (history.months || []).map(month => ({ key: month.month, label: monthLabel(month.month).slice(0, 1), value: month.steps, title: monthLabel(month.month), current: month.month === today.slice(0, 7) }));
  return padHistoryDays(history.range === 'month' ? 'month' : 'week', history.days || [], today, weekStart).map(day => ({
    key: day.day, value: day.steps, met: day.goalMet, current: day.day === today, title: day.future ? `${dayLabel(day.day)} · still to come` : dayLabel(day.day),
    label: history.range === 'week' ? weekdayShort(day.day) : String(Number(day.day.slice(8))),
    detail: [day.distanceM ? approx(formatDistance(day.distanceM), day.estimated ?? history.estimated) : '', day.calories ? approx(`${formatSteps(day.calories)} kcal`, day.estimated ?? history.estimated) : '', day.activeMin ? `${day.activeMin} active min` : ''].filter(Boolean).join(' · '),
  }));
}

function HistoryCard({ week, today, weekStart }: { week: History | null; today: string; weekStart?: string }) {
  const [range, setRange] = useState<HistoryRange>('week');
  const [data, setData] = useState<Partial<Record<HistoryRange, History | 'error'>>>({});
  useEffect(() => { if (week) setData(current => ({ ...current, week })); }, [week]);
  const load = useCallback((wanted: HistoryRange) => {
    gameApi.history(wanted).then(result => setData(current => ({ ...current, [wanted]: result }))).catch(() => setData(current => ({ ...current, [wanted]: 'error' })));
  }, []);
  useEffect(() => { if (!data[range]) load(range); }, [range, data, load]);
  const shown = data[range];
  return (
    <section className="card p-4" aria-label="Step history">
      <div className="flex items-center justify-between gap-3 mb-2">
        <h2 className="text-sm font-bold text-white">History</h2>
        <Segmented label="History range" value={range} onChange={setRange} className="w-[13.5rem] max-w-full" options={[{ key: 'week', label: 'Week' }, { key: 'month', label: 'Month' }, { key: 'year', label: 'Year' }]} />
      </div>
      {!shown ? <Skeleton className="h-44" /> : shown === 'error'
        ? <div className="py-6 text-center text-sm text-slate-400">Couldn’t load this chart. <button type="button" className="text-brand-300 underline" onClick={() => { setData(current => ({ ...current, [range]: undefined })); }}>Retry</button></div>
        : <>
          <BarChart bars={historyBars(shown, today, weekStart)} goal={range === 'year' ? undefined : shown.goal} labelEvery={range === 'month' ? 5 : 1} ariaLabel={`Steps per ${range === 'year' ? 'month' : 'day'}, ${range}`} />
          <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
            <div className="min-w-0"><dt className="text-[11px] text-slate-500">Total</dt><dd className="text-sm font-bold text-white tabular-nums truncate">{formatSteps(shown.totals?.steps || 0)}</dd></div>
            <div className="min-w-0"><dt className="text-[11px] text-slate-500">Daily average</dt><dd className="text-sm font-bold text-white tabular-nums truncate">{formatSteps(shown.average || 0)}</dd></div>
            <div className="min-w-0"><dt className="text-[11px] text-slate-500">Distance</dt><dd className="text-sm font-bold text-white tabular-nums truncate">{approx(formatDistance(shown.totals?.distanceM || 0), shown.totals?.estimated ?? shown.estimated ?? shown.days.some(day => day.estimated))}</dd></div>
          </dl>
        </>}
    </section>
  );
}

function Chest() {
  const game = useGame();
  const fx = useFx();
  const [phase, setPhase] = useState<'idle' | 'opening' | 'open'>('idle');
  const [reward, setReward] = useState<{ coins: number; xp: number; item: ShopItem | null } | null>(null);
  const art = useRef<HTMLDivElement | null>(null);
  const me = game.me;
  if (!me) return null;
  const today = game.summary?.users.find(user => user.me)?.today || 0;
  const ready = me.chest.available && !me.chest.openedToday;
  const open = async () => {
    if (phase !== 'idle') return;
    setPhase('opening'); haptic(15);
    try {
      const [result] = await Promise.all([gameApi.openChest(), new Promise(resolve => setTimeout(resolve, 900))]); // let the shake play
      setReward(result.reward); setPhase('open'); game.setMe(result.me);
      fx.reward({ ...result.reward, levelUp: result.levelUp || null }, art.current);
    } catch (error) { setPhase('idle'); fx.toast(friendlyError(error, 'The chest is stuck. Try again.'), 'error'); void game.refreshMe(); }
  };
  const opened = phase === 'open' || (me.chest.openedToday && phase === 'idle');
  return (
    <section className={cx('card p-4 flex items-center gap-4 overflow-hidden', ready && phase === 'idle' && '!border-accent-amber/60')} aria-label="Daily chest">
      <div ref={art} className={cx('relative w-[72px] h-[72px] shrink-0', phase === 'opening' ? 'sr-shake' : ready && phase === 'idle' && 'sr-chest-wobble')} aria-hidden="true">
        {phase === 'open' && <span className="absolute inset-0 m-auto w-14 h-14 rounded-full bg-accent-amber/50 sr-burst" />}
        <GameIcon name={opened ? 'chestopen' : 'chest'} size={72} className={!ready && !opened ? 'grayscale opacity-60' : ''} />
        {!ready && !opened && <span className="absolute inset-0 grid place-items-center text-lg"><GameIcon name="🔒" /></span>}
      </div>
      <div className="min-w-0 flex-1">
        <h2 className="text-sm font-bold text-white">Daily chest</h2>
        {phase === 'open' && reward
          ? <p className="sr-pop mt-1 flex flex-wrap gap-1.5 text-xs font-bold">{reward.coins > 0 && <span className="px-2 py-1 rounded bg-ink-700 text-accent-amber">+{reward.coins} <GameIcon name="🪙" /></span>}{reward.xp > 0 && <span className="px-2 py-1 rounded bg-ink-700 text-brand-400">+{reward.xp} XP</span>}{reward.item && <span className="px-2 py-1 rounded bg-ink-700 text-white truncate max-w-full"><GameIcon name="🎁" /> {reward.item.name}</span>}</p>
          : opened ? <p className="text-xs text-slate-400 mt-0.5">Opened today. A new one waits tomorrow.</p>
            : ready ? <p className="text-xs text-accent-amber mt-0.5">You reached your goal — it’s yours!</p>
              : me.streak.protectedUntil ? <p className="text-xs text-slate-400 mt-0.5">A fresh chest each day.</p> : <><p className="text-xs text-slate-400 mt-0.5">{formatSteps(Math.max(0, me.profile.dailyGoal - today))} steps to unlock</p><Bar fraction={today / Math.max(1, me.profile.dailyGoal)} tone="amber" className="mt-2" label="Progress to unlocking the chest" /></>}
      </div>
      {ready && phase !== 'open' && <button type="button" className="btn-primary !px-4 shrink-0 sr-press-fx" disabled={phase === 'opening'} onClick={open}>{phase === 'opening' ? 'Opening…' : 'Open'}</button>}
    </section>
  );
}

function Leaderboard() {
  const game = useGame();
  const [metric, setMetric] = useState<Metric>('today');
  const all = (game.summary?.users || []) as BoardUser[];
  const users = useMemo(() => racing(all, user => user[metric]).sort((a, b) => b[metric] - a[metric] || a.displayName.localeCompare(b.displayName)), [all, metric]);
  const top = Math.max(1, ...users.map(user => user[metric]));
  const together = users.reduce((sum, user) => sum + user[metric], 0);
  return (
    <section aria-label="Family leaderboard">
      <div className="flex items-end justify-between gap-3 mb-2.5">
        <div className="min-w-0"><h2 className="text-sm font-bold text-white">Family leaderboard</h2><p className="text-[11px] text-slate-500 tabular-nums">Together {formatSteps(together)} steps</p></div>
        <Segmented label="Leaderboard period" value={metric} onChange={setMetric} className="w-[13.5rem] max-w-[60%]" options={[{ key: 'today', label: 'Today' }, { key: 'week', label: 'Week' }, { key: 'month', label: 'Month' }]} />
      </div>
      {users.length === 0 ? <p className="card p-5 text-sm text-slate-400 text-center">Nobody has walked yet {metric === 'today' ? 'today' : metric === 'week' ? 'this week' : 'this month'}.</p> : (
        <ol className="grid grid-cols-[minmax(0,1fr)] gap-2 md:grid-cols-2">
          {users.map((user, index) => (
            <li key={user.id} aria-current={user.me ? 'true' : undefined}>
              <button type="button" onClick={() => game.openPerson(user)} aria-label={`${user.displayName}, rank ${index + 1}, ${formatSteps(user[metric])} steps. Open profile`}
                className={cx('card w-full text-left p-3 flex items-center gap-3 sr-press-fx outline-none focus-visible:ring-2 focus-visible:ring-brand-400', user.me && '!border-brand-500')}>
                <span className={cx('w-5 text-center text-sm font-black tabular-nums shrink-0', index === 0 && user[metric] > 0 ? 'text-accent-amber' : 'text-slate-500')}>{index + 1}</span>
                <span className="relative shrink-0">
                  <GameAvatar user={user} frame={user.equipped?.frame} className="w-12 h-12" />
                  {user.level ? <span className="absolute -bottom-1 left-1/2 -translate-x-1/2 px-1.5 rounded bg-ink-950 border border-ink-500 text-[9px] font-bold text-brand-300 whitespace-nowrap">Lv {user.level}</span> : null}
                </span>
                <span className="min-w-0 flex-1 block">
                  <span className="flex items-center gap-1.5 min-w-0">
                    <span className="font-semibold text-white truncate">{user.displayName}</span>
                    {user.me && <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-brand-500 text-ink-950 shrink-0">You</span>}
                    {!!user.streak && user.streak > 1 && <span className="text-[11px] font-bold text-brand-300 shrink-0 tabular-nums" title={`${user.streak} day streak`}><GameIcon name="🔥" />{user.streak}</span>}
                    {user.today >= DAILY_GOAL && <span className="text-accent-green shrink-0" title="10,000 steps today"><Icon.Check size={14} /></span>}
                  </span>
                  <span className="flex items-baseline gap-1.5"><span className="text-xl leading-tight font-black text-white tabular-nums">{formatSteps(user[metric])}</span><span className="text-[11px] text-slate-500 truncate">{user.title || syncedAgo(user.lastSyncAt)}</span></span>
                  <span className="mt-1 block h-1.5 rounded-full bg-ink-600 overflow-hidden" aria-hidden="true"><span className="block h-full rounded-full bg-brand-500 transition-[width] duration-700 motion-reduce:transition-none" style={{ width: `${Math.max(user[metric] > 0 ? 3 : 0, (user[metric] / top) * 100)}%` }} /></span>
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function HomeTab({ refreshKey }: { refreshKey: number }) {
  const game = useGame();
  const { me, summary } = game;
  const [week, setWeek] = useState<History | null>(null);
  const [historyOff, setHistoryOff] = useState(false);
  useEffect(() => {
    if (!game.v2) return;
    let live = true;
    gameApi.history('week').then(result => { if (live) { setWeek(result); setHistoryOff(false); } }).catch(error => { if (live && isMissing(error)) setHistoryOff(true); });
    return () => { live = false; };
  }, [game.v2, refreshKey]);
  const mine = summary?.users.find(user => user.me);
  const steps = mine?.today || 0, goal = me?.profile.dailyGoal || DAILY_GOAL;
  const today = week?.days.find(day => day.day === summary?.today) || null;
  const estimated = today?.estimated ?? week?.estimated;
  const hours = week?.hoursToday && week.hoursToday.length === 24 ? week.hoursToday : null;
  const hourBars: ChartBar[] = (hours || []).map((value, hour) => ({ key: `h${hour}`, label: hour % 6 === 0 ? String(hour) : '', value, title: `${String(hour).padStart(2, '0')}:00 – ${String(hour + 1).padStart(2, '0')}:00`, current: hour === new Date().getHours() }));
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <section className="rounded-3xl border border-ink-600 bg-ink-850 p-4 pt-5" aria-label="Today">
        <BigRing steps={steps} goal={goal} protectedStreak={!!me?.streak.protectedUntil} />
        {game.v2 && !historyOff && (
          <div className="mt-4 grid grid-cols-3 gap-2">
            <Tile icon="📍" label="Distance" value={today ? approx(formatDistance(today.distanceM), estimated) : '–'} />
            <Tile icon="🔥" label="kcal burned" value={today ? approx(formatSteps(today.calories), estimated) : '–'} />
            <Tile icon="⏱️" label="Active" value={today ? `${today.activeMin} min` : '–'} />
          </div>
        )}
        {estimated && <p className="mt-2 text-center text-[11px] text-slate-500">≈ estimated from your steps and profile</p>}
        {me && (
          <div className="mt-3 flex items-center justify-center gap-2 flex-wrap text-xs">
            <span className={cx('px-2.5 py-1 rounded font-bold tabular-nums', me.streak.current > 0 ? 'bg-ink-700 text-brand-300' : 'bg-ink-700 text-slate-400')}><span className={me.streak.current > 0 ? 'sr-flame' : undefined} aria-hidden="true"><GameIcon name="🔥" /></span> {me.streak.current} day streak</span>
            <span className="px-2.5 py-1 rounded bg-ink-700 text-slate-300 tabular-nums">Best {me.streak.best}</span>
            {me.streak.protectedUntil && <p className="w-full text-center text-slate-300" data-sr-protection><GameIcon name="shield" /> Your streak is safe until {shortDayLabel(me.streak.protectedUntil)}</p>}
            <button type="button" className="tap px-2.5 py-1 rounded bg-ink-700 text-brand-300 font-semibold hover:bg-ink-600 outline-none focus-visible:ring-2 focus-visible:ring-brand-400" onClick={() => game.openProfile('profile')}>Goal {formatSteps(goal)} ✎</button>
          </div>
        )}
      </section>
      {me && <Chest key={summary?.today} />}
      {hours && (
        <section className="card p-4" aria-label="Today by hour">
          <h2 className="text-sm font-bold text-white mb-1">Today by hour</h2>
          <BarChart bars={hourBars} height={84} ariaLabel="Steps per hour today" empty="No hourly data yet today." />
        </section>
      )}
      {game.v2 && !historyOff && <HistoryCard week={week} today={summary?.today || ''} weekStart={summary?.weekStart} />}
      {me && (me.bests.day || me.bests.week || me.bests.month || me.bests.totalSteps > 0) && (
        <section className="card p-4" aria-label="Personal bests">
          <h2 className="text-sm font-bold text-white mb-2">Personal bests</h2>
          <dl className="grid grid-cols-2 gap-2">
            {([['🏅 Best day', me.bests.day && `${formatSteps(me.bests.day.steps)}`, me.bests.day && dayLabel(me.bests.day.day)],
              ['📅 Best week', me.bests.week && `${formatSteps(me.bests.week.steps)}`, me.bests.week && `from ${dayLabel(me.bests.week.weekStart)}`],
              ['🗓️ Best month', me.bests.month && `${formatSteps(me.bests.month.steps)}`, me.bests.month && monthLabel(me.bests.month.month)],
              ['🌍 Lifetime', formatSteps(me.bests.totalSteps), `${Math.round(me.bests.totalKm).toLocaleString('en-US')} km walked`]] as [string, string | null, string | null][]).map(([label, value, note]) => (
              <div key={label} className="rounded-2xl bg-white/[0.04] border border-white/[0.06] p-3 min-w-0">
                <dt className="text-[11px] text-slate-400 truncate"><IconText text={label} /></dt>
                <dd className="text-base font-black text-white tabular-nums truncate">{value || '–'}</dd>
                <dd className="text-[11px] text-slate-500 truncate">{note || 'Not yet'}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      <Leaderboard />
    </div>
  );
}
