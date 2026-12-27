import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const MOVIE = 'a'.repeat(32), SEQUEL = 'b'.repeat(32), BOX = 'c'.repeat(32), ACTOR = 'd'.repeat(32), STUDIO = 'e'.repeat(32), TAG = 'f'.repeat(32);
const requested: string[] = [];

const response = (body: any) => ({ url: 'http://jellyfin.invalid/', status: 200, statusText: '', headers: new Headers(), body });
const outboundJson = async (value: string | URL) => {
  const url = new URL(String(value));
  requested.push(url.pathname + url.search);
  if (/\/Users\/?$/.test(url.pathname)) return response([{ Id: 'user-1' }]);
  if (url.pathname === '/Persons') return response({ Items: [
    { Id: ACTOR, Name: 'Ada Actor', Type: 'Person', ImageTags: { Primary: TAG } },
    { Id: '../System/Info', Name: 'Traversal' },
  ] });
  if (url.pathname.endsWith(`/Items/${MOVIE}`)) return response({
    Id: MOVIE, Type: 'Movie', Name: 'First', OfficialRating: 'PG-13', Taglines: ['One tagline'], PremiereDate: '1999-03-31T00:00:00.0000000Z',
    People: [{ Id: ACTOR, Name: 'Ada Actor', Role: 'Hero', Type: 'Actor', PrimaryImageTag: TAG }, { Id: 'nope', Name: 'Bad Id' }],
    Studios: [{ Id: STUDIO, Name: 'Studio One' }, { Id: 'x', Name: 'Dropped' }],
    RemoteTrailers: [{ Url: 'javascript:alert(1)' }, { Url: 'http://user:pw@intranet.example/x' }, { Url: 'https://www.youtube.com/watch?v=abc' }],
    MediaSources: [{ Name: 'First 4K', Container: 'mkv', Size: 123456, Path: '/mnt/media/First.mkv', MediaStreams: [
      { Type: 'Video', Codec: 'hevc', Width: 3840, Height: 1600 },
      { Type: 'Audio', Codec: 'eac3', Language: 'eng', Channels: 6, DisplayTitle: 'English 5.1' },
      { Type: 'Subtitle', Codec: 'subrip', Language: 'dut' },
    ] }],
  });
  if (url.searchParams.get('IncludeItemTypes') === 'BoxSet') return response({ Items: [{ Id: BOX, Name: 'The Saga' }, { Id: 'bad id', Name: 'Skipped' }] });
  if (url.searchParams.get('ParentId') === BOX) return response({ Items: [
    { Id: MOVIE, Type: 'Movie', Name: 'First' }, { Id: SEQUEL, Type: 'Movie', Name: 'Second' },
  ] });
  return response({ Items: [] });
};

mock.module(new URL('../src/config.js', import.meta.url).href, {
  namedExports: { config: { jellyfin: { url: 'http://jellyfin.invalid', apiKey: 'upstream-secret' } } },
});
mock.module(new URL('../src/services/outbound-http.js', import.meta.url).href, {
  namedExports: { OutboundHttpError: class extends Error {}, outboundJson, outboundVoid: async () => response(undefined) },
});

const jellyfin = await import('../src/services/jellyfin.js');

test('trailers are plain external http(s) links or nothing', () => {
  assert.equal(jellyfin.safeTrailerUrl('https://www.youtube.com/watch?v=abc'), 'https://www.youtube.com/watch?v=abc');
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'http://user:pw@host.example/', 'http://localhost/x', 'file:///etc/passwd', '', 42, null, 'x'.repeat(600)]) {
    assert.equal(jellyfin.safeTrailerUrl(bad), undefined, String(bad).slice(0, 30));
  }
});

test('item extras expose cast, studios and versions without the key, internal urls or (for non-admins) file facts', async () => {
  const member = await jellyfin.itemExtras(MOVIE, false);
  assert.deepEqual(member.people, [{ id: ACTOR, name: 'Ada Actor', role: 'Hero', type: 'Actor', imageUrl: `/api/media/person-image/${ACTOR}?tag=${TAG}` }]);
  assert.deepEqual(member.studios, [{ id: STUDIO, name: 'Studio One' }]);
  assert.equal(member.officialRating, 'PG-13');
  assert.equal(member.tagline, 'One tagline');
  assert.equal(member.premiereDate, '1999-03-31');
  assert.equal(member.trailerUrl, 'https://www.youtube.com/watch?v=abc');
  assert.deepEqual(member.versions, [{
    name: 'First 4K', resolution: '4K', videoCodec: 'hevc', container: 'mkv',
    audio: [{ lang: 'eng', codec: 'eac3', channels: 6, title: 'English 5.1' }],
    subs: [{ lang: 'dut', codec: 'subrip', title: undefined }],
  }]);
  assert.doesNotMatch(JSON.stringify(member), /upstream-secret|jellyfin\.invalid|\/mnt\/media/);
  const admin = await jellyfin.itemExtras(MOVIE, true);
  assert.equal(admin.versions[0].sizeBytes, 123456);
  assert.equal(admin.versions[0].path, '/mnt/media/First.mkv');
});

test('ids that are not Jellyfin GUIDs never reach an upstream URL', async () => {
  const before = requested.length;
  await assert.rejects(jellyfin.itemExtras('../System/Info'), (error: any) => error.status === 404);
  assert.throws(() => jellyfin.directPersonImageUrl('../../System/Logs'), (error: any) => error.status === 404);
  assert.deepEqual(await jellyfin.videosByIds(['not-an-id', '../x']), []);
  assert.equal(requested.length, before);
});

test('person search keeps only well-formed people and proxies their portraits', async () => {
  assert.deepEqual(await jellyfin.searchPeople('ada'), [{ id: ACTOR, name: 'Ada Actor', role: undefined, type: undefined, imageUrl: `/api/media/person-image/${ACTOR}?tag=${TAG}` }]);
});

test('box set membership is derived once and served from memory', async () => {
  const first = await jellyfin.collectionFor(MOVIE);
  assert.equal(first?.name, 'The Saga');
  assert.deepEqual(first?.items.map(item => item.id), [MOVIE, SEQUEL]);
  const calls = requested.length;
  assert.equal((await jellyfin.collectionFor(SEQUEL.toUpperCase()))?.id, BOX);
  assert.equal(await jellyfin.collectionFor('9'.repeat(32)), null);
  assert.equal(requested.length, calls, 'no further upstream requests while the index is fresh');
});
