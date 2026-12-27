import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, formatBytes, formatRelative } from '../lib/utils';
import { toast, useAuth } from '../lib/store';
import { EmptyState, Modal, PageHeader, PageLoader, Spinner } from '../components/ui';
import FileBrowserModal from '../components/FileBrowserModal';
import { extOf, loadCraftApps, planSave, studioUrl, type SavePlan } from '../lib/craft';
import type { CraftApp } from '../lib/model';
import { forgetStudioFile, readStudioRecents, rememberStudioFile, type StudioRecent } from '../lib/studio-recent';
import { useLeaveGuard } from '../lib/leave-guard';
import { loadWithRetry } from '../lib/retry';

// Creative Studio: Storytold's Craft apps (PhotoCraft, VectorCraft, FilmCraft,
// SoundCraft, PdfCraft) running in a sandboxed frame. The frame cannot reach
// Aerie itself; this page opens Files into it and keeps what it saves.

const APP_ICON: Record<string, keyof typeof Icon> = {
  photocraft: 'Image', vectorcraft: 'Edit', filmcraft: 'Movie', soundcraft: 'Music', pdfcraft: 'Doc',
};
const OPEN_WARN_BYTES = 750 * 1024 * 1024;
const OPEN_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', wav: 'audio/wav', mp3: 'audio/mpeg',
  flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', psd: 'image/vnd.adobe.photoshop',
};

const dirOf = (p: string) => p.replace(/\/[^/]*$/, '') || '/';
// Longer than a normal start on a slow phone connection.
const SLOW_START_MS = 45_000;

/** A failed request in plain words; the server answers with short codes. */
function reason(e: any): string {
  const message = String(e?.message || '');
  if (/quota_exceeded/.test(message)) return 'Your storage is full. Free some space in Files, or choose “Download instead”.';
  if (e instanceof TypeError || e?.name === 'TimeoutError' || [502, 503, 504].includes(e?.status) || /^upload_failed_50[234]$/.test(message)) return 'Aerie could not be reached. Check your connection and try again.';
  return message || 'Please try again.';
}

/** A file from Files as bytes for the frame, or null when the member decided not to open it. */
async function readForEditor(path: string) {
  const entry = await api.files.entry(path);
  if (entry.isFolder) throw new Error('That is a folder');
  if (entry.size > OPEN_MAX_BYTES) throw new Error(`${formatBytes(entry.size)} is too large to edit in the browser`);
  if (entry.size > OPEN_WARN_BYTES && !window.confirm(`${entry.name} is ${formatBytes(entry.size)}. Opening it in the browser needs a lot of memory. Continue?`)) return null;
  const res = await fetch(api.files.rawUrl(path), { credentials: 'same-origin' });
  if (!res.ok) throw Object.assign(new Error(`Could not read the file (${res.status})`), { status: res.status });
  return { name: entry.name, mime: entry.mime || MIME[extOf(entry.name)] || '', bytes: await res.arrayBuffer(), lastModified: Date.parse(entry.modifiedAt) || Date.now() };
}
const isTouchPhone = () => typeof window !== 'undefined'
  && window.matchMedia?.('(pointer: coarse)').matches && Math.min(window.innerWidth, window.innerHeight) < 820;

