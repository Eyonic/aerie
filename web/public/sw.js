// Aerie service worker — offline app shell plus account-bound media caches.
// Protected cached media is deny-by-default: a controlled page must bind its
// client id to an authenticated account before the worker will read that cache.
const SHELL_CACHE = 'aerie-v2';
const MEDIA_PREFIX = 'aerie-media-v2-';
const LEGACY_MEDIA = 'cloudbox-media';
const SHELL = ['/', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];
const MEDIA_PATH = /^\/api\/(books|media)\/(stream|file|offline)\//;
const clientAccounts = new Map();
const arriving = new Set();
// The server answers with "Vary: Origin", but a built file is the same for everybody.
const SAME_FILE = { ignoreVary: true };

function normalizeOrigin(value) {
  try {
    const url = new URL(value);
    return (url.protocol === 'https:' || url.protocol === 'http:') ? url.origin : null;
  } catch { return null; }
}

function hex(value) {
  return Array.from(new TextEncoder().encode(value), byte => byte.toString(16).padStart(2, '0')).join('');
}

function accountScope(accountId, serverOrigin) {
  const id = Number(accountId);
  const origin = normalizeOrigin(serverOrigin);
  if (!Number.isSafeInteger(id) || id < 1 || origin !== self.location.origin) return null;
  const key = `${origin}#${id}`;
  return { key, cacheName: `${MEDIA_PREFIX}${hex(origin)}-u${id}` };
}

function tokenFreeCacheKey(input) {
  const url = new URL(input, self.location.origin);
  url.hash = '';
  url.searchParams.delete('token');
  url.searchParams.delete('access_token');
  url.searchParams.sort();
  return url.toString();
}

self.addEventListener('install', event => {
  event.waitUntil(caches.open(SHELL_CACHE).then(async cache => {
    await cache.addAll(SHELL);
    const page = await cache.match('/');
    if (page) await keepPageFiles(cache, await page.text()).catch(() => undefined);
  }).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.map(name => {
        if (name === SHELL_CACHE || name.startsWith(MEDIA_PREFIX)) return Promise.resolve(false);
        return caches.delete(name);
      })))
      // Explicit for clarity: ownerless legacy downloads are never reassigned.
      .then(() => caches.delete(LEGACY_MEDIA))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  const message = event.data;
  const sourceId = event.source && event.source.id;
  if (!message || typeof message !== 'object' || !sourceId) return;

  if (message.type === 'AERIE_OFFLINE_ACTIVATE') {
    const scope = accountScope(message.accountId, message.serverOrigin);
    if (scope) clientAccounts.set(sourceId, scope);
    else clientAccounts.delete(sourceId);
    return;
  }

  if (message.type === 'AERIE_OFFLINE_LOCK') {
    const scope = accountScope(message.accountId, message.serverOrigin);
    if (message.allClients && scope) {
      for (const [clientId, bound] of clientAccounts) {
        if (bound.key === scope.key) clientAccounts.delete(clientId);
      }
    } else {
      clientAccounts.delete(sourceId);
    }
  }
});

