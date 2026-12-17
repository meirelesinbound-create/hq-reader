// Service Worker (versão servidor e versão web/GitHub Pages).
// App shell em cache para abrir offline; na versão servidor, edições baixadas
// ficam em "hq-offline-v1" (Cache API) e são servidas mesmo sem rede.
// Na versão web, as HQs ficam no IndexedDB — o SW só guarda o app.
const SHELL = "hq-reader-shell-v6";
const OFFLINE = "hq-offline-v1";
const PRECACHE = ["assets/index-6Rer4mrr.js","assets/index-Xzvf4EPx.css","assets/pdf-AVAxhmeW.js","assets/pdf.worker.min-CIqJB0yW.mjs","assets/pdf.worker.min-DGjEdpK_.js"];
const scope = new URL(self.registration.scope);
const rel = (p) => new URL(p, scope).toString();
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) =>
    c.addAll([rel(""), rel("manifest.webmanifest"), rel("icon.svg"), ...PRECACHE.map(rel)])));
  self.skipWaiting();
});
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== OFFLINE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== scope.origin) return;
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
    if (r.ok) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(async () => (await caches.match(e.request)) || caches.match(rel(""))));
});
