// Race tab: the v1 monthly road, now dressed with each racer's equipped frame,
// trail and emote, drawn in the VIEWER's equipped road theme. Placement maths
// stays in lib/steprace (nobody is ever drawn ahead of their true position).
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ownsDialogKey } from '../../lib/dialog-stack';
import { Icon } from '../../lib/icons';
import { Spinner } from '../../components/ui';
import { cx } from '../../lib/utils';
import type { PodiumUser, RaceUser, StepRaceData } from '../../lib/steps-api';
import { friendlyError, gameApi, type GameUserExtras } from '../../lib/steprace-api';
import { racing, sampleRoadPoints, roadFor, endpointLabel, racerLabel, compactSteps, dayLabel, daysLeftLabel, formatSteps, monthLabel, placeRacers, raceFraction, shiftMonth, monthDays, passedOnDay, replayFrame, shortDayLabel, selectRacer, mapCardEdge, type Placement, type Point } from '../../lib/steprace';
import { emoteGlyph, themePalette, trailStyle, type ThemePalette } from '../../lib/steprace-cosmetics';
import { haptic, useFx, useReducedMotion } from '../../lib/steprace-fx';
import { firstName, GameAvatar, useGame } from './ui';

import { GameIcon } from './GameIcon';

type Racer = RaceUser & GameUserExtras;
const MARKER = 44;
const stepCount = (count: number) => `${formatSteps(count)} ${count === 1 ? 'step' : 'steps'}`;

export const Crown = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 24 18" className={className} aria-hidden="true">
    <path d="M2 16 1 4l6 5 5-8 5 8 6-5-1 12z" fill="#fbbf24" stroke="#92400e" strokeWidth="1.2" strokeLinejoin="round" />
    <circle cx="12" cy="1.6" r="1.4" fill="#fde68a" /><circle cx="1.4" cy="4" r="1.3" fill="#fde68a" /><circle cx="22.6" cy="4" r="1.3" fill="#fde68a" />
  </svg>
);

