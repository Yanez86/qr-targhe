/* Service worker: rende l'app installabile e utilizzabile offline.
 * Tutto ciò che è dello stesso sito viene preso prima dalla rete (così gli
 * aggiornamenti arrivano subito) e dalla cache solo se la rete manca. */

const VERSION = 'v3';
const CACHE = `qr-targhe-${VERSION}`;
const SHELL = [
  './',
  'index.html',
  'app.js',
  'style.css',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'lib/qrcode.js',
  'lib/jsQR.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('qr-targhe-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // API GitHub: mai in cache

  if (url.pathname.endsWith('/data/db.json')) {
    // archivio: sempre dalla rete, copia di riserva per l'uso offline
    event.respondWith(networkFirst(req, url.origin + url.pathname));
  } else if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, new URL('index.html', self.registration.scope).href, 4000));
  } else {
    event.respondWith(networkFirst(req, req, 4000));
  }
});

async function networkFirst(req, cacheKey, timeoutMs) {
  const cache = await caches.open(CACHE);
  const net = fetch(req).then((res) => {
    if (res.ok) cache.put(cacheKey, res.clone());
    return res;
  });
  net.catch(() => {});
  try {
    if (!timeoutMs) return await net;
    return await Promise.race([net, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))]);
  } catch (err) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
    return net;
  }
}
