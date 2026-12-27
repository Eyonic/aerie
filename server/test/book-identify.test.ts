import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: { db: {}, getSetting: () => '', setSetting: () => {} } });
const { scoreCandidate, cleanName, transcriptQuery, enumerateUnits, claimOf, listingNames, announces, IDENTIFIED } = await import('../src/services/book-identify.js');
const { seriesPosition } = await import('../src/lib/series-order.js');

// Real Audible catalogue answers for "Fermentation" / Seth Ring.
const book = (asin: string, title: string, extra: any = {}) => ({ asin, title, authors: ['Seth Ring'], narrators: ['Michael Kramer'],
  series: [{ name: 'Battle Mage Farmer', n: 4 }], runtimeMin: 720, language: 'english', ...extra });
const ferment = book('B0BVDVSJMR', 'Fermentation');
const dramatized = book('B0DJMZB8BS', 'Fermentation (Dramatized Adaptation)', { narrators: ['Nazia Chaudhry', 'full cast'], runtimeMin: 503 });
const german = book('B0CP8S6DJW', 'Fermentierung [Fermentation]', { narrators: ['Björn Boresch'], series: [{ name: 'Kampfmagischer Farmer [Battle Magic Farmer] [German Edition]', n: 4 }], runtimeMin: 802, language: 'german' });
const book5 = book('B0X', 'Transformation', { series: [{ name: 'Battle Mage Farmer', n: 5 }], runtimeMin: 700 });
const fileHint = (extra: any = {}) => {
  const title = cleanName('Battle Mage Farmer - Book 004 - Fermentation.m4b');
  return { title, author: 'Seth Ring', pathText: 'Battle Mage Farmer - Seth Ring - Michael Kramer', pos: seriesPosition(title), durationSec: 719 * 60, ...extra };
};

test('a file inside a whole-series folder identifies as the right book', () => {
  const best = [ferment, dramatized, german, book5].map(b => scoreCandidate(fileHint(), b)).sort((a, b) => b.score - a.score);
  assert.equal(best[0].book.asin, 'B0BVDVSJMR');
  assert.ok(best[0].score >= IDENTIFIED, `scored ${best[0].score}`);
  for (const other of best.slice(1)) assert.ok(other.score < IDENTIFIED, `${other.book.title} scored ${other.score}`);
});

test('runtime, book number, language and author each veto a look-alike', () => {
  assert.ok(scoreCandidate(fileHint(), dramatized).score < 70, 'dramatized edition is 503 min, the file is 719');
  assert.ok(scoreCandidate(fileHint(), book5).score < 60, 'book 5 is not book 4');
  assert.ok(scoreCandidate(fileHint(), german).score < 50);
  // A wrong author is outvoted only by title + number + a runtime to the minute.
  assert.ok(scoreCandidate(fileHint({ author: 'Someone Else', durationSec: 700 * 60 }), ferment).score < IDENTIFIED);
  assert.ok(scoreCandidate(fileHint({ author: 'Someone Else' }), ferment).score >= IDENTIFIED);
});

test('without a known duration, title + author + number identify; two signals alone do not, the intro lifts them', () => {
  assert.ok(scoreCandidate(fileHint({ durationSec: undefined }), ferment).score >= IDENTIFIED);
  const blind = fileHint({ durationSec: undefined, author: undefined, pathText: '' });
  assert.ok(scoreCandidate(blind, ferment).score < IDENTIFIED);
  const heard = fileHint({ durationSec: undefined, transcript: 'Audible Studios presents Fermentation, Battle Mage Farmer, book four, by Seth Ring, narrated by Michael Kramer. Chapter one.' });
  assert.ok(scoreCandidate(heard, ferment).score >= IDENTIFIED);
});

test('intro text becomes a search', () => {
  assert.deepEqual(transcriptQuery('Audible Studios presents Fermentation, Battle Mage Farmer, book four, by Seth Ring, narrated by Michael Kramer.'),
    { keywords: 'Fermentation', author: 'Seth Ring' });
  assert.equal(transcriptQuery(''), null);
});

test('names are cleaned of release tags, bitrates, ASINs and track numbers', () => {
  assert.equal(cleanName('Law_of_the_Jungle_#13_[B0G1QLK72N].m4b'), 'Law of the Jungle #13');
  assert.equal(cleanName('The Primal Hunter 14_B0H1NGTHHS_LC_128_44100_Stereo.m4b'), 'The Primal Hunter 14');
  assert.equal(cleanName('09 - Culmination.m4b'), 'Culmination');
  assert.equal(cleanName('Logan Jacobs - Monster Girl Islands 07', ['Logan Jacobs']), 'Monster Girl Islands 7');
  assert.equal(cleanName('Return of the Greatest Hero (Unabridged)'), 'Return of the Greatest Hero');
});

