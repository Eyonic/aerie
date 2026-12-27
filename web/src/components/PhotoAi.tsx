// Photos content search ("strand", "dog", "verjaardagstaart") and People
// (face groups). Both are per account and backed by the server's self-hosted
// ML indexer; this file only renders state the server reports.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { toast } from '../lib/store';
import { ConfirmModal, EmptyState, Modal, Spinner } from './ui';
import { currentLocale, useLanguage } from '../lib/i18n';
import { useBackToClose } from '../lib/back-close';
import type { NativePhoto, PhotoAiStatus, PhotoPerson } from '../lib/model';

/** Server indexing state; polls quickly while indexing so progress moves. */
export function usePhotoAiStatus() {
  const [status, setStatus] = useState<PhotoAiStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const reload = useCallback(() => {
    setFailed(false);
    return api.photos.native.aiStatus().then(setStatus).catch(() => setFailed(true));
  }, []);
  useEffect(() => {
    let alive = true;
    let known = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      const next = await api.photos.native.aiStatus().catch(() => null);
      if (!alive) return;
      if (next) { setStatus(next); known = true; }
      setFailed(!next);
      timer = setTimeout(loop, !known ? 10_000 : next?.indexing && !next.paused ? 5_000 : 60_000);
    };
    void loop();
    return () => { alive = false; clearTimeout(timer); };
  }, []);
  return { status, setStatus, reload, failed };
}

export function searchPlaceholder(lang: string) {
  return lang === 'nl' ? 'Zoek: strand, hond, verjaardag…' : 'Search: beach, dog, birthday…';
}

export function PhotoSearchBox({ value, onChange, disabled }: { value: string; onChange: (q: string) => void; disabled?: boolean }) {
  const { lang } = useLanguage();
  const [draft, setDraft] = useState(value);
  // Only a value from outside replaces the text: our own (trimmed) query coming
  // back must not eat the space of "Emma " while the next word is being typed.
  const sent = useRef(value);
  useEffect(() => { if (value !== sent.current) { sent.current = value; setDraft(value); } }, [value]);
  const submit = useCallback((q: string) => { sent.current = q; onChange(q); }, [onChange]);
  // Typing settles for a moment before a query reaches the ML server.
  useEffect(() => {
    if (draft.trim() === value) return;
    const t = setTimeout(() => submit(draft.trim()), 450);
    return () => clearTimeout(t);
  }, [draft, value, submit]);
  return (
    <div className="relative w-full sm:max-w-md">
      <Icon.Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
      <input
        type="text"
        role="searchbox"
        enterKeyHint="search"
        className="input !pl-9 !pr-9"
        value={draft}
        disabled={disabled}
        placeholder={searchPlaceholder(lang)}
        aria-label={lang === 'nl' ? "Foto's doorzoeken" : 'Search photos'}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') submit(draft.trim()); if (e.key === 'Escape') { setDraft(''); submit(''); } }}
      />
      {draft && <button className="absolute right-1 top-1/2 grid h-9 w-9 -translate-y-1/2 place-items-center rounded-lg text-slate-400 hover:bg-ink-700 hover:text-white" onClick={() => { setDraft(''); submit(''); }} aria-label="Clear search"><Icon.Close size={14} /></button>}
    </div>
  );
}

/** "Indexing photos 1234/9393" while the background indexer works for this account. */
export function IndexingLine({ status }: { status: PhotoAiStatus | null }) {
  const { lang } = useLanguage();
  if (!status?.configured || !status.indexing || (!status.search && !status.faces)) return null;
  const n = (v: number) => v.toLocaleString(currentLocale());
  return (
    <p className="mt-0.5 flex items-center gap-1.5 text-xs text-slate-500" role="status">
      {status.paused ? <Icon.Warning size={12} /> : <Spinner size={11} />}
      {status.paused
        ? (lang === 'nl' ? 'Indexeren gepauzeerd (zoekdienst niet bereikbaar)' : 'Indexing paused (search service unreachable)')
        : `${lang === 'nl' ? "Foto's indexeren" : 'Indexing photos'} ${n(status.indexed)}/${n(status.total)}`}
    </p>
  );
}

