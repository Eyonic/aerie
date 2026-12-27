// Downloads inside the Android app. Its WebView passes a download to the phone's
// own browser, which has no Aerie session (the link answers 401) and cannot see
// a blob: made by the page (nothing happens at all). So in the app every download
// link is first exchanged for a short-lived link that works without a session.
import { api } from './api';
import { toast } from './store';

type Link = { url: string; filename: string; sizeBytes: number };
type Source =
  | { kind: 'file'; path: string }
  | { kind: 'share'; id: string; path: string }
  | { kind: 'copy' };

// The server keeps a copy of at most this size (MAX_COPY_BYTES in services/file-download.ts).
const MAX_COPY_BYTES = 100 * 1024 * 1024;
const checkSize = (bytes: number) => {
  if (bytes > MAX_COPY_BYTES) throw new Error('This file is larger than 100 MB. Open Aerie in the browser to save it.');
};

const blobs = new Map<string, Blob>();
const PATH_IS_FILE = /^\/api\/(files\/raw|photos\/native\/(file|video))$/;
const NEEDS_NO_SESSION = /^\/api\/(files\/dl|books\/dl|shares\/public)\//;

/** How to get this link onto the phone; null = the ordinary way works. */
export function nativeDownloadSource(href: string, isDownload: boolean): Source | null {
  let url: URL;
  try { url = new URL(href, location.origin); } catch { return null; }
  if (!isDownload && url.searchParams.get('download') !== '1') return null;
  if (url.protocol === 'blob:' || url.protocol === 'data:') return { kind: 'copy' };
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/') || NEEDS_NO_SESSION.test(url.pathname)) return null;
  const path = url.searchParams.get('path') || '';
  if (PATH_IS_FILE.test(url.pathname) && path) return { kind: 'file', path };
  const share = /^\/api\/shares\/account\/([^/]+)\/raw$/.exec(url.pathname);
  if (share) return { kind: 'share', id: share[1], path };
  return { kind: 'copy' };
}

async function contents(href: string): Promise<Blob> {
  if (href.startsWith('data:')) {
    const comma = href.indexOf(',');
    const body = href.slice(comma + 1);
    if (!/;base64$/i.test(href.slice(0, comma))) return new Blob([decodeURIComponent(body)]);
    return new Blob([Uint8Array.from(atob(body), c => c.charCodeAt(0))]);
  }
  const res = await fetch(href, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('The file could not be read.');
  checkSize(Number(res.headers.get('content-length')));
  return res.blob();
}

function nameFor(href: string, wanted: string): string {
  const url = new URL(href, location.origin);
  const fallback = url.protocol === 'blob:' || url.protocol === 'data:' ? ''
    : (url.searchParams.get('path') || url.pathname).split('/').pop() || '';
  return (wanted || fallback || 'aerie-download').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 200);
}

let queue: Promise<unknown> = Promise.resolve();
let waiting = 0;
const busy = new Set<string>();

let opening = false;

/** The link answers with an attachment, so the page stays: no "leave this page?" about unsaved work or uploads. */
function openLink(url: string) {
  opening = true;
  setTimeout(() => { opening = false; }, 1000);
  location.assign(url);
}

async function copyLink(href: string, name: string, kept?: Blob): Promise<Link> {
  const blob = kept || await contents(href);
  checkSize(blob.size);
  return api.files.downloadCopy(nameFor(href, name), blob);
}

function save(source: Source, href: string, name: string) {
  if (busy.has(href)) return; // a second tap while the first is still being prepared
  busy.add(href);
  // The page may revoke its blob: right after the click, so take the contents now.
  const blob = blobs.get(href);
  const first = waiting++ === 0;
  queue = queue.then(async () => {
    const slow = setTimeout(() => toast('Preparing your download…'), 1000);
    try {
      const link: Link = source.kind === 'file' ? await api.files.downloadLink(source.path)
        : source.kind === 'share' ? await api.accountShares.downloadLink(source.id, source.path)
          : await copyLink(href, name, blob);
      openLink(new URL(link.url, location.origin).toString());
      if (first) toast('Download started', 'success', `${link.filename} · see your downloads`);
    } catch (e: any) {
      toast('Download failed', 'error', e?.message);
    } finally {
      clearTimeout(slow);
      busy.delete(href);
    }
    // A second navigation too soon cancels the one before it.
    if (waiting > 1) await new Promise(r => setTimeout(r, 1500));
    waiting--;
  });
}

export function installNativeDownloads() {
  if (!(window as any).CloudBoxNative) return;
  // Runs in order of registration, so this has to come before the pages add theirs.
  window.addEventListener('beforeunload', event => { if (opening) event.stopImmediatePropagation(); });
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (object: Blob | MediaSource) => {
    const url = create(object);
    if (object instanceof Blob) blobs.set(url, object);
    return url;
  };
  URL.revokeObjectURL = (url: string) => { blobs.delete(url); revoke(url); };

  const take = (a: HTMLAnchorElement) => {
    const source = a.href ? nativeDownloadSource(a.href, a.hasAttribute('download')) : null;
    if (source) save(source, a.href, a.download);
    return !!source;
  };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { if (!take(this)) click.call(this); };
  document.addEventListener('click', event => {
    const a = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (a && take(a)) event.preventDefault();
  }, true);
}
