// Version of SOPTE's offline application cache.
//
// Change this when releasing a new version of cached application resources.
// Old SOPTE caches will be removed by the activate handler.
const CACHE_VERSION = 'v20261226.05.02';

importScripts('./assets/file-types.js?v=' + CACHE_VERSION);

const CACHE_PREFIX = 'sopte-v';
const CACHE_NAME = `sopte-${CACHE_VERSION}`;

// Use the same release URLs in the page, manifest and offline cache.
// Stable filenames keep deployment simple. The query string distinguishes
// the new artwork from older images a browser may still have on disk.
const ICON_PATHS = [
  'favicon-16.png',
  'favicon-32.png',
  'apple-touch-icon.png',
  'icon-192.png',
  'icon-512.png'
].map(name => `./assets/${name}?v=${CACHE_VERSION}`);

const ENGINE_PATH = './assets/text-engine.wasm?v=' + CACHE_VERSION;

const APP_SHELL = [
  ENGINE_PATH,
  './',
  './manifest.webmanifest',
  ...ICON_PATHS,
  `./assets/sopte.css?v=${CACHE_VERSION}`,
  `./assets/file-types.js?v=${CACHE_VERSION}`,
  `./assets/large-files.js?v=${CACHE_VERSION}`,
  `./assets/recovery.js?v=${CACHE_VERSION}`,
  `./assets/edits.js?v=${CACHE_VERSION}`,
  `./assets/search.js?v=${CACHE_VERSION}`,
  `./assets/sopte.js?v=${CACHE_VERSION}`,
  '/assets/site.css'
];

// A partial publish can briefly serve old files at new URLs. Fetch each
// SOPTE resource again on installation so a failed attempt can be retried
// without waiting for a cached HTTP response to expire.
function installationRequest(path) {
  if (!path.startsWith('./')) return path;
  return new Request(new URL(path, self.registration.scope), { cache: 'reload' });
}

// A successful HTTP request proves only that a file was available. Inspect
// the actual responses in the new cache before allowing this worker to take
// over. A rejection leaves the previous active worker and its cache intact.
// Check the published manifest before applying any local file type choices.
async function verifyCachedRelease(cache) {
  const files = APP_SHELL.filter(path => path.startsWith('./') && !ICON_PATHS.includes(path));
  for (const path of files) {
    const response = await cache.match(new URL(path, self.registration.scope).href);
    if (!response) throw new Error('Missing cached file ' + path);

    let version;
    if (path === ENGINE_PATH) {
      // Check the same versioned export the editing worker calls. Browsers
      // that block module compilation can still install the JavaScript app.
      const bytes = new Uint8Array(await response.arrayBuffer());
      const marker = 'sopte_' + CACHE_VERSION;
      const signature = [0, 97, 115, 109, 1, 0, 0, 0];
      if (signature.every((value, index) => bytes[index] === value) &&
          new TextDecoder().decode(bytes).includes(marker)) {
        version = CACHE_VERSION;
      }
    } else if (path === './manifest.webmanifest') {
      version = (await response.json()).version;
    } else if (path === './') {
      const html = await response.text();
      version = html.match(/<meta name="version" content="([^"]+)"/)?.[1];
    } else {
      // Each editor asset identifies its release in the opening comment.
      const header = (await response.text()).slice(0, 256);
      version = header.match(/v\d{8}\.\d{2}\.\d{2}/)?.[0];
    }
    if (version !== CACHE_VERSION) {
      throw new Error(`Version mismatch for ${path}. Expected ${CACHE_VERSION}, received ${version || 'no version'}.`);
    }
  }
}

async function installRelease() {
  // Remove only a cache created by this attempt. A failed WebKit install
  // can leave incomplete entries that prevent the next attempt from reading
  // its own files. Preserve all pre-existing caches, including preferences.
  const existed = (await caches.keys()).includes(CACHE_NAME);
  const cache = await caches.open(CACHE_NAME);
  try {
    await cache.addAll(APP_SHELL.map(installationRequest));
    await verifyCachedRelease(cache);
  } catch (error) {
    if (!existed) await caches.delete(CACHE_NAME);
    throw error;
  }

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

// Chrome obtains installed file handlers from the page's manifest. Serve
// the saved list from this browser profile at the original URL, including
// offline. Leave the shipped manifest in the release cache untouched, so
// resetting defaults cannot restore stale app metadata after an upgrade.
const manifestURL = new URL('./manifest.webmanifest', self.registration.scope);

async function fileTypeManifest(request) {
  const base = await cacheFirst(request, manifestURL.href);
  if (!base.ok) return base;
  try {
    const extensions = await SopteFileTypes.read();
    if (extensions === null) return base;
    const manifest = await base.clone().json();
    if (extensions.length) {
      manifest.file_handlers[0].accept = SopteFileTypes.acceptMap(extensions);
    } else {
      manifest.file_handlers = [];
    }
    return new Response(JSON.stringify(manifest), {
      headers: {
        'Content-Type': 'application/manifest+json',
        'Cache-Control': 'no-store'
      }
    });
  } catch {
    // When site storage is unavailable or invalid, keep the app installable.
    return base;
  }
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

  if (url.pathname === manifestURL.pathname) {
    event.respondWith(fileTypeManifest(request));
  } else if (request.mode === 'navigate') {
    // File-handler launches include a query string but use the same editor.
    if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;
    event.respondWith(cacheFirst(request, './'));
  } else if (url.pathname === '/assets/site.css' || url.pathname === '/assets/site.js') {
    event.respondWith(sharedAsset(request));
  } else {
    event.respondWith(cacheFirst(request));
  }
});
