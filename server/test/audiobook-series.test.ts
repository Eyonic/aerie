import assert from 'node:assert/strict';
import test from 'node:test';
import { displaySeriesName, groupSeries, sortSeries } from '../src/services/audiobook-series.js';

const book = (id: string, title: string, series?: string, author = 'A', addedAt?: number) => ({ id, libraryItemId: id, title, series, author, coverUrl: `/c/${id}`, addedAt }) as any;

test('series names are tidied for display', () => {
  assert.equal(displaySeriesName('00 - THE BROKEN BOOKS'), 'THE BROKEN BOOKS');
  assert.equal(displaySeriesName('Time Core #1'), 'Time Core');
  assert.equal(displaySeriesName('"Earth" Release: "Earth" Release #2 #2'), '"Earth" Release: "Earth" Release');
  assert.equal(displaySeriesName('Moonstone Path'), 'Moonstone Path');
  assert.equal(displaySeriesName('03 The Final Keeper'), 'The Final Keeper');
  assert.equal(displaySeriesName('1% Lifesteal'), '1% Lifesteal');
  assert.equal(displaySeriesName('100th Run'), '100th Run');
});

test('books group by series in reading order; books without a series form one last group', () => {
  const groups = groupSeries([
    book('3', 'Healing Skies', 'Iron Tyrant #3', 'Seth Ring'),
    book('1', 'Chain of Feathers', 'Iron Tyrant #1', 'Seth Ring'),
    book('2', "Crow's Fortune", 'Iron Tyrant #2', 'Seth Ring'),
    book('t2', '02 Frozen Time Two', 'Time Core'),
    book('t1', '01 Frozen Time', 'Time Core'),
    book('s', 'Dune'),
    book('b', 'A Cultivation Gamelit Novel'),
    book('w1', 'Otherlife Awakenings', '01 William D. Arand - Selfless Hero Trilogy Series', 'William D. Arand'),
    book('y', 'Some Book', '2025'),
    book('c', 'Credits Book', 'Adam Lance - foreword, Micky Carre, Michael Dalton - foreword'),
    book('m', 'Academy Life as an Archmage', 'Academy Life as an Archmage #1, Ardenth Academy'),
  ]);
  assert.ok(!groups.some(g => g.name === '2025'), 'a year is not a series');
  assert.equal(groups.find(g => g.name === 'Academy Life as an Archmage')?.books[0].seriesNumber, 1, 'first of several series counts');
  assert.ok(groups.some(g => g.name === 'Selfless Hero Trilogy Series'), 'folder number and author prefix removed');
  const iron = groups.find(g => g.name === 'Iron Tyrant')!;
  assert.deepEqual(iron.books.map(b => b.id), ['1', '2', '3']);
  assert.deepEqual(iron.books.map(b => b.seriesNumber), [1, 2, 3]);
  assert.equal(iron.author, 'Seth Ring');
  assert.equal(iron.coverUrl, '/c/1', 'cover of book 1');
  assert.deepEqual(groups.find(g => g.name === 'Time Core')!.books.map(b => b.id), ['t1', 't2']);
  const sorted = sortSeries(groups, 'name');
  assert.deepEqual(sorted.map(g => g.name), ['Academy Life as an Archmage', 'Iron Tyrant', 'Selfless Hero Trilogy Series', 'Time Core', 'Standalone books']);
  assert.deepEqual(sorted.at(-1)!.books.map(b => b.title), ['A Cultivation Gamelit Novel', 'Credits Book', 'Dune', 'Some Book']);
  assert.equal(sortSeries(groups, 'books')[0].name, 'Iron Tyrant');
});

test('"recently updated" puts the series that got a book most recently first', () => {
  const groups = groupSeries([
    book('a1', 'Old 1', 'Old Series #1', 'A', 1_000), book('a2', 'Old 2', 'Old Series #2', 'A', 2_000),
    book('n1', 'New 1', 'New Series #1', 'B', 500), book('n2', 'New 2', 'New Series #2', 'B', 9_000),
    book('s', 'Alone', undefined, 'C', 99_000),
  ]);
  assert.deepEqual(sortSeries(groups, 'recent').map(g => g.name), ['New Series', 'Old Series', 'Standalone books']);
  assert.equal(groups.find(g => g.name === 'New Series')!.updatedAt, 9_000);
});

