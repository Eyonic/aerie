// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import type { MediaItem } from '../src/lib/model';

const SERIES: MediaItem = { id: 'series1', type: 'Series', name: 'Show X', seriesId: 'series1' };
// Jellyfin keeps a Season's own index in IndexNumber → mapItem's episodeNumber.
const SEASONS: MediaItem[] = [1, 2].map(n => ({ id: `season${n}`, type: 'Season', name: `Season ${n}`, seriesId: 'series1', episodeNumber: n }));
const episodes = (season: number): MediaItem[] => [1, 2, 3].map(n => ({
  id: `s${season}e${n}`, type: 'Episode', name: `Episode ${season}.${n}`, seriesId: 'series1', seriesName: 'Show X',
  seasonId: `season${season}`, seasonNumber: season, episodeNumber: n, progressPct: 0, overview: `Plot ${season}.${n}`,
}));
const ALL = [...episodes(1), ...episodes(2)];
const byId = new Map<string, MediaItem>([SERIES, ...SEASONS, ...ALL].map(item => [item.id, item]));

const stored = new Map<string, string>();
vi.stubGlobal('localStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v); } });
let live = ALL;
let nextUp: MediaItem[] = [];
const watchedUpTo = (n: number, series = SERIES) => {
  byId.set('series1', series);
  live = ALL.map((ep, i) => i < n ? { ...ep, played: true, progressPct: 100, playedPct: 100 } : ep);
};
const setPlayed = vi.fn(async () => ({ ok: true }));
const seriesPage = vi.fn(async (..._args: unknown[]) => ({ items: [SERIES], total: 1, offset: 0, limit: 50, hasMore: false }));
vi.mock('../src/lib/api', () => ({
  api: {
    media: {
      status: async () => ({ configured: true }),
      seriesPage: (...args: unknown[]) => (seriesPage as any)(...args),
      favorites: async () => [{ id: 'series9', type: 'Series', name: 'Listed Show' }, { id: 'movie1', type: 'Movie', name: 'Film Y' }],
      resumeVideo: async () => [],
      recommendations: async () => ({ nextUp, suggestions: [], recentlyAdded: [] }),
      recent: async () => [],
      genres: async () => ({ genres: [] }),
      similar: async () => [],
      item: async (id: string) => { const item = byId.get(id); if (!item) throw new Error('media_not_found'); return item; },
      children: async (id: string) => id === 'series1' ? SEASONS : live.filter(ep => ep.seasonId === id),
      episodes: async () => live,
      setPlayed: (...args: unknown[]) => (setPlayed as any)(...args),
    },
  },
}));
let userId = 1;
vi.mock('../src/lib/store', () => ({ toast: vi.fn(), useAuth: (pick: (s: any) => unknown) => pick({ user: { id: userId } }) }));
vi.mock('../src/components/media', () => ({
  PosterCard: ({ item, onClick }: { item: MediaItem; onClick?: () => void }) => <button type="button" onClick={onClick}>{`poster:${item.name}`}</button>,
  ResumeTile: ({ item, actions }: { item: MediaItem; actions?: { label: string; onClick: () => void }[] }) => <div>{`tile:${item.name}`}
    {actions?.map(a => <button key={a.label} type="button" onClick={a.onClick}>{a.label}</button>)}</div>,
  VideoPlayer: ({ item }: { item: MediaItem }) => <div data-testid="player">{item.id}</div>,
}));

import TVShows from '../src/pages/TVShows';

afterEach(() => { cleanup(); setPlayed.mockClear(); seriesPage.mockClear(); watchedUpTo(0); nextUp = []; stored.clear(); userId = 1; });

function Probe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <output data-testid="url">{location.pathname + location.search}</output>
    <button type="button" onClick={() => navigate(-1)}>browser-back</button>
  </>;
}
const open = (entries: string[]) => render(<MemoryRouter initialEntries={entries}><TVShows /><Probe /></MemoryRouter>);
const url = () => screen.getByTestId('url').textContent;