async function rangedResponse(hit, request) {
  const range = request.headers.get('range');
  if (!range) return hit;
  const blob = await hit.blob();
  const match = /^bytes=(\d+)-(\d*)$/.exec(range.trim());
  if (!match) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
  const start = Number(match[1]);
  const end = match[2] ? Math.min(blob.size - 1, Number(match[2])) : blob.size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= blob.size || end < start) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${blob.size}` } });
  }
  const part = blob.slice(start, end + 1, blob.type);
  return new Response(part, {
    status: 206,
    headers: {
      'Content-Type': blob.type || hit.headers.get('Content-Type') || 'application/octet-stream',
      'Content-Length': String(part.size),
      'Content-Range': `bytes ${start}-${end}/${blob.size}`,
      'Accept-Ranges': 'bytes',
    },
  });
}

// Copies the response at once: a copy made later fails, because the page is already reading it.
function storeInShell(request) {
  return response => {
    if (!response.ok) return undefined;
    const copy = response.clone();
    return caches.open(SHELL_CACHE).then(cache => cache.put(request, copy));
  };
}

// Every file the page itself names must be here too, or an offline start shows only the loading sign.
async function keepPageFiles(cache, html) {
  const missing = [];
  for (const path of new Set(html.match(/\/assets\/[\w.-]+/g) || [])) if (!await cache.match(path, SAME_FILE)) missing.push(path);
  if (missing.length) await cache.addAll(missing);
}

// Offline start needs the page of the build whose files are cached. After an
// update the newest page replaces the old one, once its files are in, and files
// of older builds go. Only Aerie's own page counts, not a craft app or a download.
async function rememberShell(response) {
  if (!response.ok || response.redirected || !/text\/html/.test(response.headers.get('Content-Type') || '')) return;
  const html = await response.clone().text();
  if (!html.includes('id="root"') || !html.includes('<title>Aerie</title>')) return;
  const cache = await caches.open(SHELL_CACHE);
  const old = await cache.match('/');
  if (old && await old.text() === html) return;
  const older = await cache.keys();
  // The page is fetching the same files: let it finish, so nothing is downloaded twice.
  await new Promise(resolve => setTimeout(resolve, 2000));
  await Promise.all(arriving);
  await keepPageFiles(cache, html);
  await cache.put('/', new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  for (const request of older) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/assets/') && !html.includes(path)) await cache.delete(request, SAME_FILE);
  }
}

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;

  if (url.origin === self.location.origin && MEDIA_PATH.test(url.pathname)) {
    event.respondWith((async () => {
      const scope = event.clientId ? clientAccounts.get(event.clientId) : null;
      if (scope) {
        try {
          const cache = await caches.open(scope.cacheName);
          const cacheKey = tokenFreeCacheKey(event.request.url);
          const hit = await cache.match(cacheKey);
          if (hit) {
            if (hit.headers.get('X-Aerie-Offline-Scope') === scope.key) {
              return await rangedResponse(hit, event.request);
            }
            await cache.delete(cacheKey);
          }
        } catch { /* corrupt/unavailable caches fall through to one network try */ }
      }
      return fetch(event.request);
    })());
    return;
  }

  // API, installer, map and authentication responses are never shell-cached.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/downloads/') || url.pathname.startsWith('/tiles/')) return;

  if (event.request.mode === 'navigate') {
    const page = fetch(event.request);
    event.waitUntil(page.then(rememberShell).catch(() => undefined));
    event.respondWith(page.catch(() => caches.match('/')));
    return;
  }

  // The name of a built file changes with its content: a cached copy is always right.
  if (url.origin === self.location.origin && url.pathname.startsWith('/assets/')) {
    event.respondWith(caches.match(event.request, SAME_FILE).then(cached => {
      if (cached) return cached;
      const network = fetch(event.request);
      const stored = network.then(storeInShell(event.request)).catch(() => undefined).finally(() => arriving.delete(stored));
      arriving.add(stored);
      event.waitUntil(stored);
      return network;
    }));
    return;
  }

  // Public images, icons and fonts: a cached copy at once, refreshed in the background.
  if (/\.(js|css|png|jpg|jpeg|webp|svg|woff2?|ico)$/.test(url.pathname)) {
    const network = fetch(event.request);
    event.waitUntil(network.then(storeInShell(event.request)).catch(() => undefined));
    event.respondWith(caches.match(event.request).then(cached => cached || network));
  }
});

// ---- Web Push (HTTPS browsers) ------------------------------------------------
// The server only sends policy-approved, already-coalesced items (quiet hours,
// daily cap and "you are looking at Aerie" are decided server-side).
function internalLink(value) {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//')
    && !/[\\\s\u0000-\u001f\u007f]/.test(value) && value.length <= 512 ? value : '/';
}

self.addEventListener('push', event => {
  let item = {};
  try { item = event.data ? event.data.json() : {}; } catch { /* malformed payload */ }
  const title = typeof item.title === 'string' && item.title ? item.title.slice(0, 120) : 'Aerie';
  event.waitUntil(self.registration.showNotification(title, {
    body: typeof item.body === 'string' ? item.body.slice(0, 240) : '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    // One visible notification per category: a newer one replaces the older.
    tag: `aerie-${typeof item.category === 'string' ? item.category : 'general'}`,
    data: { link: internalLink(item.link) },
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const link = internalLink(event.notification.data && event.notification.data.link);
  const target = new URL(link, self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(windows => {
    const open = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (open) return open.focus().then(client => client && 'navigate' in client ? client.navigate(target) : undefined).catch(() => self.clients.openWindow(target));
    return self.clients.openWindow(target);
  }));
});
