import { Link, useLocation, useSearchParams } from 'react-router-dom';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { api } from '../lib/api';
import { NavIcon } from '../lib/navIcons';
import { Icon } from '../lib/icons';
import { cx, ticksToTime, initials } from '../lib/utils';
import { placeholderTone } from '../lib/placeholder-tone';
import { usePlayer, usePlayerControls, useAuth, toast } from '../lib/store';
import type { Track } from '../lib/store';
import { PageLoader, EmptyState, PageHeader, Modal, Spinner, Menu } from '../components/ui';
import { MediaPageSkeleton, MediaToolbar, SectionHead } from '../components/MediaLayout';
import { PriorityImages, useImagePriority } from '../lib/image-priority';
import type { MediaItem } from '../lib/model';
import { imageSrcSet } from '../lib/images';
import { loadWithRetry } from '../lib/retry';
import { useScrollRestore } from '../lib/scroll-restore';

type Tab = 'albums' | 'artists' | 'songs' | 'playlists';

// ---- helpers ---------------------------------------------------------------

function durationSecOf(m: MediaItem): number {
  if (m.runtimeTicks) return Math.round(m.runtimeTicks / 10_000_000);
  if (m.runtimeMinutes) return m.runtimeMinutes * 60;
  return 0;
}

function trackLabel(m: MediaItem): string {
  return ticksToTime(m.runtimeTicks) || (m.runtimeMinutes ? `${m.runtimeMinutes}:00` : '—');
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function fmtMins(sec: number): string {
  if (!sec) return '';
  const m = Math.round(sec / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h} hr ${m % 60} min`;
}

function toTrack(m: MediaItem, artFallback?: string): Track {
  return {
    id: m.id,
    title: m.name,
    subtitle: m.albumArtist || m.album || 'Unknown artist',
    artUrl: m.posterUrl || m.thumbUrl || artFallback,
    streamUrl: api.media.streamUrl(m.id, true),
    kind: 'music',
    durationSec: durationSecOf(m),
    albumId: m.albumId,
    artistId: m.artistId,
    replayGain: m.replayGain,
    cast: { source: 'jellyfin', itemId: m.id },
  };
}

function shuffled<T>(arr: T[]): T[] {
  const values = [...arr];
  for (let i = values.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [values[i], values[j]] = [values[j], values[i]];
  }
  return values;
}

function playShuffledQueue(queue: Track[]): void {
  const player = usePlayer.getState();
  player.playQueue(queue, 0);
  if (!usePlayer.getState().shuffle) usePlayer.getState().toggleShuffle();
}

let similarFor = '';

/** Play this song and then songs like it. A later tap on anything else wins. */
export async function playSimilar(song: MediaItem): Promise<void> {
  if (similarFor === song.id) return;
  similarFor = song.id;
  const before = usePlayer.getState();
  const queued = new Set(before.queue.map(track => track.id)); // turning shuffle on or off only reorders it
  const startedAt = Date.now();
  const overtaken = () => {
    if (similarFor !== song.id || document.querySelector('video')) return true;
    const now = usePlayer.getState();
    if (now.queue.length !== before.queue.length || now.queue.some(track => !queued.has(track.id))) return true;
    // The old queue moving on by itself at the end of a song is not a choice.
    const endedItself = before.playing && now.selectionId === before.selectionId + 1
      && before.duration - before.currentTime <= (Date.now() - startedAt) / 1000 + 1;
    return now.selectionId !== before.selectionId && !endedItself;
  };
  const slow = setTimeout(() => { if (!overtaken()) toast('Finding similar songs…'); }, 800);
  try {
    const songs = await api.media.similarSongs(song.id);
    if (overtaken()) return;
    if (songs.length < 2) { toast('No similar songs found', 'info', 'Try another song.'); return; }
    const player = usePlayer.getState();
    const queue = songs.map(item => toTrack(item));
    if (player.current?.id === song.id) {
      // Already listening to it: let it play on and only change what follows.
      player.clearUpcoming();
      const heard = new Set(usePlayer.getState().queue.map(track => track.id));
      player.addToQueue(queue.filter(track => !heard.has(track.id)));
      player.setPlaying(true);
    } else player.playQueue(queue, 0);
    toast('Playing similar songs', 'success', song.name);
  } catch {
    if (!overtaken()) toast('Could not find similar songs', 'error', 'Please try again in a moment.');
  } finally {
    clearTimeout(slow);
    if (similarFor === song.id) similarFor = '';
  }
}

/** Compare the way people type: no accents, straight quotes, any dash. */
function fold(text?: string): string {
  return (text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[‘’ʼ`´]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑–—]/g, '-').toLowerCase();
}

// Jellyfin seeds junk "system" artists (e.g. "_auto-import") that shouldn't be
// shown as real artists. Treat empty names and any leading-underscore name as
// system entries and hide them everywhere.
function isSystemArtist(name?: string): boolean {
  const n = (name || '').trim();
  return !n || n.startsWith('_');
}

// ---- tiny visuals ----------------------------------------------------------

function EqBars() {
  return (
    <span className="inline-flex items-end gap-[2px] h-3.5">
      {[0, 1, 2].map(i => (
        <span
          key={i}
          className="w-[3px] bg-brand-400 rounded-full animate-eq"
          style={{ height: '100%', animationDelay: `${i * 0.18}s` }}
        />
      ))}
      <style>{`@keyframes eqp{0%,100%{transform:scaleY(0.35)}50%{transform:scaleY(1)}}.animate-eq{transform-origin:bottom;animation:eqp 0.9s ease-in-out infinite}`}</style>
    </span>
  );
}

function TabButton({ active, onClick, icon, label }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={cx(
        'flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-4 py-2 min-h-11 rounded-xl text-sm font-semibold transition-colors shrink-0 whitespace-nowrap',
        active ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700'
      )}
    >
      {icon}
      {label}
    </button>
  );
}

// ---- cover art with generated fallback -------------------------------------
// Never shows an empty grey box: if there is no art (or the <img> fails to load)
// we render a flat tinted tile derived from the title plus its initials / a note.

function CoverArt({ src, title, className, shape = 'square', textClass = 'text-2xl', iconSize = 22, useInitials = true, sizes = '(max-width: 640px) 45vw, 240px' }: {
  src?: string | null; title: string; className?: string;
  shape?: 'square' | 'circle'; textClass?: string; iconSize?: number; useInitials?: boolean;
  /** Rendered width hint for srcset (small thumbnails should say so). */
  sizes?: string;
}) {
  const priority = useImagePriority();
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [src]);
  const show = !!src && !failed;
  const ini = title ? initials(title) : '';
  return (
    <div className={cx('relative w-full h-full overflow-hidden bg-ink-700', shape === 'circle' ? 'rounded-full' : '', className)}>
      {show ? (
        <img src={src!} srcSet={imageSrcSet(src!, [160, 320, 480])} sizes={sizes}
          alt="" {...priority} decoding="async" onError={() => setFailed(true)} className="w-full h-full object-cover" />
      ) : (
        <div className={cx('w-full h-full grid place-items-center', placeholderTone(title || 'music'))}>
          {useInitials && ini ? (
            <span className={cx('font-title font-bold text-white leading-none select-none', textClass)}>{ini}</span>
          ) : (
            <Icon.Music size={iconSize} className="text-white/70" />
          )}
        </div>
      )}
    </div>
  );
}

// ---- album card (local, so we control the missing-art fallback) ------------

function AlbumCard({ album, onClick }: { album: MediaItem; onClick: () => void }) {
  const img = album.posterUrl || album.thumbUrl || album.backdropUrl;
  return (
    <button onClick={onClick} className="tile group text-left w-full">
      <div className="tile-art relative aspect-square rounded-xl overflow-hidden bg-ink-700">
        <CoverArt src={img} title={album.name} textClass="text-3xl sm:text-4xl" />
        <div className="absolute inset-0 bg-ink-950/50 opacity-0 group-hover:opacity-100 transition-opacity" />
        <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity">
          <div className="play-btn w-12 h-12">
            <Icon.Play size={22} />
          </div>
        </div>
      </div>
      <p className="text-sm font-semibold text-white truncate mt-2">{album.name}</p>
      <p className="text-xs muted truncate">{album.albumArtist || (album.year ? String(album.year) : 'Album')}</p>
    </button>
  );
}

