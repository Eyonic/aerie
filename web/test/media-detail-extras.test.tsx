// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const setFavorite = vi.fn(async (_id: string, favorite: boolean) => ({ ok: true, favorite }));
vi.mock('../src/lib/api', () => ({ api: { url: (value: string) => value, media: { setFavorite: (id: string, favorite: boolean) => setFavorite(id, favorite), detail: vi.fn() } } }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn() }));

import { CastRail, ClickableChips, FavoriteButton, MediaFacts, externalHref, versionSummary } from '../src/components/MediaDetailExtras';

afterEach(() => { cleanup(); setFavorite.mockClear(); });

const ID = 'a'.repeat(32);
const detail = (trailerUrl?: string) => ({
  people: [{ id: ID, name: 'Dana Director', type: 'Director' }], studios: [{ id: 'b'.repeat(32), name: 'Studio One' }],
  officialRating: 'PG-13', tagline: 'In space…', trailerUrl, favorite: false, collection: null,
  versions: [{ name: 'Main', resolution: '4K', videoCodec: 'hevc', container: 'mkv', audio: [{ lang: 'eng', codec: 'eac3', channels: 6 }, { lang: 'eng', codec: 'eac3', channels: 6 }], subs: [{ lang: 'dut' }] }],
});

it('renders the trailer only as an external new-tab link, never for a non-http url', () => {
  const view = render(<MemoryRouter><MediaFacts detail={detail('https://www.youtube.com/watch?v=abc')} /></MemoryRouter>);
  const link = screen.getByRole('link', { name: /watch trailer/i });
  expect(link.getAttribute('href')).toBe('https://www.youtube.com/watch?v=abc');
  expect(link.getAttribute('target')).toBe('_blank');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(view.container.querySelector('iframe, video, embed, object')).toBeNull();
  expect(screen.getByText('PG-13')).toBeTruthy();
  cleanup();
  render(<MemoryRouter><MediaFacts detail={detail('javascript:alert(1)')} /></MemoryRouter>);
  expect(screen.queryByRole('link', { name: /watch trailer/i })).toBeNull();
  expect(externalHref('data:text/html,x')).toBeUndefined();
});

it('summarises versions without repeating identical tracks', () => {
  expect(versionSummary(detail().versions[0])).toEqual({ video: '4K · HEVC · MKV', audio: 'English — EAC3 5.1', subs: 'Dutch' });
});

it('cast and chips are real buttons that hand the page a filter, or links into the movie grid without a handler', () => {
  const onPerson = vi.fn(); const onGenre = vi.fn(); const onYear = vi.fn();
  render(<MemoryRouter>
    <CastRail people={[{ id: ID, name: 'Ada Actor', role: 'Hero', type: 'Actor' }]} onPerson={onPerson} />
    <ClickableChips genres={['Horror']} year={1979} onGenre={onGenre} onYear={onYear} />
  </MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /ada actor/i }));
  expect(onPerson).toHaveBeenCalledWith(expect.objectContaining({ id: ID, name: 'Ada Actor' }));
  fireEvent.click(screen.getByRole('button', { name: 'Horror' }));
  fireEvent.click(screen.getByRole('button', { name: '1979' }));
  expect(onGenre).toHaveBeenCalledWith('Horror');
  expect(onYear).toHaveBeenCalledWith('1979');
  cleanup();
  render(<MemoryRouter><CastRail people={[{ id: ID, name: 'Ada Actor' }]} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: /ada actor/i }).getAttribute('href')).toBe(`/movies?person=${ID}&personName=Ada%20Actor`);
});

it('My list button waits for the loaded state, toggles optimistically and reverts on failure', async () => {
  const onChange = vi.fn();
  const view = render(<FavoriteButton itemId={ID} favorite={undefined} onChange={onChange} />);
  expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<FavoriteButton itemId={ID} favorite={false} onChange={onChange} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /my list/i })); });
  expect(setFavorite).toHaveBeenCalledWith(ID, true);
  expect(onChange).toHaveBeenCalledWith(true);
  expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true');
  setFavorite.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { fireEvent.click(screen.getByRole('button')); });
  expect(screen.getByRole('button').getAttribute('aria-pressed')).toBe('true');
  expect(onChange).toHaveBeenCalledTimes(1);
});
