// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { RaceRoad, RaceTab } from '../src/pages/steprace/Race';
import { sampleRoadPoints, roadFor } from '../src/lib/steprace';
import { sampleRoad } from './steprace-path';
import { themePalette } from '../src/lib/steprace-cosmetics';
import { gameApi } from '../src/lib/steprace-api';
import { StepsApiError, type StepRaceData } from '../src/lib/steps-api';
import { GameContext, type Game } from '../src/pages/steprace/ui';
import { FxProvider } from '../src/lib/steprace-fx';

const person = (id: number, total: number) => ({ id, username: `p${id}`, displayName: `Person ${id}`, avatarColor: '#de7a4a', avatarUrl: '/avatar.png', me: id === 2, total,
  daily: total === 0 ? [] : [{ day: '2026-12-01', steps: id === 2 ? 300 : 10 }, { day: '2026-12-02', steps: total - (id === 2 ? 300 : 10) }], best: null, reachedGoalAt: null });
const race: StepRaceData = { month: '2026-12', daysInMonth: 31, dayOfMonth: 2, goal: 1000, users: [person(1, 900), person(2, 400), person(3, 0)], previous: { month: '2026-11', podium: [] } };
let game: Game;
const tree = (data = race, theme = 'theme_night') => <GameContext.Provider value={game}><FxProvider><RaceRoad race={data} theme={themePalette(theme)} /></FxProvider></GameContext.Provider>;
const racer = (id: number) => document.querySelector(`[data-racer="${id}"]`) as HTMLButtonElement;
const map = () => document.querySelector('[data-theme]')!;
beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Object.defineProperty(SVGElement.prototype, 'getTotalLength', { configurable: true, value: () => 1000 });
  Object.defineProperty(SVGElement.prototype, 'getPointAtLength', { configurable: true, value: (length: number) => ({ x: 82 + length * .2, y: 490 - length * .4 }) });
  game = { me: null, v2: true, setMe: vi.fn(), refreshMe: vi.fn(), summary: null, tokenMode: false, standalone: false, goTab: vi.fn(), openProfile: vi.fn(), openPerson: vi.fn(), sendGiftTo: vi.fn() };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('landscape race map', () => {
  it('hides my redundant label while my card is open and keeps START above the pack', () => {
    render(tree());
    expect(racer(2).querySelector('[data-sr-label]')).toBeTruthy();
    fireEvent.click(racer(2));
    expect(racer(2).querySelector('[data-sr-label]')).toBeNull();
    fireEvent.click(map());
    expect(racer(2).querySelector('[data-sr-label]')).toBeTruthy();
    expect(document.querySelector('[data-start-overlay]')!.getAttribute('class')).toContain('z-[500]');
  });
  it('handles absent daily rows, singular counts and a finished tie', () => {
    const data = { ...race, users: [{ ...person(1, 1), displayName: 'Ann' }, { ...person(2, 1), daily: undefined! }] };
    const view = render(tree(data));
    expect(racer(2).getAttribute('aria-label')).toContain('1 step');
    fireEvent.click(racer(2));
    expect(screen.getByText('1 step')).toBeTruthy();
    expect(screen.getByText('Today: 0 steps')).toBeTruthy();
    expect(screen.getByText('1 step to pass Ann · 999 to the goal')).toBeTruthy();
    view.rerender(tree({ ...data, dayOfMonth: null }));
    expect(screen.getByText('Level with Ann · 999 short of the goal')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } });
    expect(racer(2)).toBeNull();
  });

  it('selects the exact visible pack member before cycling repeated taps', () => {
    render(tree({ ...race, users: [person(1, 400), person(2, 400), person(3, 400)] }));
    fireEvent.click(racer(1)); fireEvent.click(racer(3));
    expect(screen.getByRole('region', { name: 'Person 3 race details' })).toBeTruthy();
    fireEvent.click(racer(3));
    expect(screen.getByRole('region', { name: 'Person 1 race details' })).toBeTruthy();
    fireEvent.click(racer(1));
    expect(screen.getByRole('region', { name: 'Person 2 race details' })).toBeTruthy();
    fireEvent.click(racer(2)); expect(screen.queryByRole('region')).toBeNull();
  });
  it('reserves the replay corner for racer and milestone cards in every theme', () => {
    const view = render(tree());
    for (const theme of ['night', 'forest', 'beach', 'neon', 'snow']) {
      view.rerender(tree(race, `theme_${theme}`));
      for (const replay of [false, true]) {
        if (replay) { fireEvent.click(screen.getByRole('button', { name: 'Play the month' })); fireEvent.change(screen.getByRole('slider'), { target: { value: '2' } }); }
        for (const button of [racer(1), racer(2), screen.getByRole('button', { name: '750 step milestone' })]) {
          fireEvent.click(button);
          const card = screen.getByRole('region');
          const edge = card.getAttribute('data-edge')!;
          if (roadFor(`theme_${theme}`).replayCorner.startsWith(edge)) expect(card.style.getPropertyValue(edge)).toBe('64px');
          expect(screen.getByRole('button', { name: replay ? 'Close month replay' : 'Play the month' })).toBeTruthy();
          fireEvent.click(map());
        }
        if (replay) fireEvent.click(screen.getByRole('button', { name: 'Close month replay' }));
      }
    }
  });
  it('never queries live geometry on replay ticks and reuses a sampled theme', () => {
    vi.useFakeTimers();
    const read = vi.spyOn(SVGElement.prototype as any, 'getPointAtLength');
    const view = render(tree());
    expect(read).toHaveBeenCalledTimes(501);
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    act(() => vi.advanceTimersByTime(800));
    expect(read).toHaveBeenCalledTimes(501);
    view.rerender(tree(race, 'theme_forest'));
    expect(read).toHaveBeenCalledTimes(1002);
    view.rerender(tree());
    expect(read).toHaveBeenCalledTimes(1002);
  });
  it('pauses offscreen animation and replay, removes the masked shimmer, and disconnects', () => {
    vi.useFakeTimers();
    let intersect: (entries: { isIntersecting: boolean }[]) => void = () => {};
    const disconnect = vi.fn(), observe = vi.fn();
    vi.stubGlobal('IntersectionObserver', class { constructor(cb: typeof intersect) { intersect = cb; } observe = observe; disconnect = disconnect; });
    const view = render(tree());
    expect(observe).toHaveBeenCalledWith(map());
    expect(map().querySelector('mask,.sr-map-shimmer')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    act(() => intersect([{ isIntersecting: false }]));
    expect(map().getAttribute('data-paused')).toBe('true');
    act(() => vi.advanceTimersByTime(1000));
    expect(map().getAttribute('data-replay-day')).toBe('0');
    act(() => intersect([{ isIntersecting: true }]));
    act(() => vi.advanceTimersByTime(400));
    expect(Number(map().getAttribute('data-replay-day'))).toBeGreaterThan(0);
    view.unmount(); expect(disconnect).toHaveBeenCalled();
  });
  it('retains Cheer focus while pending and handles Escape globally except over a dialog', async () => {
    let resolve!: (value: any) => void;
    const send = vi.spyOn(gameApi, 'sendGift').mockImplementation(() => new Promise(done => { resolve = done; }));
    render(tree()); fireEvent.click(racer(1));
    const button = screen.getByRole('button', { name: 'Cheer' }); button.focus();
    fireEvent.click(button); fireEvent.click(button);
    expect(send).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute('disabled')).toBe(false);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(button);
    fireEvent.keyDown(button, { key: 'Escape' });
    expect(document.activeElement).toBe(racer(1));
    fireEvent.click(racer(1));
    const dialog = document.createElement('div'); dialog.setAttribute('aria-modal', 'true'); document.body.append(dialog);
    fireEvent.keyDown(document.body, { key: 'Escape' }); expect(screen.queryByRole('region')).toBeTruthy();
    dialog.remove(); fireEvent.keyDown(document.body, { key: 'Escape' }); expect(screen.queryByRole('region')).toBeNull();
    await act(async () => resolve({ me: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    fireEvent.keyDown(document.body, { key: 'Escape' }); expect(map().getAttribute('data-replay-day')).toBe('live');
  });
  it('uses past wording, goal reached, and a separate unshrinking title rank', () => {
    const data = { ...race, dayOfMonth: null, users: [{ ...person(1, 901), displayName: 'Ann' }, person(2, 400)] };
    const view = render(tree(data)); fireEvent.click(racer(2));
    expect(screen.getByText('Finished 501 behind Ann · 600 short of the goal')).toBeTruthy();
    expect(screen.getByText('· #2').className).toContain('shrink-0');
    fireEvent.click(racer(1)); expect(screen.getByText(/Won the month/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '750 step milestone' })); expect(screen.getByText('Not reached')).toBeTruthy();
    for (const dayOfMonth of [null, 2]) {
      view.rerender(tree({ ...data, dayOfMonth, goal: 400 })); fireEvent.click(racer(2));
      expect(screen.getByRole('region').textContent).toContain('Goal reached');
      expect(screen.getByRole('region').textContent).not.toContain('0 to the goal');
      fireEvent.click(map());
    }
  });
  it('silences card announcements during playback', () => {
    vi.useFakeTimers(); render(tree());
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    act(() => vi.advanceTimersByTime(800)); fireEvent.click(racer(2));
    expect(screen.getByRole('region').getAttribute('aria-live')).toBe('off');
    fireEvent.change(screen.getByRole('slider'), { target: { value: '2' } }); fireEvent.click(racer(2));
    expect(screen.getByRole('region').getAttribute('aria-live')).toBe('polite');
  });
  it('fills the viewBox, retains the gradient on image failure, and puts info opposite the racer', () => {
    render(tree());
    const picture = document.querySelector('image')!;
    expect(picture.getAttribute('preserveAspectRatio')).toBe('none');
    expect(picture.getAttribute('href')).toBe('/art/steprace/map-night.webp');
    fireEvent.error(picture);
    expect((picture as SVGElement).style.display).toBe('none');
    expect((map() as HTMLElement).style.background).toContain('linear-gradient');
    fireEvent.click(racer(1));
    const card = screen.getByRole('region', { name: 'Person 1 race details' });
    expect(card.getAttribute('data-edge')).toBe('bottom');
    expect(within(card).getByText('500 ahead of you')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Profile' }));
    expect(game.openPerson).toHaveBeenCalledWith(race.users[0]);
    fireEvent.click(racer(1));
    expect(screen.queryByRole('region')).toBeNull();
    fireEvent.click(racer(2));
    expect(screen.getByRole('region').getAttribute('data-edge')).toBe('top');
    expect(screen.queryByRole('button', { name: 'Cheer' })).toBeNull();
    expect(screen.getByText('501 steps to pass Person · 600 to the goal')).toBeTruthy();
    fireEvent.keyDown(racer(2), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(racer(1));
    expect(screen.getByRole('region', { name: 'Person 1 race details' })).toBeTruthy();
    expect(racer(3)).toBeNull();
    fireEvent.keyDown(racer(1), { key: 'ArrowLeft' });
    fireEvent.keyDown(racer(2), { key: 'Escape' });
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('resamples placements, milestones, trails and progress when the theme changes, including during replay', () => {
    const cache = new Map<string, ReturnType<typeof sampleRoad>>();
    const geometry = (element: SVGElement) => {
      const d = element.getAttribute('d')!;
      if (!cache.has(d)) cache.set(d, sampleRoad(d));
      return cache.get(d)!;
    };
    Object.defineProperty(SVGElement.prototype, 'getTotalLength', { configurable: true, value: function(this: SVGElement) { return geometry(this).length; } });
    Object.defineProperty(SVGElement.prototype, 'getPointAtLength', { configurable: true, value: function(this: SVGElement, length: number) { return geometry(this).pointAt(length); } });
    const data = { ...race, users: race.users.map(user => ({ ...user, equipped: { trail: 'trail_spark' } })) };
    const view = render(tree(data));
    let previous = '';
    for (const replay of [false, true]) {
      if (replay) { fireEvent.click(screen.getByRole('button', { name: 'Play the month' })); fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } }); }
      for (const theme of ['night', 'forest', 'beach', 'neon', 'snow']) {
        view.rerender(tree(data, `theme_${theme}`));
        const road = roadFor(`theme_${theme}`), raw = sampleRoad(road.d);
        const path = { length: raw.length, pointAt: sampleRoadPoints(raw.length, raw.pointAt).pointAt };
        const position = racer(2).getAttribute('style')!;
        expect(position).not.toBe(previous); previous = position;
        const mark = document.querySelector<HTMLElement>('[data-milestone="0.25"]')!;
        expect(parseFloat(mark.style.left)).toBeCloseTo(path.pointAt(path.length / 4).x / road.width * 100, 4);
        expect(parseFloat(mark.style.top)).toBeCloseTo(path.pointAt(path.length / 4).y / road.height * 100, 4);
        expect(document.querySelector('[data-sr-replay]')!.getAttribute('data-corner')).toBe(road.replayCorner);
        const progress = document.querySelector('path[stroke-width="17"]')!;
        expect(Number(progress.getAttribute('stroke-dasharray')!.split(' ')[0])).toBeCloseTo(path.length * (replay ? .3 : .4), 4);
        const trail = document.querySelector('[data-trail="2"] circle')!;
        expect(Number(trail.getAttribute('cx'))).toBeCloseTo(path.pointAt(path.length * (replay ? .3 : .4) - 44 * .45 - 11).x, 4);
        if (replay) expect(screen.getByRole('slider').closest('[data-theme]')).toBeNull();
      }
    }
  });
  it('shows who passed and the personal crossing date or remaining steps', () => {
    render(tree());
    fireEvent.click(screen.getByRole('button', { name: '250 step milestone' }));
    expect(screen.getByText('You passed this on 1 Dec')).toBeTruthy();
    expect(within(screen.getByLabelText('Racers who passed')).getAllByRole('img')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: '750 step milestone' }));
    expect(screen.getByText('350 steps to go')).toBeTruthy();
    fireEvent.click(map());
    expect(screen.queryByRole('region')).toBeNull();
  });
  it('uses compact round medallions but keeps exact counts in the card', () => {
    render(tree({ ...race, goal: 310000 }));
    for (const [full, compact] of [['77,500', '78k'], ['155,000', '155k'], ['232,500', '233k']]) {
      const button = screen.getByRole('button', { name: `${full} step milestone` });
      expect(button.textContent).toBe(compact);
      expect(button.className).toContain('w-10 h-10');
      expect(button.className).toContain('rounded-full focus:outline-none focus-visible:ring-2');
      expect(button.firstElementChild!.className).toContain('w-[26px] h-[26px]');
      fireEvent.click(button);
      expect(screen.getByRole('region').textContent).toContain(full);
    }
  });
  it('anchors rotated finish and start lines and outlined labels to every route', () => {
    const view = render(tree({ ...race, goal: 310000 }));
    for (const name of ['night', 'forest', 'beach', 'neon', 'snow']) {
      view.rerender(tree({ ...race, goal: 310000 }, `theme_${name}`));
      const road = roadFor(`theme_${name}`);
      for (const end of ['start', 'finish'] as const) {
        const group = document.querySelector(`[data-endpoint="${end}"]`)!;
        expect(group.querySelector('[data-endpoint-line]')!.getAttribute('transform')).toContain(`translate(${road[end].x} ${road[end].y}) rotate(`);
        const text = (end === 'start' ? document.querySelector('[data-start-overlay]')! : group).querySelector('text')!;
        expect(text.textContent).toBe(end === 'finish' ? '310k' : 'START');
        expect(text.getAttribute('paint-order')).toBe('stroke');
        expect(text.getAttribute('font-size')).toBe('11');
        expect(group.querySelector('[data-endpoint-label] rect')).toBeNull();
      }
      expect(document.querySelectorAll('[data-endpoint="finish"] rect')).toHaveLength(name === 'neon' ? 0 : 12);
    }
  });
  it('gives equipped emotes a readable icon on a plain ringed circle', () => {
    render(tree({ ...race, users: race.users.map(user => ({ ...user, equipped: { emote: 'emote_wave' } })) }));
    const bubble = racer(2).querySelector('.sr-bob')!;
    expect(bubble).toBeTruthy();
    expect(bubble.className).toContain('w-[59%] h-[59%]');
    expect((bubble as HTMLElement).style.left).toBe('90%');
    expect(bubble.className).toContain('bg-ink-900 border');
    expect((bubble.querySelector('[data-game-icon]') as HTMLElement).style.width).toBe('22px');
  });
  it('uses the existing cheer endpoint and friendly limit message, and returns focus on Escape', async () => {
    const send = vi.spyOn(gameApi, 'sendGift').mockRejectedValue(new StepsApiError(429, 'cheer_limit'));
    render(tree());
    fireEvent.click(racer(1));
    const cheer = screen.getByRole('button', { name: 'Cheer' });
    await act(async () => { fireEvent.click(cheer); });
    expect(send).toHaveBeenCalledWith({ toUserId: 1, kind: 'cheer' });
    expect(await screen.findByText('That’s all your cheers for today — more tomorrow!')).toBeTruthy();
    cheer.focus(); fireEvent.keyDown(cheer, { key: 'Escape' });
    expect(document.activeElement).toBe(racer(1));
  });
  it('replays from zero with changing ranks, supports scrubbing, and restores exact current positions', () => {
    vi.useFakeTimers(); render(tree());
    const live = racer(2).getAttribute('style');
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    expect(racer(2)).toBeNull();
    expect(document.querySelectorAll('[data-racer]')).toHaveLength(0);
    expect(screen.getByRole('slider').getAttribute('max')).toBe('2');
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } });
    expect(racer(2).getAttribute('aria-label')).toContain('rank 1, 300 steps');
    expect(screen.getByText('1 Dec')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close month replay' }));
    expect(racer(2).getAttribute('style')).toBe(live);
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    act(() => vi.advanceTimersByTime(9000));
    expect(map().getAttribute('data-replay-day')).toBe('live');
    expect(racer(2).getAttribute('style')).toBe(live);
  });
  it('keeps reduced-motion replay manual, supports past months, and pauses a hidden page', () => {
    vi.useFakeTimers();
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    render(tree({ ...race, dayOfMonth: null }));
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    act(() => vi.advanceTimersByTime(10000));
    expect(map().getAttribute('data-replay-day')).toBe('0');
    expect(screen.getByRole('slider').getAttribute('max')).toBe('31');
    fireEvent.change(screen.getByRole('slider'), { target: { value: '31' } });
    expect(screen.getByText('31 Dec')).toBeTruthy();
    expect(map().getAttribute('data-paused')).toBe('true');
  });
  it('keeps an empty road and list, explains only my absence, and resets replay on month switches', () => {
    const data = { ...race, users: [person(1, 0), person(2, 0), person(3, 0)] };
    const tab = (data: StepRaceData) => <GameContext.Provider value={game}><RaceTab race={data} current="2026-12" month={data.month} onMonth={() => {}} loading={false} /></GameContext.Provider>;
    const view = render(tab(data));
    expect(screen.getByRole('img', { name: /Race road/ })).toBeTruthy();
    expect(document.querySelectorAll('[data-racer]')).toHaveLength(0);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(screen.getByText('Nobody has walked yet this month.')).toBeTruthy();
    expect(screen.getByText("You're not in the race yet. Your first steps put you in.")).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    view.rerender(tab({ ...data, month: '2026-11', dayOfMonth: null }));
    expect(map().getAttribute('data-replay-day')).toBe('live');
    expect(screen.getByText("You didn't walk in this race.")).toBeTruthy();
    expect(screen.getByText("Nobody walked in this month.")).toBeTruthy();
  });
  it.each([true, false])('omits zero-step people from rows, ranks and comparisons (me inactive: %s)', inactive => {
    const data = { ...race, users: [person(3, 0), person(1, 900), person(2, inactive ? 0 : 400), person(4, 200)] };
    render(<GameContext.Provider value={game}><RaceTab race={data} current="2026-12" month="2026-12" onMonth={() => {}} loading={false} /></GameContext.Provider>);
    const ids = inactive ? [1, 4] : [1, 2, 4];
    expect(screen.getAllByRole('listitem')).toHaveLength(ids.length);
    ids.forEach((id, i) => {
      expect(racer(id).getAttribute('aria-label')).toContain(`rank ${i + 1},`);
      expect(screen.getByRole('button', { name: `Person ${id}, rank ${i + 1}. Open profile` })).toBeTruthy();
    });
    expect(racer(3)).toBeNull();
    expect(screen.queryByText("You're not in the race yet. Your first steps put you in.") !== null).toBe(inactive);
    fireEvent.click(racer(4));
    if (inactive) expect(screen.getByRole('region').textContent).not.toMatch(/steps to pass|ahead of you|behind you/);
    else {
      fireEvent.click(racer(2));
      expect(screen.getByText('501 steps to pass Person · 600 to the goal')).toBeTruthy();
      fireEvent.click(racer(4));
    }
    racer(4).focus();
    for (const id of [...ids, ids[0]]) {
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' });
      expect(document.activeElement).toBe(racer(id));
    }
  });
  it('adds road markers only on the first day with steps and reranks every replay day', () => {
    const data = { ...race, users: [person(1, 900), { ...person(2, 400), daily: [{ day: '2026-12-02', steps: 400 }] }, person(3, 0)] };
    render(tree(data));
    fireEvent.click(screen.getByRole('button', { name: 'Play the month' }));
    expect(document.querySelectorAll('[data-racer]')).toHaveLength(0);
    fireEvent.change(screen.getByRole('slider'), { target: { value: '1' } });
    expect(racer(1).getAttribute('aria-label')).toContain('rank 1, 10 steps');
    expect(racer(2)).toBeNull();
    fireEvent.change(screen.getByRole('slider'), { target: { value: '2' } });
    expect(racer(1).getAttribute('aria-label')).toContain('rank 1, 900 steps');
    expect(racer(2).getAttribute('aria-label')).toContain('rank 2, 400 steps');
    expect(racer(3)).toBeNull();
  });
  it('retains last month’s podium when this month has no racers', () => {
    const data = { ...race, users: [person(2, 0)], previous: { month: '2026-11', podium: [person(1, 900)] } };
    render(<GameContext.Provider value={game}><RaceTab race={data} current="2026-12" month="2026-12" onMonth={() => {}} loading={false} /></GameContext.Provider>);
    expect(screen.getByText('Nobody has walked yet this month.')).toBeTruthy();
    const podium = screen.getByRole('region', { name: 'November 2026 podium' });
    expect(within(podium).getByText('Person')).toBeTruthy();
    expect(within(podium).getByText('900')).toBeTruthy();
  });

});
