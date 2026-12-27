// Background identification of every audiobook on the share. Each book (a
// single-book folder, or one file of a folder that holds a whole series) is
// looked up in Audible's catalogue and scored 0-100 on title words, author,
// series + book number, the file's real duration against Audible's runtime and
// language. Under 90 the first five minutes are transcribed with the local
// Whisper (intros name the book, author and narrator) and scored again.
// Identified books (score >= 90) feed the "In library" badges.
//
// Lessons from the earlier name-only matching, built in:
// - one Audiobookshelf item can hold a whole series ("Battle Mage Farmer/Book 001 - Domestication.m4b" …);
// - a folder of many files is one book in chapters; loose files at the top are books;
// - "He Who Fights with Monsters/Book 05" takes its parent's name;
// - "Healer's Way" = "Healers Way"; a book number never matches another number;
// - box sets and other-language editions are never "the same book".
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { db } from '../lib/db.js';
import { cleanAuthor, COLLECTION, sameSeries, seriesName, seriesPosition, type SeriesPos } from '../lib/series-order.js';
import * as abs from './audiobookshelf.js';
import * as ai from './ai.js';
import * as audible from './audible.js';
import * as sources from './book-sources.js';
import type { Listing } from './book-sources.js';
import type { AudibleBook } from './audible.js';
import * as whisper from './whisper.js';

export const IDENTIFIED = 90;
const AUDIO = /\.(m4b|m4a|mp3|flac|ogg|opus|aac|wma)$/i;
const MAX_BOOK_FILES = 30;
const BARE_NUMBER = /^\s*(?:book|bk|vol(?:ume)?|part)?\.?\s*\d{1,3}\s*$/i;
const DISC = /^\s*(?:cd|disc|disk)\s*\d{1,2}\s*$/i;
const PART_FILE = /\b(?:part|pt|disc|cd|chapter|ch|track)\b\.?\s*\d/i;
const TRANSCRIBE_SECONDS = 300;
const DEEP_SECONDS = 600;
const SPLIT_PART = /\s*\b(?:part|pt|disc|disk|cd)\.?\s*\d{1,2}\b(?:\s*(?:of|\/)\s*\d{1,2})?/gi;
const IS_SPLIT = new RegExp(SPLIT_PART.source, 'i');
const DRAMATIZED = /\bdramati[sz]ed\b|\bfull[- ]cast\b|\bgraphic ?audio\b/i;
/** "Supreme_Magus_1_200", "Primal Hunter 1-100", "[Dragon's Harbor Guild 10 - 1]": ranges and part splits, not one book number. */
const RANGE = /\b\d{1,4}\s*(?:[-–_+]|to)\s*\d{1,4}\b/i;
/** Release tags in brackets ("[Rise, My Minions 8 - 1]") are not ranges; underscores are separators ("Supreme_Magus_1_200"). */
const rangeText = (raw: string) => raw.replace(/\[[^\]]*\]/g, ' ').replace(/_/g, '-');

