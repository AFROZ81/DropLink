import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { createLogger, type Logger } from "vite";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export const redactProxyDiagnostic = (message: string) =>
  message.replace(/([?&]access_token=)[^&\s"'`]+/gi, "$1[REDACTED]");

const viteLogger = createLogger();
const secureLogger: Logger = {
  info: (message, options) => viteLogger.info(redactProxyDiagnostic(message), options),
  warn: (message, options) => viteLogger.warn(redactProxyDiagnostic(message), options),
  warnOnce: (message, options) => viteLogger.warnOnce(redactProxyDiagnostic(message), options),
  error: (message, options) => {
    const error = options?.error;
    viteLogger.error(redactProxyDiagnostic(message), {
      ...options,
      error: error ? new Error(redactProxyDiagnostic(error.message)) : error,
    });
  },
  clearScreen: (type) => viteLogger.clearScreen(type),
  hasErrorLogged: (error) => viteLogger.hasErrorLogged(error),
  get hasWarned() { return viteLogger.hasWarned; },
};

const createBackendProxy = () => ({
  "/health": {
    target: "https://localhost:5001",
    secure: true,
  },
  "/api": {
    target: "https://localhost:5001",
    secure: true,
  },
  "/hubs/session": {
    target: "https://localhost:5001",
    ws: true,
    secure: true,
    changeOrigin: false,
  },
});

function generateServiceWorker() {
  return {
    name: "droplink-service-worker-manifest",
    apply: "build" as const,
    async writeBundle(output: { dir?: string }) {
      const outDir = resolve(output.dir ?? "dist");
      const publicPaths = ["/", "/index.html", "/offline.html", "/manifest.webmanifest", "/favicon.svg", "/theme-bootstrap.js", "/icons/droplink-192.png", "/icons/droplink-512.png", "/icons/droplink-maskable-512.png"];
      const entries = await readdir(resolve(outDir, "assets"));
      const hashed = entries.filter((name) => /\.(js|css)$/.test(name)).sort().map((name) => `/assets/${name}`);
      const files = [...publicPaths, ...hashed];
      const hash = createHash("sha256");
      for (const path of files) hash.update(path).update(await readFile(resolve(outDir, `.${path === "/" ? "/index.html" : path}`)));
      const worker = (await readFile(resolve(outDir, "sw.js"), "utf8"))
        .replace("__DROPLINK_VERSION__", hash.digest("hex").slice(0, 20))
        .replace("__DROPLINK_ASSETS__", JSON.stringify(files));
      await writeFile(resolve(outDir, "sw.js"), worker);
    },
  };
}

export default defineConfig({
  customLogger: secureLogger,
  plugins: [tailwindcss(), react(), generateServiceWorker()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: createBackendProxy(),
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: createBackendProxy(),
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    clearMocks: true,
    restoreMocks: true,
  },
});
