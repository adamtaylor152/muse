// MUSE service worker: push notifications + app shell offline relaunch + offline PWA audio/lyrics/waveform/artwork caching with HTTP 206 Range support.
const SHELL_CACHE = 'muse-app-shell-v1';
const MUSIC_META_CACHE = 'muse-music-meta-v2';
const ART_CACHE = 'muse-art-v1';
const OFFLINE_AUDIO_CACHE = 'muse-offline-audio-v1';
const KEEP_CACHES = new Set([SHELL_CACHE, MUSIC_META_CACHE, ART_CACHE, OFFLINE_AUDIO_CACHE]);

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

const AUDIO_META_PATH_RE = /\/api\/music\/tracks\/[^/]+\/audio-meta$/;
const SHELL_STATIC_RE = /\/(manifest\.webmanifest|music\.webmanifest|icon\.svg|logo\.svg)$/;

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

function safeCachePut(cacheName, key, response) {
  try {
    const clone = response.clone();
    void caches.open(cacheName).then((c) => c.put(key, clone)).catch(() => undefined);
  } catch { /* ignore clone/cache errors so live responses never fail */ }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // App shell navigation: network-first online (always latest build), cached shell fallback offline.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        // Only the app's own HTML is the shell: a navigation to an API link (OpenAPI JSON, a backup download) must not replace it.
        if (res.ok && res.status === 200 && !url.pathname.includes('/api/') && (res.headers.get('content-type') || '').includes('text/html')) {
          safeCachePut(SHELL_CACHE, self.registration.scope, res);
          safeCachePut(SHELL_CACHE, req, res);
        }
        return res;
      }).catch(async () => {
        const shellCache = await caches.open(SHELL_CACHE);
        const hit = (await shellCache.match(req)) || (await shellCache.match(self.registration.scope));
        return hit || Response.error();
      }),
    );
    return;
  }

  // Immutable hashed Vite build assets (/assets/*): cache-first into SHELL_CACHE for offline relaunch.
  if (/\/assets\//.test(url.pathname)) {
    event.respondWith(
      caches.open(SHELL_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res.ok && res.status === 200) safeCachePut(SHELL_CACHE, req, res);
            return res;
          });
        }),
      ),
    );
    return;
  }

  // Web manifests and app icons: network-first with SHELL_CACHE fallback.
  if (SHELL_STATIC_RE.test(url.pathname)) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok && res.status === 200) safeCachePut(SHELL_CACHE, req, res);
        return res;
      }).catch(() => caches.open(SHELL_CACHE).then((c) => c.match(req)).then((hit) => hit || Response.error())),
    );
    return;
  }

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

  // Network-first cache for music metadata/lyrics/audio-meta: prefer freshest exact response offline before falling back to pinned snapshot.
  if (MUSIC_META_PATTERNS.some((re) => re.test(url.pathname))) {
    event.respondWith(
      fetch(req).then((res) => {
        if (res.ok && res.status === 200) safeCachePut(MUSIC_META_CACHE, req, res);
        return res;
      }).catch(async () => {
        const metaCache = await caches.open(MUSIC_META_CACHE);
        const exactMeta = await metaCache.match(req);
        if (exactMeta) return exactMeta;
        const offCache = await caches.open(OFFLINE_AUDIO_CACHE);
        const exactOff = await offCache.match(url.href);
        if (exactOff) return exactOff;
        if (AUDIO_META_PATH_RE.test(url.pathname)) {
          const bareUrl = `${url.origin}${url.pathname}`;
          const bareHit = (await metaCache.match(bareUrl)) || (await offCache.match(bareUrl));
          if (bareHit) return bareHit;
        }
        return Response.error();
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
            if (res.ok && res.status === 200) safeCachePut(ART_CACHE, req, res);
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