test('books without series metadata are placed by title/folder; dupes collapse; credits and mojibake are cleaned', async () => {
  const { cleanAuthor } = await import('../src/lib/series-order.js');
  const { repairMojibake } = await import('../src/lib/text-repair.js');
  const folders: Record<string, string> = { be2: 'Backstreet Evolutionist, Book 2/Backstreet_Evolutionist_(Book_2).m4b', be1: 'Backstreet Evolutionist, Book 1' };
  const groups = groupSeries([
    book('bmf8', 'Harvest', 'Battle Mage Farmer #8', 'Seth Ring'),
    book('bmf9', 'Culmination (Battle Mage Farmer #9)', undefined, 'Seth Ring'),
    book('hw8', "Healer's Way 8", undefined, 'Rhaegar'),
    book('hw9', "Healer's Way 9", undefined, 'Rhaegar'),
    book('lw1', 'The Last War Wizard 1', undefined, 'Kevin Pettway'),
    book('lw2', 'The Last War Wizard 2', undefined, 'Kevin Pettway'),
    book('lw3', 'The Last War Wizard 3', undefined, 'Kevin Pettway'),
    book('rr1', 'Right of Retribution', undefined, 'Ryan Kirk'),
    { ...book('rr2', 'Right of Retribution (Unabridged)', undefined, 'Ryan Kirk'), progressPct: 40 },
    book('be1', 'Backstreet Evolutionist', undefined, 'Anton Panarin'),
    book('be2', 'Backstreet Evolutionist', undefined, 'Anton Panarin'),
    book('ench', 'Enchanter 7', undefined, 'Jack Bryce'),
    book('dcc1', 'Dungeon Crawler Carl Book 1', undefined, 'Matt Dinniman'),
  ], id => folders[id]);
  const named = (name: string) => groups.find(g => g.name.toLowerCase() === name.toLowerCase());
  assert.deepEqual(named('Battle Mage Farmer')?.books.map(b => [b.id, b.seriesNumber]), [['bmf8', 8], ['bmf9', 9]], '#9 in the title joins the ABS series');
  assert.deepEqual(named("Healer's Way")?.books.map(b => b.seriesNumber), [8, 9], 'weak "Title 9" hints group when two agree');
  assert.equal(named('The Last War Wizard')?.bookCount, 3);
  assert.equal(named('Dungeon Crawler Carl')?.bookCount, 1, 'an explicit "Book 1" is a series even alone');
  assert.deepEqual(named('Backstreet Evolutionist')?.books.map(b => b.id), ['be1', 'be2'], 'folder names carry the series');
  const standalone = groups.find(g => g.standalone)!;
  assert.deepEqual(standalone.books.map(b => b.id).sort(), ['ench', 'rr2'],
    'a lone weak hint stays standalone; the duplicate with progress is kept once');
  assert.equal(cleanAuthor('Book 1 Parallax'), undefined);
  assert.equal(cleanAuthor('Jane Doe - Translator - translator'), 'Jane Doe');
  assert.equal(cleanAuthor('Ryan Kirk, Ryan Kirk'), 'Ryan Kirk');
  assert.equal(cleanAuthor('Jane Doe (Translator), Max Mustermann'), 'Jane Doe, Max Mustermann');
  assert.equal(repairMojibake('Ã‰lan Vital â€“ Book CafÃ©'), 'Élan Vital – Book Café');
  assert.equal(repairMojibake('Café Ångström'), 'Café Ångström', 'clean text is untouched');
  assert.equal(displaySeriesName('Les MisÃ©rables #2'), 'Les Misérables');
});

test('series keys ignore apostrophes: "The Healers Way #9" joins "The Healer\'s Way"', () => {
  const groups = groupSeries([
    book('h1', 'Tending the Wounded', "The Healer's Way #1", 'Rhaegar'),
    book('h2', 'Mending Bones', "The Healer's Way", 'Rhaegar'),
    book('h9', 'The Healers Way #9', undefined, 'Rhaegar'),
  ]);
  const healer = groups.filter(g => /healer/i.test(g.name));
  assert.equal(healer.length, 1, 'one group');
  assert.equal(healer[0].name, "The Healer's Way", 'the metadata name is shown');
  assert.deepEqual(healer[0].books.map(b => [b.id, b.seriesNumber]), [['h1', 1], ['h9', 9], ['h2', undefined]]);
});

