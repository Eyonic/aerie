// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StepRace from '../src/pages/StepRace';

const TOKEN = 'T'.repeat(43);
const person = (id: number, name: string, me = false) => ({ id, username: name.toLowerCase(), displayName: name, avatarColor: '#6366f1', avatarUrl: id === 1 ? `/api/steps/avatar/${id}?v=2` : null, me });
const SUMMARY = {
  today: '2026-03-10', month: '2026-03', weekStart: '2026-03-09',
  users: [{ ...person(1, 'Anna Verylongfamilyname-Hyphenated', true), today: 8421, week: 30000, month: 120000, lastSyncAt: null, level: 7, title: 'Pacer', streak: 4, equipped: { frame: 'frame_gold', trail: null, emote: null, theme: null } },
    { ...person(2, 'Bram'), today: 1200, week: 9000, month: 40000, lastSyncAt: null }],
};
const RACE = { month: '2026-03', daysInMonth: 31, dayOfMonth: 10, goal: 310000, users: [], previous: { month: '2026-02', podium: [] } };
const ME = {
  user: { id: 1, displayName: 'Anna Verylongfamilyname-Hyphenated', avatarUrl: '/api/steps/avatar/1?v=2', avatarColor: '#6366f1' },
  profile: { tier: 'medium', sex: 'female', heightCm: null, weightKg: null, birthYear: null, dailyGoal: 8000, onboarded: true },
  level: { level: 7, title: 'Pacer', xp: 5000, xpIntoLevel: 150, xpForNext: 600 }, coins: 345,
  streak: { current: 4, best: 9, goalMetToday: true }, bests: { day: null, week: null, month: null, totalSteps: 0, totalKm: 0 },
  equipped: { frame: 'frame_gold', trail: null, emote: null, theme: null }, chest: { available: true, openedToday: false },
  unread: { chat: 3, gifts: 1, questsClaimable: 2 },
};
const HISTORY = { range: 'week', goal: 8000, days: [{ day: '2026-03-10', steps: 8421, distanceM: 6100, calories: 310, activeMin: 64, goalMet: true, estimated: true }], hoursToday: null, totals: { steps: 8421, distanceM: 6100, calories: 310, activeMin: 64 }, average: 8421 };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let calls: { path: string; init: RequestInit }[] = [];
function mockApi(routes: Record<string, () => Response>) {
  calls = [];
  // Node's experimental global localStorage shadows jsdom's and is unusable here: give the page a plain in-memory one.
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, String(value)); }, removeItem: (key: string) => { store.delete(key); }, clear: () => store.clear() });
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    calls.push({ path: input, init });
    const key = Object.keys(routes).find(route => input.split('?')[0] === route);
    return key ? routes[key]() : json({ error: 'not_found' }, 404);
  }));
}
const renderEmbed = (url = '/steprace?embed=1') => render(<MemoryRouter initialEntries={[url]}><StepRace standalone /></MemoryRouter>);

beforeEach(() => { window.StepRaceNative = { token: () => TOKEN, status: () => JSON.stringify({ permission: 'granted', lastSyncAt: null, lastError: null, syncing: false, appVersion: '2.0' }) }; });
// jsdom has no canvas: confetti must simply not happen (the fx layer treats a null context as "skip").
beforeEach(() => { HTMLCanvasElement.prototype.getContext = (() => null) as any; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.StepRaceNative; });