/** One-time offer to turn on face grouping (default OFF for privacy). */
export function FacesBanner({ status, onChange }: { status: PhotoAiStatus | null; onChange: (s: PhotoAiStatus) => void }) {
  const [busy, setBusy] = useState(false);
  if (!status?.configured || status.faces || status.facesPromptDismissed) return null;
  const answer = async (faces: boolean | null) => {
    setBusy(true);
    try { onChange(await api.photos.native.aiSettings(faces === null ? { facesPromptDismissed: true } : { faces })); }
    catch (e: any) { toast('Could not save', 'error', e?.message); }
    finally { setBusy(false); }
  };
  return (
    <div className="mb-5 flex flex-col gap-3 rounded-2xl border border-ink-600 bg-ink-850 p-4 sm:flex-row sm:items-center">
      <Icon.Admin size={22} className="shrink-0 text-brand-500" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-white">Group photos by the people in them?</p>
        <p className="mt-0.5 text-xs text-slate-400">Faces are recognised on this server only, for your account only — nobody else (not even other household accounts) sees them. You can turn it off any time in Settings, which deletes all face data.</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <button className="btn-ghost" disabled={busy} onClick={() => void answer(null)}>Not now</button>
        <button className="btn-primary" disabled={busy} onClick={() => void answer(true)}>{busy ? <Spinner size={14} /> : <Icon.Check size={15} />} Turn on</button>
      </div>
    </div>
  );
}

function photoLabel(item: NativePhoto) {
  const taken = new Date(item.takenAt);
  return Number.isNaN(taken.getTime()) ? 'Photo' : `Photo from ${taken.toLocaleDateString(currentLocale(), { day: 'numeric', month: 'long', year: 'numeric' })}`;
}

function Thumb({ item, onClick, selected, selecting }: { item: NativePhoto; onClick: () => void; selected?: boolean; selecting?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <button onClick={onClick} aria-label={photoLabel(item)} aria-pressed={selecting ? !!selected : undefined} className={cx('group relative aspect-square overflow-hidden rounded-sm bg-ink-700 focus-visible:z-[5]', selected && 'ring-2 ring-brand-500')}>
      {failed ? <div className="grid h-full w-full place-items-center text-slate-500"><Icon.Image size={24} /></div>
        : <img src={api.photos.native.thumbUrl(item.path, api.photos.native.version(item))} loading="lazy" alt="" onError={() => setFailed(true)}
          className={cx('h-full w-full object-cover transition duration-300', !selecting && 'group-hover:scale-105', selected && 'scale-90')} />}
      {selecting && <span className={cx('absolute left-1.5 top-1.5 grid h-6 w-6 place-items-center rounded-full border-2', selected ? 'border-brand-400 bg-brand-500 text-ink-950' : 'border-white bg-ink-950/50 text-transparent')}><Icon.Check size={14} /></span>}
    </button>
  );
}

const GRID = 'grid grid-cols-3 gap-1 sm:grid-cols-4 lg:grid-cols-6';