export function RaceRoad({ race, theme }: { race: StepRaceData; theme: ThemePalette }) {
  const game = useGame();
  const fx = useFx();
  const road = useMemo(() => roadFor(theme.code), [theme.code]);
  const reduced = useReducedMotion();
  const roadSamples = useRef(new Map<string, ReturnType<typeof sampleRoadPoints>>());
  const [onScreen, setOnScreen] = useState(true);
  const pathRef = useRef<SVGPathElement | null>(null);
  const [placements, setPlacements] = useState<Placement[]>([]);
  const [marks, setMarks] = useState<{ fraction: number; point: Point }[]>([]);
  const [endAngles, setEndAngles] = useState([0, 0]);
  const [progress, setProgress] = useState<{ length: number; total: number } | null>(null);
  const [trails, setTrails] = useState<{ id: number; points: Point[] }[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [milestone, setMilestone] = useState<number | null>(null);
  const [replay, setReplay] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const [cheering, setCheering] = useState(false);
  const cheerBusy = useRef(false);
  const packStart = useRef<number | null>(null);
  const mapRef = useRef<HTMLDivElement>(null);
  const days = useMemo(() => monthDays(race.month, race.dayOfMonth), [race.month, race.dayOfMonth]);
  const replayDay = replay === null || replay === 0 ? null : days[Math.ceil(replay) - 1];
  const users = useMemo(() => {
    const racers = (race.users as Racer[]).map(user => ({ ...user, daily: user.daily ?? [] }));
    return replay === null ? racing(racers, user => user.total) : replayFrame(racers, race.month, replay, race.goal);
  }, [race.users, race.month, race.goal, replayDay, replay]);
  const replayRef = useRef(replay); replayRef.current = replay;
  const mine = users.find(user => user.me);
  const restoreReplayFocus = () => {
    const controls = mapRef.current?.querySelector('[data-sr-replay]');
    if (controls?.contains(document.activeElement) || mapRef.current?.querySelector('[data-sr-replay-panel]')?.contains(document.activeElement)) controls?.querySelector('button')?.focus({ preventScroll: true });
  };
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => setOnScreen(entries[0]?.isIntersecting ?? false));
    const surface = mapRef.current?.querySelector('.sr-map');
    if (surface) observer.observe(surface);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!playing || reduced || !visible || !onScreen) return;
    const start = performance.now(), from = replayRef.current || 0;
    const timer = window.setInterval(() => {
      const cursor = from + (performance.now() - start) / 8500 * (days.length + 1);
      if (cursor >= days.length + 1) { restoreReplayFocus(); setPlaying(false); setReplay(null); }
      else setReplay(Math.min(days.length, cursor));
    }, 40);
    return () => window.clearInterval(timer);
  }, [playing, reduced, visible, onScreen, days.length]);
  useEffect(() => { if (reduced) setPlaying(false); }, [reduced]);
  const closeCard = () => {
    if (mapRef.current?.querySelector('[data-sr-card]')?.contains(document.activeElement)) {
      const selector = selected !== null ? `[data-racer="${selected}"]` : `[data-milestone="${milestone}"]`;
      mapRef.current.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
    }
    setSelected(null); setMilestone(null);
  };
  const closeReplay = () => { restoreReplayFocus(); setPlaying(false); setReplay(null); closeCard(); };
  useEffect(() => {
    if (selected === null && milestone === null && replay === null) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !ownsDialogKey(null, event) || document.querySelector('[aria-modal="true"],dialog[open]')) return;
      event.preventDefault();
      if (replay !== null) closeReplay(); else closeCard();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  });
  useEffect(() => {
    if (selected === null && milestone === null) return;
    const outside = (event: PointerEvent) => { if (!mapRef.current?.contains(event.target as Node)) { setSelected(null); setMilestone(null); } };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [selected, milestone]);
  const select = (id: number) => {
    setMilestone(null);
    if (selected !== id) packStart.current = id;
    setSelected(selectRacer(placements, id, selected, packStart.current));
  };
  const cheer = async (user: Racer) => {
    if (user.me || cheerBusy.current) return;
    cheerBusy.current = true; setCheering(true);
    try {
      const result = await gameApi.sendGift({ toUserId: user.id, kind: 'cheer' });
      game.setMe(result.me); haptic(30); fx.confetti(); fx.toast(`You cheered ${firstName(user.displayName)} on!`, 'ok');
    } catch (error) { fx.toast(friendlyError(error, 'Couldn’t send the cheer.'), 'error'); }
    finally { cheerBusy.current = false; setCheering(false); }
  };

  useLayoutEffect(() => {
    const path = pathRef.current;
    if (!path || typeof path.getTotalLength !== 'function') return;
    if (!roadSamples.current.has(road.d)) roadSamples.current.set(road.d, sampleRoadPoints(path.getTotalLength(), length => path.getPointAtLength(length)));
    const { total, pointAt } = roadSamples.current.get(road.d)!;
    setEndAngles([0, total].map(at => {
      const before = pointAt(Math.max(0, at - 1)), after = pointAt(Math.min(total, at + 1));
      return Math.atan2(after.y - before.y, after.x - before.x) * 180 / Math.PI;
    }));
    const placed = placeRacers(users.map(user => ({ id: user.id, total: user.total })), race.goal, total, pointAt, { marker: MARKER, bounds: road });
    setPlacements(placed);
    setMarks([0.25, 0.5, 0.75].map(fraction => ({ fraction, point: pointAt(total * fraction) })));
    const me = users.find(user => user.me);
    setProgress({ length: me ? raceFraction(me.total, race.goal) * total : 0, total });
    // Trail particles sit strictly BEHIND the marker's drawn position along the road.
    setTrails(users.filter(user => user.total > 0 && user.equipped?.trail).map(user => {
      const place = placed.find(item => item.id === user.id);
      const points: Point[] = [];
      for (let step = 1; step <= 5 && place; step += 1) { const at = place.length - MARKER * 0.45 - step * 11; if (at > 0) points.push(pointAt(at)); }
      return { id: user.id, points };
    }));
  }, [race.goal, users, road]);

  const rankOf = useMemo(() => new Map(users.map((user, index) => [user.id, index + 1])), [users]);
  const byId = useMemo(() => new Map(placements.map(item => [item.id, item])), [placements]);
  const leaderId = users[0]?.total > 0 ? users[0].id : null;
  const person = users.find(user => user.id === selected);
  const anchor = person ? byId.get(person.id) : marks.find(mark => mark.fraction === milestone)?.point;
  const edge = mapCardEdge(anchor?.y ?? 0);
  const threshold = milestone === null ? 0 : Math.ceil(race.goal * milestone);
  const passed = mine && mine.total >= threshold && replay !== 0 ? passedOnDay(mine.daily ?? [], race.month, threshold, replayDay || undefined) : null;
  const next = person ? users[(rankOf.get(person.id) || 1) - 2] : null;

  const finished = race.dayOfMonth === null && replay === null;

  return (
    <div ref={mapRef} className="mx-auto w-full max-w-[460px] space-y-3"
      onClick={event => { if (!(event.target as Element).closest('button,input,[data-sr-card]')) closeCard(); }}
      onKeyDown={event => {
        if (selected !== null && (event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          const at = users.findIndex(user => user.id === selected), delta = event.key === 'ArrowRight' ? 1 : -1;
          const id = users[(at + delta + users.length) % users.length]?.id;
          if (id !== undefined) { setSelected(id); mapRef.current?.querySelector<HTMLButtonElement>(`[data-racer="${id}"]`)?.focus({ preventScroll: true }); }
        }
      }}
      >
      <div className="sr-map relative isolate rounded-3xl overflow-hidden border border-white/[0.08]" data-theme={theme.code} data-paused={!visible || !onScreen || reduced} data-replay-day={replay === null ? 'live' : replay}
      style={{ containerType: 'inline-size', aspectRatio: `${road.width} / ${road.height}`, background: `linear-gradient(to bottom, ${theme.sky[0]}, ${theme.sky[1]} 55%, ${theme.sky[2]})` }}>
      <svg viewBox={`0 0 ${road.width} ${road.height}`} className="absolute inset-0 w-full h-full" role="img" aria-label={`Race road from start to the ${formatSteps(race.goal)} step finish, ${theme.label} theme`}>
        <defs>
          <filter id="sr-glow" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="3.5" /></filter>
        </defs>
        <image key={theme.picture} href={theme.picture} width="380" height="560" preserveAspectRatio="none" onError={event => { event.currentTarget.style.display = 'none'; }} />
        <g aria-hidden="true" className="pointer-events-none">
          {[0, 1, 2, 3, 4, 5].map(i => <circle key={i} cx={24 + i * 63} cy={18 + (i % 3) * 18} r={theme.code === 'theme_snow' ? 2 : 1.3} fill={theme.mark} className={theme.code === 'theme_snow' ? 'sr-map-snow' : 'sr-map-twinkle'} style={{ animationDelay: `${-i * 1.7}s` }} />)}
          {['theme_forest', 'theme_night', 'theme_snow'].includes(theme.code) && <ellipse cx="140" cy="265" rx="115" ry="9" fill={theme.mark} opacity="0.08" className="sr-map-mist" />}
        </g>
        <path d={road.d} fill="none" stroke="#13100E" strokeWidth="31" opacity="0.4" filter="url(#sr-glow)" transform="translate(0 3)" />
        <path d={road.d} fill="none" stroke={theme.roadEdge} strokeWidth={theme.code === 'theme_neon' ? 9 : 27} strokeLinecap="round" strokeLinejoin="round" opacity="0.9" filter={theme.scenery === 'grid' ? 'url(#sr-glow)' : undefined} />
        <path ref={pathRef} d={road.d} fill="none" stroke={theme.road} strokeWidth={theme.code === 'theme_neon' ? 3 : 22} strokeLinecap="round" strokeLinejoin="round" />
        {progress && progress.length > 0 && <>
          <path d={road.d} fill="none" stroke={theme.progress} strokeWidth="17" strokeLinecap="round" opacity="0.35" filter="url(#sr-glow)" strokeDasharray={`${progress.length} ${progress.total}`} />
          <path d={road.d} fill="none" stroke={theme.progress} strokeWidth="17" strokeLinecap="round" opacity="0.42" strokeDasharray={`${progress.length} ${progress.total}`} />
        </>}
        <path d={road.d} fill="none" stroke={theme.dash} strokeWidth={theme.code === 'theme_neon' ? 1 : 7} strokeDasharray={theme.code === 'theme_neon' ? undefined : '1 18'} opacity="0.4" />
        {[road.start, road.finish].map((point, index) => {
          const label = endpointLabel(road, !!index);
          return <g key={index} data-endpoint={index ? 'finish' : 'start'}>
            <g data-endpoint-line="" transform={`translate(${point.x} ${point.y}) rotate(${endAngles[index]})`}>
              {!index ? <path d={theme.code === 'theme_neon' ? 'M0 -4.5V4.5' : 'M0 -11V11'} stroke="#F4E8D0" strokeWidth="2" />
                : theme.code === 'theme_neon' ? <>
                  <path d="M0 -4.5V4.5" stroke={theme.progress} strokeWidth="5" filter="url(#sr-glow)" />
                  <path d="M0 -4.5V4.5" stroke="#F4E8D0" strokeWidth="2" />
                </> : Array.from({ length: 12 }, (_, tile) => <rect key={tile} x={Math.floor(tile / 6) * (22 / 6) - 22 / 6} y={tile % 6 * (22 / 6) - 11} width={22 / 6} height={22 / 6} fill={(tile % 6 + Math.floor(tile / 6)) % 2 ? '#13100E' : '#F4E8D0'} />)}
            </g>
            {!!index && <g data-endpoint-label="" transform={`translate(${label.x} ${label.y})`}>
              {!!index && <path d="M1 12V2L9 4.5L1 7" fill="#F4E8D0" stroke="#13100E" strokeWidth="1" />}
              <text x={index ? 12 : 3} y="12" fontSize="11" fontWeight="700" fill="#F4E8D0" stroke="#13100E" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke">{compactSteps(race.goal)}</text>
            </g>}
          </g>;
        })}
        {trails.map(trail => {
          const style = trailStyle(users.find(user => user.id === trail.id)?.equipped?.trail);
          if (!style) return null;
          return <g key={trail.id} aria-hidden="true" data-trail={trail.id}>{trail.points.map((point, index) => {
            const color = style.colors[index % style.colors.length], delay = `${index * 0.22}s`, box = { transformBox: 'fill-box' as const, transformOrigin: 'center', animationDelay: delay };
            return style.glyph === 'ring' ? <circle key={index} cx={point.x} cy={point.y} r={5 - index * 0.5} fill="none" stroke={color} strokeWidth="1.6" className="sr-trail" style={box} />
              : style.glyph ? <text key={index} x={point.x} y={point.y + 4} textAnchor="middle" fontSize={13 - index} fill={color} className="sr-trail" style={box}>{style.glyph}</text>
                : <circle key={index} cx={point.x} cy={point.y} r={5.5 - index * 0.7} fill={color} className="sr-trail" style={box} />;
          })}</g>;
        })}
      </svg>

      {marks.map(mark => <button key={mark.fraction} type="button" data-milestone={mark.fraction} aria-expanded={milestone === mark.fraction}
        aria-label={`${formatSteps(Math.ceil(race.goal * mark.fraction))} step milestone`} onClick={() => { setSelected(null); setMilestone(current => current === mark.fraction ? null : mark.fraction); }}
        className="absolute z-10 w-10 h-10 -translate-x-1/2 -translate-y-1/2 grid place-items-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F4E8D0]"
        style={{ left: `${mark.point.x / road.width * 100}%`, top: `${mark.point.y / road.height * 100}%` }}>
        <span className="w-[26px] h-[26px] grid place-items-center rounded-full border border-[#D8C494] bg-ink-900 text-[#F4E8D0] shadow-lg text-[9px] font-bold tabular-nums">{compactSteps(Math.ceil(race.goal * mark.fraction))}</span>
      </button>)}
      <div className="absolute z-[500]" data-sr-replay data-corner={road.replayCorner}
        style={{ width: `${40 / road.width * 100}%`, height: `${40 / road.height * 100}%`,
          left: road.replayCorner.endsWith('left') ? `${8 / road.width * 100}%` : undefined,
          right: road.replayCorner.endsWith('right') ? `${8 / road.width * 100}%` : undefined,
          top: road.replayCorner.startsWith('top') ? `${8 / road.height * 100}%` : undefined,
          bottom: road.replayCorner.startsWith('bottom') ? `${8 / road.height * 100}%` : undefined }}>
        <button type="button" className="w-full h-full rounded-full bg-brand-500 text-ink-950 shadow-lg grid place-items-center" aria-label={replay === null ? 'Play the month' : 'Close month replay'} onClick={() => { if (replay !== null) closeReplay(); else { closeCard(); setReplay(0); setPlaying(!reduced); } }}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">{replay === null ? <path d="m8 5 11 7-11 7z" fill="currentColor" /> : <path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="2" />}</svg>
        </button>
      </div>
      {users.map(user => {
        const place = byId.get(user.id);
        if (!place) return null;
        const rank = rankOf.get(user.id) || place.rank;
        const leader = user.id === leaderId;
        const labelled = user.me && selected !== user.id;
        const labelText = `${user.me ? 'You' : firstName(user.displayName)} · ${compactSteps(user.total)}`;
        const label = racerLabel(place, placements, road, leaderId, Math.min(114, labelText.length * 6 + 10), [
          ...marks.map(mark => ({ x: mark.point.x - 17, y: mark.point.y - 17, width: 34, height: 34 })),
          ...placements.filter(item => emoteGlyph(users.find(racer => racer.id === item.id)?.equipped?.emote)).map(item => ({ x: item.x + (item.x < road.width / 2 ? 17 : -43), y: item.y - 16, width: 26, height: 32 })),
        ]);
        const emote = emoteGlyph(user.equipped?.emote);
        return (
          <button key={user.id} type="button" data-racer={user.id} aria-expanded={selected === user.id} aria-controls={selected === user.id ? 'sr-map-card' : undefined} onClick={() => select(user.id)}
            aria-label={`${user.displayName}, rank ${rank}, ${stepCount(user.total)}${user.level ? `, level ${user.level}` : ''}`}
            className="absolute -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-ink-950 shadow-[0_3px_8px_#13100E] focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
            style={{ left: `${(place.x / road.width) * 100}%`, top: `${(place.y / road.height) * 100}%`, width: `${(MARKER / road.width) * 100}%`, aspectRatio: '1', zIndex: (user.me ? 200 : 100) - rank + (selected === user.id ? 300 : 0) }}>
            <GameAvatar user={user} frame={user.equipped?.frame} className={cx('!block w-full h-full shadow-[0_4px_14px_rgba(0,0,0,0.6)]', !user.equipped?.frame && cx('ring-[2.5px]', leader ? 'ring-amber-400' : user.me ? 'ring-brand-400' : 'ring-white/80'))} />
            {leader && <Crown className="absolute left-1/2 -translate-x-1/2 -top-[25%] w-[62%] drop-shadow" />}
            <span className={cx('absolute bottom-0 right-0 min-w-[18px] h-[18px] px-1 rounded-full grid place-items-center text-[10px] font-bold border border-ink-950',
              rank === 1 ? 'bg-amber-400 text-amber-950' : rank === 2 ? 'bg-slate-300 text-slate-900' : rank === 3 ? 'bg-orange-400 text-orange-950' : 'bg-ink-700 text-slate-200')}>{rank}</span>
            {user.reachedGoalAt && <span className="absolute top-0 left-0 w-[16px] h-[16px] rounded-full grid place-items-center bg-accent-green text-ink-950 border border-ink-950"><Icon.Check size={10} /></span>}
            {emote && <span className="absolute top-[20%] w-[59%] h-[59%] rounded-full grid place-items-center bg-ink-900 border border-[#F4E8D0]/80 text-[11px] leading-none sr-bob" style={place.x < road.width / 2 ? { left: '90%' } : { right: '90%' }} aria-hidden="true"><GameIcon name={emote} size={22} /></span>}
            {labelled && <span className="absolute truncate" data-sr-label="" data-side={label.side}
              style={{ left: `${(label.x - place.x + MARKER / 2) / MARKER * 100}%`, top: `${(label.y - place.y + MARKER / 2) / MARKER * 100}%`, width: `${label.width / MARKER * 100}%`, height: `${label.height / MARKER * 100}%` }}>
              {labelText}</span>}
          </button>
        );
      })}
      <svg viewBox={`0 0 ${road.width} ${road.height}`} className="absolute inset-0 w-full h-full z-[500] pointer-events-none" aria-hidden="true" data-start-overlay="">
        <g data-endpoint-label="start" transform={`translate(${endpointLabel(road, false).x} ${endpointLabel(road, false).y})`}>
          <text x="3" y="12" fontSize="11" fontWeight="700" fill="#F4E8D0" stroke="#13100E" strokeWidth="3" strokeLinejoin="round" paintOrder="stroke">START</text>
        </g>
      </svg>
      {(person || milestone !== null) && <div id="sr-map-card" data-sr-card data-edge={edge} role="region" aria-live={playing ? 'off' : 'polite'} aria-label={person ? `${person.displayName} race details` : 'Milestone details'}
        className={cx('absolute inset-x-2 z-[600] rounded-2xl border border-edge bg-ink-950/95 p-3 text-xs text-slate-300 shadow-float max-h-[43%] overflow-y-auto', edge === 'top' ? 'top-2' : 'bottom-2')}
        // Reserve the fixed replay corner, including its focus ring at the 460px maximum map width.
        style={road.replayCorner.startsWith(edge) ? { [edge]: 64 } : undefined}>
        {person ? <>
          <div className="flex items-center gap-2"><GameAvatar user={person} frame={person.equipped?.frame} className="w-10 h-10" /><div className="min-w-0 flex-1"><p className="font-bold text-white flex gap-1"><span className="truncate">{person.me ? 'You' : person.displayName}</span><span className="shrink-0">· #{rankOf.get(person.id)}</span></p><p>{stepCount(person.total)}</p></div></div>
          <p className="mt-1">{replay === 0 ? 'At the start' : replayDay ? `${shortDayLabel(replayDay)}: ${stepCount((person.daily ?? []).find(day => day.day === replayDay)?.steps || 0)}` : race.dayOfMonth !== null ? `Today: ${stepCount((person.daily ?? []).find(day => day.day === days.at(-1))?.steps || 0)}` : person.best ? `Best day: ${formatSteps(person.best.steps)} · ${shortDayLabel(person.best.day)}` : 'No steps yet'}</p>
          {finished ? <p className="mt-1">{next ? next.total === person.total ? `Level with ${firstName(next.displayName)}` : `Finished ${formatSteps(Math.max(0, next.total - person.total))} behind ${firstName(next.displayName)}` : 'Won the month'} · {person.total >= race.goal ? 'Goal reached' : `${formatSteps(race.goal - person.total)} short of the goal`}</p>
            : person.me ? <p className="mt-1">{next ? `${stepCount(Math.max(0, next.total - person.total) + 1)} to pass ${firstName(next.displayName)} · ` : person.total > 0 ? 'You’re leading · ' : ''}{person.total >= race.goal ? 'Goal reached' : `${formatSteps(race.goal - person.total)} to the goal`}</p>
            : mine && <p className="mt-1">{person.total === mine.total ? 'Level with you' : `${formatSteps(Math.abs(person.total - mine.total))} ${person.total > mine.total ? 'ahead of' : 'behind'} you`}</p>}
          <div className="flex gap-2 mt-2">
            {!person.me && game.v2 && <button type="button" className="btn-secondary min-h-10 flex-1" aria-disabled={cheering} onClick={() => void cheer(person)}><GameIcon name="megaphone" />{cheering ? 'Cheering…' : 'Cheer'}</button>}
            <button type="button" className="btn-secondary min-h-10 flex-1" onClick={() => game.openPerson((race.users as Racer[]).find(user => user.id === person.id) || person)}>Profile</button>
          </div>
        </> : <>
          <p className="font-semibold text-white">{stepCount(threshold)}</p>
          <div className="flex gap-1 mt-2 flex-wrap" aria-label="Racers who passed">{users.filter(user => user.total >= threshold && threshold > 0).map(user => <GameAvatar key={user.id} user={user} className="w-8 h-8" alt={user.displayName} />)}</div>
          {mine && <p className="mt-2">{passed ? `You passed this on ${shortDayLabel(passed)}` : mine.total >= threshold && threshold > 0 ? 'You passed this milestone' : finished ? 'Not reached' : `${stepCount(Math.max(0, threshold - mine.total))} to go`}</p>}
        </>}
      </div>}

      </div>
      {replay !== null && <div className="rounded-2xl bg-ink-950 p-3 flex items-center gap-3" data-sr-replay-panel>
        <span className="text-xs text-white tabular-nums shrink-0">{replayDay ? shortDayLabel(replayDay) : 'Start'}</span>
        <input type="range" min="0" max={days.length} step="1" value={Math.ceil(replay)} aria-label="Replay day" aria-valuetext={replayDay ? shortDayLabel(replayDay) : 'Start'} className="sr-replay-range block w-full min-w-0 h-10" onChange={event => { setPlaying(false); setReplay(Number(event.target.value)); closeCard(); }} />
      </div>}
    </div>
  );
}

function RaceLegend({ race }: { race: StepRaceData }) {
  const game = useGame();
  const users = racing(race.users as Racer[], user => user.total);
  if (!users.length) return <p className="text-sm text-slate-500 text-center py-6">{race.dayOfMonth === null ? 'Nobody walked in this month.' : 'Nobody has walked yet this month.'}</p>;
  return (
    <ol className="grid grid-cols-[minmax(0,1fr)] gap-2">
      {users.map((user, index) => {
        const ahead = index > 0 ? users[index - 1] : null;
        const gap = ahead ? ahead.total - user.total : 0;
        const percent = Math.round(raceFraction(user.total, race.goal) * 100);
        return (
          <li key={user.id} aria-current={user.me ? 'true' : undefined}>
            <button type="button" onClick={() => game.openPerson(user)} aria-label={`${user.displayName}, rank ${index + 1}. Open profile`}
              className={cx('card w-full text-left p-3 flex items-center gap-3 sr-press-fx outline-none focus-visible:ring-2 focus-visible:ring-brand-400', user.me && '!border-brand-500')}>
              <span className={cx('w-6 text-center text-sm font-bold tabular-nums shrink-0', index === 0 && user.total > 0 ? 'text-accent-amber' : 'text-slate-500')}>{index + 1}</span>
              <GameAvatar user={user} frame={user.equipped?.frame} className="w-10 h-10" />
              <span className="min-w-0 flex-1 block">
                <span className="flex items-baseline justify-between gap-2">
                  <span className="font-semibold text-white truncate">{user.displayName}{user.me && <span className="text-brand-300 font-medium"> · you</span>}</span>
                  <span className="font-bold text-white tabular-nums shrink-0">{formatSteps(user.total)}</span>
                </span>
                <span className="mt-1.5 block h-1.5 rounded-full bg-white/[0.06] overflow-hidden" role="img" aria-label={`${percent}% of the monthly goal`}>
                  <span className={cx('block h-full rounded-full transition-[width] duration-700 motion-reduce:transition-none', user.reachedGoalAt ? 'bg-accent-green' : 'bg-brand-500')} style={{ width: `${Math.max(user.total > 0 ? 2 : 0, percent)}%` }} />
                </span>
                <span className="mt-1 flex items-center gap-x-3 flex-wrap text-[11px] text-slate-400 tabular-nums">
                  <span>{percent}%</span>
                  {user.level ? <span className="text-brand-300">Lv {user.level}</span> : null}
                  {user.reachedGoalAt ? <span className="text-accent-green">Finished {dayLabel(user.reachedGoalAt)}</span>
                    : ahead && gap > 0 ? <span>{formatSteps(gap)} behind {firstName(ahead.displayName)}</span>
                      : ahead ? <span>Level with {firstName(ahead.displayName)}</span>
                        : user.total > 0 ? <span className="text-accent-amber">Leading</span> : null}
                  {user.best && <span className="ml-auto text-slate-500">Best {formatSteps(user.best.steps)} · {dayLabel(user.best.day)}</span>}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

function Podium({ month, podium }: { month: string; podium: PodiumUser[] }) {
  if (!podium.length) return null;
  const order = [podium[1], podium[0], podium[2]]; // classic order: 2nd, 1st, 3rd
  const height = ['h-14', 'h-20', 'h-10'], medal = ['bg-slate-300 text-slate-900', 'bg-amber-400 text-amber-950', 'bg-orange-400 text-orange-950'], place = [2, 1, 3];
  return (
    <section className="card p-4" aria-label={`${monthLabel(month)} podium`}>
      <h3 className="text-sm font-semibold text-white">Last month’s podium</h3>
      <p className="text-xs text-slate-500">{monthLabel(month)}</p>
      <div className="mt-4 grid grid-cols-3 gap-2 items-end max-w-sm mx-auto">
        {order.map((user, index) => (
          <div key={place[index]} className="flex flex-col items-center min-w-0">
            {user && <>
              <div className="relative">
                {place[index] === 1 && <Crown className="absolute left-1/2 -translate-x-1/2 -top-4 w-7 z-10" />}
                <GameAvatar user={user} className={cx(place[index] === 1 ? 'w-16 h-16 ring-amber-400' : 'w-12 h-12 ring-white/30', 'ring-2')} />
              </div>
              <div className="mt-1.5 text-xs font-semibold text-white truncate max-w-full">{firstName(user.displayName)}</div>
              <div className="text-[11px] text-slate-400 tabular-nums">{formatSteps(user.total)}</div>
            </>}
            <div className={cx('mt-1.5 w-full rounded-t-lg grid place-items-start justify-center pt-1.5 bg-ink-700 border border-b-0 border-ink-500', height[index], !user && 'opacity-30')}>
              <span className={cx('w-5 h-5 rounded-full grid place-items-center text-[11px] font-bold', medal[index])}>{place[index]}</span>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Remembers the last leader this device saw (per month) so a change can be celebrated once. */
function useLeadChange(race: StepRaceData, isCurrent: boolean): Racer | null {
  const [changed, setChanged] = useState<Racer | null>(null);
  const leader = (racing(race.users, user => user.total)[0] ?? null) as Racer | null;
  useEffect(() => {
    if (!isCurrent || !leader) { setChanged(null); return; }
    const key = `steprace.leader.${race.month}`;
    try {
      const seen = localStorage.getItem(key);
      if (seen && seen !== String(leader.id)) setChanged(leader);
      localStorage.setItem(key, String(leader.id));
    } catch { /* private mode: no highlight, no harm */ }
  }, [isCurrent, leader?.id, race.month]); // eslint-disable-line react-hooks/exhaustive-deps
  return changed;
}

export function RaceTab({ race, current, month, onMonth, loading, failed, onRetry }: { race: StepRaceData; current: string; month: string; onMonth: (month: string) => void; loading: boolean; failed?: boolean; onRetry?: () => void }) {
  const game = useGame();
  const oldest = shiftMonth(current, -24);
  const mine = (race.users as Racer[]).find(user => user.me);
  const theme = themePalette(game.me?.equipped.theme ?? mine?.equipped?.theme);
  const newLeader = useLeadChange(race, race.month === current);
  return (
    <div>
      <div className="flex items-center justify-between gap-2 mb-3">
        <button type="button" className="icon-btn !w-10 !h-10" aria-label="Previous month" disabled={month <= oldest} onClick={() => onMonth(shiftMonth(month, -1))}><Icon.ChevronLeft size={18} /></button>
        <div className="text-center min-w-0">
          <div className="font-semibold text-white flex items-center justify-center gap-2">{monthLabel(race.month)}{loading && <Spinner size={14} />}</div>
          <div className="text-xs text-slate-400">{daysLeftLabel(race.daysInMonth, race.dayOfMonth)} · goal {formatSteps(race.goal)}</div>
        </div>
        <button type="button" className="icon-btn !w-10 !h-10" aria-label="Next month" disabled={month >= current} onClick={() => onMonth(shiftMonth(month, 1))}><Icon.ChevronRight size={18} /></button>
      </div>
      {failed && !loading && (
        <p className="mb-3 text-center text-sm text-slate-300" role="alert">Couldn’t load {monthLabel(month)}. <button type="button" className="px-2 py-2 font-semibold text-brand-300 underline" onClick={onRetry}>Try again</button></p>
      )}
      {newLeader && (
        <div className="sr-pop mb-3 rounded-2xl border border-accent-amber/60 bg-ink-700 px-3.5 py-2.5 flex items-center gap-2.5" role="status">
          <Crown className="w-6 shrink-0" />
          <p className="text-sm font-semibold text-white min-w-0 truncate">{newLeader.me ? 'You took the lead!' : `${firstName(newLeader.displayName)} took the lead!`}</p>
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[minmax(0,460px)_minmax(0,1fr)] lg:items-start">
        <RaceRoad key={race.month} race={race} theme={theme} />
        <div className="grid gap-4 min-w-0">
          {mine && mine.total === 0 && <p className="text-sm text-slate-400">{race.month === current ? "You're not in the race yet. Your first steps put you in." : "You didn't walk in this race."}</p>}
          <RaceLegend race={race} />
          <Podium month={race.previous.month} podium={race.previous.podium} />
        </div>
      </div>
    </div>
  );
}
