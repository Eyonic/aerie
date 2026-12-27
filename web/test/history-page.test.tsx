// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { HistoryEntry } from '../src/lib/model';

const h = vi.hoisted(() => ({ list: null as any, stats: null as any }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, history: { list: (k?: string) => h.list(k), stats: () => h.stats() } } }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn() }));

import History, { groupByDay } from '../src/pages/History';

const row = (over: Partial<HistoryEntry>): HistoryEntry => ({
  kind: 'music', itemId: 's1', day: '2026-12-20', title: 'Song', seconds: 120, positionSec: 0, durationSec: 0, lastTs: '2026-12-20T12:00:00.000Z', ...over,
});
const refused = Object.assign(new Error('no'), { status: 403 });
const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const open = async () => { render(<MemoryRouter><History /></MemoryRouter>); await settle(); };

beforeEach(() => {
  h.list = vi.fn(async () => ({ entries: [row({})] }));
  h.stats = vi.fn(async () => ({ watchSec: 3600, musicSec: 0, bookSec: 0, weekSec: 0, topItems: [] }));
});
afterEach(cleanup);

it('joins the two server rows of a title played across UTC midnight, and only those', () => {
  const late = new Date(2026, 11, 20, 13, 0), early = new Date(2026, 11, 20, 11, 0), before = new Date(2026, 11, 19, 12, 0);
  const groups = groupByDay([
    row({ seconds: 600, positionSec: 900, lastTs: late.toISOString() }),
    row({ itemId: 's2', lastTs: late.toISOString() }),
    row({ seconds: 300, positionSec: 300, lastTs: early.toISOString() }),
    row({ lastTs: before.toISOString() }),
  ]);
  expect(groups.map(g => [g.day, g.rows.length])).toEqual([['2026-12-20', 2], ['2026-12-19', 1]]);
  expect(groups[0].rows[0]).toMatchObject({ itemId: 's1', seconds: 900, positionSec: 900 });
});

it('asks the server per filter, so older books are not hidden behind many songs', async () => {
  const songs = Array.from({ length: 300 }, (_, i) => row({ itemId: `s${i}`, title: i ? `Song ${i}` : 'Song' }));
  h.list = vi.fn(async (kind?: string) => ({ entries: kind === 'audiobook' ? [row({ kind: 'audiobook', title: 'Old Book' })] : songs }));
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Audiobooks' }));
  await settle();
  expect(h.list).toHaveBeenLastCalledWith('audiobook');
  expect(screen.getByText('Old Book')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'All' }));
  expect(screen.getByText('Song')).toBeTruthy();
  expect(h.list).toHaveBeenCalledTimes(2);
});

it('filters a short history at once, without asking the server again', async () => {
  h.list = vi.fn(async () => ({ entries: [row({}), row({ kind: 'episode', itemId: 'e1', title: 'Pilot' })] }));
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Movies & TV' }));
  expect(screen.getByText('Pilot')).toBeTruthy();
  expect(screen.queryByText('Song')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Podcasts' }));
  expect(screen.getByText('Podcasts you listen to will show up here.')).toBeTruthy();
  expect(h.list).toHaveBeenCalledTimes(1);
});

it('a filter tapped again while it loads does not ask twice', async () => {
  const songs = Array.from({ length: 300 }, (_, i) => row({ itemId: `s${i}` }));
  h.list = vi.fn((kind?: string) => kind ? new Promise(() => {}) : Promise.resolve({ entries: songs }));
  await open();
  for (const name of ['Podcasts', 'All', 'Podcasts']) fireEvent.click(screen.getByRole('button', { name }));
  expect(h.list.mock.calls.filter((c: any[]) => c[0] === 'podcast')).toHaveLength(1);
});

it('says that loading failed instead of calling the history empty, and loads again on request', async () => {
  const [list, stats] = [h.list, h.stats];
  h.list = async () => { throw refused; };
  h.stats = async () => { throw refused; };
  await open();
  expect(screen.getByText('Could not load your history')).toBeTruthy();
  expect(screen.queryByText('0m')).toBeNull();
  h.list = list; h.stats = stats;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await settle();
  expect(screen.getByText('Song')).toBeTruthy();
  expect(screen.getByText('1h 00m')).toBeTruthy();
});
