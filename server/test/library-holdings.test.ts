import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

mock.module(new URL('../src/services/audiobookshelf.js', import.meta.url).href, { namedExports: {
  configured: () => false, allBooks: async () => [], bookFolder: () => undefined,
} });
const { holdingIndex, holds, scanLibraryFolders } = await import('../src/services/library-holdings.js');

// Real folder shapes from a family library.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-holdings-'));
const touch = (rel: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), ''); };
for (const f of [
  'Battle Mage Farmer - Seth Ring - Michael Kramer/Battle Mage Farmer - Book 001 - Domestication.m4b',
  'Battle Mage Farmer - Seth Ring - Michael Kramer/Battle Mage Farmer - Book 002 - Germination.m4b',
  'Battle Mage Farmer - Seth Ring - Michael Kramer/Battle Mage Farmer - Book 004 - Fermentation.m4b',
  'He Who Fights with Monsters/Book 05/He Who Fights with Monsters, Book 05.m4b',
  'Shirtaloon/He Who Fights with Monsters 11 A LitRPG Adventure (Unabridged)/part.m4b',
  '09 - Culmination.m4b',
  'Tom Watts/Book 02 - A Home Called Blade’s Rest - Blade\'s Rest Series/x.m4b',
  'The Hunter\'s Code Book 12/a.m4b',
  'The Little Demon_ Nanomachines, Book 3/a.m4b',
  ...Array.from({ length: 40 }, (_, i) => `Peter A. Flannery/Battle Mage/${String(i + 1).padStart(2, '0')} - Battle Mage.mp3`),
]) touch(f);
// Audiobookshelf knows each item folder's author ("He Who Fights with Monsters/Book 05" has none in its path).
const absAuthor = (rel: string) => rel.startsWith('He Who Fights with Monsters/Book 05') ? 'Shirtaloon' : undefined;
const ix = holdingIndex(await scanLibraryFolders(root, absAuthor));
const has = (title: string, author?: string, language?: string) => holds(ix, { title, author, language });

test('books inside a whole-series folder count by series and number', () => {
  assert.equal(has('Germination,  Battle Mage Farmer Book 2', 'Seth Ring'), true);
  assert.equal(has('Fermentation, Battle Mage Farmer Book 4', 'Seth Ring'), true);
  assert.equal(has('Battle Mage Farmer [05] Transformation', 'Seth Ring'), false);
  assert.equal(has('Separation: Battle Mage Farmer, Book 7', 'Seth Ring'), false);
  assert.equal(has('Battle Mage Farmer, Book 3', 'Seth Ring'), false, 'a title that is only the series name needs its number');
});

test('folder names, "Book 05" sub-folders and loose top-level files count', () => {
  assert.equal(has('He Who Fights With Monsters 5', 'Shirtaloon'), true);
  assert.equal(has('He Who Fights With Monsters 11', 'Shirtaloon'), true);
  assert.equal(has('Culmination (Battle Mage Farmer #9)', 'Seth Ring'), true);
  assert.equal(has('Battle Mage', 'Peter A. Flannery'), true, 'a chaptered book counts by its folder');
  assert.equal(has('Battle Mage 36', 'Peter A. Flannery'), false, 'chapter files are not books');
});

test('no cross-number, cross-author, box-set or translation matches', () => {
  assert.equal(has('The Hunter’s Code: Book 5', 'Oleg Sapphire'), false);
  assert.equal(has('The Little Demon', 'Nikolai Novikov'), false, 'book 3 in the library is not book 1');
  assert.equal(has('Book 2 - Way of the Wolf - The Grand Game', 'Tom Elliot'), false);
  assert.equal(has('A Home Called Blade’s Rest - Blade’s Rest Series - Book 02', 'Tom Watts'), true);
  assert.equal(has('Fermentation, Battle Mage Farmer Book 4', 'Someone Else'), false);
  assert.equal(has('Battle Mage Farmer, Books 1-4', 'Seth Ring'), false);
  assert.equal(has('Germinación (Battle Mage Farmer #2)', 'Seth Ring', 'Spanish'), false);
});

test('number ranges and dramatized editions never match a narrated book by number', () => {
  assert.equal(has('Battle Mage Farmer 1 - 100 [Full Cast] Dramatized Adaptation', 'Seth Ring'), false);
  assert.equal(has('Preservation [Dramatized Adaptation] Battle Mage Farmer 2', 'Seth Ring'), false);
  assert.equal(has('Germination: Battle Mage Farmer, Book 2', 'Seth Ring'), true);
});
