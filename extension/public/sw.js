const CACHE_NAME = 'pdf-ink-bridge-shell-v5';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll([
        './',
        './index.html',
        './pdf.worker.min.mjs'
      ]).catch(() => {})
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) return;

  const isHtmlShell =
    event.request.mode === 'navigate' ||
    reqUrl.pathname.endsWith('/') ||
    reqUrl.pathname.endsWith('/index.html');

  // Network-First for index.html so GitHub Pages updates apply on the very first reload,
  // while still opening cleanly from cache when offline.
  if (isHtmlShell) {
    const cacheKey = new Request(new URL('./index.html', self.location.href));
    event.respondWith((async () => {
      try {
        const resp = await fetch(event.request);
        if (resp && resp.ok) {
          const clone = resp.clone();
          event.waitUntil(
            caches.open(CACHE_NAME).then((c) => c.put(cacheKey, clone)).catch(() => {})
          );
          return resp;
        }
        if (resp && resp.status >= 500) {
          const cached = await caches.match(cacheKey);
          if (cached) return cached;
        }
        return resp;
      } catch {
        const cached = await caches.match(cacheKey);
        return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      }
    })());
    return;
  }

  // Network-First for all same-origin shell assets so GitHub Pages updates apply immediately,
  // while keeping offline cache fallback for resilience.
  event.respondWith((async () => {
    try {
      const resp = await fetch(event.request);
      if (resp && resp.ok) {
        const clone = resp.clone();
        event.waitUntil(
          caches.open(CACHE_NAME).then((c) => c.put(event.request, clone)).catch(() => {})
        );
        return resp;
      }
      if (resp && resp.status >= 500) {
        const cached = await caches.match(event.request);
        if (cached) return cached;
      }
      return resp;
    } catch {
      const cached = await caches.match(event.request);
      return cached || new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
