// A release is installed as a complete set. During an upgrade the active
// worker keeps serving its own set until all existing clients have closed.
// Only names with this game's prefix may be deleted on the shared origin.
const version = 'v20261220.04.04';
const prefix = 'mind-your-digits-v';
const cacheName = 'mind-your-digits-' + version;
const home = self.registration.scope;
const paths = [
    './',
    'manifest.webmanifest',
    'assets/icon-192.png',
    'assets/icon-512.png',
    'assets/mind-your-digits.css?v=' + version,
    'assets/mind-your-digits.js?v=' + version,
    'assets/offline.js?v=' + version,
    '/assets/site.css',
    '/assets/site.js',
];
const urls = paths.map((path) => new URL(path, home).href);

async function installRelease() {
    // A failed install must not leave an incomplete release that looks ready.
    try {
        const cache = await caches.open(cacheName);
        await cache.addAll(urls.map((url) => new Request(url, { cache: 'reload' })));
        // Reject a stale HTML response during a rolling site deployment.
        const page = await cache.match(home);
        if (!(await page.text()).includes('name="version" content="' + version + '"')) {
            throw new Error('Game and offline release versions differ');
        }
    } catch (error) {
        await caches.delete(cacheName);
        throw error;
    }
}
self.addEventListener('install', (event) => event.waitUntil(installRelease()));

// Wait until existing windows close before switching to a new release.
async function activateRelease() {
    for (const key of await caches.keys()) {
        if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
}
self.addEventListener('activate', (event) => event.waitUntil(activateRelease()));

self.addEventListener('fetch', (event) => {
    if (event.request.method !== 'GET') return;
    // Treat direct visits and bookmarked index URLs as the same document.
    // Keep asset queries intact because they identify a particular release.
    // Requests outside the list, including website links, use normal networking.
    const url = new URL(event.request.url);
    if (event.request.mode === 'navigate') {
        url.search = '';
        if (url.href === home + 'index.html') url.href = home;
    }
    if (!urls.includes(url.href)) return;
    event.respondWith(
        caches
            .open(cacheName)
            .then(async (cache) => (await cache.match(url.href)) || fetch(event.request))
    );
});
