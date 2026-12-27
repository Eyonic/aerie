// Profile-photo storage shared by the settings routes and the StepRace avatar
// endpoint, so both serve identical bytes with identical caching.
import fs from 'node:fs';
import path from 'node:path';
import type { Response } from 'express';
import { config } from '../config.js';

export const avatarsDir = path.join(config.dataDir, 'avatars');
export const avatarFile = (id: number) => path.join(avatarsDir, `${id}.webp`);

// The ?v= stamp in the URL makes the image safely long-cacheable.
export async function sendAvatar(rawId: unknown, res: Response) {
  const id = Number(rawId);
  if (!Number.isInteger(id)) return res.status(400).end();
  const file = avatarFile(id);
  if (!(await fs.promises.access(file).then(() => true, () => false))) return res.status(404).end();
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  fs.createReadStream(file).pipe(res);
}
