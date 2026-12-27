// Profile · Shop · Gifts (opened from the header avatar), the person sheet
// (tap someone on a leaderboard), the send-gift sheet and first-run onboarding.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GameIcon, GenderIcon, IconText } from './GameIcon';
import { cx } from '../../lib/utils';
import { nativeBridge } from '../../lib/steps-api';
import { friendlyError, gameApi, isMissing, type Gift, type GiftKind, type GameUser, type History, type Me, type Person, type ProfilePatch, type Sex, type ShopItem, type Slot, type Tier } from '../../lib/steprace-api';
import { formatSteps } from '../../lib/steprace';
import { timeAgo, xpBar } from '../../lib/steprace-game';
import { emoteGlyph, frameStyle, rarityStyle, SLOT_LABEL, themePalette, trailStyle } from '../../lib/steprace-cosmetics';
import { CountUp, haptic, useFx } from '../../lib/steprace-fx';
import { BarChart } from './Charts';
import { historyBars } from './Home';
import { ConnectedPhones, NativeStrip } from './Device';
import { Bar, Empty, firstName, FullScreen, GameAvatar, LoadError, NeedsUpdate, Segmented, Sheet, Skeleton, useGame, type ProfileSection } from './ui';

export const TIER_GOAL: Record<Tier, number> = { beginner: 6000, medium: 8000, expert: 12000 };
const TIERS: { key: Tier; icon: string; title: string; text: string }[] = [
  { key: 'beginner', icon: '🌱', title: 'Beginner', text: 'Getting started. Gentle quests and short workouts.' },
  { key: 'medium', icon: '🚶', title: 'Medium', text: 'I walk regularly and want a steady challenge.' },
  { key: 'expert', icon: '🏔️', title: 'Expert', text: 'Bring it on. Big goals and tough workouts.' },
];
const numberOrNull = (text: string, min: number, max: number) => { const value = Math.round(Number(text)); return text.trim() && Number.isFinite(value) && value >= min && value <= max ? value : null; };

