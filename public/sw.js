const cacheName = "roza-v5";
const preservedCaches = new Set([cacheName, "roza-tinyasr-v1"]);
const assets = ["/manifest.webmanifest", "/icon.svg", "/pcm-worklet.js"];

self.addEventListener("install", (event) => event.waitUntil(caches.open(cacheName).then((cache) => cache.addAll(assets)).then(() => self.skipWaiting())));
self.addEventListener("activate", (event) => event.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((key) => !preservedCaches.has(key)).map((key) => caches.delete(key)))).then(() => self.clients.claim())
));
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || new URL(event.request.url).origin !== location.origin) return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request);
    }).catch(() => caches.match("/"))
  );
});