test('an unnumbered book 1 + a weak "Title 2" by the same author form a series', () => {
  const groups = groupSeries([
    book('v1', 'Vampire Slayer Academy', undefined, 'Rebecca Chastain'),
    book('v2', 'Vampire Slayer Academy 2', undefined, 'Rebecca Chastain'),
    book('f1', 'The Fanged and the Furious', undefined, 'Kit Kovac'),
    book('f2', 'The Fanged and the Furious 2', undefined, 'Kit Kovac'),
    // Unrelated authors never pair up through a bare title.
    book('x1', 'Book', undefined, 'Someone Else'),
    book('x2', 'Book 2', undefined, 'Another Writer'),
    book('d1', 'Midnight Garden', undefined, 'Ann Author'),
    book('d2', 'Midnight Garden 2', undefined, 'Bob Writer'),
    // Same author, but the sequel is not a "Title N" of the first.
    book('n1', 'Dune', undefined, 'Frank Herbert'),
    book('n2', 'Dune Messiah', undefined, 'Frank Herbert'),
  ]);
  const named = (name: string) => groups.find(g => g.name.toLowerCase() === name.toLowerCase());
  assert.deepEqual(named('Vampire Slayer Academy')?.books.map(b => [b.id, b.seriesNumber]), [['v1', 1], ['v2', 2]]);
  assert.deepEqual(named('The Fanged and the Furious')?.books.map(b => [b.id, b.seriesNumber]), [['f1', 1], ['f2', 2]]);
  assert.equal(named('The Fanged and the Furious')?.author, 'Kit Kovac');
  const standalone = groups.find(g => g.standalone)!;
  assert.deepEqual(standalone.books.map(b => b.id).sort(), ['d1', 'd2', 'n1', 'n2', 'x1', 'x2']);
});

test('a "Title 2" joins the metadata series its unnumbered book 1 is filed under', () => {
  const groups = groupSeries([
    book('v1', 'Vampire Slayer Academy', 'Hunters of the Undead #1', 'Landon Scott'),
    book('v2', 'Vampire Slayer Academy 2 (Unabridged)', undefined, 'Landon Scott'),
    book('f1', 'The Fanged and the Furious', 'Misfit Militia #1', 'Evan Barker, Landon Scott'),
    book('f2', 'The Fanged and the Furious 2 (Unabridged)', undefined, 'Landon Scott, Evan Barker'),
    // Another author's "Title 2" stays out.
    book('o2', 'Vampire Slayer Academy 2', undefined, 'Someone Else'),
  ]);
  const named = (name: string) => groups.find(g => g.name.toLowerCase() === name.toLowerCase());
  assert.deepEqual(named('Hunters of the Undead')?.books.map(b => [b.id, b.seriesNumber]), [['v1', 1], ['v2', 2]]);
  assert.deepEqual(named('Misfit Militia')?.books.map(b => [b.id, b.seriesNumber]), [['f1', 1], ['f2', 2]]);
  assert.ok(groups.find(g => g.standalone)?.books.some(b => b.id === 'o2'));
});

test('"All books" uses the series view\'s dedupe', async () => {
  const { dedupeLibrary } = await import('../src/services/audiobook-series.js');
  const books = [
    book('a', 'Right of Retribution', undefined, 'Ryan Kirk'),
    { ...book('b', 'Right of Retribution (Unabridged)', undefined, 'Ryan Kirk'), progressPct: 40 },
    book('c', 'Harvest', 'Battle Mage Farmer #8', 'Seth Ring'),
    book('d', 'Harvest', 'Battle Mage Farmer #8', 'Seth Ring'),
    book('e', 'Book 1', 'Saga A', 'X'),
    book('f', 'Book 2', 'Saga A', 'X'),
  ];
  const kept = dedupeLibrary(books);
  assert.deepEqual(kept.map(b => b.id), ['b', 'c', 'e', 'f'], 'the copy with progress wins and keeps the first copy\'s place');
  const grouped = groupSeries(books).reduce((n, g) => n + g.bookCount, 0);
  assert.equal(kept.length, grouped, 'same count as the series view');
});