// ---- artist card -----------------------------------------------------------

function ArtistCard({ item, onClick }: { item: MediaItem; onClick: () => void }) {
  const img = item.posterUrl || item.thumbUrl;
  return (
    <button onClick={onClick} className="tile group flex flex-col items-center text-center w-full">
      <div className="tile-art relative aspect-square w-full rounded-full overflow-hidden bg-ink-700">
        <CoverArt src={img} title={item.name} shape="circle" textClass="text-3xl sm:text-4xl" />
        <div className="absolute inset-0 grid place-items-center opacity-0 group-hover:opacity-100 transition-opacity bg-ink-950/50">
          <div className="play-btn w-11 h-11">
            <Icon.Play size={20} />
          </div>
        </div>
      </div>
      <p className="text-sm font-semibold text-white truncate mt-2 w-full">{item.name}</p>
      <p className="text-xs muted">Artist</p>
    </button>
  );
}

// ---- "Made for you" mix card -----------------------------------------------
// A shuffle-based mix built from an artist's songs. Album-forward: uses the
// artist's cover art under a dark fade that carries the name, never a blank box.

function MixCard({ name, art, count, onPlay, isPlaying }: {
  name: string; art?: string | null; count: number; onPlay: () => void; isPlaying?: boolean;
}) {
  return (
    <button onClick={onPlay} className="tile group text-left w-full">
      <div className="tile-art relative aspect-square rounded-xl overflow-hidden bg-ink-700">
        <CoverArt src={art} title={name} textClass="text-3xl sm:text-4xl" />
        <div className="absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-ink-950/95 via-ink-950/60 to-transparent" />
        <span className="absolute top-0 left-0 h-6 px-2 flex items-center gap-1 rounded-br-xl bg-ink-950 text-[11px] font-semibold text-white">
          Mix
        </span>
        <div className="absolute inset-x-0 bottom-0 p-2.5 sm:p-3">
          <p className="text-sm font-bold text-white truncate leading-tight">{name}</p>
          <p className="text-[11px] text-slate-300 truncate">{plural(count, 'song')} · Made for you</p>
        </div>
        <div className="play-btn absolute right-2.5 bottom-2.5 w-9 h-9 translate-y-1 opacity-0 group-hover:opacity-100 group-hover:translate-y-0 transition-all">
          {isPlaying ? <Icon.Pause size={16} /> : <Icon.Play size={16} />}
        </div>
      </div>
    </button>
  );
}

// ---- song row --------------------------------------------------------------

function SongRow({ song, index, onPlay, onPlayNext, onAddQueue, isCurrent, isPlaying, isFav, onToggleFav, showArt, subtitle }: {
  song: MediaItem; index: number; onPlay: () => void; onPlayNext: () => void; onAddQueue: () => void;
  isCurrent: boolean; isPlaying?: boolean; isFav: boolean; onToggleFav: () => void; showArt?: boolean; subtitle?: string;
}) {
  const activate = () => {
    if (isCurrent) usePlayer.getState().toggle();
    else onPlay();
  };
  return (
    <div
      className={cx(
        'group grid items-center gap-1.5 sm:gap-3 px-2 sm:px-3 py-2 rounded-xl transition-colors',
        showArt
          ? 'grid-cols-[1.75rem_2.75rem_minmax(0,1fr)_auto_auto] sm:grid-cols-[1.75rem_2.75rem_minmax(0,1fr)_auto_auto_auto]'
          : 'grid-cols-[1.75rem_minmax(0,1fr)_auto_auto] sm:grid-cols-[1.75rem_minmax(0,1fr)_auto_auto_auto]',
        isCurrent ? 'bg-ink-700' : 'hover:bg-ink-700 active:bg-ink-600'
      )}
    >
      <button onClick={activate} aria-label={isCurrent && isPlaying ? `Pause ${song.name}` : `Play ${song.name}`} className="w-7 h-9 grid place-items-center text-slate-500 shrink-0">
        {isCurrent && isPlaying ? (
          <EqBars />
        ) : (
          <>
            <span className={cx('sm:group-hover:hidden tabular-nums text-sm', isCurrent && 'text-brand-400')}>{index + 1}</span>
            <Icon.Play size={15} className="hidden sm:group-hover:block text-white" />
          </>
        )}
      </button>
      {showArt && (
        <div className="w-11 h-11 rounded-lg overflow-hidden shrink-0">
          <CoverArt src={song.posterUrl || song.thumbUrl} title={song.album || song.name} textClass="text-sm" iconSize={16} />
        </div>
      )}
      <button onClick={activate} className="min-w-0 text-left py-1">
        <p className={cx('text-sm font-medium truncate', isCurrent ? 'text-brand-400' : 'text-white')}>{song.name}</p>
        <p className="text-xs muted truncate">{subtitle || song.albumArtist || song.album || 'Unknown artist'}</p>
      </button>
      <button
        onClick={onToggleFav}
        className={cx('icon-btn shrink-0 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100 transition-opacity', isFav && '!opacity-100')}
        aria-label={isFav ? `Remove ${song.name} from Liked Songs` : `Add ${song.name} to Liked Songs`}
        title={isFav ? 'Remove from Liked Songs' : 'Add to Liked Songs'}
      >
        <Icon.Heart size={16} filled={isFav} className={isFav ? 'text-brand-400' : 'text-slate-400'} />
      </button>
      <Menu
        floatInDialog
        trigger={<button type="button" className="icon-btn shrink-0 sm:opacity-0 sm:group-hover:opacity-100 sm:focus:opacity-100 transition-opacity"
          aria-label={`Queue actions for ${song.name}`} title="Queue actions"><Icon.More size={16} /></button>}
        items={[
          { label: 'Play next', icon: <Icon.Next size={15} />, onClick: onPlayNext },
          { label: 'Add to queue', icon: <Icon.Plus size={15} />, onClick: onAddQueue },
          { label: 'Play similar', icon: <Icon.Sparkles size={15} />, onClick: () => void playSimilar(song) },
        ]}
      />
      <span className="hidden sm:block text-xs muted tabular-nums shrink-0 pr-1 w-11 text-right">{trackLabel(song)}</span>
    </div>
  );
}

// ---- album detail modal ----------------------------------------------------

