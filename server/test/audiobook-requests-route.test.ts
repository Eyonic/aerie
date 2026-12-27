import assert from 'node:assert/strict';
import test, { mock } from 'node:test';

const audits: any[][] = [];
const sqliteNow = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString().slice(0, 19).replace('T', ' ');
let auditRows: any[] = [];
const queued: any[] = [];
mock.module(new URL('../src/lib/db.js', import.meta.url).href, { namedExports: {
  db: { prepare: (sql: string) => ({
    get: (hash: string) => auditRows.find(r => r.target === hash) ? { 1: 1 } : undefined,
    all: (userId: number) => auditRows.filter(r => r.user_id === userId),
  }) },
  audit: (...args: any[]) => { audits.push(args); auditRows.push({ user_id: args[0], target: args[3], ts: sqliteNow(), meta: JSON.stringify(args[5]) }); },
} });
mock.module(new URL('../src/services/audiobookbay.js', import.meta.url).href, { namedExports: {
  requestsConfigured: () => true,
  queue: async (...args: any[]) => { queued.push(args); },
  inLibrary: async (titles: string[]) => titles.map(t => t === 'Arrived'),
  libraryMatches: async (items: { title: string }[]) => items.map(i => i.title === 'Arrived' ? { id: 'abs-arrived', title: 'Arrived' } : null),
} });
mock.module(new URL('../src/services/audiobook-catalog.js', import.meta.url).href, { namedExports: {
  status: async () => ({ online: true, live: true, requests: true, catalogSize: 1 }),
  ensureSynced: async () => undefined,
  latest: async () => [{ id: 'a', title: 'A' }],
  browse: async () => ({ items: [], total: 0 }),
  search: async () => [],
  detail: async (id: string) => ({ infoHash: id === 'dup' ? 'b'.repeat(40) : 'a'.repeat(40), trackers: [], size: '1 GB' }),
} });
for (const name of ['jellyseerr', 'lidarr']) {
  mock.module(new URL(`../src/services/${name}.js`, import.meta.url).href, { namedExports: {
    configured: () => false, status: async () => false,
  } });
}
const router = (await import('../src/routes/requests.js')).default;

async function call(method: string, path: string, req: any) {
  const state: any = { status: 200, body: undefined };
  const res: any = { status(c: number) { state.status = c; return this; }, json(v: any) { state.body = v; return this; } };
  const layers = (router as any).stack.filter((l: any) => (l.route ? l.route.path === path && l.route.methods[method] : typeof l.match === 'function' && l.match(path)));
  let error: unknown;
  for (const layer of layers) {
    let advanced = false;
    const handle = layer.route ? layer.route.stack.at(-1).handle : layer.handle;
    await handle(req, res, (e?: unknown) => { advanced = true; error = e; });
    if (!advanced || error) break;
  }
  if (error) throw error;
  return state;
}
const user = (features: any = {}) => ({ user: { id: 7, username: 'u7', features }, body: {}, query: {} });

test('members without the audiobooks feature cannot browse or request books', async () => {
  const r = await call('get', '/books/feed', user({ audiobooks: false }));
  assert.equal(r.status, 403);
  const s = await call('get', '/status', user({ audiobooks: false }));
  assert.deepEqual(s.body.books, { configured: false, online: false, requests: false });
});

test('a request queues once; a repeat of the same torrent is reported, not re-added', async () => {
  const first = await call('post', '/books', { ...user(), body: { id: 'enchanter-7', title: 'Enchanter 7', coverUrl: 'https://evil/x' } });
  assert.equal(first.body.already, false);
  assert.equal(queued.length, 1);
  assert.equal(audits[0][2], 'audiobook_requested');
  assert.equal(audits[0][5].coverUrl, undefined, 'only proxied cover paths are stored');
  const again = await call('post', '/books', { ...user(), user: { id: 8, username: 'u8', features: {} }, body: { id: 'enchanter-7', title: 'Enchanter 7' } });
  assert.equal(again.body.already, true);
  assert.equal(queued.length, 1);
  assert.equal(audits.length, 1);
  const bad = await call('post', '/books', { ...user(), body: { id: '', title: '' } });
  assert.equal(bad.status, 400);
});

test('my audiobook requests show only my rows and flip to available once in the library', async () => {
  auditRows.push({ user_id: 7, target: 'c'.repeat(40), ts: sqliteNow(), meta: JSON.stringify({ title: 'Arrived', id: 'arrived' }) });
  auditRows.push({ user_id: 9, target: 'd'.repeat(40), ts: sqliteNow(), meta: JSON.stringify({ title: 'Someone else' }) });
  auditRows.push({ user_id: 7, target: 'e'.repeat(40), ts: sqliteNow(-10 * 86400_000), meta: JSON.stringify({ title: 'Never Came' }) });
  const r = await call('get', '/books/mine', user());
  assert.deepEqual(r.body.map((b: any) => [b.title, b.status]),
    [['Enchanter 7', 'downloading'], ['Arrived', 'available'], ['Never Came', 'stalled']]);
  assert.equal(r.body[1].libraryItemId, 'abs-arrived', 'an arrived request links to its library book');
});
