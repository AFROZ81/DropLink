import { describe, expect, it } from "vitest";
import { sessionErrorMessage } from "./sessionErrorMessage";

describe("sessionErrorMessage", () => {
  it.each([
    ["state_conflict", null, "approve", "session changed"],
    ["authentication_or_authorization", 403, "approve", "not permitted"],
    ["service_unavailable", null, "close", "may have been processed"],
    ["network_failure", null, "join", "result could be confirmed"],
    ["request_timeout", null, "approve", "timed out before its result"],
  ] as const)("provides safe, distinct guidance for %s", (error, status, operation, expected) => {
    expect(sessionErrorMessage(error, status, null, operation)).toContain(expected);
  });

  it("uses generic rate-limit guidance without a valid positive retry duration", () => {
    expect(sessionErrorMessage("rate_limited", 429, null, "join")).toContain("Wait a little");
    expect(sessionErrorMessage("rate_limited", 429, -1, "join")).toContain("Wait a little");
  });

  it("does not turn cancellation into a failure message", () => {
    expect(sessionErrorMessage("caller_cancelled", null, null, "join")).toBeNull();
  });

  it("never incorporates arbitrary server text", () => {
    const message = sessionErrorMessage("network_failure", null, null, "refresh");
    expect(message).not.toContain("private");
    expect(message).not.toContain("credential");
  });
});