it('an episode link opens its SERIES with that season selected, the episode highlighted and Play pointed at it', async () => {
  open(['/tv?item=s2e3']);
  const dialog = await screen.findByRole('dialog', { name: 'Show X' });
  expect(dialog).toBeTruthy();
  await screen.findByText('Episode 2.3');
  expect(screen.getByRole('button', { name: /^Season 2/ }).getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector('[data-episode-id="s2e3"]')?.getAttribute('aria-current')).toBe('true');
  expect(document.querySelector('[data-episode-id="s2e1"]')?.getAttribute('aria-current')).toBeNull();
  expect(url()).toBe('/tv?item=s2e3'); // survives refresh / can be shared

  fireEvent.click(screen.getByRole('button', { name: 'Play S2E3' }));
  expect(screen.getByTestId('player').textContent).toBe('s2e3');
});

it('a season link selects that season (matched by id, else by Jellyfin index)', async () => {
  open(['/tv?item=season2']);
  await screen.findByRole('dialog', { name: 'Show X' });
  await screen.findByText('Episode 2.1');
  expect(screen.getByRole('button', { name: /^Season 2/ }).getAttribute('aria-pressed')).toBe('true');
  expect(document.querySelector('[aria-current="true"]')).toBeNull();
});

it('opening a show pushes ?item= and Back closes the detail instead of leaving the page', async () => {
  open(['/home', '/tv']);
  fireEvent.click(await screen.findByRole('button', { name: 'poster:Show X' }));
  await screen.findByRole('dialog', { name: 'Show X' });
  expect(url()).toBe('/tv?item=series1');

  fireEvent.click(screen.getByRole('button', { name: 'browser-back', hidden: true }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(url()).toBe('/tv');
});

it('the close button pops the pushed entry; a pasted link just drops the param', async () => {
  open(['/home', '/tv']);
  fireEvent.click(await screen.findByRole('button', { name: 'poster:Show X' }));
  await screen.findByRole('dialog', { name: 'Show X' });
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(url()).toBe('/tv'));
  // Balanced: one more Back leaves /tv for the page before it.
  fireEvent.click(screen.getByRole('button', { name: 'browser-back' }));
  await waitFor(() => expect(url()).toBe('/home'));

  cleanup();
  open(['/home', '/tv?item=series1']);
  await screen.findByRole('dialog', { name: 'Show X' });
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(url()).toBe('/tv'));
  fireEvent.click(screen.getByRole('button', { name: 'browser-back' }));
  await waitFor(() => expect(url()).toBe('/home'));
});

it('an episode can be marked watched from its expanded row, and the season chip count follows', async () => {
  open(['/tv?item=season1']);
  await screen.findByText('Episode 1.1');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Season 1/ }).textContent).toContain('3'));
  fireEvent.click(screen.getByRole('button', { name: 'Show details and actions for Episode 1.1' }));
  expect(screen.getByText('Plot 1.1')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark watched: Episode 1.1' })); });
  expect(setPlayed).toHaveBeenCalledWith('s1e1', true, undefined, 'series1');
  await waitFor(() => expect(screen.getByRole('button', { name: /^Season 1/ }).textContent).toContain('2'));
  expect(screen.getByRole('button', { name: 'Mark unwatched: Episode 1.1' })).toBeTruthy();
});

