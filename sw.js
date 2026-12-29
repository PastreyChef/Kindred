/* Kindred app files, kept on the device so the app opens with no internet.
   VERSION and FILES are filled in by build.py; a new build makes the phone
   fetch the new files in the background and offer a restart. */
const VERSION = "8abea4b454";
const FILES = ["./", "index.html", "manifest.webmanifest", "countries-10m.json", "countries-50m.json", "fonts.css", "gazetteer.txt", "icon-192.png", "icon-512.png", "lib/OrbitControls.js", "lib/d3.min.js", "lib/three.min.js", "lib/topojson-client.min.js", "lib/xlsx.full.min.js", "merge.js", "places-gaz.json", "sync.js"];
const CACHE = "kindred-app-" + VERSION;
self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: "reload" })))));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith("kindred-app-") && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("message", e => { if (e.data === "skip") self.skipWaiting(); });
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return; // GitHub sync calls go straight to the network
  e.respondWith(caches.open(CACHE).then(async c => {
    const key = u.pathname.endsWith("/") ? new Request(u.origin + u.pathname + "index.html") : e.request;
    const hit = await c.match(key, { ignoreSearch: true });
    if (hit) return hit;
    try { return await fetch(e.request); } catch (err) { return (await c.match("./index.html")) || Response.error(); }
  }));
});
