import { transcribeSegment } from './subtitle-segments.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { db, notify } from '../lib/db.js';
import * as jf from './jellyfin.js';
import * as whisper from './whisper.js';
import { instruct } from './ai.js';
import { rowToUser } from '../lib/auth.js';
import * as writes from './storage-write.js';
import { assertFileAllowed } from './policy.js';
import { isUsableTranscript } from '../lib/transcript.js';
import { SUBTITLE_FETCH, mediaBytes } from './media-proxy.js';
import { assertContentFeature, assertJellyfinItemFeature, type JellyfinContentFeature } from './content-access.js';
import {
  assertTranslationProviderAllowed, languageName, type TranslationProvider,
} from './translation-preferences.js';

export type SubtitleSource = { type: 'jf'; mediaSourceId: string; index: number } | { type: 'custom'; id: string };
/** Client-supplied job source: reject junk before it becomes a queued job row or a Jellyfin URL. */
export function isSubtitleSource(itemId: unknown, source: any): source is SubtitleSource {
  if (!source || typeof source !== 'object') return false;
  if (source.type === 'custom') return (typeof source.id === 'string' || typeof source.id === 'number') && /^[A-Za-z0-9_-]{1,64}$/.test(String(source.id));
  const index = typeof source.index === 'number' ? source.index : /^\d{1,6}$/.test(String(source.index)) ? Number(source.index) : NaN;
  return source.type === 'jf' && jf.validSubtitleSource(itemId, source.mediaSourceId, index);
}
type Cue = { start: number; end: number; text: string };
type JobTask = { id: string; userId: number; itemId: string; run: (jobId: string) => Promise<string> };
type JobPayload =
  | { kind: 'generate'; itemId: string }
  | { kind: 'translate'; itemId: string; source: SubtitleSource; targetLang: string; provider?: TranslationProvider }
  | { kind: 'sync'; itemId: string; source: SubtitleSource };

const queue: JobTask[] = [];
let active = false;

