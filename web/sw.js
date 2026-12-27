// The deploy build replaces 'dev' with the commit id, so every deploy gets a new cache and
// an installed phone picks up the new version on its next launch.
const CACHE_NAME = 'el600-pwa-dev';
const ASSETS = [
  './app.html',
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
  './src/weather.js',
  './src/ambientfill.js',
  './src/hud.js',
  './src/setup.js',
  './src/pairing.js',
  './src/recovery.js',
  './src/outbox.js',
  './src/archive.js',
  './src/autoclose.js',
  './src/gapfill.js',
  './src/hints.js',
  './src/calib.js',
  './src/beantag.js',
  './src/chargeremind.js',
  './src/update.js',
  './src/linkalert.js',
  './src/sessionlock.js',
  './vendor/qrcode.mjs',
  './icons/favicon.svg',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    // 'reload' skips the browser's HTTP cache: Pages lets files be cached for 10 minutes, and a
    // new cache filled from it could hold the previous deploy's files.
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS.map((u) => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      // Only this app's own old caches: other pages of the same github.io account share the list.
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('el600-pwa-') && k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Deployed build: cache first (fast, offline-safe start; a new deploy brings a new cache).
// Dev build ('-dev'): network first, so an edited file is never hidden by an old copy;
// the cache still answers when the dev server is unreachable.
const DEV = CACHE_NAME.endsWith('-dev');

function fetchAndStore(req) {
  return fetch(req).then((res) => {
    if (res && res.ok) {
      const copy = res.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
    }
    return res;
  });
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(DEV
    ? fetchAndStore(req).catch(() => caches.match(req).then((hit) => hit || Response.error()))
    : caches.match(req).then((hit) => hit || fetchAndStore(req)));
});
