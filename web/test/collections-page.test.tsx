// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ media: {} as Record<string, any>, toast: vi.fn() }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, media: m.media } }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, usePlayer: { getState: () => ({}) } }));
vi.mock('../src/components/media', () => ({ PosterCard: ({ item }: any) => <p>{item.name}</p>, VideoPlayer: () => null }));

import Collections from '../src/pages/Collections';

const settle = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const open = async () => { render(<MemoryRouter><Collections /></MemoryRouter>); await settle(); };

beforeEach(() => {
  m.toast.mockClear();
  m.media.collections = vi.fn(async () => ({ items: [
    { id: 'a', name: 'Slow shelf', builtin: true, rule: {} },
    { id: 'b', name: 'My comedies', builtin: false, rule: { types: 'Movie,Series', genre: 'Comedy', minRating: '7' } },
  ] }));
  m.media.collectionItems = vi.fn(async (id: string) => ({ items: [{ id: `${id}1`, type: 'Movie', name: `Film of ${id}` }] }));
  m.media.createCollection = vi.fn(async () => ({}));
  m.media.removeCollection = vi.fn(async () => ({}));
});
afterEach(cleanup);

it('a slow answer of a closed collection does not land in the next one', async () => {
  let answer: (v: any) => void = () => {};
  const quick = m.media.collectionItems;
  m.media.collectionItems = (id: string) => id === 'a' ? new Promise(r => { answer = r; }) : quick(id);
  await open();
  fireEvent.click(screen.getByText('Slow shelf'));
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  fireEvent.click(screen.getByText('My comedies'));
  await settle();
  answer({ items: [{ id: 'a1', type: 'Movie', name: 'Film of a' }] });
  await settle();
  expect(screen.getByText('Film of b')).toBeTruthy();
  expect(screen.queryByText('Film of a')).toBeNull();
});

it('describes an own collection in words and deletes it only after a yes', async () => {
  await open();
  expect(screen.getByText('Movies & TV · Comedy · rated 7 or higher')).toBeTruthy();
  fireEvent.click(screen.getByText('My comedies'));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Delete collection' }));
  expect(m.media.removeCollection).not.toHaveBeenCalled();
  m.media.removeCollection.mockRejectedValueOnce(new Error('away'));
  const confirm = () => fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete this collection?' })).getByRole('button', { name: 'Delete' }));
  confirm();
  await settle();
  expect(m.toast).toHaveBeenLastCalledWith('Could not delete the collection', 'error', expect.any(String));
  fireEvent.click(screen.getByRole('button', { name: 'Delete collection' }));
  confirm();
  await settle();
  expect(m.media.removeCollection).toHaveBeenLastCalledWith('b');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('a slow delete does not close the collection opened after it', async () => {
  let done: (v: any) => void = () => {};
  m.media.removeCollection = vi.fn(() => new Promise(r => { done = r; }));
  await open();
  fireEvent.click(screen.getByText('My comedies'));
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Delete collection' }));
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete this collection?' })).getByRole('button', { name: 'Delete' }));
  fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }));
  await settle();
  fireEvent.click(screen.getByText('Slow shelf'));
  await settle();
  done({});
  await settle();
  expect(screen.getByText('Film of a')).toBeTruthy();
});

it('creates once on a double tap, and not without a name', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'New collection' }));
  const create = screen.getByRole('button', { name: 'Create' });
  fireEvent.click(create);
  expect(m.media.createCollection).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: ' Thrillers ' } });
  act(() => { create.click(); create.click(); }); // in one moment, before the page redraws
  await settle();
  expect(m.media.createCollection).toHaveBeenCalledTimes(1);
  expect(m.media.createCollection.mock.calls[0][0].name).toBe('Thrillers');
});
