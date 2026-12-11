// MUSE service worker: push notifications + offline PWA audio/lyrics/waveform/artwork caching with HTTP 206 Range support.
const MUSIC_META_CACHE = 'muse-music-meta-v2';
const ART_CACHE = 'muse-art-v1';
const OFFLINE_AUDIO_CACHE = 'muse-offline-audio-v1';
const KEEP_CACHES = new Set([MUSIC_META_CACHE, ART_CACHE, OFFLINE_AUDIO_CACHE]);

const MUSIC_META_PATTERNS = [
  /\/api\/music\/playlists/,
  /\/api\/music\/mixes/,
  /\/api\/music\/radar/,
  /\/api\/music\/concerts/,
  /\/api\/music\/album\//,
  /\/api\/music\/artist\//,
  /\/api\/music\/track\//,
  /\/api\/music\/tracks\/[^/]+\/audio-meta/,
  /\/api\/music\/lyrics/,
  /\/api\/music\/likes/,
  /\/api\/music\/studio\/home/,
];

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((k) => k.startsWith('muse-') && !KEEP_CACHES.has(k)).map((k) => caches.delete(k)),
    )).then(() => self.clients.claim()),
  );
});

async function buildRangeResponse(cached, rangeHeader) {
  const blob = await cached.blob();
  const total = blob.size;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m || (!m[1] && !m[2])) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${total}` },
    });
  }
  let start;
  let end;
  if (!m[1] && m[2]) {
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
    }
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || end < start) {
    return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
  }
  const slice = blob.slice(start, end + 1);
  const headers = new Headers(cached.headers);
  headers.set('Content-Range', `bytes ${start}-${end}/${total}`);
  headers.set('Content-Length', String(end - start + 1));
  headers.set('Accept-Ranges', 'bytes');
  return new Response(slice, { status: 206, statusText: 'Partial Content', headers });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Offline-first audio stream serving with native HTTP 206 Partial Content seeking.
  if (/\/api\/music\/stream\//.test(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(OFFLINE_AUDIO_CACHE);
      const hit = await cache.match(url.href);
      if (hit) {
        const range = req.headers.get('range');
        if (range) return buildRangeResponse(hit, range);
        return hit;
      }
      return fetch(req);
    })());
    return;
  }

  // Network-first cache for music playlists/mixes/lyrics/audio-meta so offline PWA keeps full fidelity.
  if (MUSIC_META_PATTERNS.some((re) => re.test(url.pathname))) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          void caches.open(MUSIC_META_CACHE).then((c) => c.put(req, clone)).catch(() => undefined);
        }
        return res;
      }).catch(async () => {
        const offCache = await caches.open(OFFLINE_AUDIO_CACHE);
        const offHit = (await offCache.match(url.href)) || (await offCache.match(`${url.origin}${url.pathname}`));
        if (offHit) return offHit;
        const metaHit = (await caches.match(req)) || (await caches.match(`${url.origin}${url.pathname}`));
        return metaHit || Response.error();
      }),
    );
    return;
  }

  // Cache-first for immutable artwork thumbnails (/api/img).
  if (/\/api\/img$/.test(url.pathname)) {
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
