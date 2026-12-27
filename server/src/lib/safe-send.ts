// User-controlled files are served from the application's own origin, so a
// stored .html/.svg/.js would otherwise run as same-origin script (the global
// CSP allows `script-src 'self'`). Neutralise active content before sendFile.
import path from 'node:path';
import type { Response } from 'express';

// Documents a browser would parse as markup and execute.
const ACTIVE_MARKUP = new Set(['.html', '.htm', '.xhtml', '.xht', '.shtml', '.xml', '.xsl', '.xslt', '.mht', '.mhtml', '.hta', '.rdf']);
// Still rendered through <img>, which never runs script; sandbox covers direct navigation.
const ACTIVE_IMAGE = new Set(['.svg', '.svgz']);
// Loadable through <script src> from any injected markup on this origin.
const SCRIPT = new Set(['.js', '.mjs', '.cjs', '.jsx', '.wasm']);

const SANDBOX = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src 'self'";

/** Apply response headers that make a user-supplied file inert on this origin. */
export function neutraliseUserContent(res: Response, fileName: string): void {
  const ext = path.extname(fileName).toLowerCase();
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (ACTIVE_MARKUP.has(ext) || SCRIPT.has(ext)) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Security-Policy', SANDBOX);
  } else if (ACTIVE_IMAGE.has(ext)) {
    res.setHeader('Content-Security-Policy', SANDBOX);
  } else if (ext === '.pdf') {
    // The in-app preview frames the PDF; the global headers forbid all framing,
    // which left the preview permanently blank. Same-origin framing only.
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'self'; object-src 'self'; style-src 'unsafe-inline'");
  }
}

/** RFC 6266 attachment header that survives quotes and non-ASCII names. */
export function attachmentHeader(res: Response, fileName: string): void {
  const base = path.basename(fileName);
  const ascii = base.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`);
}
