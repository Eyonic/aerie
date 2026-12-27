// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { PersonSheet } from '../src/pages/steprace/Profile';
import { gameApi, type History } from '../src/lib/steprace-api';
import { GameContext, type Game } from '../src/pages/steprace/ui';

// The chart belongs to the selected person even if requests finish out of order.
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
it('discards the previous person’s delayed history response', async () => {
  const pending: ((result: History) => void)[] = [];
  vi.spyOn(gameApi, 'history').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const game = { v2: true, me: null, summary: { today: '2026-12-01', weekStart: '2026-11-30', users: [] } } as unknown as Game;
  const person = (id: number) => ({ id, username: `p${id}`, displayName: `Person ${id}`, me: false, avatarColor: '#de7a4a', avatarUrl: null });
  const tree = (id: number) => <GameContext.Provider value={game}><PersonSheet user={person(id)} onClose={() => {}} /></GameContext.Provider>;
  const history = (steps: number): History => ({ range: 'week', goal: 10000, days: [{ day: '2026-12-01', steps, calories: 0, distanceM: 0, activeMin: 0, goalMet: false }], totals: { steps, calories: 0, distanceM: 0, activeMin: 0 }, average: steps });
  const view = render(tree(1)); view.rerender(tree(2));
  await act(async () => pending[1](history(222)));
  expect(screen.getByRole('button', { name: /222 steps/ })).toBeTruthy();
  await act(async () => pending[0](history(111)));
  expect(screen.getByRole('button', { name: /222 steps/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /111 steps/ })).toBeNull();
});
