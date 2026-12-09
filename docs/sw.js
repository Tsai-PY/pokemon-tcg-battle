// PTCG Battle System PWA Service Worker
const CACHE_NAME = 'ptcg-pwa-v20261209-01';
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './playmat.jpg'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // 僅快取同源靜態資源，不攔截 PeerJS 信令伺服器、外部圖片或 /api/
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;

  const isStaticMedia = /\.(png|jpg|jpeg|webp|gif|svg|ico|mp3|wav|ogg)$/i.test(url.pathname);

  if (isStaticMedia) {
    // 圖片與音效：Cache-First，離線與重開 App 瞬間載入
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // HTML / JS / CSS / JSON：Network-First，確保 iPhone/iPad PWA 永遠拿到最新對戰版本，離線時再退回快取
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});