test('book numbers: novellas, "BK06", roman numbers, a name that starts with a number, and book 1 without one', () => {
  const groups = groupSeries([
    book('n7', 'Fugue: Nightlord, Book 7', 'Nightlord #7'), book('n8', 'Eight', 'Nightlord #8'),
    book('n71', "Phoebe's Tale (Nightlord, Book 7.1)", 'Nightlord #7.1'),
    book('d6', 'BK06', 'The Dark Healer'), book('d5', 'The Dark Healer: Book 5', 'The Dark Healer #5'),
    book('j2', 'All Jobs: Book II (Unabridged)', 'All Jobs'), book('j3', 'All Jobs 3', 'All Jobs #3'),
    book('m2', 'Miles, the second', '12 Miles Below #2'), book('m1', '12 Miles Below', '12 Miles Below'),
    book('i2', 'Incubus Inc., Book 2', '08 Randi Darren - Incubus Inc Series'), book('i1', 'Incubus Inc.', '08 Randi Darren - Incubus Inc Series'),
    book('t1', 'Trailer Park Elves, Book 1', 'Trailer Park Elves #0'),
    book('e4', 'Enchanter 4', 'Enchanter, Book #4'), book('e2', 'Enchanter 2', 'Enchanter #2'),
    book('o2', 'Blood Rites 2', 'Blood Rites #2'), book('o', 'Blood Rites: The Complete Series', 'Blood Rites'),
  ].map(b => ({ ...b, author: b.id.startsWith('i') ? 'Randi Darren' : 'A' })));
  const order = (name: string) => groups.find(g => g.name === name)?.books.map(b => [b.id, b.seriesNumber]);
  assert.deepEqual(order('Nightlord'), [['n7', 7], ['n71', 7.1], ['n8', 8]]);
  assert.deepEqual(order('The Dark Healer'), [['d5', 5], ['d6', 6]]);
  assert.deepEqual(order('All Jobs'), [['j2', 2], ['j3', 3]]);
  assert.deepEqual(order('Miles Below')?.at(-1), ['m1', undefined], 'the 12 is not a book number');
  assert.deepEqual(order('Incubus Inc Series'), [['i1', 1], ['i2', 2]]);
  assert.deepEqual(order('Trailer Park Elves'), [['t1', 1]]);
  assert.deepEqual(order('Enchanter'), [['e2', 2], ['e4', 4]], '"Enchanter, Book #4" is the same series');
  assert.deepEqual(order('Blood Rites'), [['o2', 2], ['o', undefined]], 'a complete set is not book 1');
});

test('the same recording filed under two titles counts once; another recording of that number stays', async () => {
  const { dedupeLibrary } = await import('../src/services/audiobook-series.js');
  const long = (id: string, title: string, minutes: number, series?: string) => ({ ...book(id, title, series), durationSec: minutes * 60 });
  const books = [long('a', 'Backyard Dungeon 6', 444, 'Backyard Dungeon #6'), long('b', 'Backyard Dungeon 06', 444),
    long('c', 'Red Bounty', 543, 'Backyard Starship #2'), long('d', 'Backyard Starship: Origins 2', 108, 'Backyard Starship')];
  assert.deepEqual(dedupeLibrary(books).map(b => b.id), ['a', 'c', 'd']);
  assert.equal(groupSeries(books).find(g => g.name === 'Backyard Dungeon')?.bookCount, 1);
  const halves = [long('p1', 'Warbreaker (1 of 2)', 400, 'Warbreaker #1'), long('p2', 'Warbreaker (2 of 2)', 400, 'Warbreaker #1')];
  assert.equal(dedupeLibrary(halves).length, 2, 'equally long halves are two items');
});

test('a recognised book gives a missing number, only within the same series', () => {
  const places: Record<string, any> = { r: { series: 'Nexus Runner', n: 3 }, x: { series: 'Something Else', n: 1 }, k: { series: 'Nexus Runner', n: 9 } };
  const groups = groupSeries([book('x', 'Ash', 'Nexus Runner'), book('r', 'Rampage', 'Nexus Runner'), book('k', 'Start', 'Nexus Runner #1')], undefined, id => places[id]);
  assert.deepEqual(groups[0].books.map(b => [b.id, b.seriesNumber]), [['k', 1], ['r', 3], ['x', undefined]]);
});
