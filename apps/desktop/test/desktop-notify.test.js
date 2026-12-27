const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDesktopNotifier, safeLink } = require('../desktop-notify');

class FakeNotification extends EventEmitter {
  static created = [];
  static isSupported() { return true; }
  constructor(options) { super(); this.options = options; this.closed = false; FakeNotification.created.push(this); }
  show() { this.shown = true; }
  close() { this.closed = true; this.emit('close'); }
}

function fakeWindow(state) {
  const sent = [];
  return {
    sent, state,
    isDestroyed: () => false,
    isMinimized: () => state.minimized,
    isVisible: () => state.visible,
    isFocused: () => state.focused,
    restore() { state.minimized = false; }, show() { state.visible = true; }, focus() { state.focused = true; },
    webContents: { send: (channel, value) => sent.push([channel, value]) },
  };
}

test('notifications show only while the window is minimised, hidden or unfocused', () => {
  FakeNotification.created = [];
  const state = { minimized: false, visible: true, focused: true };
  const win = fakeWindow(state);
  const notifier = createDesktopNotifier({ Notification: FakeNotification, getWindow: () => win, icon: 'icon.png' });
  assert.equal(notifier.show({ title: 'Dune is ready', link: '/requests', tag: 'requests' }), false);
  state.focused = false;
  assert.equal(notifier.show({ title: 'Dune is ready', body: 'Movie', link: '/requests', tag: 'requests' }), true);
  state.minimized = true;
  assert.equal(notifier.show({ title: 'Shogun is ready', link: '/requests', tag: 'requests' }), true);
  // Same category replaces the previous one.
  assert.equal(FakeNotification.created[0].closed, true);
  FakeNotification.created[1].emit('click');
  assert.deepEqual(state, { minimized: false, visible: true, focused: true });
  assert.deepEqual(win.sent, [['notify:navigate', '/requests']]);
});

test('links are internal routes only and text is bounded', () => {
  assert.equal(safeLink('/settings?tab=notifications'), '/settings?tab=notifications');
  for (const bad of ['https://evil.example', '//evil.example', 'javascript:alert(1)', '/a\\b', null, 7]) assert.equal(safeLink(bad), '/');
  FakeNotification.created = [];
  const win = fakeWindow({ minimized: true, visible: true, focused: false });
  const notifier = createDesktopNotifier({ Notification: FakeNotification, getWindow: () => win });
  notifier.show({ title: 'x'.repeat(500), body: 'y'.repeat(500) });
  assert.equal(FakeNotification.created[0].options.title.length, 120);
  assert.equal(FakeNotification.created[0].options.body.length, 240);
  assert.equal(notifier.show(null), false);
});
