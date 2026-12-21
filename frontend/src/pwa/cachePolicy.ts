const SHELL_PATHS = new Set(["/", "/index.html", "/offline.html", "/manifest.webmanifest", "/favicon.svg", "/theme-bootstrap.js", "/icons/droplink-192.png", "/icons/droplink-512.png", "/icons/droplink-maskable-512.png"]);
const APP_NAVIGATION_PATHS = new Set(["/", "/index.html"]);

export function isEligibleShellAsset(request: Request, origin: string, assets: readonly string[]): boolean {
  const url = new URL(request.url);
  return request.method === "GET" && url.origin === origin && url.search === "" && url.hash === "" &&
    !request.headers.has("authorization") && !request.headers.has("cookie") && assets.includes(url.pathname);
}

export function isEligibleAppNavigation(request: Request, origin: string): boolean {
  const url = new URL(request.url);
  return request.method === "GET" && request.mode === "navigate" && url.origin === origin && url.search === "" &&
    !request.headers.has("authorization") && !request.headers.has("cookie") && APP_NAVIGATION_PATHS.has(url.pathname);
}

export const requiredShellPaths = SHELL_PATHS;
