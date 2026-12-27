// "On this day": photos from earlier years taken on today's date, as a rail.
// Renders nothing until there is something to show (no empty state: it's a treat,
// not a feature to explain).
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { currentLocale, useLanguage } from '../lib/i18n';
import type { NativePhoto, PhotoMemories } from '../lib/model';

export function localDateKey(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Flattened memories, newest year first: the list a lightbox pages through. */
export function flattenMemories(memories: PhotoMemories | null): NativePhoto[] {
  return (memories?.groups || []).flatMap(group => group.items);
}

export function yearsAgoLabel(yearsAgo: number, lang: string): string {
  if (lang === 'nl') return yearsAgo === 1 ? '1 jaar geleden' : `${yearsAgo} jaar geleden`;
  return yearsAgo === 1 ? '1 year ago' : `${yearsAgo} years ago`;
}

/** A new `revision` asks again, after photos were added or deleted. */
export function useMemories(enabled = true, revision = 0): PhotoMemories | null {
  const [memories, setMemories] = useState<PhotoMemories | null>(null);
  const day = localDateKey(); // an app left open overnight asks again
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    Promise.resolve().then(() => api.photos.native.memories(day)).then(value => { if (active) setMemories(value); }).catch(() => {});
    return () => { active = false; };
  }, [enabled, day, revision]);
  return memories;
}

export function OnThisDay({ memories, onOpen, className = '' }: {
  memories: PhotoMemories | null;
  /** Index into flattenMemories(memories). */
  onOpen: (items: NativePhoto[], index: number) => void;
  className?: string;
}) {
  const { t, lang } = useLanguage();
  const items = flattenMemories(memories);
  if (!items.length) return null;
  const dateLabel = memories ? new Date(`${memories.date}T12:00:00`).toLocaleDateString(currentLocale(), { day: 'numeric', month: 'long' }) : '';
  // Each group's first photo's position in the flattened list (the lightbox's).
  const offsets: number[] = [];
  memories!.groups.reduce((at, group) => { offsets.push(at); return at + group.items.length; }, 0);
  return (
    <section className={className} aria-labelledby="on-this-day-heading">
      <div className="flex items-baseline justify-between gap-3 mb-3">
        <h2 id="on-this-day-heading" className="rail-title">{t('On this day')}</h2>
        <span className="text-xs muted shrink-0">{memories?.exact ? dateLabel : lang === 'nl' ? `Rond ${dateLabel}` : `Around ${dateLabel}`}</span>
      </div>
      <div className="flex gap-3 overflow-x-auto py-2 -mt-2 -mx-4 px-4 scroll-px-4 sm:-mx-2 sm:px-2 sm:scroll-px-2 snap-x [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {memories!.groups.map((group, gi) => (
          <div key={group.year} className="snap-start shrink-0 flex flex-col gap-1.5">
            <p className="text-xs font-medium text-slate-300">{yearsAgoLabel(group.yearsAgo, lang)} <span className="muted">· {group.year}</span></p>
            <div className="flex gap-1.5">
              {group.items.slice(0, 12).map((photo, pi) => {
                const at = offsets[gi] + pi;
                const name = photo.path.split('/').pop() || photo.path;
                return (
                  <button key={photo.path} type="button" onClick={() => onOpen(items, at)}
                    aria-label={`Open photo ${name} from ${group.year}`}
                    className="w-28 h-28 sm:w-32 sm:h-32 shrink-0 rounded-xl overflow-hidden bg-ink-700">
                    <img src={api.photos.native.thumbUrl(photo.path, api.photos.native.version(photo))} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