test('the share splits into books: series folders per file, chapters as one book, loose files, Book 05 folders', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-identify-'));
  const touch = (rel: string) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), ''); };
  ['Battle Mage Farmer - Seth Ring/Battle Mage Farmer - Book 001 - Domestication.m4b', 'Battle Mage Farmer - Seth Ring/Battle Mage Farmer - Book 002 - Germination.m4b',
    'Peter A. Flannery/Battle Mage/01 - Battle Mage.mp3', 'Peter A. Flannery/Battle Mage/02 - Battle Mage.mp3',
    'Some Book/Some Book Part 1.m4b', 'Some Book/Some Book Part 2.m4b',
    'He Who Fights with Monsters/Book 05/He Who Fights with Monsters, Book 05.m4b',
    'Big Book/CD1/01.mp3', 'Big Book/CD2/01.mp3', '09 - Culmination.m4b'].forEach(touch);
  const units = await enumerateUnits(root);
  assert.deepEqual(units.map(u => u.key).sort(), [
    '09 - Culmination.m4b', 'Battle Mage Farmer - Seth Ring/Battle Mage Farmer - Book 001 - Domestication.m4b',
    'Battle Mage Farmer - Seth Ring/Battle Mage Farmer - Book 002 - Germination.m4b', 'Big Book',
    'He Who Fights with Monsters/Book 05', 'Peter A. Flannery/Battle Mage', 'Some Book']);
  assert.equal(units.find(u => u.key === 'Peter A. Flannery/Battle Mage')!.files.length, 2);
  assert.equal(units.find(u => u.key === 'He Who Fights with Monsters/Book 05')!.nameHint, 'He Who Fights with Monsters, Book 05');
});

test('exact runtime identifies a book without a number in its name; a heard author beats wrong metadata', () => {
  const alpha = { asin: 'A3', title: 'Alpha Transcendent', authors: ['Ramon Mejia'], narrators: ['Jeff Hays'], series: [{ name: 'Alpha LitRPG', n: 3 }], runtimeMin: 820, language: 'english' };
  assert.ok(scoreCandidate({ title: 'Alpha Transcendent', pathText: 'Ramon Mejia', pos: null, durationSec: 819 * 60 }, alpha).score >= IDENTIFIED);
  const culm = book('C9', 'Culmination', { series: [{ name: 'Battle Mage Farmer', n: 9 }], runtimeMin: 703 });
  const wrongMeta = { title: 'Culmination', author: 'Lawrence Wright', pos: null, durationSec: 704 * 60 };
  assert.ok(scoreCandidate(wrongMeta, culm).score < IDENTIFIED);
  const heard = { ...wrongMeta, transcript: 'Recorded books presents Culmination, Battlemage Farmer Book Nine, a fantasy-lit RPG adventure by Seth Ring, narrated by Michael Kramer.' };
  assert.ok(scoreCandidate(heard, culm).score >= IDENTIFIED);
  assert.deepEqual(transcriptQuery(heard.transcript), { keywords: 'Culmination', author: 'Seth Ring' });
});

test('one part of a book is not book "1" and needs an exact runtime', () => {
  const { seriesPosition: sp } = { seriesPosition };
  const shifter1 = { asin: 'S1', title: "I'm Just a Small Town Shifter", authors: ['Evan Jordan'], narrators: ['Sierra Taft'], series: [{ name: "I'm Just a Small Town Shifter", n: 1 }], runtimeMin: 540, language: 'english' };
  const name = "I'm Just a Small Town Shifter 3 Part 1";
  const hint = { title: name, author: 'Evan Jordan', pos: sp(name.replace(/\s*\bpart\s*\d+/i, '')), durationSec: 564 * 60, split: true };
  assert.equal(hint.pos?.n, 3);
  assert.ok(scoreCandidate(hint, shifter1).score < IDENTIFIED);
});

