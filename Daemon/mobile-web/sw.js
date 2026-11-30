const CACHE_PREFIX = 'bddevcrew-mobile-static-';
const CACHE = CACHE_PREFIX + 'v6';
const STATIC = new Set([
  '/mobile/',
  '/mobile/app.js',
  '/mobile/app.css',
  '/mobile/manifest.webmanifest',
  '/mobile/icon-192.png',
  '/mobile/icon-512.png',
  '/mobile/icon-maskable.png',
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) =>
        cache.addAll([...STATIC].map((path) => new Request(path, { cache: 'reload', credentials: 'omit' })))
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => /^bddevcrew-mobile-static-v\d+$/.test(key) && key !== CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'bddevcrew-mobile-activate') return;
  const source = event.source;
  if (!source || source.type !== 'window') return;
  const url = new URL(source.url);
  if (url.origin === self.location.origin && url.pathname === '/mobile/') {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.search || !STATIC.has(url.pathname)) {
    return;
  }
  if (request.mode === 'navigate' && url.pathname !== '/mobile/') return;
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(new Request(url.pathname, { cache: 'no-store', credentials: 'omit' }));
        if (response.ok && response.type === 'basic') {
          const cache = await caches.open(CACHE);
          await cache.put(url.pathname, response.clone());
        }
        return response;
      } catch {
        return (await caches.match(url.pathname, { cacheName: CACHE })) ?? Response.error();
      }
    })()
  );
});
