import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import http from 'node:http';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aerie-search-'));
process.env.DATA_DIR = path.join(root, 'data');
process.env.FILES_ROOT = path.join(root, 'files');
process.env.JWT_SECRET = 'isolated-search-test';
process.env.ADMIN_PASSWORD = 'isolated-search-password';
const films = [{ id: 'hp', type: 'Movie', name: 'Harry Potter', year: 2001 }, { id: 'fr', type: 'Movie', name: 'Frozen', year: 2013 }];
const jf = {
  search: async (q: string) => films.filter(film => film.name.toLowerCase() === q),
  searchCandidates: async () => [] as any[],
  searchEpisodes: async () => { throw new Error('episodes down'); },
  listAllByType: async () => films,
  searchPeople: async () => [{ id: 'p1', name: 'Brian Glover' }, { id: 'p2', name: 'Courtney Love' }],
};
const jellyfin = await import('../src/services/jellyfin.js');
mock.module('../src/services/jellyfin.js', { namedExports: { ...jellyfin, ...jf } });
const { db } = await import('../src/lib/db.js');
const storage = await import('../src/services/storage.js');
// Written before the first search: the list of files is only read again after a while.
await fs.writeFile(path.join(await storage.userRootAsync('admin'), 'frozen pizza list.txt'), 'pepperoni');
const app = express();
app.use((req: any, _res, next) => { req.user = { id: 1, username: 'admin', role: 'admin', features: { audiobooks: false, photos: false } }; next(); });
app.use('/search', (await import('../src/routes/search.js')).default);
const server = http.createServer(app);
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const search = async (q: string) => (await fetch(`http://127.0.0.1:${(server.address() as any).port}/search?q=${encodeURIComponent(q)}`)).json() as any;
test.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await fs.rm(root, { recursive: true, force: true }); });

test('a misspelled film is found even before the library list has been read, and says what it is', async () => {
  const media = (await search('harry poter')).groups.find((group: any) => group.kind === 'media');
  assert.equal(media.results[0].id, 'hp');
  assert.equal(media.results[0].subtitle, 'Movie · 2001');
});

test('the group that has exactly what was typed comes first', async () => {
  const { groups } = await search('frozen');
  assert.deepEqual(groups.map((group: any) => group.kind).slice(0, 2), ['media', 'file']);
  assert.equal(groups[1].results[0].title, 'frozen pizza list.txt');
  assert.ok(!('tier' in groups[0]) && !('_score' in groups[1].results[0]));
});

test('people whose name starts with the word go before names that merely contain it', async () => {
  const people = (await search('love')).groups.find((group: any) => group.kind === 'person');
  assert.deepEqual(people.results.map((person: any) => person.title), ['Courtney Love']);
});
