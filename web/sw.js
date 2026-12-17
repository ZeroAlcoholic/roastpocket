const CACHE_NAME = 'el600-pwa-v4';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './src/app.js',
  './src/modbus.js',
  './src/ch340.js',
  './src/usb.js',
  './src/roast.js',
  './src/alog.js',
  './src/storage.js',
  './src/sync.js',
  './src/assist.js',
  './src/chart.js',
  './src/detect.js',
  './src/livepanel.js',
  './src/profile.js',
  './src/roastview.js',
  './src/ror.js',
  './src/knobs.js',
  './src/plant.js',
  './src/plausibility.js',
  './src/weather.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      });
    })
  );
});
