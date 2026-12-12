// MountainScape service worker: makes the site installable and usable offline.
//
//   page (navigation)   network first, cached copy when offline -> always the latest when online
//   assets/*            cache first (file names are content hashes)
//   terrain/*, landcover/*  cache first (tiles never change within a data release)
//   everything else     stale-while-revalidate (peaks.json, icons, manifest)
// Third-party requests (base-map tiles) are not touched.

const SHELL = "ms-shell-v1";
const ASSETS = "ms-assets-v1";
const TERRAIN = "ms-terrain-v1";
const KEEP = [SHELL, ASSETS, TERRAIN];
const SCOPE = new URL(self.registration.scope);

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      .then((c) => c.add(new Request(SCOPE.href, { cache: "reload" })))
      .catch(() => {})
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("ms-") && !KEEP.includes(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

async function cacheFirst(cacheName, req) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) cache.put(req, res.clone());
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(SHELL);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(SCOPE.href, res.clone());
    return res;
  } catch (e) {
    const hit = (await cache.match(SCOPE.href)) || (await cache.match(req));
    if (hit) return hit;
    throw e;
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(SHELL);
  const hit = await cache.match(req);
  const update = fetch(req)
    .then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || update;
}

/** Keep the hashed-assets cache from growing forever across deploys. */
async function trimAssets(max) {
  const cache = await caches.open(ASSETS);
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== SCOPE.origin || !url.pathname.startsWith(SCOPE.pathname)) return;
  const path = url.pathname.slice(SCOPE.pathname.length);

  if (req.mode === "navigate") {
    event.respondWith(networkFirst(req));
  } else if ((path.startsWith("terrain/") || path.startsWith("landcover/")) && !path.endsWith("index.json")) {
    event.respondWith(cacheFirst(TERRAIN, req));
  } else if (path.startsWith("assets/")) {
    event.respondWith(cacheFirst(ASSETS, req).finally(() => trimAssets(40)));
  } else {
    event.respondWith(staleWhileRevalidate(req));
  }
});
