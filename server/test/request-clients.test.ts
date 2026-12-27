import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { mock } from 'node:test';

// Jellyseerr and Lidarr as a local stub server; the real clients talk to it.
let postReply: { status: number; body: any } = { status: 201, body: { id: 5 } };
let rows: any[] = [];
let lookup: any[] = [];
let onDetail = () => {};
let lidarrDown = 0;
const seen: { method: string; url: string; body: any }[] = [];
const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    const url = req.url || '';
    seen.push({ method: req.method || '', url, body: raw ? JSON.parse(raw) : undefined });
    const reply = (status: number, body: any) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && url === '/api/v1/request') return reply(postReply.status, postReply.body);
    if (url.startsWith('/api/v1/request?')) return reply(200, { results: rows });
    if (/^\/api\/v1\/movie\/\d+$/.test(url)) onDetail();
    if (/^\/api\/v1\/movie\/\d+$/.test(url)) return reply(200, { title: `Movie ${url.split('/').pop()}`, posterPath: '/p.jpg' });
    if (lidarrDown && url.startsWith('/api/v1/artist')) return reply(lidarrDown, {});
    if (url === '/api/v1/rootfolder') return reply(200, [{ path: '/music' }]);
    if (url.startsWith('/api/v1/artist/lookup')) return reply(200, lookup);
    if (url === '/api/v1/artist') return reply(200, req.method === 'POST' ? {} : []);
    return reply(404, {});
  });
});
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
mock.module(new URL('../src/config.js', import.meta.url).href, { namedExports: {
  config: { jellyseerr: { url, apiKey: 'k' }, lidarr: { url, apiKey: 'k' } },
} });
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: { COVER_HOSTS: [] } });
const jellyseerr = await import('../src/services/jellyseerr.js');
const lidarr = await import('../src/services/lidarr.js');
test.after(() => { server.closeAllConnections(); server.close(); mock.reset(); });

test('a duplicate (409) and "no seasons left" (202) are "already", other refusals stay errors', async () => {
  assert.deepEqual(await jellyseerr.requestMedia('movie', 1), { id: 5 });
  postReply = { status: 409, body: { message: 'Request for this media already exists.' } };
  assert.deepEqual(await jellyseerr.requestMedia('movie', 1), { already: true });
  postReply = { status: 202, body: { message: 'No seasons available to request' } };
  assert.deepEqual(await jellyseerr.requestMedia('tv', 1), { already: true });
  postReply = { status: 403, body: { message: 'blocklisted' } };
  await assert.rejects(jellyseerr.requestMedia('movie', 1), /403/);
});

test('the request list reaches past the newest 40, in order, with titles and seasons', async () => {
  rows = Array.from({ length: 90 }, (_, i) => ({ id: i + 1, type: 'movie', media: { tmdbId: 1000 + i, status: 3 } }));
  rows[1] = { id: 2, type: 'tv', media: { tmdbId: 9, status: 4, title: 'Show', posterPath: '/s.jpg', jellyfinMediaId: 'b'.repeat(32), downloadStatus: [{ size: 100, sizeLeft: 60 }] }, seasons: [{ seasonNumber: 3 }] };
  const list = await jellyseerr.listRequests();
  assert.deepEqual(list.map(r => r.id), rows.map(r => r.id));
  assert.equal(list[89].title, 'Movie 1089');
  assert.deepEqual(list[1].seasons, [3]);
  assert.deepEqual([list[1].downloadPercent, list[1].jellyfinMediaId], [40, 'b'.repeat(32)]);
  assert.match(seen.find(s => s.url.startsWith('/api/v1/request?'))!.url, /take=120/);
});

test('slow title lookups stop after a while; the list still comes, whole', async () => {
  rows = Array.from({ length: 90 }, (_, i) => ({ id: i + 1, type: 'movie', media: { tmdbId: 5000 + i, status: 5 } }));
  let lookups = 0;
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  onDetail = () => { lookups++; mock.timers.tick(1_000); };
  const list = await jellyseerr.listRequests();
  onDetail = () => {};
  mock.timers.reset();
  assert.equal(list.length, 90);
  assert.ok(lookups < 40, `${lookups} lookups`);
  assert.equal(list[89].title, 'Movie request');
  assert.equal(list[89].mediaStatus, 5);
});

test('an artist by name: any script is compared, and automatic picks never take a lookalike', async () => {
  const added = () => seen.filter(s => s.method === 'POST' && s.url === '/api/v1/artist').map(s => s.body.artistName);
  lookup = [{ foreignArtistId: 'x', artistName: '椎名林檎' }, { foreignArtistId: 'y', artistName: '宇多田ヒカル' }];
  await lidarr.requestArtistByName('宇多田ヒカル');
  assert.deepEqual(added(), ['宇多田ヒカル']);
  lookup = [{ foreignArtistId: 'z', artistName: 'Someone Similar' }];
  await assert.rejects(lidarr.requestArtistByName('Someone', { exact: true }), /artist not found/);
  assert.equal(added().length, 1);
  lookup = [{ foreignArtistId: 'b', artistName: 'Beyoncé' }];
  await lidarr.requestArtistByName('Beyonce', { exact: true });
  assert.equal(added().length, 2);
});

test('a Lidarr refusal carries no status of its own: a passed-on 401 would sign the member out', async () => {
  lidarrDown = 401;
  await assert.rejects(lidarr.requestArtistByName('Anyone'), (error: any) => /lidarr 401/.test(error.message) && error.status === undefined);
  lidarrDown = 0;
});
