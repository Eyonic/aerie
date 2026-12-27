// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HomeTab } from '../src/pages/steprace/Home';
import { GameContext, type Game } from '../src/pages/steprace/ui';
import { gameApi, type Me } from '../src/lib/steprace-api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });
it('resets the opened chest animation state on the server’s new calendar day', async () => {
  vi.useFakeTimers();
  const me = { user: { id: 1, displayName: 'Ann', avatarColor: '#de7a4a', avatarUrl: null }, profile: { dailyGoal: 10000 },
    streak: { current: 1, best: 1, goalMetToday: true }, bests: { day: null, week: null, month: null, totalSteps: 0 },
    chest: { available: true, openedToday: false } } as Me;
  vi.spyOn(gameApi, 'openChest').mockResolvedValue({ me: { ...me, chest: { available: false, openedToday: true } }, reward: { coins: 10, xp: 10, item: null } });
  const game = { me, v2: false, setMe: vi.fn(), summary: { today: '2026-12-31', users: [] } } as unknown as Game;
  const tree = () => <GameContext.Provider value={game}><HomeTab refreshKey={0} /></GameContext.Provider>;
  const view = render(tree());
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  expect(document.querySelector('[data-game-icon="chestopen"]')).toBeTruthy();
  game.summary = { ...game.summary!, today: '2027-01-01' };
  view.rerender(tree());
  expect(screen.getByRole('button', { name: 'Open' })).toBeTruthy();
  expect(document.querySelector('[data-game-icon="chest"]')).toBeTruthy();
});

it.each(['today', 'week', 'month'] as const)('filters the Family leaderboard by %s with no gaps or explanations', metric => {
  const users = [
    { id: 1, displayName: 'Me', me: true, today: 0, week: 0, month: 0 },
    { id: 2, displayName: 'Ann', today: 100, week: 200, month: 300 },
    { id: 3, displayName: 'Bob', today: 100, week: 200, month: 300 },
    { id: 4, displayName: 'Other', today: 999, week: 999, month: 999, [metric]: 0 },
  ].map(user => ({ ...user, avatarColor: '#de7a4a', avatarUrl: null, protectedUntil: '2026-12-31', streak: 3 }));
  const game = { me: null, v2: false, summary: { users }, openPerson: vi.fn() } as unknown as Game;
  render(<GameContext.Provider value={game}><HomeTab refreshKey={0} /></GameContext.Provider>);
  fireEvent.click(screen.getByRole('tab', { name: metric === 'today' ? 'Today' : metric === 'week' ? 'Week' : 'Month' }));
  const board = screen.getByRole('region', { name: 'Family leaderboard' });
  expect(board.querySelectorAll('li')).toHaveLength(2);
  expect(board.textContent).not.toMatch(/Me|Other|protect|safe|missing|not in/i);
  for (const [index, name] of ['Ann', 'Bob'].entries()) {
    const button = screen.getByRole('button', { name: new RegExp(`${name}, rank ${index + 1},`) });
    fireEvent.click(button);
    expect(game.openPerson).toHaveBeenLastCalledWith(users[index + 1]);
  }
  expect(board.textContent).toContain(`Together ${metric === 'today' ? 200 : metric === 'week' ? 400 : 600} steps`);
});

it('shows the chosen period’s empty message, then admits me when I have steps', () => {
  const users = [{ id: 1, displayName: 'Me', me: true, today: 0, week: 0, month: 0 }, { id: 2, displayName: 'Other', today: 0, week: 0, month: 0 }];
  const game = { me: null, v2: false, summary: { users } } as unknown as Game;
  const tree = () => <GameContext.Provider value={game}><HomeTab refreshKey={0} /></GameContext.Provider>;
  const view = render(tree());
  for (const [label, period] of [['Today', 'today'], ['Week', 'this week'], ['Month', 'this month']]) {
    fireEvent.click(screen.getByRole('tab', { name: label }));
    expect(screen.getByText(`Nobody has walked yet ${period}.`)).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  }
  game.summary = { ...game.summary!, users: users.map(user => ({ ...user, month: user.me ? 1 : 0 })) } as Game['summary'];
  view.rerender(tree());
  expect(screen.getByRole('button', { name: 'Me, rank 1, 1 steps. Open profile' })).toBeTruthy();
  expect(screen.queryAllByRole('listitem')).toHaveLength(1);
});
