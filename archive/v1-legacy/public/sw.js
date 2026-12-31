// Awais Codex Service Worker for PWA (root / legacy surface)
//
// Mirrors web/sw.js: NETWORK FIRST for everything cacheable, cache second.
// The previous cache-first-with-revalidation strategy guaranteed one load of
// new index.html + previous deploy's js/*.js after every deploy — with markup
// and JS changing together (UI overhaul) that first load can break. Online,
// users now always get the deployed shell; offline they get the precached one.
//
// Bump CACHE_NAME on every shell change: activate deletes every other cache,
// which is the whole update story. v3 -> v4 for the UI overhaul (new icons,
// manifest, markup and JS shipped while the worker bytes were unchanged, so
// installed PWAs never reinstalled and kept the stale shell).
const CACHE_NAME = 'awais-codex-v4';

// The full shell, not just icons: '/' + index.html (CSS is inline there),
// every js/ module reachable from js/main.js, manifest and icons.
const SHELL = [
  '/',
  '/index.html',
  '/js/main.js',
  '/js/state.js',
  '/js/api.js',
  '/js/artifacts.js',
  '/js/call-budget.js',
  '/js/execution-cards.js',
  '/js/github.js',
  '/js/memory.js',
  '/js/queue.js',
  '/js/sidebar.js',
  '/js/thinking-panel.js',
  '/manifest.json',
  '/icon.svg',
  '/favicon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
  '/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // cache: 'reload' bypasses the HTTP cache so the precache cannot pick
      // up a stale copy; individually caught so one missing asset cannot
      // fail the whole install.
      await Promise.all(
        SHELL.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined))
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

/** Nothing under /api (bare or nested), cross-origin, or non-GET is cached. */
function cacheable(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return false;
  return true;
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!cacheable(event.request, url)) return;

  event.respondWith(
    (async () => {
      try {
        // 'no-cache' forces HTTP revalidation so a long max-age on js/css
        // cannot make "network first" serve the previous deploy. Navigate
        // requests cannot be re-wrapped in a new Request, so they go as-is
        // (the precache above already fetched them with 'reload').
        const networkRequest = event.request.mode === 'navigate'
          ? event.request
          : new Request(event.request, { cache: 'no-cache' });
        const response = await fetch(networkRequest);
        // Only successful, non-partial, same-origin responses are kept, and
        // never an HTML fallback masquerading as a script/style/image.
        const contentType = response.headers.get('content-type') || '';
        const htmlFallback = contentType.includes('text/html')
          && ['script', 'style', 'image', 'font'].includes(event.request.destination);
        if (response && response.status === 200 && response.type === 'basic' && !htmlFallback) {
          const copy = response.clone();
          const cache = await caches.open(CACHE_NAME);
          await cache.put(event.request, copy).catch(() => undefined);
        }
        return response;
      } catch (err) {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        // Offline navigation to an uncached path still lands on the shell.
        if (event.request.mode === 'navigate') {
          const shell = (await caches.match('/index.html')) || (await caches.match('/'));
          if (shell) return shell;
        }
        throw err;
      }
    })()
  );
});
