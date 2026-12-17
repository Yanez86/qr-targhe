/* Service worker: rende l'app installabile e utilizzabile offline.
 * Tutto ciò che è dello stesso sito viene preso prima dalla rete, ricontrollando
 * sempre il server (così gli aggiornamenti arrivano subito), e dalla cache solo
 * se la rete manca.
 *
 * A ogni rilascio (vedi CLAUDE.md): ASSET_V = nuova versione, uguale ai ?v= di
 * app.js e style.css in index.html, così una pagina nuova non usa mai il codice vecchio. */

const ASSET_V = '1.6.0'; // = versione dell'app, come in index.html
const CACHE = `qr-targhe-v${ASSET_V}`;
const SHELL = [
  './',
  'index.html',
  `app.js?v=${ASSET_V}`,
  `style.css?v=${ASSET_V}`,
  'manifest.webmanifest',
  'fonts/inter-latin-wght.woff2',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'lib/qrcode.js',
  'lib/jsQR.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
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
    event.respondWith(networkFirst(() => fetch(req), url.origin + url.pathname));
  } else if (req.mode === 'navigate') {
    const fresh = () => fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((res) => (res.redirected ? fetch(req) : res));
    event.respondWith(networkFirst(fresh, new URL('index.html', self.registration.scope).href, 4000));
  } else {
    event.respondWith(networkFirst(() => fetch(req, { cache: 'no-cache' }), req, 4000));
  }
});

async function networkFirst(load, cacheKey, timeoutMs) {
  const cache = await caches.open(CACHE);
  const net = load().then((res) => {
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
