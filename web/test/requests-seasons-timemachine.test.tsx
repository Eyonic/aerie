// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SeasonPicker, { seasonRequestPayload, type SeasonOption } from '../src/pages/requests/SeasonPicker';
import { compareProgressText } from '../src/pages/TimeMachine';
import { readLibraryView } from '../src/pages/Audiobooks';

const SEASONS: SeasonOption[] = [
  { seasonNumber: 1, name: 'Season 1', episodeCount: 10, state: 'available' },
  { seasonNumber: 2, name: 'Season 2', episodeCount: 8, state: 'requested' },
  { seasonNumber: 3, name: 'Season 3', episodeCount: 8, state: 'none' },
  { seasonNumber: 4, name: 'Season 4', episodeCount: 1, state: 'none' },
];

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('the season payload only carries requestable seasons, in order', () => {
  expect(seasonRequestPayload(new Set([4, 3, 1, 2]), SEASONS)).toBe('3,4');
  expect(seasonRequestPayload(new Set([1, 2]), SEASONS)).toBeNull();
  expect(seasonRequestPayload(new Set([3]), SEASONS)).toBe('3');
});

it('the picker disables seasons in the library or already requested and submits the picked ones', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(SEASONS), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  const onRequest = vi.fn();
  render(<SeasonPicker tmdbId={42} busy={false} onRequest={onRequest} />);
  await waitFor(() => expect(screen.getByText('Season 3')).toBeTruthy());
  const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
  expect(boxes.map(box => box.disabled)).toEqual([true, true, false, false]);
  expect(screen.getByText('In library')).toBeTruthy();
  expect(screen.getByText('1 episode')).toBeTruthy();
  fireEvent.click(boxes[3]); // untick season 4
  fireEvent.click(screen.getByRole('button', { name: /Request 1 season$/ }));
  expect(onRequest).toHaveBeenCalledWith('3');
  expect((fetch as any).mock.calls[0][0]).toBe('/api/requests/tv/42/seasons');
});

it('Time Machine compare progress reads like a sentence', () => {
  expect(compareProgressText({ scannedFiles: 1200, scannedBytes: 0, hashedFiles: 0, hashedBytes: 0, currentPath: '/a' }, 9000))
    .toBe(`Checked ${(1200).toLocaleString()} of ~${(9000).toLocaleString()} files`);
  expect(compareProgressText({ scannedFiles: 1, scannedBytes: 0, hashedFiles: 1, hashedBytes: 0, currentPath: '/a' }, 0))
    .toBe('Checked 1 file · re-reading 1 touched file');
});

it('the audiobook library view comes from ?view=', () => {
  expect(readLibraryView('standalone')).toBe('standalone');
  expect(readLibraryView('all')).toBe('all');
  expect(readLibraryView(null)).toBe('series');
  expect(readLibraryView('bogus')).toBe('series');
});
