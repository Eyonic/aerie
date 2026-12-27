// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { api } from '../src/lib/api';
import { Toaster } from '../src/components/ui';
import Requests, { groupRequests, reqState } from '../src/pages/Requests';

const status = (online = true) => ({ configured: true, online, music: { configured: false, online: false }, books: { configured: false, online: false, requests: false } });
const FILM = { id: 1, tmdbId: 1, mediaType: 'movie', title: 'Mamma Mia!', year: '2008' };

let search: any, list: any, create: any, statusCall: any;
beforeEach(() => {
  statusCall = vi.spyOn(api.requests, 'status').mockResolvedValue(status() as any);
  vi.spyOn(api.requests, 'trending').mockResolvedValue([]);
  list = vi.spyOn(api.requests, 'list').mockResolvedValue([]);
  search = vi.spyOn(api.requests, 'search').mockResolvedValue([]);
  create = vi.spyOn(api.requests, 'create').mockResolvedValue({ ok: true });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const Where = () => { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; };
const open = () => render(<MemoryRouter initialEntries={['/requests']}><Requests /><Where /></MemoryRouter>);
const type = async (text: string) => fireEvent.change(await screen.findByPlaceholderText(/Search for a movie/), { target: { value: text } });

it('a search that fails says so and can be tried again; it is not "nothing found"', async () => {
  search.mockRejectedValueOnce(new Error('Server error')).mockResolvedValueOnce([FILM, FILM]);
  open(); await type('mamma mia');
  await screen.findByText('The search did not work');
  expect(screen.queryByText('No results')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
  await screen.findByText('1 title'); // and a title that comes twice is shown once
});

it('a search without results says so', async () => {
  open(); await type('zzzz');
  await screen.findByText('No results');
});

it('while the service is away the page explains it, and comes back after "Try again"', async () => {
  statusCall.mockResolvedValueOnce(status(false) as any);
  list.mockRejectedValueOnce(new Error('Server error'));
  open();
  await screen.findByText('Requests are away for a moment');
  expect(screen.queryByText(/haven't requested anything/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
  await screen.findByText(/haven't requested anything/);
  expect(screen.queryByText('Requests are away for a moment')).toBeNull();
});

it('no answer from Aerie is not "not set up"', async () => {
  statusCall.mockRejectedValueOnce(new Error('network'));
  open();
  await screen.findByText('Requests could not be loaded');
  fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
  await screen.findByText('My requests');
});

it('a list that did not load is not an empty list', async () => {
  list.mockRejectedValueOnce(new Error('Server error'));
  open();
  await screen.findByText('Your requests could not be loaded');
  expect(screen.queryByText(/haven't requested anything/)).toBeNull();
});

it('a double request turns into "Requested" on the card', async () => {
  search.mockResolvedValue([FILM]);
  create.mockResolvedValue({ ok: true, already: true });
  open(); await type('mamma mia');
  fireEvent.click(await screen.findByRole('button', { name: /^Request$/ }));
  await waitFor(() => expect(screen.getAllByText('Requested').length).toBeGreaterThan(0));
  expect(screen.queryByRole('button', { name: /^Request$/ })).toBeNull();
});

it.each([true, false])('a series that is partly here can still be watched after asking for more (already: %s)', async already => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no season details'); }));
  try {
    search.mockResolvedValue([{ ...FILM, mediaType: 'tv', title: 'Dark', status: 4 }]);
    create.mockResolvedValue({ ok: true, already });
    render(<Toaster />);
    open(); await type('dark');
    fireEvent.click(await screen.findByRole('button', { name: /Partly in library/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Request all seasons/ }));
    await screen.findByText(already ? 'Already requested' : 'Requested “Dark”');
    expect(screen.getByRole('button', { name: /Watch now/ })).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

it('Watch opens the title itself, never another film that looks like it', async () => {
  const found = vi.spyOn(api.media, 'search').mockResolvedValue([{ id: 'other', type: 'Movie', name: 'Mamma Mia! Here We Go Again' }] as any);
  search.mockResolvedValue([{ ...FILM, status: 5 }]);
  open(); await type('mamma mia');
  fireEvent.click(await screen.findByRole('button', { name: /Watch/ }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/movies'));
  cleanup();
  found.mockResolvedValue([{ id: 'old', type: 'Movie', name: 'Mamma Mia', year: 1999 }, { id: 'right', type: 'Movie', name: 'Mamma Mia!', year: 2008 }] as any);
  open(); await type('mamma mia');
  fireEvent.click(await screen.findByRole('button', { name: /Watch/ }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/movies?item=right'));
  cleanup();
  search.mockResolvedValue([{ ...FILM, status: 5, jellyfinMediaId: 'f'.repeat(32) }]);
  open(); await type('mamma mia');
  fireEvent.click(await screen.findByRole('button', { name: /Watch/ }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe(`/movies?item=${'f'.repeat(32)}`));
});

it('Watch does not mix up titles in another script, and finds one written without its accent', async () => {
  const found = vi.spyOn(api.media, 'search').mockResolvedValue([{ id: 'other', type: 'Movie', name: '君の名は' }] as any);
  search.mockResolvedValue([{ ...FILM, title: '千と千尋の神隠し', status: 5 }]);
  open(); await type('spirited');
  fireEvent.click(await screen.findByRole('button', { name: /Watch/ }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/movies'));
  cleanup();
  found.mockResolvedValue([{ id: 'amelie', type: 'Movie', name: 'Amelie' }] as any);
  search.mockResolvedValue([{ ...FILM, title: 'Amélie', status: 5 }]);
  open(); await type('amelie');
  fireEvent.click(await screen.findByRole('button', { name: /Watch/ }));
  await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/movies?item=amelie'));
});

it('a title that was removed and is asked for twice still turns into "Requested"', async () => {
  search.mockResolvedValue([{ ...FILM, status: 7 }]);
  create.mockResolvedValue({ ok: true, already: true });
  open(); await type('mamma mia');
  fireEvent.click(await screen.findByRole('button', { name: /^Request$/ }));
  await waitFor(() => expect(screen.queryByRole('button', { name: /^Request$/ })).toBeNull());
});

it('an audiobook search that fails can be tried again', async () => {
  statusCall.mockResolvedValue({ ...status(), books: { configured: true, online: true, requests: true } } as any);
  vi.spyOn(api.requests, 'booksMine').mockResolvedValue([]);
  vi.spyOn(api.requests, 'booksBrowse').mockResolvedValue({ items: [], categories: [], languages: [], total: 0, live: true } as any);
  const books = vi.spyOn(api.requests, 'booksSearch').mockRejectedValueOnce(new Error('Server error')).mockResolvedValue([]);
  open();
  fireEvent.click(await screen.findByRole('tab', { name: /Audiobooks/ }));
  fireEvent.change(await screen.findByPlaceholderText(/Search audiobooks/), { target: { value: 'dune' } });
  await screen.findByText('The search did not work');
  fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
  await screen.findByText('No audiobooks found');
  expect(books).toHaveBeenCalledTimes(2);
});

it('one card per title, with a state that is true', async () => {
  const req = (id: number, over: any = {}) => ({ id, status: 2, mediaType: 'tv', title: 'Dark', tmdbId: 7, mediaStatus: 3, ...over });
  expect(groupRequests([req(3, { status: 3, mediaStatus: 2 }), req(2), req(1), req(9, { mediaType: 'movie' })]).map(r => [r.id, r.ids]))
    .toEqual([[2, [3, 2, 1]], [9, [9]]]);
  expect(reqState(req(1)).label).toBe('On its way');
  expect(reqState(req(1, { downloadPercent: 42 }))).toMatchObject({ label: 'Downloading', detail: '42% done', progress: 42 });
  expect(reqState(req(1, { status: 4 })).label).toBe('Did not work');
  expect(reqState(req(1, { status: 5, mediaStatus: 7 })).label).toBe('No longer here');
  expect(reqState(req(1, { status: 1, mediaStatus: 2 })).label).toBe('Waiting for a yes');
  expect(reqState(req(1, { status: 1, mediaStatus: 7 })).label).toBe('Waiting for a yes'); // asked for again
  list.mockResolvedValue([req(3), req(2)]);
  open();
  expect(await screen.findAllByRole('button', { name: /Remove Dark/ })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /Remove Dark/ }));
  await screen.findByText(/haven't requested anything/);
});
