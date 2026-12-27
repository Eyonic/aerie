// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { api } from '../src/lib/api';
import { useToasts } from '../src/lib/store';
import { installNativeDownloads, nativeDownloadSource } from '../src/lib/native-download';

const origin = location.origin;

describe('nativeDownloadSource', () => {
  it('exchanges links that need the session', () => {
    expect(nativeDownloadSource('/api/files/raw?path=%2Fa%20b.mp4&download=1', false)).toEqual({ kind: 'file', path: '/a b.mp4' });
    expect(nativeDownloadSource('/api/photos/native/file?path=%2FPhotos%2Fx.jpg', true)).toEqual({ kind: 'file', path: '/Photos/x.jpg' });
    expect(nativeDownloadSource('/api/shares/account/as_1/raw?path=n.txt&download=1', true)).toEqual({ kind: 'share', id: 'as_1', path: 'n.txt' });
    expect(nativeDownloadSource(`blob:${origin}/1`, true)).toEqual({ kind: 'copy' });
    expect(nativeDownloadSource('/api/images/9/file', true)).toEqual({ kind: 'copy' });
  });
  it('leaves ordinary links, public downloads and other sites alone', () => {
    for (const href of ['/files', '/api/files/raw?path=%2Fa.pdf']) expect(nativeDownloadSource(href, false)).toBeNull();
    for (const href of ['/downloads/aerie.apk', '/api/files/dl/abc/x', '/api/shares/public/s/download', 'https://example.com/a.zip']) {
      expect(nativeDownloadSource(href, true)).toBeNull();
    }
  });
});

describe('in the Android app', () => {
  beforeAll(() => {
    (window as any).CloudBoxNative = {};
    let n = 0;
    URL.createObjectURL = () => `blob:${origin}/${++n}`;
    URL.revokeObjectURL = () => {};
    installNativeDownloads();
  });
  afterEach(() => vi.restoreAllMocks());

  it('saves an export even when the page revokes its blob at once', async () => {
    const copy = vi.spyOn(api.files, 'downloadCopy').mockRejectedValue(new Error('stop here'));
    const blob = new Blob(['x']);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'Plan.docx';
    a.click();
    URL.revokeObjectURL(a.href);
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith('Plan.docx', blob));
  });

  it('takes over a tapped download link, also on the icon inside it', async () => {
    const link = vi.spyOn(api.files, 'downloadLink').mockRejectedValue(new Error('stop here'));
    document.body.innerHTML = '<a href="/api/files/raw?path=%2Ffilm.mp4&download=1"><span>x</span></a>';
    const event = new MouseEvent('click', { bubbles: true, cancelable: true });
    document.querySelector('span')!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await vi.waitFor(() => expect(link).toHaveBeenCalledWith('/film.mp4'));
  });

  it('downloads once for a double tap', async () => {
    const link = vi.spyOn(api.files, 'downloadLink').mockRejectedValue(new Error('stop here'));
    document.body.innerHTML = '<a href="/api/files/raw?path=%2Ftwice.mp4&download=1">x</a>';
    const a = document.querySelector('a')!;
    for (let i = 0; i < 2; i++) a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    // Later downloads in the queue run after the ones above, so this one ends the wait.
    document.body.innerHTML = '<a href="/api/files/raw?path=%2Flast.mp4&download=1">x</a>';
    document.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(link).toHaveBeenCalledWith('/last.mp4'), { timeout: 5000 });
    expect(link.mock.calls.filter(([path]) => path === '/twice.mp4')).toHaveLength(1);
  });

  it('refuses a file over the limit before sending it', async () => {
    const copy = vi.spyOn(api.files, 'downloadCopy').mockRejectedValue(new Error('stop here'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { headers: { 'content-length': String(200 * 1024 * 1024) } })));
    const a = document.createElement('a');
    a.href = '/api/photos/shared/1/file';
    a.download = 'film.mp4';
    a.click();
    await vi.waitFor(() => expect(useToasts.getState().toasts.some(t => t.body?.includes('100 MB'))).toBe(true), { timeout: 5000 });
    expect(copy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
