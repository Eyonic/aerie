// @vitest-environment jsdom
// Photos: swiping and zooming in the viewer, paging past the loaded photos, and errors that stay calm.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BrowserRouter, MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ native: {} as Record<string, any>, toast: vi.fn(), revision: 0, seen: [] as ((e: any[]) => void)[] }));
vi.mock('../src/lib/api', () => ({ api: { url: (v: string) => v, photos: { native: m.native }, users: async () => [] } }));
vi.mock('../src/lib/store', () => ({ toast: m.toast, useAuth: (pick: (s: any) => unknown) => pick({ user: { id: 1 } }) }));
vi.mock('leaflet', () => ({ default: {} }));
vi.mock('leaflet.markercluster', () => ({}));
vi.mock('../src/components/OnThisDay', () => ({ OnThisDay: () => null, useMemories: (_on: boolean, revision: number) => { m.revision = revision; return null; }, flattenMemories: () => [] }));
vi.mock('../src/components/PhotoAi', () => ({ FacesBanner: () => null, IndexingLine: () => null, PeopleView: () => null, PhotoSearchBox: () => null, PhotoSearchResults: () => null, usePhotoAiStatus: () => ({ status: null, reload() {}, setStatus() {} }) }));

import NativePhotos from '../src/pages/NativePhotos';
import { clampView, swipeResult, zoomAt } from '../src/components/PhotoStage';

const photo = (name: string, over = {}) => ({ path: `Photos/${name}`, takenAt: '2024-05-01T10:00:00Z', width: 400, height: 300, size: 1, camera: null, lat: null, lon: null, favorite: false, ...over });
const open = async (name: string) => { fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) })); return screen.findByRole('dialog', { name: `Photo: ${name}` }); };
const page = () => render(<MemoryRouter initialEntries={['/photos']}><NativePhotos /></MemoryRouter>);

