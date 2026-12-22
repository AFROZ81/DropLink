/* Build replaces the allowlist and version placeholders with hashed production outputs. */
const VERSION = "__DROPLINK_VERSION__";
const CACHE_PREFIX = "droplink-shell-";
const CACHE_NAME = CACHE_PREFIX + VERSION;
const ASSETS = __DROPLINK_ASSETS__;
const OFFLINE_PATH = "/offline.html";
const APP_ROUTES = new Set(["/", "/index.html"]);

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    try {
      for (const path of ASSETS) {
        const request = new Request(path, { method: "GET", credentials: "omit", cache: "reload" });
        const response = await fetch(request);
        if (!response.ok || response.redirected || new URL(response.url).origin !== self.location.origin) throw new Error("Invalid shell response");
        const expected = path.endsWith(".css") ? "text/css" : path.endsWith(".js") ? "javascript" : path.endsWith(".png") ? "image/png" : path.endsWith(".svg") ? "image/svg+xml" : path.endsWith(".webmanifest") ? "manifest+json" : "text/html";
        if (!(response.headers.get("content-type") || "").toLowerCase().includes(expected)) throw new Error("Unexpected shell asset type");
        await cache.put(request, response);
      }
    } catch (error) { await caches.delete(CACHE_NAME); throw error; }
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME).map((name) => caches.delete(name)));
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  const isApplicationNavigation = request.mode === "navigate" && APP_ROUTES.has(url.pathname);
  if (url.origin !== self.location.origin || url.search || url.hash ||
      (request.credentials === "include" && !isApplicationNavigation) ||
      request.headers.has("authorization") || request.headers.has("cookie")) return;
  if (request.mode === "navigate") {
    if (!APP_ROUTES.has(url.pathname)) return;
    event.respondWith((async () => {
      try { return await fetch(request); }
      catch {
        try {
          const cache = await caches.open(CACHE_NAME);
          return (await cache.match(OFFLINE_PATH)) ?? Response.error();
        } catch { return Response.error(); }
      }
    })());
    return;
  }
  if (!ASSETS.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cachedResponse = await cache.match(new Request(url.href, { method: "GET", credentials: "omit" }));
    return cachedResponse ?? fetch(request);
  })());
});
