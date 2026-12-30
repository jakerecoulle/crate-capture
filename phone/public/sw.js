// Crate Capture service worker: offline app shell + Android Web Share Target (POST /share).
// Never touches /v1/ (the relay API) and never caches audio except the share inbox, which the
// page empties on load.
const SHELL = 'cc-shell-v1';
const PRECACHE = ['/', '/manifest.webmanifest', '/icon.svg', '/icon-192.png', '/chevron.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== 'share-inbox') await caches.delete(k);
    await self.clients.claim();
  })());
});

async function share(req) {
  const form = await req.formData();
  const inbox = await caches.open('share-inbox');
  let i = 0;
  for (const f of form.getAll('audio')) {
    if (typeof f === 'string' || !f.size) continue;
    await inbox.put(new Request(`/share-inbox/${Date.now()}-${i++}`), new Response(f, {
      headers: { 'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || 'Shared audio') },
    }));
  }
  return Response.redirect('/?shared=1', 303);
}

async function networkFirst(req, fallbackUrl) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(req);
    if (res.ok && req.method === 'GET') cache.put(fallbackUrl ?? req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(fallbackUrl ?? req);
    if (hit) return hit;
    throw err;
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === 'POST' && url.pathname === '/share') return e.respondWith(share(req));
  if (req.method !== 'GET' || url.pathname.startsWith('/v1/') || url.pathname.startsWith('/__')) return;
  if (req.mode === 'navigate') return e.respondWith(networkFirst(req, '/'));
  if (url.pathname.startsWith('/assets/')) return e.respondWith(cacheFirst(req));
  e.respondWith(networkFirst(req));
});