const uid = (p: string) => `${p}_${Date.now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
const full = (filename: string) => path.join(config.subtitlesDir, path.basename(filename));
const now = () => new Date().toISOString();
const fmt = (s: number) => {
  // Round once, in whole milliseconds: 5.9996 s is 00:00:06.000, never 00:00:05.1000 (browsers drop such a line).
  const total = Math.max(0, Math.round(s * 1000));
  const h = Math.floor(total / 3_600_000), m = Math.floor(total / 60_000) % 60, sec = Math.floor(total / 1000) % 60, ms = total % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
};

export function list(itemId: string, userId: number) {
  return db.prepare(`SELECT id,lang,label,origin,created_at createdAt FROM subtitles
    WHERE item_id=? AND created_by=? ORDER BY created_at DESC`).all(itemId, userId);
}

export async function authorizeSubtitleItem(userId: number, itemId: string): Promise<JellyfinContentFeature> {
  const row = db.prepare('SELECT * FROM users WHERE id=? AND disabled_at IS NULL').get(userId) as any;
  if (!row) throw Object.assign(new Error('account_deactivated'), { status: 403 });
  const item = await jf.itemDetail(itemId);
  return assertJellyfinItemFeature(rowToUser(row), item);
}

function assertSubtitleFeatureStillEnabled(userId: number, feature: JellyfinContentFeature): void {
  const row = db.prepare('SELECT * FROM users WHERE id=? AND disabled_at IS NULL').get(userId) as any;
  if (!row) throw new Error('job_cancelled');
  assertContentFeature(rowToUser(row), feature);
}

async function insertSubtitle(itemId: string, lang: string, label: string, origin: string, userId: number, vtt: string,
  feature: JellyfinContentFeature) {
  const id = uid('sub');
  const filename = `${id}.vtt`;
  const bytes = Buffer.from(vtt);
  assertFileAllowed(filename, bytes.length);
  const row = db.prepare('SELECT * FROM users WHERE id=? AND disabled_at IS NULL').get(userId);
  if (!row) throw new Error('user_not_found');
  assertContentFeature(rowToUser(row), feature);
  const reservation = await writes.reserveStorage(rowToUser(row), bytes.length);
  const destination = full(filename);
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await fs.promises.rename(temporary, destination);
    db.prepare('INSERT INTO subtitles (id,item_id,lang,label,origin,filename,created_by) VALUES (?,?,?,?,?,?,?)')
      .run(id, itemId, lang || 'und', label, origin, filename, userId);
    return { id, lang: lang || 'und', label, origin, createdAt: now() };
  } catch (error) {
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
    await fs.promises.rm(destination, { force: true }).catch(() => {});
    throw error;
  } finally { writes.releaseStorage(reservation); }
}

const JOB_FAILURES: Record<string, string> = {
  subtitle_translation_failed: 'The translator gave no usable answer. Try again: the lines that were already translated are kept.',
  translation_provider_changed: 'Your translation engine changed in Settings. Start again with the new one.',
  external_translation_provider_unavailable: 'The cloud translator is switched off or not allowed for you.',
  local_translation_provider_unavailable: 'The local translator is not set up.',
  ai_disabled: 'AI tools are switched off for your account.',
  job_cancelled: 'This job was stopped.',
};

/** Failure codes are for the program; the family reads this in notifications and Activity. */
export function jobFailureText(error: unknown): string {
  const message = String((error as any)?.message || '');
  return JOB_FAILURES[message] || message || 'Something went wrong with these subtitles. Please try again.';
}

function enqueue(userId: number, prompt: string, payload: JobPayload, run: (jobId: string) => Promise<string>) {
  const pending = db.prepare("SELECT COUNT(*) count FROM jobs WHERE user_id=? AND type='subtitles' AND status IN ('queued','running')")
    .get(userId) as any;
  if (Number(pending?.count || 0) >= 5) throw Object.assign(new Error('too_many_active_subtitle_jobs'), { status: 429 });
  const id = uid('job');
  db.prepare('INSERT INTO jobs (id,user_id,type,status,prompt,payload,progress) VALUES (?,?,?,?,?,?,0)')
    .run(id, userId, 'subtitles', 'queued', prompt, JSON.stringify(payload));
  queue.push({ id, userId, itemId: payload.itemId, run });
  drain();
  return id;
}

/** The same address as the job itself has in Activity. */
const videoLink = (itemId: string) => `/movies?item=${encodeURIComponent(itemId)}`;
const videoName = async (itemId: string) => {
  const item = await jf.itemDetail(itemId).catch(() => null);
  return [item?.seriesName, item?.name].filter(Boolean).join(': ') || 'Your video';
};

async function drain() {
  if (active) return;
  const task = queue.shift();
  if (!task) return;
  active = true;
  const claimed = db.prepare(`UPDATE jobs SET status='running', progress=0 WHERE id=? AND status='queued' AND EXISTS
    (SELECT 1 FROM users WHERE id=jobs.user_id AND disabled_at IS NULL)`).run(task.id);
  if (!claimed.changes) { active = false; drain(); return; }
  try {
    const sid = await task.run(task.id);
    const completed = db.prepare(`UPDATE jobs SET status='done', progress=1, result_urls=?, finished_at=datetime('now')
      WHERE id=? AND status='running' AND EXISTS
        (SELECT 1 FROM users WHERE id=jobs.user_id AND disabled_at IS NULL)`).run(JSON.stringify([sid]), task.id);
    if (completed.changes) db.prepare('DELETE FROM subtitle_segments WHERE job_id=?').run(task.id);
    if (completed.changes) notify(task.userId, 'Subtitles ready',
      `${await videoName(task.itemId)}. Choose them under Subtitles in the player.`, 'success', videoLink(task.itemId), { category: 'jobs' });
  } catch (e: any) {
    const msg = jobFailureText(e);
    const failed = db.prepare("UPDATE jobs SET status='error', error=?, finished_at=datetime('now') WHERE id=? AND status='running'")
      .run(msg, task.id);
    if (failed.changes) notify(task.userId, 'Subtitles failed', `${await videoName(task.itemId)}. ${msg}`, 'error', videoLink(task.itemId), { category: 'jobs' });
  } finally {
    active = false;
    drain();
  }
}

function progress(id: string, p: number, feature: JellyfinContentFeature) {
  const owner = db.prepare(`SELECT u.* FROM jobs j JOIN users u ON u.id=j.user_id
    WHERE j.id=? AND j.status='running' AND u.disabled_at IS NULL`).get(id) as any;
  if (!owner) throw new Error('job_cancelled');
  assertContentFeature(rowToUser(owner), feature);
  const updated = db.prepare(`UPDATE jobs SET progress=? WHERE id=? AND status='running' AND EXISTS
    (SELECT 1 FROM users WHERE id=jobs.user_id AND disabled_at IS NULL)`)
    .run(Math.max(0, Math.min(0.99, p)), id);
  if (!updated.changes) throw new Error('job_cancelled');
}

export async function resolveMediaPath(itemId: string): Promise<string> {
  const p = await jf.itemPath(itemId).catch(() => '');
  const exists = async (candidate: string) => {
    try { await fs.promises.access(candidate); return true; } catch { return false; }
  };
  // Jellyfin reports paths as ITS container sees them; MEDIA_PATH_MAP
  // ("/data/movies=/media/Films,...") translates known prefixes to ours.
  for (const pair of config.mediaPathMap.split(',')) {
    const eq = pair.indexOf('=');
    if (eq < 1) continue;
    const from = pair.slice(0, eq).trim(), to = pair.slice(eq + 1).trim();
    if (from && to && p.startsWith(from)) {
      const candidate = path.join(to, p.slice(from.length));
      if (await exists(candidate)) return candidate;
    }
  }
  const parts = p.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const candidate = path.join(config.mediaRoot, ...parts.slice(i));
    if (await exists(candidate)) return candidate;
  }
  return jf.directVideoStreamUrl(itemId);
}

// Nobody reads ffmpeg's messages. On a pipe, a damaged film fills it with warnings and ffmpeg then waits forever.
const QUIET = { stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };

function ffmpegPcm(src: string) {
  return spawn('ffmpeg', ['-nostdin', '-v', 'error', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], QUIET);
}

async function durationSec(itemId: string, src: string) {
  const probed = await new Promise<number>(resolve => {
    const p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', src], QUIET);
    let out = '';
    p.stdout.on('data', d => out += d);
    p.on('close', () => resolve(Number(out.trim()) || 0));
    p.on('error', () => resolve(0));
  });
  if (probed) return probed;
  const d = await jf.itemDetail(itemId).catch(() => null as any);
  return d?.runtimeTicks ? d.runtimeTicks / 1e7 : 0;
}

function rms(frame: Buffer) {
  let sum = 0;
  for (let i = 0; i + 1 < frame.length; i += 2) { const v = frame.readInt16LE(i) / 32768; sum += v * v; }
  return Math.sqrt(sum / Math.max(1, frame.length / 2));
}

function canonicalDetectedLanguage(value: unknown): string | undefined {
  const raw = String(value || '').trim().replace(/_/g, '-');
  if (!raw || raw.length > 35 || !/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(raw)) return undefined;
  try { return Intl.getCanonicalLocales(raw)[0]; } catch { return undefined; }
}

function splitText(text: string) {
  // Japanese and Chinese end a sentence without a space; "3.5" is not the end of one.
  const sentences = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?\u2026])\s+|(?<=[\u3002\uFF01\uFF1F])/u);
  const pieces: string[] = [];
  for (const s of sentences.map(x => x.trim()).filter(Boolean)) {
    if (s.length <= 84) pieces.push(s);
    else {
      let cur = '';
      for (const w of s.split(/\s+/).flatMap(word => word.length > 84 ? word.match(/.{1,40}/gu) || [word] : [word])) {
        if ((cur + ' ' + w).trim().length > 84 && cur) { pieces.push(cur); cur = w; }
        else cur = (cur + ' ' + w).trim();
      }
      if (cur) pieces.push(cur);
    }
  }
  return pieces.length ? pieces : [text.trim()];
}

function wrap(text: string) {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > 42 && cur && lines.length < 1) { lines.push(cur); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 2).join('\n');
}

/** First and last frame (20 ms each) with sound clearly above the quiet of this piece, so a line appears when it is spoken. */
export function voicedRange(levels: number[]): { from: number; to: number } {
  const loud = Math.max(0.006, [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.95)] * 0.15 || 0);
  const first = levels.findIndex(level => level > loud);
  if (first < 0) return { from: 0, to: levels.length };
  let last = levels.length - 1;
  while (levels[last] <= loud) last--;
  const from = Math.max(0, first - 10), to = Math.min(levels.length, last + 26); // 0.2 s before, 0.5 s after
  return to - from >= 50 ? { from, to } : { from, to: Math.min(levels.length, from + 50) };
}

export function cuesForSegment(start: number, end: number, text: string): Cue[] {
  const parts = splitText(text);
  const total = parts.reduce((n, p) => n + p.length, 0) || 1, span = end - start;
  const wanted = parts.map(p => Math.max(1, span * (p.length / total)));
  // Many short sentences in a few seconds: everybody gets a little less, so that none falls off the end.
  const fit = Math.min(1, span / wanted.reduce((n, seconds) => n + seconds, 0));
  let t = start;
  return parts.map((p, i) => {
    const share = wanted[i] * fit;
    const cue = { start: t, end: Math.min(end, t + Math.min(7, share)), text: wrap(p) };
    t += share; // a slow speaker: the next line waits for its own turn, also when this one is already gone
    return cue;
  }).filter(c => c.end > c.start + 0.05);
}

/** An empty line ends a cue in VTT, and an arrow starts one: neither may come from the text itself. */
const cueBody = (text: string) => text.replace(/\r/g, '').replace(/-->/g, '\u2192').split('\n').map(line => line.trim()).filter(Boolean).join('\n');

export function toVtt(cues: Cue[]) {
  return 'WEBVTT\n\n' + cues.map((c, i) => `${i + 1}\n${fmt(c.start)} --> ${fmt(c.end)}\n${cueBody(c.text)}\n`).join('\n');
}

async function generate(jobId: string, itemId: string, userId: number) {
  const feature = await authorizeSubtitleItem(userId, itemId);
  const src = await resolveMediaPath(itemId);
  progress(jobId, 0.01, feature);
  if (!await whisper.available()) throw new Error('The speech recogniser is offline. Please try again later.');
  const dur = await durationSec(itemId, src);
  progress(jobId, 0.02, feature);
  const proc = ffmpegPcm(src);
  const exited = new Promise<number | null>(resolve => { proc.once('close', resolve); proc.once('error', () => resolve(-1)); });
  const cues: Cue[] = [];
  const detectedLanguages = new Map<string, number>();
  let failedSegments = 0, failedInARow = 0;
  let carry = Buffer.alloc(0), frames: { b: Buffer; r: number; t: number }[] = [], frameNo = 0;
  const cut = async (take: number) => {
    const seg = frames.splice(0, take);
    const avg = seg.reduce((n, f) => n + f.r, 0) / Math.max(1, seg.length);
    const start = seg[0]?.t || 0, end = (seg.at(-1)?.t || start) + 0.02;
    if (avg < 0.004) return;
    const audio = Buffer.concat(seg.map(f => f.b));
    const key = `${start}:${end}:${crypto.createHash('sha256').update(audio).digest('hex')}`;
    const transcript = await transcribeSegment(jobId, key, audio,
      () => progress(jobId, dur ? 0.02 + (end / dur) * 0.96 : 0.02, feature));
    if (!transcript) {
      failedSegments++;
      // Every attempt can take a minute. Do not hold up everybody's subtitles for hours when the recogniser is gone.
      if (++failedInARow >= 5) throw new Error('The speech recogniser stopped answering. Try again later: finished parts are kept.');
      return;
    }
    failedInARow = 0;
    const text = transcript.text;
    const detectedLanguage = canonicalDetectedLanguage(transcript.language);
    if (isUsableTranscript(text)) {
      const spoken = voicedRange(seg.map(f => f.r));
      cues.push(...cuesForSegment(start + spoken.from * 0.02, start + spoken.to * 0.02, text));
      if (detectedLanguage) {
        detectedLanguages.set(detectedLanguage, (detectedLanguages.get(detectedLanguage) || 0) + Math.max(0.02, end - start));
      }
    }
    if (dur) progress(jobId, 0.02 + (end / dur) * 0.96, feature);
  };
  try {
  for await (const chunk of proc.stdout) {
    carry = Buffer.concat([carry, chunk as Buffer]);
    while (carry.length >= 640) {
      const b = carry.subarray(0, 640); carry = carry.subarray(640);
      frames.push({ b, r: rms(b), t: frameNo * 0.02 }); frameNo++;
      if (frames.length >= 300) {
        let best = 300, bestR = Infinity;
        const max = Math.min(frames.length - 15, 1100);
        for (let i = 300; i <= max; i++) {
          const r = frames.slice(i - 15, i).reduce((n, f) => n + f.r, 0) / 15;
          if (r < bestR) { bestR = r; best = i; }
        }
        if (bestR < 0.006 || frames.length >= 1100) await cut(best);
      }
    }
  }
  if (frames.length >= 50) await cut(frames.length);
  if (await exited !== 0) throw new Error('The sound of this video could not be read.');
  } finally { if (proc.exitCode === null) proc.kill(); }
  if (proc.exitCode && proc.exitCode !== 0) throw new Error('The sound of this video could not be read.');
  if (failedSegments) throw new Error(`Subtitles incomplete: ${failedSegments} audio segment(s) could not be transcribed. Retry to repair the missing passages; completed transcription is saved.`);
  if (!cues.length) throw new Error('No speech was found in this video.');
  progress(jobId, 0.99, feature);
  const detectedLanguage = [...detectedLanguages.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || 'und';
  const label = detectedLanguage === 'und' ? 'Auto-detected (AI)' : `${languageName(detectedLanguage)} (AI)`;
  const row = await insertSubtitle(itemId, detectedLanguage, label, 'generated', userId, toVtt(cues), feature);
  return row.id;
}

export function generateSubtitles(itemId: string, userId: number) {
  return enqueue(userId, `generate:${itemId}`, { kind: 'generate', itemId }, jobId => generate(jobId, itemId, userId));
}

function parseTime(t: string) {
  const m = t.trim().replace(',', '.').match(/(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/);
  if (!m) return null;
  return (Number(m[1] || 0) * 3600) + Number(m[2]) * 60 + Number(m[3]) + Number((m[4] || '').padEnd(3, '0')) / 1000;
}

export function parseSubs(text: string): Cue[] {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n[ \t]*\n\s*/);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trimEnd()).filter(l => l.trim() && l.trim() !== 'WEBVTT');
    const ti = lines.findIndex(l => l.includes('-->'));
    if (ti < 0) continue;
    const [a, b] = lines[ti].split('-->');
    // The end half may carry cue settings ("... region:x line:90%") and starts
    // with a space after split('-->') — trim first or [0] is the empty string.
    const start = parseTime(a), end = parseTime((b || '').trim().split(/\s+/)[0]);
    if (start == null || end == null || end <= start) continue;
    cues.push({ start, end, text: lines.slice(ti + 1).join('\n').trim() });
  }
  return cues;
}

async function sourceBytes(itemId: string, source: SubtitleSource, userId: number): Promise<{ bytes: Buffer; lang: string; label: string }> {
  if (source.type === 'custom') {
    const row = db.prepare('SELECT * FROM subtitles WHERE id=? AND item_id=? AND created_by=?').get(source.id, itemId, userId) as any;
    if (!row) throw Object.assign(new Error('This subtitle no longer exists.'), { status: 404 });
    const filename = full(row.filename);
    const stat = await fs.promises.stat(filename);
    if (stat.size > 16 * 1024 * 1024) throw new Error('source subtitle too large');
    return { bytes: await fs.promises.readFile(filename), lang: row.lang, label: row.label };
  }
  const streams = await jf.mediaStreams(itemId, source.mediaSourceId);
  const st = streams.subtitles.find((s: any) => Number(s.index) === Number(source.index));
  const up = await mediaBytes(jf.directSubtitleUrl(itemId, source.mediaSourceId, Number(source.index)), jf.jellyfinBase(), SUBTITLE_FETCH);
  if (up.status < 200 || up.status >= 300) throw Object.assign(new Error('The media server could not hand over this subtitle. Please try again.'), { status: 409 });
  return { bytes: up.body, lang: st?.lang || 'und', label: st?.name || st?.lang || `Subtitle ${source.index}` };
}

function extractJson(text: string) {
  const s = text.trim().replace(/^```(?:json)?|```$/g, '').trim();
  const a = s.indexOf('['), b = s.lastIndexOf(']');
  return JSON.parse(s.slice(a, b + 1));
}

type Line = { i: number; text: string };

/** The translated lines in the order of the batch, or null when a line is missing, doubled or empty. */
export function readTranslation(answer: string, batch: Line[]): string[] | null {
  let rows: any;
  try { rows = extractJson(answer); } catch { return null; }
  if (!Array.isArray(rows) || rows.length !== batch.length || rows.some(row => typeof row?.text !== 'string')) return null;
  const numbered = rows.every(row => row.i !== undefined);
  const byNumber = new Map(rows.map((row, position) => [numbered ? Number(row.i) : batch[position].i, row.text as string]));
  // A line without words, such as a music note, may come back empty: then it stays as it was.
  const lines = batch.map(line => byNumber.get(line.i)?.replace(/\\n/g, '\n').trim()
    || (byNumber.has(line.i) && !/[\p{L}\p{N}]/u.test(line.text) ? line.text : null));
  return lines.every(line => line !== null) ? lines as string[] : null;
}

async function translateBatch(batch: Line[], lang: string, provider: TranslationProvider, authorize: () => void): Promise<string[]> {
  const sys = `You are a professional subtitle translator. Translate every subtitle into ${languageName(lang)} (${lang}). Keep meaning, natural colloquial phrasing, line breaks (\\n), and names. Return ONLY the same JSON shape.`;
  let requests = 0, errorsInARow = 0, kept = 0, lastError: unknown;
  // Small models often join two lines in a long list. Then ask again in halves, instead of giving up on the whole film.
  const ask = async (part: Line[]): Promise<string[]> => {
    for (let attempt = 0; attempt < (part.length > 1 ? 1 : 2) && errorsInARow < 2 && requests < 24; attempt++) {
      authorize();
      requests++;
      try {
        const lines = readTranslation(await instruct(sys, JSON.stringify(part), 0.2, { provider }), part);
        errorsInARow = 0;
        if (lines) return lines;
        lastError = new Error('translation_response_invalid');
      } catch (error) { errorsInARow++; lastError = error; }
    }
    // One stubborn line stays in its own language; it may not cost the whole film.
    if (part.length === 1 && errorsInARow === 0 && requests < 24 && kept < 2 && batch.length > 2) { kept++; return [part[0].text]; }
    if (part.length < 2 || errorsInARow >= 2 || requests >= 24) {
      throw Object.assign(new Error('subtitle_translation_failed'), { cause: lastError });
    }
    const half = Math.ceil(part.length / 2);
    return [...await ask(part.slice(0, half)), ...await ask(part.slice(half))];
  };
  return ask(batch);
}

async function translate(jobId: string, itemId: string, source: SubtitleSource, targetLang: string, userId: number,
  requestedProvider: TranslationProvider) {
  const feature = await authorizeSubtitleItem(userId, itemId);
  const provider = assertTranslationProviderAllowed(userId, requestedProvider);
  const src = await sourceBytes(itemId, source, userId);
  progress(jobId, 0.02, feature);
  const cues = parseSubs(decodeSubtitle(src.bytes));
  if (!cues.length) throw new Error('This subtitle has no readable text.');
  const total = Math.ceil(cues.length / 40);
  for (let b = 0; b < total; b++) {
    const slice = cues.slice(b * 40, b * 40 + 40).map((c, i) => ({ i, text: c.text }));
    assertTranslationProviderAllowed(userId, provider);
    // A retry, or a restart of the server, continues after the parts that were already translated.
    const key = `translate:${crypto.createHash('sha256').update(JSON.stringify([targetLang, provider, b, slice])).digest('hex')}`;
    const saved = db.prepare('SELECT transcript FROM subtitle_segments WHERE job_id=? AND segment_key=?').get(jobId, key) as any;
    const translated: string[] = saved ? JSON.parse(saved.transcript)
      : await translateBatch(slice, targetLang, provider, () => {
        assertTranslationProviderAllowed(userId, provider);
        progress(jobId, 0.05 + (b / total) * 0.93, feature); // stops here too when the job was cancelled
      });
    if (!saved) db.prepare('INSERT OR REPLACE INTO subtitle_segments(job_id,segment_key,transcript,language) VALUES (?,?,?,?)')
      .run(jobId, key, JSON.stringify(translated), targetLang);
    translated.forEach((t, i) => { cues[b * 40 + i].text = t; });
    progress(jobId, 0.05 + ((b + 1) / total) * 0.93, feature);
  }
  progress(jobId, 0.99, feature);
  return (await insertSubtitle(itemId, targetLang, `${languageName(targetLang)} (AI)`, 'translated', userId, toVtt(cues), feature)).id;
}

export function translateSubtitles(itemId: string, source: SubtitleSource, targetLang: string, userId: number,
  provider: TranslationProvider) {
  return enqueue(userId, `translate:${itemId}:${targetLang}`, { kind: 'translate', itemId, source, targetLang, provider },
    jobId => translate(jobId, itemId, source, targetLang, userId, provider));
}

function audioChannels(src: string): Promise<number> {
  return new Promise(resolve => {
    const p = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=channels', '-of', 'default=nw=1:nk=1', src], QUIET);
    let out = '';
    p.stdout.on('data', d => out += d);
    p.on('close', () => resolve(Number(out.trim()) || 2));
    p.on('error', () => resolve(2));
  });
}

// 10 Hz speech-activity envelope. Two things make auto-sync actually lock on:
// (1) on 5.1+ audio, isolate the front-center channel — it is near-pure dialogue
//     (music/effects sit in L/R/surround), so a stereo downmix's wall of sound is
//     removed; (2) mark speech as energy standing ABOVE the local background floor
//     (rolling 10 s minimum), which drops sustained score/ambience and leaves the
//     dialogue onsets that track the subtitles. Validated against a known-aligned
//     reference sub (peaks at offset 0) where a plain-energy envelope found noise.
async function audioEnvelope(itemId: string, jobId: string, feature: JellyfinContentFeature) {
  const src = await resolveMediaPath(itemId), dur = await durationSec(itemId, src);
  const ch = await audioChannels(src);
  const af = ch >= 3 ? ['-af', 'pan=mono|c0=FC'] : [];
  const proc = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-i', src, ...af, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-'], QUIET);
  proc.once('error', () => { /* no sound arrives; reported below */ });
  let carry = Buffer.alloc(0), frame = Buffer.alloc(0), idx = 0;
  const energy: number[] = [];
  for await (const chunk of proc.stdout) {
    carry = Buffer.concat([carry, chunk as Buffer]);
    while (carry.length >= 640) {
      frame = Buffer.concat([frame, carry.subarray(0, 640)]); carry = carry.subarray(640);
      if (frame.length >= 3200) { energy.push(rms(frame)); frame = Buffer.alloc(0); idx++; if (dur && idx % 50 === 0) progress(jobId, 0.05 + ((idx / 10) / dur) * 0.65, feature); }
    }
  }
  if (!energy.length) throw new Error('The sound of this video could not be read.');
  const n = energy.length, half = 50; // 100-frame (10 s) rolling window
  const sorted = [...energy].sort((a, b) => a - b), base = Math.max(0.003, sorted[Math.floor(n * 0.3)] || 0);
  const bits = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let m = Infinity;
    for (let j = Math.max(0, i - half); j < Math.min(n, i + half); j++) if (energy[j] < m) m = energy[j];
    bits[i] = energy[i] > Math.max(m * 1.7, base) ? 1 : 0;
  }
  return bits;
}

// Subtitle activity at 10 Hz. `scale` applies a framerate ratio (e.g. 25→23.976)
// so a PAL-sourced sub can be tested against a film-rate track.
function subEnvelope(cues: Cue[], len: number, scale = 1) {
  const bits = new Array(len).fill(0);
  for (const c of cues) for (let i = Math.max(0, Math.floor(c.start * scale * 10)); i < Math.min(len, Math.ceil(c.end * scale * 10)); i++) bits[i] = 1;
  return bits;
}

// Pearson-style correlation of mean-centered activity signals. Plain overlap
// counting saturates when music keeps the audio envelope dense; centering
// still yields a distinct peak at the true speech/subtitle alignment.
function correlate(a: number[], s: number[], from = 0, to = a.length) {
  const n = to - from;
  const am = a.slice(from, to).reduce((x, y) => x + y, 0) / Math.max(1, n);
  const sm = s.reduce((x, y) => x + y, 0) / Math.max(1, s.length);
  const va = Math.sqrt(a.slice(from, to).reduce((x, y) => x + (y - am) ** 2, 0) / Math.max(1, n));
  const vs = Math.sqrt(s.reduce((x, y) => x + (y - sm) ** 2, 0) / Math.max(1, s.length));
  if (!va || !vs) return { off: 0, score: 0, median: 1 };
  const r = (off: number) => {
    let dot = 0, cnt = 0;
    for (let i = 0; i < s.length; i++) {
      const j = i + off;
      if (j >= from && j < to) { dot += (a[j] - am) * (s[i] - sm); cnt++; }
    }
    return cnt ? dot / (cnt * va * vs) : 0;
  };
  // Coarse (0.5s) sweep over ±150s for the landscape, then fine (100ms) refine.
  const landscape: number[] = [];
  let best = { off: 0, score: -Infinity, median: 0 };
  for (let off = -1500; off <= 1500; off += 5) {
    const score = r(off);
    landscape.push(score);
    if (score > best.score) best = { off, score, median: 0 };
  }
  for (let off = best.off - 5; off <= best.off + 5; off++) {
    const score = r(off);
    if (score > best.score) best = { off, score, median: 0 };
  }
  best.median = [...landscape].sort((x, y) => x - y)[Math.floor(landscape.length / 2)] || 0;
  return best;
}

// Common framerate ratios: identity, PAL↔film (25↔23.976), and NTSC 24↔23.976.
// A subtitle authored at the wrong rate drifts progressively; scaling by the
// right ratio makes a single offset fit again.
const FPS_RATIOS = [1, 23.976 / 25, 25 / 23.976, 23.976 / 24, 24 / 23.976];

async function sync(jobId: string, itemId: string, source: SubtitleSource, userId: number) {
  const feature = await authorizeSubtitleItem(userId, itemId);
  const src = await sourceBytes(itemId, source, userId);
  progress(jobId, 0.02, feature);
  const cues = parseSubs(decodeSubtitle(src.bytes));
  if (!cues.length) throw new Error('This subtitle has no readable text.');
  progress(jobId, 0.05, feature);
  const a = await audioEnvelope(itemId, jobId, feature);
  progress(jobId, 0.72, feature);
  const maxEnd = Math.max(...cues.map(c => c.end), 0);
  const envFor = (ratio: number) => {
    const len = Math.max(a.length, Math.ceil(maxEnd * ratio * 10) + 1);
    const aP = a.length < len ? a.concat(new Array(len - a.length).fill(0)) : a;
    return { aP, s: subEnvelope(cues, len, ratio) };
  };
  // Pick the framerate ratio whose best offset gives the most prominent peak.
  let best = { score: -Infinity, off: 0, median: 0, ratio: 1 };
  for (const [index, ratio] of FPS_RATIOS.entries()) {
    const { aP, s } = envFor(ratio);
    const r = correlate(aP, s);
    if (r.score - r.median > best.score - best.median) best = { ...r, ratio };
    progress(jobId, 0.75 + ((index + 1) / FPS_RATIOS.length) * 0.17, feature);
  }
  // Energy↔subtitle correlation tops out around 0.1 even on a perfect match, so
  // gate on the peak's prominence over the landscape, not an absolute r.
  if (best.score < 0.05 || best.score - best.median < 0.05) {
    throw new Error('This subtitle could not be matched to the sound. It may belong to another version of the video.');
  }
  const { aP, s } = envFor(best.ratio);
  const mid = Math.floor(a.length / 2);
  const h1 = correlate(aP, s, 0, mid), h2 = correlate(aP, s, mid, a.length);
  progress(jobId, 0.96, feature);
  const shifted = cues.map(c => ({ ...c }));
  // Residual drift after ratio scaling: if the two halves disagree by >2s and both
  // are confident, fit a line through their centres; otherwise a constant offset.
  if (Math.abs(h1.off - h2.off) > 20 && h1.score - h1.median > 0.04 && h2.score - h2.median > 0.04) {
    const x1 = mid / 20, x2 = (mid + a.length) / 20, y1 = h1.off / 10, y2 = h2.off / 10;
    const slope = (y2 - y1) / Math.max(1, x2 - x1);
    shifted.forEach(c => {
      const st = c.start * best.ratio, en = c.end * best.ratio;
      c.start = st + y1 + slope * (st - x1);
      c.end = en + y1 + slope * (en - x1);
    });
  } else {
    const off = best.off / 10;
    shifted.forEach(c => { c.start = c.start * best.ratio + off; c.end = c.end * best.ratio + off; });
  }
  progress(jobId, 0.99, feature);
  return (await insertSubtitle(itemId, src.lang, `${src.label.replace(/ \(synced\)$/, '')} (synced)`, 'synced', userId,
    toVtt(shifted.filter(c => c.end > 0.1)), feature)).id;
}

export function syncSubtitles(itemId: string, source: SubtitleSource, userId: number) {
  return enqueue(userId, `sync:${itemId}`, { kind: 'sync', itemId, source }, jobId => sync(jobId, itemId, source, userId));
}

function mojibakeCount(s: string) {
  return (s.match(/\uFFFD|\u00C3.|\u00C2.|\u00E2\u20AC.|\u00E2\u20AC\u2122|\u00E2\u20AC\u0153|\u00E2\u20AC\u009D|\u00E2\u20AC\u201C|\u00E2\u20AC\u201D/g) || []).length;
}

export function decodeSubtitle(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!utf8.includes('\uFFFD')) return repairDoubleUtf8(utf8);
  const encs = ['windows-1252', 'iso-8859-1', 'iso-8859-15', 'utf-16le', 'utf-16be'];
  let best = utf8, score = mojibakeCount(utf8);
  for (const enc of encs) {
    try {
      const s = new TextDecoder(enc).decode(bytes);
      const sc = mojibakeCount(s);
      if (sc < score) { best = s; score = sc; }
    } catch { /* unsupported encoding */ }
  }
  return repairDoubleUtf8(best);
}

// The characters Windows-1252 has at 0x80-0x9F, where Latin-1 has none.
const CP1252 = new Map([...'\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178']
  .map((char, index) => [char, [0x80, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8e, 0x91, 0x92, 0x93, 0x94,
    0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9e, 0x9f][index]] as const));
const DOUBLE_UTF8 = new RegExp(`[\\u00C2-\\u00F4][\\u0080-\\u00BF${[...CP1252.keys()].join('')}]{1,3}`, 'gu');

/** UTF-8 that was once read as Windows-1252. Only the broken pieces change; good text around them stays. */
function repairDoubleUtf8(s: string) {
  if (!mojibakeCount(s)) return s;
  const fixed = s.replace(DOUBLE_UTF8, piece => {
    const bytes = Buffer.from([...piece].map(char => CP1252.get(char) ?? char.charCodeAt(0)));
    const size = bytes[0] >= 0xf0 ? 4 : bytes[0] >= 0xe0 ? 3 : 2;
    if (bytes.length < size) return piece;
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)) + piece.slice(size); }
    catch { return piece; }
  });
  return mojibakeCount(fixed) < mojibakeCount(s) ? fixed : s;
}

function htmlEntities(s: string) {
  const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (_m, e) => {
    if (e[0] === '#') {
      const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return named[e.toLowerCase()] ?? _m;
  });
}

function cleanText(t: string) {
  return htmlEntities(t.replace(/\{\\[^}]*\}/g, '').replace(/<[^>]+>/g, '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/\u00E2\u20AC\u2122/g, "'").replace(/\u00E2\u20AC\u0153|\u00E2\u20AC\u009D/g, '"').replace(/\.{3,}/g, '\u2026'))
    .split('\n').map(l => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n').trim();
}

export function tidyCues(source: Cue[]): Cue[] {
  const cues: Cue[] = [];
  for (const c of source.map(c => ({ ...c, text: cleanText(c.text) })).filter(c => c.text).sort((a, b) => a.start - b.start)) {
    const prev = cues.at(-1);
    // The same line again right away is a double; much later it is simply said again.
    if (prev && prev.text === c.text && c.start - prev.end < 0.3) prev.end = Math.max(prev.end, c.end);
    // Two people at the same moment: show both lines.
    else if (prev && c.start - prev.start < 0.1) { if (!`\n${prev.text}\n`.includes(`\n${c.text}\n`)) prev.text += `\n${c.text}`; prev.end = Math.max(prev.end, c.end); }
    else cues.push(c);
  }
  for (let i = 0; i < cues.length - 1; i++) if (cues[i].end > cues[i + 1].start) cues[i].end = cues[i + 1].start;
  return cues;
}

export async function cleanSubtitles(itemId: string, source: SubtitleSource, userId: number) {
  const feature = await authorizeSubtitleItem(userId, itemId);
  const src = await sourceBytes(itemId, source, userId);
  const cues = tidyCues(parseSubs(decodeSubtitle(src.bytes)));
  if (!cues.length) throw Object.assign(new Error('This subtitle has no readable text.'), { status: 422 });
  assertSubtitleFeatureStillEnabled(userId, feature);
  return insertSubtitle(itemId, src.lang, `${src.label.replace(/ \(cleaned\)$/, '')} (cleaned)`, 'cleaned', userId, toVtt(cues), feature);
}

// Re-queue durable work left behind by a deploy. The operation restarts from
// the beginning (safe and deterministic) instead of leaving a frozen progress
// bar or requiring the user to notice and submit it again.
export function recoverSubtitleJobs() {
  const rows = db.prepare(`SELECT j.id,j.user_id userId,j.payload FROM jobs j JOIN users u ON u.id=j.user_id
    WHERE j.type='subtitles' AND j.status IN ('queued','running') AND u.disabled_at IS NULL
    ORDER BY j.created_at,j.rowid`).all() as any[];
  for (const row of rows) {
    try {
      const p = JSON.parse(String(row.payload || '')) as JobPayload;
      let run: ((jobId: string) => Promise<string>) | null = null;
      if (p.kind === 'generate' && p.itemId) run = id => generate(id, p.itemId, row.userId);
      if (p.kind === 'translate' && p.itemId && p.source && p.targetLang) {
        run = id => translate(id, p.itemId, p.source, p.targetLang, row.userId, p.provider === 'external' ? 'external' : 'local');
      }
      if (p.kind === 'sync' && p.itemId && p.source) run = id => sync(id, p.itemId, p.source, row.userId);
      if (!run) throw new Error('invalid payload');
      db.prepare("UPDATE jobs SET status='queued',progress=0,error=NULL,finished_at=NULL WHERE id=?").run(row.id);
      queue.push({ id: row.id, userId: row.userId, itemId: p.itemId, run });
    } catch {
      db.prepare(`UPDATE jobs SET status='error',error=?,finished_at=datetime('now') WHERE id=?`)
        .run('Interrupted by a server restart. This older job cannot be resumed.', row.id);
    }
  }
  drain();
}

setTimeout(recoverSubtitleJobs, 0).unref();

export async function retrySubtitleJob(id: string, userId: number) {
  const row = db.prepare("SELECT payload FROM jobs WHERE id=? AND user_id=? AND type='subtitles' AND status='error'").get(id, userId) as any;
  if (!row) throw Object.assign(new Error('job_not_retryable'), { status: 409 });
  const p = JSON.parse(row.payload || '{}') as JobPayload;
  if (!p.itemId) throw Object.assign(new Error('This older job has no saved parameters. Open the title to start again.'), { status: 409 });
  await authorizeSubtitleItem(userId, p.itemId);
  const run = p.kind === 'generate' ? (jobId: string) => generate(jobId, p.itemId, userId)
    : p.kind === 'translate' && p.source && p.targetLang ? (jobId: string) => translate(jobId, p.itemId, p.source, p.targetLang, userId, p.provider || 'local')
    : p.kind === 'sync' && p.source ? (jobId: string) => sync(jobId, p.itemId, p.source, userId) : null;
  if (!run) throw Object.assign(new Error('job_not_retryable'), { status: 409 });
  const pending = db.prepare("SELECT count(*) n FROM jobs WHERE user_id=? AND type='subtitles' AND status IN ('queued','running')").get(userId) as any;
  if (pending.n >= 5) throw Object.assign(new Error('too_many_active_subtitle_jobs'), { status: 429 });
  const updated = db.prepare("UPDATE jobs SET status='queued',error=NULL,finished_at=NULL,acknowledged_at=NULL WHERE id=? AND user_id=? AND status='error'").run(id, userId);
  if (!updated.changes) throw Object.assign(new Error('job_not_retryable'), { status: 409 });
  queue.push({ id, userId, itemId: p.itemId, run }); void drain();
}