it('shows a My list rail of saved SERIES, and the My list toggle filters the grid through ?mylist=1', async () => {
  open(['/tv']);
  expect(await screen.findByRole('button', { name: 'poster:Listed Show' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'poster:Film Y' })).toBeNull(); // movies belong to /movies
  expect(seriesPage).toHaveBeenLastCalledWith(0, 50, expect.objectContaining({ favorites: false }));

  fireEvent.click(screen.getByRole('button', { name: 'My list only' }));
  await waitFor(() => expect(url()).toBe('/tv?mylist=1'));
  await waitFor(() => expect(seriesPage).toHaveBeenLastCalledWith(0, 50, expect.objectContaining({ favorites: true })));
  expect(screen.getByRole('button', { name: 'My list only' }).getAttribute('aria-pressed')).toBe('true');

  // The filter survives opening and closing a detail (both rewrite the query string).
  fireEvent.click(await screen.findByRole('button', { name: 'poster:Show X' }));
  await screen.findByRole('dialog', { name: 'Show X' });
  expect(url()).toBe('/tv?mylist=1&item=series1');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(url()).toBe('/tv?mylist=1'));

  cleanup();
  seriesPage.mockClear();
  open(['/tv?mylist=1']); // the Dashboard's "See all"
  await screen.findByRole('button', { name: 'poster:Show X' });
  expect(seriesPage).toHaveBeenCalledWith(0, 50, expect.objectContaining({ favorites: true }));
});

it('opens a show at the season the viewer is in, with Play on the next episode', async () => {
  watchedUpTo(4); // all of season 1 and the first of season 2
  open(['/tv?item=series1']);
  expect(await screen.findByRole('button', { name: 'Play S2E2' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Season 2/ }).getAttribute('aria-pressed')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: /^Season 1/ })); // a look back does not lose the place
  await screen.findByText('Episode 1.1');
  expect(screen.getByRole('button', { name: 'Play S2E2' })).toBeTruthy();
});

it('a show once marked watched shows its new episodes as unwatched, and one episode can be unmarked', async () => {
  watchedUpTo(4, { ...SERIES, played: true, playedPct: 100 });
  open(['/tv?item=series1']);
  expect(await screen.findByRole('button', { name: 'Play S2E2' })).toBeTruthy();
  fireEvent.click(await screen.findByRole('button', { name: 'Show details and actions for Episode 2.1' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark unwatched: Episode 2.1' })); });
  expect(setPlayed).toHaveBeenCalledWith('s2e1', false, undefined, 'series1');

  // "Mark watched" means what it says, whatever the old mark was.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark watched' })); });
  expect(setPlayed).toHaveBeenLastCalledWith('series1', true, undefined);
});

it('a fully watched show offers to play again from its first episode', async () => {
  watchedUpTo(6);
  open(['/tv?item=series1']);
  expect(await screen.findByRole('button', { name: 'Play again S1E1' })).toBeTruthy();
});

it('the next episode of a show stands in Continue watching and stays away once removed', async () => {
  nextUp = [ALL[3]];
  open(['/tv']);
  await screen.findByText('tile:Episode 2.1');
  fireEvent.click(screen.getByRole('button', { name: 'Remove from Continue watching' }));
  expect(screen.queryByText('tile:Episode 2.1')).toBeNull();
  expect(setPlayed).not.toHaveBeenCalled();
  cleanup();
  open(['/tv']);
  await screen.findByRole('button', { name: 'poster:Show X' });
  expect(screen.queryByText('tile:Episode 2.1')).toBeNull();
  cleanup();
  userId = 2; // somebody else on the same tablet
  open(['/tv']);
  expect(await screen.findByText('tile:Episode 2.1')).toBeTruthy();
});

it('a failed next page stops and offers another try', async () => {
  seriesPage.mockResolvedValueOnce({ items: [SERIES], total: 2, offset: 0, limit: 50, hasMore: true });
  open(['/tv']);
  const more = await screen.findByRole('button', { name: /Show more/ });
  seriesPage.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { fireEvent.click(more); });
  const again = screen.getByRole('button', { name: /Could not load more. Try again/ });
  seriesPage.mockResolvedValueOnce({ items: [{ id: 'series2', type: 'Series', name: 'Show Z' }], total: 2, offset: 1, limit: 50, hasMore: false });
  await act(async () => { fireEvent.click(again); });
  expect(screen.getByRole('button', { name: 'poster:Show Z' })).toBeTruthy();
});
