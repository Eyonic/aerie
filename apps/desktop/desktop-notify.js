// Native OS notifications for Aerie push items. The web page (renderer) polls
// the server's policy-approved push stream and hands items here; we only show
// them while the window is not in front of the user (minimised, hidden in the
// tray or unfocused) — otherwise the in-app bell/toast already covers it.
// Clicking one brings the window back and navigates to the item's internal link.

const MAX_TITLE = 120;
const MAX_BODY = 240;

/** Internal routes only ("/requests?x=1"); anything else opens the home page. */
function safeLink(value) {
  if (typeof value !== 'string' || !value || value.length > 512) return '/';
  if (!value.startsWith('/') || value.startsWith('//') || /[\\\s\u0000-\u001f\u007f]/.test(value)) return '/';
  return value;
}

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, max);
}

function windowAway(win) {
  if (!win || win.isDestroyed?.()) return true;
  return win.isMinimized() || !win.isVisible() || !win.isFocused();
}

function createDesktopNotifier({ Notification, getWindow, createWindow, icon }) {
  const byTag = new Map();
  return {
    /** Returns true when a native notification was shown. */
    show(item) {
      if (!item || typeof item !== 'object') return false;
      if (!Notification || (typeof Notification.isSupported === 'function' && !Notification.isSupported())) return false;
      const win = getWindow();
      if (!windowAway(win)) return false;
      const title = cleanText(item.title, MAX_TITLE) || 'Aerie';
      const link = safeLink(item.link);
      const tag = cleanText(item.tag || 'general', 32);
      // One visible notification per category: a newer one replaces the older.
      try { byTag.get(tag)?.close(); } catch { /* already gone */ }
      const notification = new Notification({ title, body: cleanText(item.body, MAX_BODY), icon, silent: false });
      notification.on('click', () => {
        let target = getWindow();
        if (!target || target.isDestroyed?.()) target = createWindow?.();
        if (!target) return;
        if (target.isMinimized()) target.restore();
        target.show();
        target.focus();
        try { target.webContents.send('notify:navigate', link); } catch { /* window reloading */ }
      });
      notification.on('close', () => { if (byTag.get(tag) === notification) byTag.delete(tag); });
      byTag.set(tag, notification);
      notification.show();
      return true;
    },
  };
}

module.exports = { createDesktopNotifier, safeLink, windowAway };
