import type { Request, Response } from 'express';
import compression from 'compression';

/**
 * What the compression middleware may touch. Installers and other binary files
 * are already compressed: gzipping them again wastes CPU and drops the file
 * size, so the browser shows no download progress. A partial answer (resumed
 * download, seek) must keep the exact bytes it announces.
 */
export function shouldCompress(req: Request, res: Response): boolean {
  if (res.getHeader('Content-Range')) return false;
  if (/^application\/octet-stream/i.test(String(res.getHeader('Content-Type') || ''))) return false;
  return compression.filter(req, res);
}
