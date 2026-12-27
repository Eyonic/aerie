// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { NativePhoto, PhotoAiStatus, PhotoPerson } from '../src/lib/model';

const native = vi.hoisted(() => ({ search: vi.fn(), people: vi.fn(), personPhotos: vi.fn(), removeFromPerson: vi.fn() }));
vi.mock('../src/lib/api', async original => {
  const real = await original<typeof import('../src/lib/api')>();
  return { ...real, api: { ...real.api, photos: { ...real.api.photos, native: { ...real.api.photos.native, ...native } } } };
});

import { PeopleView, PhotoSearchBox, PhotoSearchResults } from '../src/components/PhotoAi';

const status = { configured: true, search: true, faces: true, facesPromptDismissed: true, total: 9, searchable: 9, facesDone: 9, failed: 0, people: 2, indexed: 9, indexing: false, paused: false, model: 'm' } as PhotoAiStatus;
const photo = (path: string) => ({ path, takenAt: '2024-05-01T10:00:00.000Z', favorite: false }) as NativePhoto;
const person = (id: string, name: string): PhotoPerson => ({ id, name, hidden: false, faceId: null, faces: 4, photos: 4 });

let host: HTMLDivElement, root: Root;
const render = (node: React.ReactNode) => act(async () => { root.render(node); });
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))!;
const press = (text: string) => act(async () => { button(text).click(); });
const thumbs = () => host.querySelectorAll('button[aria-label^="Photo"]').length;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(native).forEach(fn => fn.mockReset());
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ''; vi.useRealTimers(); });

it('keeps the space typed after a word when the search starts', async () => {
  vi.useFakeTimers();
  const Box = () => { const [q, setQ] = useState(''); return <><PhotoSearchBox value={q} onChange={setQ} /><output>{q}</output></>; };
  await render(<Box />);
  const input = host.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Emma ');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { vi.advanceTimersByTime(500); });
  expect(host.querySelector('output')!.textContent).toBe('Emma');
  expect(input.value).toBe('Emma ');
});

it('keeps the found photos when "Show more" fails', async () => {
  native.search.mockResolvedValueOnce({ items: [photo('a'), photo('b')], total: 4, nextOffset: 2 });
  await render(<PhotoSearchResults query="strand" status={status} onOpen={() => {}} onEnableSearch={() => {}} />);
  native.search.mockRejectedValueOnce(new Error('timeout'));
  await press('Show more');
  expect(thumbs()).toBe(2);
  native.search.mockResolvedValueOnce({ items: [photo('b'), photo('c')], total: 4, nextOffset: null });
  await press('Show more');
  expect(thumbs()).toBe(3);
});

it('a failed search can be tried again', async () => {
  native.search.mockRejectedValueOnce(new Error('timeout'));
  await render(<PhotoSearchResults query="strand" status={status} onOpen={() => {}} onEnableSearch={() => {}} />);
  native.search.mockResolvedValueOnce({ items: [photo('a')], total: 1, nextOffset: null });
  await press('Try again');
  expect(thumbs()).toBe(1);
});

it('a slow person never puts their photos under the next person', async () => {
  native.people.mockResolvedValue({ items: [person('a', 'Anna'), person('b', 'Bram')] });
  let answerAnna!: (v: unknown) => void;
  native.personPhotos.mockImplementation((id: string) => id === 'a' ? new Promise(r => { answerAnna = r; }) : Promise.resolve({ items: [photo('b1')] }));
  await render(<PeopleView status={status} onStatus={() => {}} onOpen={() => {}} />);
  await press('Anna');
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Back to people"]')!.click(); });
  await press('Bram');
  await act(async () => answerAnna({ items: [photo('a1'), photo('a2')] }));
  expect(host.querySelector('h2')!.textContent).toBe('Bram');
  expect(thumbs()).toBe(1);
});

it('phone Back closes the person instead of leaving Photos', async () => {
  native.people.mockResolvedValue({ items: [person('a', 'Anna')] });
  native.personPhotos.mockResolvedValue({ items: [photo('a1')] });
  await render(<PeopleView status={status} onStatus={() => {}} onOpen={() => {}} />);
  await press('Anna');
  await act(async () => {
    const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await popped;
  });
  expect(host.querySelector('h2')!.textContent).toBe('People');
});

it('Back with a photo open closes the photo and keeps the person', async () => {
  native.people.mockResolvedValue({ items: [person('a', 'Anna')] });
  native.personPhotos.mockResolvedValue({ items: [photo('a1')] });
  const Page = () => {
    const [open, setOpen] = useState(false);
    return <><PeopleView status={status} onStatus={() => {}} onOpen={() => setOpen(true)} />
      {open && <div role="dialog"><button aria-label="Close photo" onClick={() => setOpen(false)} /></div>}</>;
  };
  await render(<Page />);
  await press('Anna');
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label^="Photo from"]')!.click(); });
  expect(host.querySelector('[role="dialog"]')).toBeTruthy();
  const back = () => act(async () => {
    const popped = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }));
    window.history.back();
    await popped;
  });
  await back();
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(host.querySelector('h2')!.textContent).toBe('Anna');
  await back();
  expect(host.querySelector('h2')!.textContent).toBe('People');
});

it('a slow "Remove" does not touch the person opened after it', async () => {
  native.people.mockResolvedValue({ items: [person('a', 'Anna'), person('b', 'Bram')] });
  native.personPhotos.mockImplementation((id: string) => Promise.resolve({ items: id === 'a' ? [photo('a1'), photo('a2'), photo('a3')] : [photo('b1')] }));
  let removed!: (v: unknown) => void;
  native.removeFromPerson.mockImplementation(() => new Promise(r => { removed = r; }));
  await render(<PeopleView status={status} onStatus={() => {}} onOpen={() => {}} />);
  await press('Anna');
  await press('Not this person');
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click(); });
  await press('Remove 1');
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Back to people"]')!.click(); });
  await press('Bram');
  await act(async () => removed({ removed: 1 }));
  expect(host.querySelector('h2')!.textContent).toBe('Bram');
  expect(thumbs()).toBe(1);
});

it('turning content search on runs the search that was refused', async () => {
  native.search.mockRejectedValueOnce(new Error('photo_search_disabled'));
  const results = (search: boolean) => <PhotoSearchResults query="strand" status={{ ...status, search }} onOpen={() => {}} onEnableSearch={() => {}} />;
  await render(results(false));
  native.search.mockResolvedValueOnce({ items: [photo('a')], total: 1, nextOffset: null });
  await render(results(true));
  expect(thumbs()).toBe(1);
});

it('people that could not load are not shown as "no people"', async () => {
  native.people.mockRejectedValueOnce(new Error('offline'));
  await render(<PeopleView status={status} onStatus={() => {}} onOpen={() => {}} />);
  expect(host.textContent).toContain("Couldn't load People");
  native.people.mockResolvedValueOnce({ items: [person('a', 'Anna')] });
  await press('Try again');
  expect(host.textContent).toContain('Anna');
  await render(<PeopleView status={null} statusFailed onRetryStatus={() => {}} onStatus={() => {}} onOpen={() => {}} />);
  expect(button('Try again')).toBeTruthy();
});
