// Version of SOPTE's offline application cache.
//
// Change this when releasing a new version of cached application resources.
// Old SOPTE caches will be removed by the activate handler.
const CACHE_VERSION = 'v20261218.01.41';

const CACHE_PREFIX = 'sopte-v';
const CACHE_NAME = `sopte-${CACHE_VERSION}`;

// Keep application icons beside the editor assets. Refresh the icons
// together with the manifest because none of these URLs are versioned.
const ICON_PATHS = ['./assets/icon-192.png', './assets/icon-512.png'];

const APP_SHELL = [
  './',
  './manifest.webmanifest',
  ...ICON_PATHS,
  `./assets/sopte.css?v=${CACHE_VERSION}`,
  `./assets/sopte.js?v=${CACHE_VERSION}`,
  '/assets/site.css'
];

// Stable URLs need a fresh response when an update installs. In particular,
// pairing old HTML with a new worker can leave offline asset URLs unmatched.
function installationRequest(path) {
  const refresh = path === './' || path === './manifest.webmanifest' || ICON_PATHS.includes(path);
  if (!refresh) return path;
  return new Request(new URL(path, self.registration.scope), { cache: 'reload' });
}

async function installRelease() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(APP_SHELL.map(installationRequest));

  // Shared site behavior is optional. A failed core asset above must still
  // reject installation so the last working release remains available.
  try {
    await cache.add('/assets/site.js');
  } catch {
    // The editor can operate independently of the site navigation script.
  }
  await self.skipWaiting();
}

async function activateRelease() {
  // Cache storage is shared by all applications on dibeneditto.com.
  const keys = await caches.keys();
  const obsolete = keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
  await Promise.all(obsolete.map(key => caches.delete(key)));
  await self.clients.claim();
}

async function cacheFirst(request, key = request) {
  const cache = await caches.open(CACHE_NAME);
  return (await cache.match(key)) || fetch(request);
}

// Shared resources can change outside a SOPTE release. Refresh online,
// keeping the last good copy when the network fails or returns an error.
async function sharedAsset(request) {
  const cache = await caches.open(CACHE_NAME);
  let response;
  try {
    response = await fetch(request);
  } catch {
    return (await cache.match(request)) || Response.error();
  }
  if (!response.ok) return (await cache.match(request)) || response;
  try {
    await cache.put(request, response.clone());
  } catch {
    // Storage may be full. The online response is still usable.
  }
  return response;
}

self.addEventListener('install', event => event.waitUntil(installRelease()));
self.addEventListener('activate', event => event.waitUntil(activateRelease()));
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    // File-handler launches include a query string but use the same editor.
    if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;
    event.respondWith(cacheFirst(request, './'));
  } else if (url.pathname === '/assets/site.css' || url.pathname === '/assets/site.js') {
    event.respondWith(sharedAsset(request));
  } else {
    event.respondWith(cacheFirst(request));
  }
});
