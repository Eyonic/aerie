// ⌘K command palette — search everything (files, media, photos, books) AND run
// quick actions (new doc/sheet, generate image, ask the assistant, jump to any
// page). Full keyboard navigation across actions + results.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api';
import { useAuth, useUi, toast } from '../lib/store';
import { Icon } from '../lib/icons';
import { Spinner } from './ui';
import { debounce } from '../lib/utils';
import { userCanOpen } from '../lib/access';
import { translate, useLanguage } from '../lib/i18n';
import { onBackLayerEntry, useBackToClose } from '../lib/back-close';
import type { SearchResponse } from '../lib/model';

type Item = { id: string; label: string; subtitle?: string; snippet?: string; thumbUrl?: string; icon?: React.ReactNode; hint?: string; run: () => void };

const PAGES: { label: string; to: string; icon: React.ReactNode; keys: string }[] = [
  { label: 'Dashboard', to: '/', icon: <Icon.Dashboard size={18} />, keys: 'home dashboard' },
  { label: 'Files', to: '/files', icon: <Icon.Files size={18} />, keys: 'files documents storage' },
  { label: 'Photos', to: '/photos', icon: <Icon.Photos size={18} />, keys: 'photos pictures images gallery' },
  { label: 'Movies', to: '/movies', icon: <Icon.Movie size={18} />, keys: 'movies films' },
  { label: 'TV Shows', to: '/tv', icon: <Icon.TV size={18} />, keys: 'tv shows series' },
  { label: 'Music', to: '/music', icon: <Icon.Music size={18} />, keys: 'music songs albums' },
  { label: 'Audiobooks', to: '/audiobooks', icon: <Icon.Book size={18} />, keys: 'audiobooks books' },
  { label: 'Podcasts', to: '/podcasts', icon: <Icon.Podcast size={18} />, keys: 'podcasts' },
  { label: 'Requests', to: '/requests', icon: <Icon.Plus size={18} />, keys: 'request jellyseerr movies tv music audiobooks lidarr' },
  { label: 'Documents', to: '/documents', icon: <Icon.Doc size={18} />, keys: 'documents docs writing' },
  { label: 'Spreadsheets', to: '/spreadsheets', icon: <Icon.Sheet size={18} />, keys: 'spreadsheets sheets excel' },
  { label: 'Photo Editor (PhotoCraft)', to: '/studio/photocraft', icon: <Icon.Image size={18} />, keys: 'photo image editor photoshop photocraft psd layers edit' },
  { label: 'Creative Studio', to: '/studio', icon: <Icon.Edit size={18} />, keys: 'creative studio vector illustrator video editor premiere audio pdf craft' },
  { label: 'AI Retouch', to: '/image-editor', icon: <Icon.Crop size={18} />, keys: 'image editor inpaint ai retouch edit' },
  { label: 'AI Image Studio', to: '/ai-images', icon: <Icon.Sparkles size={18} />, keys: 'ai image generate art' },
  { label: 'AI Music Studio', to: '/music-studio', icon: <Icon.Music size={18} />, keys: 'ai music generate' },
  { label: 'AI Assistant', to: '/assistant', icon: <Icon.Robot size={18} />, keys: 'assistant chat ai help' },
  { label: 'Automations', to: '/automations', icon: <Icon.Bolt size={18} />, keys: 'automations rules' },
  { label: 'Backups', to: '/backups', icon: <Icon.Backup size={18} />, keys: 'backups restore' },
  { label: 'Monitoring', to: '/monitoring', icon: <Icon.Monitor size={18} />, keys: 'monitoring health status' },
  { label: 'Settings', to: '/settings', icon: <Icon.Settings size={18} />, keys: 'settings account 2fa security' },
  { label: 'Get the Apps', to: '/get-apps', icon: <Icon.Download size={18} />, keys: 'apps download install' },
  { label: 'Steps', to: '/steps', icon: <Icon.Steps size={18} />, keys: 'steps steprace race walking health family' },
];

const KIND_ICONS: Record<string, React.ReactNode> = {
  Movie: <Icon.Movie size={18} />, Series: <Icon.TV size={18} />, Episode: <Icon.TV size={18} />, Video: <Icon.Movie size={18} />,
  Audio: <Icon.Music size={18} />, MusicAlbum: <Icon.Music size={18} />, MusicArtist: <Icon.Music size={18} />,
  person: <Icon.Star size={18} />, book: <Icon.Book size={18} />, photo: <Icon.Photos size={18} />, 'photo-search': <Icon.Photos size={18} />,
};

