// Public side of "save this file to my phone": GET /api/files/dl/<ticket>/<name>.
// Mounted before the session middleware, because a phone's browser or download
// manager cannot send Aerie's cookie or bearer token; the ticket is the
// authority. The account and its Files access are re-checked on every request,
// so a disabled member's links stop working at once, and the path is resolved
// inside that member's own storage root exactly as /api/files/raw does.
import path from 'node:path';
import { Router } from 'express';
import { featureEnabled, findUserById, rowToUser } from '../lib/auth.js';
import * as storage from '../services/storage.js';
import * as accountShares from '../services/account-shares.js';
import { resolveFileDownloadTicket } from '../services/file-download.js';
import { attachmentHeader, neutraliseUserContent } from '../lib/safe-send.js';

const r = Router();

r.get(['/:ticket', '/:ticket/:name'], async (req, res) => {
  const expired = () => res.status(404).json({ error: 'download_link_expired' });
  const granted = resolveFileDownloadTicket(String(req.params.ticket || ''));
  if (!granted) return expired();
  const account = findUserById(granted.userId);
  if (!account) return expired();
  const user = rowToUser(account);
  if (!featureEnabled(user, 'files')) return expired();
  try {
    if (granted.copy) {
      res.type(path.extname(granted.path) || 'application/octet-stream');
      attachmentHeader(res, granted.path);
      neutraliseUserContent(res, granted.path);
      res.setHeader('Cache-Control', 'private, no-store');
      return res.sendFile(granted.copy);
    }
    let username = user.username;
    let filePath = granted.path;
    if (granted.shareId) {
      // Checked again now: a share that was withdrawn ends its links too.
      const access = accountShares.accountShareAccess(user, granted.shareId);
      username = access.owner.username;
      filePath = accountShares.ownerPathForGrant(access.grant, granted.path).ownerPath;
    }
    const { real, stat } = await storage.statRealAsync(username, filePath);
    if (!stat.isFile()) return res.status(404).json({ error: 'not_found' });
    attachmentHeader(res, filePath);
    neutraliseUserContent(res, filePath);
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(real);
  } catch {
    res.status(404).json({ error: 'not_found' });
  }
});

export default r;
