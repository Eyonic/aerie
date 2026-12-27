// Creative "Craft" apps (github.com/storytold) — PhotoCraft, VectorCraft,
// FilmCraft, SoundCraft and PdfCraft. Their official static web builds are
// installed under DATA_DIR/craft by deploy/craft-apps.sh and served at /craft.
//
// They are third-party code, so they never run with the member's session:
// every /craft document carries a CSP `sandbox` (opaque origin — no cookies,
// no storage, no /api), and the injected bridge below is their only channel to
// Aerie. Through it the apps get a localStorage that Aerie keeps per member, and
// their own Open dialogs pick from the member's Files. The Aerie page opens files by posting bytes into the frame (delivered
// as a file drop on the app canvas) and receives the app's downloads (Save /
// Export) as bytes, which the member then chooses to save into Files.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export type CraftApp = {
  id: string;
  name: string;
  tagline: string;
  /** File extensions the app opens (lowercase, no dot). */
  opens: string[];
  /** Extension the app saves its own documents with. */
  native?: string;
};

export const CRAFT_APPS: CraftApp[] = [
  { id: 'photocraft', name: 'PhotoCraft', tagline: 'Photo editing with layers, masks, adjustments and real PSD files', native: 'psd',
    opens: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'psd', 'psb', 'ora', 'kra', 'pdn', 'tga', 'qoi', 'exr', 'hdr', 'heic', 'heif', 'ico', 'pcraft'] },
  { id: 'vectorcraft', name: 'VectorCraft', tagline: 'Vector illustration, logos and icons', native: 'vectorcraft',
    opens: ['svg', 'svgz', 'vectorcraft'] },
  { id: 'filmcraft', name: 'FilmCraft', tagline: 'Video editing, colour and sound', opens: ['mp4', 'mov', 'webm', 'mkv', 'm4v'] },
  { id: 'soundcraft', name: 'SoundCraft', tagline: 'Multitrack audio recording and mixing', opens: ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aif', 'aiff'] },
  { id: 'pdfcraft', name: 'PdfCraft', tagline: 'Read, annotate, organise and sign PDFs', native: 'pdf', opens: ['pdf'] },
];

export const craftDir = () => path.join(config.dataDir, 'craft');

// Each member's app preferences (what the apps keep in localStorage — the
// sandbox has none of its own): DATA_DIR/craft-state/<userId>/<app>.json.
// Kept outside craftDir() so app installs never touch them and backups include them.
export const CRAFT_STATE_MAX_BYTES = 4 * 1024 * 1024;
const stateFile = (userId: number | string, app: string) =>
  path.join(config.dataDir, 'craft-state', String(userId).replace(/[^0-9a-z_-]/gi, '_'), `${app}.json`);

export function readState(userId: number | string, app: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(userId, app), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/** Validates and stores a full key/value snapshot; returns false when it is not one. */
export function writeState(userId: number | string, app: string, data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof v !== 'string' || k.length > 512) return false;
    clean[k] = v;
  }
  const json = JSON.stringify(clean);
  if (Buffer.byteLength(json) > CRAFT_STATE_MAX_BYTES) return false;
  const file = stateFile(userId, app);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, json);
  fs.renameSync(tmp, file);
  return true;
}

type Installed = { id: string; version: string; dir: string };

// apps.json is written by the installer: { apps: [{ id, version, dir }] } with
// `dir` relative to craftDir(). Re-read when it changes (installs need no restart).
let cache: { mtimeMs: number; apps: Map<string, Installed> } | null = null;
export function installed(): Map<string, Installed> {
  const file = path.join(craftDir(), 'apps.json');
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { cache = null; return new Map(); }
  if (cache && cache.mtimeMs === stat.mtimeMs) return cache.apps;
  const apps = new Map<string, Installed>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const a of Array.isArray(parsed?.apps) ? parsed.apps : []) {
      const id = String(a?.id || '');
      const dir = String(a?.dir || '');
      if (!CRAFT_APPS.some(c => c.id === id) || !/^[a-z0-9._-]+$/i.test(dir)) continue;
      if (!fs.existsSync(path.join(craftDir(), dir, 'index.html'))) continue;
      apps.set(id, { id, version: String(a?.version || ''), dir });
    }
  } catch { /* unreadable manifest → nothing installed */ }
  cache = { mtimeMs: stat.mtimeMs, apps };
  return apps;
}

