import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { reloadOnceForChunkError } from '../components/ErrorBoundary';
import { cx, formatBytes, formatDate } from '../lib/utils';
import { textOn } from '../lib/tones';
import { toast, useAuth } from '../lib/store';
import { Badge, ConfirmModal, EmptyState, Modal, PageLoader, Spinner } from '../components/ui';
import { needsPhotoPreview, photoUploadFailureReason, photoUploadSummary } from '../lib/photo-upload';
import type { NativePhoto, PhotoAlbum, PhotoAlbumShare, SharedPhotoAlbum } from '../lib/model';
import { flattenMemories, OnThisDay, useMemories } from '../components/OnThisDay';
import { PhotoStage } from '../components/PhotoStage';
import { onBackLayerEntry, useBackToClose } from '../lib/back-close';
import { ownsDialogKey } from '../lib/dialog-stack';
import { FacesBanner, IndexingLine, PeopleView, PhotoSearchBox, PhotoSearchResults, usePhotoAiStatus } from '../components/PhotoAi';

import { currentLocale } from '../lib/i18n';
type GeoPoint = { path: string; lat: number; lon: number; takenAt: string | null; width?: number | null; height?: number | null; size?: number; camera?: string | null; favorite?: boolean };

// Coarse location cell (~50m) so a marker opens everything taken nearby.
function cellKey(p: { lat: number; lon: number }) {
  return `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
}

// Older servers send bare coordinates; default the rest so the lightbox is happy.
function geoToPhoto(p: GeoPoint): NativePhoto {
  return { path: p.path, takenAt: p.takenAt, width: p.width ?? null, height: p.height ?? null, size: p.size ?? 0, camera: p.camera ?? null, lat: p.lat, lon: p.lon, favorite: !!p.favorite };
}

const PAGE = 200;
// BMP is left out: the server cannot decode it and rejects the upload. HEIC/HEIF
// (iPhone photos) are decoded server-side by a fallback decoder; browsers report
// no MIME type for them on some platforms, hence the extensions too.
const ACCEPT = 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/tiff,image/heic,image/heif,.heic,.heif';

function fileName(p: string) {
  return p.split('/').pop() || p;
}

const isVideo = (item: NativePhoto) => item.kind === 'video';

function formatDuration(sec?: number | null) {
  if (!sec || !Number.isFinite(sec)) return '';
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function monthLabel(iso: string | null): string {
  if (!iso) return 'Undated';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'Undated';
  return d.toLocaleDateString(currentLocale(), { month: 'long', year: 'numeric' });
}

function monthKey(iso: string | null): string {
  if (!iso) return 'undated';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'undated';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function groupByMonth(items: NativePhoto[]) {
  const map = new Map<string, { key: string; label: string; items: NativePhoto[] }>();
  for (const item of items) {
    const key = monthKey(item.takenAt);
    let g = map.get(key);
    if (!g) { g = { key, label: monthLabel(item.takenAt), items: [] }; map.set(key, g); }
    g.items.push(item);
  }
  return Array.from(map.values());
}

function download(path: string, urlFor: (photoPath: string) => string = api.photos.native.fileUrl) {
  const a = document.createElement('a');
  a.href = urlFor(path);
  a.download = fileName(path);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function downloadMany(paths: string[]) {
  for (const p of paths) {
    download(p, /\.(mp4|mov|m4v|webm|3gp)$/i.test(p) ? api.photos.native.videoUrl : undefined);
    await new Promise(r => setTimeout(r, 300));
  }
}

function useLongPress(onLong: () => void, ms = 420) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fired = useRef(false);
  const clear = () => { if (timer.current) { clearTimeout(timer.current); timer.current = null; } };
  return {
    fired,
    handlers: {
      onTouchStart: () => { fired.current = false; clear(); timer.current = setTimeout(() => { fired.current = true; onLong(); }, ms); },
      onTouchMove: clear,
      onTouchEnd: clear,
      onTouchCancel: clear,
    },
  };
}

const Tile = React.memo(function Tile({ item, selected, selecting, onOpen, onToggle, readOnly = false, thumbUrl = api.photos.native.thumbUrl }: {
  item: NativePhoto; selected: boolean; selecting: boolean; onOpen: (path: string) => void; onToggle: (path: string) => void;
  readOnly?: boolean; thumbUrl?: (photoPath: string, version?: string | null) => string;
}) {
  const [failed, setFailed] = useState(false);
  const lp = useLongPress(() => onToggle(item.path));
  return (
    <button
      {...(readOnly ? {} : lp.handlers)}
      onClick={() => { if (!readOnly && lp.fired.current) return; !readOnly && selecting ? onToggle(item.path) : onOpen(item.path); }}
      onContextMenu={e => { if (lp.fired.current) e.preventDefault(); }}
      className={cx('group relative aspect-square overflow-hidden rounded-sm bg-ink-700 focus-visible:z-[5]', selected && 'ring-2 ring-brand-500')}
    >
      {failed ? (
        <div className="grid h-full w-full place-items-center text-slate-500"><Icon.Image size={24} /></div>
      ) : (
        <img
          // Thumbs are browser-cached for a day; the size tag keeps a re-used path from showing the old picture.
          src={isVideo(item) ? api.photos.native.videoThumbUrl(item.path, api.photos.native.version(item)) : thumbUrl(item.path, api.photos.native.version(item))}
          loading="lazy"
          alt={fileName(item.path)}
          onError={() => setFailed(true)}
          className={cx('h-full w-full object-cover transition duration-300', !selecting && 'group-hover:scale-105', selected && 'scale-90 rounded-sm')}
        />
      )}
      {!readOnly && <span
        onClick={e => { e.stopPropagation(); if (!lp.fired.current) onToggle(item.path); }}
        className={cx(
          'absolute left-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full border-2 transition',
          'opacity-100 sm:opacity-0 sm:group-hover:opacity-100',
          selected ? 'border-brand-400 bg-brand-500 text-ink-950' : 'border-white bg-ink-950/50 text-transparent',
          selecting && '!opacity-100'
        )}
        title={selected ? 'Deselect' : 'Select'}
      >
        <Icon.Check size={14} />
      </span>}
      {item.favorite && !selected && <span className="absolute right-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full bg-ink-950 text-brand-400"><Icon.Heart size={14} filled /></span>}
      {isVideo(item) && <span className="pointer-events-none absolute bottom-1 right-1 flex items-center gap-0.5 rounded bg-ink-950 px-1 py-0.5 text-[11px] font-semibold tabular-nums text-white"><Icon.Play size={10} />{formatDuration(item.duration)}</span>}
    </button>
  );
});

function Lightbox({ items, index, onClose, onBack = onClose, onNav, onDelete, onFavorite, fileUrl = api.photos.native.fileUrl, thumbUrl = api.photos.native.thumbUrl }: {
  items: NativePhoto[]; index: number; onClose: () => void; onBack?: () => void; onNav: (d: number) => void;
  onDelete?: (p: NativePhoto) => void; onFavorite?: (p: NativePhoto) => void;
  fileUrl?: (photoPath: string) => string; thumbUrl?: (photoPath: string, version?: string | null) => string;
}) {
  const [info, setInfo] = useState(false);
  const item = items[index];
  const closeRef = useRef<HTMLButtonElement>(null);
  useBackToClose(true, onBack);
  // A modal dialog: focus moves into it and returns to the photo grid afterwards.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => { before?.focus?.(); };
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      // The delete question on top of the photo handles its own keys.
      if (!ownsDialogKey(null, e)) return;
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowLeft') onNav(-1);
      if (e.key === 'ArrowRight') onNav(1);
      if (e.key.toLowerCase() === 'i') setInfo(v => !v);
    };
    window.addEventListener('keydown', h);
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', h); document.body.style.overflow = ''; };
  }, [onClose, onNav]);
  if (!item) return null;
  return (
    <div className="fixed inset-0 z-[120] flex bg-ink-950/95 animate-fade-in" role="dialog" aria-modal="true" aria-label={`Photo: ${fileName(item.path)}`}>
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div className="absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-2 top-fade px-3 py-2">
          <button ref={closeRef} className="icon-btn h-11 w-11 text-white hover:bg-white/10" onClick={onClose} title="Close" aria-label="Close photo"><Icon.Close size={22} /></button>
          <div className="min-w-0 flex-1 text-center">
            <p className="truncate text-sm font-medium text-white">{fileName(item.path)}</p>
            <p className="text-xs text-slate-300">{formatDate(item.takenAt)}</p>
          </div>
          <div className="flex items-center gap-1">
            {onFavorite && !isVideo(item) && <button className={cx('icon-btn h-11 w-11 hover:bg-white/10', item.favorite ? 'text-brand-400' : 'text-white')} onClick={() => onFavorite(item)} title={item.favorite ? 'Remove from favourites' : 'Add to favourites'}><Icon.Heart size={19} filled={item.favorite} /></button>}
            <button className={cx('icon-btn h-11 w-11', info ? 'control-on bg-ink-950/75 hover:bg-ink-950' : 'text-white hover:bg-white/10')} onClick={() => setInfo(v => !v)} title="Info"><Icon.Info size={19} /></button>
            <button className="icon-btn h-11 w-11 text-white hover:bg-white/10" onClick={() => download(item.path, isVideo(item) ? api.photos.native.videoUrl : fileUrl)} title="Download"><Icon.Download size={19} /></button>
            {onDelete && <button className="icon-btn h-11 w-11 text-white hover:bg-accent-red/20 hover:text-accent-red" onClick={() => onDelete(item)} title="Delete"><Icon.Trash size={19} /></button>}
          </div>
        </div>
        <PhotoStage items={items} index={index} onNav={onNav} onClose={onClose}
          srcFor={p => needsPhotoPreview(p.path) ? `${fileUrl(p.path)}&preview=1` : fileUrl(p.path)}
          thumbFor={p => (isVideo(p) ? api.photos.native.videoThumbUrl : thumbUrl)(p.path, api.photos.native.version(p))}
          videoSrcFor={p => api.photos.native.videoUrl(p.path)} />
        {index > 0 && <button className="absolute left-3 top-1/2 grid h-12 w-12 -translate-y-1/2 place-items-center rounded-xl bg-ink-950/75 text-white hover:bg-ink-700" onClick={() => onNav(-1)} title="Previous"><Icon.ChevronLeft size={25} /></button>}
        {index < items.length - 1 && <button className="absolute right-3 top-1/2 grid h-12 w-12 -translate-y-1/2 place-items-center rounded-xl bg-ink-950/75 text-white hover:bg-ink-700" onClick={() => onNav(1)} title="Next"><Icon.ChevronRight size={25} /></button>}
      </div>
      {info && (
        <aside className="absolute inset-x-0 bottom-0 max-h-[70vh] overflow-y-auto rounded-t-2xl border-t border-ink-600 bg-ink-850 p-5 md:static md:max-h-none md:w-80 md:rounded-none md:border-l md:border-t-0">
          <h3 className="mb-4 text-lg font-bold text-white">Details</h3>
          <dl className="space-y-4 text-sm">
            <Meta label="Filename" value={fileName(item.path)} />
            <Meta label="Date" value={formatDate(item.takenAt)} />
            {isVideo(item) ? <Meta label="Length" value={formatDuration(item.duration) || '-'} /> : <Meta label="Camera" value={item.camera || '-'} />}
            <Meta label="Dimensions" value={item.width && item.height ? `${item.width} x ${item.height}` : '-'} />
            <Meta label="Size" value={formatBytes(item.size)} />
          </dl>
          {(item.lat != null && item.lon != null) && (
            <a className="btn-secondary mt-5 w-full justify-center" href={`https://www.openstreetmap.org/?mlat=${item.lat}&mlon=${item.lon}#map=16/${item.lat}/${item.lon}`} target="_blank" rel="noreferrer">
              <Icon.Cloud size={16} /> View location
            </a>
          )}
        </aside>
      )}
    </div>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs font-semibold text-slate-400">{label}</dt>
      <dd className="mt-0.5 break-words text-slate-200">{value}</dd>
    </div>
  );
}