beforeEach(() => {
  m.toast.mockClear(); m.seen.length = 0;
  vi.stubGlobal('IntersectionObserver', class { constructor(cb: any) { m.seen.push(cb); } observe() { const cb = m.seen[m.seen.length - 1]; queueMicrotask(() => act(() => cb([{ isIntersecting: true }]))); } disconnect() {} });
  Object.assign(m.native, {
    status: async () => ({ count: 3, lastScan: 'x' }), albums: async () => ({ items: [] }), sharedAlbums: async () => ({ items: [] }),
    favorites: async () => ({ items: [photo('a.jpg', { favorite: true })] }), favorite: async () => ({}), remove: async () => ({ ok: true }),
    timeline: async () => ({ items: [photo('a.jpg'), photo('b.jpg'), photo('c.mp4', { kind: 'video' })], nextCursor: null }),
    version: () => '1', thumbUrl: (p: string) => `/thumb/${p}`, fileUrl: (p: string) => `/file/${p}`, videoThumbUrl: (p: string) => `/vthumb/${p}`, videoUrl: (p: string) => `/video/${p}`,
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('reads a drag as next, previous or nothing', () => {
  expect(swipeResult(-60, 5, 150, 390)).toBe('next');
  expect(swipeResult(200, 5, 900, 390)).toBe('prev');
  expect(swipeResult(-60, 5, 900, 390)).toBe('stay');
  expect(swipeResult(10, 200, 600, 390)).toBe('stay');
  expect(swipeResult(10, -200, 200, 390)).toBe('stay');
});

it('zooms around the finger and keeps the photo on screen', () => {
  expect(zoomAt({ scale: 1, x: 0, y: 0 }, 2, { x: 50, y: 0 })).toEqual({ scale: 2, x: -50, y: 0 });
  const view = clampView({ scale: 2, x: 999, y: 999 }, { width: 400, height: 800 }, { width: 400, height: 300 });
  expect(view).toEqual({ scale: 2, x: 200, y: 0 });
});

it('swipes to the next photo', async () => {
  page(); await open('a.jpg');
  const stage = screen.getByTestId('photo-stage');
  // jsdom has no PointerEvent; a mouse-shaped event with the pointer fields does the same job.
  const at = (type: string, x: number) => { const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 100 }); Object.assign(e, { pointerId: 1, pointerType: 'touch' }); fireEvent(stage, e); };
  at('pointerdown', 300); at('pointermove', 200); at('pointerup', 150);
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
});

it('goes on with the next photo after a delete', async () => {
  page(); await open('a.jpg');
  fireEvent.click(screen.getByTitle('Delete'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' , hidden: false }));
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
});

it('closes the viewer and lets the page scroll when the last favourite is taken away', async () => {
  page(); fireEvent.click(await screen.findByRole('button', { name: 'Favourites' }));
  await waitFor(() => expect(screen.getAllByRole('button', { name: /\.(jpg|mp4)/ })).toHaveLength(1));
  await open('a.jpg');
  fireEvent.click(screen.getByTitle('Remove from favourites'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(document.body.style.overflow).toBe('');
});

it('asks once for the next photos when the connection is gone, then offers a retry', async () => {
  let calls = 0;
  m.native.timeline = vi.fn(async (cursor?: string) => {
    if (!cursor) return { items: [photo('a.jpg')], nextCursor: 'n' };
    if (++calls === 1) throw new Error('offline');
    return { items: [photo('a.jpg'), photo('b.jpg')], nextCursor: null };
  });
  page();
  const retry = await screen.findByRole('button', { name: 'Try again' });
  await new Promise(r => setTimeout(r, 60));
  expect(calls).toBe(1);
  expect(m.toast).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  await screen.findByAltText('b.jpg');
  expect(screen.getAllByAltText('a.jpg')).toHaveLength(1);
});

it('says why a video was not added', async () => {
  page(); await screen.findByAltText('a.jpg');
  fireEvent.change(document.querySelector('input[type=file]')!, { target: { files: [new File(['x'], 'clip.mp4')] } });
  expect(m.toast).toHaveBeenCalledWith('1 file was not added', 'warning', expect.stringContaining('Files'));
});

it('steps back once when a linked photo is closed with a double tap', async () => {
  m.native.item = async () => photo('b.jpg');
  window.history.pushState(null, '', '/photos?item=Photos%2Fb.jpg');
  render(<BrowserRouter><NativePhotos /></BrowserRouter>);
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
  const back = vi.spyOn(window.history, 'back');
  const close = screen.getByTitle('Close');
  fireEvent.click(close); fireEvent.click(close);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await new Promise(r => setTimeout(r, 60));
  expect(back).toHaveBeenCalledTimes(1);
  expect(window.location.pathname + window.location.search).toBe('/photos');
  back.mockRestore();
});

it('stays in Photos when a linked photo is closed after a reload', async () => {
  m.native.item = async () => photo('b.jpg');
  window.history.pushState(null, '', '/before');
  window.history.pushState(null, '', '/photos?item=Photos%2Fb.jpg');
  window.history.pushState({ aerieBack: ['from-before-the-reload'] }, '');
  render(<BrowserRouter><NativePhotos /></BrowserRouter>);
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
  fireEvent.click(screen.getByTitle('Close'));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await new Promise(r => setTimeout(r, 100));
  expect(window.location.pathname).toBe('/photos');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('can swipe again after a pinch that ends almost at full size', async () => {
  page(); await open('a.jpg');
  const stage = screen.getByTestId('photo-stage');
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 800, right: 400, bottom: 800 }) as DOMRect;
  const at = (type: string, id: number, x: number) => { const e = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 400 }); Object.assign(e, { pointerId: id, pointerType: 'touch', isPrimary: id === 1 }); fireEvent(stage, e); };
  at('pointerdown', 1, 100); at('pointerdown', 2, 300); at('pointermove', 2, 310); at('pointerup', 2, 310); at('pointerup', 1, 100);
  at('pointerdown', 1, 300); at('pointermove', 1, 200); at('pointerup', 1, 150);
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
});

it('goes from an open album back to the album list, one layer at a time', async () => {
  m.native.albums = async () => ({ items: [{ id: 5, name: 'Summer', description: '', itemCount: 1, coverPath: null }] });
  m.native.albumItems = async () => ({ items: [photo('b.jpg')] });
  window.history.pushState(null, '', '/before');
  window.history.pushState(null, '', '/photos');
  render(<BrowserRouter><NativePhotos /></BrowserRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Albums' }));
  fireEvent.click(await screen.findByRole('button', { name: /Summer/ }));
  await screen.findByTitle('Back to albums');
  await open('b.jpg');
  act(() => window.history.back());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByTitle('Back to albums')).toBeTruthy();
  act(() => window.history.back());
  await waitFor(() => expect(screen.queryByTitle('Back to albums')).toBeNull());
  expect(window.location.pathname).toBe('/photos');
  await screen.findByRole('button', { name: /Summer/ });
});

it('asks for the memories again after a delete', async () => {
  page(); await open('a.jpg');
  const before = m.revision;
  fireEvent.click(screen.getByTitle('Delete'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  await screen.findByRole('dialog', { name: 'Photo: b.jpg' });
  expect(m.revision).toBe(before + 1);
});