// ---- profile form (shared by onboarding + profile) ----
function ProfileFields({ value, onChange, compact }: { value: ProfilePatch; onChange: (patch: ProfilePatch) => void; compact?: boolean }) {
  const field = (key: 'heightCm' | 'weightKg' | 'birthYear', label: string, unit: string, min: number, max: number) => (
    <label className="block min-w-0"><span className="block text-xs font-semibold text-slate-400 mb-1">{label}</span>
      <span className="relative block"><input type="number" inputMode="numeric" min={min} max={max} className="input w-full pr-10" value={value[key] ?? ''} placeholder="–"
        onChange={event => onChange({ [key]: event.target.value === '' ? null : Number(event.target.value) } as ProfilePatch)} /><span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-500 pointer-events-none">{unit}</span></span></label>
  );
  return <div className={cx('grid gap-3', compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3')}>{field('heightCm', 'Height', 'cm', 100, 230)}{field('weightKg', 'Weight', 'kg', 30, 250)}{!compact && field('birthYear', 'Birth year', '', 1920, new Date().getFullYear())}</div>;
}
/** A typed value the form cannot save ("1.80" m, a typing slip) is named, never silently dropped. */
function detailProblem(draft: ProfilePatch): string | null {
  const wrong = (value: unknown, min: number, max: number) => value !== null && value !== undefined && numberOrNull(String(value), min, max) === null;
  if (wrong(draft.heightCm, 100, 230)) return 'Fill in your height in whole centimetres, like 175.';
  if (wrong(draft.weightKg, 30, 250)) return 'Fill in a weight between 30 and 250 kg.';
  if (wrong(draft.birthYear, 1900, new Date().getFullYear())) return 'Fill in your birth year with four digits, like 1980.';
  return null;
}
function cleanPatch(draft: ProfilePatch, clearEmpty = false): ProfilePatch {
  const patch: ProfilePatch = {};
  if (draft.tier) patch.tier = draft.tier;
  if (draft.sex) patch.sex = draft.sex;
  const height = numberOrNull(String(draft.heightCm ?? ''), 100, 230), weight = numberOrNull(String(draft.weightKg ?? ''), 30, 250), year = numberOrNull(String(draft.birthYear ?? ''), 1900, new Date().getFullYear());
  // The server clears a field sent as null; only the profile editor does that (onboarding just omits what was skipped).
  if (height || clearEmpty) patch.heightCm = height;
  if (weight || clearEmpty) patch.weightKg = weight;
  if (year || clearEmpty) patch.birthYear = year;
  const goal = numberOrNull(String(draft.dailyGoal ?? ''), 1000, 50000);
  if (goal) patch.dailyGoal = goal;
  return patch;
}
const draftOf = (profile: Me['profile']): ProfilePatch => ({ tier: profile.tier, sex: profile.sex, heightCm: profile.heightCm, weightKg: profile.weightKg, birthYear: profile.birthYear, dailyGoal: profile.dailyGoal });
const GoalStepper = ({ goal, onChange }: { goal: number; onChange: (goal: number) => void }) => (
  <div className="flex items-center justify-center gap-4">
    <button type="button" aria-label="Lower daily goal by 500" className="w-11 h-11 rounded-full bg-white/[0.07] text-xl font-bold sr-press-fx" onClick={() => onChange(Math.max(1000, goal - 500))}>−</button>
    <div className="text-center min-w-[7.5rem]" aria-live="polite"><div className="text-3xl font-black text-white tabular-nums">{formatSteps(goal)}</div><div className="text-[11px] text-slate-400">steps a day</div></div>
    <button type="button" aria-label="Raise daily goal by 500" className="w-11 h-11 rounded-full bg-white/[0.07] text-xl font-bold sr-press-fx" onClick={() => onChange(Math.min(50000, goal + 500))}>+</button>
  </div>
);

// ---- onboarding ----
export function Onboarding({ me, onDone }: { me: Me; onDone: (me: Me | null) => void }) {
  const fx = useFx();
  const [step, setStep] = useState(0);
  const [draft, setDraft] = useState<ProfilePatch>({ tier: me.profile.tier, sex: me.profile.sex, heightCm: me.profile.heightCm, weightKg: me.profile.weightKg });
  const [goal, setGoal] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const shownGoal = goal ?? (draft.tier ? TIER_GOAL[draft.tier] : 10000);
  const finish = async () => {
    setBusy(true);
    try { const next = await gameApi.saveProfile({ ...cleanPatch({ ...draft, dailyGoal: shownGoal }), onboarded: true }); haptic(40); fx.confetti(); onDone(next); }
    catch (error) { fx.toast(friendlyError(error, 'Couldn’t save your profile. Try again.'), 'error'); setBusy(false); }
  };
  const skip = () => { gameApi.saveProfile({ onboarded: true }).then(onDone).catch(() => onDone(null)); };
  const canNext = step === 0 ? !!draft.tier : step === 1 ? !!draft.sex : true;
  const choice = (selected: boolean) => cx('sr-press-fx w-full text-left rounded-2xl border p-4 flex items-center gap-3 outline-none focus-visible:ring-2 focus-visible:ring-brand-300 transition-colors', selected ? 'border-brand-500 bg-ink-700' : 'border-edge bg-ink-850');
  return (
    <FullScreen label="Set up StepRace" onClose={() => { if (step > 0) setStep(step - 1); else skip(); }} className="!bg-ink-950">
      <div className="h-full max-w-md mx-auto flex flex-col px-5 overflow-y-auto" style={{ paddingTop: 'calc(var(--aerie-safe-top, 0px) + 1.25rem)', paddingBottom: 'calc(var(--aerie-safe-bottom, 0px) + 1rem)' }}>
        <div className="flex items-center gap-1.5" aria-label={`Step ${step + 1} of 4`} role="img">{[0, 1, 2, 3].map(index => <span key={index} className={cx('h-1.5 flex-1 rounded-full transition-colors', index <= step ? 'bg-brand-500' : 'bg-ink-600')} />)}</div>
        <div key={step} className="sr-rise flex-1 py-6">
          {step === 0 && <><h1 className="text-2xl font-black">Welcome to StepRace, {firstName(me.user.displayName)}! <GameIcon name="👟" /></h1><p className="mt-1 text-sm text-slate-400">How would you describe yourself? This tunes your quests and workouts.</p>
            <div className="mt-5 grid gap-2.5" role="radiogroup" aria-label="Fitness level">{TIERS.map(tier => (
              <button key={tier.key} type="button" role="radio" aria-checked={draft.tier === tier.key} className={choice(draft.tier === tier.key)} onClick={() => { setDraft({ ...draft, tier: tier.key }); haptic(10); }}>
                <span className="text-3xl" aria-hidden="true"><GameIcon name={tier.icon} size={44} /></span><span className="min-w-0"><span className="block font-bold text-white">{tier.title}</span><span className="block text-xs text-slate-400">{tier.text}</span></span></button>))}</div></>}
          {step === 1 && <><h1 className="text-2xl font-black">Workouts made for you</h1><p className="mt-1 text-sm text-slate-400">Exercise styles and volumes differ a little. Only used for your fitness plan and calorie estimate.</p>
            <div className="mt-5 grid grid-cols-2 gap-2.5" role="radiogroup" aria-label="Sex">{(['female', 'male'] as Sex[]).map(sex => (
              <button key={sex} type="button" role="radio" aria-checked={draft.sex === sex} className={cx(choice(draft.sex === sex), 'flex-col !items-center !text-center py-6')} onClick={() => { setDraft({ ...draft, sex }); haptic(10); }}>
                <span className="text-4xl" aria-hidden="true"><GenderIcon sex={sex} size={40} /></span><span className="font-bold text-white capitalize">{sex}</span></button>))}</div></>}
          {step === 2 && <><h1 className="text-2xl font-black">Height &amp; weight <span className="text-base font-semibold text-slate-500">(optional)</span></h1><p className="mt-1 text-sm text-slate-400">Makes distance and calories more accurate. Only you see these. Skip if you like.</p>
            <div className="mt-5"><ProfileFields compact value={draft} onChange={patch => setDraft({ ...draft, ...patch })} /></div></>}
          {step === 3 && <><h1 className="text-2xl font-black">Your daily goal</h1><p className="mt-1 text-sm text-slate-400">{me.streak.protectedUntil ? 'You can change your daily goal any time.' : 'Based on your level. Hit it to keep your streak and unlock the daily chest. You can change it any time.'}</p>
            <div className="mt-8 rounded-3xl border border-ink-600 bg-ink-850 p-6"><GoalStepper goal={shownGoal} onChange={setGoal} /></div>
            <ul className="mt-5 grid gap-1.5 text-sm text-slate-300">{!me.streak.protectedUntil && <li><GameIcon name="flame" /> Reach it daily to build a streak</li>}<li><GameIcon name="🎁" /> Opens your daily reward chest</li><li><GameIcon name="⭐" /> +50 XP every time</li></ul></>}
        </div>
        <div className="grid gap-2">
          <button type="button" className="btn-primary w-full justify-center !py-3.5 text-base sr-press-fx" disabled={!canNext || busy} onClick={() => { const problem = step === 2 ? detailProblem(draft) : null; if (problem) fx.toast(problem, 'error'); else if (step < 3) setStep(step + 1); else void finish(); }}>{busy ? 'Saving…' : step === 3 ? 'Let’s go!' : step === 2 && !draft.heightCm && !draft.weightKg ? 'Skip' : 'Next'}</button>
          {step === 0 ? <button type="button" className="btn-ghost w-full justify-center text-sm" onClick={skip}>Not now</button>
            : <button type="button" className="btn-ghost w-full justify-center text-sm" onClick={() => setStep(step - 1)}>Back</button>}
        </div>
      </div>
    </FullScreen>
  );
}

// ---- profile section ----
function ProfilePanel({ onShop }: { onShop: (slot: Slot) => void }) {
  const game = useGame();
  const fx = useFx();
  const me = game.me as Me;
  const [draft, setDraft] = useState<ProfilePatch>(() => draftOf(me.profile));
  const [busy, setBusy] = useState(false);
  const [notify, setNotify] = useState<boolean | null>(() => { try { const value = nativeBridge()?.notificationsEnabled?.(); return typeof value === 'boolean' ? value : null; } catch { return null; } });
  const bar = xpBar(me.level);
  const dirty = (['tier', 'sex', 'heightCm', 'weightKg', 'birthYear', 'dailyGoal'] as const).some(key => (draft[key] ?? null) !== (me.profile[key] ?? null));
  const save = async () => {
    const problem = detailProblem(draft);
    if (problem) { fx.toast(problem, 'error'); return; }
    setBusy(true);
    try { const next = await gameApi.saveProfile(cleanPatch(draft, true)); game.setMe(next); setDraft(draftOf(next.profile)); fx.toast('Profile saved', 'ok'); }
    catch (error) { fx.toast(friendlyError(error, 'Couldn’t save your profile.'), 'error'); }
    setBusy(false);
  };
  const slots: { slot: Slot; text: string }[] = [
    { slot: 'frame', text: frameStyle(me.equipped.frame)?.label || 'None' }, { slot: 'trail', text: trailStyle(me.equipped.trail)?.label || 'None' },
    { slot: 'emote', text: emoteGlyph(me.equipped.emote) || 'None' }, { slot: 'theme', text: themePalette(me.equipped.theme).label },
  ];
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <div className="text-center">
        <GameAvatar user={me.user} frame={me.equipped.frame} className="w-24 h-24" alt="Your profile photo" />
        <h3 className="mt-2 text-lg font-black text-white break-words">{me.user.displayName}</h3>
        <p className="text-sm text-brand-300 font-semibold">Level {bar.level} · {bar.title}</p>
        <Bar fraction={bar.fraction} className="mt-2 max-w-[15rem] mx-auto" label="XP to next level" /><p className="mt-1 text-[11px] text-slate-400 tabular-nums">{bar.span > 0 ? `${bar.into.toLocaleString('en-US')} / ${bar.span.toLocaleString('en-US')} XP · ` : ''}{bar.label}</p>
      </div>
      <dl className="grid grid-cols-4 gap-1.5 text-center">
        {([['🪙', me.coins, 'Coins'], ['🔥', me.streak.current, 'Streak'], ['🏆', me.streak.best, 'Best'], ['🌍', Math.round(me.bests.totalKm), 'km']] as [string, number, string][]).map(([icon, value, label]) => (
          <div key={label} className="rounded-2xl bg-white/[0.04] border border-white/[0.06] py-2 min-w-0"><dd className="text-sm font-black text-white tabular-nums truncate"><span aria-hidden="true"><GameIcon name={icon} /> </span>{value.toLocaleString('en-US')}</dd><dt className="text-[10px] text-slate-400">{label}</dt></div>
        ))}
      </dl>
      <section aria-label="Equipped cosmetics"><h3 className="text-sm font-bold text-slate-300 mb-1.5">Equipped</h3>
        <div className="grid grid-cols-2 gap-1.5">{slots.map(item => (
          <button key={item.slot} type="button" onClick={() => onShop(item.slot)} className="sr-press-fx rounded-2xl bg-white/[0.04] border border-white/[0.06] px-3 py-2 text-left min-w-0 outline-none focus-visible:ring-2 focus-visible:ring-brand-400">
            <span className="block text-[11px] text-slate-500">{SLOT_LABEL[item.slot]}</span><span className="block text-sm font-semibold text-white truncate"><IconText text={item.text} /></span></button>))}</div>
      </section>
      <section aria-label="Your details" className="grid gap-3"><h3 className="text-sm font-bold text-slate-300">Your details</h3>
        <div role="radiogroup" aria-label="Fitness level" className="grid grid-cols-3 gap-1.5">{TIERS.map(tier => <button key={tier.key} type="button" role="radio" aria-checked={draft.tier === tier.key} onClick={() => setDraft({ ...draft, tier: tier.key, dailyGoal: draft.dailyGoal === (me.profile.tier ? TIER_GOAL[me.profile.tier] : 10000) ? TIER_GOAL[tier.key] : draft.dailyGoal })}
          className={cx('rounded-xl border py-2 text-xs font-bold truncate', draft.tier === tier.key ? 'border-white bg-white text-ink-950' : 'border-edge bg-ink-850 text-slate-300')}><span aria-hidden="true"><GameIcon name={tier.icon} size={20} /> </span>{tier.title}</button>)}</div>
        <div role="radiogroup" aria-label="Sex" className="grid grid-cols-2 gap-1.5">{(['female', 'male'] as Sex[]).map(sex => <button key={sex} type="button" role="radio" aria-checked={draft.sex === sex} onClick={() => setDraft({ ...draft, sex })}
          className={cx('rounded-xl border py-2 text-xs font-bold capitalize', draft.sex === sex ? 'border-white bg-white text-ink-950' : 'border-edge bg-ink-850 text-slate-300')}>{sex}</button>)}</div>
        <ProfileFields value={draft} onChange={patch => setDraft({ ...draft, ...patch })} />
        <div className="rounded-2xl border border-white/[0.06] bg-white/[0.03] p-3"><p className="text-xs font-semibold text-slate-400 text-center mb-2">Daily goal</p><GoalStepper goal={Number(draft.dailyGoal) || me.profile.dailyGoal} onChange={dailyGoal => setDraft({ ...draft, dailyGoal })} /></div>
        <button type="button" className="btn-primary w-full justify-center" disabled={!dirty || busy} onClick={save}>{busy ? 'Saving…' : 'Save changes'}</button>
      </section>
      {notify !== null && (
        <section className="rounded-2xl border border-white/[0.06] bg-white/[0.03] p-3 flex items-center gap-3"><span className="text-xl" aria-hidden="true"><GameIcon name="🔔" /></span>
          <p className="flex-1 min-w-0 text-sm text-slate-300">{notify ? 'Reminders are on' : 'Get reminders for your goal, streak and chat'}</p>
          {!notify && <button type="button" className="btn-secondary !py-1.5 !px-3 text-sm shrink-0" onClick={() => { nativeBridge()?.requestNotifications?.(); window.setTimeout(() => { try { setNotify(!!nativeBridge()?.notificationsEnabled?.()); } catch { /* keep */ } }, 1500); }}>Turn on</button>}
        </section>
      )}
      {game.tokenMode ? <NativeStrip onSynced={() => { void game.refreshMe(); }} /> : <ConnectedPhones />}
    </div>
  );
}

// ---- shop ----
function Preview({ me, look }: { me: Me; look: Me['equipped'] }) {
  const theme = themePalette(look.theme), trail = trailStyle(look.trail), emote = emoteGlyph(look.emote);
  return (
    <div className="relative h-28 rounded-2xl overflow-hidden border border-white/10" style={{ background: `linear-gradient(to bottom, ${theme.sky[0]}, ${theme.sky[1]} 55%, ${theme.sky[2]})` }} role="img" aria-label="Preview of your race marker">
      <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-9" style={{ background: theme.road, boxShadow: `0 0 0 3px ${theme.roadEdge}99` }}><div className="absolute inset-x-0 top-1/2 border-t-2 border-dashed" style={{ borderColor: theme.dash }} /></div>
      <div className="absolute top-1/2 left-1/2 -translate-y-1/2 flex items-center">
        <div className="absolute right-full mr-1 flex items-center gap-1.5 flex-row-reverse">{trail && trail.colors.concat(trail.colors).slice(0, 5).map((color, index) => trail.glyph && trail.glyph !== 'ring'
          ? <span key={index} className="sr-trail text-sm" style={{ color, animationDelay: `${index * 0.2}s` }}>{trail.glyph}</span>
          : <span key={index} className="sr-trail rounded-full" style={{ width: 11 - index * 1.5, height: 11 - index * 1.5, animationDelay: `${index * 0.2}s`, ...(trail.glyph === 'ring' ? { border: `1.5px solid ${color}` } : { background: color }) }} />)}</div>
        <span className="relative"><GameAvatar user={me.user} frame={look.frame} className={cx('!block w-14 h-14', !look.frame && 'ring-[2.5px] ring-brand-400')} />
          {emote && <span className="absolute -top-1.5 -right-1.5 w-6 h-6 rounded-full grid place-items-center bg-ink-900 border border-white/20 text-sm sr-bob"><GameIcon name={emote} size={22} /></span>}</span>
      </div>
      <span className="absolute left-2.5 top-2 text-[11px] font-bold" style={{ color: theme.text }}>{theme.label} road</span>
    </div>
  );
}

function ShopPanel({ slot, onSlot }: { slot: Slot; onSlot: (slot: Slot) => void }) {
  const game = useGame();
  const fx = useFx();
  const me = game.me as Me;
  const [items, setItems] = useState<ShopItem[] | null | 'error' | 'missing'>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { gameApi.shop().then(setItems).catch(error => setItems(isMissing(error) ? 'missing' : 'error')); }, []);
  useEffect(load, [load]);
  useEffect(() => setSelected(null), [slot]);
  const list = Array.isArray(items) ? items : [];
  const current = list.find(item => item.code === selected && item.slot === slot) || null;
  const look = useMemo(() => ({ ...me.equipped, ...(current ? { [current.slot]: current.code } : {}) }), [me.equipped, current]);
  if (items === 'missing') return <NeedsUpdate what="The shop" />;
  if (items === 'error') return <LoadError onRetry={() => { setItems(null); load(); }} />;
  const act = async () => {
    if (!current) return;
    setBusy(true);
    try {
      if (!current.owned) { const result = await gameApi.buy(current.code); game.setMe(result.me); setItems(list.map(item => (item.code === current.code ? { ...item, ...result.item, owned: true } : item))); haptic(40); fx.confetti(); fx.toast(`${current.name} is yours!`, 'ok'); }
      else { const equip = me.equipped[current.slot] === current.code ? null : current.code; const next = await gameApi.equip(current.slot, equip); game.setMe(next); setItems(list.map(item => (item.slot === current.slot ? { ...item, equipped: item.code === equip } : item))); haptic(15); }
    } catch (error) { fx.toast(friendlyError(error, 'That didn’t work. Try again.'), 'error'); }
    setBusy(false);
  };
  const equippedNow = current ? me.equipped[current.slot] === current.code : false;
  const locked = current ? !current.owned && me.level.level < current.levelRequired : false;
  const poor = current ? !current.owned && me.coins < current.price : false;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <Preview me={me} look={look} />
      <div className="flex items-center justify-between gap-2"><Segmented label="Shop category" value={slot} onChange={onSlot} className="flex-1 min-w-0" options={[{ key: 'frame', label: 'Frames' }, { key: 'trail', label: 'Trails' }, { key: 'emote', label: 'Emotes' }, { key: 'theme', label: 'Roads' }]} /></div>
      <p className="text-xs text-accent-amber font-bold tabular-nums text-right"><GameIcon name="🪙" /> {me.coins.toLocaleString('en-US')} coins</p>
      {items === null ? <div className="grid grid-cols-2 gap-2">{Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="h-28" />)}</div>
        : list.filter(item => item.slot === slot).length === 0 ? <Empty icon="🛍️" title="Nothing here yet" text="New items show up from time to time." />
          : <ul className="grid grid-cols-2 gap-2">{list.filter(item => item.slot === slot).map(item => {
            const rarity = rarityStyle(item.rarity), lockedItem = !item.owned && me.level.level < item.levelRequired, on = me.equipped[item.slot] === item.code;
            return <li key={item.code}><button type="button" aria-pressed={selected === item.code} onClick={() => { setSelected(item.code); haptic(8); }}
              aria-label={`${item.name}, ${rarity.label}, ${item.owned ? (on ? 'equipped' : 'owned') : `${item.price} coins`}${lockedItem ? `, needs level ${item.levelRequired}` : ''}`}
              className={cx('sr-press-fx relative w-full h-full rounded-2xl border p-2.5 text-left bg-gradient-to-b to-transparent outline-none focus-visible:ring-2 focus-visible:ring-white', rarity.border, rarity.bg, selected === item.code && 'ring-2 ring-white')}>
              <span className="flex items-center justify-between gap-1"><span className={cx('text-[11px] font-bold', rarity.text)}>{rarity.label}</span>{on && <span className="text-[10px] font-bold text-accent-green">✓ On</span>}</span>
              <span className="my-2 grid place-items-center h-12">
                {item.slot === 'frame' ? <GameAvatar user={me.user} frame={item.code} className="w-12 h-12" />
                  : item.slot === 'emote' ? <span className="text-3xl"><GameIcon name={emoteGlyph(item.code) || 'sparkle'} size={48} /></span>
                    : item.slot === 'trail' ? <span className="flex items-center gap-1">{(trailStyle(item.code)?.colors || []).slice(0, 4).map((color, index) => <span key={index} className="sr-trail rounded-full" style={{ width: 14 - index * 2, height: 14 - index * 2, background: color, animationDelay: `${index * 0.2}s` }} />)}</span>
                      : <span className="w-full h-10 rounded-lg border border-white/10" style={{ background: `linear-gradient(135deg, ${themePalette(item.code).sky[0]}, ${themePalette(item.code).progress}, ${themePalette(item.code).sky[2]})` }} />}
              </span>
              <span className="block text-sm font-bold text-white truncate">{item.name}</span>
              <span className="block text-[11px] tabular-nums truncate">{item.owned ? <span className="text-slate-400">Owned</span> : lockedItem ? <span className="text-slate-400"><GameIcon name="🔒" /> Level {item.levelRequired}</span> : item.price === 0 ? <span className="text-accent-green">Free</span> : <span className="text-accent-amber font-bold"><GameIcon name="🪙" /> {item.price.toLocaleString('en-US')}</span>}</span>
            </button></li>;
          })}</ul>}
      {current && (
        <div className="sticky bottom-0 -mx-4 px-4 py-3 bg-ink-850/95 border-t border-white/[0.06] sr-rise">
          <p className="text-xs text-slate-400 mb-2 break-words"><span className="font-bold text-white">{current.name}</span>{current.description ? ` — ${current.description}` : ''}</p>
          <button type="button" className="btn-primary w-full justify-center" disabled={busy || locked || poor} onClick={act}>
            <IconText text={busy ? 'Working…' : current.owned ? (equippedNow ? 'Take off' : 'Equip') : locked ? `Reach level ${current.levelRequired} to unlock` : poor ? `Need ${(current.price - me.coins).toLocaleString('en-US')} more coins` : `Buy for 🪙 ${current.price.toLocaleString('en-US')}`} /></button>
        </div>
      )}
    </div>
  );
}

