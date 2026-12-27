import assert from 'node:assert/strict';
import test from 'node:test';

process.env.JWT_SECRET ||= 'request-status-test-secret';
process.env.NTFY_URL = 'https://ntfy.example.test';
process.env.NTFY_TOPIC = 'aerie-alerts';
process.env.NTFY_TOKEN = 'tk_secret';
process.env.PUBLIC_URL = 'https://aerie.example.test';

const status = await import('../src/services/request-status.js');
const { artistState } = await import('../src/services/lidarr.js');
const ntfy = await import('../src/services/ntfy.js');

const library = [
  { title: 'Culmination', author: 'Seth Ring', series: 'Battle Mage Farmer #9' },
  { title: 'The Hero', author: 'Troy Ashford', series: 'Sword of Elathia #2' },
  { title: 'Dragon Knight_ A Fantasy Adventure for Men (Sword of Elathia, Book 3) [B0HJXVRJQR]', author: 'Troy Ashford' },
  { title: 'Evolution', author: 'Seth Ring', series: 'The Exlian Syndrome #4' },
  { title: 'Evolution', author: 'Mashton XX', series: 'Arcane Pathfinder #3' },
  { title: '09 - Healer\'s Way', author: 'Someone Else' },
];

test('requests match their Audiobookshelf book by title, main title or series number (author-gated)', () => {
  const find = (title: string, author?: string) => status.matchLibraryBook({ title, author }, library);
  assert.equal(find('Culmination (Battle Mage Farmer #9)', 'Seth Ring')?.title, 'Culmination');
  assert.equal(find('Sword of Elathia 2', 'Troy Ashford')?.title, 'The Hero');
  assert.match(find('Sword of Elathia 3', 'Troy Ashford')?.title || '', /^Dragon Knight/);
  assert.equal(find('Evolution A Fantasy LitRPG Adventure (The Exlian Syndrome Series, Book 4)', 'Seth Ring')?.series, 'The Exlian Syndrome #4');
  assert.equal(find('Evolution', 'Mashton XX')?.series, 'Arcane Pathfinder #3', 'same title, other author → the right book');
  assert.equal(find('Sword of Elathia 4', 'Troy Ashford'), null);
  assert.equal(find('Culmination', 'Somebody Else'), null, 'an author mismatch never matches');
  assert.equal(find('Healer\'s Way', 'Someone Else')?.title, '09 - Healer\'s Way', 'folder numbering is ignored');
});

test('bad ABS metadata: a numbered "09 - Culmination" under the wrong author still matches its request', () => {
  const shelf = [
    { title: '09 - Culmination', author: 'Michael Kramer' },
    { title: 'Book 4: Shattered Kingdoms Rising', author: 'Narrator Person' },
    { title: '03 - Evolution', author: 'Wrong Person' },
    { title: 'Ascendance of the Ember Crown', author: 'Wrong Person', series: 'Other Saga #2' },
  ];
  const find = (title: string, author?: string) => status.matchLibraryBook({ title, author }, shelf);
  assert.equal(status.leadingNumber('09 - Culmination'), 9);
  assert.equal(status.leadingNumber('Book 9: Culmination'), 9);
  assert.equal(status.leadingNumber('1% Lifesteal'), undefined);
  assert.equal(status.leadingNumber('2001: A Space Odyssey'), undefined);
  assert.equal(find('Culmination (Battle Mage Farmer #9)', 'Seth Ring')?.title, '09 - Culmination', 'title + series number agree');
  assert.equal(find('Shattered Kingdoms Rising (Ember Wars, Book 4)', 'Jane Roe')?.title, 'Book 4: Shattered Kingdoms Rising');
  assert.equal(find('Culmination (Battle Mage Farmer #8)', 'Seth Ring'), null, 'another series number');
  assert.equal(find('Culmination', 'Seth Ring'), null, 'no series number to confirm it');
  assert.equal(find('Evolution (Arcane Pathfinder #3)', 'Mashton XX'), null, 'a short common title needs the author');
  assert.equal(find('Ascendance of the Ember Crown (Ember Crown #2)', 'Jane Roe'), null, 'the library names another series');
  assert.equal(find('Ascendance of the Ember Crown 2', 'Jane Roe'), null, 'a weak "Title 2" hint is not enough');
  // A real author match still wins over a mislabelled copy.
  const both = [{ title: '09 - Culmination', author: 'Michael Kramer' }, { title: 'Culmination', author: 'Seth Ring' }];
  assert.equal(status.matchLibraryBook({ title: 'Culmination (Battle Mage Farmer #9)', author: 'Seth Ring' }, both)?.author, 'Seth Ring');
});

