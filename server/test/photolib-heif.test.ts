import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';

// The real decoder (pillow-heif in the runtime image's iw3 venv) is absent from
// the build stage, so a stand-in "python" prints a prepared JPEG instead. What is
// under test is the routing: HEIC never reaches sharp's (HEVC-less) decoder.
test('photo library: HEIC/HEIF go through the fallback decoder', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'aerie-heif-'));
  process.env.DATA_DIR = path.join(root, 'data');
  process.env.FILES_ROOT = path.join(root, 'files');
  process.env.ADMIN_PASSWORD = 'heif-test-admin-password';
  process.env.JWT_SECRET = 'heif-test-secret';
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const jpeg = path.join(root, 'decoded.jpg');
  await fsp.writeFile(jpeg, await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 0, g: 128, b: 255 } } }).jpeg().toBuffer());
  const good = path.join(root, 'fake-python-ok');
  const bad = path.join(root, 'fake-python-fail');
  await fsp.writeFile(good, `#!/bin/sh\ncat '${jpeg}'\n`, { mode: 0o755 });
  await fsp.writeFile(bad, '#!/bin/sh\necho "no decoder" >&2\nexit 1\n', { mode: 0o755 });

  const [{ db }, photolib, storage] = await Promise.all([
    import('../src/lib/db.js'), import('../src/services/photolib.js'), import('../src/services/storage.js'),
  ]);
  const id = Number(db.prepare(`INSERT INTO users
    (username,storage_id,display_name,password_hash,role,avatar_color,ai_mode,features)
    VALUES (?,?,?,?,?,?,?,?)`).run('heif-user', crypto.randomUUID(), 'Heif', 'unused', 'user', '#445566', 'local_only', '{}').lastInsertRowid);
  const user = { id, username: 'heif-user' } as any;
  const photos = path.join(await storage.userRootAsync('heif-user'), 'Photos');
  await fsp.mkdir(photos, { recursive: true });
  const heic = path.join(photos, 'IMG_0001.HEIC');
  await fsp.writeFile(heic, Buffer.from('not really hevc'));
  t.after(() => { delete process.env.HEIF_PYTHON; });

  assert.equal(photolib.isHeif('a.heic'), true);
  assert.equal(photolib.isHeif('a.HEIF'), true);
  assert.equal(photolib.isHeif('a.jpg'), false);
  assert.equal(photolib.needsPreview('Photos/a.heif'), true);
  assert.ok(photolib.IMAGE_EXT.has('.heif'));

  process.env.HEIF_PYTHON = good;
  const thumb = await photolib.thumb(user, 'Photos/IMG_0001.HEIC');
  const meta = await sharp(thumb).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 40);
  // Uploads: the temp file has no extension, the original name decides.
  await photolib.assertDecodable(heic, 'IMG_0001.HEIC');

  process.env.HEIF_PYTHON = bad;
  await assert.rejects(photolib.assertDecodable(heic, 'IMG_0001.HEIC'), (error: any) => error.status === 415 && error.message === 'unsupported_image_format');
  await assert.rejects(photolib.preview(user, 'Photos/IMG_0001.HEIC'), (error: any) => error.status === 415);
  process.env.HEIF_PYTHON = path.join(root, 'missing-python');
  await assert.rejects(photolib.decodeHeif(heic), /ENOENT/);
});
