import { describe, expect, it } from "vitest";
import {
  hasRequiredWebRtcCapabilities,
  inspectBrowserCapabilities,
  type BrowserCapabilityEnvironment,
} from "./browserCapabilities";

function supportedEnvironment(): BrowserCapabilityEnvironment {
  class TestBlob { arrayBuffer() { return Promise.resolve(new ArrayBuffer(0)); } }
  return { RTCPeerConnection: class {}, WebSocket: class {}, fetch() {}, AbortController: class {}, Blob: TestBlob,
    File: class {}, TextEncoder: class {}, TextDecoder: class {}, crypto: { randomUUID: () => "synthetic-uuid" } };
}

describe("browser WebRTC capability detection", () => {
  it("recognizes the required peer connection API when callable", () => {
    class TestPeerConnection {}
    const environment: BrowserCapabilityEnvironment = { RTCPeerConnection: TestPeerConnection };

    expect(hasRequiredWebRtcCapabilities(environment)).toBe(true);
  });

  it("reports a missing required API as unsupported", () => {
    expect(hasRequiredWebRtcCapabilities({})).toBe(false);
  });

  it("rejects an unavailable or non-callable API", () => {
    const environment: BrowserCapabilityEnvironment = {};
    Object.defineProperty(environment, "RTCPeerConnection", { configurable: true, value: "unavailable" });

    expect(hasRequiredWebRtcCapabilities(environment)).toBe(false);
  });

  it("fails safely when the browser global scope is unavailable or throws on access", () => {
    expect(hasRequiredWebRtcCapabilities(null)).toBe(false);

    const environment: BrowserCapabilityEnvironment = {};
    Object.defineProperty(environment, "RTCPeerConnection", {
      configurable: true,
      get() { throw new Error("synthetic inaccessible global"); },
    });
    expect(hasRequiredWebRtcCapabilities(environment)).toBe(false);
  });

  it("does not instantiate a peer connection and does not require Clipboard API", () => {
    let constructions = 0;
    class TestPeerConnection {
      constructor() { constructions += 1; }
    }
    const environment: BrowserCapabilityEnvironment = { RTCPeerConnection: TestPeerConnection };

    expect(hasRequiredWebRtcCapabilities(environment)).toBe(true);
    expect(constructions).toBe(0);
  });

  it.each([
    ["WebRTC peer connections", { RTCPeerConnection: undefined }],
    ["WebSocket live updates", { WebSocket: undefined }],
    ["Fetch requests", { fetch: undefined }],
    ["request cancellation", { AbortController: undefined }],
    ["Blob byte access", { Blob: class {} }],
    ["UTF-8 text encoding", { TextEncoder: undefined }],
    ["UTF-8 text encoding", { TextDecoder: undefined }],
    ["secure transfer identifiers", { crypto: {} }],
  ] as const)("reports missing required capability: %s", (label, override) => {
    const assessment = inspectBrowserCapabilities({ ...supportedEnvironment(), ...override });
    expect(assessment.supported).toBe(false);
    expect(assessment.missing).toContain(label);
  });

  it("keeps file selection optional so text and link sharing can remain available", () => {
    const complete = supportedEnvironment();
    const environment: BrowserCapabilityEnvironment = { RTCPeerConnection: complete.RTCPeerConnection, WebSocket: complete.WebSocket,
      fetch: complete.fetch, AbortController: complete.AbortController, Blob: complete.Blob, TextEncoder: complete.TextEncoder,
      TextDecoder: complete.TextDecoder, crypto: complete.crypto };
    const assessment = inspectBrowserCapabilities(environment);
    expect(assessment).toEqual({ supported: true, missing: [], fileSelectionSupported: false });
  });

  it("handles inaccessible optional or required capability getters without throwing", () => {
    const environment = supportedEnvironment();
    Object.defineProperty(environment, "fetch", { get() { throw new Error("synthetic inaccessible global"); } });
    expect(inspectBrowserCapabilities(environment)).toMatchObject({ supported: false, fileSelectionSupported: false });
  });
});
