// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const books = vi.hoisted(() => ({ audiobooksPage: vi.fn(), series: vi.fn(), resume: vi.fn(), recent: vi.fn(), item: vi.fn(), coverUrl: (s: string) => s }));
vi.mock('../src/lib/api', async original => { const real = await original<typeof import('../src/lib/api')>(); return { ...real, api: { ...real.api, books } }; });
vi.mock('../src/lib/book-playback', () => ({ bookIdOf: (id?: string) => (id || '').split(':')[0], playBook: vi.fn(async () => true), skipSeconds: vi.fn() }));
import Audiobooks, { bookMatches } from '../src/pages/Audiobooks';
import { usePlayer } from '../src/lib/store';

const book = (id: string, title: string, more = {}) => ({ id, libraryItemId: id, title, author: 'Ann Writer', mediaType: 'book' as const, ...more });
const first = Array.from({ length: 3 }, (_, i) => book(`b${i}`, `Library book ${i}`));
const page = (items: unknown[], total = items.length) => ({ items, total });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const open = async (url = '/audiobooks') => { render(<MemoryRouter initialEntries={[url]}><Audiobooks /></MemoryRouter>); await wait(10); };
const search = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  // Every marker counts as visible, as at the end of a list.
  vi.stubGlobal('IntersectionObserver', class { constructor(private cb: any) {} observe() { queueMicrotask(() => this.cb([{ isIntersecting: true }])); } disconnect() {} });
  books.audiobooksPage.mockResolvedValue(page(first));
  books.series.mockResolvedValue({ items: [], total: 0, seriesCount: 0 });
  books.resume.mockResolvedValue([]); books.recent.mockResolvedValue([]);
});
afterEach(() => { cleanup(); usePlayer.setState({ playing: false, current: null } as any); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('filters Continue listening by the same rule as the search on the server', () => {
  const b = book('x', 'The Hero', { narrator: 'Joe Reader', series: 'Long Road #2' });
  for (const q of ['', ' hero ', 'WRITER', 'long road']) expect(bookMatches(b, q), q).toBe(true);
  for (const q of ['writer hero', 'joe']) expect(bookMatches(b, q), q).toBe(false);
});

it('never shows the old list as the answer to a new search', async () => {
  await open();
  let answer!: (v: unknown) => void;
  books.audiobooksPage.mockReturnValueOnce(new Promise(done => { answer = done; }));
  search('dragon');
  expect(screen.getByText('Results')).toBeTruthy();
  expect(screen.queryByText('Library book 0')).toBeNull();
  await wait(300);
  await act(async () => answer(page([book('d', 'Dragon one')])));
  expect(screen.getByText('Dragon one')).toBeTruthy();
  expect(screen.getByText('1 audiobook matches')).toBeTruthy();
});

it('clearing a search without matches does not claim the library is empty and keeps the search field', async () => {
  await open();
  books.audiobooksPage.mockResolvedValueOnce(page([]));
  search('zzz'); await wait(300);
  expect(screen.getByText('No matches')).toBeTruthy();
  const field = screen.getByRole('textbox');
  search('');
  expect(screen.queryByText('No audiobooks yet')).toBeNull();
  expect(screen.getByRole('textbox')).toBe(field);
  expect(screen.getByText('3 audiobooks in your library')).toBeTruthy();
});

it('a failed search says so and can be tried again', async () => {
  await open();
  books.audiobooksPage.mockRejectedValueOnce(new Error('offline'));
  search('dragon'); await wait(300);
  expect(screen.queryByText('No matches')).toBeNull();
  books.audiobooksPage.mockResolvedValueOnce(page([book('d', 'Dragon one')]));
  fireEvent.click(screen.getByText('Try again')); await wait(300);
  expect(screen.getByText('Dragon one')).toBeTruthy();
});

it('stops loading more by itself after a failure', async () => {
  books.audiobooksPage.mockImplementation(async (offset: number) => { if (offset) throw new Error('offline'); return page(first, 90); });
  await open('/audiobooks?view=all'); await wait(500);
  expect(books.audiobooksPage.mock.calls.filter(c => c[0] > 0)).toHaveLength(1);
  expect(screen.getByText('Try again')).toBeTruthy();
});

it('a book opened from a series returns to that series, and a finished book keeps its number', async () => {
  const inSeries = [{ ...first[0], seriesNumber: 1, progressPct: 100 }, { ...first[1], seriesNumber: 2 }];
  books.series.mockResolvedValue({ items: [{ id: 's', name: 'Long Road', bookCount: 2, books: inSeries }], total: 1, seriesCount: 1 });
  books.item.mockResolvedValue({ ...first[1], chapters: [] });
  await open();
  fireEvent.click(screen.getByLabelText('Long Road, 2 books'));
  const card = screen.getByLabelText('Library book 0, details');
  expect(within(card).getByText('#1').parentElement).toBe(within(card).getByText('Finished').closest('.absolute'));
  fireEvent.click(screen.getByLabelText('Library book 1, details')); await wait(10);
  fireEvent.click(screen.getAllByLabelText('Close').at(-1)!); await wait(10);
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(screen.getByLabelText('Library book 1, details')).toBeTruthy();
});

it('the details show the place saved last and mark its chapter', async () => {
  books.item.mockResolvedValue({ ...first[0], durationSec: 300, currentTimeSec: 150, progressPct: 50, chapters: [0, 100, 200].map(n => ({ id: n, title: `Part ${n}`, start: n, end: n + 100 })) });
  await open('/audiobooks?view=all');
  fireEvent.click(screen.getByLabelText('Library book 0, details')); await wait(10);
  expect(screen.getByText('50% complete')).toBeTruthy();
  expect(screen.getByText('2 of 3')).toBeTruthy();
  expect(screen.getByText('Part 100').closest('button')!.getAttribute('aria-current')).toBe('true');
});

it('Continue listening is asked again after a book was stopped', async () => {
  await open();
  act(() => usePlayer.setState({ playing: true, current: { id: 'b0:1', kind: 'audiobook', title: 'x' } } as any)); await wait(1600);
  books.resume.mockResolvedValue([{ ...first[0], progressPct: 10 }]);
  act(() => usePlayer.setState({ playing: false } as any)); await wait(1600);
  expect(screen.getByText('Continue listening')).toBeTruthy();
});