test('agreeing signals identify a book whose title differs; anything that objects stops it', () => {
  const saviors = { asin: 'Q3', title: 'Saviors', authors: ['Brian J. Nordon'], narrators: ['X'], series: [{ name: 'Quest Academy', n: 3 }], runtimeMin: 1256, language: 'english' };
  const name = 'Quest Academy, Book 3';
  assert.ok(scoreCandidate({ title: name, author: 'Brian J. Nordon', pos: seriesPosition(name), durationSec: 1257 * 60 }, saviors).score >= IDENTIFIED);
  // Same author, series and runtime, but the file is book 4.
  const four = 'Quest Academy, Book 4';
  assert.ok(scoreCandidate({ title: four, author: 'Brian J. Nordon', pos: seriesPosition(four), durationSec: 1257 * 60 }, saviors).score < IDENTIFIED);
  // A wrong library author is outvoted by title + number + runtime.
  const lv = { asin: 'L2', title: "The World's Fastest Level Up, Vol. 2", authors: ['Nagato Yamata'], narrators: [], series: [{ name: "The World's Fastest Level Up", n: 2 }], runtimeMin: 344, language: 'english' };
  const lvName = "The World's Fastest Level Up, Vol. 02";
  assert.ok(scoreCandidate({ title: cleanName(lvName), author: 'PZG', pos: seriesPosition(cleanName(lvName)), durationSec: 344 * 60 }, lv).score >= IDENTIFIED);
  // Book 17 of a series where Audible only has book 1 (runtime within 3 minutes) stays out.
  const bd1 = { asin: 'B1', title: 'Backyard Dungeon', authors: ['Logan Jacobs'], narrators: [], series: [{ name: 'Backyard Dungeon', n: 1 }], runtimeMin: 451, language: 'english' };
  assert.ok(scoreCandidate({ title: 'Backyard Dungeon 17', author: 'Logan Jacobs', pos: seriesPosition('Backyard Dungeon 17'), durationSec: 454 * 60 }, bd1).score < IDENTIFIED);
  // A GraphicAudio production is not the narrated book.
  const hofs = { asin: 'H3', title: 'House of Flame and Shadow', authors: ['Sarah J. Maas'], narrators: [], series: [{ name: 'Crescent City', n: 3 }], runtimeMin: 1782, language: 'english' };
  assert.ok(scoreCandidate({ title: 'House of Flame and Shadow (GraphicAudio)', author: 'Sarah J. Maas', pos: null, durationSec: 1782 * 60 }, hofs).score < IDENTIFIED);
  // Conflicting library tag and file name: no agreement bonus.
  const sw3 = { asin: 'S3', title: 'Immortal Swordslinger, Book 3', authors: ['Dante King'], narrators: [], series: [{ name: 'Immortal Swordslinger', n: 3 }], runtimeMin: 582, language: 'english' };
  assert.ok(scoreCandidate({ title: 'Immortal Swordslinger 3', author: 'Dante King', pos: seriesPosition('Immortal Swordslinger 3'), durationSec: 618 * 60, conflict: true }, sw3).score < IDENTIFIED);
});

test('a book Audible does not sell is claimed from its name and needs a listing with that number', () => {
  const bd1 = { asin: 'B1', title: 'Backyard Dungeon', authors: ['Logan Jacobs'], narrators: [], series: [{ name: 'Backyard Dungeon', n: 1 }], runtimeMin: 451, language: 'english' };
  const h = { title: 'Backyard Dungeon 17', author: 'Logan Jacobs', pos: seriesPosition('Backyard Dungeon 17'), durationSec: 454 * 60 };
  const claim = claimOf(h, 'Backyard Dungeon 17 - Logan Jacobs', [scoreCandidate(h, bd1)]);
  assert.deepEqual(claim && { series: claim.series, n: claim.n, author: claim.author }, { series: 'backyard dungeon', n: 17, author: 'Logan Jacobs' });
  assert.ok(listingNames({ title: 'Backyard Dungeon 17 by Logan Jacobs - Audiobook Guild', authors: [], source: 'web' }, claim!));
  assert.ok(!listingNames({ title: 'Backyard Dungeon 1 by Logan Jacobs', authors: [], source: 'web' }, claim!));
  assert.ok(!listingNames({ title: 'Backyard Dungeon 17', authors: ['Someone Else'], source: 'openlibrary' }, claim!));
  assert.ok(!listingNames({ title: 'Backyard Dungeon Books 1-17', authors: ['Logan Jacobs'], source: 'openlibrary' }, claim!));
  // Chapter ranges, splits and unknown authors make no claim.
  assert.equal(claimOf({ title: 'Supreme Magus 1 200', author: 'Ian Fowles', pos: seriesPosition('Supreme Magus 1 200') }, 'Supreme_Magus_1_200', []), null);
  assert.equal(claimOf({ title: 'Backyard Dungeon 17', pos: seriesPosition('Backyard Dungeon 17') }, 'Backyard Dungeon 17', []), null);
});

test('a web snippet confirms a number only right after the series name', () => {
  const claim = { title: 'Death Makes Me Stronger 3', series: 'death makes me stronger', n: 3, author: 'Alex Penn' };
  assert.ok(!listingNames({ title: 'Death Makes Me Stronger - Author Alex Penn', authors: [], source: 'web', text: 'Book 1 of 4 ... 3 hours of fun' }, claim));
  assert.ok(listingNames({ title: 'Death Makes Me Stronger - Author Alex Penn', authors: [], source: 'web', text: 'New release: Death Makes Me Stronger 3 is out now' }, claim));
  assert.ok(listingNames({ title: 'Backyard Dungeon (22 book series)', authors: [], source: 'web', text: 'Backyard Dungeon 17: A Reverse Portal Fantasy. by Logan Jacobs (Author)' },
    { title: 'Backyard Dungeon 17', series: 'backyard dungeon', n: 17, author: 'Logan Jacobs' }) === false, 'the title names another number (22)');
});

