// Shared detail pieces for the movie and series dialogs: cast rail, clickable
// chips, "My list" toggle, facts (rating / crew / studio / trailer / versions)
// and the box-set rail. Pages decide what a click does; without a handler people
// fall back to links into the person-filtered movie grid and chips stay plain text.
import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type MediaDetailExtras, type MediaPerson, type MediaVersion } from '../lib/api';
import { Icon } from '../lib/icons';
import { cx } from '../lib/utils';
import { toast } from '../lib/store';
import { Badge, Spinner } from './ui';
import { PosterCard } from './media';
import type { MediaItem } from '../lib/model';

const HEX_ID = /^[a-f0-9]{32}$/i;

/** Loads the rich detail for one title; `null` while loading or when unavailable
 * (the basic detail the page already has keeps working without it). */
export function useMediaDetail(id?: string | null): MediaDetailExtras | null {
  const [detail, setDetail] = useState<MediaDetailExtras | null>(null);
  useEffect(() => {
    setDetail(null);
    if (!id || !HEX_ID.test(id)) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (again: boolean) => {
      api.media.detail(id).then(value => { if (alive) setDetail(value); }).catch(() => {
        // Optional, but "My list" waits for it: one hiccup must not leave that button dead.
        if (alive && again) timer = setTimeout(() => load(false), 2000);
      });
    };
    load(true);
    return () => { alive = false; clearTimeout(timer); };
  }, [id]);
  return detail;
}

export const personLink = (person: { id: string; name: string }) =>
  `/movies?person=${encodeURIComponent(person.id)}&personName=${encodeURIComponent(person.name)}`;

/** Only ever a plain http(s) URL: the server already filters, this is the last line before an href. */
export function externalHref(value?: string): string | undefined {
  if (!value) return undefined;
  try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined; }
  catch { return undefined; }
}

export function FavoriteButton({ itemId, favorite, onChange, className }: {
  itemId: string; favorite?: boolean; onChange?: (favorite: boolean) => void; className?: string;
}) {
  const [value, setValue] = useState(!!favorite);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setValue(!!favorite); }, [favorite, itemId]);
  const toggle = async () => {
    const next = !value;
    setBusy(true); setValue(next);
    try { await api.media.setFavorite(itemId, next); onChange?.(next); toast(next ? 'Added to My list' : 'Removed from My list', 'success'); }
    catch (e: any) { setValue(!next); toast('Could not update My list', 'error', e?.message); }
    finally { setBusy(false); }
  };
  return (
    <button type="button" aria-pressed={value} disabled={busy || favorite === undefined} onClick={toggle}
      className={cx('gap-2', value ? 'btn-secondary !text-brand-400 !border-brand-500' : 'btn-secondary', className)}>
      {value ? <Icon.Check size={18} /> : <Icon.Plus size={18} />} {value ? 'In My list' : 'My list'}
    </button>
  );
}

export function ClickableChips({ genres = [], year, studios = [], onGenre, onYear, onStudio }: {
  genres?: string[]; year?: number; studios?: { id: string; name: string }[];
  onGenre?: (genre: string) => void; onYear?: (year: string) => void; onStudio?: (studio: { id: string; name: string }) => void;
}) {
  if (!genres.length && !year && !studios.length) return null;
  // A value is a button only when the page can act on it (the series dialog has
  // no year/studio grid filter, and a genre there must not jump to the movie grid).
  const plain = 'chip';
  const chip = `${plain} transition-colors`;
  return (
    <div className="flex flex-wrap gap-2 mt-3">
      {year ? (onYear
        ? <button type="button" className={chip} onClick={() => onYear(String(year))} title={`Show titles from ${year}`}>{year}</button>
        : <span className={plain}>{year}</span>) : null}
      {genres.map(g => onGenre
        ? <button key={g} type="button" className={chip} onClick={() => onGenre(g)} title={`Show ${g}`}>{g}</button>
        : <span key={g} className={plain}>{g}</span>)}
      {studios.slice(0, 3).map(s => onStudio
        ? <button key={s.id} type="button" className={chip} onClick={() => onStudio(s)} title={`Show titles from ${s.name}`}>{s.name}</button>
        : <span key={s.id} className={plain}>{s.name}</span>)}
    </div>
  );
}

function PersonFace({ person }: { person: MediaPerson }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className="block w-20 h-20 sm:w-24 sm:h-24 rounded-full overflow-hidden bg-ink-700 mx-auto">
      {person.imageUrl && !failed
        ? <img src={api.url(person.imageUrl)} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} className="w-full h-full object-cover" />
        : <span className="w-full h-full grid place-items-center text-slate-500 text-xl font-semibold">{person.name.slice(0, 1).toUpperCase()}</span>}
    </span>
  );
}

