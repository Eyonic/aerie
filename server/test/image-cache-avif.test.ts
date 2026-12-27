import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'aerie-avif-'));
const images = await import('../src/services/image-cache.js');

const poster = await sharp({ create: { width: 600, height: 900, channels: 3, background: { r: 200, g: 80, b: 40 } } })
  .composite([{ input: Buffer.from('<svg width="600" height="900"><circle cx="300" cy="450" r="200" fill="#123"/></svg>') }])
  .jpeg().toBuffer();

test('Accept negotiation: only clients listing image/avif get AVIF', () => {
  assert.equal(images.acceptsAvif('image/avif,image/webp,image/apng,*/*;q=0.8'), true);
  assert.equal(images.acceptsAvif('image/webp,*/*'), false);
  assert.equal(images.acceptsAvif(undefined), false);
});

test('first request gets WebP at once; AVIF is made in the background and served next', async () => {
  let fetches = 0;
  const opts = { namespace: 't', key: 'poster', width: 240, quality: 80, avif: true, source: async () => { fetches++; return poster; } };
  const first = await images.cachedWebp(opts);
  assert.equal(first.type, 'image/webp');
  assert.equal(path.extname(first.file), '.webp');
  await images._avifIdleForTests();
  const second = await images.cachedWebp(opts);
  assert.equal(second.type, 'image/avif');
  assert.equal(second.hit, true);
  const meta = await sharp(second.file).metadata();
  assert.equal(meta.format, 'heif');
  assert.equal(meta.width, 240);
  assert.equal(fetches, 2, 'AVIF is encoded from the original, not from the WebP');
});

test('clients without AVIF keep getting the WebP; nothing extra is queued', async () => {
  let fetches = 0;
  const opts = { namespace: 't', key: 'plain', width: 240, quality: 80, source: async () => { fetches++; return poster; } };
  assert.equal((await images.cachedWebp(opts)).type, 'image/webp');
  await images._avifIdleForTests();
  assert.equal((await images.cachedWebp(opts)).type, 'image/webp');
  assert.equal(fetches, 1);
});

test('a failing AVIF encode leaves the WebP in service', async () => {
  let calls = 0;
  const opts = { namespace: 't', key: 'flaky', width: 240, quality: 80, avif: true,
    source: async () => { if (++calls > 1) throw new Error('upstream gone'); return poster; } };
  assert.equal((await images.cachedWebp(opts)).type, 'image/webp');
  await images._avifIdleForTests();
  assert.equal((await images.cachedWebp(opts)).type, 'image/webp');
});

test('warmVariant makes WebP + AVIF once; a second pass has nothing to do', async () => {
  let fetches = 0;
  const opts = { namespace: 't', key: 'warm', width: 480, quality: 80, source: async () => { fetches++; return poster; } };
  assert.equal(await images.warmVariant(opts), 'made');
  assert.equal(await images.warmVariant(opts), 'cached');
  assert.equal(fetches, 1, 'one download for both formats');
  const served = await images.cachedWebp({ ...opts, avif: true });
  assert.equal(served.type, 'image/avif');
  assert.equal((await images.cachedWebp(opts)).type, 'image/webp', 'WebP stays the fallback');
});

test('an entry past its refresh date is served at once, also when the service is down', async () => {
  let source = async () => poster;
  const opts = { namespace: 't', key: 'weekly', width: 240, quality: 80, maxAgeMs: 60_000, source: () => source() };
  const { file } = await images.cachedWebp(opts);
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(file, old, old);

  source = () => new Promise<Buffer>((_resolve, reject) => setTimeout(() => reject(new Error('down')), 300));
  const started = Date.now();
  assert.equal((await images.cachedWebp(opts)).file, file);
  assert.ok(Date.now() - started < 250, 'the page does not wait for the refresh');
  while (images.interactiveBusy()) await new Promise(r => setTimeout(r, 10));
  assert.ok(fs.statSync(file).size > 0, 'a failed refresh keeps the picture');

  source = async () => poster;
  await images.cachedWebp(opts);
  while (images.interactiveBusy()) await new Promise(r => setTimeout(r, 10));
  assert.ok(fs.statSync(file).mtimeMs > old.getTime() + 1000, 'and it is refreshed once the service is back');
});

test('a changed original is never answered with the old picture', async () => {
  let fetches = 0;
  const opts = { namespace: 't', key: 'edited', width: 240, maxAgeMs: 1e9, sourceMtimeMs: 1, source: async () => { fetches++; return poster; } };
  await images.cachedWebp(opts);
  assert.equal((await images.cachedWebp({ ...opts, sourceMtimeMs: Date.now() + 60_000 })).hit, false);
  assert.equal(fetches, 2);
});

test('images of a hanging service fail at once after three slow failures, and recover', () => {
  const origin = 'http://slow.test', now = 1_000_000;
  images.noteImageOrigin(origin, false, 50, now);
  for (let i = 0; i < 2; i++) images.noteImageOrigin(origin, false, 15_000, now);
  assert.equal(images.imageOriginPaused(origin, now), false);
  images.noteImageOrigin(origin, false, 15_000, now);
  assert.equal(images.imageOriginPaused(origin, now + 1_000), true);
  assert.equal(images.imageOriginPaused('http://other.test', now + 1_000), false);
  assert.equal(images.imageOriginPaused(origin, now + 21_000), false, 'tried again after a pause');
  images.noteImageOrigin(origin, true, 100, now + 21_000);
  images.noteImageOrigin(origin, false, 15_000, now + 22_000);
  assert.equal(images.imageOriginPaused(origin, now + 22_001), false, 'one success clears the count');
});
