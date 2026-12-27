import React, { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { useNavigate } from 'react-router-dom';
import { toast, usePlayer } from '../lib/store';
import { loadWithRetry } from '../lib/retry';
import { ConfirmModal, EmptyState, Modal, PageHeader, PageLoader } from '../components/ui';
import { PosterCard, VideoPlayer } from '../components/media';
import type { MediaItem } from '../lib/model';

type Collection = { id: string; name: string; builtin: boolean; rule: any };

const MEDIA_LABELS: Record<string, string> = { 'Movie,Series': 'Movies & TV', Movie: 'Movies', Series: 'TV shows', MusicAlbum: 'Music albums', Audio: 'Songs' };
const ruleLabel = (rule: any) => [MEDIA_LABELS[rule?.types] || 'Movies & TV', rule?.genre, rule?.year, rule?.minRating && `rated ${rule.minRating} or higher`].filter(Boolean).join(' · ');

export default function Collections() {
  const [collections, setCollections] = useState<Collection[] | null>(null);
  const [selected, setSelected] = useState<Collection | null>(null);
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [failed, setFailed] = useState<'list' | 'items' | null>(null);
  const [playing, setPlaying] = useState<MediaItem | null>(null);
  const [creating, setCreating] = useState(false);
  const [saving, setSaving] = useState(false);
  const sending = useRef(false); // state alone is too late for two taps in one moment
  const [deleting, setDeleting] = useState<Collection | null>(null);
  // The collection on screen: an answer for one that was closed meanwhile must not land in the next.
  const wanted = useRef<string | null>(null);
  useEffect(() => () => { wanted.current = null; }, []);
  const [form, setForm] = useState({ name: '', types: 'Movie,Series', genre: '', minRating: '', year: '', sort: 'SortName' });

  const navigate = useNavigate();
  // Albums/songs play in the global audio player, exactly like the dashboard rail.
  const playMusic = async (item: MediaItem) => {
    try {
      const tracks = item.type === 'Audio' ? [item] : (await api.media.children(item.id)).filter(track => track.type === 'Audio');
      const art = item.posterUrl && new URL(item.posterUrl, location.origin).href;
      if (!tracks.length) { toast('This album has no playable tracks', 'error'); return; }
      usePlayer.getState().playQueue(tracks.map(track => ({
        id: track.id, title: track.name, subtitle: track.albumArtist || item.albumArtist || item.name, artUrl: art,
        streamUrl: api.media.streamUrl(track.id, true), kind: 'music' as const,
        cast: { source: 'jellyfin' as const, itemId: track.id },
      })), 0);
    } catch { toast('Could not start playback', 'error'); }
  };
  const load = () => api.media.collections().then(r => { setFailed(null); setCollections(r.items); }).catch(() => { setFailed('list'); setCollections([]); });
  useEffect(() => { void load(); }, []);
  const open = async (c: Collection) => {
    const ticket = `${c.id}:${Date.now()}`;
    const current = () => wanted.current === ticket;
    wanted.current = ticket;
    setSelected(c); setItems(null); setFailed(null);
    try {
      const { items: found } = await loadWithRetry(() => api.media.collectionItems(c.id), current);
      if (current()) setItems(found);
    } catch { if (current()) { setItems([]); setFailed('items'); } }
  };
  const close = () => { wanted.current = null; setSelected(null); setItems(null); setFailed(null); };
  const loadFailed = (retry: () => void) => <EmptyState icon={<Icon.Warning size={26} />} title="Could not load this" subtitle="Please try again in a moment."
    action={<button type="button" className="btn-primary" onClick={retry}>Try again</button>} />;
  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form.name.trim() || sending.current) return;
    sending.current = true; setSaving(true);
    try {
      await api.media.createCollection({ name: form.name.trim(), rule: { types: form.types, genre: form.genre.trim() || undefined, minRating: form.minRating || undefined, year: form.year || undefined, sort: form.sort } });
      setCreating(false); setForm({ name: '', types: 'Movie,Series', genre: '', minRating: '', year: '', sort: 'SortName' }); load(); toast('Collection created', 'success');
    } catch (e: any) { toast('Could not create collection', 'error', e?.message); }
    finally { sending.current = false; setSaving(false); }
  };
  const remove = async (c: Collection) => {
    if (c.builtin) return;
    try { await api.media.removeCollection(c.id); } catch { toast('Could not delete the collection', 'error', 'Please try again in a moment.'); return; }
    if (wanted.current?.startsWith(`${c.id}:`)) close(); // another one may be open by now
    void load(); toast('Collection deleted', 'success');
  };

  if (!collections) return <PageLoader />;
  return <div className="animate-fade-in">
    <PageHeader title="Smart collections" subtitle="Dynamic shelves that update automatically as your libraries change." icon={<NavIcon.Star size={26} />}
      actions={<button className="btn-primary" onClick={() => setCreating(true)}><Icon.Plus size={16} /> New collection</button>} />
    {failed === 'list' ? loadFailed(() => { void load(); }) : !collections.length ? <EmptyState icon={<Icon.Star size={28} />} title="No collections" subtitle="Create a smart shelf for your favourite genre, year or rating." /> :
      <div className="grid sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
        {collections.map(c => <button key={c.id} onClick={() => open(c)} className="card card-hover p-5 text-left min-h-36 flex flex-col">
          <div className="w-10 h-10 rounded-xl bg-ink-700 text-brand-500 grid place-items-center mb-4"><Icon.Star size={19} /></div>
          <p className="font-title text-lg leading-tight font-bold text-white">{c.name}</p><p className="text-xs muted mt-1">{c.builtin ? 'Built-in smart shelf' : ruleLabel(c.rule)}</p>
          <span className="text-xs font-semibold text-brand-400 mt-auto pt-4">Open collection →</span>
        </button>)}
      </div>}

    <Modal open={!!selected} onClose={close} title={selected?.name || 'Collection'} size="xl"
      footer={selected && !selected.builtin ? <button className="btn-ghost !text-accent-red" onClick={() => setDeleting(selected)}>Delete collection</button> : undefined}>
      {items === null ? <PageLoader /> : failed === 'items' && selected ? loadFailed(() => { void open(selected); }) : !items.length ? <EmptyState icon={<Icon.Movie size={26} />} title="Nothing matches yet" subtitle="This collection updates automatically when matching media is added." /> :
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-4 max-h-[65vh] overflow-y-auto p-2 -m-2">
          {items.map(item => <PosterCard key={item.id} item={item} aspect={item.type === 'MusicAlbum' ? 'square' : 'portrait'} onClick={() => {
            if (item.type === 'Movie' || item.type === 'Episode' || item.type === 'Video') setPlaying(item);
            // A series has no single stream: open its detail (seasons/episodes) on the TV page.
            else if (item.type === 'Series' || item.type === 'Season') navigate(`/tv?item=${encodeURIComponent(item.seriesId || item.id)}`);
            else if (item.type === 'MusicAlbum' || item.type === 'Audio') void playMusic(item);
          }} />)}
        </div>}
    </Modal>

    <ConfirmModal open={!!deleting} onClose={() => setDeleting(null)} onConfirm={() => { if (deleting) void remove(deleting); }} danger
      title="Delete this collection?" message={`"${deleting?.name}" disappears from this page. The movies, shows and music in it stay in your library.`} confirmLabel="Delete" />

    <Modal open={creating} onClose={() => setCreating(false)} title="New smart collection" size="md" footer={<><button className="btn-ghost" onClick={() => setCreating(false)}>Cancel</button><button type="submit" form="new-collection" className="btn-primary" disabled={saving}>{saving ? 'Creating…' : 'Create'}</button></>}>
      <form id="new-collection" className="space-y-4" onSubmit={create}>
        <label className="block text-sm text-slate-300">Name<input autoFocus required pattern=".*\S.*" maxLength={120} className="input mt-1" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="Sunday thrillers" /></label>
        <label className="block text-sm text-slate-300">Media<select className="input mt-1" value={form.types} onChange={e => setForm({ ...form, types: e.target.value })}><option value="Movie,Series">Movies & TV</option><option value="Movie">Movies</option><option value="Series">TV shows</option><option value="MusicAlbum">Music albums</option><option value="Audio">Songs</option></select></label>
        <div className="grid grid-cols-2 gap-3"><label className="text-sm text-slate-300">Genre<input className="input mt-1" value={form.genre} onChange={e => setForm({ ...form, genre: e.target.value })} placeholder="Comedy" /></label><label className="text-sm text-slate-300">Year<input type="number" min="1801" max="2999" className="input mt-1" value={form.year} onChange={e => setForm({ ...form, year: e.target.value })} /></label></div>
        <label className="block text-sm text-slate-300">Minimum rating<input type="number" min="0" max="10" step="0.1" className="input mt-1" value={form.minRating} onChange={e => setForm({ ...form, minRating: e.target.value })} placeholder="7" /></label>
      </form>
    </Modal>
    {playing && <VideoPlayer item={playing} onClose={() => setPlaying(null)} onEpisodeSelect={setPlaying} />}
  </div>;
}
