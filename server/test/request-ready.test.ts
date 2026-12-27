import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const settings = new Map<string, string>();
let requests: any[] = [];
let seasons: any[] = [];
let sent: { userId: number; title: string }[] = [];
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: {
  db: { prepare: (sql: string) => ({ all: (..._args: any[]) => sql.includes('FROM users') ? [{ id: 7 }]
    : requests.map((r, i) => ({ id: i + 1, user_id: 7, action: 'media_requested', ts: '2026-10-01 10:00:00', target: `jellyseerr-request:${r.id}`, meta: null })) }) },
  getSetting: (k: string, d = '') => settings.get(k) ?? d,
  setSetting: (k: string, v: string) => { settings.set(k, v); },
  notify: (userId: number, title: string) => { sent.push({ userId, title }); },
} });
mock.module(new URL('../src/services/jellyseerr.js', import.meta.url).href, { namedExports: {
  configured: () => true, listRequests: async () => requests,
  tvSeasons: async () => { if (!seasons.length) throw new Error('down'); return seasons; },
} });
mock.module(new URL('../src/services/lidarr.js', import.meta.url).href, { namedExports: { configured: () => false } });
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: { requestsConfigured: () => false } });
const { notifyReadyRequests } = await import('../src/services/request-ready.js');
const movie = (id: number, mediaStatus: number) => ({ id, mediaType: 'movie', tmdbId: 1000 + id, title: `M${id}`, mediaStatus });
const state = (value: any) => settings.set('request_ready_notified', JSON.stringify(value));

test.beforeEach(() => { sent = []; seasons = []; settings.clear(); });

test('a new season of a series that was already partly there is announced only when that season arrives', async () => {
  state({ sources: { media: true, media_wide: true }, keys: [] });
  requests = [{ id: 1, mediaType: 'tv', tmdbId: 9, title: 'Show', mediaStatus: 4, seasons: [3] }];
  await notifyReadyRequests();
  assert.deepEqual(sent, [], 'state unknown: wait');
  seasons = [{ seasonNumber: 2, state: 'available' }, { seasonNumber: 3, state: 'processing' }];
  await notifyReadyRequests();
  assert.deepEqual(sent, []);
  seasons = [{ seasonNumber: 2, state: 'available' }, { seasonNumber: 3, state: 'partial' }];
  assert.equal(await notifyReadyRequests(), 1);
  assert.equal(sent[0].title, 'Series ready: Show');
  assert.equal(await notifyReadyRequests(), 0, 'once');
});

test('the wider list does not announce the backlog after an update, later arrivals it does', async () => {
  state({ sources: { media: true }, keys: ['media:1'] });
  requests = Array.from({ length: 60 }, (_, i) => movie(i + 1, i === 59 ? 3 : 5));
  requests[1] = movie(2, 5);
  await notifyReadyRequests();
  assert.equal(sent.length, 39, 'the newest 40 behave as before');
  sent = [];
  requests[59] = movie(60, 5);
  await notifyReadyRequests();
  assert.deepEqual(sent.map(s => s.title), ['Movie ready: M60']);
});

test('an old series in the wider list stays silent, also when its seasons cannot be read at that moment', async () => {
  state({ sources: { media: true }, keys: Array.from({ length: 40 }, (_, i) => `media:${i + 1}`) });
  requests = [...Array.from({ length: 40 }, (_, i) => movie(i + 1, 5)), { id: 77, mediaType: 'tv', tmdbId: 9, title: 'Old', mediaStatus: 4, seasons: [2] }];
  sent = []; seasons = null as any;
  await notifyReadyRequests();
  seasons = [{ seasonNumber: 2, state: 'available' }];
  await notifyReadyRequests();
  assert.deepEqual(sent, []);
});
