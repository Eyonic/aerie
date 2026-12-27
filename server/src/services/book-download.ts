// Short-lived audiobook download links.
//
// A phone's own download manager (or the browser the Android app hands a
// download to) cannot send Aerie's session cookie or bearer token, so a real
// "save the file to this device" needs a link that carries its own, narrow
// authority: one random ticket = one book, for one account, for a few hours.
// The ticket never contains the Audiobookshelf service token.
import crypto from 'node:crypto';

export type BookDownloadTicket = { itemId: string; userId: number; expires: number };

export const BOOK_DOWNLOAD_TTL_MS = 12 * 3600_000;
const MAX_TICKETS = 5_000;
const tickets = new Map<string, BookDownloadTicket>();

export const BOOK_DOWNLOAD_TICKET = /^[a-f0-9]{48}$/;

export function mintBookDownloadTicket(itemId: string, userId: number, now = Date.now()): string {
  for (const [ticket, value] of tickets) if (value.expires <= now) tickets.delete(ticket);
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
  const ticket = crypto.randomBytes(24).toString('hex');
  tickets.set(ticket, { itemId, userId, expires: now + BOOK_DOWNLOAD_TTL_MS });
  return ticket;
}

export function resolveBookDownloadTicket(ticket: string, now = Date.now()): BookDownloadTicket | null {
  if (!BOOK_DOWNLOAD_TICKET.test(ticket)) return null;
  const value = tickets.get(ticket);
  if (!value) return null;
  if (value.expires <= now) { tickets.delete(ticket); return null; }
  return value;
}

export function revokeBookDownloadTicketsForUser(userId: number): number {
  let revoked = 0;
  for (const [ticket, value] of tickets) {
    if (value.userId !== userId) continue;
    tickets.delete(ticket);
    revoked++;
  }
  return revoked;
}

/** A file name that is safe on Android, Windows and in a header. */
export function bookDownloadFilename(author: string | undefined, title: string | undefined, ext: string): string {
  const clean = (value: string | undefined) => String(value || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[. ]+/, '')
    .replace(/[. ]+$/, '');
  const a = clean(author);
  const t = clean(title) || 'Audiobook';
  const base = (a && !a.startsWith('_') && a.toLowerCase() !== 'unknown author' ? `${a} - ${t}` : t).slice(0, 150).trim();
  const suffix = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext.toLowerCase() : '.mp3';
  return `${base}${suffix}`;
}

/** RFC 6266 header value with an ASCII fallback and a UTF-8 name. */
export function attachmentDisposition(filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(filename).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/** The name of the one file a book download delivers: the audio file itself, or several joined into one MP3. */
export function bookDownloadName(plan: { title: string; author: string; files: { ext: string }[] }): string {
  return bookDownloadFilename(plan.author, plan.title, plan.files.length === 1 ? plan.files[0].ext || '.mp3' : '.mp3');
}
