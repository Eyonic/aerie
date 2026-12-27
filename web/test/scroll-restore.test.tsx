// @vitest-environment jsdom
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import {
  readScrollSnapshot, saveScrollSnapshot, scrollSnapshotKey, shouldRestoreScroll, useScrollRestore,
} from '../src/lib/scroll-restore';

// act() flushes React work when its scope exits: one scope per load → render → next-load step.
const step = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 15)));
const settle = async (_ms?: number) => { for (let i = 0; i < 8; i++) await step(); };

function memoryStorage(): Storage {
  const entries = new Map<string, string>();
  return {
    get length() { return entries.size; },
    clear: () => entries.clear(),
    getItem: key => entries.get(key) ?? null,
    key: index => Array.from(entries.keys())[index] ?? null,
    removeItem: key => { entries.delete(key); },
    setItem: (key, value) => { entries.set(key, String(value)); },
  };
}

describe('scroll snapshots', () => {
  it('round-trips per history entry, falls back to the URL for the keyless first entry, and stays bounded', () => {
    const storage = memoryStorage();
    expect(scrollSnapshotKey({ key: 'abc123', pathname: '/movies', search: '?sort=title' })).toBe('k:abc123');
    expect(scrollSnapshotKey({ key: 'default', pathname: '/movies', search: '?sort=title' })).toBe('u:/movies?sort=title');
    for (let i = 0; i < 60; i++) saveScrollSnapshot(`k:${i}`, { top: i * 10.4, count: 50 }, storage, 1000 + i);
    expect(readScrollSnapshot('k:0', storage)).toBeNull(); // oldest pruned
    expect(readScrollSnapshot('k:59', storage)).toMatchObject({ top: 614, count: 50 });
    storage.setItem('aerie-scroll-v1', '{broken');
    expect(readScrollSnapshot('k:59', storage)).toBeNull();
  });

  it('restores on Back/Forward and reload, never on a fresh or in-app forward navigation', () => {
    expect(shouldRestoreScroll('POP', true, 'navigate')).toBe(true);
    expect(shouldRestoreScroll('POP', false, 'reload')).toBe(true);
    expect(shouldRestoreScroll('POP', false, 'back_forward')).toBe(true);
    expect(shouldRestoreScroll('POP', false, 'navigate')).toBe(false);
    expect(shouldRestoreScroll('PUSH', true, 'reload')).toBe(false);
    expect(shouldRestoreScroll('REPLACE', true, 'reload')).toBe(false);
  });
});

describe('useScrollRestore', () => {
  let main: HTMLElement;
  let loads = 0;
  beforeEach(() => {
    sessionStorage.clear();
    loads = 0;
    main = document.createElement('main');
    main.id = 'main-content';
    document.body.appendChild(main);
    Object.defineProperty(main, 'clientHeight', { configurable: true, get: () => 500 });
  });
  afterEach(() => { cleanup(); main.remove(); });

  // 50 items per page, 10px per item: the grid is only tall enough once the pages are back.
  function Grid() {
    const [count, setCount] = useState(50);
    const [busy, setBusy] = useState(false);
    const total = 200;
    Object.defineProperty(main, 'scrollHeight', { configurable: true, get: () => count * 10 });
    const loadMore = async () => {
      if (busy || count >= total) return;
      loads++;
      setBusy(true);
      await new Promise(resolve => setTimeout(resolve, 5));
      setCount(n => n + 50); setBusy(false);
    };
    useScrollRestore({ ready: true, count, canLoadMore: count < total, busy, loadMore });
    const navigate = useNavigate();
    return <div><span data-testid="count">{count}</span><button type="button" onClick={() => navigate('/other')}>Leave</button></div>;
  }
  function Other() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => navigate(-1)}>Back</button>;
  }
  const app = () => render(
    <MemoryRouter initialEntries={['/grid']}>
      <Routes><Route path="/grid" element={<Grid />} /><Route path="/other" element={<Other />} /></Routes>
    </MemoryRouter>,
  );

  it('saves {scrollTop, loaded count} on leaving and restores both on Back', async () => {
    window.dispatchEvent(new PopStateEvent('popstate')); // an in-app Back has happened in this document
    // An earlier visit left at 150 loaded items, deep in the grid.
    saveScrollSnapshot('u:/grid', { top: 900, count: 150 });

    app();
    await settle(80);
    expect(screen.getByTestId('count').textContent).toBe('150');
    expect(loads).toBe(2);
    expect(main.scrollTop).toBe(900);

    // Leaving stores the live position for this entry; Back brings it back.
    main.scrollTop = 640;
    main.dispatchEvent(new Event('scroll'));
    await act(async () => { screen.getByRole('button', { name: 'Leave' }).click(); });
    expect(readScrollSnapshot('u:/grid')).toMatchObject({ top: 640, count: 150 });
    main.scrollTop = 0;
    await act(async () => { screen.getByRole('button', { name: 'Back' }).click(); });
    await settle(80);
    expect(screen.getByTestId('count').textContent).toBe('150');
    expect(main.scrollTop).toBe(640);
  });

  it('gives the scroll back to the user as soon as they touch it', async () => {
    window.dispatchEvent(new PopStateEvent('popstate'));
    saveScrollSnapshot('u:/grid', { top: 900, count: 150 });
    app();
    window.dispatchEvent(new Event('wheel'));
    await settle(80);
    expect(main.scrollTop).toBe(0);
  });
});
