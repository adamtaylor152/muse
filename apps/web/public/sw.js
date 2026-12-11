// MUSE service worker: push notifications + lightweight offline cache for music playlists, mixes & artwork.
const MUSIC_META_CACHE = 'muse-music-meta-v1';
const ART_CACHE = 'muse-art-v1';
const MUSIC_META_PATHS = [
  '/api/music/playlists',
  '/api/music/mixes',
  '/api/music/radar',
  '/api/music/concerts',
  '/api/music/album/',
  '/api/music/artist/',
  '/api/music/track/',
];

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('muse-') && k !== MUSIC_META_CACHE && k !== ART_CACHE).map((k) => caches.delete(k)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Network-first cache for music playlists/mixes/metadata so offline PWA still shows your music catalog.
  if (url.origin === self.location.origin && MUSIC_META_PATHS.some((p) => url.pathname.startsWith(p))) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          void caches.open(MUSIC_META_CACHE).then((c) => c.put(req, clone)).catch(() => undefined);
        }
        return res;
      }).catch(() => caches.match(req).then((hit) => hit || Response.error())),
    );
    return;
  }

  // Cache-first for immutable artwork thumbnails (/api/img).
  if (url.origin === self.location.origin && url.pathname === '/api/img') {
    event.respondWith(
      caches.open(ART_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res.ok) void cache.put(req, res.clone()).catch(() => undefined);
            return res;
          });
        }),
      ),
    );
  }
});

self.addEventListener('push', (event) => {
  const d = event.data ? event.data.json() : { title: 'Muse 360', body: '' };
  event.waitUntil(self.registration.showNotification(d.title, { body: d.body, image: d.image, icon: 'icon.svg', tag: d.type, data: { url: d.url } }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || self.registration.scope;
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then((wins) => {
    const open = wins.find((w) => w.url.startsWith(self.registration.scope));
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
