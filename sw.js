// Service worker: caches the app shell so the page loads offline and is installable.
// Network-first for same-origin requests, so updates to index.html are picked up
// when online. Cross-origin requests are not intercepted. three.js is served from
// this site (vendor/three/), so it is cached too and the app doesn't depend on a CDN.
const CACHE_NAME = "sketch-vr-v6";
const APP_SHELL = [
  "./",
  "index.html",
  "privacy.html",
  "manifest.webmanifest",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "sketches/persian-embroidery.jpg",
  "vendor/three/three.module.js",
  "vendor/three/three.core.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  if (new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || caches.match("index.html")))
  );
});
