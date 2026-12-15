import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { createLogger, type Logger } from "vite";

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

export default defineConfig({
  customLogger: secureLogger,
  plugins: [tailwindcss(), react()],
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
