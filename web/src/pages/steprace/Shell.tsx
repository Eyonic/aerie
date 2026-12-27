// The StepRace game shell: header strip (avatar, level, XP, coins, streak),
// five tabs with unread badges, overlays (profile/shop/gifts, person, gift,
// onboarding). Works without the v2 game layer too (older server): it then
// shrinks to Home + Race, exactly what v1 offered.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GameIcon } from './GameIcon';
import { useSearchParams } from 'react-router-dom';
import { cx } from '../../lib/utils';
import type { StepRaceData, StepSummary } from '../../lib/steps-api';
import { gameApi, isMissing, type GameUser, type Me, type Person } from '../../lib/steprace-api';
import { xpBar } from '../../lib/steprace-game';
import { CountUp, FxProvider, useFx } from '../../lib/steprace-fx';
import { ChatTab } from './Chat';
import { NativeStrip } from './Device';
import { HomeTab } from './Home';
import { MomentsTab } from './Moments';
import { GiftSheet, Onboarding, PersonSheet, ProfileOverlay } from './Profile';
import { QuestsTab } from './Quests';
import { RaceTab } from './Race';
import { GameAvatar, GameContext, type Game, type GameTab, type ProfileSection } from './ui';

const TABS: { key: GameTab; label: string; icon: string; v2: boolean }[] = [
  { key: 'home', label: 'Home', icon: 'M3 11.5 12 4l9 7.5M5.5 10v9.5h4.75V14h3.5v5.5h4.75V10', v2: false },
  { key: 'race', label: 'Race', icon: 'M5 21V4m0 1h12l-2.5 4L17 13H5', v2: false },
  { key: 'quests', label: 'Quests', icon: 'M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6L12 16.6 6.6 19.5l1.2-6L3.3 9.3l6.1-.7z', v2: true },
  { key: 'moments', label: 'Moments', icon: 'M4 8h3.2l1.6-2.5h6.4L16.8 8H20v11H4zM12 16.5a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4z', v2: true },
  { key: 'chat', label: 'Chat', icon: 'M4 5h16v11H9.5L5 19.5V16H4z', v2: true },
];
export const parseTab = (value: string | null): GameTab => (TABS.some(tab => tab.key === value) ? value as GameTab : 'home');
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };

function Header({ me, onProfile, onShop }: { me: Me; onProfile: () => void; onShop: () => void }) {
  const bar = xpBar(me.level);
  return (
    <div className="flex items-center gap-2.5 min-w-0">
      <button type="button" onClick={onProfile} aria-label={`Open your profile, shop and gifts${me.unread.gifts ? `, ${me.unread.gifts} unopened gift${me.unread.gifts === 1 ? '' : 's'}` : ''}`} className="relative shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-white sr-press-fx">
        <GameAvatar user={me.user} frame={me.equipped.frame} className="!block w-11 h-11" />
        <span className="absolute -bottom-1 -right-1 min-w-[20px] h-5 px-1 rounded-full grid place-items-center bg-brand-500 border-2 border-ink-950 text-[10px] font-black text-ink-950 tabular-nums">{bar.level}</span>
        {me.unread.gifts > 0 && <span className="absolute -top-1 -left-1 text-sm sr-bob" aria-hidden="true"><GameIcon name="🎁" /></span>}
      </button>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-1.5 min-w-0"><span className="text-sm font-bold text-white truncate">{bar.title}</span><span className="text-[10px] text-slate-400 tabular-nums shrink-0">Lv {bar.level}</span></div>
        <div className="mt-1 h-2 rounded-full bg-ink-600 overflow-hidden" role="progressbar" aria-label={`Level ${bar.level}. ${bar.label}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(bar.fraction * 100)}>
          <div className="h-full rounded-full bg-brand-500 transition-[width] duration-1000 ease-out motion-reduce:transition-none" style={{ width: `${Math.max(3, bar.fraction * 100)}%` }} />
        </div>
      </div>
      <span className={cx('shrink-0 inline-flex items-center gap-1 h-8 px-2 rounded text-xs font-black tabular-nums', me.streak.current > 0 ? 'bg-ink-700 text-brand-300' : 'bg-ink-700 text-slate-400')} title={`${me.streak.current} day streak`} aria-label={`${me.streak.current} day streak`}>
        <span className={me.streak.current > 0 ? 'sr-flame' : 'grayscale'} aria-hidden="true"><GameIcon name="🔥" /></span>{me.streak.current}</span>
      <button type="button" onClick={onShop} data-sr-coins aria-label={`${me.coins} coins. Open the shop`} className="shrink-0 inline-flex items-center gap-1 h-8 px-2 rounded bg-ink-700 text-xs font-black text-accent-amber tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-white sr-press-fx">
        <span aria-hidden="true"><GameIcon name="🪙" /></span><CountUp value={me.coins} /></button>
    </div>
  );
}

function TabBar({ tab, tabs, badges, onTab, bottom }: { tab: GameTab; tabs: typeof TABS; badges: Partial<Record<GameTab, number>>; onTab: (tab: GameTab) => void; bottom: boolean }) {
  return (
    <nav aria-label="StepRace" className={cx(bottom ? 'shrink-0 border-t border-ink-600 bg-ink-900' : 'sticky top-0 z-30 rounded-2xl border border-ink-600 bg-ink-900 mb-4')} style={bottom ? { paddingBottom: 'var(--aerie-safe-bottom, 0px)' } : undefined}>
      <div role="tablist" className="grid max-w-xl mx-auto" style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}>
        {tabs.map(item => {
          const active = tab === item.key, badge = badges[item.key] || 0;
          return (
            <button key={item.key} type="button" role="tab" aria-selected={active} aria-label={badge ? `${item.label}, ${badge} new` : item.label} onClick={() => onTab(item.key)}
              className={cx('relative flex flex-col items-center gap-0.5 pt-2 pb-1.5 min-w-0 outline-none focus-visible:bg-white/[0.06] transition-colors', active ? 'text-white' : 'text-slate-400 hover:text-white')}>
              <span className={cx('relative grid place-items-center w-12 h-7 rounded-full transition-colors', active && 'bg-ink-700 text-brand-500')}>
                <svg viewBox="0 0 24 24" width="21" height="21" fill={active ? 'currentColor' : 'none'} fillOpacity={active ? 0.2 : undefined} stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={item.icon} /></svg>
                {badge > 0 && <span className="sr-pop absolute -top-1 right-0 min-w-[17px] h-[17px] px-1 rounded-full bg-brand-500 text-ink-950 text-[10px] font-bold grid place-items-center tabular-nums" data-testid={`sr-badge-${item.key}`}>{badge > 99 ? '99+' : badge}</span>}
              </span>
              <span className="text-[10.5px] font-semibold truncate max-w-full">{item.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export interface ShellProps {
  summary: StepSummary; race: StepRaceData; month: string | null; raceLoading: boolean; raceFailed: boolean; refreshKey: number;
  standalone: boolean; embed: boolean; tokenMode: boolean; onMonth: (month: string | null) => void; onRefresh: () => void; onRetryRace: () => void;
}

function ShellInner(props: ShellProps) {
  const { summary, race, standalone } = props;
  const fx = useFx();
  const [params, setParams] = useSearchParams();
  const [me, setMeState] = useState<Me | null>(null);
  const [v2, setV2] = useState<boolean | null>(null);
  const [profile, setProfile] = useState<ProfileSection | null>(null);
  const [person, setPerson] = useState<GameUser | null>(null);
  const [giftTo, setGiftTo] = useState<Person | null | undefined>(undefined);
  const [onboarding, setOnboarding] = useState(false);
  const main = useRef<HTMLElement | null>(null);

  const setMe = useCallback((next: Me) => { if (next && next.user && next.level) { setMeState(next); setV2(true); } }, []);
  const refreshMe = useCallback(async () => {
    try { setMe(await gameApi.me()); }
    catch (error) { if (isMissing(error)) setV2(current => current ?? false); /* a blip keeps the last good state */ }
  }, [setMe]);
  useEffect(() => { void refreshMe(); }, [refreshMe, props.refreshKey]);

  // First run → onboarding; a level gained from plain walking → the same celebration a claim gets.
  const userId = me?.user.id, level = me?.level.level, onboarded = me?.profile.onboarded;
  useEffect(() => { if (userId && onboarded === false && !read(`steprace.onboarded.${userId}`)) setOnboarding(true); }, [userId, onboarded]);
  useEffect(() => {
    if (!userId || !level || !me) return;
    const seen = Number(read(`steprace.level.${userId}`)) || 0;
    if (seen > 0 && level > seen) fx.levelUp({ from: seen, to: level, title: me.level.title });
    if (level !== seen) write(`steprace.level.${userId}`, String(level));
  }, [userId, level]); // eslint-disable-line react-hooks/exhaustive-deps

  const tabs = useMemo(() => TABS.filter(item => !item.v2 || v2 !== false), [v2]);
  const wanted = parseTab(params.get('tab'));
  const tab: GameTab = tabs.some(item => item.key === wanted) ? wanted : 'home';
  const goTab = useCallback((next: GameTab) => {
    const copy = new URLSearchParams(params);
    if (next === 'home') copy.delete('tab'); else copy.set('tab', next);
    setParams(copy, { replace: true });
    main.current?.scrollTo?.({ top: 0 });
  }, [params, setParams]);

  const game = useMemo<Game>(() => ({
    me, v2, setMe, refreshMe, summary, tokenMode: props.tokenMode, standalone, goTab,
    openProfile: (section = 'profile') => setProfile(section), openPerson: setPerson, sendGiftTo: user => { setPerson(null); setGiftTo(user); },
  }), [me, v2, setMe, refreshMe, summary, props.tokenMode, standalone, goTab]);

  const current = summary.month || race.month;
  const badges = { quests: me?.unread.questsClaimable || 0, chat: tab === 'chat' ? 0 : me?.unread.chat || 0, home: me?.chest.available && !me.chest.openedToday ? 1 : 0 };
  const content = (
    <div key={tab} className={cx('sr-rise', tab === 'chat' && standalone && 'h-full')}>
      {tab === 'home' && <>{props.tokenMode && <NativeStrip quiet onSynced={props.onRefresh} />}<HomeTab refreshKey={props.refreshKey} /></>}
      {tab === 'race' && <RaceTab race={race} current={current} month={props.month || current} loading={props.raceLoading} failed={props.raceFailed} onRetry={props.onRetryRace} onMonth={next => props.onMonth(next >= current ? null : next)} />}
      {tab === 'quests' && <QuestsTab />}
      {tab === 'moments' && <MomentsTab />}
      {tab === 'chat' && <ChatTab fill={standalone} />}
    </div>
  );
  const overlays = <>
    {profile && <ProfileOverlay section={profile} onSection={setProfile} onClose={() => setProfile(null)} />}
    {person && <PersonSheet user={person} onClose={() => setPerson(null)} />}
    {giftTo !== undefined && <GiftSheet to={giftTo} onClose={() => setGiftTo(undefined)} />}
    {onboarding && me && <Onboarding me={me} onDone={next => { write(`steprace.onboarded.${me.user.id}`, '1'); if (next) setMe(next); setOnboarding(false); }} />}
  </>;

  if (!standalone) {
    return (
      <GameContext.Provider value={game}>
        <div className="animate-fade-in max-w-5xl">
          <div className="card p-3 mb-3">{me ? <Header me={me} onProfile={() => setProfile('profile')} onShop={() => setProfile('shop')} /> : <h1 className="text-lg font-bold text-white px-1">Steps</h1>}</div>
          <TabBar tab={tab} tabs={tabs} badges={badges} onTab={goTab} bottom={false} />
          {content}{overlays}
        </div>
      </GameContext.Provider>
    );
  }
  return (
    <GameContext.Provider value={game}>
      <div className="h-full flex flex-col bg-ink-950 text-slate-200 overflow-hidden">
        <header className="shrink-0 px-3.5 pb-2.5 border-b border-white/[0.06] bg-ink-900/80" style={{ paddingTop: 'calc(var(--aerie-safe-top, 0px) + 0.6rem)' }}>
          <div className="max-w-xl mx-auto flex items-center gap-2">
            <div className="flex-1 min-w-0">{me ? <Header me={me} onProfile={() => setProfile('profile')} onShop={() => setProfile('shop')} /> : <h1 className="text-lg font-black text-white tracking-tight py-1.5">StepRace</h1>}</div>
            {!props.embed && <a href="/" className="shrink-0 text-xs text-slate-400 hover:text-white">Open Aerie</a>}
          </div>
        </header>
        <main ref={main} className={cx('flex-1 min-h-0', tab === 'chat' ? 'overflow-hidden' : 'overflow-y-auto overflow-x-hidden overscroll-contain')}>
          <div className={cx('mx-auto w-full', tab === 'chat' ? 'h-full max-w-xl' : 'max-w-5xl px-4 pt-4 pb-8')}>{content}</div>
        </main>
        <TabBar tab={tab} tabs={tabs} badges={badges} onTab={goTab} bottom />
        {overlays}
      </div>
    </GameContext.Provider>
  );
}

export function GameShell(props: ShellProps) {
  const [params] = useSearchParams();
  // In the chat the message box sits above the tabs: a toast must not cover what was typed.
  const toastBottom = !props.standalone ? '1.5rem' : params.get('tab') === 'chat' ? '9.5rem' : '5.5rem';
  return <FxProvider toastBottom={toastBottom}><ShellInner {...props} /></FxProvider>;
}
