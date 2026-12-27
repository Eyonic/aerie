import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

test('photo library: cache identity, decodability, orientation, dates and cursors', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-photolib-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'photolib-test-admin-password';
  process.env.JWT_SECRET = 'photolib-test-secret';
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const [{ db }, photolib, storage] = await Promise.all([
    import('../src/lib/db.js'), import('../src/services/photolib.js'), import('../src/services/storage.js'),
  ]);
  const id = Number(db.prepare(`INSERT INTO users
    (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode,features)
    VALUES (?,?,?,?,?,?,?,?)`).run('photolib-user', crypto.randomUUID(), 'Photolib', 'unused', 'user', '#445566', 'local_only', '{}').lastInsertRowid);
  const user = { id, username: 'photolib-user' } as any;
  const photos = path.join(await storage.userRootAsync('photolib-user'), 'Photos');
  await fsp.mkdir(photos, { recursive: true });
  const solid = (r: number, g: number, b: number, width = 64, height = 32) =>
    sharp({ create: { width, height, channels: 3, background: { r, g, b } } });
  const past = new Date('2020-01-02T03:04:05.000Z');

  await t.test('a thumbnail never outlives the photo it was made from', async () => {
    const file = path.join(photos, 'reused.png');
    await fsp.writeFile(file, await solid(255, 0, 0).png().toBuffer());
    await fsp.utimes(file, past, past);
    const first = await photolib.thumb(user, 'Photos/reused.png');
    assert.equal(await photolib.thumb(user, 'Photos/reused.png'), first, 'unchanged photo reuses its cache entry');
    await photolib.dropCached(user, 'Photos/reused.png');
    await assert.rejects(fsp.stat(first), /ENOENT/, 'deleting a photo drops its cached thumbnail');

    // Same path, same (client-supplied, past) mtime, different picture.
    await photolib.thumb(user, 'Photos/reused.png');
    await fsp.writeFile(file, await solid(0, 0, 255, 80, 40).png().toBuffer());
    await fsp.utimes(file, past, past);
    const second = await photolib.thumb(user, 'Photos/reused.png');
    const { data } = await sharp(second).resize(1, 1).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[2] > 200 && data[0] < 50, `thumbnail must show the new blue photo, got rgb(${[...data].join(',')})`);
  });

  await t.test('uploads must really decode; undrawable formats get a preview', async () => {
    const good = path.join(root, 'good.tiff');
    await fsp.writeFile(good, await solid(0, 255, 0).tiff().toBuffer());
    await photolib.assertDecodable(good);
    const junk = path.join(root, 'junk.heic');
    await fsp.writeFile(junk, 'not an image at all');
    await assert.rejects(photolib.assertDecodable(junk), (error: any) => error.status === 415 && /invalid_image|unsupported_image_format/.test(error.message));

    await fsp.copyFile(good, path.join(photos, 'scan.tiff'));
    assert.equal(photolib.needsPreview('Photos/scan.tiff'), true);
    assert.equal(photolib.needsPreview('Photos/reused.png'), false);
    const preview = await photolib.preview(user, 'Photos/scan.tiff');
    assert.equal((await sharp(preview).metadata()).format, 'webp');
    assert.notEqual(preview, await photolib.thumb(user, 'Photos/scan.tiff'), 'preview and thumbnail are separate cache entries');
  });

  await t.test('quarter-turn EXIF orientation reports displayed dimensions', async () => {
    await fsp.writeFile(path.join(photos, 'turned.jpg'), await solid(9, 9, 9, 64, 32).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    await fsp.writeFile(path.join(photos, 'upright.jpg'), await solid(9, 9, 9, 64, 32).jpeg().toBuffer());
    const turned = await photolib.indexFile(user, 'Photos/turned.jpg');
    const upright = await photolib.indexFile(user, 'Photos/upright.jpg');
    assert.deepEqual([turned?.width, turned?.height], [32, 64]);
    assert.deepEqual([upright?.width, upright?.height], [64, 32]);
  });

  await t.test('a zeroed EXIF clock falls back to the file time instead of 1899', async () => {
    const file = path.join(photos, 'noclock.jpg');
    await fsp.writeFile(file, await solid(1, 2, 3).withExif({ IFD2: { DateTimeOriginal: '0000:00:00 00:00:00' } }).jpeg().toBuffer());
    await fsp.utimes(file, past, past);
    const item = await photolib.indexFile(user, 'Photos/noclock.jpg');
    assert.equal(item?.takenAt, past.toISOString());
  });

  await t.test('timeline rejects cursors whose fields are not strings', () => {
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    assert.throws(() => photolib.timeline(user, { cursor: cursor({ takenAt: {}, path: [] }) }), (error: any) => error.status === 400 && error.message === 'bad_cursor');
    assert.throws(() => photolib.timeline(user, { cursor: 'not-base64-json' }), (error: any) => error.status === 400);
    const page = photolib.timeline(user, { limit: 1 });
    assert.equal(page.items.length, 1);
    assert.ok(page.nextCursor);
    assert.ok(photolib.timeline(user, { cursor: page.nextCursor!, limit: 5 }).items.length >= 1);
  });
});
