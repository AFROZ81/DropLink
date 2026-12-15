import { describe, expect, it } from "vitest";
import type { ProxyOptions, UserConfig } from "vite";
import viteConfig, { redactProxyDiagnostic } from "./vite.config";

const config = viteConfig as UserConfig;

describe("SignalR development proxy", () => {
  it("uses a secure WebSocket proxy and preserves the browser Origin in development", () => {
    const proxy = config.server?.proxy as Record<string, ProxyOptions>;
    const hub = proxy["/hubs/session"];
    expect(hub.target).toBe("https://localhost:5001");
    expect(hub.ws).toBe(true);
    expect(hub.secure).toBe(true);
    expect(hub.changeOrigin).toBe(false);
  });

  it("uses the same secure WebSocket proxy and Origin behavior in preview", () => {
    const proxy = config.preview?.proxy as Record<string, ProxyOptions>;
    const hub = proxy["/hubs/session"];
    expect(hub.target).toBe("https://localhost:5001");
    expect(hub.ws).toBe(true);
    expect(hub.secure).toBe(true);
    expect(hub.changeOrigin).toBe(false);
  });

  it("redacts temporary tickets from proxy diagnostics", () => {
    const message = redactProxyDiagnostic(
      "ws proxy error: /hubs/session?sessionId=abc&access_token=temporary-secret",
    );
    expect(message).not.toContain("temporary-secret");
    expect(message).toContain("access_token=[REDACTED]");
  });
});