// ---- gifts ----
const giftLine = (gift: Gift) => (gift.kind === 'coins' ? `${gift.amount ?? 0} coins` : gift.kind === 'item' ? gift.item?.name || 'A surprise item' : 'A cheer');
function GiftRow({ gift, onOpened }: { gift: Gift; onOpened: (gift: Gift, me: Me) => void }) {
  const fx = useFx();
  const game = useGame();
  const [converted, setConverted] = useState(0);
  const [phase, setPhase] = useState<'idle' | 'opening'>('idle');
  const box = useRef<HTMLSpanElement | null>(null);
  const wrapped = !gift.openedAt;
  const open = async () => {
    setPhase('opening'); haptic(15);
    try {
      const [result] = await Promise.all([gameApi.openGift(gift.id), new Promise(resolve => setTimeout(resolve, 700))]);
      // An item you already own is paid out as its price in coins: trust the balance, not the gift kind.
      const gained = Math.max(0, result.me.coins - (game.me?.coins ?? result.me.coins));
      if (result.gift.kind === 'item' && gained > 0) setConverted(gained);
      onOpened(result.gift, result.me);
      fx.reward({ coins: gained, item: result.gift.kind === 'item' && gained === 0 ? result.gift.item : null }, box.current);
    } catch (error) { fx.toast(friendlyError(error, 'Couldn’t open that gift.'), 'error'); }
    setPhase('idle');
  };
  return (
    <li className={cx('card p-3 flex items-center gap-3', wrapped && '!border-brand-500')}>
      <span ref={box} className={cx('w-11 h-11 shrink-0 grid place-items-center rounded-2xl text-2xl', wrapped ? 'bg-ink-700' : 'bg-white/[0.05]', phase === 'opening' ? 'sr-shake' : wrapped && 'sr-bob')} aria-hidden="true"><GameIcon name={wrapped ? 'gift' : gift.kind === 'coins' ? 'coin' : gift.kind === 'item' ? 'sparkle' : 'megaphone'} size={44} /></span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-white truncate">{wrapped ? `A gift from ${firstName(gift.from.displayName)}` : `${giftLine(gift)} from ${firstName(gift.from.displayName)}`}</p>
        {converted > 0 && <p className="text-xs font-bold text-accent-amber">You already own it, so you got +{converted} coins instead.</p>}
        {gift.message && <p className="text-xs text-slate-300 break-words">“{gift.message}”</p>}
        <p className="text-[11px] text-slate-500">{timeAgo(gift.createdAt)} ago</p>
      </div>
      {wrapped && <button type="button" className="btn-primary !py-1.5 !px-3.5 text-sm shrink-0 sr-press-fx" disabled={phase === 'opening'} onClick={open}>{phase === 'opening' ? '…' : 'Open'}</button>}
    </li>
  );
}
function GiftsPanel() {
  const game = useGame();
  const [data, setData] = useState<{ inbox: Gift[]; sent: Gift[] } | null | 'error' | 'missing'>(null);
  const load = useCallback(() => { gameApi.gifts().then(result => setData({ inbox: result.inbox || [], sent: result.sent || [] })).catch(error => setData(isMissing(error) ? 'missing' : 'error')); }, []);
  useEffect(load, [load]);
  if (data === 'missing') return <NeedsUpdate what="Gifts" />;
  if (data === 'error') return <LoadError onRetry={() => { setData(null); load(); }} />;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <button type="button" className="btn-primary w-full justify-center sr-press-fx" onClick={() => game.sendGiftTo(null)}><GameIcon name="🎁" /> Send a gift</button>
      <section aria-label="Received gifts"><h3 className="text-sm font-bold text-slate-300 mb-1.5">Received</h3>
        {data === null ? <Skeleton className="h-16" /> : data.inbox.length === 0 ? <Empty icon="📭" title="No gifts yet" text="When someone sends you coins, an item or a cheer, it lands here." />
          : <ul className="grid gap-2">{data.inbox.map(gift => <GiftRow key={gift.id} gift={gift} onOpened={(opened, me) => { game.setMe(me); setData(current => (current && typeof current !== 'string' ? { ...current, inbox: current.inbox.map(item => (item.id === opened.id ? opened : item)) } : current)); }} />)}</ul>}
      </section>
      {data !== null && data.sent.length > 0 && <section aria-label="Sent gifts"><h3 className="text-sm font-bold text-slate-300 mb-1.5">Sent</h3>
        <ul className="grid gap-1.5">{data.sent.map(gift => <li key={gift.id} className="flex items-center gap-2.5 rounded-xl bg-white/[0.03] px-3 py-2 text-sm"><GameAvatar user={gift.to} className="w-7 h-7" /><span className="min-w-0 flex-1 truncate text-slate-200">{giftLine(gift)} → {firstName(gift.to.displayName)}</span><span className="text-[11px] text-slate-500 shrink-0">{gift.openedAt ? 'opened' : timeAgo(gift.createdAt)}</span></li>)}</ul></section>}
    </div>
  );
}

