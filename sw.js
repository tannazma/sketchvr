// Service worker: caches the app shell so the page loads offline and is installable.
// Network-first for same-origin requests, so updates to index.html are picked up
// when online. Cross-origin requests are not intercepted. three.js is served from
// this site (vendor/three/), so it is cached too and the app doesn't depend on a CDN.
// A photo shared to the app (Android share sheet > Sketch VR) arrives here as a POST to
// share-target (see "share_target" in manifest.webmanifest). GitHub Pages can't take a POST, so this
// worker answers it: it saves the photo and sends the app to ./?shared=1, where index.html uses it.
const CACHE_NAME = "sketch-vr-v7";
const SHARED_CACHE = "sketch-vr-shared";   // keep in sync with loadSharedSketch() in index.html
const SHARED_KEY = "shared-sketch";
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
      .then((keys) => Promise.all(keys
        .filter((key) => key !== CACHE_NAME && key !== SHARED_CACHE)
        .map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

async function receiveSharedPhoto(request) {
  const scope = self.registration.scope;
  try {
    const form = await request.formData();
    const photo = form.getAll("sketch").find((file) => file instanceof File && file.type.startsWith("image/"));
    if (photo) {
      const cache = await caches.open(SHARED_CACHE);
      await cache.put(new URL(SHARED_KEY, scope), new Response(photo, { headers: { "content-type": photo.type } }));
    }
  } catch (error) {
    // Unreadable share: open the app anyway (it shows the last or the built-in sketch).
  }
  return Response.redirect(new URL("./?shared=1", scope).href, 303);
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method === "POST" && new URL(request.url).pathname.endsWith("/share-target")) {
    event.respondWith(receiveSharedPhoto(request));
    return;
  }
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