function Thumb({ src, icon }: { src?: string; icon?: React.ReactNode }) {
  const [broken, setBroken] = useState(false);
  return src && !broken
    ? <img src={src} alt="" loading="lazy" className="w-full h-full object-cover" onError={() => setBroken(true)} />
    : <>{icon || <Icon.Files size={18} />}</>;
}

// A page is only offered for the start of one of its words: "art" is not "smart", and a film called "Up" is not Backups.
function pageMatch(page: { label: string; keys: string }, query: string): 'label' | 'keys' | null {
  const starts = (text: string) => ` ${text.toLowerCase()}`.includes(` ${query}`);
  return starts(page.label) || starts(translate(page.label)) ? 'label' : starts(page.keys) ? 'keys' : null;
}

export function SearchOverlay() {
  const { searchOpen, setSearchOpen } = useUi();
  const { user } = useAuth();
  const [q, setQ] = useState('');
  const [res, setRes] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [kind, setKind] = useState('all');
  const [modified, setModified] = useState('any');
  const [picked, setPicked] = useState<number | null>(null); // null = the best result
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const nav = useNavigate();

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); setSearchOpen(!searchOpen); }
      if (e.key === 'Escape') setSearchOpen(false);
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [setSearchOpen, searchOpen]);

  useEffect(() => { if (searchOpen) setTimeout(() => inputRef.current?.focus(), 50); else { setQ(''); setRes(null); setPicked(null); } }, [searchOpen]);
  // Hand focus back to whatever opened the palette (topbar button / ⌘K origin).
  useEffect(() => {
    if (!searchOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => { if (opener?.isConnected) opener.focus(); };
  }, [searchOpen]);
  // aria-modal promises focus stays inside; keep Tab from wandering into the page behind.
  const trapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const focusable = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'))
      .filter(el => el.getClientRects().length > 0);
    if (!focusable.length) return;
    const first = focusable[0], last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const openFirst = useRef(false); // Enter came before the results did
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setPicked(null); setError(false); openFirst.current = false;
    const query = q.trim();
    // While typing on, the last results stay in view until the new ones are there.
    if (!query || !searchOpen) setRes(null);
    setLoading(!!query && searchOpen);
    const timer = setTimeout(async () => {
      if (!query || !searchOpen) return;
      try {
        const next = await api.search(query, kind, modified, controller.signal);
        if (active) { setRes(next); setPicked(null); } // the rows moved: a row chosen in the old list is another one now
      } catch { if (active) { setRes(null); setError(true); } }
      finally { if (active) setLoading(false); }
    }, 260);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [q, kind, modified, searchOpen, attempt]);

  const close = () => setSearchOpen(false);
  useBackToClose(searchOpen, close);
  // The page takes the place of the search in the history, so Back returns to where the search was opened.
  const visit = (to: string, state?: unknown) => { close(); nav(to, { replace: onBackLayerEntry(), state }); };
  const go = (link: string) => visit(link);

  async function newFile(dir: string, name: string, content: string, route: string) {
    close();
    try { const r = await api.files.create(dir, name, content); nav(`${route}?path=${encodeURIComponent(r.path)}`); }
    catch (e: any) { toast('Could not create', 'error', e?.message); }
  }

  const { lang } = useLanguage();
  // Build the flat, ordered item list: quick actions first, then search results.
  const items: { section: string; items: Item[] }[] = useMemo(() => {
    const query = q.trim();
    const ql = query.toLowerCase();
    const sections: { section: string; items: Item[] }[] = [];

    // Actions (contextual to the query)
    const actions: Item[] = [];
    const canAi = userCanOpen(user, '/assistant'), canCreate = userCanOpen(user, '/documents');
    if (query && canAi) {
      actions.push({ id: 'a-assist', label: `Ask the assistant: “${query}”`, icon: <Icon.Robot size={18} />, hint: 'AI', run: () => visit('/assistant', { q: query, autoSend: true }) });
      actions.push({ id: 'a-img', label: `Generate an image: “${query}”`, icon: <Icon.Sparkles size={18} />, hint: 'AI', run: () => visit(`/ai-images?prompt=${encodeURIComponent(query)}`) });
    }
    if (canCreate) actions.push({ id: 'a-doc', label: 'New document', icon: <Icon.Doc size={18} />, hint: 'Create', run: () => newFile('/Documents', `Untitled ${new Date().toISOString().slice(0, 16).replace('T', ' ')}.cbxdoc`, '<h1>Untitled</h1><p></p>', '/documents') });
    if (canCreate) actions.push({ id: 'a-sheet', label: 'New spreadsheet', icon: <Icon.Sheet size={18} />, hint: 'Create', run: () => newFile('/Spreadsheets', `Untitled ${new Date().toISOString().slice(0, 16).replace('T', ' ')}.cbxsheet`, JSON.stringify({ sheets: [{ name: 'Sheet 1', grid: [['', '', ''], ['', '', '']], formats: {} }], active: 0 }), '/spreadsheets') });
    const filteredActions = query ? actions.filter(a => a.id.startsWith('a-assist') || a.id.startsWith('a-img') || a.label.toLowerCase().includes(ql)) : actions;
    // Page jumps
    // Same rules as the sidebar: never offer a page the route guard would bounce.
    const pages = PAGES
      .filter(p => userCanOpen(user, p.to))
      .map(p => ({ ...p, match: query ? pageMatch(p, ql) : 'label' }))
      .filter(p => p.match)
      .sort((a, b) => Number(b.match === 'label') - Number(a.match === 'label'))
      .slice(0, query ? 5 : 6);
    const jump = { section: 'Jump to', items: pages.map<Item>(p => ({ id: `p-${p.to}`, label: translate(p.label), subtitle: 'Go to page', icon: p.icon, run: () => go(p.to) })) };
    if (filteredActions.length) sections.push({ section: 'Actions', items: filteredActions });
    // The page someone names comes first; a page that is only related comes after what was found.
    const named = !query || ql.length > 1 && pages.some(p => p.match === 'label');
    if (jump.items.length && named) sections.push(jump);

    // Search results
    if (res) {
      for (const g of res.groups) {
        const its = g.results.map<Item>(r => ({ id: `r-${r.id}`, label: r.title, subtitle: r.subtitle, snippet: r.snippet, thumbUrl: r.thumbUrl ? api.url(r.thumbUrl) : undefined, icon: KIND_ICONS[r.kind], run: () => go(r.link) }));
        if (its.length) sections.push({ section: g.label, items: its });
      }
    }
    if (jump.items.length && !named) sections.push(jump);
    return sections;
  }, [q, res, user, lang]);

  const flat = useMemo(() => items.flatMap(s => s.items), [items]);
  // Enter opens what was found, not the assistant row above it.
  const best = q.trim() ? flat.findIndex(item => !item.id.startsWith('a-')) : 0;
  const sel = picked ?? Math.max(0, best);
  const nothingFound = !!q.trim() && !loading && !error && !!res && !res.unavailable?.length && !res.groups.some(g => g.results.length);

  useEffect(() => {
    if (loading || !openFirst.current) return;
    openFirst.current = false;
    if (!error) flat[best]?.run();
  }, [loading, error, best, flat]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${sel}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); openFirst.current = false; setPicked(Math.min(sel + 1, flat.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); openFirst.current = false; setPicked(Math.max(sel - 1, 0)); }
    else if (e.key === 'Enter') { 
      e.preventDefault();
      // On a phone this key is "search": put the keyboard away and show what was found.
      if (picked === null && window.matchMedia?.('(pointer: coarse)').matches) inputRef.current?.blur();
      else if (loading && picked === null) openFirst.current = true;
      else flat[sel]?.run();
    }
  };

  if (!searchOpen) return null;
  let idx = -1;

  return (
    <div className="fixed inset-0 z-[150] bg-ink-950/80 p-4 pt-[10vh] animate-fade-in" onClick={close}>
      <div role="dialog" aria-modal="true" aria-label="Search" onKeyDown={trapTab}
        className="max-w-2xl mx-auto glass-strong rounded-2xl shadow-float overflow-hidden animate-scale-in" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-3 px-4 border-b border-white/[0.06]">
          <Icon.Search size={20} className="text-slate-400" />
          <input ref={inputRef} value={q} onChange={e => setQ(e.target.value)} onKeyDown={onKey}
            placeholder="Search or run a command…" aria-label="Search or run a command"
            autoComplete="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
            aria-controls="search-results" aria-activedescendant={flat[sel] ? `search-item-${sel}` : undefined}
            className="aerie-plain-focus flex-1 bg-transparent py-4 outline-none text-white placeholder:text-slate-500" />
          {loading && <Spinner size={18} className="text-brand-400" />}
          <kbd className="text-[10px] text-slate-500 border border-white/10 rounded px-1.5 py-0.5 hidden sm:block">ESC</kbd>
        </div>
        {!!q.trim() && <div className="flex gap-1.5 px-3 py-2 border-b border-white/[0.05] overflow-x-auto">
          {[
            ['all', 'All'],
            ...(user?.features?.files !== false ? [['file', 'Files']] : []),
            ...(user?.features?.files !== false ? [['document', 'Docs'], ['spreadsheet', 'Sheets'], ['pdf', 'PDFs']] : []),
            ...((user?.features?.movies !== false || user?.features?.tv !== false || user?.features?.music !== false) ? [['media', 'Media']] : []),
            ...(user?.features?.photos !== false ? [['photo', 'Photos']] : []),
            ...(user?.features?.audiobooks !== false ? [['book', 'Audiobooks']] : []),
          ].map(([value, label]) => <button key={value} onClick={() => setKind(value)} className={kind === value ? 'chip chip-on' : 'chip'}>{label}</button>)}
          {['file', 'document', 'spreadsheet', 'pdf'].includes(kind) && (
            <label className="ml-auto shrink-0">
              <span className="sr-only">Modified</span>
              <select value={modified} onChange={e => setModified(e.target.value)}
                className="chip bg-ink-900 outline-none" aria-label="Modified date">
                <option value="any">Any time</option>
                <option value="day">Past day</option>
                <option value="week">Past week</option>
                <option value="month">Past month</option>
                <option value="year">Past year</option>
              </select>
            </label>
          )}
        </div>}
        {error && <div className="flex items-center gap-3 px-4 py-2 text-sm text-accent-red" role="alert">
          <span className="flex-1">Search did not work.</span>
          <button className="chip" onClick={() => setAttempt(n => n + 1)}>Try again</button>
        </div>}
        {res?.unavailable?.length ? <p className="px-4 py-2 text-sm muted">Could not search right now: {res.unavailable.join(', ')}</p> : null}
        <div ref={listRef} id="search-results" className="max-h-[60vh] overflow-y-auto overscroll-contain p-2"
          onTouchMove={() => { if (document.activeElement === inputRef.current) inputRef.current?.blur(); }}>
          {q.trim() && res?.contentIndex?.refreshing && !res.contentIndex.ready && (
            <p role="status" className="mx-2 mb-2 rounded-lg border border-brand-500/20 bg-brand-500/[0.07] px-3 py-2 text-xs text-brand-200">
              Your documents are still being read. For now they are found by name only.
            </p>
          )}
          {nothingFound && <p role="status" className="text-center text-sm muted py-6">Nothing found for “{q.trim()}”.</p>}
          {items.map(sec => (
            <div key={sec.section} className="mb-1.5">
              <p className="text-sm font-semibold text-slate-400 px-3 py-1.5">{sec.section}</p>
              {sec.items.map(it => {
                idx++; const cur = idx;
                return (
                  <button key={it.id} id={`search-item-${cur}`} data-idx={cur} onMouseMove={() => { if (cur !== sel) setPicked(cur); }} onClick={it.run}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-left transition-colors ${cur === sel ? 'bg-ink-600' : 'hover:bg-ink-700'}`}>
                    <div className="w-9 h-9 rounded-lg bg-ink-700 overflow-hidden shrink-0 grid place-items-center text-slate-400">
                      <Thumb key={it.thumbUrl} src={it.thumbUrl} icon={it.icon} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-white truncate">{it.label}</p>
                      {it.subtitle && <p className="text-xs muted truncate">{it.subtitle}</p>}
                      {it.snippet && <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-slate-300">{it.snippet}</p>}
                    </div>
                    {it.hint && <span className="chip text-[10px] shrink-0">{it.hint}</span>}
                    {cur === sel && <Icon.ChevronRight size={15} className="text-slate-500 shrink-0" />}
                  </button>
                );
              })}
            </div>
          ))}
          {!q.trim() && <p className="hidden sm:block text-center text-[11px] text-slate-600 py-3">↑↓ to navigate · ↵ to select · ⌘K to toggle</p>}
        </div>
      </div>
    </div>
  );
}