export function ProfileOverlay({ section, onSection, onClose }: { section: ProfileSection; onSection: (section: ProfileSection) => void; onClose: () => void }) {
  const game = useGame();
  const [slot, setSlot] = useState<Slot>('frame');
  return (
    <Sheet title="You" onClose={onClose} tall>
      {!game.me ? <NeedsUpdate what="Your profile" /> : <>
        <Segmented label="Profile sections" value={section} onChange={onSection} className="mb-4" options={[{ key: 'profile', label: 'Profile' }, { key: 'shop', label: 'Shop' }, { key: 'gifts', label: 'Gifts', badge: game.me.unread.gifts }]} />
        <div key={section} className="sr-rise">{section === 'profile' ? <ProfilePanel onShop={next => { setSlot(next); onSection('shop'); }} /> : section === 'shop' ? <ShopPanel slot={slot} onSlot={setSlot} /> : <GiftsPanel />}</div>
      </>}
    </Sheet>
  );
}

// ---- send gift ----
export function GiftSheet({ to, onClose }: { to: Person | null; onClose: () => void }) {
  const game = useGame();
  const fx = useFx();
  const family = (game.summary?.users || []).filter(user => !user.me);
  const [target, setTarget] = useState<number | null>(to?.id ?? null);
  const [kind, setKind] = useState<GiftKind>('cheer');
  const [amount, setAmount] = useState(25);
  const [itemCode, setItemCode] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [items, setItems] = useState<ShopItem[] | null | 'error'>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (kind === 'item' && !items) gameApi.shop().then(setItems).catch(() => setItems('error')); }, [kind, items]);
  const coins = game.me?.coins ?? 0;
  const item = (Array.isArray(items) ? items : []).find(entry => entry.code === itemCode) || null;
  const cost = kind === 'coins' ? amount : kind === 'item' ? item?.price ?? 0 : 0;
  const valid = target !== null && (kind === 'cheer' || (kind === 'coins' && amount >= 1 && amount <= 500 && amount <= coins) || (kind === 'item' && !!item && item.price <= coins));
  const send = async () => {
    if (!valid || target === null) return;
    setBusy(true);
    try {
      const result = await gameApi.sendGift({ toUserId: target, kind, ...(kind === 'coins' ? { amount } : {}), ...(kind === 'item' && itemCode ? { itemCode } : {}), ...(message.trim() ? { message: message.trim().slice(0, 140) } : {}) });
      game.setMe(result.me); haptic(40); fx.confetti(); fx.toast(kind === 'cheer' ? 'Cheer sent!' : 'Gift sent!', 'ok'); onClose();
    } catch (error) { fx.toast(friendlyError(error, 'Couldn’t send that. Try again.'), 'error'); setBusy(false); }
  };
  return (
    <Sheet title="Send a gift" onClose={onClose}>
      {family.length === 0 ? <Empty icon="👨‍👩‍👧" title="Nobody to send to yet" text="Family members appear here once they have an account." /> : <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
        <div role="radiogroup" aria-label="Send to" className="flex gap-2 overflow-x-auto sr-noscroll -mx-1 px-1 py-1">{family.map(user => (
          <button key={user.id} type="button" role="radio" aria-checked={target === user.id} onClick={() => setTarget(user.id)} className={cx('shrink-0 w-[68px] p-1.5 rounded-2xl border text-center outline-none focus-visible:ring-2 focus-visible:ring-brand-400', target === user.id ? 'border-brand-500 bg-ink-700' : 'border-transparent')}>
            <GameAvatar user={user} frame={(user as GameUser).equipped?.frame} className="w-12 h-12" /><span className="block mt-1 text-[11px] text-slate-200 truncate">{firstName(user.displayName)}</span></button>))}</div>
        <Segmented label="Gift type" value={kind} onChange={setKind} options={[{ key: 'cheer', label: '📣 Cheer' }, { key: 'coins', label: '🪙 Coins' }, { key: 'item', label: '✨ Item' }]} />
        {kind === 'cheer' && <p className="text-sm text-slate-400 text-center">A free little boost. They’ll see it in their gifts and the chat.</p>}
        {kind === 'coins' && <div><div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="Amount">{[10, 25, 50, 100].map(value => <button key={value} type="button" role="radio" aria-checked={amount === value} disabled={value > coins} onClick={() => setAmount(value)} className={cx('py-2.5 rounded-xl border text-sm font-bold tabular-nums disabled:opacity-35', amount === value ? 'border-brand-500 bg-ink-700 text-white' : 'border-edge bg-ink-850 text-slate-200')}>{value}</button>)}</div>
          <p className="mt-2 text-xs text-slate-400 text-center tabular-nums">You have <GameIcon name="🪙" /> {coins.toLocaleString('en-US')}{amount > coins ? ' — not enough for this' : ''}</p></div>}
        {kind === 'item' && (items === null ? <Skeleton className="h-24" /> : items === 'error' ? <p className="text-sm text-slate-400 text-center">Couldn’t load the items. <button type="button" className="px-1 py-2 font-semibold text-brand-300 underline" onClick={() => setItems(null)}>Try again</button></p> : items.length === 0 ? <p className="text-sm text-slate-400 text-center">The shop is empty right now.</p>
          : <ul className="grid grid-cols-2 gap-1.5 max-h-52 overflow-y-auto">{items.filter(entry => entry.price > 0).map(entry => <li key={entry.code}><button type="button" aria-pressed={itemCode === entry.code} disabled={entry.price > coins} onClick={() => setItemCode(entry.code)}
            className={cx('w-full rounded-xl border px-2.5 py-2 text-left disabled:opacity-35', itemCode === entry.code ? 'border-brand-500 bg-ink-700' : cx('bg-white/[0.03]', rarityStyle(entry.rarity).border))}><span className="block text-sm font-semibold text-white truncate">{entry.name}</span><span className="block text-[11px] text-accent-amber tabular-nums"><GameIcon name="🪙" /> {entry.price.toLocaleString('en-US')}</span></button></li>)}</ul>)}
        <div><label htmlFor="sr-gift-msg" className="sr-only">Message</label><input id="sr-gift-msg" className="input w-full" maxLength={140} value={message} onChange={event => setMessage(event.target.value)} placeholder="Add a message (optional)" /></div>
        <button type="button" className="btn-primary w-full justify-center sr-press-fx" disabled={!valid || busy} onClick={send}><IconText text={busy ? 'Sending…' : target === null ? 'Pick someone first' : cost > 0 ? `Send · 🪙 ${cost.toLocaleString('en-US')}` : 'Send'} /></button>
      </div>}
    </Sheet>
  );
}

