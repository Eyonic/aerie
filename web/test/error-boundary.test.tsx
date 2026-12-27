// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ErrorBoundary, isChunkLoadError, reloadOnceForChunkError } from '../src/components/ErrorBoundary';

function Boom({ error }: { error: Error }): React.ReactElement { throw error; }

beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal('sessionStorage', { getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value), removeItem: (key: string) => stored.delete(key), clear: () => stored.clear() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('ErrorBoundary', () => {
  it('replaces a crashed page with a recovery card while siblings (the shell) stay mounted', () => {
    render(<div><nav>Shell nav</nav><ErrorBoundary><Boom error={new Error('render exploded')} /></ErrorBoundary></div>);
    expect(screen.getByText('Shell nav')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Something went wrong')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go home' }).getAttribute('href')).toBe('/');
  });

  it('recovers when its key changes (navigation to another page)', () => {
    const view = render(<ErrorBoundary key="/a"><Boom error={new Error('x')} /></ErrorBoundary>);
    expect(screen.getByRole('alert')).toBeTruthy();
    view.rerender(<ErrorBoundary key="/b"><p>Healthy page</p></ErrorBoundary>);
    expect(screen.getByText('Healthy page')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('recognises stale lazy-chunk failures across browsers', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: https://x/assets/Files-abc.js'))).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError(Object.assign(new Error('Loading chunk 7 failed'), { name: 'ChunkLoadError' }))).toBe(true);
    expect(isChunkLoadError(new TypeError('error loading dynamically imported module'))).toBe(true);
    expect(isChunkLoadError(new Error("Cannot read properties of undefined (reading 'map')"))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it('reloads exactly once for a chunk error and never for ordinary errors', () => {
    const reload = vi.fn();
    const stale = new TypeError('Failed to fetch dynamically imported module: /assets/Files-abc.js');
    expect(reloadOnceForChunkError(new Error('plain bug'), reload)).toBe(false);
    expect(reloadOnceForChunkError(stale, reload)).toBe(true);
    expect(reloadOnceForChunkError(stale, reload)).toBe(false); // still missing after the reload → no loop
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload when sessionStorage is unavailable (cannot guard against a loop)', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } });
    const reload = vi.fn();
    expect(reloadOnceForChunkError(new TypeError('Importing a module script failed.'), reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('offline: says so and does not reload into nothing', () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const reload = vi.fn();
    const missing = new TypeError('Failed to fetch dynamically imported module: /assets/Files-abc.js');
    expect(reloadOnceForChunkError(missing, reload)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    render(<ErrorBoundary><Boom error={missing} /></ErrorBoundary>);
    expect(screen.getByText('You are offline')).toBeTruthy();
  });
});