function AlbumModal({ album, onClose, favIds, onToggleFav, onOpenArtist }: {
  album: MediaItem; onClose: () => void; favIds: Set<string>; onToggleFav: (s: MediaItem) => void;
  onOpenArtist?: (artistId: string) => void;
}) {
  const player = usePlayerControls();
  const [tracks, setTracks] = useState<MediaItem[] | null>(null);
  const [err, setErr] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setTracks(null); setErr(false);
    loadWithRetry(() => api.media.children(album.id), () => alive)
      .then(list => { if (alive) setTracks((list || []).filter(t => t.type === 'Audio')); })
      .catch(() => { if (alive) { setErr(true); setTracks([]); } });
    return () => { alive = false; };
  }, [album.id, attempt]);

  const art = album.posterUrl || album.thumbUrl;
  const totalSec = (tracks || []).reduce((a, t) => a + durationSecOf(t), 0);

  const playFrom = (start: number) => {
    if (!tracks || !tracks.length) return;
    player.playQueue(tracks.map(t => toTrack(t, art)), start);
  };
  const shufflePlay = () => {
    if (!tracks || !tracks.length) return;
    playShuffledQueue(shuffled(tracks).map(t => toTrack(t, art)));
    toast(`Shuffling ${album.name}`, 'success');
  };
  const queueAlbum = (next: boolean) => {
    if (!tracks?.length) return;
    const queue = tracks.map(t => toTrack(t, art));
    const hadCurrent = !!usePlayer.getState().current;
    if (next) player.playNext(queue); else player.addToQueue(queue);
    toast(hadCurrent ? (next ? 'Playing next' : 'Added to queue') : `Playing ${album.name}`, 'success', `${album.name} · ${plural(queue.length, 'song')}`);
  };
  const queueSong = (track: MediaItem, next: boolean) => {
    const hadCurrent = !!usePlayer.getState().current;
    if (next) player.playNext(toTrack(track, art)); else player.addToQueue(toTrack(track, art));
    toast(hadCurrent ? (next ? 'Playing next' : 'Added to queue') : 'Playing now', 'success', track.name);
  };

  return (
    <Modal open onClose={onClose} size="lg" title={undefined} ariaLabel={album.name || 'Album details'}>
      <div className="relative">
      <button
        onClick={onClose}
        aria-label="Close"
        title="Close"
        className="icon-btn absolute -top-1 -right-1 z-10 bg-ink-950 text-white"
      >
        <Icon.Close size={18} />
      </button>
      <div className="flex flex-col sm:flex-row gap-5 mb-5 pr-8">
        <div className="w-36 h-36 sm:w-40 sm:h-40 shrink-0 rounded-xl overflow-hidden bg-ink-700 mx-auto sm:mx-0">
          <CoverArt src={art} title={album.name} textClass="text-5xl" />
        </div>
        <div className="flex flex-col justify-end min-w-0 text-center sm:text-left">
          <p className="text-sm font-semibold muted mb-1">Album</p>
          <h2 className="text-2xl sm:text-3xl font-bold text-white leading-tight break-words">{album.name}</h2>
          {album.artistId && album.albumArtist && onOpenArtist
            ? <button type="button" className="text-sm text-slate-300 hover:text-white hover:underline underline-offset-2 mt-1 truncate text-center sm:text-left" onClick={() => onOpenArtist(album.artistId!)} title={`Open ${album.albumArtist}`}>{album.albumArtist}</button>
            : <p className="text-sm text-slate-300 mt-1 truncate">{album.albumArtist || 'Unknown artist'}</p>}
          <p className="text-xs muted mt-1">
            {album.year ? `${album.year} · ` : ''}
            {tracks ? plural(tracks.length, 'song') : '…'}
            {totalSec ? ` · ${fmtMins(totalSec)}` : ''}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-4 justify-center sm:justify-start">
            <button className="btn-primary" onClick={() => playFrom(0)} disabled={!tracks || !tracks.length}>
              <Icon.Play size={16} /> Play
            </button>
            <button className="btn-secondary" onClick={shufflePlay} disabled={!tracks || !tracks.length}>
              <Icon.Shuffle size={16} /> Shuffle
            </button>
            <button className="btn-secondary" onClick={() => queueAlbum(true)} disabled={!tracks || !tracks.length}>
              <Icon.Next size={16} /> Play next
            </button>
            <button className="btn-secondary" onClick={() => queueAlbum(false)} disabled={!tracks || !tracks.length}>
              <Icon.Plus size={16} /> Add to queue
            </button>
          </div>
        </div>
      </div>

      <div className="max-h-[45vh] overflow-y-auto -mx-2 px-2 py-2 -my-2">
        {tracks === null ? (
          <div className="py-10 grid place-items-center"><Spinner /></div>
        ) : tracks.length === 0 ? (
          err ? <EmptyState icon={<Icon.Warning size={26} />} title="Could not load the songs" subtitle="Please try again in a moment."
            action={<button type="button" className="btn-primary" onClick={() => setAttempt(n => n + 1)}>Try again</button>} />
            : <EmptyState icon={<Icon.Music size={26} />} title="No tracks" subtitle="This album is empty." />
        ) : (
          <div className="space-y-0.5">
            {tracks.map((t, i) => (
              <SongRow
                key={t.id}
                song={t}
                index={i}
                onPlay={() => playFrom(i)}
                onPlayNext={() => queueSong(t, true)}
                onAddQueue={() => queueSong(t, false)}
                isCurrent={player.current?.id === t.id}
                isPlaying={player.playing}
                isFav={favIds.has(t.id)}
                onToggleFav={() => onToggleFav(t)}
              />
            ))}
          </div>
        )}
      </div>
      </div>
    </Modal>
  );
}

// ---- artist detail modal ---------------------------------------------------

function ArtistModal({ artist, albums, songs, onClose, favIds, onToggleFav, onOpenAlbum }: {
  artist: MediaItem; albums: MediaItem[]; songs: MediaItem[]; onClose: () => void;
  favIds: Set<string>; onToggleFav: (s: MediaItem) => void; onOpenAlbum: (a: MediaItem) => void;
}) {
  const player = usePlayerControls();
  const name = artist.name.toLowerCase();
  const art = artist.posterUrl || artist.thumbUrl;

  // The page's own lists only hold what has been scrolled into view, so ask the
  // server for this artist's full catalogue; the local match shows meanwhile.
  const [full, setFull] = useState<{ albums: MediaItem[]; songs: MediaItem[] } | null>(null);
  const [loadingFull, setLoadingFull] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setFull(null); setLoadingFull(true); setFailed(false);
    loadWithRetry(() => api.media.artistItems(artist.id), () => active)
      .then(r => { if (active) setFull(r); })
      .catch(() => { if (active) setFailed(true); /* the local match stays */ })
      .finally(() => { if (active) setLoadingFull(false); });
    return () => { active = false; };
  }, [artist.id, attempt]);
  const localAlbums = useMemo(() => albums.filter(a => (a.albumArtist || '').toLowerCase() === name), [albums, name]);
  const localSongs = useMemo(() => songs.filter(s => (s.albumArtist || '').toLowerCase() === name), [songs, name]);
  const allAlbums = full?.albums ?? localAlbums;
  // Their own albums first; albums by others they appear on get their own row.
  const theirAlbums = useMemo(() => allAlbums.filter(a => !a.albumArtist || a.albumArtist.toLowerCase() === name || !full), [allAlbums, name, full]);
  const appearsOn = useMemo(() => full ? allAlbums.filter(a => a.albumArtist && a.albumArtist.toLowerCase() !== name) : [], [allAlbums, name, full]);
  const theirSongs = full?.songs ?? localSongs;
  const totalSec = theirSongs.reduce((a, s) => a + durationSecOf(s), 0);

  const playAll = () => {
    if (!theirSongs.length) return;
    player.playQueue(theirSongs.map(s => toTrack(s, art)), 0);
    toast(`Playing ${artist.name}`, 'success', plural(theirSongs.length, 'song'));
  };
  const shufflePlay = () => {
    if (!theirSongs.length) return;
    playShuffledQueue(shuffled(theirSongs).map(s => toTrack(s, art)));
    toast(`Shuffling ${artist.name}`, 'success');
  };
  const queueArtist = (next: boolean) => {
    if (!theirSongs.length) return;
    const queue = theirSongs.map(song => toTrack(song, art));
    const hadCurrent = !!usePlayer.getState().current;
    if (next) player.playNext(queue); else player.addToQueue(queue);
    toast(hadCurrent ? (next ? 'Playing next' : 'Added to queue') : `Playing ${artist.name}`, 'success', `${artist.name} · ${plural(queue.length, 'song')}`);
  };
  const queueSong = (song: MediaItem, next: boolean) => {
    const hadCurrent = !!usePlayer.getState().current;
    if (next) player.playNext(toTrack(song, art)); else player.addToQueue(toTrack(song, art));
    toast(hadCurrent ? (next ? 'Playing next' : 'Added to queue') : 'Playing now', 'success', song.name);
  };

  return (
    <Modal open onClose={onClose} size="lg" title={undefined} ariaLabel={artist.name || 'Artist details'}>
      <div className="relative">
      <button
        onClick={onClose}
        aria-label="Close"
        title="Close"
        className="icon-btn absolute -top-1 -right-1 z-10 bg-ink-950 text-white"
      >
        <Icon.Close size={18} />
      </button>
      <div className="flex flex-col sm:flex-row items-center sm:items-end gap-5 mb-5 pr-8">
        <div className="w-32 h-32 sm:w-36 sm:h-36 shrink-0 rounded-full overflow-hidden bg-ink-700">
          <CoverArt src={art} title={artist.name} shape="circle" textClass="text-4xl sm:text-5xl" />
        </div>
        <div className="flex flex-col min-w-0 text-center sm:text-left">
          <p className="text-sm font-semibold muted mb-1">Artist</p>
          <h2 className="text-2xl sm:text-3xl font-bold text-white leading-tight break-words">{artist.name}</h2>
          <p className="text-xs muted mt-1">
            {theirAlbums.length ? `${plural(theirAlbums.length, 'album')} · ` : ''}
            {plural(theirSongs.length, 'song')}
            {totalSec ? ` · ${fmtMins(totalSec)}` : ''}
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-4 justify-center sm:justify-start">
            <button className="btn-primary" onClick={playAll} disabled={!theirSongs.length}>
              <Icon.Play size={16} /> Play
            </button>
            <button className="btn-secondary" onClick={shufflePlay} disabled={!theirSongs.length}>
              <Icon.Shuffle size={16} /> Shuffle
            </button>
            <button className="btn-secondary" onClick={() => queueArtist(true)} disabled={!theirSongs.length}>
              <Icon.Next size={16} /> Play next
            </button>
            <button className="btn-secondary" onClick={() => queueArtist(false)} disabled={!theirSongs.length}>
              <Icon.Plus size={16} /> Add to queue
            </button>
          </div>
        </div>
      </div>

      <div className="max-h-[55vh] overflow-y-auto -mx-2 px-2 py-2 -my-2">
        {loadingFull && !theirAlbums.length && !theirSongs.length && (
          <div className="grid place-items-center py-10 text-brand-400"><Spinner /></div>
        )}
        {theirAlbums.length > 0 && (
          <div className="mb-5">
            <h3 className="section-title mb-3">Albums</h3>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-3">
              {theirAlbums.map(a => (
                <AlbumCard key={a.id} album={a} onClick={() => onOpenAlbum(a)} />
              ))}
            </div>
          </div>
        )}
        {appearsOn.length > 0 && (
          <div className="mb-5">
            <h3 className="section-title mb-3">Appears on</h3>
            <div className="grid grid-cols-3 sm:grid-cols-4 gap-3">
              {appearsOn.map(a => (
                <AlbumCard key={a.id} album={a} onClick={() => onOpenAlbum(a)} />
              ))}
            </div>
          </div>
        )}
        {theirSongs.length > 0 && (
          <div>
            <h3 className="section-title mb-2">Songs</h3>
            <div className="space-y-0.5">
              {theirSongs.map((s, i) => (
                <SongRow
                  key={s.id}
                  song={s}
                  index={i}
                  showArt
                  subtitle={s.album}
                  onPlay={() => player.playQueue(theirSongs.map(t => toTrack(t, art)), i)}
                  onPlayNext={() => queueSong(s, true)}
                  onAddQueue={() => queueSong(s, false)}
                  isCurrent={player.current?.id === s.id}
                  isPlaying={player.playing}
                  isFav={favIds.has(s.id)}
                  onToggleFav={() => onToggleFav(s)}
                />
              ))}
            </div>
          </div>
        )}
        {failed && (
          <EmptyState icon={<Icon.Warning size={26} />} title="Could not load everything" subtitle="Some music by this artist may be missing here."
            action={<button type="button" className="btn-primary" onClick={() => setAttempt(n => n + 1)}>Try again</button>} />
        )}
        {!loadingFull && !failed && !theirAlbums.length && !appearsOn.length && !theirSongs.length && (
          <EmptyState icon={<Icon.Music size={26} />} title="Nothing here" subtitle="No songs found for this artist in your library." />
        )}
      </div>
      </div>
    </Modal>
  );
}

