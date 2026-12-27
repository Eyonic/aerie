// Public side of "save this audiobook to my device": GET /api/books/dl/<ticket>.
// Mounted before the session middleware, because a phone's download manager
// cannot send Aerie's cookie or bearer token; the ticket is the authority. The
// account and its audiobook access are re-checked on every request, so a
// disabled member's links stop working at once.
import { Router } from 'express';
import * as abs from '../services/audiobookshelf.js';
import { findUserById, rowToUser } from '../lib/auth.js';
import { assertContentFeature } from '../services/content-access.js';
import { attachmentDisposition, bookDownloadName, resolveBookDownloadTicket } from '../services/book-download.js';
import { bookTooBigToDownload, combineMode, streamCombinedBook } from '../services/book-combine.js';
import { proxyAudio } from './books.js';

const r = Router();

r.get(['/:ticket', '/:ticket/:name'], async (req, res, next) => {
  const granted = resolveBookDownloadTicket(String(req.params.ticket || ''));
  if (!granted) return res.status(404).json({ error: 'download_link_expired' });
  const account = findUserById(granted.userId);
  if (!account) return res.status(404).json({ error: 'download_link_expired' });
  try { assertContentFeature(rowToUser(account), 'audiobooks'); }
  catch { return res.status(404).json({ error: 'download_link_expired' }); }
  try {
    const plan = await abs.downloadPlan(granted.itemId);
    if (!plan.files.length) return res.status(404).json({ error: 'no_audio' });
    if (bookTooBigToDownload(plan.files)) return res.status(413).json({ error: 'book_too_big' });
    const attach = () => {
      res.setHeader('Content-Disposition', attachmentDisposition(bookDownloadName(plan)));
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
    };
    // One audio file is handed over as it is (resumable). Loose files are
    // joined into a single MP3 on the fly: a phone wants one playable file.
    if (plan.files.length === 1) return await proxyAudio(req, res, abs.directFileUrl(granted.itemId, plan.files[0].ino), attach);
    if (plan.files.some(file => !/^[A-Za-z0-9_-]{1,64}$/.test(file.ino))) return res.status(502).json({ error: 'combine_source_invalid' });
    await streamCombinedBook(req, res, {
      urls: plan.files.map(file => abs.directFileUrl(granted.itemId, file.ino)),
      mode: combineMode(plan.files), title: plan.title, author: plan.author, beforeBody: attach,
    });
  } catch (e) { next(e); }
});

export default r;
