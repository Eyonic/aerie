// Public, read-only capability view. Passwords are exchanged for an HttpOnly
// share session and are never kept in media/download URLs.
import React, { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { Modal, Spinner } from '../components/ui';
import { formatBytes, formatDate, plural } from '../lib/utils';

type PublicInfo = {
  id: string; name: string; hasPassword: boolean; allowDownload: boolean;
  isFolder: boolean; sizeBytes: number | null; expiresAt?: string | null;
};
type PublicEntry = { name: string; path: string; isFolder: boolean; size: number; modifiedAt: string; kind: string };

type PreviewKind = 'image' | 'video' | 'audio' | null;
type Problem = 'expired' | 'gone' | 'offline';

function previewKind(name: string): PreviewKind {
  if (/\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(name)) return 'image';
  if (/\.(mp4|m4v|webm|mov|mkv)$/i.test(name)) return 'video';
  if (/\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(name)) return 'audio';
  return null;
}

function FileIcon({ name, folder, size }: { name: string; folder?: boolean; size: number }) {
  if (folder) return <Icon.Folder size={size} />;
  const kind = previewKind(name);
  if (kind === 'image') return <Icon.Image size={size} />;
  if (kind === 'video') return <Icon.Video size={size} />;
  if (kind === 'audio') return <Icon.Music size={size} />;
  return <Icon.Doc size={size} />;
}

function FilePreview({ name, url }: { name: string; url: string }) {
  const [failed, setFailed] = useState(false);
  const kind = failed ? null : previewKind(name);
  const fail = () => setFailed(true);
  if (kind === 'image') return <img src={url} alt={name} onError={fail} className="max-w-full max-h-[70vh] object-contain" />;
  if (kind === 'video') return <video src={url} controls playsInline onError={fail} className="max-w-full max-h-[70vh]" />;
  if (kind === 'audio') return <audio src={url} controls onError={fail} className="w-full p-6" />;
  return <div className="py-16 px-4 text-center"><Icon.Doc size={40} className="text-slate-600 mx-auto mb-2" />
    <p className="muted text-sm">{failed ? 'This file cannot be shown here.' : 'There is no preview for this file.'} Download it to open it.</p></div>;
}

// Plain fetch: the api helper treats any 401 as a lost login and would send the
// guest to /login (and sign out a member who opens the link).
async function guestRequest<T>(id: string, path = '', body?: unknown): Promise<T> {
  const response = await fetch(`/api/shares/public/${encodeURIComponent(id)}${path}`, {
    credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Object.assign(new Error('share_request_failed'), { status: response.status });
  return response.json();
}

const problemFor = (error: any): Problem => error?.status === 410 ? 'expired' : error?.status === 404 ? 'gone' : 'offline';
const PROBLEMS: Record<Problem, [string, string]> = {
  expired: ['This link has expired', 'Ask the person who sent it for a new link.'],
  gone: ['This link no longer works', 'The owner may have removed it. Check that you have the whole link, or ask for a new one.'],
  offline: ['This page could not be loaded', 'Check your internet connection and try again.'],
};

export default function SharePage() {
  const { id = '' } = useParams();
  // The open folder is in the address, so the phone's Back button goes up one folder.
  const [params, setParams] = useSearchParams();
  const folderPath = params.get('path') || '';
  const [state, setState] = useState<'loading' | 'password' | 'ready' | 'error'>('loading');
  const [problem, setProblem] = useState<Problem>('gone');
  const [info, setInfo] = useState<PublicInfo | null>(null);
  const [password, setPassword] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [err, setErr] = useState('');
  const [entries, setEntries] = useState<PublicEntry[]>([]);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [listAttempt, setListAttempt] = useState(0);
  const [preview, setPreview] = useState<PublicEntry | null>(null);

  const showProblem = (error: unknown) => { setProblem(problemFor(error)); setState('error'); };
  const openFolder = (path: string) => setParams(path ? { path } : {});

  useEffect(() => {
    let active = true;
    setState('loading');
    guestRequest<PublicInfo>(id).then(async data => {
      if (!active) return;
      setInfo(data);
      if (!data.hasPassword) return setState('ready');
      // A reload still carries the HttpOnly unlock cookie. The listing endpoint checks it before anything
      // else: 401 = locked, while 200 (folder) or 400 not_a_folder (file) both prove the session is valid.
      const unlocked = await guestRequest(id, '/list').then(() => true, error => error?.status === 400);
      if (active) setState(unlocked ? 'ready' : 'password');
    }).catch(error => active && showProblem(error));
    return () => { active = false; };
  }, [id, attempt]);

  useEffect(() => {
    if (state !== 'ready' || !info?.isFolder) return;
    let active = true;
    setListing(true);
    setListError('');
    setPreview(null);
    guestRequest<{ entries: PublicEntry[] }>(id, `/list${folderPath ? `?path=${encodeURIComponent(folderPath)}` : ''}`).then(data => {
      if (active) setEntries(data.entries);
    }).catch(error => {
      if (!active) return;
      setEntries([]);
      if (error?.status === 401) { setErr('Please enter the password again.'); setState('password'); }
      else if (error?.status === 410 || (error?.status === 404 && !folderPath)) showProblem(error);
      else setListError(error?.status === 404 || error?.status === 400 ? 'This folder is no longer here.' : 'This folder could not be loaded.');
    }).finally(() => active && setListing(false));
    return () => { active = false; };
  }, [folderPath, id, info?.isFolder, state, listAttempt]);

  const unlock = async () => {
    if (unlocking || !password) return;
    setErr('');
    setUnlocking(true);
    try {
      const opened = await guestRequest<PublicInfo>(id, '/open', { password });
      setInfo(current => ({ ...(current || { id, hasPassword: true }), ...opened } as PublicInfo));
      setPassword('');
      setState('ready');
    } catch (error: any) {
      if (error?.status === 404 || error?.status === 410) showProblem(error);
      else setErr(error?.status === 429 ? 'Too many attempts. Please wait 15 minutes and try again.'
        : error?.status === 403 ? 'That password is not right.' : 'Could not connect. Please try again.');
    } finally { setUnlocking(false); }
  };

  const rootDownload = info ? api.shares.publicDownloadUrl(id) : '#';
  const parent = folderPath.includes('/') ? folderPath.slice(0, folderPath.lastIndexOf('/')) : '';

  return (
    <div className="min-h-full grid grid-cols-[minmax(0,1fr)] place-items-center p-4 bg-ink-950">
      <div className="w-full max-w-3xl">
        <div className="flex items-center gap-2.5 mb-6 justify-center">
          <div className="w-9 h-9 rounded-xl bg-ink-950 border border-ink-600 overflow-hidden grid place-items-center"><img src="/logo.png?v=4" alt="Aerie" className="w-full h-full object-contain" /></div>
          <span className="font-display font-extrabold text-white text-xl">Aerie</span>
        </div>

        {state === 'loading' && <div className="grid place-items-center py-20"><Spinner size={32} /></div>}

        {state === 'error' && (
          <div className="card p-8 text-center">
            <Icon.Warning size={32} className="text-accent-amber mx-auto mb-3" />
            <p className="font-title text-white font-bold text-xl">{PROBLEMS[problem][0]}</p>
            <p className="muted text-sm mt-1">{PROBLEMS[problem][1]}</p>
            {problem === 'offline' && <button className="btn-secondary mt-4" onClick={() => setAttempt(value => value + 1)}><Icon.Refresh size={15} /> Try again</button>}
          </div>
        )}

        {state === 'password' && (
          <form onSubmit={event => { event.preventDefault(); void unlock(); }} className="card p-8 max-w-sm mx-auto">
            <Icon.Shield size={28} className="text-brand-500 mx-auto mb-3" />
            <p className="font-title text-white font-bold text-xl text-center">Password required</p>
            <p className="muted text-sm text-center mt-1 mb-4">The person who sent you this link has the password.</p>
            <label htmlFor="share-password" className="block text-sm font-semibold text-white mb-1.5">Password</label>
            <input id="share-password" name="password" type="password" className="input w-full" value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" autoFocus />
            {err && <p role="alert" className="text-accent-red text-sm mt-2">{err}</p>}
            <button type="submit" className="btn-primary w-full mt-4" disabled={unlocking || !password}>{unlocking && <Spinner size={15} />} Unlock</button>
          </form>
        )}

        {state === 'ready' && info && (
          <div className="card p-6 animate-fade-in">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-12 h-12 rounded-xl bg-ink-700 grid place-items-center text-brand-500 shrink-0"><FileIcon name={info.name} folder={info.isFolder} size={22} /></div>
              <div className="min-w-0 flex-1">
                <p className="font-title text-white text-lg leading-tight font-bold truncate">{info.name}</p>
                <p className="muted text-xs">{info.isFolder ? 'Shared folder' : info.sizeBytes != null ? formatBytes(info.sizeBytes) : 'Shared file'}{info.expiresAt && ` · until ${formatDate(info.expiresAt)}`}</p>
              </div>
              {!info.isFolder && info.allowDownload && <a href={rootDownload} className="btn-primary ml-auto shrink-0" download><Icon.Download size={16} /> Download</a>}
            </div>

            {info.isFolder ? (
              <div className="rounded-xl overflow-hidden bg-ink-900 border border-ink-600">
                <div className="px-3 min-h-[2.75rem] border-b border-ink-600 flex items-center gap-2 text-xs text-slate-400">
                  {folderPath && <button className="icon-btn -ml-2" onClick={() => openFolder(parent)} aria-label="Up one folder"><Icon.ChevronLeft size={17} /></button>}
                  <span className="truncate">{folderPath ? folderPath.split('/').filter(Boolean).join(' / ') : listing || listError ? '' : plural(entries.length, 'item')}</span>
                </div>
                {listing ? <div className="grid place-items-center py-16"><Spinner size={24} /></div> : listError ? (
                  <div role="alert" className="py-12 px-4 text-center">
                    <p className="text-slate-300 text-sm mb-3">{listError}</p>
                    <button className="btn-secondary" onClick={() => setListAttempt(value => value + 1)}><Icon.Refresh size={15} /> Try again</button>
                  </div>
                ) : entries.length === 0 ? (
                  <div className="py-16 text-center muted text-sm">This folder is empty.</div>
                ) : entries.map(entry => {
                  const url = api.shares.publicDownloadUrl(id, entry.path);
                  const row = 'flex items-center gap-3 flex-1 min-w-0 min-h-[3rem] text-left text-sm text-white';
                  const label = <><span className="text-brand-500 shrink-0"><FileIcon name={entry.name} folder={entry.isFolder} size={17} /></span>
                    <span className={`truncate flex-1 ${entry.isFolder ? 'font-semibold' : ''}`}>{entry.name}</span>
                    {!entry.isFolder && <span className="muted text-xs shrink-0">{formatBytes(entry.size)}</span>}</>;
                  return (
                    <div key={entry.path} className="flex items-center gap-3 px-3 border-b last:border-0 border-ink-600">
                      {entry.isFolder ? <button className={row} onClick={() => openFolder(entry.path)}>{label}</button>
                        : !info.allowDownload ? <div className={row}>{label}</div>
                        : previewKind(entry.name) ? <button className={row} onClick={() => setPreview(entry)}>{label}</button>
                        : <a className={row} href={url} download={entry.name}>{label}</a>}
                      {!entry.isFolder && info.allowDownload && <a className="icon-btn" href={url} download={entry.name} aria-label={`Download ${entry.name}`}><Icon.Download size={15} /></a>}
                    </div>
                  );
                })}
                {!info.allowDownload && <p className="px-3 py-3 border-t border-ink-600 muted text-xs">You can see the names only: the owner turned off opening and downloading.</p>}
              </div>
            ) : info.allowDownload ? (
              <div className="rounded-xl overflow-hidden bg-ink-900 border border-ink-600 grid place-items-center min-h-[200px]">
                <FilePreview name={info.name} url={rootDownload} />
              </div>
            ) : (
              <div className="rounded-xl bg-ink-900 border border-ink-600 py-12 text-center">
                <Icon.Shield size={30} className="text-slate-500 mx-auto mb-2" />
                <p className="text-slate-300 text-sm">The owner turned off opening and downloading for this link.</p>
              </div>
            )}
          </div>
        )}
      </div>
      {preview && <Modal open onClose={() => setPreview(null)} title={preview.name} size="xl"
        footer={<a className="btn-primary" href={api.shares.publicDownloadUrl(id, preview.path)} download={preview.name}><Icon.Download size={16} /> Download</a>}>
        <div className="grid place-items-center"><FilePreview name={preview.name} url={api.shares.publicDownloadUrl(id, preview.path)} /></div>
      </Modal>}
    </div>
  );
}