// ---- queue / now playing modal ---------------------------------------------

function QueueModal({ onClose }: { onClose: () => void }) {
  const player = usePlayerControls();
  const { queue, index, current, playing, shuffle, repeat } = player;

  const currentRow = useRef<HTMLButtonElement>(null);
  const rowList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = rowList.current, row = currentRow.current;
    if (list && row && index > 0) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - 40;
  }, []);

  const upcomingCount = shuffle ? player.shuffleRemaining.length : Math.max(0, queue.length - index - 1);

  return (
    <Modal open onClose={onClose} size="md" title="Queue">
      {current && (
        <div className="flex items-center gap-3 mb-4 p-3 rounded-2xl bg-ink-700">
          <div className="w-16 h-16 rounded-xl overflow-hidden shrink-0">
            <CoverArt src={current.artUrl} title={current.title} textClass="text-xl" iconSize={22} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              {playing ? <EqBars /> : null} Now playing
            </p>
            <p className="text-sm font-semibold text-white truncate">{current.title}</p>
            <p className="text-xs muted truncate">{current.subtitle}</p>
          </div>
          <button aria-label={playing ? 'Pause' : 'Play'} className="play-btn w-11 h-11 shrink-0" onClick={player.toggle}>
            {playing ? <Icon.Pause size={20} /> : <Icon.Play size={20} />}
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 mb-3">
        <button
          onClick={player.toggleShuffle}
          className={cx('min-h-11 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors', shuffle ? 'control-on hover:bg-ink-700' : 'text-slate-300 hover:text-white hover:bg-ink-700')}
        >
          <Icon.Shuffle size={14} /> Shuffle
        </button>
        <button
          onClick={player.cycleRepeat}
          className={cx('min-h-11 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors', repeat !== 'off' ? 'control-on hover:bg-ink-700' : 'text-slate-300 hover:text-white hover:bg-ink-700')}
        >
          <Icon.Repeat size={14} /> {repeat === 'one' ? 'Repeat one' : repeat === 'all' ? 'Repeat all' : 'Repeat'}
        </button>
        <button
          onClick={player.clearUpcoming}
          disabled={upcomingCount === 0}
          className="ml-auto min-h-11 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-300 hover:text-white hover:bg-ink-700 transition-colors disabled:opacity-40 disabled:pointer-events-none"
        >
          <Icon.Trash size={14} /> Clear upcoming
        </button>
      </div>

      {queue.length === 0 ? (
        <EmptyState icon={<Icon.List size={26} />} title="Queue is empty" subtitle="Play something to build your queue." />
      ) : (
        <div ref={rowList} className="max-h-[50vh] overflow-y-auto -mx-2 px-2 py-2 -my-2">
          <p className="text-sm font-semibold text-slate-300 mb-1.5 px-2">
            {upcomingCount > 0 ? `Up next · ${upcomingCount}` : 'End of queue'}
          </p>
          <div className="space-y-0.5">
            {queue.map((t, i) => {
              const isCur = i === index;
              return (
                <button
                  key={`${t.id}-${i}`}
                  ref={isCur ? currentRow : undefined}
                  aria-current={isCur || undefined}
                  onClick={() => player.playAt(i)}
                  className={cx('w-full group grid grid-cols-[2.5rem_1fr_auto] items-center gap-3 px-2 py-2 rounded-xl text-left transition-colors', isCur ? 'bg-ink-700' : 'hover:bg-ink-700')}
                >
                  <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 relative">
                    <CoverArt src={t.artUrl} title={t.title} textClass="text-xs" iconSize={16} />
                    {isCur && (
                      <div className="absolute inset-0 grid place-items-center bg-ink-950/75">
                        {playing ? <EqBars /> : <Icon.Play size={16} className="text-white" />}
                      </div>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className={cx('text-sm font-medium truncate', isCur ? 'text-brand-400' : 'text-white')}>{t.title}</p>
                    <p className="text-xs muted truncate">{t.subtitle}</p>
                  </div>
                  {t.durationSec ? <span className="text-xs muted tabular-nums shrink-0 pr-1">{ticksToTime(t.durationSec * 10_000_000)}</span> : <span />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Modal>
  );
}

// ---- main page -------------------------------------------------------------

const MUSIC_TABS: readonly Tab[] = ['albums', 'artists', 'songs', 'playlists'];
function readMusicTab(value: string | null): Tab {
  return MUSIC_TABS.includes(value as Tab) ? value as Tab : 'albums';
}

const uniqueById = (items: MediaItem[]) => [...new Map(items.map(item => [item.id, item])).values()];

export default function Music() {
  const player = usePlayerControls();
  const { user } = useAuth();
  // Tab and search live in the URL (like Movies/TV) so Back, refresh and a shared
  // link come back to the same view. `item` (a consumed deep link) is dropped on
  // the first change so it doesn't reopen its album.
  const [itemParams, setItemParams] = useSearchParams();
  const tab = readMusicTab(itemParams.get('tab'));
  const query = (itemParams.get('q') || '').slice(0, 120);
  const setUrlParams = (patch: Record<string, string>) => setItemParams(previous => {
    const next = new URLSearchParams(previous);
    next.delete('item');
    for (const [name, value] of Object.entries(patch)) { if (value) next.set(name, value); else next.delete(name); }
    return next;
  }, { replace: true });
  const setTab = (value: Tab) => setUrlParams({ tab: value === 'albums' ? '' : value });
  const setQuery = (value: string) => setUrlParams({ q: value });
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [configured, setConfigured] = useState(true);

  const [albums, setAlbums] = useState<MediaItem[]>([]);
  const [artists, setArtists] = useState<MediaItem[]>([]);
  const [songs, setSongs] = useState<MediaItem[]>([]);
  const [albumTotal, setAlbumTotal] = useState(0);
  const [artistTotal, setArtistTotal] = useState(0);
  const [artistOffset, setArtistOffset] = useState(0);
  const [songTotal, setSongTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  // The search the lists below belong to; while it differs from what is typed, an answer is on its way.
  const [listsFor, setListsFor] = useState(query.trim());
  const [searchFailed, setSearchFailed] = useState(false);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [resume, setResume] = useState<MediaItem[]>([]);
  const [recentAdded, setRecentAdded] = useState<MediaItem[]>([]);

  const [openAlbum, setOpenAlbum] = useState<MediaItem | null>(null);
  const [openArtistItem, setOpenArtistItem] = useState<MediaItem | null>(null);
  // The artist an album was opened from: closing the album goes back there.
  const [albumFrom, setAlbumFrom] = useState<MediaItem | null>(null);
  const itemLocation = useLocation();
  useEffect(() => {
    const id = itemParams.get('item'); if (!id) return;
    let active = true;
    api.media.item(id).then(async item => {
      if (item.type === 'Audio' && item.albumId) item = await api.media.item(item.albumId);
      if (!active) return;
      if (item.type === 'MusicArtist') setOpenArtistItem(item);
      else if (item.type === 'MusicAlbum') { setAlbumFrom(null); setOpenAlbum(item); }
      else setUrlParams({ tab: 'songs', q: item.name });
    }).catch(() => { if (active) toast('Could not open that music', 'error'); });
    return () => { active = false; };
    // location.key: "Go to album" for the album whose link is already in the URL must still reopen it.
  }, [itemParams, itemLocation.key]);
  // Album → artist click-through. The artist may not be on a loaded page of the
  // artists tab, so resolve it by id (the same lookup the ?item= deep link uses).
  const openArtistById = (artistId: string) => {
    const known = artists.find(a => a.id === artistId);
    if (known) { setOpenAlbum(null); setAlbumFrom(null); setOpenArtistItem(known); return; }
    api.media.item(artistId).then(item => {
      if (item.type !== 'MusicArtist') throw new Error('not_an_artist');
      setOpenAlbum(null); setAlbumFrom(null); setOpenArtistItem(item);
    }).catch(() => toast('Could not open that artist', 'error'));
  };
  const [showQueue, setShowQueue] = useState(false);
  const [visibleCount, setVisibleCount] = useState(50);
  const loadMoreRef = useRef<HTMLButtonElement>(null);

  const [favIds, setFavIds] = useState<Set<string>>(new Set());
  const [likedLookup, setLikedLookup] = useState<Map<string, MediaItem>>(new Map());
  const [likedPending, setLikedPending] = useState(0);
  const likedRequested = useRef(new Set<string>());

  useEffect(() => {
    let alive = true;
    const search = query.trim();
    const get = <T,>(load: () => Promise<T>) => loadWithRetry(load, () => alive, [1500, 3000, 5000]).catch(() => null);
    const rails = async () => {
      await Promise.all([
        // Newest albums by date added; the general recommendations feed rarely carries music.
        api.media.recent('albums')
          .catch(async () => ((await api.media.recommendations())?.recentlyAdded || []).filter(x => x.type === 'MusicAlbum'))
          .then(items => { if (alive) setRecentAdded(items); }).catch(() => { /* no rail */ }),
        (async () => {
          const resumable = (await api.media.resumeAudio().catch(() => [])).filter(x => x.type === 'Audio');
          if (resumable.length) { if (alive) setResume(resumable); return; }
          // Songs rarely have a resume point: fall back to what was played last.
          const played = await api.history.list('music').catch(() => ({ entries: [] }));
          const ids = [...new Set(played.entries.map(e => e.itemId))].slice(0, 6);
          const recentSongs = ids.length ? await api.media.songsByIds(ids).catch(() => []) : [];
          if (alive) setResume(recentSongs);
        })(),
      ]);
    };
    (async () => {
      const [st, al, ar, so] = await Promise.all([
        get(() => api.media.status()),
        get(() => api.media.albumsPage(0, 50, search)),
        get(() => api.media.artistsPage(0, 50, search)),
        get(() => api.media.songsPage(0, 50, search)),
        // The rows on top must not hold up the library when they are slow.
        Promise.race([rails().catch(() => { /* no rows */ }), new Promise(resolve => setTimeout(resolve, 2500))]),
      ]);
      if (!alive) return;
      if (st) setConfigured(!!st.configured);
      setAlbums(al?.items || []); setAlbumTotal(al?.total || 0);
      setArtists((ar?.items || []).filter(a => !isSystemArtist(a.name))); setArtistTotal(ar?.total || 0); setArtistOffset(ar?.items?.length || 0);
      setSongs(so?.items || []); setSongTotal(so?.total || 0);
      setListsFor(search);
      setLoadFailed(!al && !ar && !so);
      if ((!al || !ar || !so) && (al || ar || so)) toast('Some music could not be loaded', 'error', 'Please try again in a moment.');
      setLoading(false);
    })();
    return () => { alive = false; };
  }, [loadAttempt]);

  // `likes` stays unknown until the saved list has been read: an unread list must never look
  // like an empty one, and must never be saved over the real one.
  const [likes, setLikes] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [likesAttempt, setLikesAttempt] = useState(0);
  const readLikes = async () => {
    const saved = ((await api.settings.get()) as any)?.preferences?.likedSongs;
    return new Set<string>(Array.isArray(saved) ? saved : []);
  };
  useEffect(() => {
    let alive = true;
    setLikes('loading');
    loadWithRetry(readLikes, () => alive)
      .then(saved => { if (alive) { setFavIds(now => new Set([...saved, ...now])); setLikes('ready'); } })
      .catch(() => { if (alive) setLikes('failed'); });
    return () => { alive = false; };
  }, [likesAttempt]);

  // Each tap changes one song in the list as it is saved now, so likes made on
  // another phone in the meantime stay. One save at a time, in order.
  const likeSaves = useRef<Promise<unknown>>(Promise.resolve());
  const toggleFav = (s: MediaItem) => {
    const like = !favIds.has(s.id);
    const change = (ids: Set<string>, on: boolean) => {
      const next = new Set(ids);
      if (on) next.add(s.id); else next.delete(s.id);
      return next;
    };
    if (like) {
      likedRequested.current.add(s.id);
      setLikedLookup(prev => new Map(prev).set(s.id, s));
    }
    setFavIds(now => change(now, like));
    likeSaves.current = likeSaves.current.then(async () => {
      try { await api.settings.preferences({ likedSongs: [...change(await readLikes(), like)] }); }
      catch {
        setFavIds(now => change(now, !like));
        toast(like ? 'Could not add it to Liked Songs' : 'Could not remove it from Liked Songs', 'error', s.name);
      }
    });
  };

  // Liked ids are resolved by id, not from the paged Songs list — otherwise only
  // likes that happen to be on the loaded page would show up (or play).
  useEffect(() => {
    const loaded = new Set(songs.map(s => s.id));
    const missing = Array.from(favIds).filter(id => !loaded.has(id) && !likedRequested.current.has(id));
    if (!missing.length) return;
    missing.forEach(id => likedRequested.current.add(id));
    (async () => {
      setLikedPending(n => n + 1);
      for (let i = 0; i < missing.length; i += 500) {
        const batch = missing.slice(i, i + 500);
        try {
          const items = await api.media.songsByIds(batch);
          if (items.length) setLikedLookup(prev => { const map = new Map(prev); items.forEach(s => map.set(s.id, s)); return map; });
        } catch { batch.forEach(id => likedRequested.current.delete(id)); setLikes('failed'); }
      }
      setLikedPending(n => n - 1);
    })();
  }, [favIds, songs, likesAttempt]);

  // Unified search across the library
  const typed = query.trim();
  const q = fold(typed);
  const searching = typed.length > 0;
  const searchPending = listsFor !== typed;

  // The library search only looks at titles. Someone who types a band wants its
  // albums and songs too, so the best matching artists bring theirs along.
  const [ofArtists, setOfArtists] = useState<{ albums: MediaItem[]; songs: MediaItem[] }>({ albums: [], songs: [] });
  const filteredSongs = useMemo(() => {
    if (!q) return songs;
    const match = (s: MediaItem) => [s.name, s.albumArtist, s.album].some(text => fold(text).includes(q));
    // What the server found for these words is a match, also when it is spelled differently.
    return uniqueById([...(searchPending ? songs.filter(match) : songs), ...ofArtists.songs.filter(match)]);
  }, [songs, ofArtists, q, searchPending]);

  const filteredAlbums = useMemo(() => {
    if (!q) return albums;
    const match = (a: MediaItem) => [a.name, a.albumArtist].some(text => fold(text).includes(q));
    return uniqueById([...(searchPending ? albums.filter(match) : albums), ...ofArtists.albums.filter(match)]);
  }, [albums, ofArtists, q, searchPending]);

  const filteredArtists = useMemo(() => {
    if (!q) return artists;
    return searchPending ? artists.filter(a => fold(a.name).includes(q)) : artists;
  }, [artists, q, searchPending]);

  const likedSongs = useMemo(() => {
    const byId = new Map(likedLookup);
    for (const s of songs) byId.set(s.id, s);
    return Array.from(favIds).reverse().map(id => byId.get(id)).filter(Boolean) as MediaItem[];
  }, [songs, favIds, likedLookup]);
  // Liked songs are resolved by id, not paged from the library: "more" there only
  // means revealing the next 50 — it used to offer (and fetch) library songs forever.
  const likedTab = !searching && tab === 'playlists';
  const listPending = searchPending && !likedTab;
  const visibleTotal = searching
    ? Math.max(songTotal, albumTotal, artistTotal)
    : likedTab ? likedSongs.length
      : tab === 'albums' ? albumTotal
        : tab === 'artists' ? artistTotal
          : songTotal;
  const loadedCount = searching ? Math.max(albums.length, artistOffset, songs.length)
    : likedTab ? visibleCount
      : tab === 'albums' ? albums.length : tab === 'artists' ? artistOffset : songs.length;

  const typedNow = useRef(typed);
  typedNow.current = typed;
  useEffect(() => {
    setSearchFailed(false); setMoreFailed(false);
    if (loading || !searchPending) return;
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const [al, ar, so] = await loadWithRetry(() => Promise.all([api.media.albumsPage(0, 50, typed), api.media.artistsPage(0, 50, typed), api.media.songsPage(0, 50, typed)]), () => alive);
        if (!alive) return;
        setAlbums(al.items); setAlbumTotal(al.total);
        setArtists(ar.items.filter(a => !isSystemArtist(a.name))); setArtistTotal(ar.total); setArtistOffset(ar.items.length);
        setSongs(so.items); setSongTotal(so.total); setVisibleCount(50); setListsFor(typed);
      } catch { if (alive) { setSearchFailed(true); toast('Could not search music', 'error'); } }
    }, 250);
    return () => { alive = false; clearTimeout(timer); };
  }, [typed, searchPending, searchAttempt, loading]);

  useEffect(() => {
    let alive = true;
    setOfArtists({ albums: [], songs: [] });
    const wanted = fold(listsFor);
    const named = wanted ? artists.filter(a => fold(a.name).includes(wanted)).slice(0, 3) : [];
    if (named.length) void Promise.all(named.map(a => api.media.artistItems(a.id).catch(() => null))).then(found => {
      if (alive) setOfArtists({ albums: found.flatMap(f => f?.albums || []), songs: found.flatMap(f => f?.songs || []) });
    });
    return () => { alive = false; };
  }, [listsFor, loading]);

  useEffect(() => { setVisibleCount(50); setMoreFailed(false); }, [tab]);

  const loadMore = async () => {
    if (loadingMore || listPending) return;
    setLoadingMore(true); setMoreFailed(false);
    // A page that arrives after the search changed belongs to a list that is gone.
    const stillWanted = <T,>(page: T): T => { if (typedNow.current !== typed) throw new Error('outdated'); return page; };
    try {
      if (likedTab) { /* nothing to fetch */ }
      else if (searching) {
        const calls: Promise<any>[] = [];
        if (albums.length < albumTotal) calls.push(api.media.albumsPage(albums.length, 50, typed).then(stillWanted).then(p => { setAlbums(v => [...v, ...p.items]); setAlbumTotal(p.total); }));
        if (artistOffset < artistTotal) calls.push(api.media.artistsPage(artistOffset, 50, typed).then(stillWanted).then(p => { setArtists(v => [...v, ...p.items.filter(a => !isSystemArtist(a.name))]); setArtistTotal(p.total); setArtistOffset(v => v + p.items.length); }));
        if (songs.length < songTotal) calls.push(api.media.songsPage(songs.length, 50, typed).then(stillWanted).then(p => { setSongs(v => [...v, ...p.items]); setSongTotal(p.total); }));
        await Promise.all(calls);
      } else if (tab === 'albums' && albums.length < albumTotal) {
        const p = stillWanted(await api.media.albumsPage(albums.length)); setAlbums(v => [...v, ...p.items]); setAlbumTotal(p.total);
      } else if (tab === 'artists' && artistOffset < artistTotal) {
        const p = stillWanted(await api.media.artistsPage(artistOffset)); setArtists(v => [...v, ...p.items.filter(a => !isSystemArtist(a.name))]); setArtistTotal(p.total); setArtistOffset(v => v + p.items.length);
      } else if (songs.length < songTotal) {
        const p = stillWanted(await api.media.songsPage(songs.length)); setSongs(v => [...v, ...p.items]); setSongTotal(p.total);
      }
      setVisibleCount(n => n + 50);
    } catch { if (typedNow.current === typed) setMoreFailed(true); }
    finally { setLoadingMore(false); }
  };
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || moreFailed || listPending || loadedCount >= visibleTotal || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
    // `loading`: the button only exists once the page has finished loading, which can
    // happen after the counts above have settled (the rails load after the library).
  }, [visibleTotal, loadedCount, loadingMore, tab, query, loading, moreFailed, searchPending]);
  useScrollRestore({ ready: !loading, count: loadedCount, canLoadMore: loadedCount < visibleTotal && !moreFailed, busy: loadingMore, loadMore });
  // Only the server's recommendations feed carries a real "date added" ordering.
  // When it doesn't surface music albums we fall back to the plain album list —
  // in that case label the rail "Albums" instead of falsely claiming recency.
  const hasRealRecent = recentAdded.length >= 4;
  const recentlyAdded = useMemo(
    () => (hasRealRecent ? recentAdded : albums).slice(0, 14),
    [hasRealRecent, recentAdded, albums]
  );

  // "Made for you" mixes: shuffle-based per-artist mixes, ranked by depth in
  // your library. Deterministic order (art derived from the artist's covers).
  const mixes = useMemo(() => {
    const byArtist = new Map<string, MediaItem[]>();
    for (const s of songs) {
      const a = (s.albumArtist || '').trim();
      if (isSystemArtist(a)) continue;
      const arr = byArtist.get(a);
      if (arr) arr.push(s); else byArtist.set(a, [s]);
    }
    return [...byArtist.entries()]
      .filter(([, v]) => v.length >= 4)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 6)
      .map(([name, tracks]) => {
        const withArt = tracks.find(t => t.posterUrl || t.thumbUrl);
        return { name, tracks, art: withArt ? (withArt.posterUrl || withArt.thumbUrl) : undefined };
      });
  }, [songs]);

  const playMix = (name: string, tracks: MediaItem[]) => {
    if (!tracks.length) return;
    const art = tracks.find(t => t.posterUrl || t.thumbUrl);
    playShuffledQueue(shuffled(tracks).map(t => toTrack(t, art?.posterUrl || art?.thumbUrl)));
    toast(`${name} Mix`, 'success', `Shuffling ${plural(tracks.length, 'song')}`);
  };

  const playSong = (s: MediaItem, queue: MediaItem[]) => {
    const art = s.posterUrl || s.thumbUrl;
    player.playTrack(toTrack(s, art), queue.map(t => toTrack(t, t.posterUrl || t.thumbUrl)));
  };

  const queueSongs = (items: MediaItem[], next: boolean, label?: string) => {
    if (!items.length) return;
    const queue = items.map(item => toTrack(item, item.posterUrl || item.thumbUrl));
    const hadCurrent = !!usePlayer.getState().current;
    if (next) player.playNext(queue); else player.addToQueue(queue);
    const detail = label || (queue.length === 1 ? queue[0].title : plural(queue.length, 'song'));
    toast(hadCurrent ? (next ? 'Playing next' : 'Added to queue') : 'Playing now', 'success', detail);
  };

  const [shufflingAll, setShufflingAll] = useState(false);
  // A big library is thousands of songs: start at once with a few hundred from all over it.
  const shuffleAll = async () => {
    if (shufflingAll) return;
    setShufflingAll(true);
    const before = usePlayer.getState();
    try {
      const first = searching || searchPending || !songs.length ? await api.media.songsPage(0, 50) : { items: songs.slice(0, 50), total: songTotal };
      const pages = shuffled(Array.from({ length: Math.ceil(first.total / 50) }, (_, i) => i)).slice(0, 10);
      const found = await Promise.all(pages.map(page => page === 0 ? first.items : api.media.songsPage(page * 50, 50).then(p => p.items).catch(() => [])));
      const all = uniqueById(found.flat());
      if (!all.length) throw new Error('no_songs');
      // Something else was picked while the songs were on their way: that wins.
      const now = usePlayer.getState();
      if (now.current?.id !== before.current?.id && now.queue !== before.queue) return;
      playShuffledQueue(shuffled(all).map(s => toTrack(s, s.posterUrl || s.thumbUrl)));
      toast('Shuffling your library', 'success', all.length < first.total ? `${all.length} songs picked from ${first.total}` : plural(all.length, 'song'));
    } catch { toast('Could not shuffle your music', 'error', 'Please try again in a moment.'); }
    finally { setShufflingAll(false); }
  };

  if (loading) return <MediaPageSkeleton title="Music" icon={<Icon.Music size={22} />} />;

  if (loadFailed) return (
    <div className="card p-6" role="alert">
      <h1 className="section-title">Could not load your music</h1>
      <p className="muted my-3">The server may be busy or restarting. Please try again in a moment.</p>
      <button className="btn-primary" onClick={() => { setLoading(true); setLoadFailed(false); setLoadAttempt(n => n + 1); }}>Try again</button>
    </div>
  );

  // The search was cleared but the lists still hold its results: they are not the library.
  const libraryPending = !searching && listPending;
  const waiting = searchFailed
    ? <EmptyState icon={<Icon.Warning size={26} />} title={searching ? 'Could not search' : 'Could not load your music'} subtitle="Please try again in a moment."
      action={<button type="button" className="btn-primary" onClick={() => setSearchAttempt(n => n + 1)}>Try again</button>} />
    : <div className="py-20 grid place-items-center text-brand-400" role="status" aria-label={searching ? 'Searching' : 'Loading music'}><Spinner /></div>;
  // A search also lists what came along with the artist, which the server's totals leave out.
  const shown = (total: number, loaded: MediaItem[], listed: MediaItem[]) =>
    !searching ? total : searchPending ? listed.length : Math.max(listed.length, total + listed.length - loaded.length);
  const anyContent = albums.length || artists.length || songs.length;

  return (
    <div className="animate-fade-in">
      <PageHeader
        title="Music"
        subtitle={anyContent ? `${plural(shown(songTotal, songs, filteredSongs), 'song')} · ${plural(shown(albumTotal, albums, filteredAlbums), 'album')} · ${plural(shown(artistTotal, artists, filteredArtists), 'artist')}` : 'Your private music library'}
        icon={<NavIcon.Music size={26} />}
        actions={
            <div className="flex items-center gap-2">
              {player.queue.length > 0 && (
                <button aria-label="Open queue" className="btn-secondary" onClick={() => setShowQueue(true)}>
                  <Icon.List size={16} /> <span className="hidden sm:inline">Queue</span>
                </button>
              )}
              {songs.length > 0 && (
              <button aria-label="Shuffle all songs" className="btn-secondary" onClick={shuffleAll} disabled={shufflingAll}>
                {shufflingAll ? <Spinner size={16} /> : <Icon.Shuffle size={16} />} Shuffle
              </button>
              )}
              <Link to="/requests?mode=music" className="btn-primary gap-2 whitespace-nowrap">
                <Icon.Plus size={16} /> <span className="hidden sm:inline">Request more</span><span className="sm:hidden">Request</span>
              </Link>
            </div>
        }
      />

      {!anyContent && !searching && !searchPending ? (
        <EmptyState
          icon={<Icon.Music size={30} />} art="emptyMusic"
          title={configured ? 'No music yet' : 'Music library not configured'}
          subtitle={configured ? 'Add music to your library and it will appear here.' : 'An administrator can connect the media server under Integrations.'}
        />
      ) : (
        <>
          <MediaToolbar query={query} onQuery={setQuery} placeholder="Search songs, artists, albums…" />

          {searching ? (
            /* ---- Unified search results ---- */
            <div className="space-y-8">
              {filteredArtists.length > 0 && (
                <div>
                  <h2 className="section-title mb-3">Artists</h2>
                  <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-4">
                    {filteredArtists.slice(0, visibleCount).map(a => <ArtistCard key={a.id} item={a} onClick={() => setOpenArtistItem(a)} />)}
                  </div>
                </div>
              )}
              {filteredAlbums.length > 0 && (
                <div>
                  <h2 className="section-title mb-3">Albums</h2>
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
                    {filteredAlbums.slice(0, visibleCount).map(a => <AlbumCard key={a.id} album={a} onClick={() => setOpenAlbum(a)} />)}
                  </div>
                </div>
              )}
              {filteredSongs.length > 0 && (
                <div>
                  <h2 className="section-title mb-3">Songs</h2>
                  <div className="card p-2 sm:p-3 space-y-0.5">
                    {filteredSongs.slice(0, visibleCount).map((s, i) => (
                      <SongRow
                        key={s.id}
                        song={s}
                        index={i}
                        showArt
                        onPlay={() => playSong(s, filteredSongs)}
                        onPlayNext={() => queueSongs([s], true)}
                        onAddQueue={() => queueSongs([s], false)}
                        isCurrent={player.current?.id === s.id}
                        isPlaying={player.playing}
                        isFav={favIds.has(s.id)}
                        onToggleFav={() => toggleFav(s)}
                      />
                    ))}
                  </div>
                </div>
              )}
              {!filteredArtists.length && !filteredAlbums.length && !filteredSongs.length && (
                searchPending ? waiting
                : <EmptyState icon={<Icon.Search size={26} />} title="No matches" subtitle={`Nothing found for “${typed}”.`} />
              )}
            </div>
          ) : (
            <>
              {/* Continue listening */}
              {resume.length > 0 && (
                <div className="mb-8">
                  <SectionHead title="Continue listening" />
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {resume.slice(0, 6).map(s => {
                      const isCur = player.current?.id === s.id;
                      return (
                        <button
                          key={s.id}
                          onClick={() => playSong(s, resume)}
                          className={cx('group flex items-center gap-3 rounded-2xl overflow-hidden pr-3 text-left transition-colors card', isCur ? '!border-brand-500' : 'card-hover')}
                        >
                          <div className="w-14 h-14 shrink-0 overflow-hidden">
                            <CoverArt src={s.posterUrl || s.thumbUrl} title={s.album || s.name} textClass="text-lg" iconSize={18} sizes="56px" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className={cx('text-sm font-semibold truncate', isCur ? 'text-brand-400' : 'text-white')}>{s.name}</p>
                            <p className="text-xs muted truncate">{s.albumArtist || s.album}</p>
                          </div>
                          {isCur && player.playing ? <EqBars /> : <Icon.Play size={18} className="text-slate-500 group-hover:text-white shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Made for you — shuffle-based mixes */}
              {mixes.length > 0 && (
                <div className="mb-8">
                  <SectionHead title="Made for you" subtitle="Mixes from your library" />
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 sm:gap-4">
                    {mixes.map(m => (
                      <MixCard
                        key={m.name}
                        name={m.name}
                        art={m.art}
                        count={m.tracks.length}
                        isPlaying={player.playing && player.current?.subtitle === m.name}
                        onPlay={() => playMix(m.name, m.tracks)}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Recently added rail — only when the server gives us a real
                  "date added" ordering. Without it the fallback rail was just the
                  album list, duplicating the "Albums" tab grid directly below. */}
              {hasRealRecent && recentlyAdded.length > 0 && (
                <div className="mb-8">
                  <SectionHead title="Recently added" />
                  <div className="flex gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
                    {recentlyAdded.map((a, i) => (
                      <div key={a.id} className="snap-start shrink-0 w-32 sm:w-40">
                        <PriorityImages when={i < 8}><AlbumCard album={a} onClick={() => setOpenAlbum(a)} /></PriorityImages>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* The whole library, by tab */}
              <SectionHead title="All music" className="mb-3"
                count={tab === 'albums' ? plural(albumTotal, 'album') : tab === 'artists' ? plural(artistTotal, 'artist') : tab === 'songs' ? plural(songTotal, 'song') : plural(favIds.size, 'liked song')} />
              <div className="flex items-center gap-1 sm:gap-2 mb-5 overflow-x-auto py-2 -mt-2 -mb-1 -mx-2 px-2 scroll-px-2">
                <TabButton active={tab === 'albums'} onClick={() => setTab('albums')} icon={<Icon.Grid size={16} />} label="Albums" />
                <TabButton active={tab === 'artists'} onClick={() => setTab('artists')} icon={<Icon.Music size={16} />} label="Artists" />
                <TabButton active={tab === 'songs'} onClick={() => setTab('songs')} icon={<Icon.List size={16} />} label="Songs" />
                <TabButton active={tab === 'playlists'} onClick={() => setTab('playlists')} icon={<Icon.Heart size={16} filled={tab === 'playlists'} />} label="Liked" />
              </div>

              {libraryPending && waiting}

              {/* Albums */}
              {tab === 'albums' && !libraryPending && (
                albums.length === 0 ? (
                  <EmptyState icon={<Icon.Grid size={26} />} title="No albums" subtitle="Albums in your library will show here." />
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-4">
                    {albums.slice(0, visibleCount).map(a => <AlbumCard key={a.id} album={a} onClick={() => setOpenAlbum(a)} />)}
                  </div>
                )
              )}

              {/* Artists */}
              {tab === 'artists' && !libraryPending && (
                artists.length === 0 ? (
                  <EmptyState icon={<Icon.Music size={26} />} title="No artists" subtitle="Artists in your library will show here." />
                ) : (
                  <div className="grid grid-cols-3 sm:grid-cols-4 lg:grid-cols-6 gap-4">
                    {artists.slice(0, visibleCount).map(a => <ArtistCard key={a.id} item={a} onClick={() => setOpenArtistItem(a)} />)}
                  </div>
                )
              )}

              {/* Songs */}
              {tab === 'songs' && !libraryPending && (
                <div className="card p-2 sm:p-3">
                  {songs.length === 0 ? (
                    <EmptyState icon={<Icon.List size={24} />} title="No songs" subtitle="Songs in your library will show here." />
                  ) : (
                    <div className="space-y-0.5">
                      {songs.slice(0, visibleCount).map((s, i) => (
                        <SongRow
                          key={s.id}
                          song={s}
                          index={i}
                          showArt
                          onPlay={() => playSong(s, songs)}
                          onPlayNext={() => queueSongs([s], true)}
                          onAddQueue={() => queueSongs([s], false)}
                          isCurrent={player.current?.id === s.id}
                          isPlaying={player.playing}
                          isFav={favIds.has(s.id)}
                          onToggleFav={() => toggleFav(s)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Liked / Playlists */}
              {tab === 'playlists' && (
                <div>
                  <div className="card p-5 sm:p-6 mb-5 flex flex-col sm:flex-row items-center text-center sm:text-left gap-5">
                    <div className="w-24 h-24 rounded-xl grid place-items-center bg-brand-500 text-ink-950 shrink-0">
                      <Icon.Heart size={40} filled />
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-semibold muted">Playlist</p>
                      <h2 className="text-2xl font-bold text-white">Liked Songs</h2>
                      <p className="text-sm muted mt-1">{user?.displayName || 'You'} · {plural(likedSongs.length, 'song')}</p>
                      {likedSongs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 mt-3 justify-center sm:justify-start">
                          <button
                            className="btn-primary"
                            onClick={() => player.playQueue(likedSongs.map(s => toTrack(s, s.posterUrl || s.thumbUrl)), 0)}
                          >
                            <Icon.Play size={16} /> Play
                          </button>
                          <button
                            className="btn-secondary"
                            onClick={() => playShuffledQueue(shuffled(likedSongs).map(s => toTrack(s, s.posterUrl || s.thumbUrl)))}
                          >
                            <Icon.Shuffle size={16} /> Shuffle
                          </button>
                          <button className="btn-secondary" onClick={() => queueSongs(likedSongs, true, `Liked Songs · ${plural(likedSongs.length, 'song')}`)}>
                            <Icon.Next size={16} /> Play next
                          </button>
                          <button className="btn-secondary" onClick={() => queueSongs(likedSongs, false, `Liked Songs · ${plural(likedSongs.length, 'song')}`)}>
                            <Icon.Plus size={16} /> Add to queue
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  {likedSongs.length === 0 ? (
                    likes === 'failed'
                      ? <EmptyState icon={<Icon.Warning size={26} />} title="Could not load your liked songs" subtitle="They are safe. Please try again in a moment."
                        action={<button type="button" className="btn-primary" onClick={() => setLikesAttempt(n => n + 1)}>Try again</button>} />
                      : likes === 'loading' || likedPending > 0
                        ? <div className="py-20 grid place-items-center text-brand-400" role="status" aria-label="Loading liked songs"><Spinner /></div>
                        : <EmptyState icon={<Icon.Heart size={26} />} title="No liked songs yet" subtitle="Tap the heart on any song to save it here." />
                  ) : (
                    <div className="card p-2 sm:p-3 space-y-0.5">
                      {likedSongs.slice(0, visibleCount).map((s, i) => (
                        <SongRow
                          key={s.id}
                          song={s}
                          index={i}
                          showArt
                          onPlay={() => player.playQueue(likedSongs.map(t => toTrack(t, t.posterUrl || t.thumbUrl)), i)}
                          onPlayNext={() => queueSongs([s], true)}
                          onAddQueue={() => queueSongs([s], false)}
                          isCurrent={player.current?.id === s.id}
                          isPlaying={player.playing}
                          isFav={favIds.has(s.id)}
                          onToggleFav={() => toggleFav(s)}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {loadedCount < visibleTotal && !listPending && (
            <button ref={loadMoreRef} type="button" onClick={loadMore} disabled={loadingMore}
              className="btn-secondary mx-auto mt-6">
              {loadingMore ? 'Loading…' : moreFailed ? 'Could not load more. Try again' : 'Show more'}
            </button>
          )}
        </>
      )}

      {openAlbum && (
        <AlbumModal
          album={openAlbum}
          onClose={() => { setOpenAlbum(null); setOpenArtistItem(albumFrom); setAlbumFrom(null); }}
          favIds={favIds}
          onToggleFav={toggleFav}
          onOpenArtist={openArtistById}
        />
      )}

      {openArtistItem && (
        <ArtistModal
          artist={openArtistItem}
          albums={albums}
          songs={songs}
          favIds={favIds}
          onToggleFav={toggleFav}
          onOpenAlbum={(a) => { setAlbumFrom(openArtistItem); setOpenArtistItem(null); setOpenAlbum(a); }}
          onClose={() => setOpenArtistItem(null)}
        />
      )}

      {showQueue && <QueueModal onClose={() => setShowQueue(false)} />}
    </div>
  );
}
