import { describe, expect, it } from "vitest";
import { shouldRegisterServiceWorker } from "./registerServiceWorker";

describe("service worker registration gate", () => {
  it("registers only in production when supported", () => {
    expect(shouldRegisterServiceWorker(true, true)).toBe(true);
    expect(shouldRegisterServiceWorker(false, true)).toBe(false);
    expect(shouldRegisterServiceWorker(true, false)).toBe(false);
    expect(shouldRegisterServiceWorker(false, false)).toBe(false);
  });
});