export function catalog() {
  const live = installed();
  return CRAFT_APPS.filter(a => live.has(a.id)).map(a => ({ ...a, version: live.get(a.id)!.version, url: `/craft/${a.id}/` }));
}

/** Absolute directory of an installed app, or null. */
export function appRoot(id: string): string | null {
  const app = installed().get(id);
  return app ? path.join(craftDir(), app.dir) : null;
}

// Every /craft document is sandboxed to an opaque origin. 'self' still names
// this server for subresources; the inline boot module and wasm need the two
// script allowances, which are harmless inside a sandbox with no privileges.
export const CRAFT_CSP = [
  'sandbox allow-scripts allow-downloads allow-modals allow-pointer-lock allow-popups allow-popups-to-escape-sandbox',
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
].join('; ');

export function injectBridge(html: string): string {
  const tag = '<script src="../_bridge.js"></script>';
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => `${m}\n  ${tag}`) : `${tag}\n${html}`;
}

// Runs inside the sandboxed app frame, before the app boots.
export const BRIDGE_JS = String.raw`(() => {
  'use strict';
  // Android's WebView puts Aerie's native bridge (session, folder sync, casting)
  // into every frame, sandboxed or not. These apps have no business with it.
  try { delete window.CloudBoxNative; } catch (e) { /* defined over below */ }
  try { Object.defineProperty(window, 'CloudBoxNative', { value: undefined, writable: false, configurable: false }); } catch (e) { /* nothing more to do */ }
  if (window.parent === window) return;
  const post = (msg, transfer) => { try { window.parent.postMessage(Object.assign({ aerieCraft: 1 }, msg), '*', transfer || []); } catch (e) { /* parent gone */ } };

  // Clipboard on plain http: browsers only expose navigator.clipboard in secure
  // contexts, and eframe checks window.isSecureContext before copying, so Copy
  // does nothing at http://<lan-ip>. Paste needs no help (it is a DOM 'paste'
  // event, delivered anywhere). Give the apps a clipboard whose writes go
  // through the legacy document.execCommand('copy') — allowed while the click or
  // key press that asked for the copy is still a fresh user activation — first
  // in this frame, then (if the sandbox refuses) in the Aerie page, which shares
  // that activation. Images have no legacy route: they are copied as HTML
  // (<img src=data:…>), which documents, mail and chat apps paste as a picture.
  const clipboardShim = !window.isSecureContext || !navigator.clipboard;
  const clipWaits = new Map(); let clipSeq = 0;
  if (clipboardShim) {
    const execCopy = (doc, data) => {
      let wrote = false;
      const onCopy = (e) => {
        e.stopImmediatePropagation(); e.preventDefault();
        for (const [type, value] of Object.entries(data)) e.clipboardData.setData(type, value);
        wrote = true;
      };
      doc.defaultView.addEventListener('copy', onCopy, true);
      try { if (!doc.execCommand('copy')) wrote = false; } catch (e) { wrote = false; } finally { doc.defaultView.removeEventListener('copy', onCopy, true); }
      return wrote;
    };
    const blocked = () => new DOMException('Copy was blocked by the browser', 'NotAllowedError');
    const copyData = (data) => {
      if (execCopy(document, data)) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const id = ++clipSeq;
        clipWaits.set(id, (ok) => (ok ? resolve() : reject(blocked())));
        setTimeout(() => { const w = clipWaits.get(id); if (w) { clipWaits.delete(id); w(false); } }, 3000);
        post({ type: 'clipboard-write', id, data });
      });
    };
    const dataUrl = (blob) => new Promise((resolve, reject) => {
      const fr = new FileReader(); fr.onload = () => resolve(String(fr.result)); fr.onerror = () => reject(fr.error); fr.readAsDataURL(blob);
    });
    const toBlob = (v, type) => Promise.resolve(v).then(b => (b instanceof Blob ? b : new Blob([b], { type })));
    if (typeof window.ClipboardItem !== 'function') {
      window.ClipboardItem = class ClipboardItem {
        constructor(items) { this.__items = Object.assign({}, items); }
        get types() { return Object.keys(this.__items); }
        getType(type) { return type in this.__items ? toBlob(this.__items[type], type) : Promise.reject(new DOMException('No ' + type, 'NotFoundError')); }
        static supports(type) { return /^(text\/|image\/)/.test(String(type)); }
      };
    }
    const noRead = () => Promise.reject(new DOMException('Reading the clipboard needs HTTPS — press Ctrl+V (⌘V) to paste', 'NotAllowedError'));
    const clipboard = {
      writeText: (text) => copyData({ 'text/plain': String(text) }),
      write: async (items) => {
        const data = {};
        for (const item of Array.from(items || [])) {
          for (const type of item.types || []) {
            const blob = await item.getType(type);
            if (type.startsWith('text/')) data[type] = await blob.text();
            else if (type.startsWith('image/') && !data['text/html']) data['text/html'] = '<img src="' + (await dataUrl(blob)) + '">';
          }
        }
        if (!Object.keys(data).length) throw new DOMException('Nothing this browser can copy', 'NotAllowedError');
        return copyData(data);
      },
      readText: noRead, read: noRead,
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
    };
    try {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, enumerable: true, get: () => clipboard });
      // Only eframe's clipboard code consults this flag in these builds.
      Object.defineProperty(window, 'isSecureContext', { configurable: true, enumerable: true, get: () => true });
    } catch (e) { /* leave the browser's own */ }
  }

  // Save / Export: the apps download a Blob through a temporary <a download>.
  // Hand the bytes to Aerie instead; Aerie asks the member where to keep them.
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    const href = String(this.href || '');
    const name = String(this.download || '');
    if (name && href.startsWith('blob:')) {
      const anchor = this;
      fetch(href).then(r => r.blob()).then(b => b.arrayBuffer().then(bytes => post({ type: 'save', name, mime: b.type || '', bytes }, [bytes])))
        .catch(() => click.call(anchor));
      return;
    }
    return click.apply(this, arguments);
  };

  // Storage: the opaque-origin sandbox has no localStorage of its own, so the
  // apps would forget every preference. Give them an in-memory Storage that
  // Aerie fills with the member's saved copy and persists on change.
  const makeStorage = (onChange) => {
    let map = new Map();
    const api = {
      get length() { return map.size; },
      key(i) { const k = Array.from(map.keys())[i]; return k === undefined ? null : k; },
      getItem(k) { k = String(k); return map.has(k) ? map.get(k) : null; },
      setItem(k, v) { map.set(String(k), String(v)); if (onChange) onChange(); },
      removeItem(k) { if (map.delete(String(k)) && onChange) onChange(); },
      clear() { if (map.size) { map.clear(); if (onChange) onChange(); } },
    };
    return { api, dump: () => Object.fromEntries(map),
      load: (obj) => { for (const [k, v] of Object.entries(obj || {})) if (typeof v === 'string' && !map.has(k)) map.set(k, v); } };
  };
  let storeLoaded = false, flushTimer = 0;
  const flush = () => { clearTimeout(flushTimer); flushTimer = 0; if (storeLoaded) post({ type: 'store-save', data: local.dump() }); };
  const local = makeStorage(() => { if (!flushTimer) flushTimer = setTimeout(flush, 400); });
  const session = makeStorage(null);
  for (const [name, store] of [['localStorage', local.api], ['sessionStorage', session.api]]) {
    try { Object.defineProperty(window, name, { configurable: true, enumerable: true, get: () => store }); } catch (e) { /* keep the native one */ }
  }
  window.addEventListener('pagehide', flush);
  // The apps read their preferences right after their wasm starts: hold
  // instantiation until Aerie has delivered them (or 5 s, then defaults).
  let storeDone; const storeReady = new Promise(r => { storeDone = r; });
  setTimeout(() => storeDone(), 5000);
  const gate = (fn) => function () { const self = this, args = arguments; return storeReady.then(() => fn.apply(self, args)); };
  WebAssembly.instantiate = gate(WebAssembly.instantiate);
  if (WebAssembly.instantiateStreaming) WebAssembly.instantiateStreaming = gate(WebAssembly.instantiateStreaming);

  // The apps' own Open / Import dialogs (<input type=file>) choose from the
  // member's Aerie Files (or this computer) through Aerie's picker.
  let pickInput = null;
  const filePick = (orig) => function () {
    if (this.type !== 'file') return orig.apply(this, arguments);
    pickInput = this;
    post({ type: 'pick', accept: String(this.accept || ''), multiple: !!this.multiple });
  };
  HTMLInputElement.prototype.click = filePick(HTMLInputElement.prototype.click);
  if (HTMLInputElement.prototype.showPicker) HTMLInputElement.prototype.showPicker = filePick(HTMLInputElement.prototype.showPicker);
  const picked = (msg) => {
    const input = pickInput; pickInput = null;
    if (!input) return;
    const files = (Array.isArray(msg.files) ? msg.files : []).filter(f => f && f.bytes instanceof ArrayBuffer);
    if (!files.length) { input.dispatchEvent(new Event('cancel', { bubbles: true })); return; }
    const dt = new DataTransfer();
    for (const f of files) dt.items.add(new File([f.bytes], String(f.name || 'file'), { type: String(f.mime || ''), lastModified: Number(f.lastModified) || Date.now() }));
    input.files = dt.files;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };

  // Ready = the app replaced its loading screen with a live canvas.
  const loadingGone = () => {
    const el = document.querySelector('[id$="_loading"], #loading');
    if (!el) return true;
    const cs = getComputedStyle(el);
    return cs.display === 'none' || cs.visibility === 'hidden' || el.offsetParent === null;
  };
  const isReady = () => { const c = document.querySelector('canvas'); return !!c && c.width > 0 && c.height > 0 && loadingGone(); };
  let ready = false; const waiting = [];
  const started = Date.now();
  const poll = setInterval(() => {
    if (!isReady() && Date.now() - started < 180000) return;
    clearInterval(poll);
    // A frame or two for the app's first layout after the loader goes away.
    setTimeout(() => { ready = true; post({ type: 'ready', ok: isReady() }); waiting.splice(0).forEach(fn => fn()); }, 600);
  }, 250);

  // Open from Aerie: deliver the file the way a desktop drag-and-drop would.
  // Dropped near the top-left corner (menu bar), apps open it as a document
  // instead of placing it into the one already open.
  const drop = (msg) => {
    const file = new File([msg.bytes], String(msg.name || 'file'), { type: String(msg.mime || ''), lastModified: Number(msg.lastModified) || Date.now() });
    const dt = new DataTransfer();
    dt.items.add(file);
    const target = document.querySelector('canvas') || document.body;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 4, clientY: 4 }));
    }
    post({ type: 'opened', name: file.name });
  };
  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || !e.data || e.data.aerieCraft !== 1) return;
    if (e.data.type === 'store') {
      if (e.data.ok) { local.load(e.data.data); storeLoaded = true; }
      storeDone();
    }
    if (e.data.type === 'picked') picked(e.data);
    if (e.data.type === 'clipboard-result') {
      const w = clipWaits.get(e.data.id);
      if (w) { clipWaits.delete(e.data.id); w(!!e.data.ok); }
    }
    if (e.data.type === 'open' && e.data.bytes instanceof ArrayBuffer) {
      if (ready) drop(e.data); else waiting.push(() => drop(e.data));
    }
  });
  post({ type: 'hello' });
})();
`;
