// Version of SOPTE's offline application cache.
//
// Change this when releasing a new version of cached application resources.
// Old SOPTE caches will be removed by the activate handler.
const CACHE_VERSION = 'v20261218.01.29';

const CACHE_PREFIX = 'sopte-v';
const CACHE_NAME = `sopte-${CACHE_VERSION}`;

const APP_SHELL = [
  './',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  `./assets/sopte.css?v=${CACHE_VERSION}`,
  `./assets/sopte.js?v=${CACHE_VERSION}`,
  '/assets/site.css'
];


// =========================
// Install
// =========================

self.addEventListener('install', event => {

  event.waitUntil(
    (async () => {

      const cache = await caches.open(CACHE_NAME);

      // The editor and shared CSS are required for a coherent offline release.
      // The page URL stays the same between releases. Revalidate it during
      // installation so a fresh cache cannot inherit stale HTML from the
      // browser HTTP cache. Versioned assets already have distinct URLs.
      const shellRequests = APP_SHELL.map(path =>
        path === './' ? new Request(self.registration.scope, { cache: 'reload' }) : path
      );
      await cache.addAll(shellRequests);

      // Shared site behavior is optional for the editor itself; a missing
      // site.js must not prevent offline installation.
      try { await cache.add('/assets/site.js'); } catch {}

      // Activate this service worker as soon as installation succeeds.
      await self.skipWaiting();

    })()
  );

});


// =========================
// Activate
// =========================

self.addEventListener('activate', event => {

  event.waitUntil(
    (async () => {

      const keys = await caches.keys();

      // Delete only old SOPTE caches.
      //
      // Do not delete unrelated caches belonging to other tools or pages
      // hosted on dibeneditto.com.
      await Promise.all(
        keys
          .filter(key =>
            key.startsWith(CACHE_PREFIX) &&
            key !== CACHE_NAME
          )
          .map(key => caches.delete(key))
      );

      // Immediately control already-open SOPTE pages.
      await self.clients.claim();

    })()
  );

});


// =========================
// Fetch
// =========================

self.addEventListener('fetch', event => {

  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // Only handle resources from dibeneditto.com itself.
  if (url.origin !== self.location.origin) return;


  // Navigation requests:
  //
  // Serve the matching cached release first. The browser checks for a new
  // service worker on subsequent navigations.
  //
  // This also handles:
  //     ./?file-handler=1
  //
  // when Windows launches SOPTE while offline.
  if (event.request.mode === 'navigate') {
    if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;

    event.respondWith(
      (async () => {

        const cache = await caches.open(CACHE_NAME);

        // Return the matching HTML and versioned assets from the same release.
        // The browser's service-worker update check installs future releases.
        const cached = await cache.match('./');
        return cached || fetch(event.request);

      })()
    );

    return;

  }


  // Shared site assets are not versioned by SOPTE. Refresh them while online
  // so the editor follows the current site design; keep the last good copy
  // for offline use. This does not update other tools' caches.
  if (url.pathname === '/assets/site.css' || url.pathname === '/assets/site.js') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(event.request);
        if (response.ok) {
          await cache.put(event.request, response.clone());
          return response;
        }
        return (await cache.match(event.request)) || response;
      } catch {
        return (await cache.match(event.request)) || Response.error();
      }
    })());
    return;
  }

  // Static application files:
  // use the current SOPTE cache when possible.
  event.respondWith(
    (async () => {

      const cache = await caches.open(CACHE_NAME);

      const cached = await cache.match(event.request);

      return cached || fetch(event.request);

    })()
  );

});
