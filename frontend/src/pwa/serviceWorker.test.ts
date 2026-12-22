import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const origin = "https://drop.example";
const version = "test-version-123";
const currentCache = `droplink-shell-${version}`;
const assets = ["/", "/index.html", "/offline.html", "/manifest.webmanifest", "/favicon.svg", "/theme-bootstrap.js", "/assets/app-a1.js", "/assets/app-a1.css"];
const workerSource = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8")
  .replace("__DROPLINK_VERSION__", version)
  .replace("__DROPLINK_ASSETS__", JSON.stringify(assets));
const offlineDocument = readFileSync(resolve(process.cwd(), "public/offline.html"), "utf8");

interface WorkerEvent { waitUntil?: (promise: Promise<unknown>) => void; respondWith?: (promise: Promise<Response>) => void; request?: Request; }
interface TestCache {
  match: ReturnType<typeof vi.fn<(request: Request | string) => Promise<Response | undefined>>>;
  put: ReturnType<typeof vi.fn<(request: Request | string, response: Response) => Promise<void>>>;
  values: Map<string, Response>;
}

class WorkerRequest extends Request {
  constructor(input: RequestInfo | URL, init?: RequestInit) {
    const value = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    super(new URL(value, origin), init);
  }
}

function createWorker(fetchImplementation: (request: Request) => Promise<Response> = async (request) => responseFor(request.url)) {
  const listeners = new Map<string, (event: WorkerEvent) => void>();
  const cacheMap = new Map<string, TestCache>();
  const deleted: string[] = [];
  const cacheStorage = {
    open: vi.fn(async (name: string) => {
      let cache = cacheMap.get(name);
      if (!cache) {
        const values = new Map<string, Response>();
        cache = {
          values,
          match: vi.fn(async (request: Request | string) => values.get(typeof request === "string" ? new URL(request, origin).href : request.url)),
          put: vi.fn(async (request: Request | string, response: Response) => { values.set(typeof request === "string" ? new URL(request, origin).href : request.url, response); }),
        };
        cacheMap.set(name, cache);
      }
      return cache;
    }),
    keys: vi.fn(async () => [...cacheMap.keys()]),
    delete: vi.fn(async (name: string) => { deleted.push(name); return cacheMap.delete(name); }),
  };
  const fetchCalls: Request[] = [];
  const workerFetch = (request: Request) => {
    fetchCalls.push(request);
    return fetchImplementation(request);
  };
  const self = { location: { origin }, addEventListener: vi.fn((type: string, listener: (event: WorkerEvent) => void) => listeners.set(type, listener)) };
  runInNewContext(workerSource, { self, caches: cacheStorage, fetch: workerFetch, Request: WorkerRequest, Response, URL });

  return {
    listeners, cacheMap, cacheStorage, deleted, fetchCalls,
    async dispatchWaitUntil(type: "install" | "activate") {
      let work: Promise<unknown> | undefined;
      listeners.get(type)?.({ waitUntil: (promise) => { work = promise; } });
      if (!work) throw new Error(`${type} handler did not call waitUntil`);
      await work;
    },
    async dispatchFetch(request: Request) {
      let work: Promise<Response> | undefined;
      let didRespond = false;
      listeners.get("fetch")?.({ request, respondWith: (promise) => { didRespond = true; work = promise; } });
      if (didRespond) this.respondWithCount += 1;
      return work;
    },
    respondWithCount: 0,
  };
}

function responseFor(url: string, init: ResponseInit = {}): Response {
  const pathname = new URL(url, origin).pathname;
  const contentType = pathname.endsWith(".css") ? "text/css" : pathname.endsWith(".js") ? "application/javascript" :
    pathname.endsWith(".png") ? "image/png" : pathname.endsWith(".svg") ? "image/svg+xml" : pathname.endsWith(".webmanifest") ? "application/manifest+json" : "text/html";
  const response = new Response("synthetic shell asset", { status: 200, headers: { "Content-Type": contentType }, ...init });
  Object.defineProperty(response, "url", { value: new URL(url, origin).href });
  return response;
}

function navigation(url: string, credentials: RequestCredentials = "include", headers: HeadersInit = {}, method = "GET"): Request {
  return { url, method, mode: "navigate", credentials, destination: "document", headers: new Headers(headers) } as Request;
}