// ---- text helpers ----

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’‘`´]/g, '');
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'to', 'in', 'on', 'for', 'with', 'book', 'books', 'bk', 'vol', 'volume', 'part', 'series',
  'litrpg', 'gamelit', 'adventure', 'unabridged', 'abridged', 'novel', 'saga', 'epic', 'audiobook', 'edition', 'retail', 'chapterized', 'k', 'kbps']);
/** Meaningful words; numbers lose leading zeros ("007" → "7"). */
export function words(s: string): string[] {
  return fold(s).split(/[^a-z0-9]+/).filter(Boolean).map(w => /^\d+$/.test(w) ? String(Number(w)) : w).filter(w => !STOP.has(w));
}
const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen',
  'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fifth: 5, eighth: 8, ninth: 9, twelfth: 12 };
const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10 };
/** A number as Whisper writes it: "8", "13th", "eight", "thirteenth", "XXI". */
function numberWord(w: string): number | undefined {
  if (/^\d+$/.test(w)) return Number(w);
  const o = /^(\d+)(?:st|nd|rd|th)$/.exec(w);
  if (o) return Number(o[1]);
  if (UNITS.includes(w)) return UNITS.indexOf(w);
  if (TENS.indexOf(w) >= 2) return TENS.indexOf(w) * 10;
  if (w in ORDINALS) return ORDINALS[w];
  const base = w.replace(/ieth$/, 'y').replace(/th$/, '');
  if (base !== w && (UNITS.includes(base) || TENS.indexOf(base) >= 2)) return UNITS.includes(base) ? UNITS.indexOf(base) : TENS.indexOf(base) * 10;
  if (w.length >= 2 && /^x{0,3}(?:ix|iv|v?i{0,3})$/.test(w)) {
    let n = 0;
    for (let i = 0; i < w.length; i++) n += ROMAN[w[i]] < (ROMAN[w[i + 1]] || 0) ? -ROMAN[w[i]] : ROMAN[w[i]];
    return n;
  }
  return undefined;
}
/** words() with spoken numbers as digits: "Dragon Emperor Twenty-One" → dragon emperor 21. */
function spokenWords(s: string): string[] {
  const out: string[] = [];
  let prev = '';
  for (const w of words(s)) {
    const n = numberWord(w);
    if (n !== undefined && n > 0 && n < 10 && TENS.indexOf(prev) >= 2) out[out.length - 1] = String(TENS.indexOf(prev) * 10 + n);
    else out.push(n !== undefined ? String(n) : w);
    prev = w;
  }
  return out;
}
/** The narrator announces this very book: "Lottery King. Book 8. Written by …", "Dragon Emperor XXI". */
export function announces(transcript: string | undefined, series: string, n: number): boolean {
  if (!transcript) return false;
  const heard = spokenWords(transcript.slice(0, 400));
  const sw = spokenWords(series);
  if (!sw.length) return false;
  for (let i = 0; i + sw.length <= heard.length; i++) {
    if (sw.every((w, j) => heard[i + j] === w) && heard.slice(i + sw.length, i + sw.length + 2).includes(String(n))) return true;
  }
  return false;
}
const ASIN_IN_NAME = /\b(B0[A-Z0-9]{8})\b/;

/** A file/folder name as a search phrase: no release tags, bitrates, ASINs or track numbers. */
export function cleanName(raw: string, drop: string[] = []): string {
  let t = raw.replace(AUDIO, '').replace(/_/g, ' ')
    .replace(/\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .replace(/\bB0[A-Z0-9]{8}\b.*$/, ' ')
    .replace(/\((?:un)?abridged\)|\(\s*\d{2,3}\s*k(?:bps)?\s*\)(?:-\(\s*\d{2,3}\s*k\s*\))?|\((?:retail|chapterized|updated|mp3|m4b)\)/gi, ' ')
    .replace(/^\s*\d{1,3}\s*(?:[-–.]\s+|\s(?=\p{L}))/u, '')
    .replace(/[\s[(\-–]+$/, '');
  const dropKeys = drop.map(d => fold(d).replace(/[^a-z0-9]+/g, ' ').trim()).filter(Boolean);
  t = t.split(/\s+[-–]\s+/).filter(part => !dropKeys.includes(fold(part).replace(/[^a-z0-9]+/g, ' ').trim())).join(' - ');
  return t.replace(/\b0+(\d)/g, '$1').replace(/\s+/g, ' ').trim();
}

// ---- units: one row per book on the share ----

export type Unit = {
  key: string;            // path under the library root
  files: string[];        // absolute paths, sorted; the first is transcribed
  nameHint: string;
  pathText: string;       // folder names above it (often carry the author)
  absItemId?: string; absTitle?: string; absAuthor?: string; absSeries?: string; absDuration?: number;
};
type AbsInfo = { id: string; title: string; author?: string; series?: string; durationSec?: number };

/** Walk the library: whole-series folders split per file, chaptered folders stay one book. */
export async function enumerateUnits(root: string, absByFolder: Map<string, AbsInfo> = new Map(), maxDepth = 6): Promise<Unit[]> {
  const out: Unit[] = [];
  const absFor = (rel: string) => {
    for (let p = rel; p; p = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') { const a = absByFolder.get(p); if (a) return { info: a, exact: p === rel }; }
    return null;
  };
  const named = (name: string, rel: string[]) => BARE_NUMBER.test(name) && rel.length > 1
    ? `${rel[rel.length - 2]}, ${/^\s*\d/.test(name) ? 'Book ' : ''}${name.trim()}` : name;
  const unit = (key: string, files: string[], nameHint: string, rel: string[]): Unit => {
    const a = absFor(key);
    return {
      key, files, nameHint, pathText: rel.slice(0, -1).join(' / '),
      absItemId: a?.info.id, absAuthor: a?.info.author,
      ...(a?.exact ? { absTitle: a.info.title, absSeries: a.info.series, absDuration: a.info.durationSec } : {}),
    };
  };
  const walk = async (dir: string, rel: string[], depth: number) => {
    let entries: import('node:fs').Dirent[];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    const audio = entries.filter(e => e.isFile() && AUDIO.test(e.name)).map(e => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const relKey = rel.join('/');
    if (audio.length) {
      const positions = audio.map(f => PART_FILE.test(f) ? null : seriesPosition(f.replace(AUDIO, '')));
      const distinct = new Set(positions.filter((p): p is SeriesPos => !!p && !p.weak).map(p => p.n));
      const multiBook = audio.length > 1 && audio.length <= MAX_BOOK_FILES && distinct.size === audio.length;
      if (!rel.length || multiBook) {
        for (const f of audio) out.push(unit(rel.length ? `${relKey}/${f}` : f, [path.join(dir, f)], named(f.replace(AUDIO, ''), [...rel, f]), [...rel, f]));
      } else if (DISC.test(rel[rel.length - 1])) {
        // "Book/CD1/…": the book is the parent; only its first disc is read.
        if (/1\s*$/.test(rel[rel.length - 1]) && rel.length > 1) {
          const parent = rel.slice(0, -1);
          out.push(unit(parent.join('/'), audio.map(f => path.join(dir, f)), named(parent[parent.length - 1], parent), parent));
        }
      } else {
        out.push(unit(relKey, audio.map(f => path.join(dir, f)), named(rel[rel.length - 1], rel), rel));
      }
    }
    if (depth >= maxDepth) return;
    for (const e of entries.filter(x => x.isDirectory() && !x.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
      await walk(path.join(dir, e.name), [...rel, e.name], depth + 1);
    }
  };
  await walk(root, [], 0);
  return out;
}

// ---- scoring ----

export type Hint = {
  title: string;          // best name for the book
  author?: string;        // Audiobookshelf's author, when known
  pathText?: string;
  pos: SeriesPos | null;
  durationSec?: number;
  transcript?: string;
  asin?: string;
  /** The file is one part of a book ("… Part 1", "Disc 2"). */
  split?: boolean;
  /** The file or folder name as found on disk. */
  rawName?: string;
  /** The library's series number and the file name's disagree ("Immortal Swordslinger 5" tagged #3). */
  conflict?: boolean;
};
export type Scored = { book: AudibleBook; score: number; parts: Record<string, number> };

const seriesKey = (name: string) => seriesName(name.replace(/\[[^\]]*\]|\([^)]*\)/g, ' '));
const surnames = (names: string[]) => names.flatMap(n => words(cleanAuthor(n) || n)).filter(w => w.length >= 3 && !/^\d+$/.test(w));

export function scoreCandidate(hint: Hint, book: AudibleBook): Scored {
  const parts: Record<string, number> = {};
  const hintWords = new Set([...words(hint.title), ...words(hint.pathText || '')]);
  const titleWords = words(book.title);
  const seriesHit = book.series.find(s => hint.pos && sameSeries(seriesKey(s.name), hint.pos.series)
    || (words(s.name).length > 0 && words(s.name).every(w => hintWords.has(w))));
  const allWords = new Set([...titleWords, ...words(book.subtitle || ''), ...book.series.flatMap(s => [...words(s.name), ...(s.n !== undefined ? [String(s.n)] : [])]),
    ...surnames(book.authors), ...surnames(book.narrators)]);
  const own = words(hint.title);
  const contain = titleWords.length ? titleWords.filter(w => hintWords.has(w)).length / titleWords.length : 0;
  const reverse = own.length ? own.filter(w => allWords.has(w)).length / own.length : 0;
  parts.title = Math.round(35 * (0.7 * contain + 0.3 * reverse));

  const known = surnames(hint.author ? [hint.author] : []);
  const authors = surnames(book.authors);
  const onPath = new Set(words(`${hint.pathText || ''} ${hint.title}`));
  // The narrator's "by Seth Ring" beats a wrong author in the library's metadata.
  const heardAuthor = !!hint.transcript && authors.some(a => words(hint.transcript!).includes(a));
  if (heardAuthor) parts.author = 20;
  else if (known.length) parts.author = authors.some(a => known.includes(a)) ? 20 : -25;
  else parts.author = authors.some(a => onPath.has(a)) ? 20 : 5;

  const n = seriesHit?.n ?? book.series[0]?.n;
  const posWords = hint.pos ? words(hint.pos.series) : [];
  // "Succubus Lord 17" listed without a series: the number sits in the title.
  const numberInTitle = !!hint.pos && posWords.length > 0 && posWords.every(w => titleWords.includes(w))
    && titleWords.includes(String(hint.pos.n)) && !(seriesHit?.n !== undefined && seriesHit.n !== hint.pos.n);
  if (hint.pos) {
    if (seriesHit && seriesHit.n !== undefined) parts.series = seriesHit.n === hint.pos.n ? 20 : hint.pos.weak ? -15 : -40;
    else if (numberInTitle) parts.series = 20;
    else if (book.series.length && n !== undefined && n !== hint.pos.n) parts.series = hint.pos.weak ? -10 : -30;
    // "Dragon's Harbor Guild 10" against Audible's only, unnumbered "Dragon's Harbor Guild": that is book 1.
    else if (hint.pos.n > 1 && posWords.length > 0 && titleWords.filter(w => !/^\d+$/.test(w)).every(w => posWords.includes(w))) parts.series = -30;
    // Book 1 of a series Audible lists without numbers (or without a series yet): nothing disagrees.
    else if (hint.pos.n === 1 && !titleWords.some(w => /^\d+$/.test(w) && w !== '1')
      && (seriesHit || (posWords.length > 0 && posWords.every(w => titleWords.includes(w))))) parts.series = 10;
    else parts.series = book.series.length ? 5 : -10;
  } else {
    // No number in the name ("Alpha Transcendent"): the title words already say which book.
    parts.series = 10;
  }

  let close = false;
  if (hint.durationSec && book.runtimeMin) {
    const minutes = Math.abs(hint.durationSec / 60 - book.runtimeMin);
    const d = minutes / book.runtimeMin;
    // Audible's runtime to within a few minutes of a 10-hour book is close to proof.
    close = d <= 0.01 || minutes <= 3;
    parts.runtime = close ? 30 : d <= 0.03 ? 25 : d <= 0.06 ? 20 : d <= 0.12 ? 10 : d <= 0.25 ? 0 : -25;
  } else parts.runtime = 8;

  if (book.language && book.language !== 'english') parts.language = -30;
  if (!close && COLLECTION.test(book.title) !== COLLECTION.test(hint.title)) parts.boxset = -30;
  if (hint.asin && hint.asin === book.asin) parts.asin = 40;
  // Part of a book: only an exact runtime (the whole book in one file after all) identifies it.
  if (hint.split && !close) parts.split = -20;
  // A GraphicAudio / dramatized production is another product than the narrated book.
  const bookDrama = DRAMATIZED.test(`${book.title} ${book.subtitle || ''}`);
  if (bookDrama !== DRAMATIZED.test(`${hint.title} ${hint.pathText || ''} ${hint.rawName || ''}`)) parts.edition = -30;
  // GraphicAudio numbers its parts as its own series ("#3" = Mist and Fury part 1): the same "1 of 2" part at the same length is the book.
  else if (bookDrama && close) {
    const part = (t: string) => /\b(?:part\s*)?(\d)\s*of\s*(\d)\b/i.exec(t)?.slice(1).join('/');
    const mine = part(`${hint.title} ${hint.rawName || ''}`);
    if (mine && mine === part(book.title)) { parts.series = 20; delete parts.split; }
  }

  if (hint.transcript) {
    const heard = new Set(words(hint.transcript));
    const tw = titleWords.filter(w => !/^\d+$/.test(w));
    let bonus = tw.length ? 12 * tw.filter(w => heard.has(w)).length / tw.length : 0;
    if (heardAuthor) bonus += 8;
    if (surnames(book.narrators).some(a => heard.has(a))) bonus += 10;
    parts.transcript = Math.round(bonus);
  }
  agreement(hint, parts, !!seriesHit);
  const score = Math.max(0, Math.min(100, Object.values(parts).reduce((a, b) => a + b, 0)));
  return { book, score, parts };
}

/**
 * Independent signals that agree make a match even when one of them is weak:
 * "Quest Academy, Book 3" is Audible's "Saviors" (Quest Academy 3, same author,
 * runtime to the minute) although the title words differ. Three of title,
 * author, series number, runtime and intro must agree and nothing may object;
 * a wrong library author ("[PZG]" uploads) is outvoted only by title + number + runtime.
 */
function agreement(hint: Hint, parts: Record<string, number>, seriesHit: boolean): void {
  const sum = Object.values(parts).reduce((a, b) => a + b, 0);
  if (sum >= IDENTIFIED || hint.conflict) return;
  if (Object.entries(parts).some(([k, v]) => k !== 'author' && v < 0)) return;
  if ((parts.series ?? 0) < 10 || (parts.runtime ?? 0) < 8) return;
  const T = parts.title >= 25, A = parts.author === 20, R = parts.runtime === 30, W = (parts.transcript ?? 0) >= 20;
  // A series named in the folder ("Ends of Magic") says which book only together with the runtime.
  const S = parts.series === 20 || (parts.series === 10 && seriesHit && !hint.pos && R);
  const count = [T, A, S, R, W].filter(Boolean).length;
  if (count < 3 || (parts.author < 0 && !(T && S && R))) return;
  parts.agree = IDENTIFIED - sum + 2 * (count - 3);
}

/** What an intro says: "… presents Fermentation, Battle Mage Farmer book 4, by Seth Ring, narrated by …". */
export function transcriptQuery(text: string): { keywords: string; author?: string } | null {
  let t = text.replace(/\s+/g, ' ').trim();
  if (!t) return null;
  // "Recorded Books presents …", "This is Audible. …": the book starts after the publisher's line.
  const intro = /^.{0,80}?\b(?:presents?|this is audible)\b[.,:]?\s*/i.exec(t);
  if (intro) t = t.slice(intro[0].length);
  const m = /^([^.!?]{2,120}?)[,.]?\s+(?:written\s+)?by\s+([A-Z][\w.'-]+(?:\s+[A-Z][\w.'-]+){0,3})/.exec(t);
  // "Culmination, Battlemage Farmer Book Nine, a fantasy-lit RPG adventure" → "Culmination": long phrases find nothing.
  if (m) return { keywords: m[1].split(/,|:/)[0].trim(), author: m[2] };
  const first = words(t).slice(0, 10).join(' ');
  return first ? { keywords: first } : null;
}

// ---- probing and transcription ----

function run(cmd: string, args: string[], maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    p.stdout.on('data', (d: Buffer) => { size += d.length; if (size <= maxBytes) chunks.push(d); else p.kill('SIGKILL'); });
    p.on('error', reject);
    p.on('close', code => code === 0 || size > 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`${cmd} failed`)));
  });
}

async function durationOf(file: string): Promise<number> {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], 4096).catch(() => Buffer.from(''));
  return Number(out.toString().trim()) || 0;
}

async function unitDuration(u: Unit): Promise<number | undefined> {
  if (u.absDuration && u.absDuration > 60) return u.absDuration;
  // A book in 120 chapter files still has a length; only absurd folders are skipped.
  if (u.files.length > 600) return undefined;
  let total = 0;
  for (const f of u.files) { const d = await durationOf(f); if (!d) return undefined; total += d; }
  return total || undefined;
}

async function transcribe(file: string, fromSec: number, seconds: number): Promise<string> {
  const pcm = await run('ffmpeg', ['-nostdin', '-v', 'error', ...(fromSec ? ['-ss', String(fromSec)] : []), '-t', String(seconds), '-i', file,
    '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], seconds * 32_000 + 64_000);
  const even = pcm.subarray(0, pcm.length - (pcm.length % 2));
  if (even.length < 32_000) return '';
  const res = await whisper.transcribeWithMetadata(even, undefined, Math.max(15, seconds / 20) * 60_000);
  return res.text.trim();
}

const transcribeStart = async (file: string) => (await transcribe(file, 0, TRANSCRIBE_SECONDS)).slice(0, 6000);

/** Minutes 5-15 (or the next chapter file when the first is short): names, places and plot for a web search. */
async function transcribeDeeper(u: Unit): Promise<string> {
  const text = await transcribe(u.files[0], TRANSCRIBE_SECONDS, DEEP_SECONDS).catch(() => '');
  if (text.length > 200 || u.files.length < 2) return text.slice(0, 12000);
  return (await transcribe(u.files[1], 0, DEEP_SECONDS).catch(() => '')).slice(0, 12000);
}

// ---- storage ----

type Row = {
  key: string; abs_item_id: string | null; name_hint: string; fingerprint: string; duration_sec: number | null;
  transcript: string | null; transcribed_at: number | null; asin: string | null; title: string | null; author: string | null;
  narrator: string | null; series: string | null; series_n: number | null; language: string | null; runtime_min: number | null;
  score: number | null; candidates: string | null; checked_at: number | null; tries: number; seen_at: number;
  method: string | null; evidence: string | null; deep_at: number | null;
};

async function fingerprint(u: Unit): Promise<string> {
  const st = await fs.stat(u.files[0]).catch(() => null);
  return `${u.files.length}:${st?.size ?? 0}:${Math.round(st?.mtimeMs ?? 0)}`;
}

/** Library "authors" that are not people: "_auto-import", "Backyard Dungeon 1, Logan Jacobs", the book's own title. */
export function realAuthor(author: string | undefined, name: string): string | undefined {
  // "[PZG]" and other release-group tags are not people either.
  if (!author || /[\d_]/.test(author) || /^\s*[[(].*[\])]\s*$/.test(author)) return undefined;
  const aw = words(author);
  return aw.length >= 3 && aw.every(w => words(name).includes(w)) ? undefined : author;
}

function hintOf(u: Unit, row: Pick<Row, 'duration_sec' | 'transcript'>): Hint {
  const absAuthor = realAuthor(u.absAuthor, `${u.nameHint} ${u.absTitle || ''}`);
  const drop = [absAuthor || '', ...u.pathText.split(' / ')].filter(Boolean);
  const title = cleanName(u.absTitle && u.absTitle !== 'Untitled' ? u.absTitle : u.nameHint, drop);
  // "Small Town Shifter 3 Part 1" is book 3: a part number is never the book number.
  const noPart = (t: string) => t.replace(SPLIT_PART, ' ').replace(/\s+/g, ' ').trim();
  // "Shadowsfinger (Dimension Apocalypse)/03 Alien World Xanthea": a bare leading number is a weak book number in the folder's series.
  const lead = /^\s*(\d{1,3})\s*(?:[-–.]\s+|\s(?=\p{L}))/u.exec(u.nameHint.replace(AUDIO, ''));
  const parent = u.pathText.split(' / ').pop() || '';
  const absPos = u.absSeries ? seriesPosition(u.absSeries) : null;
  const namePos = seriesPosition(noPart(cleanName(u.nameHint, drop)));
  // The file on disk says which book it is; a library tag that disagrees is a doubt, not the answer.
  const conflict = !!absPos && !!namePos && !namePos.weak && !absPos.weak && absPos.n !== namePos.n;
  const pos = (conflict ? namePos : absPos) || namePos || seriesPosition(noPart(title))
    || (lead && parent ? { series: seriesName(parent), n: Number(lead[1]), weak: true } : null);
  return {
    title, author: absAuthor, pathText: u.pathText, rawName: u.nameHint, pos, conflict, split: IS_SPLIT.test(u.nameHint) || IS_SPLIT.test(title),
    durationSec: row.duration_sec || undefined, transcript: row.transcript || undefined,
    asin: ASIN_IN_NAME.exec(u.nameHint)?.[1] || ASIN_IN_NAME.exec(u.key)?.[1],
  };
}

/** Candidates for a hint: ASIN first, then a few searches, best-first and de-duplicated. */
async function candidatesFor(h: Hint): Promise<Scored[]> {
  const seen = new Map<string, Scored>();
  const add = (books: AudibleBook[]) => { for (const b of books) if (!seen.has(b.asin)) seen.set(b.asin, scoreCandidate(h, b)); };
  const best = () => Math.max(0, ...[...seen.values()].map(s => s.score));
  if (h.asin) { const p = await audible.product(h.asin); if (p) add([p]); }
  const author = h.author ? (cleanAuthor(h.author) || '').split(',')[0] : undefined;
  // Search phrases, best first. An author's name inside the keywords ("Alex Penn - Castle Coeds") or a
  // wrong library author can make Audible find nothing, so every phrase is also tried without one.
  const parts = h.title.split(/\s+-\s+/);
  const phrases: [string, string | undefined][] = [];
  const tq = h.transcript ? transcriptQuery(h.transcript) : null;
  if (tq) phrases.push([tq.keywords, tq.author]);
  phrases.push([h.title, author]);
  // "Rise, My Minions 2": the series + number finds book 2 when the title search only returns book 1.
  if (h.pos) phrases.push([`${h.pos.series} ${h.pos.n}`, author]);
  // Audible finds nothing for "Dragon Emperor 21" when it does not sell 21; the series alone lists its siblings.
  if (h.pos && author) phrases.push([h.pos.series, author]);
  phrases.push([h.title, undefined]);
  // "Book 2 Painted Path": Audible finds nothing with the "Book 2" in it.
  const bare = h.title.replace(/\b(?:book|bk|vol(?:ume)?|part)\.?\s*\d+\b|^\s*\d{1,3}\s*[-–.]?\s+/gi, ' ').replace(/[\s,:-]+$/, '').replace(/\s+/g, ' ').trim();
  if (bare !== h.title) phrases.push([bare, author]);
  if (parts.length > 1) phrases.push([parts.slice(1).join(' '), author], [parts[parts.length - 1], parts.length > 2 ? undefined : parts[0]]);
  if (tq) phrases.push([tq.keywords, undefined]);
  const tried = new Set<string>();
  let calls = 0;
  for (const [q, a] of phrases) {
    if (best() >= IDENTIFIED || calls >= 6) break;
    const id = `${fold(q).replace(/[^a-z0-9]+/g, ' ').trim()}|${a ? fold(a) : ''}`;
    if (!q.trim() || q.trim().length < 3 || tried.has(id)) continue;
    tried.add(id);
    calls++;
    add(await audible.search(q, a, 10).catch(e => { if (audible.paused()) throw e; console.warn('[book-identify] audible', String(e?.message || e)); return []; }));
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

// ---- when Audible has no product: the name, confirmed elsewhere ----

/** What the names say the book is: "Backyard Dungeon" #17 by Logan Jacobs. */
export type Claim = { title: string; series?: string; n?: number; author: string };
export type Confirmed = { claim: Claim; evidence: string; author: string; series?: string };

/** A claim from the file name, when it names a book and its author is known. */
export function claimOf(h: Hint, rawName: string, candidates: Scored[]): Claim | null {
  // A library tag and file name that disagree on the number are settled by the narrator saying the name's number.
  const settled = h.conflict && !!h.pos && announces(h.transcript, h.pos.series, h.pos.n);
  if ((h.conflict && !settled) || h.split || RANGE.test(rangeText(rawName)) || COLLECTION.test(h.title) || COLLECTION.test(rawName)) return null;
  const bookWords = new Set([...words(h.title), ...(h.pos ? words(h.pos.series) : [])]);
  // Library authors like "Backyard Dungeon 1, Logan Jacobs", "_auto-import" or the title itself are not people.
  const person = (a?: string) => {
    const name = a ? (cleanAuthor(a) || a).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\s+/g, ' ').trim() : '';
    const sn = surnames([name]);
    return name && !/[\d_]/.test(name) && sn.length && !sn.some(w => bookWords.has(w)) ? name : undefined;
  };
  const heard = h.transcript ? transcriptQuery(h.transcript)?.author : undefined;
  // "Oops I Summoned a Night Demon - Tiffany Roberts": a name-like last segment of the file name.
  const segs = cleanName(rawName).split(/\s+-\s+/);
  const named = segs.length > 1 ? [segs[0], segs[segs.length - 1]].find(x => /^\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*){1,2}$/u.test(x.trim()) && !words(x).some(w => bookWords.has(w) && !surnames([x]).includes(w))) : undefined;
  // The author: the library's, else one Audible agreed with from the folder names, else the narrator's "by …", else the file name's.
  const viaPath = candidates.find(c => c.parts.author === 20)?.book.authors[0];
  // An author whose name is on disk ("Beware of Chicken - Casualfarmer") beats a library tag like "Progression Fantasy Collection Seed".
  const onDisk = (a?: string) => !!a && surnames([a]).some(w => new Set(words(`${rawName} ${h.pathText || ''}`)).has(w));
  const viaSeries = candidates.find(c => (c.parts.series ?? 0) >= 20 && onDisk(c.book.authors.find(a => !/translat/i.test(a))))?.book.authors.find(a => !/translat/i.test(a));
  const author = (onDisk(h.author) ? person(h.author) : undefined) || person(viaSeries) || person(h.author) || person(viaPath) || person(heard) || person(named) || person(h.pathText?.split(' / ')[0]);
  // "Condemned/Vasily Mahanenko - Condemned" tagged author "Condemned": the "title" is the author Audible knows, and the other way round.
  if (!author) return null;
  const writer = (c: Scored) => c.book.authors.find(a => !/translat|narrat|editor/i.test(a));
  const swapped = candidates.map(writer).find(a => a && surnames([a]).length > 0 && surnames([a]).every(w => words(h.title).includes(w)));
  if (swapped && !surnames([author]).some(w => words(h.title).includes(w))) return claimOf({ ...h, title: author, author: swapped, pos: null }, rawName, []);
  // The claim has to be about the file on disk: library metadata calling "01 Life in Shadows" "Good Intentions 3" is not evidence.
  const disk = new Set(words(`${rawName} ${h.pathText || ''}`));
  const about = [...new Set(words(`${h.title} ${h.pos?.series || ''}`).filter(w => w.length > 3 && !/^\d+$/.test(w) && !surnames([author]).includes(w)))];
  if (!about.length || about.filter(w => disk.has(w)).length * 2 < about.length) return null;
  // "Dragon Emperor 22" (a bare trailing number) counts; a leading track number in a series folder does not.
  // GraphicAudio numbers its parts as a series of its own: no book number from those names.
  const drama = DRAMATIZED.test(`${rawName} ${h.title}`);
  const pos = !drama && h.pos && (!h.pos.weak || words(h.pos.series).every(w => words(h.title).includes(w))) ? h.pos : null;
  if (pos) {
    if (!words(pos.series).length) return null;
    const title = h.title.split(/\s+-\s+/).find(p => words(pos.series).every(w => words(p).includes(w))) || h.title;
    return { title, series: pos.series, n: pos.n, author };
  }
  const own = words(h.title).filter(w => !/^\d+$/.test(w) && !surnames([author]).includes(w));
  // One-word titles ("Condemned", "Penitent") are fine when the word is a real one.
  return own.length >= 2 || own.some(w => w.length >= 5) ? { title: h.title, author } : null;
}

/** "Backyard Dungeon 17 by Logan Jacobs - Audiobook Guild" names the claimed book (and not a box set or another number). */
export function listingNames(l: Listing, c: Claim): boolean {
  const text = `${l.title} ${l.authors.join(' ')} ${l.text || ''}`;
  if (COLLECTION.test(l.title) || RANGE.test(l.title) || DRAMATIZED.test(l.title)) return false;
  const have = new Set(words(text));
  if (!surnames([c.author]).some(s => have.has(s))) return false;
  if (c.series && c.n !== undefined) {
    if (!words(c.series).every(w => have.has(w))) return false;
    // Book 1 is often listed without its number ("Kingdom of the Dragon Crystals").
    const inTitle = words(l.title).includes(String(c.n));
    // In a snippet the number has to follow the series name ("… Backyard Dungeon 17: A Reverse Portal …").
    const sw = words(c.series).map(w => w.replace(/[^a-z0-9]/g, '')).join('[^a-z0-9]+(?:[a-z0-9]+[^a-z0-9]+){0,2}?');
    const inText = !!l.text && new RegExp(`${sw}[^a-z0-9]+(?:book[^a-z0-9]+|#\\s*)?0*${c.n}(?![0-9])`).test(fold(l.text));
    if (!inTitle && !inText) return c.n === 1 && words(c.series).every(w => words(l.title).includes(w)) && !words(l.title).some(w => /^\d{1,3}$/.test(w) && !words(c.series!).includes(w));
    // "Backyard Dungeon 1" is not book 17: any other small number in the title disagrees.
    return !words(l.title).some(w => /^\d{1,3}$/.test(w) && w !== String(c.n) && !words(c.series!).includes(w));
  }
  const want = words(c.title).filter(w => !/^\d+$/.test(w) && !surnames([c.author]).includes(w));
  // "Rise, My Minions 8" is not confirmed by a listing of "Rise, My Minions!".
  const nums = words(c.title).filter(w => /^\d{1,3}$/.test(w));
  // The title words must be in the listing's title, not just its author line ("Condemned" by Vasily Mahanenko).
  const inTitle = new Set(words(l.title));
  return want.length > 0 && want.every(w => inTitle.has(w)) && nums.every(x => inTitle.has(x));
}