/** Search results grid; opens the shared lightbox. */
export function PhotoSearchResults({ query, status, onOpen, onEnableSearch }: {
  query: string; status: PhotoAiStatus | null; onOpen: (list: NativePhoto[], index: number) => void; onEnableSearch: () => void;
}) {
  const { lang } = useLanguage();
  const [items, setItems] = useState<NativePhoto[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [people, setPeople] = useState<string[]>([]);
  const generation = useRef(0);
  const loadingFirst = useRef(true);

  const load = useCallback(async (offset: number) => {
    const mine = offset === 0 ? ++generation.current : generation.current;
    loadingFirst.current = offset === 0;
    setLoading(true);
    try {
      const res = await api.photos.native.search(query, offset, 60, lang);
      if (mine !== generation.current) return;
      setItems(old => offset === 0 ? res.items : [...old, ...res.items.filter(item => !old.some(seen => seen.path === item.path))]);
      setTotal(res.total);
      setNext(res.nextOffset);
      setPeople(res.parsed?.personNames || []);
      setError(null);
    } catch (e: any) {
      if (mine !== generation.current) return;
      if (offset === 0) { setError(e?.message || 'search_failed'); setItems([]); }
      else toast('Could not load more photos', 'error', 'Try again in a moment.');
    } finally { if (mine === generation.current) setLoading(false); }
  }, [query, lang]);

  useEffect(() => { void load(0); }, [load]);
  // Search was just turned on: run the search that was refused before.
  const searchOn = !!status?.search;
  useEffect(() => { if (searchOn && error === 'photo_search_disabled') void load(0); }, [searchOn, error, load]);

  if (status && !status.configured) {
    return <EmptyState icon={<Icon.Search size={30} />} title="Photo search isn't set up" subtitle="An admin can connect the self-hosted search service under Integrations → Photos search & faces." />;
  }
  if (error === 'photo_search_disabled' || (status && !status.search)) {
    return <EmptyState icon={<Icon.Search size={30} />} title="Content search is off for your account"
      action={<button className="btn-primary" onClick={onEnableSearch}>Turn on content search</button>} />;
  }
  if (loading && !items.length) return <div className="flex justify-center py-16"><Spinner size={26} /></div>;
  if (error) return <EmptyState icon={<Icon.Warning size={30} />} title="Search failed" subtitle={error === 'ml_not_configured' ? 'The search service is not configured.' : 'The search service did not answer. Try again in a moment.'}
    action={<button className="btn-secondary" onClick={() => void load(0)}>Try again</button>} />;
  const searching = loading && loadingFirst.current;
  const stillIndexing = status?.indexing && status.searchable < status.total;
  return (
    <div className="animate-fade-in" aria-busy={searching}>
      <p className="mb-3 text-sm text-slate-400" role="status">
        {searching ? <span className="inline-flex items-center gap-1.5"><Spinner size={13} /> Searching…</span> : <>{total.toLocaleString(currentLocale())} {total === 1 ? 'match' : 'matches'}
        {people.length > 0 && <> · with {people.join(', ')}</>}
        {stillIndexing && <> · {lang === 'nl' ? 'nog niet alle foto\'s zijn geïndexeerd' : 'not every photo is indexed yet'}</>}</>}
      </p>
      {items.length === 0
        ? <EmptyState icon={<Icon.Search size={30} />} title={lang === 'nl' ? 'Niets gevonden' : 'No matching photos'} subtitle={lang === 'nl' ? 'Probeer een ander woord, in het Nederlands of Engels.' : 'Try another word — Dutch and English both work.'} />
        : <div className={cx(GRID, 'transition-opacity', searching && 'opacity-40')}>{items.map((item, i) => <Thumb key={item.path} item={item} onClick={() => onOpen(items, i)} />)}</div>}
      {next != null && !searching && <div className="flex justify-center py-5"><button className="btn-secondary" disabled={loading} onClick={() => void load(next)}>{loading ? <Spinner size={14} /> : null} Show more</button></div>}
    </div>
  );
}

function FaceImage({ faceId, className }: { faceId: number | null; className?: string }) {
  const [failed, setFailed] = useState(false);
  if (!faceId || failed) return <div className={cx('grid place-items-center bg-ink-700 text-slate-600', className)}><Icon.Admin size={28} /></div>;
  return <img src={api.photos.native.faceUrl(faceId)} alt="" loading="lazy" onError={() => setFailed(true)} className={cx('object-cover', className)} />;
}

/** People: face groups → person page (photos, rename, hide, merge, "not this person"). */
export function PeopleView({ status, statusFailed, onRetryStatus, onStatus, onOpen }: {
  status: PhotoAiStatus | null; statusFailed?: boolean; onRetryStatus?: () => void; onStatus: (s: PhotoAiStatus) => void; onOpen: (list: NativePhoto[], index: number) => void;
}) {
  const [people, setPeople] = useState<PhotoPerson[] | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [active, setActive] = useState<PhotoPerson | null>(null);
  const [photos, setPhotos] = useState<NativePhoto[]>([]);
  const [photosLoading, setPhotosLoading] = useState(false);
  const [mergeMode, setMergeMode] = useState(false);
  const [mergePick, setMergePick] = useState<Set<string>>(new Set());
  const [nameOpen, setNameOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [enabling, setEnabling] = useState(false);

  const [peopleFailed, setPeopleFailed] = useState(false);
  const [photosFailed, setPhotosFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const peopleRequest = useRef(0);
  const peopleShown = useRef(false);
  peopleShown.current = people !== null;
  const photosRequest = useRef(0);
  useBackToClose(!!active, () => {
    // An open photo lies on top of the person: Back closes that first.
    const closePhoto = document.querySelector<HTMLElement>('[role="dialog"] [aria-label="Close photo"]');
    if (closePhoto) { closePhoto.click(); return false; }
    setActive(null);
  });

  const loadPeople = useCallback(async (quiet = false) => {
    const mine = ++peopleRequest.current;
    setPeopleFailed(false);
    try {
      const { items } = await api.photos.native.people(showHidden);
      if (mine !== peopleRequest.current) return;
      setPeople(items);
      // The face in the header can be one that was just removed.
      setActive(open => { const fresh = open && items.find(p => p.id === open.id); return fresh || open; });
    } catch {
      if (mine !== peopleRequest.current) return;
      setPeopleFailed(true);
      if (!quiet && peopleShown.current) toast('Could not refresh people', 'error', 'Try again in a moment.');
    }
  }, [showHidden]);

  useEffect(() => { if (status?.faces) void loadPeople(); }, [status?.faces, loadPeople]);
  // New people appear while the first index runs.
  useEffect(() => {
    if (!status?.faces || !status.indexing || active) return;
    const t = setInterval(() => void loadPeople(true), 20_000);
    return () => clearInterval(t);
  }, [status?.faces, status?.indexing, active, loadPeople]);

  const openPerson = async (person: PhotoPerson) => {
    const mine = ++photosRequest.current;
    setActive(person); setSelecting(false); setPicked(new Set()); setPhotos([]); setPhotosFailed(false); setPhotosLoading(true);
    try {
      const { items } = await api.photos.native.personPhotos(person.id);
      if (mine === photosRequest.current) setPhotos(items);
    } catch { if (mine === photosRequest.current) setPhotosFailed(true); }
    finally { if (mine === photosRequest.current) setPhotosLoading(false); }
  };

  if (!status && statusFailed) return <EmptyState icon={<Icon.Warning size={30} />} title="Couldn't load People" subtitle="Aerie did not answer. Check your connection and try again."
    action={<button className="btn-secondary" onClick={onRetryStatus}>Try again</button>} />;
  if (!status) return <div className="flex justify-center py-16"><Spinner size={26} /></div>;
  if (!status.configured) return <EmptyState icon={<Icon.Admin size={30} />} title="People isn't set up" subtitle="An admin can connect the self-hosted ML service under Integrations → Photos search & faces." />;
  if (!status.faces) {
    return (
      <EmptyState icon={<Icon.Admin size={30} />} title="Face grouping is off"
        subtitle="Turn it on to group your photos by the people in them. Faces are recognised on this server, for your account only."
        action={<button className="btn-primary" disabled={enabling} onClick={async () => {
          setEnabling(true);
          try { onStatus(await api.photos.native.aiSettings({ faces: true })); } catch (e: any) { toast('Could not turn on', 'error', e?.message); }
          finally { setEnabling(false); }
        }}>{enabling ? <Spinner size={14} /> : null} Recognise faces in my photos</button>} />
    );
  }

  const saveName = async () => {
    if (!active || saving) return;
    setSaving(true);
    try {
      const updated = await api.photos.native.updatePerson(active.id, { name: nameDraft.trim() });
      setActive(open => open?.id === active.id ? { ...open, ...updated } : open); setNameOpen(false); void loadPeople();
    } catch (e: any) { toast('Could not rename', 'error', e?.message); }
    finally { setSaving(false); }
  };
  const toggleHidden = async () => {
    if (!active) return;
    try {
      await api.photos.native.updatePerson(active.id, { hidden: !active.hidden });
      toast(active.hidden ? 'Person shown again' : 'Person hidden', 'success', active.hidden ? undefined : 'Hidden people stay out of People and search.');
      setActive(open => open?.id === active.id ? null : open); void loadPeople();
    } catch (e: any) { toast('Could not update', 'error', e?.message); }
  };
  const removePicked = async () => {
    if (!active || !picked.size || saving) return;
    setSaving(true);
    const shown = photosRequest.current;
    try {
      const res = await api.photos.native.removeFromPerson(active.id, [...picked]);
      // On a slow network another person can be open by now: leave that one alone.
      if (shown === photosRequest.current) {
        const left = photos.filter(p => !picked.has(p.path));
        setPhotos(left);
        if (!left.length) setActive(null);
        setPicked(new Set()); setSelecting(false);
      }
      toast(`Removed from ${active.name || 'this person'}`, 'success', `${res.removed} face${res.removed === 1 ? '' : 's'} won't be matched to them again.`);
      void loadPeople();
    } catch (e: any) { toast('Could not remove', 'error', e?.message); }
    finally { setSaving(false); }
  };
  // Keep the named (or largest) person; merge the others into it.
  const chosen = (people || []).filter(p => mergePick.has(p.id)).sort((a, b) => Number(!!b.name) - Number(!!a.name) || b.photos - a.photos);
  const doMerge = async () => {
    if (chosen.length < 2) return;
    try {
      const res = await api.photos.native.mergePeople(chosen[0].id, chosen.slice(1).map(p => p.id));
      toast('People merged', 'success', `${res.moved} face${res.moved === 1 ? '' : 's'} moved to ${chosen[0].name || 'one person'}.`);
      setMergeMode(false); setMergePick(new Set()); setConfirmMerge(false); void loadPeople();
    } catch (e: any) { toast('Could not merge', 'error', e?.message); }
  };

  if (active) {
    const shownCount = photosLoading || photosFailed ? active.photos : photos.length;
    return (
      <div className="animate-fade-in">
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-ink-600 bg-ink-850 p-4">
          <button className="icon-btn" onClick={() => setActive(null)} title="Back to people" aria-label="Back to people"><Icon.ChevronLeft size={18} /></button>
          <FaceImage faceId={active.faceId} className="h-12 w-12 rounded-full" />
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-xl font-bold text-white">{active.name || 'Unnamed person'}</h2>
            <p className="text-xs muted">{shownCount.toLocaleString(currentLocale())} photo{shownCount === 1 ? '' : 's'}{active.hidden ? ' · hidden' : ''}</p>
          </div>
          <button className="btn-secondary" onClick={() => { setNameDraft(active.name); setNameOpen(true); }}><Icon.Edit size={15} /> {active.name ? 'Rename' : 'Add name'}</button>
          <button className="btn-secondary" onClick={() => void toggleHidden()}><Icon.Eye size={15} /> {active.hidden ? 'Show' : 'Hide'}</button>
          <button className={cx('btn-secondary', selecting && '!border-brand-500 !text-brand-400')} onClick={() => { setSelecting(v => !v); setPicked(new Set()); }}>{selecting ? 'Cancel' : 'Not this person…'}</button>
        </div>
        {selecting && (
          <div className="sticky top-2 z-30 mb-4 flex flex-wrap items-center gap-2 rounded-2xl border border-ink-600 bg-ink-850 p-2 shadow-float">
            <span className="px-2 text-sm text-white">Select the photos that are not {active.name || 'this person'}</span>
            <button className="btn-danger !py-1.5 ml-auto" disabled={!picked.size || saving} onClick={() => void removePicked()}>Remove {picked.size || ''}</button>
          </div>
        )}
        {photosLoading ? <div className="flex justify-center py-16"><Spinner /></div> : photosFailed ? (
          <EmptyState icon={<Icon.Warning size={30} />} title="Couldn't load these photos" subtitle="Aerie did not answer. Try again in a moment."
            action={<button className="btn-secondary" onClick={() => void openPerson(active)}>Try again</button>} />
        ) : (
          <div className={GRID}>
            {photos.map((item, i) => (
              <Thumb key={item.path} item={item} selecting={selecting} selected={picked.has(item.path)}
                onClick={() => selecting ? setPicked(old => { const n = new Set(old); n.has(item.path) ? n.delete(item.path) : n.add(item.path); return n; }) : onOpen(photos, i)} />
            ))}
          </div>
        )}
        <Modal open={nameOpen} onClose={() => setNameOpen(false)} title="Name this person" size="sm">
          <div className="space-y-4">
            <input className="input" autoFocus maxLength={80} value={nameDraft} onChange={e => setNameDraft(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void saveName(); }} placeholder="Name" />
            <p className="text-xs muted">Names are private to your account. Type a name in Photos search (e.g. “{nameDraft || 'Anna'} strand”) to find them.</p>
            <div className="flex justify-end gap-2"><button className="btn-ghost" onClick={() => setNameOpen(false)}>Cancel</button><button className="btn-primary" disabled={saving} onClick={() => void saveName()}>Save</button></div>
          </div>
        </Modal>
      </div>
    );
  }

  return (
    <div className="animate-fade-in">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white">People</h2>
          <p className="text-sm muted">Grouped by face, privately for your account.{status.indexing ? ' More appear while your photos are being indexed.' : ''}</p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-slate-400"><input type="checkbox" className="accent-brand-500" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} /> Show hidden</label>
          {mergeMode
            ? <><button className="btn-ghost" onClick={() => { setMergeMode(false); setMergePick(new Set()); }}>Cancel</button>
              <button className="btn-primary" disabled={chosen.length < 2} onClick={() => setConfirmMerge(true)}>Merge {chosen.length || ''}</button></>
            : <button className="btn-secondary" onClick={() => setMergeMode(true)} disabled={!people || people.length < 2}>Merge people</button>}
        </div>
      </div>
      {people === null && peopleFailed ? (
        <EmptyState icon={<Icon.Warning size={30} />} title="Couldn't load People" subtitle="Aerie did not answer. Try again in a moment."
          action={<button className="btn-secondary" onClick={() => void loadPeople()}>Try again</button>} />
      ) : people === null ? <div className="flex justify-center py-16"><Spinner /></div> : people.length === 0 ? (
        <EmptyState icon={<Icon.Admin size={30} />} title={status.indexing ? 'Looking for faces…' : 'No people found yet'}
          subtitle={status.indexing ? `${status.facesDone.toLocaleString(currentLocale())} of ${status.total.toLocaleString(currentLocale())} photos checked.` : 'People appear once someone shows up in at least three photos.'} />
      ) : (
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6 xl:grid-cols-8">
          {people.map(person => {
            const on = mergePick.has(person.id);
            return (
              <button key={person.id} aria-pressed={mergeMode ? on : undefined} className={cx('group text-center', person.hidden && 'opacity-50')}
                onClick={() => mergeMode ? setMergePick(old => { const n = new Set(old); n.has(person.id) ? n.delete(person.id) : n.add(person.id); return n; }) : void openPerson(person)}>
                <div className={cx('relative mx-auto aspect-square w-full overflow-hidden rounded-full border-2 transition', on ? 'border-brand-500' : 'border-transparent group-hover:border-edge')}>
                  <FaceImage faceId={person.faceId} className="h-full w-full" />
                  {mergeMode && <span className={cx('absolute right-[12%] top-[8%] grid h-6 w-6 place-items-center rounded-full border-2', on ? 'border-brand-400 bg-brand-500 text-ink-950' : 'border-white bg-ink-950/50 text-transparent')}><Icon.Check size={13} /></span>}
                </div>
                <p className="mt-1.5 truncate text-sm font-medium text-white">{person.name || <span className="text-slate-500">Add name</span>}</p>
                <p className="text-xs muted">{person.photos}</p>
              </button>
            );
          })}
        </div>
      )}
      <ConfirmModal open={confirmMerge} onClose={() => setConfirmMerge(false)} onConfirm={() => void doMerge()}
        title={`Merge ${chosen.length} people?`} message={`Their faces become one person${chosen[0]?.name ? `, named “${chosen[0].name}”` : ''}. You can still remove single photos from that person afterwards.`} confirmLabel="Merge" />
    </div>
  );
}

/** Settings → Preferences: per-account content search + face recognition switches. */
export function PhotoAiSettings() {
  const { status, setStatus } = usePhotoAiStatus();
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  if (!status?.configured) return null;
  const save = async (patch: { search?: boolean; faces?: boolean }) => {
    setBusy(true);
    try {
      setStatus(await api.photos.native.aiSettings(patch));
      toast('Photos settings saved', 'success', patch.faces === false ? 'All face data of your account was deleted.' : undefined);
    } catch (e: any) { toast('Could not save', 'error', e?.message); }
    finally { setBusy(false); }
  };
  const row = (title: string, desc: string, on: boolean, onChange: (v: boolean) => void) => (
    <div className="flex items-center justify-between gap-4 border-b border-white/[0.05] py-4 last:border-0">
      <div className="min-w-0"><p className="text-sm font-medium text-white">{title}</p><p className="mt-0.5 text-xs muted">{desc}</p></div>
      <button type="button" role="switch" aria-checked={on} aria-label={title} disabled={busy} onClick={() => onChange(!on)}
        className={cx('relative h-6 w-11 shrink-0 rounded-full transition-colors', on ? 'bg-brand-500' : 'bg-ink-600 ring-1 ring-inset ring-edge', busy && 'opacity-60')}>
        <span className={cx('absolute top-0.5 h-5 w-5 rounded-full transition-all', on ? 'left-[22px] bg-ink-950' : 'left-0.5 bg-white')} />
      </button>
    </div>
  );
  return (
    <section className="card p-5">
      <h2 className="text-base font-semibold text-white">Photos</h2>
      <p className="mt-0.5 text-sm muted">Smart search runs on this server only; nothing leaves your home network.</p>
      <div className="mt-3">
        {row('Search what is in my photos', 'Find photos by describing them — “strand”, “dog”, “verjaardagstaart”.', status.search, v => void save({ search: v }))}
        {row('Recognise faces in my photos', 'Groups your photos by person in Photos → People. Turning it off deletes all face data of your account.', status.faces, v => v ? void save({ faces: true }) : setConfirmOff(true))}
      </div>
      <ConfirmModal open={confirmOff} onClose={() => setConfirmOff(false)} onConfirm={() => { setConfirmOff(false); void save({ faces: false }); }}
        title="Turn off face recognition?" message="All faces, people and names for your account are deleted. Turning it on later re-scans your photos." confirmLabel="Turn off and delete" danger />
    </section>
  );
}
