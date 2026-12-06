// Offline cache.
//  CORE: the app itself. Served from cache instantly, refreshed in the background when online. Bump on every deploy.
//  MODELS: the neural photo engine (vendor/, models/, ~30 MB). Never changes, so it is kept across app updates and only
//          fetched once. Bump it only when those files change (and the page's ENGINE list in index.html with it).
const CORE = 'tp-v4';
const MODELS = 'tp-models-1';
const FILES = ['./', 'index.html', 'codec.js', 'neural.js', 'worker.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CORE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CORE && k !== MODELS).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const path = new URL(e.request.url).pathname;
  if (/\/(models|vendor)\//.test(path)) {
    e.respondWith(caches.open(MODELS).then(async (c) => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      const r = await fetch(e.request);
      if (r && r.ok) await c.put(e.request, r.clone());
      return r;
    }));
    return;
  }
  e.respondWith(caches.open(CORE).then(async (c) => {
    const hit = await c.match(e.request, { ignoreSearch: true });
    const net = fetch(e.request).then((r) => { if (r && r.ok) c.put(e.request, r.clone()); return r; }).catch(() => null);
    return hit || (await net) || new Response('Offline', { status: 503 });
  }));
});
