// Shared image pipeline for Moments and chat photos: everything a family member
// uploads is decoded and RE-ENCODED (never stored as sent), which drops EXIF/GPS
// and neutralises anything that is not really an image.
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import sharp from 'sharp';
import { config } from '../../config.js';
import { fail } from './store.js';

export const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const MAX_EDGE = 1600;
export type ImageArea = 'moments' | 'chat';
const FORMATS = new Set(['jpeg', 'png', 'webp', 'heif']);

export const imageDir = (area: ImageArea) => path.join(config.dataDir, 'steprace', area);
export const uploadTmpDir = () => path.join(config.dataDir, 'tmp');
export const imageFile = (area: ImageArea, id: string | number) => path.join(imageDir(area), `${String(id).replace(/[^A-Za-z0-9_-]/g, '')}.webp`);

export type ImageProcessor = (source: string, destination: string) => Promise<void>;
const sharpProcessor: ImageProcessor = async (source, destination) => {
  const open = () => sharp(source, { failOn: 'error', limitInputPixels: 200_000_000 });
  const meta = await open().metadata();
  if (!meta.format || !FORMATS.has(meta.format)) throw new Error('unsupported_format');
  // No withMetadata(): sharp writes pixels only, so EXIF/GPS/ICC comments are gone.
  await open().rotate().resize(MAX_EDGE, MAX_EDGE, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(destination);
};
let processor: ImageProcessor = sharpProcessor;
/** Test seam for machines where the native sharp binary cannot load. */
export function setImageProcessor(next: ImageProcessor | null) { processor = next || sharpProcessor; }

export async function storeImage(area: ImageArea, id: string | number, uploadedPath: string) {
  const destination = imageFile(area, id);
  const temporary = `${destination}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.promises.mkdir(imageDir(area), { recursive: true, mode: 0o700 });
    await processor(uploadedPath, temporary);
    await fs.promises.rename(temporary, destination);
  } catch {
    throw fail(400, 'invalid_image');
  } finally {
    fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

export const removeImage = (area: ImageArea, id: string | number) => fs.promises.rm(imageFile(area, id), { force: true }).catch(() => {});
export const discardUpload = (file: { path?: string } | undefined) => { if (file?.path) fs.promises.rm(file.path, { force: true }).catch(() => {}); };

export async function sendImage(area: ImageArea, id: string | number, res: Response, maxAgeSeconds: number) {
  const file = imageFile(area, id);
  if (!(await fs.promises.access(file).then(() => true, () => false))) return res.status(404).json({ error: 'not_found' });
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('Cache-Control', `private, max-age=${maxAgeSeconds}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  fs.createReadStream(file).pipe(res);
}

/** Removes files whose row is gone (account deleted → rows cascade, files do not). */
export async function sweepOrphans(area: ImageArea, keep: Set<string>, olderThanMs = 60 * 60_000) {
  const entries = await fs.promises.readdir(imageDir(area)).catch(() => [] as string[]);
  let removed = 0;
  for (const name of entries) {
    if (keep.has(name.replace(/\.webp$/, '')) && name.endsWith('.webp')) continue;
    const file = path.join(imageDir(area), name);
    const stat = await fs.promises.stat(file).catch(() => null);
    if (!stat || Date.now() - stat.mtimeMs < olderThanMs) continue;
    await fs.promises.rm(file, { force: true }).catch(() => {});
    removed += 1;
  }
  return removed;
}
