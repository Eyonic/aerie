// Client side of off-app notifications. Three channels, one server item stream:
//  - Android app: the native poller (PushWorker) delivers; the web UI only
//    drives its bridge (status / enable / disable / one-time permission ask).
//  - Desktop app (Electron): this page polls the cursor endpoint and hands items
//    to the main process, which shows a native notification when the window is
//    not focused.
//  - HTTPS browsers: standard Web Push through the service worker.
// Plus the "user is looking at Aerie" pings that let the server hold pushes back.
import { api } from './api';
import type { PushItem } from './model';

// ---- environment ----------------------------------------------------------------

export interface AndroidPushStatus {
  supported: boolean; registered: boolean; deviceId: string | null;
  permission: 'granted' | 'denied' | 'prompt'; asked: boolean; disabled: boolean;
}

const w = () => (typeof window === 'undefined' ? {} : window) as any;

export function androidBridge(): any | null {
  const bridge = w().CloudBoxNative;
  return bridge && typeof bridge.pushStatus === 'function' ? bridge : null;
}

export function androidPushStatus(): AndroidPushStatus | null {
  const bridge = androidBridge();
  if (!bridge) return null;
  try { return JSON.parse(String(bridge.pushStatus())) as AndroidPushStatus; } catch { return null; }
}

/** The bridge answers asynchronously (permission dialog, registration) via window.__aeriePushStatus. */
export function onAndroidPushStatus(listener: (status: AndroidPushStatus) => void): () => void {
  const win = w();
  if (!win.__aeriePushStatusInstalled) {
    win.__aeriePushStatusInstalled = true;
    win.__aeriePushStatus = (raw: any) => {
      let status = raw;
      try { if (typeof raw === 'string') status = JSON.parse(raw); } catch { return; }
      window.dispatchEvent(new CustomEvent('aerie-push-status', { detail: status }));
    };
  }
  const handler = (event: Event) => listener((event as CustomEvent).detail);
  window.addEventListener('aerie-push-status', handler);
  return () => window.removeEventListener('aerie-push-status', handler);
}

export function androidPushEnable() { try { androidBridge()?.pushEnable(); } catch { /* bridge gone */ } }
export function androidPushDisable() { try { androidBridge()?.pushDisable(); } catch { /* bridge gone */ } }
export function androidPromptDismissed() { try { androidBridge()?.pushPromptDismissed(); } catch { /* bridge gone */ } }

export function desktopBridge(): any | null {
  const bridge = w().aerieNotify;
  return bridge && typeof bridge.show === 'function' ? bridge : null;
}

export function webPushSupported(): boolean {
  if (typeof window === 'undefined' || androidBridge() || desktopBridge() || w().CloudBoxNative) return false;
  return window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}

export type PushChannel = 'android' | 'desktop' | 'webpush' | 'insecure' | 'unsupported';
export function pushChannel(): PushChannel {
  if (androidBridge()) return 'android';
  if (desktopBridge()) return 'desktop';
  if (webPushSupported()) return 'webpush';
  if (typeof window !== 'undefined' && !window.isSecureContext) return 'insecure';
  return 'unsupported';
}

// ---- per-account local registration --------------------------------------------

interface LocalDevice { deviceId: string | null; cursor: number; disabled: boolean }
const storageKey = (kind: string, userId: number) => `aerie_push:${kind}:u${userId}`;
export function localDevice(kind: string, userId: number): LocalDevice {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(kind, userId)) || '{}');
    return { deviceId: typeof parsed.deviceId === 'string' ? parsed.deviceId : null, cursor: Number(parsed.cursor) || 0, disabled: parsed.disabled === true };
  } catch { return { deviceId: null, cursor: 0, disabled: false }; }
}
function saveLocalDevice(kind: string, userId: number, value: LocalDevice) {
  try { localStorage.setItem(storageKey(kind, userId), JSON.stringify(value)); } catch { /* storage blocked */ }
}

const isGone = (error: any) => error?.status === 410 || /device_removed/.test(String(error?.message || ''));

// ---- desktop app ------------------------------------------------------------------

function desktopName() {
  const platform = /Windows/i.test(navigator.userAgent) ? 'Windows' : /Mac/i.test(navigator.userAgent) ? 'macOS' : 'Linux';
  return `Aerie desktop app (${platform})`;
}

export async function enableDesktopPush(userId: number) {
  const { device, cursor } = await api.notifications.registerDevice({ kind: 'desktop', name: desktopName() });
  saveLocalDevice('desktop', userId, { deviceId: device.id, cursor, disabled: false });
  window.dispatchEvent(new Event('aerie-desktop-push-changed'));
}

