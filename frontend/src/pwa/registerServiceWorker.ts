export function registerServiceWorker(): void {
  if (!shouldRegisterServiceWorker(import.meta.env.PROD, "serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" }).catch(() => undefined);
  }, { once: true });
}

export function shouldRegisterServiceWorker(isProduction: boolean, isSupported: boolean): boolean {
  return isProduction && isSupported;
}