// ---- Places map ---------------------------------------------------------
// Leaflet brings its own green and yellow groups and white buttons; give them our colours.
const MAP_LOOK = '[&_.marker-cluster]:!bg-ink-950 [&_.marker-cluster>div]:!bg-brand-500 [&_.marker-cluster>div]:!text-ink-950 [&_.marker-cluster>div]:!font-bold '
  + '[&_.leaflet-bar]:!border-edge [&_.leaflet-bar_a]:!bg-ink-850 [&_.leaflet-bar_a]:!text-white [&_.leaflet-bar_a]:!border-ink-600 hover:[&_.leaflet-bar_a]:!bg-ink-700 '
  + '[&_.leaflet-control-attribution]:!bg-ink-950 [&_.leaflet-control-attribution]:!text-slate-300 [&_.leaflet-control-attribution_a]:!text-slate-200';

function PlacesMap({ onOpen }: { onOpen: (list: NativePhoto[], index: number) => void }) {
  const [points, setPoints] = useState<GeoPoint[] | null>(null);
  const [failed, setFailed] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<any>(null);
  const leafletRef = useRef<any>(null);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;

  useEffect(() => {
    let alive = true;
    Promise.all([api.photos.native.geo(), import('../lib/leaflet-map')])
      .then(([pts, leaflet]) => { leafletRef.current = leaflet.default; if (alive) setPoints(Array.isArray(pts) ? pts : []); })
      .catch((e: any) => { if (alive && !reloadOnceForChunkError(e)) { setFailed(true); setPoints([]); toast('Failed to load photo map', 'error', e?.message); } });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    const L = leafletRef.current;
    if (!L || !points || points.length === 0 || !containerRef.current) return;
    if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }

    const map = L.map(containerRef.current, { zoomControl: true, scrollWheelZoom: true, worldCopyJump: true });
    mapRef.current = map;

    // Tiles proxied through our own server so OSM never sees the viewer's IP.
    L.tileLayer('/tiles/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);

    const groups = new Map<string, GeoPoint[]>();
    for (const p of points) {
      const k = cellKey(p);
      const g = groups.get(k);
      if (g) g.push(p); else groups.set(k, [p]);
    }

    const cluster = L.markerClusterGroup({ showCoverageOnHover: false, maxClusterRadius: 55, spiderfyOnMaxZoom: true, chunkedLoading: true });
    const bounds = L.latLngBounds([]);
    for (const p of points) {
      const src = api.photos.native.thumbUrl(p.path, api.photos.native.version(p));
      const icon = L.divIcon({
        className: 'cb-geo-marker',
        html:
          `<div style="width:44px;height:44px;border-radius:6px;overflow:hidden;` +
          `border:2px solid #f3eadb;box-shadow:0 0 0 2px #13100e;background:#2a221d;">` +
          `<img src="${src}" loading="lazy" alt="" style="width:100%;height:100%;object-fit:cover;display:block;" /></div>`,
        iconSize: [48, 48], iconAnchor: [24, 24],
      });
      const marker = L.marker([p.lat, p.lon], { icon });
      marker.on('click', () => {
        const grp = groups.get(cellKey(p)) || [p];
        const idx = Math.max(0, grp.findIndex(q => q.path === p.path));
        onOpenRef.current(grp.map(geoToPhoto), idx);
      });
      cluster.addLayer(marker);
      bounds.extend([p.lat, p.lon]);
    }
    map.addLayer(cluster);
    if (bounds.isValid()) map.fitBounds(bounds, { padding: [48, 48], maxZoom: 14 });
    else map.setView([20, 0], 2);

    const t = setTimeout(() => mapRef.current && mapRef.current.invalidateSize(), 120);
    const onResize = () => mapRef.current && mapRef.current.invalidateSize();
    window.addEventListener('resize', onResize);
    return () => { clearTimeout(t); window.removeEventListener('resize', onResize); map.remove(); mapRef.current = null; };
  }, [points]);

  if (points === null) return <div className="flex justify-center py-16"><Spinner size={26} /></div>;
  if (points.length === 0) {
    return (
      <EmptyState
        icon={<Icon.Cloud size={30} />}
        title={failed ? 'Couldn’t load the map' : 'No places yet'}
        subtitle={failed ? 'The map is unavailable right now. Try again later.' : 'Photos that carry GPS location data will appear on a map here.'}
      />
    );
  }
  const cells = new Set(points.map(cellKey)).size;
  return (
    <div className="relative isolate w-full overflow-hidden rounded-2xl border border-ink-600 bg-ink-900 animate-fade-in">
      <div className="pointer-events-none absolute left-14 top-3 z-[500] flex items-center gap-2 rounded border border-ink-600 bg-ink-950 px-3 py-1.5 text-xs font-semibold text-white">
        <Icon.Cloud size={14} className="text-brand-500" />
        {points.length.toLocaleString(currentLocale())} photos · {cells.toLocaleString(currentLocale())} place{cells === 1 ? '' : 's'}
      </div>
      <div ref={containerRef} className={cx('h-[70vh] min-h-[420px] w-full !bg-ink-900', MAP_LOOK)} style={{ touchAction: 'none' }} />
    </div>
  );
}