describe("actual service worker", () => {
  it("keeps the offline retry as an accessible same-origin root link without inline script or handlers", () => {
    const document = new DOMParser().parseFromString(offlineDocument, "text/html");
    const retry = document.querySelector('a[href="/"]');
    expect(document.querySelector("script")).toBeNull();
    expect([...document.querySelectorAll("*")].some((element) => [...element.attributes].some((attribute) => /^on/iu.test(attribute.name)))).toBe(false);
    expect(offlineDocument).not.toMatch(/javascript\s*:/iu);
    expect(retry?.textContent?.trim()).toBe("Try again");
    expect(document.querySelector("h1")?.textContent).toBe("Page unavailable offline");
    expect(document.body.textContent).toContain("New session coordination requires backend connectivity.");
    expect(document.body.textContent).toContain("Offline transfer resumption is not available.");
  });

  it("registers and executes the actual install and activate handlers with the build contract values", async () => {
    const worker = createWorker();
    expect([...worker.listeners.keys()]).toEqual(["install", "activate", "fetch"]);
    await worker.dispatchWaitUntil("install");
    const cache = worker.cacheMap.get(currentCache);
    expect(cache?.put).toHaveBeenCalledTimes(assets.length);
    expect([...cache!.values.keys()]).toHaveLength(assets.length);

    await worker.cacheStorage.open("droplink-shell-old-version");
    await worker.cacheStorage.open("unrelated-cache");
    await worker.dispatchWaitUntil("activate");
    expect(worker.deleted).toEqual(["droplink-shell-old-version"]);
    expect(worker.cacheMap.has(currentCache)).toBe(true);
    expect(worker.cacheMap.has("unrelated-cache")).toBe(true);
  });

  it("does not intercept excluded requests or touch Cache Storage", async () => {
    const worker = createWorker();
    const excluded = [
      new Request(`${origin}/api/sessions`), new Request(`${origin}/health`), new Request(`${origin}/hubs/session`),
      new Request(`${origin}/not-allowlisted.js`), new Request("https://other.example/assets/app-a1.js"),
      new Request(`${origin}/assets/app-a1.js?ticket=synthetic`), new Request(`${origin}/assets/app-a1.js`, { method: "POST" }),
      new Request(`${origin}/assets/app-a1.js`, { headers: { Authorization: "Bearer synthetic-marker" } }),
      new Request(`${origin}/assets/app-a1.js`, { credentials: "include" }),
      new Request("blob:https://drop.example/00000000-0000-0000-0000-000000000001"),
      new Request("data:text/plain,synthetic-content"),
    ];
    try { excluded.push(new Request(`${origin}/assets/app-a1.js`, { headers: { Cookie: "synthetic=marker" } })); }
    catch { /* Fetch implementations may forbid constructing Cookie headers. */ }
    excluded.push(
      navigation(`${origin}/`, "include", { Authorization: "Bearer synthetic-marker" }),
      navigation(`${origin}/`, "include", { Cookie: "synthetic=marker" }),
      navigation(`${origin}/`, "include", {}, "POST"),
      navigation(`${origin}/?pairing=001234`),
      navigation(`${origin}/#pairing=001234`),
      navigation("https://other.example/"),
      navigation(`${origin}/unapproved`),
      navigation(`${origin}/api/sessions`),
      navigation(`${origin}/hubs/session`),
      navigation(`${origin}/assets/not-allowlisted.js`),
      new Request(`${origin}/assets/app-a1.js`, { mode: "cors", credentials: "include" }),
    );

    for (const request of excluded) expect(await worker.dispatchFetch(request)).toBeUndefined();
    expect(worker.cacheStorage.open).not.toHaveBeenCalled();
    expect(worker.cacheStorage.keys).not.toHaveBeenCalled();
    expect(worker.cacheMap.size).toBe(0);
  });

  it("uses allowlisted static assets with default same-origin credentials and stays cache-first without runtime writes", async () => {
    const network = vi.fn<(request: Request) => Promise<Response>>((request) => Promise.resolve(responseFor(request.url)));
    const worker = createWorker(network);
    const request = new WorkerRequest(`${origin}/assets/app-a1.js`);
    expect(request.credentials).toBe("same-origin");
    const cache = await worker.cacheStorage.open(currentCache);
    const stored = responseFor(request.url);
    await cache.put(request, stored);
    const hit = await worker.dispatchFetch(request);
    expect(await hit?.text()).toBe("synthetic shell asset");
    expect(worker.fetchCalls).toHaveLength(0);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(cache.match).toHaveBeenCalledOnce();
    expect(worker.respondWithCount).toBe(1);
  });

  it("fetches an eligible static asset on cache miss without runtime caching", async () => {
    const networkResponse = responseFor(`${origin}/assets/app-a1.css`);
    const worker = createWorker(async () => networkResponse);
    const request = new WorkerRequest(`${origin}/assets/app-a1.css`);
    expect(request.method).toBe("GET");
    expect(request.credentials).toBe("same-origin");
    expect(new URL(request.url).origin).toBe(origin);
    expect(new URL(request.url).search).toBe("");
    expect(assets).toContain(new URL(request.url).pathname);

    const cache = await worker.cacheStorage.open(currentCache);
    expect(cache.values.size).toBe(0);
    const response = await worker.dispatchFetch(request);
    expect(worker.respondWithCount).toBe(1);
    expect(cache.match).toHaveBeenCalledOnce();
    const cacheLookup = cache.match.mock.results[0]?.value as Promise<Response | undefined> | undefined;
    await expect(cacheLookup).resolves.toBeUndefined();
    expect.soft(worker.fetchCalls).toHaveLength(1);
    expect.soft(worker.fetchCalls[0]?.url).toBe(request.url);
    expect.soft(response).toBe(networkResponse);
    expect.soft(cache.put).not.toHaveBeenCalled();
    expect.soft(worker.cacheStorage.open.mock.calls.map(([name]) => name)).toEqual([currentCache, currentCache]);
    expect.soft(worker.cacheMap.has("unrelated-cache")).toBe(false);
  });

  it("does not use the navigation offline page after an eligible static asset cache miss fails", async () => {
    const worker = createWorker(async () => { throw new TypeError("synthetic asset network failure"); });
    const request = new WorkerRequest(`${origin}/assets/app-a1.css`);
    const cache = await worker.cacheStorage.open(currentCache);
    await cache.put(new WorkerRequest(`${origin}/offline.html`), new Response("offline navigation fallback"));
    cache.put.mockClear();

    const responsePromise = worker.dispatchFetch(request);
    const outcome = await responsePromise.then(
      () => ({ kind: "resolved" as const }),
      (error: unknown) => ({ kind: "rejected" as const, message: error instanceof Error ? error.message : "unknown" }),
    );
    expect.soft(outcome).toEqual({ kind: "rejected", message: "synthetic asset network failure" });
    expect(worker.respondWithCount).toBe(1);
    expect(cache.match).toHaveBeenCalledOnce();
    expect.soft(worker.fetchCalls).toHaveLength(1);
    expect(cache.put).not.toHaveBeenCalled();
  });

  const invalidResponses: Array<[string, (request: Request) => Promise<Response>]> = [
    ["non-success", async () => responseFor(`${origin}/index.html`, { status: 503 })],
    ["redirected", async () => { const result = responseFor(`${origin}/index.html`); Object.defineProperty(result, "redirected", { value: true }); return result; }],
    ["wrong origin", async () => responseFor("https://other.example/asset.js")],
    ["wrong content type", async () => new Response("bad", { headers: { "Content-Type": "application/json" } })],
    ["network failure", async () => { throw new TypeError("synthetic network failure"); }],
  ];
  it.each(invalidResponses)("rejects %s precache responses and removes only the incomplete version cache", async (_label, fetchImplementation) => {
    let calls = 0;
    const worker = createWorker(async (request) => {
      calls += 1;
      if (calls === 2) return fetchImplementation(request);
      return responseFor(request.url);
    });
    await worker.cacheStorage.open("droplink-shell-previous-valid");
    await worker.cacheStorage.open("unrelated-cache");
    await expect(worker.dispatchWaitUntil("install")).rejects.toThrow();
    expect(worker.deleted).toEqual([currentCache]);
    expect(worker.cacheMap.has("droplink-shell-previous-valid")).toBe(true);
    expect(worker.cacheMap.has("unrelated-cache")).toBe(true);
    expect(worker.cacheMap.get(currentCache)).toBeUndefined();
  });

  it("uses network-first navigation and returns only the cached offline page after failure", async () => {
    const network = vi.fn<() => Promise<Response>>(() => Promise.reject(new TypeError("offline")));
    const worker = createWorker(network);
    const cache = await worker.cacheStorage.open(currentCache);
    await cache.put(new Request(`${origin}/offline.html`), new Response("offline fallback", { headers: { "Content-Type": "text/html" } }));
    const result = await worker.dispatchFetch(navigation(`${origin}/`));
    expect(await result?.text()).toBe("offline fallback");
    expect(worker.fetchCalls).toHaveLength(1);

    for (const path of ["/api/sessions", "/health", "/hubs/session", "/other", "/?view=entry", "/index.html?x=1"])
      expect(await worker.dispatchFetch(navigation(`${origin}${path}`))).toBeUndefined();
    expect(worker.fetchCalls).toHaveLength(1);
  });

  it("intercepts native root navigation and returns the cached offline page after network failure", async () => {
    const worker = createWorker(async () => { throw new TypeError("offline"); });
    const cache = await worker.cacheStorage.open(currentCache);
    const offline = new Response("offline document", { headers: { "Content-Type": "text/html" } });
    await cache.put(new Request(`${origin}/offline.html`), offline);

    const request = navigation(`${origin}/`);
    expect(request.method).toBe("GET");
    expect(request.mode).toBe("navigate");
    expect(request.credentials).toBe("include");
    expect(request.destination).toBe("document");
    const result = await worker.dispatchFetch(request);

    expect(worker.respondWithCount).toBe(1);
    expect(worker.fetchCalls).toEqual([request]);
    expect(result).toBe(offline);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(cache.match).toHaveBeenCalledWith("/offline.html");
  });

  it("returns Response.error when a navigation cache miss follows network failure", async () => {
    const worker = createWorker(async () => { throw new TypeError("offline"); });
    // Use same-origin credentials to independently exercise the fallback branch before
    // native credentials-including navigation eligibility is corrected.
    const request = navigation(`${origin}/`, "same-origin");
    const result = await worker.dispatchFetch(request);

    expect(worker.respondWithCount).toBe(1);
    expect(worker.fetchCalls).toEqual([request]);
    expect(result?.type).toBe("error");
    expect(worker.cacheMap.get(currentCache)?.match).toHaveBeenCalledWith("/offline.html");
  });

  it("returns Response.error when opening the offline cache fails", async () => {
    const worker = createWorker(async () => { throw new TypeError("offline"); });
    worker.cacheStorage.open.mockRejectedValueOnce(new Error("synthetic cache open failure"));

    const result = await worker.dispatchFetch(navigation(`${origin}/`));

    expect(worker.respondWithCount).toBe(1);
    expect(worker.fetchCalls).toHaveLength(1);
    expect(result?.type).toBe("error");
    expect(worker.cacheStorage.open).toHaveBeenCalledOnce();
  });

  it("returns Response.error when matching the offline document fails", async () => {
    const worker = createWorker(async () => { throw new TypeError("offline"); });
    const cache = await worker.cacheStorage.open(currentCache);
    cache.match.mockRejectedValueOnce(new Error("synthetic cache match failure"));

    const result = await worker.dispatchFetch(navigation(`${origin}/index.html`));

    expect(worker.respondWithCount).toBe(1);
    expect(worker.fetchCalls).toHaveLength(1);
    expect(result?.type).toBe("error");
    expect(cache.match).toHaveBeenCalledOnce();
    expect(cache.put).not.toHaveBeenCalled();
  });

  it.each(["/", "/index.html"])("prefers the live application navigation response for %s when the network succeeds", async (path) => {
    const networkResponse = new Response("live app", { status: 200 });
    const worker = createWorker(async () => networkResponse);
    const request = navigation(`${origin}${path}`);
    const result = await worker.dispatchFetch(request);
    expect(request.credentials).toBe("include");
    expect(request.destination).toBe("document");
    expect(worker.respondWithCount).toBe(1);
    expect(result).toBe(networkResponse);
    expect(worker.fetchCalls).toEqual([request]);
    expect(worker.cacheStorage.open).not.toHaveBeenCalled();
  });
});
