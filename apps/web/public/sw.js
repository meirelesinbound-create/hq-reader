// Service Worker: app shell em cache; edições baixadas ficam em "hq-offline-v1"
// (Cache API, gerenciado pela página) e são servidas mesmo sem rede.
const SHELL = "hq-reader-shell-v2";
const OFFLINE = "hq-offline-v1";
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(["/", "/manifest.webmanifest", "/icon.svg"])));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== OFFLINE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  if (url.pathname.startsWith("/api/")) {
    // páginas/capas baixadas: cache primeiro (offline); resto da API: rede
    if (/^\/api\/books\/\d+\/(pages\/\d+|cover)/.test(url.pathname)) {
      e.respondWith(caches.open(OFFLINE).then(async (cache) => {
        const hit = await cache.match(e.request, { ignoreSearch: false }) || await cache.match(url.pathname + "?w=1400");
        return hit || fetch(e.request);
      }));
    }
    return;
  }
  e.respondWith(fetch(e.request).then((r) => {
    const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); return r;
  }).catch(async () => (await caches.match(e.request)) || caches.match("/")));
});
