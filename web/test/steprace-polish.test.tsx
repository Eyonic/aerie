// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StepRace from '../src/pages/StepRace';
import { ChatTab } from '../src/pages/steprace/Chat';
import { ConnectedPhones } from '../src/pages/steprace/Device';
import { MomentsTab } from '../src/pages/steprace/Moments';
import { ProfileOverlay } from '../src/pages/steprace/Profile';
import { QuestsTab } from '../src/pages/steprace/Quests';
import { GameContext, type Game } from '../src/pages/steprace/ui';
import { FxProvider } from '../src/lib/steprace-fx';
import { friendlyError, gameApi, isMissing } from '../src/lib/steprace-api';
import { stepsApi, StepsApiError } from '../src/lib/steps-api';

const person = { id: 1, username: 'anna', displayName: 'Anna', avatarColor: '#6366f1', avatarUrl: null, me: true };
const summary = () => ({ today: '2026-03-10', month: '2026-03', weekStart: '2026-03-09', users: [{ ...person, today: 100, week: 100, month: 100, lastSyncAt: null }] }) as any;
const race = (month: string) => ({ month, daysInMonth: 31, dayOfMonth: month === '2026-03' ? 10 : null, goal: 310000, users: [], previous: { month: '2026-02', podium: [] } }) as any;
const ME = {
  user: person, profile: { tier: null, sex: null, heightCm: null, weightKg: null, birthYear: null, dailyGoal: 8000, onboarded: true }, level: { level: 1, title: 'Stroller', xp: 0, xpIntoLevel: 0, xpForNext: 100 }, coins: 5,
  streak: { current: 0, best: 0, goalMetToday: false }, bests: { day: null, week: null, month: null, totalSteps: 0, totalKm: 0 }, equipped: { frame: null, trail: null, emote: null, theme: null },
  chest: { available: false, openedToday: false }, unread: { chat: 0, gifts: 0, questsClaimable: 0 },
} as any;
const game = (over: Partial<Game> = {}): Game => ({ me: ME, v2: true, setMe: vi.fn(), refreshMe: vi.fn(), summary: summary(), tokenMode: false, standalone: true, goTab: vi.fn(), openProfile: vi.fn(), openPerson: vi.fn(), sendGiftTo: vi.fn(), ...over });
const wrap = (node: React.ReactNode, value = game()) => <FxProvider><GameContext.Provider value={value}>{node}</GameContext.Provider></FxProvider>;
const quest = (over = {}) => ({ id: 1, period: 'day', kind: 'steps', code: 's', title: 'Walk far', description: '', icon: '', target: 100, progress: 20, unit: 'steps', xp: 1, coins: 1, status: 'active', selfReport: false, ...over }) as any;
const quests = (item: any) => ({ daily: [item], weekly: [], fitness: { plan: { title: '', tier: null, sex: null, minutes: 0, exercises: [] }, quests: [] }, resetsAt: { daily: '', weekly: '' } }) as any;

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); } });
  HTMLCanvasElement.prototype.getContext = (() => null) as any;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('treats a server hiccup as retryable, not as a missing feature', async () => {
  expect(isMissing(new StepsApiError(404, 'x'))).toBe(true);
  expect(isMissing(new StepsApiError(502, 'x'))).toBe(false);
  expect(friendlyError(new StepsApiError(502, 'x'), 'Try again.')).toBe('Try again.');
  vi.spyOn(gameApi, 'quests').mockRejectedValueOnce(new StepsApiError(502, 'x')).mockResolvedValue(quests(quest()));
  render(wrap(<QuestsTab />));
  fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
  await screen.findByText('Walk far');
});

