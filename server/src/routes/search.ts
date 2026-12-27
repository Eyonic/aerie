// Universal search across files, media, photos, books.
import { Router } from 'express';
import { type AuthedRequest } from '../lib/auth.js';
import path from 'node:path';
import { fuzzyScorer, groupTier, rankMedia, type RankedMedia } from '../lib/search-ranking.js';
import * as jf from '../services/jellyfin.js';
import * as abs from '../services/audiobookshelf.js';
import { db } from '../lib/db.js';
import { ensureFileCatalog, searchFileCatalog } from '../services/file-catalog.js';
import { ensureContentSearchIndex, searchContentIndex } from '../services/content-search.js';
import type { FileKind } from '../lib/model.js';
import * as photoAi from '../services/photo-ai.js';

const r = Router();

async function safe<T>(p: Promise<T>, f: T): Promise<T> { try { return await p; } catch { return f; } }

// "beach" is exactly "beach.jpg"; typing the ending too still works.
function fileNameScore(score: (value: string) => number, file: string): number {
  const base = path.posix.basename(file);
  return Math.max(score(base.replace(/\.[^.]{1,10}$/, '')), score(base));
}

async function nativePhotoSearch(userId: number, q: string) {
  // Walk the existing per-user index in bounded pages. Never restrict matching
  // to the newest photos, and yield so a large archive cannot block playback.
  const best: any[] = [];
  const scoreOf = fuzzyScorer(q);
  let after = '';
  while (true) {
    const rows = db.prepare(`SELECT rel_path path,taken_at takenAt FROM photo_index
      WHERE user_id=? AND rel_path>? ORDER BY rel_path LIMIT 500`).all(userId, after) as any[];
    for (const p of rows) {
      const score = fileNameScore(scoreOf, p.path);
      if (score > 0) best.push({ ...p, score });
    }
    best.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
    best.splice(20);
    if (rows.length < 500) break;
    after = rows.at(-1).path;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return best;
}

// "What is in the photo" matches (self-hosted CLIP, per account) ahead of
// filename matches; silently empty when the ML server is not configured.
async function photoContentSearch(user: any, q: string) {
  if (q.length < 3 || !photoAi.configured() || !photoAi.prefs(user.id).search) return [];
  const res = await photoAi.search(user, q, { limit: 8 });
  return res.items.map((p: any) => ({ path: p.path, takenAt: p.takenAt, content: true }));
}

async function photoSearch(user: any, q: string) {
  const [content, names] = await Promise.all([photoContentSearch(user, q).catch(() => []), nativePhotoSearch(user.id, q)]);
  const seen = new Set(content.map(p => p.path));
  return [...content, ...names.filter(p => !seen.has(p.path))].slice(0, 20);
}

function mediaAllowed(user: any, type: string) {
  if (type === 'Movie') return user.features?.movies !== false;
  if (type === 'Series' || type === 'Season' || type === 'Episode') return user.features?.tv !== false;
  if (type === 'Video') return user.features?.videos !== false;
  return user.features?.music !== false;
}

const KIND_NAMES: Record<string, string> = { Movie: 'Movie', Series: 'TV show', MusicAlbum: 'Album', Audio: 'Song', MusicArtist: 'Artist', Video: 'Video' };
export function mediaSubtitle(m: any): string {
  if (m.type === 'Episode') return episodeSubtitle(m);
  return [KIND_NAMES[m.type] || m.type, m.type === 'MusicAlbum' || m.type === 'Audio' ? m.albumArtist : '', m.year].filter(Boolean).join(' · ');
}

// Written out: 9/1/2026 is a different day in every country.
function dayLabel(value: unknown): string {
  const day = new Date(value as any);
  return value && Number.isFinite(day.getTime()) ? day.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
}

// The library list is still empty just after a restart. A misspelled title has
// nothing else to be found by, so that one search waits for the films and series.
async function findMedia(user: any, q: string, only: string): Promise<RankedMedia[]> {
  const [direct, cached, episodes] = await Promise.all([jf.search(q), jf.searchCandidates(),
    // A failure here must not cost the movie/series results.
    user.features?.tv !== false ? safe(jf.searchEpisodes(q), []) : Promise.resolve([])]);
  const library = cached.length || direct.length ? cached : await safe(jf.listAllByType('Movie,Series'), []);
  const allowed = (m: any) => mediaAllowed(user, m.type);
  return rankMedia(q, [...direct, ...episodes].filter(allowed), library.filter(allowed),
    only === 'media' ? { limit: 60 } : { limit: 24, caps: true });
}

async function findPeople(q: string) {
  // The library matches anywhere in a name ("love" -> "Glover"), in alphabetical order.
  const score = fuzzyScorer(q);
  const people = (await jf.searchPeople(q, 20)).map(p => ({ ...p, _score: score(p.name) })).filter(p => p._score > 0).sort((a, b) => b._score - a._score);
  const good = people.filter(p => p._score >= 800);
  return (good.length ? good : people).slice(0, 6);
}

export function episodeSubtitle(m: { seriesName?: string; seasonNumber?: number; episodeNumber?: number }): string {
  const code = m.seasonNumber != null && m.episodeNumber != null ? `S${m.seasonNumber}E${m.episodeNumber}`
    : m.episodeNumber != null ? `E${m.episodeNumber}` : '';
  return [m.seriesName, code].filter(Boolean).join(' · ') || 'Episode';
}

function fileKinds(filter: string): FileKind[] | undefined {
  if (filter === 'document') return ['document', 'markdown', 'text'];
  if (filter === 'spreadsheet') return ['spreadsheet', 'csv'];
  if (filter === 'pdf') return ['pdf'];
  return undefined;
}

function modifiedAfter(value: unknown): number | undefined {
  const durations: Record<string, number> = { day: 1, week: 7, month: 31, year: 366 };
  const duration = durations[String(value || '')];
  return duration ? Date.now() - duration * 86400_000 : undefined;
}

function fileLink(item: { path: string; parent: string; kind: string }): string {
  if (item.kind === 'document' || item.kind === 'markdown' || item.kind === 'text') {
    return `/documents?path=${encodeURIComponent(item.path)}`;
  }
  if (item.kind === 'spreadsheet' || item.kind === 'csv') {
    return `/spreadsheets?path=${encodeURIComponent(item.path)}`;
  }
  return `/files?path=${encodeURIComponent(item.parent)}&item=${encodeURIComponent(item.path)}`;
}

r.get('/', async (req: AuthedRequest, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  const unavailable: string[] = [];
  const bounded = async <T>(name: string, task: Promise<T>, fallback: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([task, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), 5000); })]); }
    catch { unavailable.push(name); return fallback; }
    finally { clearTimeout(timer); }
  };
  const user = req.user!;
  const audiobooksEnabled = user.features?.audiobooks !== false;
  const only = String(req.query.kind || 'all');
  const kinds = fileKinds(only);
  const after = modifiedAfter(req.query.modified);
  if (!q) return res.json({ query: q, groups: [] });

  const fileFilter = only === 'all' || only === 'file' || !!kinds;
  const filesEnabled = user.features?.files !== false && fileFilter;
  let contentIndex: Awaited<ReturnType<typeof ensureContentSearchIndex>> | undefined;
  const [fileResults, media, books, photos, people] = await Promise.all([
    filesEnabled ? bounded('Files', (async () => {
      const [, nextIndex] = await Promise.all([
        ensureFileCatalog(user),
        ensureContentSearchIndex(user),
      ]);
      contentIndex = nextIndex;
      const names = searchFileCatalog(user.id, q, {
        limit: 18, includeFolders: !kinds, kinds, modifiedAfterMs: after,
      });
      const contents = searchContentIndex(user.id, q, { limit: 14, kinds, modifiedAfterMs: after });
      const merged = new Map<string, any>();
      for (const entry of names) merged.set(entry.path, {
        id: entry.path,
        kind: 'file',
        fileKind: entry.kind,
        title: entry.name,
        subtitle: entry.parent,
        thumbUrl: entry.kind === 'image' ? `/api/files/thumb?path=${encodeURIComponent(entry.path)}` : undefined,
        link: entry.isFolder
          ? `/files?path=${encodeURIComponent(entry.path)}`
          : fileLink(entry),
        match: 'name',
      });
      for (const entry of contents) {
        const existing = merged.get(entry.path);
        if (existing) {
          existing.snippet = entry.snippet;
          existing.match = 'name-content';
        } else merged.set(entry.path, {
          id: entry.path,
          kind: 'file',
          fileKind: entry.kind,
          title: entry.name,
          subtitle: entry.parent,
          snippet: entry.snippet,
          link: fileLink(entry),
          match: 'content',
        });
      }
      // A name that really matches, then text inside a file, then a guess at a misspelled name.
      const score = fuzzyScorer(q);
      for (const item of merged.values()) {
        const name = fileNameScore(score, item.title);
        item._score = item.match === 'name' ? name || 300 : Math.max(name, 630);
      }
      return [...merged.values()].sort((a, b) => b._score - a._score).slice(0, 20);
    })(), [] as any[]) : Promise.resolve([]),
    only === 'all' || only === 'media' ? bounded('Media', findMedia(user, q, only), [] as RankedMedia[]) : Promise.resolve([]),
    audiobooksEnabled && (only === 'all' || only === 'book') ? bounded('Audiobooks', abs.allBooks('book').then(bs => {
      const score = fuzzyScorer(q);
      return bs.map(b => ({ ...b, _score: Math.max(score(b.title), score(`${b.title} ${b.author || ''} ${b.series || ''}`) - 40) }))
        .filter(b => b._score > 0).sort((a, b) => b._score - a._score).slice(0, 20);
    }), [] as any[]) : Promise.resolve([]),
    user.features?.photos !== false && (only === 'all' || only === 'photo') ? bounded('Photos', photoSearch(user, q), [] as any[]) : Promise.resolve([]),
    // People open the movie grid filtered to that person, so they follow the movies flag.
    user.features?.movies !== false && (only === 'all' || only === 'media') && q.length >= 2
      ? safe(findPeople(q), []) : Promise.resolve([]),
  ]);

  const groups: any[] = [];
  const best = (rows: any[]) => rows.reduce((top, row) => Math.max(top, row._score ?? row.title ?? 0), 0);
  if (fileResults.length) groups.push({ kind: 'file', label: 'Files & contents', tier: groupTier(best(fileResults)), results: fileResults.map(({ _score, ...item }) => item) });
  if (media.length) groups.push({ kind: 'media', label: 'Movies, TV & Music', tier: groupTier(best(media)), results: media.map(({ item: m }) => ({
    id: m.id, kind: m.type, title: m.name, subtitle: mediaSubtitle(m), thumbUrl: m.posterUrl || m.thumbUrl,
    link: `${m.type === 'Movie' ? '/movies' : ['Series','Season','Episode'].includes(m.type) ? '/tv' : m.type === 'Video' ? '/videos' : '/music'}?item=${encodeURIComponent(m.id)}` })) });
  if (people.length) groups.push({ kind: 'person', label: 'People', tier: groupTier(best(people)), results: people.map(p => ({
    id: p.id, kind: 'person', title: p.name, subtitle: 'Cast & crew', thumbUrl: p.imageUrl,
    link: `/movies?person=${encodeURIComponent(p.id)}&personName=${encodeURIComponent(p.name)}` })) });
  if (books.length) groups.push({ kind: 'book', label: 'Audiobooks', tier: groupTier(best(books)), results: books.map(b => ({
    id: b.id, kind: 'book', title: b.title, subtitle: b.author, thumbUrl: b.coverUrl, link: `/audiobooks?item=${encodeURIComponent(b.id)}` })) });
  if (photos.length) groups.push({ kind: 'photo', label: 'Photos', tier: Math.min(2, groupTier(photos.reduce((top, p) => Math.max(top, p.score || 1), 0))), results: [
    ...(photos.some((p: any) => p.content) ? [{ id: `photo-search:${q}`, kind: 'photo-search', title: `Photos of “${q}”`, subtitle: 'See every match in Photos',
      thumbUrl: `/api/photos/native/thumb?path=${encodeURIComponent(photos[0].path)}`, link: `/photos?q=${encodeURIComponent(q)}` }] : []),
    ...photos.map((p: any) => ({
      id: p.path, kind: 'photo', title: path.posix.basename(p.path),
      subtitle: [p.content ? 'Matches the picture' : '', dayLabel(p.takenAt)].filter(Boolean).join(' · '),
      thumbUrl: `/api/photos/native/thumb?path=${encodeURIComponent(p.path)}`, link: `/photos?item=${encodeURIComponent(p.path)}` })),
  ] });

  // The kind that has what was typed comes first; equally good kinds keep their usual order.
  groups.sort((a, b) => b.tier - a.tier);
  res.json({ query: q, groups: groups.map(({ tier, ...group }) => group), contentIndex, unavailable });
});

export default r;
