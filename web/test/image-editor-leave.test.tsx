// @vitest-environment jsdom
// Leaving the image editor right after a change must still keep a recovery copy.
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({ save: vi.fn(async (_draft: any) => {}) }));
vi.mock('../src/lib/image-recovery', () => ({ saveImageRecoveryDraft: m.save, loadImageRecoveryDraft: async () => null, clearImageRecoveryDraft: async () => {} }));
vi.mock('../src/lib/store', () => ({ toast: vi.fn(), useAuth: (pick: (s: any) => unknown) => pick({ user: { id: 1 } }) }));
vi.mock('../src/lib/api', () => ({ api: {
  url: (v: string) => v, files: { rawUrl: (p: string) => p, recent: async () => [] },
  images: { status: async () => ({ available: false }) }, ai: { transcribeStatus: async () => ({ available: false }) },
} }));

import ImageEditor from '../src/pages/ImageEditor';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function openPicture() {
  const g = new Proxy({}, { get: (_t, key) => key === 'getImageData' ? () => ({ data: new Uint8ClampedArray(4) }) : () => ({ addColorStop() {} }), set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(g as any);
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(cb => cb(new Blob(['x'])));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('Image', class { naturalWidth = 40; naturalHeight = 30; onload?: () => void; set src(_v: string) { setTimeout(() => act(() => this.onload?.())); } });
  const view = render(<MemoryRouter initialEntries={['/image-editor?path=/cat.png']}><ImageEditor /></MemoryRouter>);
  await screen.findAllByTitle('Close');
  await act(() => new Promise(r => setTimeout(r, 60)));
  return view;
}

it('writes the recovery copy at once when the page is left before the delay is over', async () => {
  m.save.mockClear();
  const view = await openPicture();
  fireEvent.click(screen.getAllByRole('button', { name: 'Adjust' })[0]);
  fireEvent.change(screen.getAllByRole('slider')[0], { target: { value: '30' } });
  await screen.findByText(/Unsaved/);
  expect(m.save).not.toHaveBeenCalled();
  view.unmount();
  await waitFor(() => expect(m.save).toHaveBeenCalledTimes(1));
  expect(m.save.mock.calls[0][0]).toMatchObject({ accountId: 1, sourceKey: '/cat.png', width: 40, height: 30 });
});

it('writes nothing when nothing was changed', async () => {
  m.save.mockClear();
  (await openPicture()).unmount();
  await new Promise(r => setTimeout(r, 30));
  expect(m.save).not.toHaveBeenCalled();
});
