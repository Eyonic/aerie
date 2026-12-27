import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { downloads, type DownloadMeta } from '../lib/downloads';
import { useBackToClose } from '../lib/back-close';
import { ownsDialogKey } from '../lib/dialog-stack';
import { usePlayerDialog } from '../lib/player-dialog';
import { usePlayerControls, toast, type Track } from '../lib/store';
import { formatBytes, cx } from '../lib/utils';
import { PageHeader, EmptyState, Badge, ConfirmModal } from '../components/ui';

const KIND_ICON: Record<string, React.ReactNode> = {
  music: <Icon.Music size={18} />, audiobook: <Icon.Book size={18} />, podcast: <Icon.Podcast size={18} />, video: <Icon.Video size={18} />,
};

// Pictures are not saved with a download, so offline the icon takes their place.
function Art({ item }: { item: DownloadMeta }) {
  const [failed, setFailed] = useState(false);
  return item.artUrl && !failed
    ? <img src={api.url(item.artUrl)} alt="" className="w-full h-full object-cover" onError={() => setFailed(true)} />
    : <>{KIND_ICON[item.kind]}</>;
}

function SavedVideo({ item, onClose }: { item: DownloadMeta; onClose: () => void }) {
  const surface = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useBackToClose(true, onClose);
  usePlayerDialog(surface);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !ownsDialogKey(surface.current, event)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return createPortal(
    <div ref={surface} role="dialog" aria-modal="true" aria-label={item.title} tabIndex={-1}
      className="fixed inset-0 z-[300] bg-black flex flex-col outline-none pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
      <div className="h-16 shrink-0 flex items-center px-3 gap-3">
        <button className="icon-btn shrink-0" onClick={onClose} aria-label="Close video"><Icon.Close size={20} /></button>
        <p className="font-title text-lg font-bold text-white truncate">{item.title}</p>
      </div>
      {failed ? (
        <div role="alert" className="flex-1 grid place-content-center text-center px-6">
          <p className="font-semibold text-white">This saved video does not play</p>
          <p className="text-sm muted mt-1">Close it and try once more. If it still does not play, remove it and save it again when you have internet.</p>
        </div>
      ) : <video src={api.url(item.url)} controls autoPlay playsInline onError={() => setFailed(true)} className="flex-1 w-full min-h-0 object-contain" />}
    </div>, document.body);
}

export default function Downloads() {
  const [items, setItems] = useState<DownloadMeta[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const [del, setDel] = useState<DownloadMeta | null>(null);
  const [video, setVideo] = useState<DownloadMeta | null>(null);
  const player = usePlayerControls();

  const load = () => setItems(downloads.list());
  useEffect(() => {
    load();
    const on = () => setOnline(true), off = () => setOnline(false);
    const unsubscribe = downloads.onChange(load);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => {
      unsubscribe();
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const play = (d: DownloadMeta, queue: DownloadMeta[]) => {
    if (d.kind === 'video') { player.setPlaying(false); setVideo(d); return; }
    const toTrack = (x: DownloadMeta): Track => ({ id: x.id, title: x.title, subtitle: x.subtitle, artUrl: x.artUrl, streamUrl: api.url(x.url), kind: x.kind as Track['kind'], durationSec: undefined });
    const audio = queue.filter(x => x.kind !== 'video');
    player.playQueue(audio.map(toTrack), Math.max(0, audio.findIndex(x => x.id === d.id)));
  };

  const remove = async (d: DownloadMeta) => {
    try { await downloads.remove(d.id); toast('Removed download', 'info', d.title); }
    catch { toast('Couldn’t remove this download', 'error', 'Try again in a moment.'); }
    load();
  };

  if (!downloads.supported()) {
    return (
      <div className="animate-fade-in">
        <PageHeader title="Downloads" icon={<NavIcon.Download size={26} />} />
        <EmptyState icon={<Icon.Shield size={28} />} art="emptyDownloads" title="Save music for the road"
          subtitle="Open Aerie through its secure address (it starts with https) or in the Aerie app. Then you can keep songs, audiobooks, podcasts and videos on this device and play them without internet." />
      </div>
    );
  }

  return (
    <div className="animate-fade-in max-w-3xl">
      <PageHeader title="Downloads" icon={<NavIcon.Download size={26} />}
        subtitle={`Music, audiobooks, podcasts & videos saved for offline${items.length ? ` · ${formatBytes(downloads.totalBytes())}` : ''}`}
        actions={items.length ? <Badge color={online ? 'green' : 'amber'}>{online ? 'Online' : 'Offline — playing from device'}</Badge> : undefined} />

      {items.length === 0 ? (
        <EmptyState icon={<Icon.Download size={28} />} art="emptyDownloads" title="No offline downloads yet"
          subtitle="Tap the download icon on a song, album, audiobook, podcast or video. It is then saved here and plays without internet." />
      ) : (
        <div className="card !p-0 overflow-hidden divide-y divide-ink-600">
          {items.map(d => (
            <div key={d.id} className="flex items-center gap-3 px-4 py-3 hover:bg-ink-700 transition-colors">
              <div className="w-11 h-11 rounded-lg bg-ink-600 overflow-hidden shrink-0 grid place-items-center text-slate-400">
                <Art item={d} />
              </div>
              <button onClick={() => play(d, items)} className="min-w-0 flex-1 text-left group">
                <p className="text-sm font-semibold text-white truncate group-hover:underline underline-offset-4">{d.title}</p>
                <p className="text-xs muted truncate">{[d.subtitle, formatBytes(d.sizeBytes)].filter(Boolean).join(' · ')}</p>
              </button>
              <span className="chip text-[11px] capitalize hidden sm:inline-flex">{d.kind}</span>
              <button className="icon-btn" onClick={() => play(d, items)} title="Play" aria-label={`Play ${d.title}`}><Icon.Play size={17} /></button>
              <button className="icon-btn hover:text-accent-red" onClick={() => setDel(d)} title="Remove" aria-label={`Remove ${d.title}`}><Icon.Trash size={17} /></button>
            </div>
          ))}
        </div>
      )}

      <ConfirmModal open={!!del} onClose={() => setDel(null)} onConfirm={() => del && remove(del)} danger
        title="Remove download?" message={`"${del?.title}" will be removed from this device. You can download it again anytime.`} confirmLabel="Remove" />
      {video && <SavedVideo item={video} onClose={() => setVideo(null)} />}
    </div>
  );
}