test('request statuses become available, stay downloading briefly, then turn stalled', () => {
  const now = Date.UTC(2026, 9, 19, 12);
  assert.equal(status.auditTime('2026-10-19 09:07:42'), Date.UTC(2026, 9, 19, 9, 7, 42));
  assert.equal(status.bookRequestStatus(true, now - 30 * 86400_000, now), 'available');
  assert.equal(status.bookRequestStatus(false, now - 3600_000, now), 'downloading');
  assert.equal(status.bookRequestStatus(false, now - 4 * 86400_000, now), 'stalled');
  assert.equal(status.musicRequestStatus(undefined, now, now), 'removed');
  assert.equal(status.musicRequestStatus({ status: 'requested' }, now - 3600_000, now), 'requested');
  assert.equal(status.musicRequestStatus({ status: 'requested' }, now - 90 * 86400_000, now), 'stalled');
  assert.equal(status.musicRequestStatus({ status: 'available' }, now - 90 * 86400_000, now), 'available');
});

test('Lidarr: downloaded tracks with an empty queue are "available" (partial), not "Downloading 63%"', () => {
  assert.deepEqual(artistState({ trackFileCount: 120, percentOfTracks: 63.4 }, false), { status: 'available', percent: 63, partial: true });
  assert.deepEqual(artistState({ trackFileCount: 120, percentOfTracks: 100 }, false), { status: 'available', percent: 100 });
  assert.deepEqual(artistState({ trackFileCount: 10, percentOfTracks: 20 }, true), { status: 'downloading', percent: 20, partial: true });
  assert.deepEqual(artistState({ trackFileCount: 0, percentOfTracks: 0 }, true), { status: 'downloading', percent: 0 });
  assert.deepEqual(artistState({ trackFileCount: 0 }, false), { status: 'requested', percent: 0 });
});

test('ready notifications: first sight seeds silently, later arrivals notify exactly once', () => {
  const item = (key: string) => ({ key, userId: 7, title: key, body: '', link: '/movies' });
  let state: any = { sources: {}, keys: [] };
  let step = status.selectNewlyReady(state, 'media', [item('media:1'), item('media:2')]);
  assert.deepEqual(step.notify, [], 'existing available requests are not announced');
  state = step.state;
  step = status.selectNewlyReady(state, 'media', [item('media:1'), item('media:2'), item('media:3')]);
  assert.deepEqual(step.notify.map(n => n.key), ['media:3']);
  state = step.state;
  step = status.selectNewlyReady(state, 'media', [item('media:3')]);
  assert.deepEqual(step.notify, [], 'never twice');
  // A newly configured source seeds on its own first sweep.
  step = status.selectNewlyReady(step.state, 'books', [item('book:7:abc')]);
  assert.deepEqual(step.notify, []);
});

test('ntfy pushes carry title/priority/click link, auth token, and encode non-ASCII titles', () => {
  assert.equal(ntfy.configured(), true);
  const request = ntfy.pushRequest('Service down', 'Jellyfin has failed two consecutive checks.', 'error', '/monitoring');
  assert.equal(request.url, 'https://ntfy.example.test/aerie-alerts');
  assert.equal(request.init.method, 'POST');
  assert.equal(request.init.headers.Title, 'Service down');
  assert.equal(request.init.headers.Priority, '5');
  assert.equal(request.init.headers.Authorization, 'Bearer tk_secret');
  assert.equal(request.init.headers.Click, 'https://aerie.example.test/monitoring');
  assert.equal(ntfy.headerSafe('Opslag bijna vol – 91 %'), `=?UTF-8?B?${Buffer.from('Opslag bijna vol – 91 %').toString('base64')}?=`);
  assert.equal(ntfy.headerSafe('a\r\nInjected: header'), 'a Injected: header');
});