export default function NativePhotos() {
  const location = useLocation();
  const navigate = useNavigate();
  const linkedShareId = useMemo(() => new URLSearchParams(location.search).get('shared'), [location.search]);
  const openedLinkedShare = useRef<string | null>(null);
  const currentUser = useAuth(state => state.user);
  const [items, setItems] = useState<NativePhoto[]>([]);
  const [count, setCount] = useState(0);
  const [videoCount, setVideoCount] = useState(0);
  const ai = usePhotoAiStatus();
  const [query, setQuery] = useState(() => new URLSearchParams(location.search).get('q') || '');
  // ⌘K "Photos of …" lands here with ?q=.
  const urlQuery = useMemo(() => new URLSearchParams(location.search).get('q'), [location.search]);
  useEffect(() => { if (urlQuery != null) setQuery(urlQuery); }, [urlQuery]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [init, setInit] = useState(false);
  const [loading, setLoading] = useState(false);
  // A failed first page must not masquerade as an empty library ("Drop photos here").
  const [loadError, setLoadError] = useState<string | null>(null);
  const [moreFailed, setMoreFailed] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [uploading, setUploading] = useState<{ done: number; total: number; pct: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [lightbox, setLightbox] = useState<number | null>(null);
  useEffect(() => {
    const item = new URLSearchParams(location.search).get('item');
    if (!item) return;
    let active = true;
    api.photos.native.item(item).then(photo => { if (active) setMapLb({ items: [photo], index: 0 }); })
      .catch(() => { if (active) toast('Could not open that photo', 'error'); });
    return () => { active = false; };
  }, [location.search]);
  const [mapLb, setMapLb] = useState<{ items: NativePhoto[]; index: number } | null>(null);
  const [libraryRevision, setLibraryRevision] = useState(0);
  const memories = useMemories(true, libraryRevision);
  // Dashboard "On this day" tiles land here with ?memory=<path>: open the memories
  // in the lightbox at that photo, so the rest of the day pages along with it.
  const memoryParam = useMemo(() => new URLSearchParams(location.search).get('memory'), [location.search]);
  const openedMemory = useRef<string | null>(null);
  useEffect(() => {
    if (!memoryParam) openedMemory.current = null;
    if (!memoryParam || !memories || openedMemory.current === memoryParam) return;
    openedMemory.current = memoryParam;
    const list = flattenMemories(memories);
    const index = list.findIndex(photo => photo.path === memoryParam);
    if (index >= 0) setMapLb({ items: list, index });
    else api.photos.native.item(memoryParam).then(photo => setMapLb({ items: [photo], index: 0 })).catch(() => toast('Could not open that photo', 'error'));
  }, [memoryParam, memories]);
  const [tab, setTab] = useState<'timeline' | 'favorites' | 'albums' | 'places' | 'people'>(() => {
    const t = new URLSearchParams(location.search).get('tab');
    return t === 'albums' ? 'albums' : t === 'people' ? 'people' : 'timeline';
  });
  const [albums, setAlbums] = useState<PhotoAlbum[]>([]);
  const [sharedAlbums, setSharedAlbums] = useState<SharedPhotoAlbum[]>([]);
  const [activeAlbum, setActiveAlbum] = useState<PhotoAlbum | null>(null);
  const [activeSharedAlbum, setActiveSharedAlbum] = useState<SharedPhotoAlbum | null>(null);
  const [albumItems, setAlbumItems] = useState<NativePhoto[]>([]);
  const [favoriteItems, setFavoriteItems] = useState<NativePhoto[]>([]);
  const [collectionLoading, setCollectionLoading] = useState(false);
  const [createAlbumOpen, setCreateAlbumOpen] = useState(false);
  const [albumName, setAlbumName] = useState('');
  const [albumDescription, setAlbumDescription] = useState('');
  const [addToAlbumOpen, setAddToAlbumOpen] = useState(false);
  const [editAlbumOpen, setEditAlbumOpen] = useState(false);
  const [editAlbumName, setEditAlbumName] = useState('');
  const [editAlbumDescription, setEditAlbumDescription] = useState('');
  const [deleteAlbumOpen, setDeleteAlbumOpen] = useState(false);
  const [shareAlbumOpen, setShareAlbumOpen] = useState(false);
  const [albumShares, setAlbumShares] = useState<PhotoAlbumShare[]>([]);
  const [sharePeople, setSharePeople] = useState<{ id: number; username: string; displayName: string; avatarColor: string }[]>([]);
  const [shareRecipientId, setShareRecipientId] = useState<number | null>(null);
  const [sharingLoading, setSharingLoading] = useState(false);
  const [sharingSaving, setSharingSaving] = useState(false);
  const [albumShareToRevoke, setAlbumShareToRevoke] = useState<PhotoAlbumShare | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const sentinel = useRef<HTMLDivElement | null>(null);

  const selecting = selected.size > 0;

  const loadPage = useCallback(async (reset = false) => {
    if (loading) return;
    setLoading(true);
    try {
      const res = await api.photos.native.timeline(reset ? undefined : cursor || undefined, PAGE);
      setItems(prev => {
        if (reset) return res.items;
        // A photo uploaded meanwhile can already be on screen; showing it twice breaks the grid.
        const known = new Set(prev.map(item => item.path));
        return [...prev, ...res.items.filter(item => !known.has(item.path))];
      });
      setMoreFailed(false);
      setCursor(res.nextCursor);
      setLoadError(null);
    } catch (e: any) {
      if (reset) setLoadError(e?.message || 'network_error');
      else setMoreFailed(true);
      toast('Failed to load photos', 'error', e?.message);
    } finally {
      setLoading(false);
      setInit(true);
    }
  }, [cursor, loading]);

  const refresh = useCallback(async () => {
    setCursor(null);
    const status = await api.photos.native.status();
    setCount(status.count);
    setVideoCount(status.videos || 0);
    await loadPage(true);
  }, [loadPage]);

  const runScan = useCallback(async () => {
    setScanning(true);
    try {
      const res = await api.photos.native.scan();
      setCount(res.count);
      setLibraryRevision(v => v + 1);
      api.photos.native.status().then(s => setVideoCount(s.videos || 0)).catch(() => {});
      void ai.reload();
      setCursor(null);
      const page = await api.photos.native.timeline(undefined, PAGE);
      setItems(page.items);
      setMoreFailed(false);
      setCursor(page.nextCursor);
      setLoadError(null);
    } catch (e: any) {
      setLoadError(e?.message || 'network_error');
      toast('Scan failed', 'error', e?.message);
    } finally {
      // Also on failure: the very first load runs a scan, and leaving init
      // false there kept the page on its spinner forever.
      setInit(true);
      setScanning(false);
    }
  }, []);

  const loadAlbums = useCallback(async () => {
    try {
      const [owned, shared] = await Promise.all([
        api.photos.native.albums(), api.photos.native.sharedAlbums(),
      ]);
      setAlbums(owned.items || []);
      setSharedAlbums(shared.items || []);
    }
    catch (e: any) { toast('Could not load albums', 'error', e?.message); }
  }, []);

  const openAlbum = useCallback(async (album: PhotoAlbum) => {
    setCollectionLoading(true);
    setSelected(new Set());
    try {
      setAlbumItems((await api.photos.native.albumItems(album.id)).items || []);
      setActiveAlbum(album);
      setActiveSharedAlbum(null);
    } catch (e: any) { toast('Could not open album', 'error', e?.message); }
    finally { setCollectionLoading(false); }
  }, []);

  const openSharedAlbum = useCallback(async (album: SharedPhotoAlbum) => {
    setCollectionLoading(true);
    setSelected(new Set());
    try {
      setAlbumItems((await api.photos.native.sharedAlbumItems(album.shareId)).items || []);
      setActiveSharedAlbum(album);
      setActiveAlbum(null);
    } catch (e: any) { toast('Could not open shared album', 'error', e?.message); }
    finally { setCollectionLoading(false); }
  }, []);

  useEffect(() => {
    if (new URLSearchParams(location.search).get('tab') === 'albums') setTab('albums');
    if (!linkedShareId || openedLinkedShare.current === linkedShareId) return;
    const album = sharedAlbums.find(item => item.shareId === linkedShareId);
    if (!album) return;
    openedLinkedShare.current = linkedShareId;
    void openSharedAlbum(album);
  }, [linkedShareId, location.search, openSharedAlbum, sharedAlbums]);

  const openAlbumSharing = async () => {
    if (!activeAlbum) return;
    setShareAlbumOpen(true);
    setSharingLoading(true);
    try {
      const [sharesResult, peopleResult] = await Promise.all([
        api.photos.native.albumShares(activeAlbum.id), api.users(),
      ]);
      const shares = sharesResult.items || [];
      const alreadyShared = new Set(shares.map(share => share.recipient.id));
      const available = peopleResult.filter(person => person.id !== currentUser?.id && !alreadyShared.has(person.id));
      setAlbumShares(shares);
      setSharePeople(available);
      setShareRecipientId(available[0]?.id ?? null);
    } catch (e: any) {
      toast('Could not load album sharing', 'error', e?.message);
      setShareAlbumOpen(false);
    } finally { setSharingLoading(false); }
  };

  const shareActiveAlbum = async () => {
    if (!activeAlbum || !shareRecipientId) return;
    setSharingSaving(true);
    try {
      const share = await api.photos.native.shareAlbum(activeAlbum.id, shareRecipientId);
      setAlbumShares(old => [share, ...old]);
      const remaining = sharePeople.filter(person => person.id !== shareRecipientId);
      setSharePeople(remaining);
      setShareRecipientId(remaining[0]?.id ?? null);
      toast('Album shared privately', 'success', `${share.recipient.displayName} can view it from Photos.`);
    } catch (e: any) {
      toast('Could not share album', 'error', e?.message === 'album_already_shared_with_recipient'
        ? 'This album is already shared with that person.' : e?.message);
    } finally { setSharingSaving(false); }
  };

  const revokeActiveAlbumShare = async () => {
    if (!activeAlbum || !albumShareToRevoke) return;
    const revoked = albumShareToRevoke;
    try {
      await api.photos.native.revokeAlbumShare(activeAlbum.id, revoked.id);
      setAlbumShares(old => old.filter(share => share.id !== revoked.id));
      if (revoked.recipient.active) {
        const person = { id: revoked.recipient.id, username: revoked.recipient.username,
          displayName: revoked.recipient.displayName, avatarColor: revoked.recipient.avatarColor };
        setSharePeople(old => [...old, person].sort((a, b) => a.displayName.localeCompare(b.displayName)));
        setShareRecipientId(value => value ?? person.id);
      }
      setAlbumShareToRevoke(null);
      toast('Album access revoked', 'success');
    } catch (e: any) { toast('Could not revoke album access', 'error', e?.message); }
  };

  const createAlbum = async () => {
    if (!albumName.trim()) return;
    try {
      let album = await api.photos.native.createAlbum({ name: albumName.trim(), description: albumDescription.trim() });
      const paths = selectedItems.filter(item => !isVideo(item)).map(item => item.path);
      if (paths.length) {
        const added = await api.photos.native.addAlbumItems(album.id, paths);
        album = { ...album, itemCount: added.added, coverPath: paths[0] || null, coverVersion: api.photos.native.version(selectedItems[0]) };
      }
      setAlbums(prev => [album, ...prev]);
      setAlbumName(''); setAlbumDescription(''); setCreateAlbumOpen(false);
      if (paths.length) { setSelected(new Set()); setAddToAlbumOpen(false); }
      toast('Album created', 'success', paths.length ? `${paths.length} selected photo${paths.length === 1 ? '' : 's'} added to ${album.name}.` : album.name);
    } catch (e: any) { toast('Could not create album', 'error', e?.message); }
  };

  const applyFavorite = (paths: string[], favorite: boolean) => {
    const picked = new Set(paths);
    const update = (list: NativePhoto[]) => list.map(item => picked.has(item.path) ? { ...item, favorite } : item);
    setItems(update);
    setAlbumItems(update);
    setFavoriteItems(old => favorite
      ? update([...old, ...visibleItems.filter(item => picked.has(item.path) && !old.some(existing => existing.path === item.path))])
      : old.filter(item => !picked.has(item.path)));
    setMapLb(old => old ? { ...old, items: update(old.items) } : old);
  };

  const favoritePhoto = async (photo: NativePhoto) => {
    try {
      await api.photos.native.favorite(photo.path, !photo.favorite);
      applyFavorite([photo.path], !photo.favorite);
    } catch (e: any) { toast('Could not update favourites', 'error', e?.message); }
  };

  const saveAlbum = async () => {
    if (!activeAlbum || !editAlbumName.trim()) return;
    try {
      const updated = await api.photos.native.updateAlbum(activeAlbum.id, { name: editAlbumName.trim(), description: editAlbumDescription.trim() });
      setActiveAlbum(updated);
      setAlbums(old => old.map(album => album.id === updated.id ? updated : album));
      setEditAlbumOpen(false);
      toast('Album updated', 'success');
    } catch (e: any) { toast('Could not update album', 'error', e?.message); }
  };

  const setAlbumCover = async () => {
    if (!activeAlbum || selectedItems.length !== 1) return;
    try {
      const updated = await api.photos.native.updateAlbum(activeAlbum.id, { coverPath: selectedItems[0].path });
      setActiveAlbum(updated);
      setAlbums(old => old.map(album => album.id === updated.id ? updated : album));
      setSelected(new Set());
      toast('Album cover updated', 'success');
    } catch (e: any) { toast('Could not set album cover', 'error', e?.message); }
  };

  const favoriteSelection = async (favorite: boolean) => {
    const paths = selectedItems.filter(item => !isVideo(item)).map(item => item.path);
    if (!paths.length) { toast('Videos cannot be added', 'warning', 'Albums and favourites hold photos only.'); return; }
    try {
      await Promise.all(paths.map(photoPath => api.photos.native.favorite(photoPath, favorite)));
      applyFavorite(paths, favorite);
      setSelected(new Set());
      toast(favorite ? 'Added to favourites' : 'Removed from favourites', 'success');
    } catch (e: any) { toast('Could not update favourites', 'error', e?.message); }
  };

  const addSelectionToAlbum = async (album: PhotoAlbum) => {
    const paths = selectedItems.filter(item => !isVideo(item)).map(item => item.path);
    if (!paths.length) { toast('Videos cannot be added', 'warning', 'Albums and favourites hold photos only.'); return; }
    try {
      const result = await api.photos.native.addAlbumItems(album.id, paths);
      await loadAlbums();
      if (activeAlbum?.id === album.id) await openAlbum({ ...album, itemCount: album.itemCount + result.added });
      setSelected(new Set()); setAddToAlbumOpen(false);
      toast('Added to album', 'success', `${result.added} photo${result.added === 1 ? '' : 's'} added to ${album.name}.`);
    } catch (e: any) { toast('Could not add to album', 'error', e?.message); }
  };

  const removeSelectionFromAlbum = async () => {
    if (!activeAlbum || !selectedItems.length) return;
    try {
      await api.photos.native.removeAlbumItems(activeAlbum.id, selectedItems.map(item => item.path));
      const removed = new Set(selectedItems.map(item => item.path));
      setAlbumItems(old => old.filter(item => !removed.has(item.path)));
      setSelected(new Set());
      await loadAlbums();
      toast('Removed from album', 'success', 'The original photos were kept.');
    } catch (e: any) { toast('Could not update album', 'error', e?.message); }
  };

  const firstLoad = (alive: () => boolean = () => true) => api.photos.native.status()
    .then(async s => {
      if (!alive()) return;
      setCount(s.count);
      setVideoCount(s.videos || 0);
      if (s.count === 0 && !s.lastScan) await runScan();
      else await loadPage(true);
    })
    .catch((e: any) => { if (alive()) { setLoadError(e?.message || 'network_error'); setInit(true); } });
  useEffect(() => {
    let alive = true;
    void firstLoad(() => alive);
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => { void loadAlbums(); }, [loadAlbums]);

  useEffect(() => {
    if (tab !== 'favorites') return;
    let active = true;
    setCollectionLoading(true);
    api.photos.native.favorites().then(result => { if (active) setFavoriteItems(result.items || []); })
      .catch((e: any) => { if (active) toast('Could not load favourites', 'error', e?.message); })
      .finally(() => { if (active) setCollectionLoading(false); });
    return () => { active = false; };
  }, [tab]);

  useEffect(() => {
    if (!sentinel.current || !cursor || loading || moreFailed) return;
    const el = sentinel.current;
    const io = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting && cursor && !loading) loadPage(false);
    }, { rootMargin: '700px' });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, loadPage, moreFailed, tab]);

  // Paging in the viewer does not scroll the grid, so it asks for the next photos itself.
  useEffect(() => {
    if (tab === 'timeline' && lightbox != null && lightbox >= items.length - 10 && cursor && !loading && !moreFailed) void loadPage(false);
  }, [tab, lightbox, items.length, cursor, loading, loadPage, moreFailed]);

  const viewingAlbum = activeAlbum || activeSharedAlbum;
  const closeAlbum = () => { setActiveAlbum(null); setActiveSharedAlbum(null); setAlbumItems([]); setSelected(new Set()); };
  useBackToClose(tab === 'albums' && !!viewingAlbum && !query, closeAlbum);
  const visibleItems = tab === 'favorites' ? favoriteItems : tab === 'albums' && viewingAlbum ? albumItems : items;
  const groups = useMemo(() => groupByMonth(visibleItems), [visibleItems]);
  const selectedItems = visibleItems.filter(i => selected.has(i.path));

  const doUpload = async (files: File[]) => {
    const imgs = files.filter(f => /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff)$/i.test(f.name));
    if (imgs.length < files.length) {
      const skipped = files.length - imgs.length;
      toast(`${skipped} file${skipped === 1 ? ' was' : 's were'} not added`, 'warning', 'Only pictures can be added here. Put videos in Files, in the Photos folder.');
    }
    if (!imgs.length) return;
    if (uploading) { toast('Still uploading', 'warning', 'Wait until the first photos are in, then add these.'); return; }
    setUploading({ done: 0, total: imgs.length, pct: 0 });
    const created: NativePhoto[] = [];
    const failures: { name: string; reason: string }[] = [];
    try {
      for (let i = 0; i < imgs.length; i++) {
        // One bad file must not abort the rest or hide what already landed.
        try {
          const res = await api.photos.native.upload([imgs[i]], (_done, _total, pct) => setUploading({ done: i, total: imgs.length, pct }));
          created.push(...res.items);
        } catch (e: any) {
          if (e?.name === 'AbortError') throw e;
          failures.push({ name: imgs[i].name, reason: photoUploadFailureReason(e) });
        }
        setUploading({ done: i + 1, total: imgs.length, pct: 100 });
      }
    } catch {
      // Account switched mid-upload: nothing from the old session belongs on screen.
      created.length = 0; failures.length = 0;
    } finally {
      if (created.length) {
        setItems(prev => [...created, ...prev.filter(old => !created.some(item => item.path === old.path))].sort((a, b) => String(b.takenAt || '').localeCompare(String(a.takenAt || ''))));
        setCount(c => c + created.length);
        setLibraryRevision(v => v + 1);
      }
      if (created.length || failures.length) {
        const summary = photoUploadSummary(created.length, failures);
        toast(summary.title, summary.tone, summary.detail);
      }
      setUploading(null);
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const files = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    doUpload(files);
  };

  const removePaths = async (paths: string[]) => {
    if (!paths.length) return;
    try {
      await api.photos.native.remove(paths);
      setLibraryRevision(v => v + 1);
      setItems(prev => prev.filter(i => !paths.includes(i.path)));
      setAlbumItems(prev => prev.filter(i => !paths.includes(i.path)));
      setFavoriteItems(prev => prev.filter(i => !paths.includes(i.path)));
      const removedVideos = paths.filter(p => /\.(mp4|mov|m4v|webm|3gp)$/i.test(p)).length;
      setCount(c => Math.max(0, c - (paths.length - removedVideos)));
      setVideoCount(c => Math.max(0, c - removedVideos));
      setSelected(new Set());
      // The viewer goes on with the next photo; it closes when none is left.
      const left = visibleItems.filter(i => !paths.includes(i.path)).length;
      setLightbox(i => i == null || !left ? null : Math.min(i, left - 1));
      setMapLb(old => {
        const rest = old?.items.filter(i => !paths.includes(i.path)) || [];
        return old && rest.length ? { items: rest, index: Math.min(old.index, rest.length - 1) } : null;
      });
      void loadAlbums();
      toast('Moved to trash', 'success');
    } catch (e: any) {
      toast('Delete failed', 'error', e?.message);
    }
  };

  const toggle = useCallback((p: string) => setSelected(prev => {
    const next = new Set(prev);
    next.has(p) ? next.delete(p) : next.add(p);
    return next;
  }), []);
  // Stable, so selecting one photo redraws one tile and not the whole timeline.
  const visibleRef = useRef(visibleItems);
  visibleRef.current = visibleItems;
  const openTile = useCallback((p: string) => { const at = visibleRef.current.findIndex(i => i.path === p); if (at >= 0) setLightbox(at); }, []);
  const sharedId = activeSharedAlbum?.shareId;
  const tileThumb = useCallback((p: string, version?: string | null) => sharedId
    ? api.photos.native.sharedThumbUrl(sharedId, p, version) : api.photos.native.thumbUrl(p, version), [sharedId]);
  // Taking the last heart away in Favourites leaves the viewer without a photo.
  useEffect(() => { if (lightbox != null && lightbox >= visibleItems.length) setLightbox(visibleItems.length ? visibleItems.length - 1 : null); }, [lightbox, visibleItems.length]);

  const steppingBack = useRef(false);
  const leaveLinked = () => {
    steppingBack.current = false;
    setMapLb(null);
    // After a reload Back can land on the old viewer entry; that one is skipped by itself.
    if (onBackLayerEntry()) return;
    // Leaving ?item= behind makes the next search hit for this photo a no-op navigation.
    const params = new URLSearchParams(location.search);
    if (params.has('item') || params.has('memory')) { params.delete('item'); params.delete('memory'); navigate({ pathname: location.pathname, search: params.toString() }, { replace: true }); }
  };
  const closeLinked = () => {
    // Opened by a link: step back first, so Back does not open the same photo again. Once: a double tap must not leave Photos.
    if (/[?&](item|memory)=/.test(location.search) && onBackLayerEntry()) {
      if (!steppingBack.current) { steppingBack.current = true; window.history.back(); }
      return;
    }
    leaveLinked();
  };

  if (!init) return <PageLoader />;

  return (
    <div className="animate-fade-in">
      <input ref={fileInput} type="file" accept={ACCEPT} multiple className="hidden" onChange={e => { doUpload(e.target.files ? Array.from(e.target.files) : []); e.target.value = ''; }} />
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-[1.75rem] leading-tight font-bold text-white">Photos</h1>
          <p className="text-sm text-slate-400">{count.toLocaleString(currentLocale())} photo{count === 1 ? '' : 's'}{videoCount > 0 && <> · {videoCount.toLocaleString(currentLocale())} video{videoCount === 1 ? '' : 's'}</>}</p>
          <IndexingLine status={ai.status} />
        </div>
        <div className="flex items-center gap-2">
          {uploading && <span className="text-sm text-slate-400">{uploading.done} / {uploading.total} · {uploading.pct}%</span>}
          <button className="btn-primary" disabled={!!uploading} onClick={() => fileInput.current?.click()}><Icon.Upload size={16} /> Upload</button>
          <button className="icon-btn" onClick={runScan} disabled={scanning} title="Rescan">
            {scanning ? <Spinner size={16} /> : <Icon.Refresh size={17} />}
          </button>
        </div>
      </div>

      {ai.status?.configured && ai.status.search && tab !== 'places' && (
        <div className="mb-4"><PhotoSearchBox value={query} onChange={q => { setQuery(q); setSelected(new Set()); }} /></div>
      )}
      {!query && <FacesBanner status={ai.status} onChange={ai.setStatus} />}

      <div className="mb-5 flex flex-wrap gap-1.5">
        {([
          { key: 'timeline', label: 'Timeline', icon: <Icon.Photos size={15} /> },
          { key: 'favorites', label: 'Favourites', icon: <Icon.Heart size={15} /> },
          { key: 'albums', label: 'Albums', icon: <Icon.Folder size={15} /> },
          { key: 'places', label: 'Places', icon: <Icon.Cloud size={15} /> },
          ...(ai.status?.configured ? [{ key: 'people', label: 'People', icon: <Icon.Admin size={15} /> }] as const : []),
        ] as const).map(t => (
          <button
            key={t.key}
            onClick={() => { setTab(t.key); setQuery(''); setSelected(new Set()); setLightbox(null); if (t.key !== 'albums') { setActiveAlbum(null); setActiveSharedAlbum(null); } }}
            className={cx('tap flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-sm font-semibold transition-colors',
              tab === t.key && !query ? 'bg-white text-ink-950' : 'text-slate-300 hover:text-white hover:bg-ink-700')}
          >
            {t.icon}{t.label}
          </button>
        ))}
      </div>

      {query ? (
        <PhotoSearchResults query={query} status={ai.status} onOpen={(list, index) => setMapLb({ items: list, index })}
          onEnableSearch={() => { api.photos.native.aiSettings({ search: true }).then(ai.setStatus).catch((e: any) => toast('Could not turn on search', 'error', e?.message)); }} />
      ) : <>
      {tab === 'people' && <PeopleView status={ai.status} statusFailed={ai.failed} onRetryStatus={() => void ai.reload()} onStatus={ai.setStatus} onOpen={(list, index) => setMapLb({ items: list, index })} />}

      {tab === 'places' && <PlacesMap onOpen={(list, index) => setMapLb({ items: list, index })} />}

      {tab === 'albums' && !viewingAlbum && (
        <div className="animate-fade-in">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div><h2 className="text-xl font-bold text-white">Your albums</h2><p className="text-sm muted">Curate photos without moving or duplicating the originals.</p></div>
            <button className="btn-primary" onClick={() => setCreateAlbumOpen(true)}><Icon.Plus size={15} /> New album</button>
          </div>
          {collectionLoading ? <div className="grid place-items-center py-16"><Spinner /></div> : albums.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-edge p-6 text-center">
              <Icon.Folder size={28} className="mx-auto text-brand-500" />
              <p className="mt-2 text-sm font-semibold text-white">No albums of your own yet</p>
              <p className="mt-1 text-xs muted">Create one for a trip, event, or favourite collection.</p>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {albums.map(album => (
                <button key={album.id} onClick={() => void openAlbum(album)} className="card card-hover overflow-hidden text-left">
                  <div className="aspect-square bg-ink-700">
                    {album.coverPath ? <img src={api.photos.native.thumbUrl(album.coverPath, album.coverVersion)} alt="" className="h-full w-full object-cover" loading="lazy" />
                      : <div className="grid h-full place-items-center text-slate-600"><Icon.Photos size={36} /></div>}
                  </div>
                  <div className="p-3"><p className="truncate text-sm font-semibold text-white">{album.name}</p><p className="mt-0.5 text-xs muted">{album.itemCount} photo{album.itemCount === 1 ? '' : 's'}</p></div>
                </button>
              ))}
            </div>
          )}

          <section className="mt-8" aria-labelledby="shared-photo-albums-heading">
            <div className="mb-4 flex items-end justify-between gap-3">
              <div><h2 id="shared-photo-albums-heading" className="text-xl font-bold text-white">Shared with you</h2><p className="text-sm muted">Private, view-only albums from household members.</p></div>
              <span className="text-xs muted">{sharedAlbums.length}</span>
            </div>
            {sharedAlbums.length === 0 ? (
              <div className="rounded-2xl border border-ink-600 p-5 text-sm muted">No household member has shared a photo album with you.</div>
            ) : (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                {sharedAlbums.map(album => (
                  <button key={album.shareId} onClick={() => void openSharedAlbum(album)} className="card card-hover overflow-hidden text-left">
                    <div className="relative aspect-square bg-ink-700">
                      {album.coverPath ? <img src={api.photos.native.sharedThumbUrl(album.shareId, album.coverPath, album.coverVersion)} alt="" className="h-full w-full object-cover" loading="lazy" />
                        : <div className="grid h-full place-items-center text-slate-600"><Icon.Photos size={36} /></div>}
                      <span className="absolute right-0 top-0 rounded-bl-xl bg-ink-950 px-2 py-1 text-[11px] font-semibold text-white"><Icon.Eye size={11} className="mr-1 inline" /> View only</span>
                    </div>
                    <div className="p-3"><p className="truncate text-sm font-semibold text-white">{album.name}</p><p className="mt-0.5 truncate text-xs muted">{album.itemCount} photo{album.itemCount === 1 ? '' : 's'} · {album.owner.displayName}</p></div>
                  </button>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {tab === 'albums' && viewingAlbum && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-ink-600 bg-ink-850 p-4">
          <button className="icon-btn" onClick={closeAlbum} title="Back to albums"><Icon.ChevronLeft size={18} /></button>
          <div className={cx('flex-1 sm:min-w-0', activeAlbum ? 'min-w-[70%]' : 'min-w-0')}><h2 className="truncate text-xl font-bold text-white">{viewingAlbum.name}</h2>{viewingAlbum.description && <p className="truncate text-sm muted">{viewingAlbum.description}</p>}{activeSharedAlbum && <p className="truncate text-xs text-slate-300">Shared by {activeSharedAlbum.owner.displayName}</p>}</div>
          {activeSharedAlbum ? <Badge color="cyan"><Icon.Eye size={12} /> View only</Badge> : <>
            <button className="btn-secondary" onClick={() => void openAlbumSharing()}><Icon.Share size={15} /> Share</button>
            <button className="btn-secondary" onClick={() => { setEditAlbumName(activeAlbum!.name); setEditAlbumDescription(activeAlbum!.description); setEditAlbumOpen(true); }}><Icon.Edit size={15} /> Edit</button>
            <button className="btn-secondary" onClick={() => setDeleteAlbumOpen(true)}><Icon.Trash size={15} /> Delete album</button>
          </>}
        </div>
      )}

      {tab !== 'places' && tab !== 'people' && !activeSharedAlbum && (tab !== 'albums' || !!activeAlbum) && selecting && (
        <div className="sticky top-2 z-30 mb-4 flex flex-wrap items-center gap-1 rounded-2xl sm:gap-2 border border-ink-600 bg-ink-850 p-2 shadow-float">
          <span className="px-2 text-sm font-medium text-white">{selected.size} selected</span>
          <button className="btn-ghost !py-1.5" onClick={() => void favoriteSelection(!selectedItems.every(item => item.favorite))} title="Toggle favourite" aria-label={selectedItems.every(item => item.favorite) ? 'Unfavourite' : 'Favourite'}><Icon.Heart size={15} filled={selectedItems.every(item => item.favorite)} /> <span className="hidden sm:inline">{selectedItems.every(item => item.favorite) ? 'Unfavourite' : 'Favourite'}</span></button>
          <button className="btn-ghost !py-1.5" onClick={() => setAddToAlbumOpen(true)} title="Add to album" aria-label="Add to album"><Icon.Plus size={15} /> <span className="hidden sm:inline">Add to album</span></button>
          {activeAlbum && selectedItems.length === 1 && <button className="btn-ghost !py-1.5" onClick={() => void setAlbumCover()} title="Set cover" aria-label="Set cover"><Icon.Image size={15} /> <span className="hidden sm:inline">Set cover</span></button>}
          {activeAlbum && <button className="btn-ghost !py-1.5" onClick={() => void removeSelectionFromAlbum()}>Remove from album</button>}
          <button className="btn-ghost !py-1.5" onClick={() => downloadMany(selectedItems.map(i => i.path))} title="Download" aria-label="Download"><Icon.Download size={15} /> <span className="hidden sm:inline">Download</span></button>
          <button className="btn-danger !py-1.5" onClick={() => setConfirmDelete(selectedItems.map(i => i.path))} title="Delete" aria-label="Delete"><Icon.Trash size={15} /> <span className="hidden sm:inline">Delete</span></button>
          <button className="btn-ghost !py-1.5 ml-auto" onClick={() => setSelected(new Set())}>Cancel</button>
        </div>
      )}

      {tab === 'timeline' && !viewingAlbum && <OnThisDay memories={memories} className="mb-6" onOpen={(list, index) => setMapLb({ items: list, index })} />}

      {tab !== 'places' && tab !== 'people' && (tab !== 'albums' || !!viewingAlbum) && (
      <div
        onDragOver={activeSharedAlbum ? undefined : e => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={activeSharedAlbum ? undefined : () => setDragOver(false)}
        onDrop={activeSharedAlbum ? undefined : onDrop}
        className={cx('relative min-h-[22rem] rounded-2xl transition-all', dragOver && 'ring-2 ring-brand-500 ring-offset-2 ring-offset-ink-950 bg-ink-850')}
      >
        {dragOver && (
          <div className="absolute inset-0 z-20 grid place-items-center rounded-2xl bg-ink-950/80 pointer-events-none">
            <div className="text-center">
              <Icon.Upload size={38} className="mx-auto mb-2 text-brand-400" />
              <p className="font-semibold text-white">Drop photos here</p>
            </div>
          </div>
        )}

        {collectionLoading ? <div className="grid place-items-center py-16"><Spinner /></div> : tab === 'timeline' && !viewingAlbum && loadError && visibleItems.length === 0 ? (
          <div role="alert">
            <EmptyState icon={<Icon.Warning size={30} />} title="Couldn't load photos" subtitle="Check your connection and try again."
              action={<button className="btn-primary" disabled={loading || scanning} onClick={() => { void firstLoad(); }}><Icon.Refresh size={16} /> Retry</button>} />
          </div>
        ) : visibleItems.length === 0 ? (
          <EmptyState
            icon={tab === 'favorites' ? <Icon.Heart size={30} /> : <Icon.Photos size={30} />}
            title={tab === 'favorites' ? 'No favourite photos yet' : viewingAlbum ? 'This album is empty' : 'Drop photos here or tap Upload'}
            subtitle={tab === 'favorites' ? 'Select photos in the timeline and mark them as favourites.' : activeSharedAlbum ? 'The owner has not added any photos yet.' : activeAlbum ? 'Select photos from the timeline and add them to this album.' : undefined}
            action={tab === 'timeline' ? <button className="btn-primary" onClick={() => fileInput.current?.click()}><Icon.Upload size={16} /> Upload</button> : undefined}
          />
        ) : (
          <div className="space-y-7">
            {groups.map(g => (
              <section key={g.key} id={`native-month-${g.key}`}>
                <div className="sticky top-0 z-10 mb-2 bg-ink-950 py-2">
                  <h2 className="text-base font-bold text-white first-letter:uppercase">{g.label}</h2>
                </div>
                <div className="grid grid-cols-3 gap-1 sm:grid-cols-4 lg:grid-cols-6">
                  {g.items.map(item => {
                    return (
                      <Tile
                        key={item.path}
                        item={item}
                        selected={selected.has(item.path)}
                        selecting={selecting}
                        onOpen={openTile}
                        onToggle={toggle}
                        readOnly={!!activeSharedAlbum}
                        thumbUrl={tileThumb}
                      />
                    );
                  })}
                </div>
              </section>
            ))}
            {tab === 'timeline' && <div ref={sentinel} className="h-12" />}
            {tab === 'timeline' && moreFailed && !loading && <div className="flex flex-col items-center gap-2 py-6"><p className="text-sm muted">The next photos could not be loaded.</p><button className="btn-secondary" onClick={() => void loadPage(false)}><Icon.Refresh size={15} /> Try again</button></div>}
            {tab === 'timeline' && loading && <div className="flex justify-center py-6"><Spinner /></div>}
          </div>
        )}
      </div>
      )}
      </>}

      <ConfirmModal
        open={!!confirmDelete}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => confirmDelete && removePaths(confirmDelete)}
        title={`Delete ${confirmDelete?.length || 0} photo${confirmDelete?.length === 1 ? '' : 's'}`}
        message="Deleted photos are moved to Files trash."
        confirmLabel="Delete"
        danger
      />

      <Modal open={createAlbumOpen} onClose={() => setCreateAlbumOpen(false)} title="Create photo album" size="sm">
        <div className="space-y-4">
          <label className="block text-sm text-slate-300">Name<input className="input mt-1" autoFocus maxLength={100} value={albumName} onChange={event => setAlbumName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void createAlbum(); }} placeholder="Summer trip" /></label>
          <label className="block text-sm text-slate-300">Description <span className="muted">(optional)</span><textarea className="input mt-1 min-h-20 resize-y" maxLength={1000} value={albumDescription} onChange={event => setAlbumDescription(event.target.value)} /></label>
          <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={() => setCreateAlbumOpen(false)}>Cancel</button><button className="btn-primary" disabled={!albumName.trim()} onClick={() => void createAlbum()}>Create album</button></div>
        </div>
      </Modal>

      <Modal open={addToAlbumOpen} onClose={() => setAddToAlbumOpen(false)} title={`Add ${selected.size} photo${selected.size === 1 ? '' : 's'} to album`} size="sm">
        <div className="space-y-2">
          {albums.length ? albums.map(album => <button key={album.id} className="w-full rounded-xl border border-edge p-3 text-left transition-colors hover:bg-ink-700" onClick={() => void addSelectionToAlbum(album)}><span className="block text-sm font-medium text-white">{album.name}</span><span className="text-xs muted">{album.itemCount} photo{album.itemCount === 1 ? '' : 's'}</span></button>)
            : <EmptyState icon={<Icon.Folder size={26} />} title="No albums yet" action={<button className="btn-primary" onClick={() => { setAddToAlbumOpen(false); setCreateAlbumOpen(true); }}>Create album</button>} />}
        </div>
      </Modal>

      <Modal open={editAlbumOpen} onClose={() => setEditAlbumOpen(false)} title="Edit photo album" size="sm">
        <div className="space-y-4">
          <label className="block text-sm text-slate-300">Name<input className="input mt-1" autoFocus maxLength={100} value={editAlbumName} onChange={event => setEditAlbumName(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void saveAlbum(); }} /></label>
          <label className="block text-sm text-slate-300">Description <span className="muted">(optional)</span><textarea className="input mt-1 min-h-20 resize-y" maxLength={1000} value={editAlbumDescription} onChange={event => setEditAlbumDescription(event.target.value)} /></label>
          <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={() => setEditAlbumOpen(false)}>Cancel</button><button className="btn-primary" disabled={!editAlbumName.trim()} onClick={() => void saveAlbum()}>Save changes</button></div>
        </div>
      </Modal>

      <Modal open={shareAlbumOpen} onClose={() => { if (!sharingSaving) setShareAlbumOpen(false); }} title={`Share “${activeAlbum?.name || 'album'}”`} size="sm">
        {sharingLoading ? <div className="grid place-items-center py-12"><Spinner /></div> : <div className="space-y-5">
          <div className="rounded-xl border border-ink-600 bg-ink-900 p-3 text-sm text-slate-200">
            <div className="flex items-center gap-2 font-medium text-white"><Icon.Shield size={16} className="text-brand-500" /> Private and view-only</div>
            <p className="mt-1 text-xs text-slate-300">Only the household accounts you choose can open this album. They cannot add, remove, edit, or favourite its photos.</p>
          </div>

          <section aria-labelledby="album-access-heading">
            <h3 id="album-access-heading" className="mb-2 text-base font-bold text-white">People with access</h3>
            {albumShares.length === 0 ? <p className="rounded-xl border border-ink-600 p-3 text-sm muted">Only you can view this album right now.</p> : <div className="space-y-2">
              {albumShares.map(share => <div key={share.id} className="flex items-center gap-3 rounded-xl border border-ink-600 p-3">
                <span className={cx('grid h-9 w-9 shrink-0 place-items-center rounded-full text-sm font-semibold', textOn(share.recipient.avatarColor))} style={{ backgroundColor: share.recipient.avatarColor }}>{share.recipient.displayName.slice(0, 1).toUpperCase()}</span>
                <div className="min-w-0 flex-1"><p className="truncate text-sm font-medium text-white">{share.recipient.displayName}</p><p className="truncate text-xs muted">@{share.recipient.username}{share.recipient.active ? ' · View only' : ' · Account inactive'}</p></div>
                <button className="btn-ghost !px-2 !py-1.5 text-accent-red" onClick={() => setAlbumShareToRevoke(share)} aria-label={`Remove ${share.recipient.displayName}'s album access`}>Remove</button>
              </div>)}
            </div>}
          </section>

          <section aria-labelledby="share-album-person-heading">
            <h3 id="share-album-person-heading" className="mb-2 text-base font-bold text-white">Share with another person</h3>
            {sharePeople.length ? <div className="flex flex-col gap-2 sm:flex-row">
              <select className="input min-w-0 flex-1" value={shareRecipientId || ''} onChange={event => setShareRecipientId(Number(event.target.value))} aria-label="Household member">
                {sharePeople.map(person => <option key={person.id} value={person.id}>{person.displayName} (@{person.username})</option>)}
              </select>
              <button className="btn-primary shrink-0" disabled={!shareRecipientId || sharingSaving} onClick={() => void shareActiveAlbum()}>{sharingSaving ? <Spinner size={15} /> : <Icon.Share size={15} />} Share</button>
            </div> : <p className="rounded-xl border border-ink-600 p-3 text-sm muted">No other active household account is available to add.</p>}
          </section>
        </div>}
      </Modal>

      <ConfirmModal open={!!albumShareToRevoke} onClose={() => setAlbumShareToRevoke(null)} onConfirm={() => void revokeActiveAlbumShare()}
        title="Remove album access?" message={`${albumShareToRevoke?.recipient.displayName || 'This person'} will lose access immediately. Your album and photos stay unchanged.`}
        confirmLabel="Remove access" danger />

      <ConfirmModal open={deleteAlbumOpen} onClose={() => setDeleteAlbumOpen(false)} onConfirm={async () => {
        if (!activeAlbum) return;
        try {
          await api.photos.native.removeAlbum(activeAlbum.id);
          setAlbums(old => old.filter(album => album.id !== activeAlbum.id));
          setActiveAlbum(null); setAlbumItems([]); setSelected(new Set()); setDeleteAlbumOpen(false);
          toast('Album deleted', 'success', 'The original photos were kept.');
        } catch (e: any) { toast('Could not delete album', 'error', e?.message); }
      }} title="Delete album" message={`Delete “${activeAlbum?.name || ''}”? The photos themselves will remain in your library.`} confirmLabel="Delete album" danger />

      {lightbox != null && (
        <Lightbox
          items={visibleItems}
          index={lightbox}
          onClose={() => setLightbox(null)}
          onNav={d => setLightbox(i => i == null ? i : Math.min(Math.max(i + d, 0), visibleItems.length - 1))}
          onDelete={activeSharedAlbum ? undefined : p => setConfirmDelete([p.path])}
          onFavorite={activeSharedAlbum ? undefined : p => void favoritePhoto(p)}
          fileUrl={activeSharedAlbum ? photoPath => api.photos.native.sharedFileUrl(activeSharedAlbum.shareId, photoPath) : api.photos.native.fileUrl}
          thumbUrl={tileThumb}
        />
      )}

      {mapLb && (
        <Lightbox
          items={mapLb.items}
          index={mapLb.index}
          onClose={closeLinked}
          onBack={leaveLinked}
          onNav={d => setMapLb(m => m ? { ...m, index: Math.min(Math.max(m.index + d, 0), m.items.length - 1) } : m)}
          onDelete={p => setConfirmDelete([p.path])}
          onFavorite={p => void favoritePhoto(p)}
        />
      )}
    </div>
  );
}
