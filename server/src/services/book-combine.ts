// Join a multi-file audiobook into ONE MP3 while it downloads.
//
// A phone wants a single file it can play. ffmpeg reads the book's audio files
// in order straight from Audiobookshelf and writes one MP3 stream to the
// response: nothing is stored on the server, and the first bytes leave at once.
// MP3 parts that share a channel layout are joined without re-encoding; any
// other mix (m4b/AAC parts, mono next to stereo) is re-encoded to MP3.
import { spawn } from 'node:child_process';
import type { Request, Response } from 'express';

export type CombinePart = { codec: string; channels: number; durationSec: number; size: number };
export type CombineMode = { mode: 'copy' } | { mode: 'encode'; channels: 1 | 2; bitrateKbps: number };

export function combineMode(parts: CombinePart[]): CombineMode {
  const allMp3 = parts.length > 0 && parts.every(part => part.codec === 'mp3');
  const sameLayout = parts.every(part => part.channels === parts[0].channels);
  if (allMp3 && sameLayout) return { mode: 'copy' };
  // Spoken word: 64 kbit/s mono and 96 kbit/s stereo are transparent enough and
  // keep a 40-hour book well under 2 GB. Constant bitrate, because a streamed
  // MP3 has no seek table and players then compute position from the bitrate.
  const stereo = parts.some(part => part.channels >= 2);
  return stereo ? { mode: 'encode', channels: 2, bitrateKbps: 96 } : { mode: 'encode', channels: 1, bitrateKbps: 64 };
}

/** Approximate size of the combined file, for the "about N MB" hint only. */
export function combinedSizeEstimate(parts: CombinePart[], mode = combineMode(parts)): number {
  if (mode.mode === 'copy') return parts.reduce((sum, part) => sum + part.size, 0);
  const seconds = parts.reduce((sum, part) => sum + (part.durationSec || 0), 0);
  return Math.round(seconds * mode.bitrateKbps * 125);
}

/** Size of the file the phone will receive: the file itself, or the joined MP3. */
export function bookDownloadSize(parts: CombinePart[]): number {
  return parts.length > 1 ? combinedSizeEstimate(parts) : (parts[0]?.size || 0);
}

// Really big books (whole series in one folder) are not offered as a download:
// a joined MP3 cannot resume, and a phone gives up on a file this size.
export const BOOK_DOWNLOAD_MAX_BYTES = 4 * 1024 ** 3;
export const bookTooBigToDownload = (parts: CombinePart[]) => bookDownloadSize(parts) > BOOK_DOWNLOAD_MAX_BYTES;

const TAG_UNSAFE = /[\u0000-\u001f\u007f]+/g;

export function combineArgs(mode: CombineMode, tags: { title: string; author: string }): string[] {
  const codec = mode.mode === 'copy'
    ? ['-c:a', 'copy']
    : ['-c:a', 'libmp3lame', '-b:a', `${mode.bitrateKbps}k`, '-ac', String(mode.channels), '-ar', '44100'];
  const title = tags.title.replace(TAG_UNSAFE, ' ').slice(0, 200);
  const author = tags.author.replace(TAG_UNSAFE, ' ').slice(0, 200);
  return [
    '-nostdin', '-v', 'error',
    // The list of inputs arrives on stdin, so upstream URLs (which carry the
    // Audiobookshelf service token) never appear in the process list.
    '-f', 'concat', '-safe', '0', '-protocol_whitelist', 'pipe,file,http,https,tcp,tls', '-i', 'pipe:0',
    '-vn', '-map', '0:a:0', '-map_metadata', '-1', '-map_chapters', '-1',
    ...codec,
    '-metadata', `title=${title}`, '-metadata', `album=${title}`, ...(author ? ['-metadata', `artist=${author}`] : []),
    '-id3v2_version', '3', '-write_xing', '0',
    '-f', 'mp3', 'pipe:1',
  ];
}

/** ffconcat list for the given upstream URLs; refuses anything that could break out of a line. */
export function concatList(urls: string[]): string {
  for (const url of urls) {
    if (!/^https?:\/\/[^\s'"\\#]+$/.test(url)) throw Object.assign(new Error('combine_source_invalid'), { status: 502 });
  }
  return `ffconcat version 1.0\n${urls.map(url => `file ${url}`).join('\n')}\n`;
}

// Encoding is CPU work on a shared host: a couple of books at a time at most.
const MAX_ACTIVE = 2;
let active = 0;
export function activeCombines(): number { return active; }

export function streamCombinedBook(req: Request, res: Response, input: {
  urls: string[]; mode: CombineMode; title: string; author: string; beforeBody?: () => void;
}, spawnImpl: typeof spawn = spawn): Promise<void> {
  const list = concatList(input.urls);
  if (active >= MAX_ACTIVE) {
    res.setHeader('Retry-After', '120');
    res.status(429).json({ error: 'download_busy' });
    return Promise.resolve();
  }
  active++;
  return new Promise<void>(resolve => {
    let released = false;
    let started = false;
    let stderr = '';
    const child = spawnImpl('ffmpeg', combineArgs(input.mode, input), { stdio: ['pipe', 'pipe', 'pipe'] });
    const finish = () => {
      if (released) return;
      released = true;
      active--;
      res.off('close', onClientGone);
      resolve();
    };
    const onClientGone = () => { if (!child.killed) child.kill('SIGKILL'); };
    res.on('close', onClientGone);
    child.stdin.on('error', () => { /* ffmpeg exited before reading the list */ });
    child.stdin.end(list);
    child.stderr.on('data', chunk => { if (stderr.length < 2000) stderr += String(chunk); });
    child.stdout.on('data', chunk => {
      if (!started) {
        started = true;
        res.status(200);
        res.setHeader('Content-Type', 'audio/mpeg');
        input.beforeBody?.();
      }
      if (!res.write(chunk)) {
        child.stdout.pause();
        res.once('drain', () => child.stdout.resume());
      }
    });
    child.on('error', () => {
      if (!started && !res.headersSent) res.status(502).json({ error: 'combine_unavailable' });
      else res.destroy();
      finish();
    });
    child.on('close', code => {
      if (!started && !res.headersSent) res.status(502).json({ error: 'combine_failed' });
      // A failure mid-stream must not look like a complete file: cut the
      // connection so the download manager reports it instead of keeping a
      // truncated book.
      else if (code !== 0) res.destroy();
      else res.end();
      finish();
    });
  });
}