/** Audible's series, then Open Library, Apple Books and a web search: the first that lists the claimed book. */
/** heard: the transcript of the first minutes, when there is one. */
export async function confirmClaim(c: Claim, candidates: Scored[], heard?: string): Promise<Confirmed | null> {
  const authorOk = (b: AudibleBook) => surnames(b.authors).some(s => surnames([c.author]).includes(s));
  if (c.series && c.n !== undefined) {
    // Audible sells other books of this series by this author; this number is just not on Audible.
    const sib = candidates.map(x => x.book).find(b => authorOk(b) && (!b.language || b.language === 'english') && !COLLECTION.test(b.title)
      && (b.series.some(s => sameSeries(seriesKey(s.name), c.series!))
        || (words(c.series!).length > 0 && words(c.series!).every(w => words(b.title).includes(w)))));
    // Audible sells this very number and its length is nowhere near the file's: the file is something else (an omnibus, another book).
    if (candidates.some(x => x.book.series.some(s => sameSeries(seriesKey(s.name), c.series!) && s.n === c.n) && (x.parts.runtime ?? 0) < 0)) return null;
    if (sib) return { claim: c, evidence: `Audible lists the series (${sib.title})`, author: sib.authors[0], series: sib.series[0]?.name || c.series };
    // The recording itself says what it is.
    if (announces(heard, c.series, c.n)) return { claim: c, evidence: `The narrator announces ${c.title}`, author: c.author };
  }
  const query = c.series && c.n !== undefined ? `${c.series} ${c.n}` : c.title;
  const surname = surnames([c.author]).slice(-1)[0];
  const tries: [Listing['source'], () => Promise<Listing[]>][] = [
    ['openlibrary', () => sources.openLibrary(query, surname)],
    ['itunes', () => sources.itunes(`${query} ${c.author}`)],
    ['web', () => sources.web(`"${query}" ${c.author} audiobook`)],
  ];
  for (const [name, fetch] of tries) {
    if (sources.paused(name)) continue;
    const hit = (await fetch().catch(() => [])).find(l => listingNames(l, c));
    if (hit) return { claim: c, evidence: `${name === 'openlibrary' ? 'Open Library' : name === 'itunes' ? 'Apple Books' : 'Web'}: ${hit.title.slice(0, 120)}`, author: c.author };
  }
  return null;
}

