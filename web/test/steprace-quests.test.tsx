// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QuestsTab } from '../src/pages/steprace/Quests';
import { GameContext, type Game } from '../src/pages/steprace/ui';
import { gameApi } from '../src/lib/steprace-api';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('keeps locked badge artwork recognisable in grayscale at 60% opacity', async () => {
  vi.spyOn(gameApi, 'quests').mockReturnValue(new Promise(() => {}));
  const badge = { code: 'first', title: 'First steps', description: 'Walk your first steps', icon: 'medal', tier: 'bronze' as const, unlockedAt: null, progress: 0, target: 100, xp: 10, coins: 5 };
  vi.spyOn(gameApi, 'achievements').mockResolvedValue([badge, { ...badge, code: 'next', title: 'Next steps', unlockedAt: '2026-12-01' }]);
  const game: Game = { me: null, v2: true, setMe: vi.fn(), refreshMe: vi.fn(), summary: null, tokenMode: false, standalone: false, goTab: vi.fn(), openProfile: vi.fn(), openPerson: vi.fn(), sendGiftTo: vi.fn() };
  render(<GameContext.Provider value={game}><QuestsTab /></GameContext.Provider>);
  fireEvent.click(screen.getByRole('tab', { name: 'Badges' }));
  const locked = (await screen.findByText('First steps')).closest('li')!.querySelector('[aria-hidden="true"]')!;
  expect(locked.className).toContain('grayscale opacity-60');
  const unlocked = screen.getByText('Next steps').closest('li')!.querySelector('[aria-hidden="true"]')!;
  expect(unlocked.className).not.toContain('grayscale');
  expect(unlocked.className).not.toContain('opacity-60');
});
