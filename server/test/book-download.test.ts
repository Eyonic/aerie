import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attachmentDisposition, bookDownloadFilename, BOOK_DOWNLOAD_TTL_MS, mintBookDownloadTicket,
  resolveBookDownloadTicket, revokeBookDownloadTicketsForUser,
} from '../src/services/book-download.js';

test('a book download ticket resolves only while it is valid', () => {
  const now = 1_000_000;
  const ticket = mintBookDownloadTicket('item-1', 7, now);
  assert.match(ticket, /^[a-f0-9]{48}$/);
  assert.deepEqual(resolveBookDownloadTicket(ticket, now + 1), { itemId: 'item-1', userId: 7, expires: now + BOOK_DOWNLOAD_TTL_MS });
  assert.equal(resolveBookDownloadTicket(ticket, now + BOOK_DOWNLOAD_TTL_MS), null);
  assert.equal(resolveBookDownloadTicket(ticket, now + 1), null, 'an expired ticket is forgotten');
});

test('unknown and malformed tickets never resolve', () => {
  assert.equal(resolveBookDownloadTicket('a'.repeat(48)), null);
  assert.equal(resolveBookDownloadTicket('../../etc/passwd'), null);
  assert.equal(resolveBookDownloadTicket(''), null);
});

test('tickets are unique and can be revoked per account', () => {
  const a = mintBookDownloadTicket('item-1', 11);
  const b = mintBookDownloadTicket('item-1', 11);
  const other = mintBookDownloadTicket('item-1', 12);
  assert.notEqual(a, b);
  assert.equal(revokeBookDownloadTicketsForUser(11), 2);
  assert.equal(resolveBookDownloadTicket(a), null);
  assert.equal(resolveBookDownloadTicket(b), null);
  assert.equal(resolveBookDownloadTicket(other)?.userId, 12);
});

test('download file names are safe on phones and in headers', () => {
  assert.equal(bookDownloadFilename('Brandon Sanderson', 'The Way of Kings', '.m4b'), 'Brandon Sanderson - The Way of Kings.m4b');
  assert.equal(bookDownloadFilename('_unknown', 'A/B: C?', '.MP3'), 'A B C.mp3');
  assert.equal(bookDownloadFilename('', '', 'exe; rm'), 'Audiobook.mp3');
  assert.equal(bookDownloadFilename('A', '..\\..\\secret', '.zip'), 'A - secret.zip');
  assert.ok(bookDownloadFilename('A', 'x'.repeat(400), '.zip').length <= 154);
});

test('several files are delivered as one mp3, a single file keeps its type', async () => {
  const { bookDownloadName } = await import('../src/services/book-download.js');
  assert.equal(bookDownloadName({ title: 'T', author: 'A', files: [{ ext: '.m4b' }] }), 'A - T.m4b');
  assert.equal(bookDownloadName({ title: 'T', author: 'A', files: [{ ext: '.m4b' }, { ext: '.m4b' }] }), 'A - T.mp3');
});

test('content disposition carries an ASCII fallback and a UTF-8 name', () => {
  assert.equal(attachmentDisposition('Tolkien - De Hobbit.m4b'),
    `attachment; filename="Tolkien - De Hobbit.m4b"; filename*=UTF-8''Tolkien%20-%20De%20Hobbit.m4b`);
  const value = attachmentDisposition('Müller - "Zoë".zip');
  assert.match(value, /^attachment; filename="M_ller - _Zo__\.zip"; filename\*=UTF-8''M%C3%BCller/);
  assert.doesNotMatch(value, /[\r\n]/);
});
