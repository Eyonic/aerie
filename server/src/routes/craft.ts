// /craft/<app>/… — static hosting for the installed Craft web apps (see
// services/craft-apps.ts). Public like /downloads: the files are open-source
// builds and every document is sandboxed, so no session is involved.
import { Router, type Response } from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import compression from 'compression';
import { BRIDGE_JS, CRAFT_APPS, CRAFT_CSP, appRoot, catalog, injectBridge, readState, writeState } from '../services/craft-apps.js';
import type { AuthedRequest } from '../lib/auth.js';

const r = Router();
// Most apps ship their large wasm uncompressed.
r.use(compression({ threshold: 1024 }));

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp', '.jpg': 'image/jpeg',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff2': 'font/woff2', '.woff': 'font/woff',
};
// Names the apps keep across releases (must revalidate); everything else carries a content hash.
const MUTABLE = /(^|\/)(index\.html|parts\.txt|manifest\.txt|[a-z]+-web\.js|audio-worklet\.js|favicon\.png)$/i;

function craftHeaders(res: Response) {
  // A sandboxed document has an opaque origin, so its own subresource loads are
  // cross-origin requests: allow them (no credentials are ever involved).
  res.setHeader('Content-Security-Policy', CRAFT_CSP);
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.removeHeader('Cross-Origin-Opener-Policy');
}

r.get('/_bridge.js', (_req, res) => {
  craftHeaders(res);
  res.type('text/javascript').setHeader('Cache-Control', 'no-cache');
  res.send(BRIDGE_JS);
});

r.get('/:app', (req, res, next) => {
  // Express matches "/photocraft/" here too (non-strict routing): only the bare name redirects.
  if (req.originalUrl.split('?')[0].endsWith('/') || !appRoot(req.params.app)) return next();
  res.redirect(301, `/craft/${encodeURIComponent(req.params.app)}/`);
});

r.get('/:app/{*file}', async (req, res, next) => {
  const root = appRoot(req.params.app);
  // Even misses answer with the sandbox headers: an app probing an optional file
  // should see a clean 404, not a CORS failure.
  craftHeaders(res);
  if (!root) return res.status(404).type('text/plain').send('not_installed');
  const parts = ([] as string[]).concat((req.params as any).file || []);
  const rel = parts.join('/') || 'index.html';
  // No dotfiles, no traversal: the joined path must stay inside the app folder.
  if (parts.some(p => !p || p.startsWith('.') || p.includes('\\'))) return res.status(404).end();
  const file = path.resolve(root, rel);
  if (!file.startsWith(root + path.sep)) return res.status(404).end();
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return res.status(404).end();
    const ext = path.extname(file).toLowerCase();
    res.setHeader('Content-Type', TYPES[ext] || 'application/octet-stream');
    res.setHeader('Cache-Control', MUTABLE.test(rel) ? 'no-cache' : 'public, max-age=31536000, immutable');
    if (rel === 'index.html') return res.send(injectBridge(await fsp.readFile(file, 'utf8')));
    res.setHeader('Content-Length', String(stat.size));
    const stream = fs.createReadStream(file);
    stream.on('error', next);
    // Leaving during a large download must not keep the file open.
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') {
      // PhotoCraft looks for host fonts in fonts/manifest.txt on every start; an
      // empty list means the same as none (its HOSTING.md) without the console 404.
      if (rel === 'fonts/manifest.txt') return res.status(200).type('text/plain').setHeader('Cache-Control', 'no-cache').send('');
      return res.status(404).end();
    }
    next(e);
  }
});

export default r;

// Authenticated catalogue for the web app (launcher + "Open with").
export const craftApiRouter = Router();
craftApiRouter.get('/apps', (_req, res) => { res.json(catalog()); });

// The member's own app preferences, relayed into the sandbox as its localStorage.
const knownApp = (id: string) => CRAFT_APPS.some(a => a.id === id);
craftApiRouter.get('/state/:app', (req: AuthedRequest, res) => {
  if (!knownApp(req.params.app as string)) return res.status(404).json({ error: 'unknown_app' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ data: readState(req.user!.id, req.params.app as string) });
});
craftApiRouter.put('/state/:app', (req: AuthedRequest, res) => {
  if (!knownApp(req.params.app as string)) return res.status(404).json({ error: 'unknown_app' });
  if (!writeState(req.user!.id, req.params.app as string, req.body?.data)) return res.status(400).json({ error: 'invalid_state' });
  res.json({ ok: true });
});