test('library metadata that shares no word with the file is not a claim', () => {
  const h = { title: 'Good Intentions Book 3', author: 'Elliott Kay', pos: seriesPosition('Good Intentions Book 3') };
  assert.equal(claimOf(h, '01 Life in Shadows', []), null);
  assert.notEqual(claimOf({ title: 'Painted Path, Book 2', author: 'Ellake', pos: seriesPosition('Painted Path, Book 2') }, 'Book 2 Painted Path', []), null);
});

test("book 10 is not Audible's only, unnumbered book of the series, even when the intro names the series", () => {
  const ssg = { asin: 'G1', title: "Dragon's Harbor Guild", authors: ['Alex Penn'], narrators: ['Robin Reed'], series: [{ name: "Dragon's Harbor Guild" }], runtimeMin: 520, language: 'english' };
  const name = "Dragon's Harbor Guild 10";
  const h = { title: name, author: 'Alex Penn', pos: seriesPosition(name), durationSec: 524 * 60,
    transcript: "Dragon's Harbor Guild, by Alex Penn, narrated by Robin Reed." };
  assert.ok(scoreCandidate(h, ssg).score < IDENTIFIED, `scored ${scoreCandidate(h, ssg).score}`);
  const one = { ...h, title: "Dragon's Harbor Guild 1", pos: seriesPosition("Dragon's Harbor Guild 1"), durationSec: 520 * 60 };
  assert.ok(scoreCandidate(one, ssg).score >= IDENTIFIED);
});

test('bracketed release tags are not ranges; a title/author swap in the library is undone', () => {
  const name = 'Rise, My Minions 8';
  const claim = claimOf({ title: name, author: 'Logan Jacobs', pos: seriesPosition(name) }, 'Logan Jacobs - [Rise, My Minions 8 - 1] - Rise, My Minions 8', []);
  assert.equal(claim?.n, 8);
  const condemned = { asin: 'C1', title: 'Condemned: Book 1', authors: ['Taylor Margvelashvili - translator', 'Vasily Mahanenko'], narrators: [], series: [], runtimeMin: 666, language: 'english' };
  const h = { title: 'Vasily Mahanenko', author: 'Condemned', pathText: 'Condemned', pos: null };
  const c = claimOf(h, 'Vasily Mahanenko - Condemned', [scoreCandidate(h, condemned)]);
  assert.deepEqual(c && { title: c.title, author: c.author }, { title: 'Condemned', author: 'Vasily Mahanenko' });
});

test('a folder name as author does not survive a swap either', () => {
  const condemned = { asin: 'C1', title: 'Condemned: Book 1', authors: ['Vasily Mahanenko'], narrators: [], series: [], runtimeMin: 666, language: 'english' };
  const h = { title: 'Taylor Margvelashvili, Vasily Mahanenko', pathText: 'Condemned', pos: null };
  const c = claimOf(h, 'Vasily Mahanenko - Condemned', [scoreCandidate(h, condemned)]);
  assert.deepEqual(c && { title: c.title, author: c.author }, { title: 'Condemned', author: 'Vasily Mahanenko' });
});

test('the narrator announcing the series and number confirms the name, however Whisper spells the number', () => {
  assert.ok(announces('Lottery King. Book 8. Written by Eric Vaughn. Narrated by Christopher Boucher', 'lottery king', 8));
  assert.ok(announces('Dragon Emperor XXI. Written by Eric Vaughn. An actor\'s everywhere production.', 'dragon emperor', 21));
  assert.ok(announces('Dragon Emperor Twenty-One, by Alex Penn', 'dragon emperor', 21));
  assert.ok(announces('Looting the Thirteenth Floor 3 by Eric Vaughn', 'looting the 13th floor', 3));
  assert.ok(!announces('Lottery King. Book 1. Written by Eric Vaughn.', 'lottery king', 8));
  assert.ok(!announces("Dragon's Harbor Guild, by Alex Penn, narrated by Robin Reed.", "dragon's harbor guild", 10));
  assert.ok(!announces('Chaos God 2 by Alex Penn', 'lottery king', 2));
  // A library tag that disagrees with the file name no longer blocks the claim once the narrator settles it.
  const name = 'Chaos God 2';
  const h = { title: name, author: 'Alex Penn', pos: seriesPosition(name), conflict: true, transcript: 'Chaos God 2 by Eric Vaughn Narrated by Jack Douglas' };
  assert.equal(claimOf(h, name, [])?.n, 2);
  assert.equal(claimOf({ ...h, transcript: 'Chaos God by Eric Vaughn' }, name, []), null);
});
