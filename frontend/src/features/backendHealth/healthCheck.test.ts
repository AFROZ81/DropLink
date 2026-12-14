import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkBackendHealth } from "./healthCheck";

const TIMEOUT_MS = 5_000;
const fetchMock = vi.fn<typeof fetch>();

function plainResponse(
  body: string,
  status = 200,
  contentType = "text/plain",
): Response {
  return new Response(body, {
    status,
    headers: { "content-type": contentType },
  });
}

function rejectOnAbort<T>(signal?: AbortSignal | null): Promise<T> {
  return new Promise<T>((_resolve, reject) => {
    const rejectRequest = () => reject(new DOMException("Aborted", "AbortError"));

    if (signal?.aborted) {
      rejectRequest();
    } else {
      signal?.addEventListener("abort", rejectRequest, { once: true });
    }
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fetchMock.mockReset();
});

describe("checkBackendHealth", () => {
  it("accepts an HTTP 200 text/plain Healthy response", async () => {
    fetchMock.mockResolvedValue(plainResponse("Healthy"));

    await expect(checkBackendHealth()).resolves.toEqual({ status: "healthy" });

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "/health",
      expect.objectContaining({
        method: "GET",
        headers: { Accept: "text/plain" },
        cache: "no-store",
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it("reports a non-200 response as an HTTP failure", async () => {
    fetchMock.mockResolvedValue(plainResponse("Healthy", 503));

    await expect(checkBackendHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "http",
    });
  });

  it("rejects an unexpected plain-text body", async () => {
    fetchMock.mockResolvedValue(plainResponse("Not healthy"));

    await expect(checkBackendHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "invalid-response",
    });
  });

  it("rejects an HTML SPA fallback response", async () => {
    fetchMock.mockResolvedValue(
      plainResponse("<html><body>DropLink</body></html>", 200, "text/html"),
    );

    await expect(checkBackendHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "invalid-response",
    });
  });

  it.each([
    ["missing", undefined],
    ["unexpected", "application/json"],
  ])("rejects a %s response content type", async (_label, contentType) => {
    const response = new Response(new TextEncoder().encode("Healthy"), {
      status: 200,
    });
    if (contentType) {
      response.headers.set("content-type", contentType);
    }
    fetchMock.mockResolvedValue(response);

    await expect(checkBackendHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "invalid-response",
    });
  });

  it("accepts text/plain with a charset parameter", async () => {
    fetchMock.mockResolvedValue(
      plainResponse("Healthy", 200, "text/plain; charset=utf-8"),
    );

    await expect(checkBackendHealth()).resolves.toEqual({ status: "healthy" });
  });

  it("reports a network failure without exposing its error", async () => {
    fetchMock.mockRejectedValue(new Error("private network detail"));

    await expect(checkBackendHealth()).resolves.toEqual({
      status: "unavailable",
      reason: "network",
    });
  });

  it("aborts a request after the five-second timeout", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((_input, init) => rejectOnAbort(init?.signal));

    const result = checkBackendHealth();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);

    await expect(result).resolves.toEqual({
      status: "unavailable",
      reason: "timeout",
    });
  });

  it("returns cancelled without fetching when the caller signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(checkBackendHealth(controller.signal)).resolves.toEqual({
      status: "unavailable",
      reason: "cancelled",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels an active request when the caller aborts", async () => {
    fetchMock.mockImplementation((_input, init) => rejectOnAbort(init?.signal));
    const controller = new AbortController();
    const result = checkBackendHealth(controller.signal);

    controller.abort();

    await expect(result).resolves.toEqual({
      status: "unavailable",
      reason: "cancelled",
    });
  });

  it("times out while reading the response body", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | null | undefined;
    const response = plainResponse("Healthy");
    vi.spyOn(response, "text").mockImplementation(() =>
      rejectOnAbort(requestSignal),
    );
    fetchMock.mockImplementation((_input, init) => {
      requestSignal = init?.signal;
      return Promise.resolve(response);
    });

    const result = checkBackendHealth();
    await vi.advanceTimersByTimeAsync(TIMEOUT_MS);

    await expect(result).resolves.toEqual({
      status: "unavailable",
      reason: "timeout",
    });
  });

  it("cancels while reading the response body when the caller aborts", async () => {
    let requestSignal: AbortSignal | null | undefined;
    const response = plainResponse("Healthy");
    vi.spyOn(response, "text").mockImplementation(() =>
      rejectOnAbort(requestSignal),
    );
    fetchMock.mockImplementation((_input, init) => {
      requestSignal = init?.signal;
      return Promise.resolve(response);
    });
    const controller = new AbortController();
    const result = checkBackendHealth(controller.signal);

    await Promise.resolve();
    controller.abort();

    await expect(result).resolves.toEqual({
      status: "unavailable",
      reason: "cancelled",
    });
  });
});
