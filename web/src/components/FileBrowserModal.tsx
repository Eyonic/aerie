import React, { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { cx, formatBytes } from '../lib/utils';
import { Modal, Spinner } from './ui';
import type { FileEntry, FileListing } from '../lib/model';

// Pick a file (filtered by extension) or a folder from the member's Files.
export default function FileBrowserModal({ open, title, mode, extensions, startPath = '/', actionLabel, footerExtra, onClose, onPick }: {
  open: boolean;
  title: string;
  mode: 'file' | 'folder';
  /** Lowercase extensions without dot; files with other extensions are hidden. */
  extensions?: string[];
  startPath?: string;
  actionLabel?: string;
  /** Extra footer control, e.g. an alternative source. */
  footerExtra?: React.ReactNode;
  onClose: () => void;
  onPick: (path: string, entry?: FileEntry) => void;
}) {
  const [path, setPath] = useState(startPath);
  const [listing, setListing] = useState<FileListing | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => { if (open) setPath(startPath); }, [open, startPath]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setFailed(false);
    api.files.list(path, 'name', 'asc')
      .then(l => { if (active) setListing(l); })
      .catch(() => {
        if (!active) return;
        // A remembered folder that no longer exists falls back to Home.
        if (path !== '/') setPath('/'); else { setListing(null); setFailed(true); }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [path, open]);

  const ext = (name: string) => name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const entries = (listing?.entries || []).filter(e => e.isFolder || (mode === 'file' && (!extensions || extensions.includes(ext(e.name)))));

  return (
    <Modal open={open} onClose={onClose} title={title} size="md"
      footer={<>
        {footerExtra}
        <button className="btn-secondary" onClick={onClose}>Cancel</button>
        {mode === 'folder' && <button className="btn-primary" onClick={() => onPick(path)}>{actionLabel || 'Choose'} here</button>}
      </>}>
      <div className="flex items-center gap-1 flex-wrap text-sm mb-3">
        {(listing?.breadcrumbs || [{ name: 'Home', path: '/' }]).map((b, i) => (
          <React.Fragment key={b.path}>
            {i > 0 && <Icon.ChevronRight size={13} className="text-slate-600" />}
            <button className={cx('px-1.5 py-0.5 rounded hover:bg-white/[0.06]', b.path === path ? 'text-white font-medium' : 'text-slate-400')}
              onClick={() => setPath(b.path)}>{i === 0 ? 'Home' : b.name}</button>
          </React.Fragment>
        ))}
      </div>
      <div className="rounded-xl border border-white/[0.06] bg-ink-900/60 max-h-80 overflow-y-auto min-h-[8rem]">
        {loading ? (
          <div className="grid place-items-center py-10 text-brand-400"><Spinner /></div>
        ) : failed ? (
          <div className="grid place-items-center py-10 text-center text-sm muted">Files could not be loaded.</div>
        ) : entries.length === 0 ? (
          <div className="grid place-items-center py-10 text-center text-sm muted px-4">
            {mode === 'file' ? 'No matching files here' : 'No subfolders here'}
          </div>
        ) : entries.map(e => (
          <button key={e.path} onClick={() => e.isFolder ? setPath(e.path) : onPick(e.path, e)}
            className="w-full flex items-center gap-2.5 px-3.5 py-2.5 text-left hover:bg-white/[0.05] transition-colors border-b border-white/[0.03] last:border-0">
            {e.isFolder ? <Icon.Folder size={17} className="text-brand-400 shrink-0" /> : <Icon.Files size={17} className="text-slate-400 shrink-0" />}
            <span className="text-sm text-slate-200 truncate flex-1">{e.name}</span>
            {e.isFolder ? <Icon.ChevronRight size={15} className="text-slate-600" /> : <span className="text-[11px] muted shrink-0">{formatBytes(e.size)}</span>}
          </button>
        ))}
      </div>
      {mode === 'folder' && <p className="text-xs muted mt-3">Destination: <span className="text-slate-300 font-mono">{path}</span></p>}
    </Modal>
  );
}
