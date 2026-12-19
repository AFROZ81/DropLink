import { describe, expect, it } from "vitest";
import {
  hasRequiredWebRtcCapabilities,
  type BrowserCapabilityEnvironment,
} from "./browserCapabilities";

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
});
