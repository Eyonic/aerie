// Short-lived download links for a file in a member's own Files.
//
// The Android app hands a download to the phone's browser or download manager,
// which cannot send Aerie's session cookie or bearer token. A real "save this
// file to my phone" therefore needs a link with its own, narrow authority:
// one random ticket = one file path, for one account, for a few hours.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config.js';

export type FileDownloadTicket = {
  path: string; userId: number; expires: number;
  /** `path` is relative to this household share, granted to `userId`. */
  shareId?: string;
  /** A stored copy of something the page made (an export, an edited picture); `path` is only its name. */
  copy?: string;
};

export const FILE_DOWNLOAD_TTL_MS = 12 * 3600_000;
const MAX_TICKETS = 5_000;
const tickets = new Map<string, FileDownloadTicket>();
export const MAX_COPY_BYTES = 100 * 1024 * 1024;
const COPIES_PER_USER = 10;

function drop(ticket: string) {
  const copy = tickets.get(ticket)?.copy;
  tickets.delete(ticket);
  if (copy) fs.rm(copy, { force: true }, () => {});
}

/** A copy goes when its link ends, also when nobody asks for a link any more. */
export function dropExpiredFileDownloadTickets(now = Date.now()): void {
  for (const [ticket, value] of tickets) if (value.expires <= now) drop(ticket);
}
setInterval(() => dropExpiredFileDownloadTickets(), 15 * 60_000).unref();

export const FILE_DOWNLOAD_TICKET = /^[a-f0-9]{48}$/;

export function mintFileDownloadTicket(path: string, userId: number, now = Date.now(),
  source: Pick<FileDownloadTicket, 'shareId' | 'copy'> = {}): string {
  dropExpiredFileDownloadTickets(now);
  while (tickets.size >= MAX_TICKETS) drop(tickets.keys().next().value!);
  const ticket = crypto.randomBytes(24).toString('hex');
  tickets.set(ticket, { path, userId, expires: now + FILE_DOWNLOAD_TTL_MS, ...source });
  return ticket;
}

export function resolveFileDownloadTicket(ticket: string, now = Date.now()): FileDownloadTicket | null {
  if (!FILE_DOWNLOAD_TICKET.test(ticket)) return null;
  const value = tickets.get(ticket);
  if (!value) return null;
  if (value.expires <= now) { drop(ticket); return null; }
  return value;
}

export function revokeFileDownloadTicketsForUser(userId: number): number {
  let revoked = 0;
  for (const [ticket, value] of tickets) {
    if (value.userId !== userId) continue;
    drop(ticket);
    revoked++;
  }
  return revoked;
}

let copiesReady: Promise<string> | null = null;
/** Tickets live in memory, so copies left by an earlier run can never be fetched: start empty. */
function copiesDir(): Promise<string> {
  return copiesReady ??= (async () => {
    const dir = path.join(config.dataDir, 'download-copies');
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    return dir;
  })().catch(error => { copiesReady = null; throw error; });
}

/** Keep what the page made (it exists nowhere on the server) long enough for the phone to fetch it. */
export async function storeDownloadCopy(source: Readable, name: string, userId: number, maxBytes = MAX_COPY_BYTES) {
  const dir = await copiesDir();
  // The database lives on this disk too: never fill it up for a copy.
  const disk = await fsp.statfs(dir).catch(() => null);
  if (disk && Number(disk.bavail) * Number(disk.bsize) < maxBytes + 64 * 1024 * 1024) {
    throw Object.assign(new Error('storage_device_full'), { status: 507 });
  }
  const copy = path.join(dir, crypto.randomUUID());
  let sizeBytes = 0;
  try {
    await pipeline(source, new Transform({
      transform(chunk, _encoding, callback) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxBytes) callback(Object.assign(new Error('file_too_large'), { status: 413 }));
        else callback(null, chunk);
      },
    }), fs.createWriteStream(copy, { flags: 'wx', mode: 0o600 }));
  } catch (error) {
    await fsp.rm(copy, { force: true });
    throw error;
  }
  const mine = [...tickets].filter(([, value]) => value.copy && value.userId === userId);
  for (const [ticket] of mine.slice(0, Math.max(0, mine.length + 1 - COPIES_PER_USER))) drop(ticket);
  return { ticket: mintFileDownloadTicket(name, userId, Date.now(), { copy }), sizeBytes };
}
