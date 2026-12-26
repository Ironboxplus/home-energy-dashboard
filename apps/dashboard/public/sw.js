const STATIC_CACHE_PREFIX = "home-energy-static-";
// v3 (2026-09-11): `/offline` gained its own retry loop, so the copy cached
// under v2 is a page that can never recover. Bumping the name makes
// removeObsoleteStaticCaches() drop v2 outright rather than leaving the old
// HTML to be served to whoever has it.
const STATIC_CACHE = `${STATIC_CACHE_PREFIX}v4`;
const STATIC_ASSETS = ["/offline", "/icons/home-energy.svg"];

function removeObsoleteStaticCaches() {
  return caches.keys().then((cacheNames) => Promise.all(cacheNames
    .filter((cacheName) => cacheName.startsWith(STATIC_CACHE_PREFIX) && cacheName !== STATIC_CACHE)
    .map((cacheName) => caches.delete(cacheName))));
}

self.addEventListener("install", (event) => event.waitUntil(Promise.all([
  caches.open(STATIC_CACHE).then((cache) => cache.addAll(STATIC_ASSETS)),
  removeObsoleteStaticCaches(),
  self.skipWaiting(),
])));
self.addEventListener("activate", (event) => event.waitUntil(Promise.all([
  removeObsoleteStaticCaches(),
  self.clients.claim(),
])));
self.addEventListener("fetch", (event) => {
  event.waitUntil(removeObsoleteStaticCaches());
  const request = event.request;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) {
    event.respondWith(fetch(request));
    return;
  }
  if (request.mode === "navigate") {
    // One retry before giving up. A single rejected navigation is usually a
    // blip -- a wifi↔4G handover, or the installed PWA launching a moment
    // before the phone has associated -- and the old one-shot version turned
    // every one of those into the offline page, which until 2026-09-11 was a
    // dead end the user had to climb out of by hand. 600ms is long enough for
    // a handover to settle and short enough that a genuinely offline launch
    // still reaches the fallback quickly.
    event.respondWith(fetch(request).catch(() => new Promise((resolve) => setTimeout(resolve, 600))
      .then(() => fetch(request))
      .catch(() => caches.match("/offline"))));
    return;
  }
  if (
    url.pathname.startsWith("/_next/static/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname.startsWith("/campus/hitwh-") ||
    url.pathname.startsWith("/campus/draco/")
  ) {
    event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok && response.status === 200 && response.type === "basic") {
        const copy = response.clone();
        void caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy));
      }
      return response;
    })));
  }
});