// The frame's clipboard fallback on plain http (see the craft bridge): when its own
// execCommand('copy') is refused, it asks this page to copy instead. The click or
// key press that started the copy is still a live user activation here too.
function legacyCopy(data: Record<string, unknown>): boolean {
  const entries = Object.entries(data || {}).filter((e): e is [string, string] => typeof e[1] === 'string' && /^text\//.test(e[0]));
  if (!entries.length) return false;
  let wrote = false;
  const onCopy = (e: ClipboardEvent) => {
    e.stopImmediatePropagation(); e.preventDefault();
    for (const [type, value] of entries) e.clipboardData?.setData(type, value);
    wrote = !!e.clipboardData;
  };
  window.addEventListener('copy', onCopy, true);
  try { if (!document.execCommand('copy')) wrote = false; } catch { wrote = false; } finally { window.removeEventListener('copy', onCopy, true); }
  return wrote;
}

async function ensureFolder(path: string) {
  // Create each missing level; existOk makes an existing folder a quiet success.
  let parent = '/';
  for (const name of path.split('/').filter(Boolean)) {
    await api.files.mkdir(parent, name, { existOk: true }).catch(() => {});
    parent = parent === '/' ? `/${name}` : `${parent}/${name}`;
  }
}

function RecentFiles({ apps }: { apps: CraftApp[] }) {
  const accountId = useAuth(state => state.user?.id);
  const [recents, setRecents] = useState<StudioRecent[]>(() => readStudioRecents(accountId));
  useEffect(() => { setRecents(readStudioRecents(accountId)); }, [accountId]);
  const known = recents.filter(item => apps.some(app => app.id === item.appId));
  if (!known.length) return null;
  return (
    <section className="mt-8" aria-labelledby="studio-recent-heading">
      <h2 id="studio-recent-heading" className="section-title mb-3">Recent files</h2>
      <div className="card !p-0 overflow-hidden divide-y divide-white/[0.04]">
        {known.map(item => {
          const app = apps.find(a => a.id === item.appId)!;
          const I = Icon[APP_ICON[app.id] || 'Edit'];
          return (
            <div key={item.path} className="flex items-center gap-3 px-4 py-2.5 hover:bg-white/[0.03]">
              <Link to={studioUrl(app.id, item.path)} className="flex items-center gap-3 min-w-0 flex-1">
                <span className="w-9 h-9 rounded-lg bg-ink-700 text-brand-400 grid place-items-center shrink-0"><I size={17} /></span>
                <span className="min-w-0">
                  <span className="block text-sm text-white truncate">{item.name}</span>
                  <span className="block text-xs muted truncate">{app.name} · {dirOf(item.path)} · {item.saved ? 'saved' : 'opened'} {formatRelative(new Date(item.at).toISOString())}</span>
                </span>
              </Link>
              <button type="button" className="icon-btn !w-11 !h-11 sm:!w-8 sm:!h-8 shrink-0 -mr-2 sm:mr-0" aria-label={`Remove ${item.name} from recent files`}
                onClick={() => setRecents(forgetStudioFile(accountId, item.path))}><Icon.Close size={14} /></button>
            </div>
          );
        })}
      </div>
    </section>
  );
}

function Launcher({ apps }: { apps: CraftApp[] }) {
  return (
    <div className="animate-fade-in">
      <PageHeader title="Creative Studio" subtitle="Professional photo, vector, video, audio and PDF tools — open files from Aerie and save straight back" icon={<NavIcon.Brush size={26} />} />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {apps.map(a => {
          const I = Icon[APP_ICON[a.id] || 'Edit'];
          return (
            <Link key={a.id} to={`/studio/${a.id}`} className="card card-hover p-5 flex gap-4 items-start">
              <div className="w-12 h-12 rounded-xl bg-ink-700 text-brand-400 grid place-items-center shrink-0"><I size={24} /></div>
              <div className="min-w-0">
                <p className="font-semibold text-white">{a.name} <span className="text-[11px] font-normal muted">v{a.version}</span></p>
                <p className="text-sm text-slate-400 mt-0.5">{a.tagline}</p>
                <p className="text-[11px] text-slate-500 mt-2 line-clamp-1">Opens {a.opens.slice(0, 8).map(e => `.${e}`).join(' ')}</p>
              </div>
            </Link>
          );
        })}
        <Link to="/image-editor" className="card card-hover p-5 flex gap-4 items-start">
          <div className="w-12 h-12 rounded-xl bg-ink-700 text-brand-400 grid place-items-center shrink-0"><Icon.Sparkles size={24} /></div>
          <div className="min-w-0">
            <p className="font-semibold text-white">AI Retouch</p>
            <p className="text-sm text-slate-400 mt-0.5">Quick touch-friendly edits and AI inpainting (paint a mask, describe the change)</p>
          </div>
        </Link>
      </div>
      <RecentFiles apps={apps} />
      <p className="text-xs muted mt-6">The Craft apps are open-source (MIT/Apache-2.0) by ArtCraft. They run in your browser in an isolated sandbox: their Open and Save dialogs use your Files, and each app remembers your preferences, but they cannot see your account or any file you don't open in them.</p>
    </div>
  );
}

type SaveRequest = { name: string; mime: string; bytes: ArrayBuffer };
type PickRequest = { accept: string; multiple: boolean };

// An <input accept> list (".png,image/*") as extensions for the Files picker;
// MIME types stand for whatever the app opens. Empty = every file.
function acceptExtensions(accept: string, app: CraftApp): string[] | undefined {
  const tokens = accept.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  if (!tokens.length) return undefined;
  const exts = new Set(tokens.filter(t => t.startsWith('.')).map(t => t.slice(1)));
  if (tokens.some(t => !t.startsWith('.'))) app.opens.forEach(e => exts.add(e));
  return [...exts];
}

function AppHost({ app }: { app: CraftApp }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [current, setCurrent] = useState<{ path: string; name: string } | null>(null);
  // Files opened from Files, newest first, and where a document went that was given
  // its name in the Save dialog: the editor keeps its own name for it.
  const opened = useRef<{ path: string; name: string }[]>([]);
  const answers = useRef(new Map<string, { dir: string; name: string }>());
  const [opening, setOpening] = useState(false);
  const [picker, setPicker] = useState<'open' | 'folder' | null>(null);
  // One export can deliver several files at once (layers, slices, pages).
  const [saves, setSaves] = useState<SaveRequest[]>([]);
  const save = saves[0] || null;
  const several = saves.length > 1;
  const inFlight = useRef<SaveRequest[]>([]);
  const [plan, setPlan] = useState<SavePlan | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saveDir, setSaveDir] = useState('');
  const [saving, setSaving] = useState(false);
  // A save from a file opened out of Files starts as the one-click "Save back"
  // choice; "Save as…" switches to the full name/folder form.
  const [saveForm, setSaveForm] = useState(false);
  const accountId = useAuth(state => state.user?.id);
  const remember = useCallback((path: string, name: string, saved = false) => {
    rememberStudioFile(accountId, { path, name, appId: app.id, saved });
  }, [accountId, app.id]);
  const [phoneOk, setPhoneOk] = useState(() => !isTouchPhone());
  const [pick, setPick] = useState<PickRequest | null>(null);
  const [picking, setPicking] = useState(false);
  const localPick = useRef<HTMLInputElement>(null);
  // Latest preferences snapshot from the app, saved shortly after it changes.
  const pendingState = useRef<Record<string, string> | null>(null);
  const stateTimer = useRef<number>(0);
  const defaultDir = `/Creative/${app.name}`;
  // The editor's document lives only inside the frame: warn before leaving it
  // once something is open there (or a save is still running).
  const [touched, setTouched] = useState(false);

  const send = useCallback((msg: Record<string, unknown>, transfer: Transferable[] = []) => {
    frame.current?.contentWindow?.postMessage({ aerieCraft: 1, ...msg }, '*', transfer);
  }, []);

  const noteOpened = useCallback((path: string, name: string) => {
    opened.current = [{ path, name }, ...opened.current.filter(f => f.path !== path)];
    answers.current.delete(name.toLowerCase());
    setCurrent({ path, name });
    remember(path, name);
  }, [remember]);
  const openFailed = useCallback((path: string, e: any) => {
    const gone = e?.status === 404;
    if (gone) forgetStudioFile(accountId, path);
    toast('Could not open file', 'error', gone ? 'This file is no longer in Files.' : reason(e));
  }, [accountId]);

  const openPath = useCallback(async (path: string) => {
    setOpening(true);
    try {
      const file = await readForEditor(path);
      if (!file) return;
      send({ type: 'open', ...file }, [file.bytes]);
      noteOpened(path, file.name);
    } catch (e: any) {
      openFailed(path, e);
    } finally {
      setOpening(false);
    }
  }, [send, noteOpened, openFailed]);

  const flushState = useCallback(() => {
    window.clearTimeout(stateTimer.current);
    const data = pendingState.current;
    pendingState.current = null;
    if (data) api.craft.saveState(app.id, data).catch(() => { /* next change retries */ });
  }, [app.id]);
  useEffect(() => {
    window.addEventListener('pagehide', flushState);
    return () => { window.removeEventListener('pagehide', flushState); flushState(); };
  }, [flushState]);

  // Answer the app's own Open dialog: files go back as an <input type=file> selection.
  const answerPick = useCallback((files: { name: string; mime: string; bytes: ArrayBuffer; lastModified: number }[]) => {
    send({ type: 'picked', files }, files.map(f => f.bytes));
    setPick(null);
  }, [send]);
  const pickFromFiles = async (path: string) => {
    setPicking(true);
    try {
      const file = await readForEditor(path);
      if (!file) return;
      answerPick([file]);
      noteOpened(path, file.name);
    } catch (e: any) {
      openFailed(path, e);
    } finally {
      setPicking(false);
    }
  };
  const pickFromComputer = async (list: FileList | null) => {
    const chosen = Array.from(list || []);
    if (!chosen.length) return;
    setPicking(true);
    try {
      const files = await Promise.all(chosen.map(async f => ({ name: f.name, mime: f.type, bytes: await f.arrayBuffer(), lastModified: f.lastModified })));
      // A file of this computer is not the one of the same name in Files.
      for (const f of files) {
        opened.current = opened.current.filter(o => o.name.toLowerCase() !== f.name.toLowerCase());
        answers.current.delete(f.name.toLowerCase());
      }
      answerPick(files);
    } catch {
      toast('Could not open file', 'error', 'This device could not read it. It may be too large.');
    } finally {
      setPicking(false);
    }
  };

  // Messages from the sandboxed frame: only accept our own frame's window.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const d = e.data;
      if (!d || d.aerieCraft !== 1 || typeof d.type !== 'string') return;
      if (d.type === 'ready') setReady(true);
      if (d.type === 'clipboard-write') {
        const ok = !!d.data && typeof d.data === 'object' && legacyCopy(d.data);
        send({ type: 'clipboard-result', id: d.id, ok });
      }
      if (d.type === 'pick' || d.type === 'save') setTouched(true);
      if (d.type === 'hello') {
        // A (re)loaded app asks for its preferences before it starts.
        api.craft.state(app.id)
          .then(r => send({ type: 'store', ok: true, data: r.data }))
          .catch(() => send({ type: 'store', ok: false }));
      }
      if (d.type === 'store-save' && d.data && typeof d.data === 'object') {
        pendingState.current = d.data;
        window.clearTimeout(stateTimer.current);
        stateTimer.current = window.setTimeout(flushState, 1500);
      }
      if (d.type === 'pick') {
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        setPick({ accept: String(d.accept || ''), multiple: !!d.multiple });
      }
      if (d.type === 'save' && d.bytes instanceof ArrayBuffer) {
        // The Save dialog lives in the page, which a fullscreen frame would cover.
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        const name = String(d.name || 'untitled').replace(/[\\/\0]/g, '_').slice(0, 200) || 'untitled';
        const request = { name, mime: String(d.mime || ''), bytes: d.bytes };
        // Saving the same document again replaces the copy that is still waiting.
        setSaves(list => [...list.filter(s => s.name !== name || inFlight.current.includes(s)), request]);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [app.id, send, flushState]);

  useLayoutEffect(() => {
    if (!save) return;
    const next = planSave(save.name, opened.current, answers.current, current, defaultDir);
    setPlan(next);
    setSaveName(next.name);
    setSaveDir(next.dir);
    setSaveForm(next.kind === 'ask');
  }, [save]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (ready || !phoneOk) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_START_MS);
    return () => { window.clearTimeout(timer); setSlow(false); };
  }, [ready, phoneOk, attempt]);

  // ?path= hand-off (Files / Photos "Open in …"): open once the app is ready.
  const wanted = params.get('path');
  useLeaveGuard(!!current || touched || saving || !!save,
    saving ? 'A save to Files is still running. Leave anyway? It may not finish.' : `Leave ${app.name}? Anything you haven't saved in the editor will be lost.`);
  useEffect(() => {
    if (!ready || !wanted) return;
    void openPath(wanted);
    const next = new URLSearchParams(params); next.delete('path');
    setParams(next, { replace: true });
  }, [ready, wanted]); // eslint-disable-line react-hooks/exhaustive-deps

  const doSave = async (target?: { dir: string; name: string }) => {
    if (!save || saving) return;
    const dir = (target ? target.dir : saveDir) || '/';
    const items = several
      ? saves.map(request => ({ request, name: request.name }))
      : [{ request: save, name: (target ? target.name : saveName).trim().replace(/[\\/\0]/g, '_') }];
    if (items.some(item => !item.name)) return;
    setSaving(true);
    inFlight.current = items.map(item => item.request);
    try {
      if (dir !== '/') await ensureFolder(dir);
      await api.files.upload(dir, items.map(({ request, name }) => new File([request.bytes], name, { type: request.mime || MIME[extOf(name)] || 'application/octet-stream' })));
      const pathOf = (name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
      // A long export must not push everything else out of Recent files.
      for (const { name } of items.slice(0, 3)) remember(pathOf(name), name, true);
      if (several) toast('Saved to Files', 'success', `${items.length} files in ${dir}`);
      else {
        const { name } = items[0];
        toast('Saved to Files', 'success', `${pathOf(name)}${opened.current.some(f => f.path === pathOf(name)) ? ' — the previous version is kept in version history' : ''}`);
        if (!target) {
          answers.current.set(save.name.toLowerCase(), { dir, name });
          setCurrent(now => now || { path: pathOf(name), name });
        }
      }
      const done = inFlight.current;
      setSaves(list => list.filter(s => !done.includes(s)));
    } catch (e: any) {
      toast('Save failed', 'error', reason(e));
    } finally {
      inFlight.current = [];
      setSaving(false);
    }
  };

  const downloadInstead = () => {
    for (const request of saves) {
      const url = URL.createObjectURL(new Blob([request.bytes], { type: request.mime || 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url; a.download = several ? request.name : saveName || request.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
    setSaves([]);
  };

  // A second new document can carry the same "Untitled" name as the one saved before.
  const answered = save && !several ? answers.current.get(save.name.toLowerCase()) : undefined;
  const replacesEarlier = !!answered && answered.name === saveName.trim() && answered.dir === (saveDir || '/');
  const quick = plan && plan.kind !== 'ask' && !saveForm && !several ? plan : null;

  if (!phoneOk) {
    return (
      <div className="animate-fade-in p-2">
        <PageHeader title={app.name} subtitle={app.tagline} />
        <div className="card p-6 max-w-xl">
          <p className="text-sm text-slate-300">{app.name} has small controls made for a mouse and keyboard. {app.id === 'photocraft' ? 'On a phone, AI Retouch is easier to use.' : 'It works best on a computer.'}</p>
          <div className="flex flex-wrap gap-3 mt-5">
            {app.id === 'photocraft' && (
              <button className="btn-primary" onClick={() => navigate(`/image-editor${wanted ? `?path=${encodeURIComponent(wanted)}` : ''}`)}>
                <Icon.Sparkles size={15} /> Use AI Retouch
              </button>
            )}
            <button className="btn-secondary" onClick={() => setPhoneOk(true)}>Open {app.name} anyway</button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="animate-fade-in flex flex-col h-full">
      <div className="flex items-center gap-2 mb-2 flex-wrap px-2 sm:px-0">
        <Link to="/studio" className="icon-btn" aria-label="All creative apps" title="All creative apps"><Icon.Grid size={18} /></Link>
        <h1 className="text-base font-semibold text-white mr-1">{app.name}</h1>
        {current && <span className="chip !py-0.5 !px-2 text-[11px] max-w-[40vw] truncate" title={current.path}><Icon.Files size={11} /> {current.name}</span>}
        <div className="ml-auto flex items-center gap-2">
          {!ready && <span className="text-xs muted flex items-center gap-1.5"><Spinner size={14} /> Loading…</span>}
          {saving && <span className="text-xs text-brand-400 flex items-center gap-1.5" role="status"><Spinner size={14} /> Saving…</span>}
          <span className="hidden md:inline text-[11px] muted">Open and Save use your Files</span>
          <button className="icon-btn" aria-label="Full screen" title="Full screen (Esc to leave)"
            onClick={() => frame.current?.requestFullscreen?.().catch(() => {})}><Icon.Maximize size={17} /></button>
          <button className="btn-secondary !py-1.5 !px-3 text-xs gap-1.5" disabled={!ready || opening} onClick={() => setPicker('open')}>
            {opening ? <Spinner size={13} /> : <Icon.Folder size={14} />} Open from Files
          </button>
        </div>
      </div>
      {slow && !ready && (
        <div className="mb-2 mx-2 sm:mx-0 flex items-center gap-3 flex-wrap text-sm text-slate-300" role="status">
          <span>{app.name} is taking longer than usual. On a slow connection, wait a little longer.</span>
          <button type="button" className="btn-secondary !py-1.5 !px-3 text-xs" onClick={() => setAttempt(n => n + 1)}>Try again</button>
        </div>
      )}
      <div className="flex-1 min-h-0 rounded-xl overflow-hidden border border-white/[0.06] bg-[#262626]">
        <iframe
          key={attempt}
          ref={frame}
          src={app.url}
          title={`${app.name} editor`}
          // No allow-same-origin: the app runs in an opaque origin without the session.
          sandbox="allow-scripts allow-downloads allow-modals allow-pointer-lock allow-popups allow-popups-to-escape-sandbox"
          // Clipboard inside the editor: the async API on HTTPS; on plain http the
          // bridge copies through execCommand instead (paste works everywhere).
          allow="fullscreen; clipboard-read; clipboard-write"
          className="w-full h-full block border-0"
        />
      </div>

      <FileBrowserModal open={!!pick} title={`Open in ${app.name}`} mode="file" extensions={pick ? acceptExtensions(pick.accept, app) : undefined}
        startPath={current ? dirOf(current.path) : '/'} onClose={() => !picking && answerPick([])}
        onPick={p => { if (!picking) void pickFromFiles(p); }}
        footerExtra={<button className="btn-secondary mr-auto" disabled={picking} onClick={() => localPick.current?.click()}>
          {picking ? <Spinner size={14} /> : <Icon.Upload size={14} />} From this computer
        </button>} />
      <input ref={localPick} type="file" className="hidden" accept={pick?.accept || undefined} multiple={!!pick?.multiple}
        onChange={e => { void pickFromComputer(e.target.files); e.target.value = ''; }} />
      <FileBrowserModal open={picker === 'open'} title={`Open in ${app.name}`} mode="file" extensions={app.opens}
        startPath={current ? dirOf(current.path) : '/'} onClose={() => setPicker(null)}
        onPick={p => { setPicker(null); void openPath(p); }} />
      <FileBrowserModal open={picker === 'folder'} title="Save into folder" mode="folder" actionLabel="Choose"
        startPath={saveDir || '/'} onClose={() => setPicker(null)}
        onPick={p => { setSaveDir(p); setPicker(null); }} />

      <Modal open={!!save && picker !== 'folder'} onClose={() => !saving && setSaves([])} title="Save to Aerie Files" size="sm"
        dismissible={!saving}
        footer={quick ? <>
          <button className="btn-secondary" onClick={() => setSaveForm(true)} disabled={saving}>Save as…</button>
          <button className="btn-primary" onClick={() => void doSave(quick)} disabled={saving} data-modal-initial-focus>
            {saving ? <Spinner size={14} /> : <Icon.Upload size={14} />} {saving ? 'Saving…' : quick.kind === 'replace' ? `Save back to ${quick.name}` : `Save next to ${quick.beside}`}
          </button>
        </> : <>
          <button className="btn-secondary" onClick={downloadInstead} disabled={saving}><Icon.Download size={14} /> Download instead</button>
          <button className="btn-primary" onClick={() => void doSave()} disabled={saving || (!several && !saveName.trim())}>{saving ? <Spinner size={14} /> : <Icon.Upload size={14} />} {saving ? 'Saving…' : several ? 'Save all' : 'Save'}</button>
        </>}>
        {save && quick && (
          <div className="space-y-2">
            <p className="text-sm text-slate-300">
              {quick.kind === 'replace'
                ? <>Replace <b className="text-white break-all">{quick.name}</b> in <span className="font-mono text-xs break-all">{quick.dir}</span>. The previous version stays in its version history.</>
                : <>Save <b className="text-white break-all">{quick.name}</b> in <span className="font-mono text-xs break-all">{quick.dir}</span>, next to the file you opened. A file with that name there stays in its version history.</>}
            </p>
            <p className="text-[11px] muted">{formatBytes(save.bytes.byteLength)}{saving ? ' — keep this page open until the save finishes.' : ''}</p>
          </div>
        )}
        {save && !quick && (
          <div className="space-y-3">
            {several ? (
              <ul className="max-h-40 overflow-y-auto text-sm text-slate-200 space-y-1" aria-label="Files to save">
                {saves.map(s => <li key={s.name} className="flex gap-3"><span className="min-w-0 truncate">{s.name}</span><span className="ml-auto text-[11px] muted shrink-0">{formatBytes(s.bytes.byteLength)}</span></li>)}
              </ul>
            ) : <label className="block">
              <span className="text-xs muted">File name</span>
              <input className="input w-full mt-1" value={saveName} onChange={e => setSaveName(e.target.value)} autoFocus disabled={saving} />
            </label>}
            <div>
              <span className="text-xs muted">Folder</span>
              <button className={cx('w-full mt-1 input text-left flex items-center gap-2')} onClick={() => setPicker('folder')} disabled={saving}>
                <Icon.Folder size={15} className="text-brand-400 shrink-0" />
                <span className="truncate font-mono text-sm">{saveDir || '/'}</span>
                <span className="ml-auto text-[11px] muted shrink-0">Change</span>
              </button>
            </div>
            <p className="text-[11px] muted">{formatBytes(saves.reduce((sum, s) => sum + s.bytes.byteLength, 0))}. {replacesEarlier ? `This replaces the ${saveName.trim()} you saved before; for a new document, type another name.` : 'Saving over an existing file keeps the old one in its version history.'}{saving ? ' Keep this page open until the save finishes.' : ''}</p>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default function Studio() {
  const { app: appId } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const [apps, setApps] = useState<CraftApp[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let on = true;
    setFailed(false);
    loadWithRetry(loadCraftApps, () => on, [1500, 3000, 5000]).then(a => { if (on) setApps(a); }, () => { if (on) setFailed(true); });
    return () => { on = false; };
  }, [attempt]);

  const app = apps?.find(a => a.id === appId);
  // PhotoCraft not installed: the classic editor is still the photo editor.
  useEffect(() => {
    if (apps && appId === 'photocraft' && !app) {
      navigate(`/image-editor${params.get('path') ? `?path=${encodeURIComponent(params.get('path')!)}` : ''}`, { replace: true });
    }
  }, [apps, appId, app]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!apps && failed) return (
    <EmptyState icon={<Icon.Warning size={26} />} title="Could not load Creative Studio" subtitle="Check your connection and try again."
      action={<button type="button" className="btn-primary" onClick={() => setAttempt(n => n + 1)}>Try again</button>} />
  );
  if (!apps) return <PageLoader />;
  if (!appId) {
    return apps.length ? <Launcher apps={apps} /> : (
      <div className="animate-fade-in">
        <PageHeader title="Creative Studio" icon={<NavIcon.Brush size={26} />} />
        <EmptyState icon={<Icon.Edit size={30} />} title="No creative apps installed"
          subtitle="An admin can install them on the server with deploy/craft-apps.sh. The AI Retouch editor is always available."
          action={<Link to="/image-editor" className="btn-primary">Open AI Retouch</Link>} />
      </div>
    );
  }
  if (!app) return appId === 'photocraft' ? <PageLoader /> : (
    <EmptyState icon={<Icon.Edit size={30} />} title="App not installed" subtitle="This creative app is not installed on the server."
      action={<Link to="/studio" className="btn-secondary">All creative apps</Link>} />
  );
  return <AppHost key={app.id} app={app} />;
}
