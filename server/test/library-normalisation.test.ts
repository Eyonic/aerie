import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalGenre, genreFilterParam, genreLanguage, normalizeGenreList } from '../src/lib/genres.js';
import { isClientAbort } from '../src/lib/client-abort.js';

test('NL/EN duplicate genre chips collapse into one language; filtering matches both', () => {
  const library = ['Actie', 'Action', 'Animatie', 'Animation', 'Avontuur', 'Adventure', 'Documentaire', 'Documentary', 'Familie', 'Family', 'Anime'];
  assert.deepEqual(normalizeGenreList(library, 'en'), ['Action', 'Adventure', 'Animation', 'Anime', 'Documentary', 'Family']);
  assert.deepEqual(normalizeGenreList(library, 'nl'), ['Actie', 'Animatie', 'Anime', 'Avontuur', 'Documentaire', 'Familie']);
  assert.deepEqual(genreFilterParam('Actie').split('|').sort(), ['Actie', 'Action']);
  assert.equal(genreFilterParam('Anime'), 'Anime', 'unknown genres pass through');
  assert.equal(canonicalGenre('science-fiction'), 'Science Fiction');
  assert.equal(genreLanguage('nl'), 'nl');
  assert.equal(genreLanguage('nl-NL'), 'nl');
  assert.equal(genreLanguage(''), 'en');
  assert.deepEqual(normalizeGenreList(['Drama', 'Actie', 'Action'], 'en', { sort: false }), ['Drama', 'Action'], 'item order is kept');
});

test('client aborts are recognised so media proxies log no stack', () => {
  assert.equal(isClientAbort(Object.assign(new Error('Premature close'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })), true);
  assert.equal(isClientAbort(Object.assign(new Error('x'), { code: 'ECONNRESET' })), true);
  assert.equal(isClientAbort(new Error('jellyfin 500')), false);
});

test('folders never get a file type from their name', async () => {
  process.env.JWT_SECRET ||= 'library-normalisation-test';
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'aerie-normalisation-'));
  process.env.FILES_ROOT = join(process.env.DATA_DIR, 'files');
  const { mimeOf, kindOf } = await import('../src/services/storage.js');
  assert.equal(mimeOf('sub', true), 'inode/directory');
  assert.equal(kindOf('sub', true), 'folder');
  assert.equal(mimeOf('sub', false), 'application/octet-stream', 'an extension-less file is not ".sub"');
  assert.equal(mimeOf('movie.srt', false), 'application/x-subrip');
});