const CREW_ORDER = ['Director', 'Writer', 'Producer', 'Composer'];

export function CastRail({ people, onPerson }: { people: MediaPerson[]; onPerson?: (person: MediaPerson) => void }) {
  const cast = people.filter(p => !p.type || p.type === 'Actor' || p.type === 'GuestStar');
  const crew = people.filter(p => p.type && CREW_ORDER.includes(p.type))
    .sort((a, b) => CREW_ORDER.indexOf(a.type!) - CREW_ORDER.indexOf(b.type!));
  const shown = [...crew.filter(p => p.type === 'Director'), ...cast, ...crew.filter(p => p.type !== 'Director')]
    .filter((p, i, all) => all.findIndex(x => x.id === p.id) === i).slice(0, 24);
  if (!shown.length) return null;
  const body = (p: MediaPerson) => (
    <>
      <PersonFace person={p} />
      <span className="block mt-2 text-xs font-medium text-slate-200 line-clamp-2 group-hover:text-white">{p.name}</span>
      <span className="block text-[11px] muted line-clamp-1">{p.type && p.type !== 'Actor' && p.type !== 'GuestStar' ? p.type : p.role || ''}</span>
    </>
  );
  return (
    <div className="px-5 sm:px-8 pb-6">
      <h3 className="section-title mb-3">Cast &amp; crew</h3>
      <div className="flex items-start gap-3 sm:gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
        {shown.map(p => onPerson
          ? <button key={p.id} type="button" onClick={() => onPerson(p)} title={`Show titles with ${p.name}`} className="group snap-start shrink-0 w-24 sm:w-28 text-center">{body(p)}</button>
          : <Link key={p.id} to={personLink(p)} title={`Show movies with ${p.name}`} className="group snap-start shrink-0 w-24 sm:w-28 text-center">{body(p)}</Link>)}
      </div>
    </div>
  );
}

const LANGUAGE_NAMES = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'language' }) : null;
export function languageLabel(code?: string): string {
  if (!code || code === 'und') return 'Unknown';
  try { return LANGUAGE_NAMES?.of(code) || code.toUpperCase(); } catch { return code.toUpperCase(); }
}
const channelLabel = (n?: number) => !n ? '' : n === 1 ? 'Mono' : n === 2 ? 'Stereo' : n === 6 ? '5.1' : n === 8 ? '7.1' : `${n}ch`;
const sizeLabel = (bytes?: number) => !bytes ? '' : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
const unique = (values: string[]) => values.filter((v, i, all) => v && all.indexOf(v) === i);

export function versionSummary(version: MediaVersion): { video: string; audio: string; subs: string } {
  return {
    video: [version.resolution, version.videoCodec?.toUpperCase(), version.container?.toUpperCase(), sizeLabel(version.sizeBytes)].filter(Boolean).join(' · '),
    audio: unique(version.audio.map(a => [languageLabel(a.lang), [a.codec?.toUpperCase(), channelLabel(a.channels)].filter(Boolean).join(' ')].filter(Boolean).join(' — '))).join(', '),
    subs: unique(version.subs.map(s => languageLabel(s.lang))).join(', '),
  };
}

/** Age rating, tagline, director/studio line, trailer link and the versions /
 * audio / subtitle summary. Renders nothing until the detail has loaded. */
