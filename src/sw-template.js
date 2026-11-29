/**
 * Ali Nawaz — offline service worker.
 *
 * Built from this template by vite.config.ts, which fills in the version and
 * the full list of app files. The whole app is stored on the device at the
 * first visit, so it opens and works with no internet. Data itself is kept by
 * Firestore's own on-device cache, and entries made offline sync by
 * themselves when the connection returns.
 */
const VERSION = '__VERSION__';
const PRECACHE = __PRECACHE__;
const CACHE = `ali-nawaz-${VERSION}`;
/**
 * App files never change once built (their names carry a hash), so a stored
 * copy is right whatever headers the request carries. Without ignoreVary, a
 * server that answers with `Vary: Origin` made the browser's script requests
 * (which send an Origin header) miss their stored copy — and the app failed to
 * open offline.
 */
const MATCH = { ignoreVary: true };

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('ali-nawaz-') && k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

/** The network, but never left hanging on a connection that has gone quiet. */
function fromNetwork(request, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    fetch(request).then(
      (res) => { clearTimeout(timer); resolve(res); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Only the app's own files. Firestore traffic is left to Firestore, which
  // handles being offline itself.
  if (url.origin !== self.location.origin) return;

  // A page (any route — /ledger, /reports, …): the newest copy when online, so
  // a fresh deploy shows up, and the stored app when offline.
  if (request.mode === 'navigate') {
    event.respondWith(
      fromNetwork(request, 4000)
        .then((res) => {
          if (res.ok) caches.open(CACHE).then((c) => c.put('/index.html', res.clone()));
          return res;
        })
        .catch(() => caches.match('/index.html', MATCH).then((r) => r || caches.match('/', MATCH)))
    );
    return;
  }

  // Scripts, styles, icons: their names change with every build, so the
  // stored copy is always right — use it, and fetch only what is missing.
  event.respondWith(
    caches.match(request, MATCH).then((hit) => hit || fetch(request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy));
      }
      return res;
    }))
  );
});
