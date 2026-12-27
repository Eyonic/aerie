import React, { useEffect, useRef, useState } from 'react';
import { Icon } from '../lib/icons';
import { cx, formatBytes } from '../lib/utils';
import { Spinner, ProgressBar } from './ui';
import { useAuth, usePlayer } from '../lib/store';
import { useUploadQueue, setUploadAccount, retryUpload, cancelUpload, clearUploads, uploadProgress, uploadBatch, type UploadItem } from '../lib/upload-queue';

export function GlobalUploads() {
  const uploads = useUploadQueue(state => state.items);
  const userId = useAuth(state => state.user?.id);
  const playing = usePlayer(state => !!state.current);
  const [open, setOpen] = useState(true);
  const source = useRef<HTMLInputElement>(null);
  const retryId = useRef('');
  useEffect(() => { setUploadAccount(userId); }, [userId]);
  useEffect(() => {
    if (!uploads.some(item => item.status === 'queued' || item.status === 'uploading')) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [uploads]);
  if (!userId) return null;
  return <><input type="file" hidden ref={source} onChange={event => {
    const file = event.target.files?.[0]; if (file) retryUpload(retryId.current, file);
    event.target.value = '';
  }} /><UploadPanel uploads={uploads} open={open} setOpen={setOpen} onClear={clearUploads}
    onCancel={cancelUpload} onRetry={id => {
      if (uploads.find(item => item.id === id)?.file) retryUpload(id);
      else { retryId.current = id; source.current?.click(); }
    }} positionClass={cx('left-4 right-4 sm:right-auto sm:left-5 lg:left-[268px] sm:w-[22rem]', playing ? 'bottom-[9.75rem] lg:!bottom-[6rem]' : 'bottom-[5.5rem] lg:!bottom-6')} /></>;
}

// Hundreds of rows re-drawn on every progress step make a phone stutter; show what matters first.
const MAX_ROWS = 60;
const ROW_ORDER: Record<UploadItem['status'], number> = { uploading: 0, error: 1, cancelled: 1, queued: 2, done: 3 };
const UPLOAD_ERRORS: Record<string, string> = {
  already_exists: 'There is already a file with this name.',
  storage_quota_exceeded: 'Your storage is full.',
  storage_device_full: 'The storage is full.',
  'Failed to fetch': 'Connection lost. Retry to go on.',
};

export function UploadPanel({ uploads, open, setOpen, onClear, onRetry, onCancel, positionClass }:
  { uploads: UploadItem[]; open: boolean; setOpen: (f: (o: boolean) => boolean) => void; onClear: () => void; onRetry: (id: string) => void; onCancel: (id: string) => void; positionClass: string }) {
  if (uploads.length === 0) return null;
  const active = uploads.filter(u => u.status === 'uploading' || u.status === 'queued').length;
  const done = uploads.filter(u => u.status === 'done').length;
  const errs = uploads.filter(u => u.status === 'error' || u.status === 'cancelled').length;
  const allDone = active === 0;
  const overall = uploadProgress(uploads);
  const retryable = uploads.filter(u => (u.status === 'error' || u.status === 'cancelled') && u.file);
  const rows = [...uploads].sort((a, b) => ROW_ORDER[a.status] - ROW_ORDER[b.status]).slice(0, MAX_ROWS);

  return (
    <div className={cx('fixed z-40 animate-scale-in', positionClass)}>
      <div className="glass-strong rounded-2xl shadow-float overflow-hidden border border-white/[0.08]">
        <div className="flex items-center gap-2.5 px-4 py-3">
          {active > 0 ? <Spinner size={16} className="text-brand-400" />
            : errs > 0 ? <Icon.Warning size={16} className="text-accent-red" />
            : <Icon.Check size={16} className="text-accent-green" />}
          <button onClick={() => setOpen(o => !o)} className="flex-1 min-w-0 text-left">
            <p className="text-sm font-medium text-white truncate">
              {active > 0 ? `Uploading ${active}… ${overall}%`
                : errs > 0 ? `${done} done · ${errs} ${uploads.some(u => u.status === 'error') ? 'failed' : 'cancelled'}`
                : `${done} upload${done > 1 ? 's' : ''} complete`}
            </p>
          </button>
          {active > 1 && <button className="btn-ghost !py-1 !px-2 text-xs shrink-0"
            onClick={() => uploadBatch(() => uploads.filter(u => u.status === 'queued' || u.status === 'uploading').reverse().forEach(u => onCancel(u.id)))}>Cancel all</button>}
          {allDone && retryable.length > 1 && <button className="btn-secondary !py-1 !px-2 text-xs shrink-0"
            onClick={() => uploadBatch(() => retryable.forEach(u => onRetry(u.id)))}>Retry all</button>}
          {allDone && (
            <button className="icon-btn !w-7 !h-7" title="Clear" onClick={onClear}><Icon.Close size={15} /></button>
          )}
          <button className="icon-btn !w-7 !h-7" title={open ? 'Collapse' : 'Expand'} onClick={() => setOpen(o => !o)}>
            <Icon.ChevronDown size={16} className={cx('transition-transform', !open && 'rotate-180')} />
          </button>
        </div>
        {active > 0 && !open && <div className="px-4 pb-3 -mt-1"><ProgressBar value={overall} /></div>}
        {open && (
          <div className="max-h-64 overflow-y-auto border-t border-white/[0.06] divide-y divide-white/[0.04]">
            {rows.map(u => (
              <div key={u.id} className="flex items-center gap-2.5 px-4 py-2.5">
                <span className={cx('w-7 h-7 rounded-lg grid place-items-center shrink-0',
                  u.status === 'done' ? 'bg-accent-green/15 text-accent-green'
                    : u.status === 'error' || u.status === 'cancelled' ? 'bg-accent-red/15 text-accent-red'
                    : 'bg-white/[0.06] text-slate-400')}>
                  {u.status === 'done' ? <Icon.Check size={14} /> : u.status === 'error' || u.status === 'cancelled' ? <Icon.Warning size={14} /> : <Icon.Upload size={13} />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-slate-200 truncate">{u.name}</p>
                  {u.status === 'uploading'
                    ? <ProgressBar value={u.pct} className="mt-1.5" />
                    : <p className={cx('text-[11px]', u.error ? 'text-accent-red' : 'muted')}>{(u.error && (UPLOAD_ERRORS[u.error] || u.error)) || (u.status === 'queued' ? 'Queued' : formatBytes(u.size))}</p>}
                </div>
                {u.status === 'uploading' && <span className="text-[11px] muted tabular-nums w-9 text-right">{u.pct}%</span>}
                {(u.status === 'queued' || u.status === 'uploading') && (
                  <button className="icon-btn !w-7 !h-7" title="Cancel upload" aria-label={`Cancel upload of ${u.name}`} onClick={() => onCancel(u.id)}><Icon.Close size={14} /></button>
                )}
                {(u.status === 'error' || u.status === 'cancelled') && (
                  <button className="btn-secondary !py-1 !px-2 text-xs" onClick={() => onRetry(u.id)}><Icon.Refresh size={13} /> Retry</button>
                )}
              </div>
            ))}
            {uploads.length > rows.length && <p className="px-4 py-2.5 text-[11px] muted">and {uploads.length - rows.length} more</p>}
          </div>
        )}
      </div>
    </div>
  );
}

