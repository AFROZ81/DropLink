import { afterEach, describe, expect, it, vi } from "vitest";
import { createPeerConnection, DEFAULT_ICE_SERVERS } from "./peerConnectionFactory";

afterEach(() => { vi.unstubAllGlobals(); });

describe("createPeerConnection", () => {
  it("reports unsupported when the browser has no native constructor", () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    expect(createPeerConnection()).toEqual({ created: false, failure: "unsupported" });
  });

  it("uses native RTCPeerConnection with host-only ICE by default", () => {
    const native = {} as RTCPeerConnection;
    const constructor = vi.fn(function (this: unknown, configuration?: RTCConfiguration) { expect(configuration).toEqual({ iceServers: [] }); return native; }) as unknown as new (configuration?: RTCConfiguration) => RTCPeerConnection;
    const result = createPeerConnection({ nativeConstructor: constructor });
    expect(result).toEqual({ created: true, connection: native });
    expect(constructor).toHaveBeenCalledWith({ iceServers: [] });
    expect(DEFAULT_ICE_SERVERS).toEqual([]);
  });

  it("converts constructor exceptions to a safe failure outcome", () => {
    class BrokenPeerConnection { constructor() { throw new Error("private browser diagnostic"); } }
    expect(createPeerConnection({ nativeConstructor: BrokenPeerConnection as unknown as new (configuration?: RTCConfiguration) => RTCPeerConnection }))
      .toEqual({ created: false, failure: "construction_failed" });
  });
});