describe('StepRace shell in embed mode', () => {
  it('shows the game header, five tabs with unread badges and the goal ring, all authenticated by the StepToken', async () => {
    mockApi({ '/api/steps/summary': () => json(SUMMARY), '/api/steps/race': () => json(RACE), '/api/steps/me': () => json(ME), '/api/steps/history': () => json(HISTORY) });
    renderEmbed();
    const nav = await screen.findByRole('navigation', { name: 'StepRace' });
    await waitFor(() => expect(within(nav).getAllByRole('tab')).toHaveLength(5));
    expect(within(nav).getAllByRole('tab').map(tab => tab.textContent?.replace(/^\d+/, ''))).toEqual(['Home', 'Race', 'Quests', 'Moments', 'Chat']);
    await waitFor(() => expect(screen.getByTestId('sr-badge-chat').textContent).toBe('3'));
    expect(screen.getByTestId('sr-badge-quests').textContent).toBe('2');
    expect(screen.getByTestId('sr-badge-home').textContent).toBe('1'); // the chest is waiting

    expect(screen.getByRole('progressbar', { name: /Level 7\. 450 XP to next level/ }).getAttribute('aria-valuenow')).toBe('25');
    expect(screen.getByRole('button', { name: /345 coins/ })).toBeTruthy();
    expect(screen.getByLabelText('4 day streak')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Open your profile.*1 unopened gift/ })).toBeTruthy();
    // personal goal (8,000) from /me, not the v1 constant
    expect(screen.getByRole('img', { name: /8,421 of 8,000 steps today/ })).toBeTruthy();
    await waitFor(() => expect(screen.getAllByText('≈ 6.1 km').length).toBeGreaterThan(0)); // estimated values are marked
    expect(screen.queryByText('Open Aerie')).toBeNull(); // embed hides Aerie chrome
    expect(screen.queryByRole('dialog')).toBeNull(); // onboarded → no first-run flow

    // token mode: every call carries the StepToken, none a cookie; the avatar <img> gets ?st=
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const call of calls) { expect((call.init.headers as Record<string, string>).Authorization).toBe(`StepToken ${TOKEN}`); expect(call.init.credentials).toBe('omit'); }
    expect(document.querySelector('img')?.getAttribute('src')).toBe(`/api/steps/avatar/1?v=2&st=${TOKEN}`);
    expect(document.querySelector('[data-frame="frame_gold"]')).toBeTruthy();
  });

  it('degrades to Home + Race on a v1 server (404 on /me) instead of crashing', async () => {
    mockApi({ '/api/steps/summary': () => json(SUMMARY), '/api/steps/race': () => json(RACE) });
    renderEmbed();
    const nav = await screen.findByRole('navigation', { name: 'StepRace' });
    await waitFor(() => expect(within(nav).getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Home', 'Race']));
    expect(screen.getByRole('heading', { name: 'StepRace' })).toBeTruthy();
    expect(screen.getByRole('img', { name: /8,421 of 10,000 steps today/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Bram, rank 2/ })).toBeTruthy();
    expect(screen.queryByText(/Daily chest/)).toBeNull();
  });

  it('runs first-time onboarding and saves it with PUT /me', async () => {
    let saved: any = null;
    mockApi({ '/api/steps/summary': () => json(SUMMARY), '/api/steps/race': () => json(RACE), '/api/steps/history': () => json(HISTORY),
      '/api/steps/me': () => json(saved ? { ...ME, profile: { ...ME.profile, ...saved, onboarded: true } } : { ...ME, profile: { ...ME.profile, tier: null, sex: null, onboarded: false } }) });
    renderEmbed();
    const dialog = await screen.findByRole('dialog', { name: 'Set up StepRace' });
    const next = () => within(dialog).getByRole('button', { name: /^(Next|Skip|Let’s go!)$/ });
    expect((next() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('radio', { name: /Expert/ })); fireEvent.click(next());
    fireEvent.click(within(dialog).getByRole('radio', { name: 'female' }));
    fireEvent.click(next());
    fireEvent.click(next()); // height/weight are optional
    expect(within(dialog).getByText('12,000')).toBeTruthy(); // expert default goal preview
    const put = () => calls.find(call => call.path === '/api/steps/me' && call.init.method === 'PUT');
    await act(async () => { saved = { tier: 'expert' }; fireEvent.click(next()); });
    await waitFor(() => expect(put()).toBeTruthy());
    expect(JSON.parse(String(put()!.init.body))).toMatchObject({ tier: 'expert', sex: 'female', dailyGoal: 12000, onboarded: true });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Set up StepRace' })).toBeNull());
  });

  it('keeps the v1 sign-in card when the token was revoked', async () => {
    mockApi({ '/api/steps/summary': () => json({ error: 'unauthorized' }, 401), '/api/steps/race': () => json({ error: 'unauthorized' }, 401) });
    renderEmbed();
    expect(await screen.findByText('This phone was disconnected')).toBeTruthy();
  });

  it('asks to sign in when the session ends while the game is open, and returns by itself', async () => {
    let ended = false;
    const guard = (body: unknown) => () => ended ? json({ error: 'unauthorized' }, 401) : json(body);
    mockApi({ '/api/steps/summary': guard(SUMMARY), '/api/steps/race': guard(RACE), '/api/steps/me': guard(ME), '/api/steps/history': guard(HISTORY) });
    renderEmbed();
    await screen.findByLabelText('4 day streak');
    ended = true;
    fireEvent.focus(window);
    expect(await screen.findByText('This phone was disconnected')).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'StepRace' })).toBeNull();
    ended = false;
    fireEvent(window, new Event('online'));
    expect(await screen.findByRole('navigation', { name: 'StepRace' })).toBeTruthy();
  });

  it('a tab that could not load tries again when the connection returns', async () => {
    let online = false;
    mockApi({ '/api/steps/summary': () => json(SUMMARY), '/api/steps/race': () => json(RACE), '/api/steps/me': () => json(ME),
      '/api/steps/chat': () => { if (!online) throw new TypeError('Failed to fetch'); return json({ messages: [], hasMore: false }); } });
    renderEmbed('/steprace?embed=1&tab=chat');
    await screen.findByText('Couldn’t load this');
    online = true;
    fireEvent(window, new Event('online'));
    await waitFor(() => expect(screen.queryByText('Couldn’t load this')).toBeNull());
    expect(await screen.findByText('Say hi to the family')).toBeTruthy();
  });
});


describe('private streak protection on Home', () => {
  it('shows only /me protection with a shield and no remaining-step push', async () => {
    mockApi({ '/api/steps/summary': () => json(SUMMARY), '/api/steps/race': () => json(RACE), '/api/steps/history': () => json(HISTORY),
      '/api/steps/me': () => json({ ...ME, profile: { ...ME.profile, dailyGoal: 10000 }, streak: { ...ME.streak, protectedUntil: '2026-12-31', goalMetToday: false }, chest: { available: false, openedToday: false } }) });
    renderEmbed();
    const notice = await screen.findByText('Your streak is safe until 31 Dec');
    expect(notice.querySelector('[data-game-icon="shield"]')).toBeTruthy();
    expect(screen.queryByText(/1,579 to go|steps to unlock|streak.*(risk|danger)|steps a day needed/i)).toBeNull();
    expect(screen.getAllByText(/Your streak is safe/)).toHaveLength(1);
  });
  it('does not infer protection from somebody else’s summary fields', async () => {
    mockApi({ '/api/steps/summary': () => json({ ...SUMMARY, users: SUMMARY.users.map(user => ({ ...user, protectedUntil: '2026-12-31' })) }),
      '/api/steps/race': () => json(RACE), '/api/steps/me': () => json({ ...ME, streak: { ...ME.streak, protectedUntil: null } }), '/api/steps/history': () => json(HISTORY) });
    renderEmbed();
    await screen.findByLabelText('4 day streak');
    expect(screen.queryByText(/Your streak is safe/)).toBeNull();
  });
});
