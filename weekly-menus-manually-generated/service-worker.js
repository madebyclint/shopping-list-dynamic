/**
 * Brooklyn Kitchen — Service Worker
 *
 * scripts/build.mjs fills in the two SHELL_ constants, so every build has its
 * own cache. Only built (production) pages register this worker.
 *
 * - App files (SHELL_FILES): from this build's cache, then network.
 * - Week data (menus, lists…): network first, with the last copy kept for when
 *   the phone is offline or the server has an error, in a separate cache that survives app updates.
 * - Everything else is left alone: /api/ (including /api/version), /version.json,
 *   and server-owned pages such as /authorize, /mcp and /masterchef.
 */

const SHELL_CACHE = 'brooklyn-kitchen-dev';
const SHELL_FILES = [];
const DATA_CACHE  = 'brooklyn-kitchen-data';
const DATA_PATHS  = /^\/(data\.json|meals-ingredients\.json|meal-history\.md|price-list\.md|(menus|shopping-lists|shopping-audits)\/.+\.(md|json))$/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE)
      // 'reload' skips the browser's HTTP cache, so a new build never precaches old files
      .then((cache) => cache.addAll(SHELL_FILES.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith('brooklyn-kitchen-') && k !== SHELL_CACHE && k !== DATA_CACHE)
          .map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  );
});

async function shellFile(request, path) {
  const cache = await caches.open(SHELL_CACHE);
  return (await cache.match(path)) || fetch(request);
}

async function weekData(request, path) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(request);
    if (res.status >= 500) return (await cache.match(path)) || res; // server trouble
    if (res.ok) await cache.put(path, res.clone()).catch(() => {}); // e.g. storage full
    return res;
  } catch (err) {
    const saved = await cache.match(path);
    if (saved) return saved;
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const path = url.pathname === '/index.html' ? '/' : url.pathname;
  if (SHELL_FILES.includes(path)) event.respondWith(shellFile(event.request, path));
  else if (DATA_PATHS.test(path)) event.respondWith(weekData(event.request, path));
});