it('follows new steps on the quests tab and keeps the list when a refresh fails', async () => {
  const load = vi.spyOn(gameApi, 'quests').mockResolvedValueOnce(quests(quest())).mockResolvedValueOnce(quests(quest({ progress: 100, status: 'completed' }))).mockRejectedValue(new Error('offline'));
  const view = render(wrap(<QuestsTab />));
  await screen.findByText('20 / 100');
  view.rerender(wrap(<QuestsTab />));
  await screen.findByRole('button', { name: 'Claim reward' });
  view.rerender(wrap(<QuestsTab />));
  await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'Claim reward' })).toBeTruthy();
});

it('ignores an older answer that arrives after a claim', async () => {
  const done = quest({ progress: 100, status: 'completed' });
  let late!: (value: any) => void;
  vi.spyOn(gameApi, 'quests').mockResolvedValueOnce(quests(done)).mockReturnValueOnce(new Promise(resolve => { late = resolve; }));
  vi.spyOn(gameApi, 'claimQuest').mockResolvedValue({ quest: { ...done, status: 'claimed' }, reward: { xp: 1, coins: 1 }, levelUp: null, me: ME });
  const value = game();
  const view = render(wrap(<QuestsTab />, value));
  const claim = await screen.findByRole('button', { name: 'Claim reward' });
  view.rerender(wrap(<QuestsTab />, { ...value, summary: summary() }));
  fireEvent.click(claim);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Claim reward' })).toBeNull());
  await act(async () => { late(quests(done)); });
  expect(screen.queryByRole('button', { name: 'Claim reward' })).toBeNull();
});

it('keeps an unsent chat message across tabs and does not overwrite new text when sending fails', async () => {
  vi.spyOn(gameApi, 'chat').mockResolvedValue({ messages: [], lastReadId: 0, hasMore: false });
  let fail!: (error: Error) => void;
  vi.spyOn(gameApi, 'sendChat').mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const view = render(wrap(<ChatTab fill />));
  await screen.findByText('Say hi to the family');
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'On my way' } });
  view.unmount();
  render(wrap(<ChatTab fill />));
  await screen.findByText('Say hi to the family');
  const input = screen.getByLabelText('Message') as HTMLTextAreaElement;
  expect(input.value).toBe('On my way');
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: 'second' } });
  await act(async () => { fail(new Error('offline')); });
  expect(input.value).toBe('On my way\nsecond');
});

it('closes the reaction row with a tap beside it', async () => {
  vi.spyOn(gameApi, 'readChat').mockResolvedValue({});
  vi.spyOn(gameApi, 'chat').mockResolvedValue({ messages: [{ id: 5, kind: 'text', user: { ...person, id: 2, displayName: 'Bram' }, text: 'Hello', imageUrl: null, meta: null, createdAt: new Date().toISOString(), reactions: [], mine: false }] as any, lastReadId: 5, hasMore: false });
  render(wrap(<ChatTab fill />));
  fireEvent.contextMenu(await screen.findByText('Hello'));
  const row = screen.getByRole('group', { name: 'React to message' });
  fireEvent.pointerDown(within(row).getAllByRole('button')[0]);
  expect(screen.queryByRole('group', { name: 'React to message' })).toBeTruthy();
  fireEvent.pointerDown(screen.getByLabelText('Message'));
  expect(screen.queryByRole('group', { name: 'React to message' })).toBeNull();
});

