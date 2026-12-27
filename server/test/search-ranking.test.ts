import assert from 'node:assert/strict';
import test from 'node:test';
import { fuzzyScore, rankMedia } from '../src/lib/search-ranking.js';

test('search ranking matches non-Latin names instead of erasing them', () => {
  assert.ok(fuzzyScore('日本語', '日本語.png') >= 850);
  assert.ok(fuzzyScore('日本', 'ü_日本.png') > 0);
  assert.ok(fuzzyScore('привет', 'Привет мир.jpg') > 0);
  assert.equal(fuzzyScore('日本語', 'holiday.png'), 0);
  assert.equal(fuzzyScore('!!!', 'anything'), 0, 'punctuation-only queries still match nothing');
});

test('search ranking keeps accent folding, typo tolerance and ordering', () => {
  assert.ok(fuzzyScore('cafe', 'Café del Mar') >= 800);
  assert.ok(fuzzyScore('beach', 'beach.jpg') > fuzzyScore('beach', 'sunny beach day.jpg'));
  assert.ok(fuzzyScore('vacaton', 'vacation.jpg') > 0);
  assert.ok(fuzzyScore('summer trip', 'trip to the summer house') > 0);
});

test('abbreviation fallback stays within one similar word', () => {
  assert.equal(fuzzyScore('clip', '02 World Cataclysm'), 0, 'letters scattered across a long title are not a match');
  assert.equal(fuzzyScore('abcd', 'a big cold day'), 0);
  assert.equal(fuzzyScore('vactn', 'Summer vacation'), 350);
});

test('one or two typing mistakes in a longer title still find it', () => {
  assert.ok(fuzzyScore('harry poter', "Harry Potter and the Philosopher's Stone") > 0);
  assert.ok(fuzzyScore('lord of the rigns', 'The Lord of the Rings: The Two Towers') > 0, 'swapped letters are one mistake');
  assert.ok(fuzzyScore('harry poter', 'Harry Potter') > fuzzyScore('hary poter', 'Harry Potter'));
  assert.equal(fuzzyScore('harry poter', 'Dirty Harry'), 0, 'every word must be there');
  assert.equal(fuzzyScore('cat', 'The Bat'), 0, 'a three-letter word is not a typing mistake');
});

test('spaces, hyphens, apostrophes, articles and special letters do not hide a title', () => {
  assert.ok(fuzzyScore('spiderman', 'Spider-Man: Homecoming') >= 800);
  assert.ok(fuzzyScore('walle', 'WALL·E') >= 950);
  assert.equal(fuzzyScore('dont look up', "Don't Look Up"), 1000);
  assert.ok(fuzzyScore('matrix', 'The Matrix') >= 950);
  assert.ok(fuzzyScore('bronte', 'Charlotte Brontë') >= 800);
  assert.equal(fuzzyScore('smorrebrod', 'Smørrebrød'), 1000);
});

test('films and series are not pushed out by songs, and artists are found through their albums', () => {
  const songs = Array.from({ length: 24 }, (_, i) => ({ id: `s${i}`, type: 'Audio', name: 'Love', albumArtist: 'Somebody' }));
  const library = [...songs, { id: 'm1', type: 'Movie', name: 'Love Actually' }, { id: 'm2', type: 'Movie', name: 'Glover Street' },
    { id: 'al', type: 'MusicAlbum', name: 'Hello', albumArtist: 'Lovebirds', artistId: 'ar' }];
  const ranked = rankMedia('love', songs, library, { limit: 24, caps: true }).map(row => row.item.id);
  assert.equal(ranked[0], 'm1');
  assert.ok(ranked.includes('ar'));
  assert.equal(ranked.filter(id => id.startsWith('s')).length, 8);
  assert.equal(new Set(ranked).size, ranked.length);
  assert.deepEqual(rankMedia('original title', [{ id: 'x', type: 'Movie', name: 'Translated' }], [], { limit: 5 }).map(r => r.item.id), ['x']);
});

test('guesses disappear when enough titles really match', () => {
  const library = ['Rings', 'Rings of Power', 'Lord of the Rings', 'Kings Road'].map((name, i) => ({ id: String(i), type: 'Movie', name }));
  assert.deepEqual(rankMedia('rings', [], library, { limit: 10 }).map(row => row.item.id), ['0', '1', '2']);
  assert.deepEqual(rankMedia('rigns', [], library, { limit: 10 }).map(row => row.item.id), ['0', '1', '2']);
});

test('a large library is ranked quickly', () => {
  const library = Array.from({ length: 40_000 }, (_, i) => ({ id: String(i), type: 'Audio', name: `Track number ${i} of the évening`, albumArtist: `Artist ${i % 900}`, album: `Album ${i % 3000}` }));
  rankMedia('harry', [], library, { limit: 24 });
  const start = performance.now();
  rankMedia('harry poter', [], library, { limit: 24 });
  const ms = performance.now() - start;
  console.log(`40000 titles: ${Math.round(ms)} ms`);
  assert.ok(ms < 3000);
});