// ---- person sheet ----
export function PersonSheet({ user, onClose }: { user: GameUser & { today?: number; week?: number; month?: number; total?: number }; onClose: () => void }) {
  const game = useGame();
  const fx = useFx();
  const [history, setHistory] = useState<History | null | 'off'>(null);
  const [cheering, setCheering] = useState(false);
  useEffect(() => {
    let live = true;
    setHistory(null);
    if (!game.v2) { setHistory('off'); return; }
    gameApi.history('week', user.id).then(result => { if (live) setHistory(result); }).catch(() => { if (live) setHistory('off'); });
    return () => { live = false; };
  }, [user.id, game.v2]);
  const board = game.summary?.users.find(item => item.id === user.id);
  const cheer = async () => {
    setCheering(true);
    try { const result = await gameApi.sendGift({ toUserId: user.id, kind: 'cheer' }); game.setMe(result.me); haptic(30); fx.confetti(); fx.toast(`You cheered ${firstName(user.displayName)} on!`, 'ok'); }
    catch (error) { fx.toast(friendlyError(error, 'Couldn’t send the cheer.'), 'error'); }
    setCheering(false);
  };
  return (
    <Sheet title={user.me ? 'You' : user.displayName} onClose={onClose}>
      <div className="text-center">
        <GameAvatar user={user} frame={user.equipped?.frame} className="w-20 h-20" alt={`${user.displayName}’s profile photo`} />
        <p className="mt-1.5 text-sm font-semibold text-brand-300">{user.level ? `Level ${user.level}${user.title ? ` · ${user.title}` : ''}` : 'StepRace walker'}{!!user.streak && <span className="ml-2 text-brand-300"><GameIcon name="🔥" /> {user.streak}</span>} {user.equipped?.emote && <GameIcon name={emoteGlyph(user.equipped.emote) || 'sparkle'} /> }</p>
      </div>
      {board && <dl className="mt-3 grid grid-cols-3 gap-1.5 text-center">{([['Today', board.today], ['Week', board.week], ['Month', board.month]] as [string, number][]).map(([label, value]) => <div key={label} className="rounded-2xl bg-white/[0.04] border border-white/[0.06] py-2 min-w-0"><dd className="text-sm font-black text-white tabular-nums truncate"><CountUp value={value} /></dd><dt className="text-[10px] text-slate-400">{label}</dt></div>)}</dl>}
      <div className="mt-4">{history === null ? <Skeleton className="h-40" /> : history === 'off' ? null : <BarChart bars={historyBars(history, game.summary?.today || '', game.summary?.weekStart)} goal={history.goal} ariaLabel={`${user.displayName}’s steps this week`} empty="No steps this week yet." />}</div>
      {!user.me && game.v2 && <div className="mt-4 grid grid-cols-2 gap-2">
        <button type="button" className="btn-secondary justify-center sr-press-fx" disabled={cheering} onClick={cheer}>{cheering ? 'Cheering…' : <><GameIcon name="megaphone" /> Cheer</>}</button>
        <button type="button" className="btn-primary justify-center sr-press-fx" onClick={() => game.sendGiftTo(user)}><GameIcon name="🎁" /> Send gift</button>
      </div>}
    </Sheet>
  );
}
