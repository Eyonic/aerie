import { db, notify } from '../lib/db.js';
import { emit } from './events.js';

const TITLE = 'Upload complete';
const LINK = '/files';

/** Large files finish one by one: a batch stays one line in the bell ("12 files uploaded"). */
export function notifyUploaded(userId: number, fileName: string) {
  const last = db.prepare(`SELECT id,body,level,read FROM notifications WHERE user_id=? AND title=? AND link=?
    AND ts>=datetime('now','-10 minutes') ORDER BY ts DESC,rowid DESC LIMIT 1`).get(userId, TITLE, LINK) as any;
  // A plain upload already counts its own files ("3 file(s) uploaded to …"): never add to that one.
  const count = !last ? 0 : / file\(s\) uploaded to /.test(last.body || '') ? 0
    : Number(/^(\d+) files uploaded$/.exec(last.body || '')?.[1] || 1);
  if (!count) {
    notify(userId, TITLE, `${fileName} uploaded`, 'success', LINK, { category: 'jobs', push: false });
    return;
  }
  const body = `${count + 1} files uploaded`;
  db.prepare("UPDATE notifications SET body=?,ts=datetime('now') WHERE id=?").run(body, last.id);
  try {
    emit(userId, { type: 'notification', update: true, id: last.id, ts: new Date().toISOString(), title: TITLE, body,
      level: last.level, link: LINK, read: !!last.read, category: 'jobs' });
  } catch { /* live update is best effort */ }
}