export async function disableDesktopPush(userId: number) {
  const local = localDevice('desktop', userId);
  saveLocalDevice('desktop', userId, { deviceId: null, cursor: 0, disabled: true });
  if (local.deviceId) await api.notifications.removeDevice(local.deviceId).catch(() => undefined);
  window.dispatchEvent(new Event('aerie-desktop-push-changed'));
}

/** Runs while the desktop app is open (also minimised/hidden: timers keep running). */
export function startDesktopPushAgent(userId: number): () => void {
  const bridge = desktopBridge();
  if (!bridge) return () => {};
  let stopped = false;
  let busy = false;
  const poll = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      let local = localDevice('desktop', userId);
      if (local.disabled) return;
      if (!local.deviceId) {
        // First run of this app for this account: on by default, starting at "now".
        await enableDesktopPush(userId);
        local = localDevice('desktop', userId);
      }
      const result = await api.notifications.poll(local.deviceId!, local.cursor);
      if (stopped) return;
      saveLocalDevice('desktop', userId, { ...local, cursor: result.cursor });
      for (const item of result.items) showDesktop(bridge, item);
    } catch (error) {
      // Removed in Settings (here or elsewhere): stay off until re-enabled.
      if (isGone(error)) saveLocalDevice('desktop', userId, { deviceId: null, cursor: 0, disabled: true });
    } finally { busy = false; }
  };
  void poll();
  const timer = setInterval(poll, 60_000);
  const unsubscribe = api.notifications.subscribePush(() => { setTimeout(poll, 500); });
  const changed = () => { void poll(); };
  window.addEventListener('aerie-desktop-push-changed', changed);
  return () => { stopped = true; clearInterval(timer); unsubscribe(); window.removeEventListener('aerie-desktop-push-changed', changed); };
}

function showDesktop(bridge: any, item: PushItem) {
  try { bridge.show({ title: item.title, body: item.body, link: item.link, tag: item.category }); } catch { /* old desktop build */ }
}

// ---- HTTPS browsers (Web Push) -------------------------------------------------------

function keyBytes(base64url: string) {
  const raw = atob(base64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - base64url.length % 4) % 4));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

function browserName() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

export async function webPushSubscribed(userId: number): Promise<boolean> {
  if (!webPushSupported()) return false;
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    const subscription = await registration?.pushManager.getSubscription();
    return !!subscription && !!localDevice('webpush', userId).deviceId;
  } catch { return false; }
}

/** Must be called from a click (the browser permission prompt needs a user gesture). */
export async function enableWebPush(userId: number): Promise<'ok' | 'denied' | 'failed'> {
  if (!webPushSupported()) return 'failed';
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') return 'denied';
  try {
    const registration = await navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
    const { publicKey } = await api.notifications.webPushKey();
    let subscription = await registration.pushManager.getSubscription();
    if (subscription) await subscription.unsubscribe().catch(() => undefined); // a different server key would be rejected
    subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
    const { device } = await api.notifications.registerDevice({ kind: 'webpush', name: browserName(), subscription: subscription.toJSON() });
    saveLocalDevice('webpush', userId, { deviceId: device.id, cursor: 0, disabled: false });
    return 'ok';
  } catch { return 'failed'; }
}

export async function disableWebPush(userId: number) {
  const local = localDevice('webpush', userId);
  saveLocalDevice('webpush', userId, { deviceId: null, cursor: 0, disabled: true });
  try {
    const registration = await navigator.serviceWorker.getRegistration();
    await (await registration?.pushManager.getSubscription())?.unsubscribe();
  } catch { /* already gone */ }
  if (local.deviceId) await api.notifications.removeDevice(local.deviceId).catch(() => undefined);
}

// ---- "looking at Aerie right now" -----------------------------------------------------

const ACTIVE_WINDOW_MS = 120_000;
const PING_EVERY_MS = 60_000;

/** Pings while this window is visible, focused and was used in the last 2 minutes. */
export function startActivityPings(): () => void {
  if (typeof document === 'undefined') return () => {};
  let lastInput = Date.now();
  let lastPing = 0;
  const ping = () => {
    const now = Date.now();
    if (document.visibilityState !== 'visible' || !document.hasFocus() || now - lastInput > ACTIVE_WINDOW_MS) return;
    if (now - lastPing < 30_000) return;
    lastPing = now;
    api.notifications.active().catch(() => { /* best effort */ });
  };
  const input = () => { lastInput = Date.now(); if (Date.now() - lastPing >= PING_EVERY_MS) ping(); };
  const events = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;
  for (const name of events) window.addEventListener(name, input, { passive: true, capture: true });
  const visible = () => { if (document.visibilityState === 'visible') { lastInput = Date.now(); ping(); } };
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('focus', visible);
  ping();
  const timer = setInterval(ping, PING_EVERY_MS);
  return () => {
    clearInterval(timer);
    for (const name of events) window.removeEventListener(name, input, { capture: true } as any);
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('focus', visible);
  };
}
