// Mind Your Digits v20261220.04.04. Keep installation independent of gameplay.
(() => {
    const status = document.getElementById('offlineStatus');
    const button = document.getElementById('installApp');
    // The native prompt can be used once and must follow a user gesture.
    // Browsers without this event still show the manual installation steps.
    let promptEvent;
    window.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        promptEvent = event;
        button.hidden = false;
    });
    button.addEventListener('click', async () => {
        const request = promptEvent;
        promptEvent = null;
        button.hidden = true;
        if (request) {
            try {
                await request.prompt();
            } catch {
                button.insertAdjacentText('afterend', 'Use the browser menu to install.');
            }
        }
    });
    window.addEventListener('appinstalled', () => {
        document.getElementById('installHelp').hidden = true;
    });

    async function prepareOfflinePlay() {
        const registration = await navigator.serviceWorker.register('./service-worker.js', {
            scope: './',
            updateViaCache: 'none',
        });
        // A failed first install leaves serviceWorker.ready pending forever.
        // Observe this registration directly. A site-wide worker may also cover
        // this page, so the browser's default ready promise is ambiguous.
        if (!registration.active) {
            const worker = registration.installing || registration.waiting;
            if (!worker) throw new Error('Missing game worker');
            await new Promise((resolve, reject) => {
                function checkState() {
                    if (!['activated', 'redundant'].includes(worker.state)) return;
                    worker.removeEventListener('statechange', checkState);
                    if (worker.state === 'activated') resolve();
                    else reject(new Error('Game installation failed'));
                }
                worker.addEventListener('statechange', checkState);
                checkState();
            });
        }

        // Confirm that this page's version actually exists in offline storage.
        const version = document.querySelector('meta[name="version"]').content;
        const cachedPage = await caches.match(registration.scope, {
            cacheName: 'mind-your-digits-' + version,
        });
        if (!cachedPage) throw new Error('Offline copy missing');
        status.textContent = 'Ready for offline play';
        function showUpdate() {
            if (registration.waiting)
                status.textContent = 'Update ready. Close all game windows and reopen to update.';
        }
        showUpdate();
        function watchUpdate() {
            registration.installing?.addEventListener('statechange', showUpdate);
        }
        watchUpdate();
        registration.addEventListener('updatefound', watchUpdate);
    }
    prepareOfflinePlay().catch(() => {
        status.textContent =
            'Offline play is unavailable. Try opening the game online again in a supported browser.';
    });
})();
