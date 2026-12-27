import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FILE_DOWNLOAD_TTL_MS, mintFileDownloadTicket, resolveFileDownloadTicket, revokeFileDownloadTicketsForUser,
} from '../src/services/file-download.js';

test('a file download ticket resolves only while it is valid', () => {
  const now = 2_000_000;
  const ticket = mintFileDownloadTicket('/small word/book.mp3', 7, now);
  assert.match(ticket, /^[a-f0-9]{48}$/);
  assert.deepEqual(resolveFileDownloadTicket(ticket, now + 1), { path: '/small word/book.mp3', userId: 7, expires: now + FILE_DOWNLOAD_TTL_MS });
  assert.equal(resolveFileDownloadTicket(ticket, now + FILE_DOWNLOAD_TTL_MS), null);
  assert.equal(resolveFileDownloadTicket(ticket, now + 1), null, 'an expired ticket is forgotten');
});

test('unknown and malformed file tickets never resolve', () => {
  assert.equal(resolveFileDownloadTicket('b'.repeat(48)), null);
  assert.equal(resolveFileDownloadTicket('../../etc/passwd'), null);
  assert.equal(resolveFileDownloadTicket(''), null);
});

test('file tickets are unique, bound to one path and one account, and revocable', () => {
  const a = mintFileDownloadTicket('/a.txt', 21);
  const b = mintFileDownloadTicket('/a.txt', 21);
  const other = mintFileDownloadTicket('/a.txt', 22);
  assert.notEqual(a, b);
  assert.equal(resolveFileDownloadTicket(a)?.path, '/a.txt');
  assert.equal(revokeFileDownloadTicketsForUser(21), 2);
  assert.equal(resolveFileDownloadTicket(a), null);
  assert.equal(resolveFileDownloadTicket(b), null);
  assert.equal(resolveFileDownloadTicket(other)?.userId, 22);
});