it('does not reopen the viewer by itself after the last moment was deleted', async () => {
  const moment = (id: number) => ({ id, userId: 1, imageUrl: `/m/${id}`, caption: null, sticker: null, createdAt: new Date().toISOString(), expiresAt: '', seen: true, mine: true, views: 0, viewers: [], reactions: [] });
  const load = vi.spyOn(gameApi, 'moments').mockResolvedValue({ users: [{ user: person, moments: [moment(1)], allSeen: true }] } as any);
  vi.spyOn(gameApi, 'deleteMoment').mockResolvedValue({});
  const view = render(wrap(<MomentsTab />));
  fireEvent.click(await screen.findByRole('button', { name: 'Open Anna’s moments' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete this moment' }));
  load.mockResolvedValue({ users: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  load.mockResolvedValue({ users: [{ user: person, moments: [moment(2)], allSeen: true }] } as any);
  view.rerender(wrap(<MomentsTab />));
  await screen.findByRole('button', { name: 'Open Anna’s moments' });
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('does not claim there are no phones when the list could not be loaded', async () => {
  vi.spyOn(stepsApi, 'deviceTokens').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
  render(<MemoryRouter><ConnectedPhones /></MemoryRouter>);
  await screen.findByText(/Couldn’t load your phones/);
  expect(screen.queryByText(/No phone is uploading/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText(/No phone is uploading/);
});

it('says so when a picked month cannot be loaded, and opens the shop from the coins', async () => {
  vi.spyOn(stepsApi, 'summary').mockImplementation(async () => summary());
  let down = true;
  vi.spyOn(stepsApi, 'race').mockImplementation(async month => { if (month && down) throw new Error('offline'); return race(month || '2026-03'); });
  vi.spyOn(gameApi, 'me').mockResolvedValue(ME);
  vi.spyOn(gameApi, 'shop').mockResolvedValue([]);
  render(<MemoryRouter initialEntries={['/steprace?embed=1&tab=race']}><StepRace standalone /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Previous month' }));
  await screen.findByText(/Couldn’t load February 2026/);
  down = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByText(/Couldn’t load/)).toBeNull());
  expect(screen.getAllByText('February 2026').length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: /5 coins/ }));
  expect((await screen.findByRole('tab', { name: 'Shop' })).getAttribute('aria-selected')).toBe('true');
});

it('names a height it cannot save instead of wiping it', async () => {
  vi.spyOn(stepsApi, 'deviceTokens').mockResolvedValue([]);
  const save = vi.spyOn(gameApi, 'saveProfile').mockResolvedValue(ME);
  render(<MemoryRouter>{wrap(<ProfileOverlay section="profile" onSection={vi.fn()} onClose={vi.fn()} />)}</MemoryRouter>);
  const height = screen.getByLabelText(/Height/) as HTMLInputElement;
  fireEvent.change(height, { target: { value: '1.80' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText(/whole centimetres/);
  expect(save).not.toHaveBeenCalled();
  expect(height.value).toBe('1.80');
  fireEvent.change(height, { target: { value: '180' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ heightCm: 180 })));
});

it('names the current month when the way back to it fails', async () => {
  vi.spyOn(stepsApi, 'summary').mockImplementation(async () => summary());
  let down = false;
  vi.spyOn(stepsApi, 'race').mockImplementation(async month => { if (!month && down) throw new Error('offline'); return race(month || '2026-03'); });
  vi.spyOn(gameApi, 'me').mockResolvedValue(ME);
  render(<MemoryRouter initialEntries={['/steprace?embed=1&tab=race']}><StepRace standalone /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Previous month' }));
  await screen.findAllByText('February 2026');
  down = true;
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  await screen.findByText(/Couldn’t load March 2026/);
});

it('gives a failed message back when the chat was left and opened again meanwhile', async () => {
  vi.spyOn(gameApi, 'chat').mockResolvedValue({ messages: [], lastReadId: 0, hasMore: false });
  let fail!: (error: Error) => void;
  vi.spyOn(gameApi, 'sendChat').mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  const mine = game({ summary: { ...summary(), users: [{ ...summary().users[0], id: 9 }] } });
  const view = render(wrap(<ChatTab fill />, mine));
  await screen.findByText('Say hi to the family');
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Slow one' } });
  fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
  view.unmount();
  render(wrap(<ChatTab fill />, mine));
  await screen.findByText('Say hi to the family');
  const input = screen.getByLabelText('Message') as HTMLTextAreaElement;
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: 'new text' } });
  await act(async () => { fail(new Error('offline')); });
  expect(input.value).toBe('Slow one\nnew text');
});
