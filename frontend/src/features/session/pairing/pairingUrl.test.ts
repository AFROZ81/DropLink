import { describe, expect, it, vi } from "vitest";
import { cleanPairingFragment, createPairingUrl, isLoopbackOrigin, PairingFragmentConsumer, parsePairingFragment } from "./pairingUrl";

describe("pairing URL helpers", () => {
  it("accepts only the exact six ASCII digit fragment and preserves zeroes", () => {
    expect(parsePairingFragment("#join=001234")).toEqual({ pairingCode: "001234", recognized: true });
    for (const value of ["#join=12345", "#join=1234567", "#join=12 456", "#join=１２３４５６", "#join=%30%30%31%32%33%34", "#join=001234&join=001234", "#join=001234&x=y", "#join", "#join&x=y"])
      expect(parsePairingFragment(value)).toEqual({ pairingCode: null, recognized: true });
    expect(parsePairingFragment("#section")).toEqual({ pairingCode: null, recognized: false });
  });

  it("cleans pairing attempts without changing history state, path or query, and preserves unrelated fragments", () => {
    const replaceState = vi.fn();
    const state = { keep: true };
    expect(cleanPairingFragment({ hash: "#join=000007", pathname: "/drop", search: "?view=entry" }, { replaceState, state })).toEqual({ pairingCode: "000007", recognized: true });
    expect(replaceState).toHaveBeenCalledWith(state, "", "/drop?view=entry");
    replaceState.mockClear();
    expect(cleanPairingFragment({ hash: "#join=bad", pathname: "/", search: "" }, { replaceState, state })).toEqual({ pairingCode: null, recognized: true });
    expect(replaceState).toHaveBeenCalledWith(state, "", "/");
    replaceState.mockClear();
    expect(cleanPairingFragment({ hash: "#section", pathname: "/", search: "" }, { replaceState, state })).toEqual({ pairingCode: null, recognized: false });
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("retains the first consumed value across StrictMode replay and remount calls", () => {
    const consumer = new PairingFragmentConsumer();
    const replaceState = vi.fn(); const history = { state: null, replaceState };
    expect(consumer.consume({ hash: "#join=001234", pathname: "/", search: "" }, history)).toBe("001234");
    expect(consumer.consume({ hash: "", pathname: "/", search: "" }, history)).toBe("001234");
    expect(replaceState).toHaveBeenCalledOnce();
  });

  it("creates a same-origin fragment URL containing only the code", () => {
    expect(createPairingUrl("https://drop.example", "/", "001234")).toBe("https://drop.example/#join=001234");
    expect(createPairingUrl("https://drop.example", "/", "00012x")).toBeNull();
    expect(createPairingUrl("https://drop.example", "https://other.example/", "001234")).toBeNull();
  });

  it("identifies loopback origins without guessing a LAN address", () => {
    expect(isLoopbackOrigin("localhost")).toBe(true);
    expect(isLoopbackOrigin("127.0.0.1")).toBe(true);
    expect(isLoopbackOrigin("::1")).toBe(true);
    expect(isLoopbackOrigin("drop.example")).toBe(false);
  });
});
