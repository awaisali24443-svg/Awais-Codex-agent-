/* ==========================================================================
   Codex — service worker.

   Deliberately tiny and deliberately dull, because the failure mode of a
   clever service worker is a user staring at a stale app that never updates.

   Rules:
     * /api/* is never touched. Streams, runs and budgets must always be live;
       a cached API response would be a lie.
     * The allowlisted shell assets (and navigations) are NETWORK FIRST,
       cache second. Online, you always get the deployed version; a slow
       network or a 5xx falls back to the cached shell instead of hanging.
       Nothing else is cached: artifact downloads and authenticated pages
       never enter Cache Storage, so the cache cannot grow without bound.
     * One cache name, versioned. Bumping VERSION is the whole update story:
       `activate` deletes only this app's older `codex-*` caches.

   This is what makes the app installable on Android/iOS and usable from a
   home-screen icon with no network — a real gap in v2 until now (the PWA was
   a manifest with no worker behind it).
   ========================================================================== */

/* The service-worker globals (`ExtendableEvent`, `FetchEvent`,
   `ServiceWorkerGlobalScope`) live in TypeScript's WebWorker lib, which cannot
   be loaded alongside DOM — the two declare `self` and `caches` differently. So
   the small surface this file uses is named here instead, which keeps the file
   under `npm run lint:web` and therefore keeps typos in it from shipping. */
/**
 * @typedef {object} WorkerEvent
 * @property {(promise: Promise<unknown>) => void} waitUntil
 * @property {Request} [request]
 * @property {(response: Promise<Response> | Response) => void} [respondWith]
 */

const VERSION = 'codex-v4';
const SHELL = [
  '/',
  '/index.html',
  '/styles.css',
  '/components.css',
  '/app.js',
  '/manifest.json',
  '/icon.svg',
  '/favicon.png',
  '/apple-touch-icon.png',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/pwa-maskable-512x512.png',
];
/* Without these there is no app, so a failed precache must fail the install
   (the previous worker keeps serving) rather than claim an incomplete shell. */
const CORE = ['/', '/index.html', '/styles.css', '/components.css', '/app.js'];
const SHELL_PATHS = new Set(SHELL);
const NETWORK_TIMEOUT_MS = 3500;

/** @param {WorkerEvent} event */
function onInstall(event) {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(VERSION);
      await Promise.all(CORE.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
      // Icons/manifest are best-effort: one missing asset must not block update.
      await Promise.all(
        SHELL.filter((url) => !CORE.includes(url)).map((url) =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined),
        ),
      );
      await /** @type {any} */ (self).skipWaiting();
    })(),
  );
}

self.addEventListener('install', /** @type {any} */ (onInstall));

/** @param {WorkerEvent} event */
function onActivate(event) {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      // Only our own versioned caches — other apps on this origin keep theirs.
      await Promise.all(
        names.filter((name) => name.startsWith('codex-') && name !== VERSION).map((name) => caches.delete(name)),
      );
      await /** @type {any} */ (self).clients.claim();
    })(),
  );
}

self.addEventListener('activate', /** @type {any} */ (onActivate));

/** Only shell assets and navigations; never /api, cross-origin, or downloads. */
function cacheable(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return false;
  return SHELL_PATHS.has(url.pathname) || request.mode === 'navigate';
}

/** Store only complete, same-origin, non-redirected 200s, under the bare
 *  pathname so query variants cannot multiply entries. Fire-and-forget via
 *  waitUntil: a quota failure must never discard the fresh response. */
function store(cache, url, response) {
  if (!response || response.status !== 200 || response.type !== 'basic' || response.redirected) {
    return Promise.resolve();
  }
  if (!SHELL_PATHS.has(url.pathname)) return Promise.resolve();
  return cache.put(url.pathname, response.clone()).catch(() => undefined);
}

/** @param {WorkerEvent} event */
function onFetch(event) {
  const request = /** @type {Request} */ (event.request);
  const url = new URL(request.url);
  if (!cacheable(request, url)) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(VERSION);
      // Own cache only — never another app's entries on this origin.
      const cached =
        (await cache.match(url.pathname).catch(() => undefined)) ||
        (request.mode === 'navigate' ? await cache.match('/index.html').catch(() => undefined) : undefined);
      const network = fetch(request);
      try {
        let response;
        if (cached) {
          // Slow network + a usable shell: serve the shell, refresh behind it.
          let timer = /** @type {any} */ (0);
          const slow = new Promise((resolve) => { timer = setTimeout(() => resolve(null), NETWORK_TIMEOUT_MS); });
          response = await Promise.race([network, slow]);
          clearTimeout(timer);
          if (!response) {
            event.waitUntil(network.then((fresh) => store(cache, url, fresh)).catch(() => undefined));
            return cached;
          }
        } else {
          response = await network;
        }
        if (response.status >= 500 && cached) return cached;
        event.waitUntil(store(cache, url, response));
        return response;
      } catch (err) {
        if (cached) return cached;
        throw err;
      }
    })(),
  );
}

self.addEventListener('fetch', /** @type {any} */ (onFetch));