export function MediaFacts({ detail, onPerson, onStudio }: {
  detail: MediaDetailExtras | null; onPerson?: (person: MediaPerson) => void; onStudio?: (studio: { id: string; name: string }) => void;
}) {
  if (!detail) return null;
  const directors = detail.people.filter(p => p.type === 'Director').slice(0, 3);
  const trailer = externalHref(detail.trailerUrl);
  const link = 'text-slate-200 hover:text-white underline-offset-2 hover:underline';
  const people = (list: MediaPerson[]) => list.map((p, i) => (
    <React.Fragment key={p.id}>{i > 0 && ', '}
      {onPerson ? <button type="button" className={link} onClick={() => onPerson(p)}>{p.name}</button> : <Link className={link} to={personLink(p)}>{p.name}</Link>}
    </React.Fragment>
  ));
  return (
    <div className="mt-3 space-y-2 text-sm">
      {detail.tagline && <p className="italic text-slate-400">{detail.tagline}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-slate-400">
        {detail.officialRating && <Badge color="slate">{detail.officialRating}</Badge>}
        {directors.length > 0 && <span>Directed by {people(directors)}</span>}
        {detail.studios[0] && <span>Studio: {onStudio
          ? <button type="button" className={link} onClick={() => onStudio(detail.studios[0])}>{detail.studios[0].name}</button>
          : <span className="text-slate-200">{detail.studios[0].name}</span>}</span>}
        {trailer && (
          <a href={trailer} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-brand-300 hover:text-brand-200">
            <Icon.Play size={14} /> Watch trailer <Icon.Link size={12} />
          </a>
        )}
      </div>
      {detail.versions.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs text-slate-400 max-w-2xl pt-1">
          {detail.versions.slice(0, 4).map((version, index) => {
            const summary = versionSummary(version);
            return (
              <React.Fragment key={index}>
                {detail.versions.length > 1 && <><dt className="muted col-span-2 mt-1 font-medium text-slate-300">{version.name}</dt></>}
                {summary.video && <><dt className="muted">Video</dt><dd>{summary.video}</dd></>}
                {summary.audio && <><dt className="muted">Audio</dt><dd>{summary.audio}</dd></>}
                {summary.subs && <><dt className="muted">Subtitles</dt><dd className="line-clamp-2">{summary.subs}</dd></>}
                {version.path && <><dt className="muted">File</dt><dd className="break-all font-mono text-[11px]">{version.path}</dd></>}
              </React.Fragment>
            );
          })}
        </dl>
      )}
    </div>
  );
}

export function CollectionRail({ collection, currentId, onOpen, isWatched }: {
  collection: MediaDetailExtras['collection'] | undefined; currentId?: string; onOpen: (item: MediaItem) => void; isWatched?: (item: MediaItem) => boolean;
}) {
  if (!collection || collection.items.length < 2) return null;
  return (
    <div className="px-5 sm:px-8 pb-6">
      <h3 className="section-title mb-3">Part of {collection.name}</h3>
      <div className="flex items-start gap-3 sm:gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
        {collection.items.map(item => (
          <div key={item.id} className={cx('relative snap-start shrink-0 w-28 sm:w-32', item.id === currentId && 'opacity-60')} aria-current={item.id === currentId || undefined}>
            <PosterCard item={item} aspect="portrait" onClick={() => { if (item.id !== currentId) onOpen(item); }} />
            {(isWatched ? isWatched(item) : item.played) && (
              <div className="absolute top-2 left-2 w-6 h-6 rounded-full bg-brand-500 text-ink-950 grid place-items-center ring-2 ring-ink-950 pointer-events-none"><Icon.Check size={14} /></div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** "More like this" for the open title; `items` is null while loading, `slow` once that takes a moment. */
export function useSimilar(id?: string | null) {
  const [items, setItems] = useState<MediaItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setItems(null); setFailed(false); setSlow(false);
    if (!id) return;
    let alive = true;
    const timer = setTimeout(() => setSlow(true), 600);
    api.media.similar(id)
      .then(list => { if (alive) setItems((list || []).filter(item => item.id !== id).slice(0, 18)); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; clearTimeout(timer); };
  }, [id, attempt]);
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  return { items, setItems, failed, slow, retry };
}

/** Not there when nothing is similar, which is rare: the row's room is kept while loading,
 * so the centred dialog does not grow when it arrives. A quick answer shows no spinner. */
export function SimilarRail({ items, failed, slow, onRetry, renderItem, className }: {
  items: MediaItem[] | null; failed?: boolean; slow?: boolean; onRetry: () => void; renderItem: (item: MediaItem) => React.ReactNode; className?: string;
}) {
  if (!failed && items && !items.length) return null;
  return (
    <div className={className}>
      <h3 className="section-title mb-3">More like this</h3>
      {failed ? (
        <p className="muted text-sm py-2" role="alert">Could not load similar titles.{' '}
          <button type="button" className="text-slate-200 hover:text-white underline underline-offset-2" onClick={onRetry}>Try again</button>
        </p>
      ) : (
        <div className="min-h-[13.5rem] sm:min-h-[15.25rem] grid">
          {!items ? slow && <div className="place-self-center"><Spinner size={26} /></div> : (
            <div className="self-start w-full min-w-0 flex gap-3 sm:gap-4 overflow-x-auto py-2 -mt-2 -mx-2 px-2 scroll-px-2 snap-x">
              {items.map(item => <div key={item.id} className="snap-start shrink-0 w-28 sm:w-32">{renderItem(item)}</div>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