/** "Building Harbor Town 8" → "Building Harbor Town": the series as the file spells it. */
const seriesLabel = (c: Claim): string | null => {
  if (!c.series) return null;
  const t = c.title.replace(/[\s,:(-]*(?:book|bk|vol(?:ume)?\.?|#)?\s*\d{1,3}\b.*$/i, '').trim();
  return t && words(t).join(' ') === words(c.series).join(' ') ? t : c.series;
};

type Suggestion = { title: string; author?: string; series?: string; n?: number };
const asSuggestion = (raw: string): Suggestion | null => {
  try {
    const j = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
    if (!j || typeof j.title !== 'string' || !j.title.trim() || j.unknown) return null;
    const n = Number(j.n ?? j.book);
    return { title: j.title.trim(), author: typeof j.author === 'string' ? j.author.trim() : undefined,
      series: typeof j.series === 'string' && j.series.trim() ? j.series.trim() : undefined, n: Number.isFinite(n) && n > 0 ? n : undefined };
  } catch { return null; }
};
const aiReady = () => !!config.deepseek.apiKey;
const askAi = (system: string, user: string) => ai.instruct(system, user, 0.1, { provider: 'external', json: true, fast: true, maxTokens: 300 });

/** DeepSeek reads the names (and intro) like a librarian would: "asscension of path" is The Path of Ascension by C. Mantis. */
async function aiSuggest(u: Unit, h: Hint): Promise<Suggestion | null> {
  const facts = [`File/folder: ${u.key}`, u.absTitle ? `Library title: ${u.absTitle}` : '', u.absAuthor ? `Library author (may be wrong): ${u.absAuthor}` : '',
    h.durationSec ? `Length: ${Math.round(h.durationSec / 60)} minutes` : '', h.transcript ? `Start of the recording: ${h.transcript.slice(0, 1500)}` : ''].filter(Boolean).join('\n');
  return asSuggestion(await askAi('You identify English audiobooks from messy file names. Reply with JSON {"title","author","series","n"} for the single book this is '
    + '(n = its number in the series, or null), or {"unknown":true} when you cannot tell. Never guess an author you do not know.', facts).catch(() => ''));
}

/** Minutes 5-15 into the book → names and places → a web search → DeepSeek picks the book from the results. */
async function aiFromStory(u: Unit, h: Hint, story: string): Promise<Suggestion | null> {
  const q = await askAi('From an audiobook excerpt, write one web search query (max 12 words) that would find which book it is: distinctive character names, '
    + 'places, magic systems, plus the word audiobook. JSON {"query"}.', `${u.absAuthor ? `Author maybe: ${u.absAuthor}\n` : ''}Excerpt:\n${story.slice(0, 5000)}`)
    .then(r => { try { return String(JSON.parse(r).query || ''); } catch { return ''; } }).catch(() => '');
  if (!q.trim() || sources.paused('web')) return null;
  const results = await sources.web(q).catch(() => []);
  if (!results.length) return null;
  return asSuggestion(await askAi('Pick the audiobook these search results point to, given the excerpt and file name. JSON {"title","author","series","n"} or {"unknown":true}.',
    `File: ${u.key}\nSearch results:\n${results.map(r => `- ${r.title}${r.text ? ` — ${r.text.slice(0, 160)}` : ''}`).join('\n')}\nExcerpt:\n${story.slice(0, 1500)}`).catch(() => ''));
}

/** A suggestion counts only when Audible's runtime agrees, or the name agrees and another catalogue lists it. */
async function verifySuggestion(s: Suggestion, h: Hint, rawName: string): Promise<{ scored?: Scored; confirmed?: Confirmed } | null> {
  const nameNumber = h.pos && !h.pos.weak ? h.pos.n : undefined;
  if (nameNumber !== undefined && s.n !== undefined && s.n !== nameNumber) return null;
  // A book number the name does not carry is DeepSeek's guess ("asscension of path" is an omnibus, not book 4).
  if (nameNumber === undefined && s.n !== undefined) s = { ...s, n: undefined, series: undefined, title: s.title.replace(/[\s,:(-]*(?:book|vol(?:ume)?\.?|#)\s*\d{1,3}\b.*$/i, '').trim() || s.title };
  // "My_Vampire_System_1_200" (chapters 1-200), "Books 1-6", "Book 1+2": only Audible's runtime can say which product that is.
  const many = RANGE.test(rangeText(rawName)) || COLLECTION.test(rawName);
  const sh: Hint = { ...h, title: s.title, author: s.author || h.author, pos: s.series && s.n !== undefined ? { series: seriesName(s.series), n: s.n } : h.pos, conflict: false };
  const found = await candidatesFor(sh).catch(e => { if (audible.paused()) throw e; return []; });
  // Rescored against the real file: the runtime has to match to the minute.
  const scored = found.map(c => scoreCandidate({ ...sh, author: s.author || h.author }, c.book)).sort((a, b) => b.score - a.score)[0];
  if (scored && scored.score >= IDENTIFIED && scored.parts.runtime === 30) return { scored };
  if (many) return null;
  // Without a runtime match the suggestion has to share words with what is on disk.
  const disk = new Set(words(`${rawName} ${h.pathText || ''} ${h.transcript || ''}`));
  if (!words(`${s.title} ${s.series || ''}`).some(w => w.length > 3 && disk.has(w)) || !s.author) return null;
  const claim: Claim = s.series && s.n !== undefined ? { title: s.title, series: seriesName(s.series), n: s.n, author: s.author } : { title: s.title, author: s.author };
  const confirmed = await confirmClaim(claim, found, h.transcript);
  return confirmed ? { confirmed } : null;
}

// ---- the background job ----

const RESCAN_MS = 60 * 60_000;
const RETRY_MS = 14 * 86400_000;
// Whisper runs on the GPU (5 min of audio in ~3 s), so listening is cheap; Audible's spacing sets the pace.
export const identifyTuning = { unitsPerRun: 20, transcriptsPerRun: 8, aiPerRun: 8, deepPerRun: 3 };
let lastScan = 0;
let running: Promise<void> | null = null;
let units = new Map<string, Unit>();

async function scan(): Promise<void> {
  const books = abs.configured() ? await abs.allBooks('book').catch(() => []) : [];
  const byFolder = new Map<string, AbsInfo>();
  for (const b of books) {
    const rel = abs.bookFolder(b.id);
    if (rel) byFolder.set(rel.replace(/^\/+|\/+$/g, ''), { id: b.id, title: b.title, author: b.author, series: b.series, durationSec: b.durationSec });
  }
  const found = await enumerateUnits(config.audiobooksDir, byFolder);
  if (!found.length) return;
  const now = Date.now();
  const get = db.prepare('SELECT fingerprint FROM library_books WHERE key=?');
  const insert = db.prepare(`INSERT INTO library_books (key, abs_item_id, name_hint, fingerprint, seen_at) VALUES (?,?,?,?,?)`);
  const touch = db.prepare('UPDATE library_books SET seen_at=?, abs_item_id=? WHERE key=?');
  const reset = db.prepare(`UPDATE library_books SET fingerprint=?, name_hint=?, abs_item_id=?, seen_at=?, duration_sec=NULL, transcript=NULL,
    transcribed_at=NULL, checked_at=NULL, score=NULL, asin=NULL, tries=0 WHERE key=?`);
  for (const u of found) {
    const fp = await fingerprint(u);
    const row = get.get(u.key) as { fingerprint: string } | undefined;
    if (!row) insert.run(u.key, u.absItemId || null, u.nameHint, fp, now);
    else if (row.fingerprint !== fp) reset.run(fp, u.nameHint, u.absItemId || null, now, u.key);
    else touch.run(now, u.absItemId || null, u.key);
  }
  // Books that left the share leave the table.
  db.prepare('DELETE FROM library_books WHERE seen_at < ?').run(now - 3 * RESCAN_MS);
  units = new Map(found.map(u => [u.key, u]));
  lastScan = now;
}

export type Budget = { transcripts: number; ai: number; deep: number };
type Outcome = { method: 'audible' | 'name' | 'ai' | 'none'; scored?: Scored; confirmed?: Confirmed; evidence?: string };

/** Identify one book: Audible → the name confirmed elsewhere → the intro → DeepSeek → minutes 5-15 and a web search. */
export async function identifyOne(u: Unit, row: Row, budget: Budget): Promise<void> {
  let duration = row.duration_sec;
  if (duration == null) duration = (await unitDuration(u)) ?? null;
  let transcript = row.transcript;
  let transcribed = false;
  let deepAt: number | null = null;
  let h = hintOf(u, { duration_sec: duration, transcript });
  let candidates = await candidatesFor(h);
  let out: Outcome = { method: 'none' };
  const settle = async (): Promise<boolean> => {
    if ((candidates[0]?.score ?? 0) >= IDENTIFIED) { out = { method: 'audible', scored: candidates[0] }; return true; }
    const claim = claimOf(h, u.nameHint, candidates);
    const confirmed = claim ? await confirmClaim(claim, candidates, h.transcript) : null;
    if (confirmed) { out = { method: 'name', confirmed, evidence: confirmed.evidence }; return true; }
    return false;
  };
  const tryAi = async (s: Suggestion | null, how: string): Promise<boolean> => {
    const v = s ? await verifySuggestion(s, h, u.nameHint) : null;
    if (v?.scored) { out = { method: 'ai', scored: v.scored, evidence: `${how}; Audible's runtime matches` }; return true; }
    if (v?.confirmed) { out = { method: 'ai', confirmed: v.confirmed, evidence: `${how}; ${v.confirmed.evidence}` }; return true; }
    return false;
  };
  let ok = await settle();
  if (!ok && transcript == null && budget.transcripts > 0 && config.whisper.url) {
    budget.transcripts--;
    transcript = await transcribeStart(u.files[0]).catch(() => '');
    transcribed = true;
    h = hintOf(u, { duration_sec: duration, transcript });
    candidates = await candidatesFor(h);
    ok = await settle();
  }
  if (!ok && aiReady() && budget.ai > 0) {
    budget.ai--;
    ok = await tryAi(await aiSuggest(u, h), 'DeepSeek read the names');
  }
  // Still unknown after the intro: listen further, search the web for what happens in it.
  if (!ok && transcript != null && row.deep_at == null && aiReady() && config.whisper.url && budget.deep > 0 && !sources.paused('web')) {
    budget.deep--;
    deepAt = Date.now();
    const story = await transcribeDeeper(u);
    if (story) ok = await tryAi(await aiFromStory(u, h, story), 'Found by searching what is said 5-15 minutes in');
  }
  const b = out.scored?.book;
  const c = out.confirmed;
  const best = out.scored || candidates[0];
  const guess = b || (!c ? best?.book : undefined);
  db.prepare(`UPDATE library_books SET duration_sec=?, transcript=?, transcribed_at=COALESCE(?, transcribed_at), asin=?, title=?, author=?, narrator=?,
    series=?, series_n=?, language=?, runtime_min=?, score=?, candidates=?, checked_at=?, tries=tries+1, method=?, evidence=?, deep_at=COALESCE(?, deep_at) WHERE key=?`).run(
    duration, transcript, transcribed ? Date.now() : null,
    c ? null : guess?.asin ?? null,
    c ? c.claim.title : guess?.title ?? null,
    c ? c.author : guess?.authors.join(', ') || null,
    c ? null : guess?.narrators.slice(0, 4).join(', ') || null,
    c ? c.series ?? seriesLabel(c.claim) : guess?.series[0]?.name ?? null,
    c ? c.claim.n ?? null : guess?.series[0]?.n ?? null,
    c ? 'english' : guess?.language ?? null, c ? null : guess?.runtimeMin ?? null,
    out.method === 'none' ? best?.score ?? 0 : Math.max(IDENTIFIED, out.scored?.score ?? IDENTIFIED),
    JSON.stringify(candidates.slice(0, 3).map(x => ({ asin: x.book.asin, title: x.book.title, series: x.book.series[0], score: x.score, parts: x.parts }))),
    Date.now(), out.method, out.evidence ?? null, deepAt, u.key);
}

/** One background run: rescan hourly, then identify a handful of books. */
export function tick(): Promise<void> {
  return running ||= (async () => {
    if (!lastScan || Date.now() - lastScan > RESCAN_MS || !units.size) await scan();
    const listen = config.whisper.url ? 1 : 0;
    const deep = listen && aiReady() ? 1 : 0;
    const pick = (where: string, limit: number, ...args: unknown[]) =>
      db.prepare(`SELECT * FROM library_books WHERE ${where} ORDER BY checked_at IS NOT NULL, checked_at LIMIT ?`).all(...args, limit) as Row[];
    const n = identifyTuning.unitsPerRun;
    // New books; books checked by an older version of these rules; then the slow passes, a few per run.
    const due = new Map<string, Row>();
    for (const r of [
      ...pick('checked_at IS NULL', n),
      ...pick('checked_at IS NOT NULL AND method IS NULL', n),
      ...pick(`score < ? AND transcript IS NULL AND ? = 1`, identifyTuning.transcriptsPerRun, IDENTIFIED, listen),
      ...pick(`score < ? AND transcript IS NOT NULL AND deep_at IS NULL AND ? = 1`, identifyTuning.deepPerRun, IDENTIFIED, deep),
      ...pick(`(score < ? OR method IN ('name', 'ai')) AND checked_at < ?`, n, IDENTIFIED, Date.now() - RETRY_MS),
    ]) if (due.size < n + identifyTuning.transcriptsPerRun + identifyTuning.deepPerRun) due.set(r.key, r);
    const budget: Budget = { transcripts: identifyTuning.transcriptsPerRun, ai: identifyTuning.aiPerRun, deep: identifyTuning.deepPerRun };
    for (const row of due.values()) {
      const u = units.get(row.key);
      if (!u) continue;
      if (audible.paused()) break;
      try {
        await identifyOne(u, row, budget);
      } catch (e) {
        if (audible.paused()) break;
        console.warn('[book-identify]', row.key, String((e as Error)?.message || e));
        db.prepare('UPDATE library_books SET checked_at=?, tries=tries+1, method=COALESCE(method, ?) WHERE key=?').run(Date.now(), 'none', row.key);
      }
    }
  })().finally(() => { running = null; });
}

// ---- results ----

/** Identified books as library holdings (title, author, "Series #n"). */
export function identifiedHoldings(): { title: string; author?: string; series?: string }[] {
  const rows = db.prepare('SELECT title, author, series, series_n FROM library_books WHERE score >= ? AND title IS NOT NULL').all(IDENTIFIED) as Row[];
  return rows.map(r => ({ title: r.title!, author: r.author || undefined, series: r.series ? `${r.series}${r.series_n != null ? ` #${r.series_n}` : ''}` : undefined }));
}

/** Audiobookshelf item → its place in a series, for items that are one recognised book. */
export function identifiedPlaces(): Map<string, { series: string; n: number }> {
  // Several files under one item are several books: then the item has no single place.
  const rows = db.prepare(`SELECT abs_item_id AS id, MIN(series) AS series, MIN(series_n) AS n FROM library_books
    WHERE abs_item_id IS NOT NULL GROUP BY abs_item_id
    HAVING COUNT(*) = 1 AND MIN(score) >= ? AND MIN(series) IS NOT NULL AND MIN(series_n) IS NOT NULL`)
    .all(IDENTIFIED) as { id: string; series: string; n: number }[];
  return new Map(rows.map(r => [r.id, { series: r.series, n: Number(r.n) }]));
}

export function status() {
  const count = (sql: string, ...args: unknown[]) => (db.prepare(`SELECT COUNT(*) AS n FROM library_books ${sql}`).get(...args) as any).n as number;
  const list = (where: string, order: string) => (db.prepare(`SELECT key, name_hint, title, series, series_n, author, score, transcript IS NOT NULL AS heard, abs_item_id, method, evidence
    FROM library_books WHERE ${where} ORDER BY ${order} LIMIT 300`).all(IDENTIFIED) as any[]).map(r => ({
    key: r.key, name: r.name_hint, guess: r.title ? { title: r.title, series: r.series, n: r.series_n, author: r.author } : null,
    score: r.score, heard: !!r.heard, absItemId: r.abs_item_id || undefined, method: r.method || undefined, evidence: r.evidence || undefined }));
  return {
    total: count(''),
    identified: count('WHERE score >= ?', IDENTIFIED),
    byName: count("WHERE score >= ? AND method IN ('name', 'ai')", IDENTIFIED),
    pending: count('WHERE checked_at IS NULL'),
    transcribed: count('WHERE transcript IS NOT NULL'),
    unsureTotal: count('WHERE checked_at IS NOT NULL AND score < ?', IDENTIFIED),
    unsure: list('checked_at IS NOT NULL AND score < ?', 'score DESC'),
    named: list("score >= ? AND method IN ('name', 'ai')", 'checked_at DESC'),
    paused: audible.paused(),
  };
}

/** For dry runs on staging: rescan, and the books found. */
export const _debug = { scan, units: () => units };
