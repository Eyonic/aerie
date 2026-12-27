// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
const mocks = vi.hoisted(() => ({ search: vi.fn(), setSearchOpen: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { search: mocks.search, url: (s: string) => s } }));
vi.mock('../src/lib/store', () => ({
  useAuth: () => ({ user: { id: 1, displayName: 'Tester', features: {} } }),
  useUi: () => ({ searchOpen: true, setSearchOpen: mocks.setSearchOpen }), toast: vi.fn(),
}));
import { SearchOverlay } from '../src/components/SearchOverlay';

const Where = () => <output data-testid="where">{useLocation().pathname + useLocation().search}</output>;
const where = () => screen.getByTestId('where').textContent;
const film = (title: string) => ({ groups: [{ kind: 'media', label: 'Movies', results: [{ id: title, kind: 'Movie', title, link: `/movies?item=${title}` }] }] });
const type = async (value: string, wait = 300) => {
  fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  await act(() => vi.advanceTimersByTimeAsync(wait));
};
const enter = () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
let coarse = false;
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); coarse = false;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: coarse && query.includes('coarse') }));
  render(<MemoryRouter><SearchOverlay /><Where /></MemoryRouter>);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('Enter opens the best result, not the assistant', async () => {
  mocks.search.mockResolvedValue(film('Frozen'));
  await type('frozen');
  enter();
  expect(where()).toBe('/movies?item=Frozen');
});

it('Enter pressed before the results are there waits for them', async () => {
  let done: (value: any) => void = () => {};
  mocks.search.mockImplementation(() => new Promise(resolve => { done = resolve; }));
  await type('frozen');
  enter();
  expect(where()).toBe('/');
  await act(async () => done(film('Frozen')));
  expect(where()).toBe('/movies?item=Frozen');
});

it('on a phone the search key only puts the keyboard away', async () => {
  coarse = true;
  mocks.search.mockResolvedValue(film('Frozen'));
  screen.getByRole('textbox').focus();
  await type('frozen');
  enter();
  expect(where()).toBe('/');
  expect(document.activeElement).not.toBe(screen.getByRole('textbox'));
  expect(screen.getByText('Frozen')).toBeTruthy();
});

it('says when nothing was found, and a page with only a letter group in common is not offered', async () => {
  mocks.search.mockResolvedValue({ groups: [] });
  await type('up');
  expect(screen.getByText('Nothing found for “up”.')).toBeTruthy();
  expect(screen.queryByText('Backups')).toBeNull();
});

it('keeps the last results while typing on, and can try again after a failure', async () => {
  mocks.search.mockResolvedValueOnce(film('Frozen'));
  await type('froz');
  mocks.search.mockRejectedValueOnce(new Error('offline'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'frozen' } });
  expect(screen.getByText('Frozen')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(screen.queryByText('Frozen')).toBeNull();
  mocks.search.mockResolvedValueOnce(film('Frozen'));
  fireEvent.click(screen.getByText('Try again'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(screen.getByText('Frozen')).toBeTruthy();
});

it('a page someone names comes before the results', async () => {
  mocks.search.mockResolvedValue(film('Music and Lyrics'));
  await type('music');
  enter();
  expect(where()).toBe('/music');
});

it('a row chosen in the old list is not opened from the new one', async () => {
  mocks.search.mockResolvedValueOnce({ groups: [{ kind: 'media', label: 'Movies', results: ['A', 'B', 'C'].map(id => ({ id, kind: 'Movie', title: id, link: `/movies?item=${id}` })) }] });
  await type('froz');
  mocks.search.mockResolvedValueOnce(film('Frozen'));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'frozen' } });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' });
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' });
  await act(() => vi.advanceTimersByTimeAsync(300));
  enter();
  expect(where()).toBe('/movies?item=Frozen');
});

it('does not claim that nothing exists when a part could not be searched', async () => {
  mocks.search.mockResolvedValue({ groups: [], unavailable: ['Media'] });
  await type('frozen');
  expect(screen.getByText('Could not search right now: Media')).toBeTruthy();
  expect(screen.queryByText(/Nothing found/)).toBeNull();
});

it('page names follow a language change at once', async () => {
  expect(screen.getByText('Photos')).toBeTruthy();
  document.documentElement.lang = 'nl';
  act(() => { window.dispatchEvent(new CustomEvent('aerie-language', { detail: 'nl' })); });
  expect(screen.queryByText('Photos')).toBeNull();
  expect(screen.getByText("Foto's")).toBeTruthy();
  document.documentElement.lang = 'en';
});
