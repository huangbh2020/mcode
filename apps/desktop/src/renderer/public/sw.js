// Mcode lightweight PWA Service Worker.
// Caches ONLY Vite content-hashed static assets (`/assets/*`) so repeat
// launches on mobile are instant. NEVER intercepts `/api/*`, `/pair`, or HTML
// navigations so auth/pairing and live RPC/SSE are never stale.
const CACHE_NAME = "mcode-assets-v1";

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Strictly cache only content-hashed immutable assets (including when served
  // behind a `/h/<hostId>` gateway prefix).
  if (!url.pathname.includes("/assets/")) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req).then((hit) => {
        if (hit) return hit;
        return fetch(req).then((res) => {
          if (res.ok && res.type === "basic") {
            cache.put(req, res.clone()).catch(() => {});
          }
          return res;
        });
      }),
    ),
  );
});
