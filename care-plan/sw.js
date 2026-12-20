/* Care plan offline support.
   Network-first with a cache fallback, scoped to the care-plan page and the shared assets it
   needs. Online users always get fresh files, so this cannot serve a stale build; offline users
   get the last copy that loaded. build.json is never intercepted, because the site's auto-update
   poll depends on reaching the network. Nothing cross-origin is touched, so Supabase, auth and
   the sync endpoints always go straight to the network. */
const VERSION = 'care-plan-offline-v1';
const CACHE = VERSION;

const PRECACHE = [
  './',
  './index.html',
  './assets/care-plan.css',
  './assets/care-plan.js',
  './assets/care-plan-calc.js',
  './assets/care-plan-engine.js',
  './data/conditions.json',
  './data/surgeries.json',
  './data/rules.json',
  './data/sources.json',
  './data/med-classes.json',
  './data/drugs.json',
  './data/physiology.json'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE)
      // A single failure must not abort the whole install, so each file is added on its own.
      .then(cache => Promise.all(PRECACHE.map(url => cache.add(url).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function shouldHandle(request) {
  if (request.method !== 'GET') return false;
  let url;
  try { url = new URL(request.url); } catch { return false; }
  if (url.origin !== self.location.origin) return false;
  // The auto-update poll must always reach the network.
  if (url.pathname.endsWith('/build.json')) return false;
  const scope = new URL('./', self.location.href).pathname;
  return url.pathname.startsWith(scope) || url.pathname.includes('/equipment/assets/');
}

self.addEventListener('fetch', event => {
  if (!shouldHandle(event.request)) return;
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.ok && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE).then(cache => cache.put(event.request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true })
        .then(hit => hit || (event.request.mode === 'navigate' ? caches.match('./index.html') : undefined))
        .then(hit => hit || Response.error()))
  );
});
