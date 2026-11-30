const CACHE_SHELL = 'cosmic-shell-v2';
const SHARE_CACHE = 'cosmic-share-target-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_SHELL).then((cache) =>
      cache.addAll(['/site.webmanifest', '/pwa-192x192.png', '/pwa-512x512.png']).catch(() => undefined),
    ),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_SHELL && key !== SHARE_CACHE)
          .map((key) => caches.delete(key)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Android Web Share Target interception for shared screenshots & URLs
  if (
    event.request.method === 'POST' &&
    url.origin === self.location.origin &&
    url.pathname === '/mobile-autonomy'
  ) {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const title = String(formData.get('title') || '');
          const text = String(formData.get('text') || '');
          const sharedUrl = String(formData.get('url') || '');
          const file = formData.get('screenshot');

          const shareCache = await caches.open(SHARE_CACHE);
          await shareCache.put(
            '/shared-meta.json',
            new Response(
              JSON.stringify({
                title,
                text,
                url: sharedUrl,
                hasFile: file instanceof File && file.size > 0,
                fileName: file instanceof File ? file.name : null,
                mimeType: file instanceof File ? file.type : null,
                receivedAt: new Date().toISOString(),
              }),
              { headers: { 'Content-Type': 'application/json' } },
            ),
          );

          if (file instanceof File && file.size > 0) {
            await shareCache.put(
              '/shared-screenshot',
              new Response(file, {
                headers: {
                  'Content-Type': file.type || 'image/png',
                  'X-Shared-Filename': encodeURIComponent(file.name || 'shared-screenshot.png'),
                },
              }),
            );
          } else {
            await shareCache.delete('/shared-screenshot');
          }
        } catch {
          // Proceed gracefully even if form parsing fails
        }
        return Response.redirect('/mobile-autonomy?shared=1', 303);
      })(),
    );
    return;
  }

  // Never intercept or cache API / SSE / mutation requests / container proxy helpers / Vite internals
  if (
    event.request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/_aistudio') ||
    url.pathname.startsWith('/__cookie_check') ||
    url.pathname === '/warmup.html' ||
    url.pathname === '/forbidden.html' ||
    url.pathname.startsWith('/@') ||
    url.pathname.startsWith('/src/') ||
    url.pathname.startsWith('/node_modules/')
  ) {
    return;
  }

  // Network-first for HTML navigations so users get live UI when online and graceful fallback when offline
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(async () => {
        const cached = await caches.match('/');
        return cached || new Response('Offline — reconnect to reach Cosmic Agent.', { status: 503 });
      }),
    );
    return;
  }

  // Stale-while-revalidate for static assets & icons
  if (
    url.pathname.endsWith('.png') ||
    url.pathname.endsWith('.svg') ||
    url.pathname === '/site.webmanifest'
  ) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const networkFetch = fetch(event.request)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE_SHELL).then((cache) => cache.put(event.request, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkFetch;
      }),
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/mobile-autonomy';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.navigate(targetUrl);
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
