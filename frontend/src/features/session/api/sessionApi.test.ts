import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveParticipant,
  closeSession,
  createSession,
  executeRecoveryCommand,
  getSessionStatus,
  joinSession,
  parseRetryAfter,
  rejectParticipant,
  reportConnected,
  requestConnectionTicket,
  SESSION_REQUEST_TIMEOUT_MS,
  withdrawJoinRequest,
} from "./sessionApi";
import { SessionApiError } from "./sessionApiErrors";

const sessionId = "b72e9d3d-650e-4ca0-9795-1a7be5019b7d";
const participantId = "1cb81c78-eab4-41bd-a04d-3e46c0191e3e";
const credential = "A".repeat(43);
const fetchMock = vi.fn<typeof fetch>();

function statusBody(overrides: Record<string, unknown> = {}) {
  return {
    sessionId,
    status: "AwaitingApproval",
    participantId,
    role: "Creator",
    permission: "Approved",
    createdAt: "2026-12-15T10:00:00Z",
    revision: 1,
    pendingParticipantId: participantId,
    transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
    recovery: null,
    recoveryRetryEligible: false,
    extra: "allowed",
    ...overrides,
  };
}

function initialWaitingStatusBody(overrides: Record<string, unknown> = {}) {
  return statusBody({ status: "WaitingForPeer", revision: 0, pendingParticipantId: null,
    transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
    recoveryRetryEligible: false, ...overrides });
}

function jsonResponse(value: unknown, status = 200, headers?: HeadersInit) {
  return new Response(JSON.stringify(value), { status, headers });
}

function expectSafeError(promise: Promise<unknown>, kind: string, status: number | null = null) {
  return expect(promise).rejects.toMatchObject({ kind, status });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("session REST API", () => {
  it("uses the exact create and join contracts and preserves leading zeroes", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ sessionId, participantId, credential, pairingCode: "001027", expiresAt: "2026-12-15T10:05:00Z", status: "WaitingForPeer" }, 201));
    await expect(createSession()).resolves.toMatchObject({ pairingCode: "001027" });
    expect(fetchMock).toHaveBeenLastCalledWith("/api/sessions", expect.objectContaining({ method: "POST", cache: "no-store", redirect: "error" }));

    fetchMock.mockResolvedValueOnce(jsonResponse({ sessionId, participantId, credential, status: "AwaitingApproval", permission: "Pending" }));
    await joinSession("001027");
    const [, joinInit] = fetchMock.mock.calls[1]!;
    expect(joinInit?.method).toBe("POST");
    expect(joinInit?.body).toBe(JSON.stringify({ pairingCode: "001027" }));
    expect(new Headers(joinInit?.headers).get("Content-Type")).toBe("application/json");
  });

  it("uses cycle-bound recovery endpoints with canonical counters and validates authoritative responses", async () => {
    const cycleId = "33333333-3333-4333-8333-333333333333";
    const requestId = "44444444-4444-4444-8444-444444444444";
    const body = { requestId, operation: "startSignalROnly" as const, expectedSessionRevision: 9, recoveryCycleId: null, negotiationEpoch: "1", readinessGeneration: "2" };
    fetchMock.mockResolvedValueOnce(jsonResponse({ requestId, sessionId, status: "Connected", revision: 10,
      transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "2", participantReady: true },
      recovery: { cycleId, purpose: "SignalROnly", status: "Active", startedAt: "2026-12-15T10:00:00Z", deadlineAt: "2026-12-15T10:02:00Z",
        passiveDeadlineAt: "2026-12-15T10:00:30Z", replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false,
        participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null }, replay: false }));
    await expect(executeRecoveryCommand(sessionId, credential, body)).resolves.toMatchObject({ recovery: { cycleId, status: "Active" }, replay: false });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`/api/sessions/${sessionId}/recovery`);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(body);

    fetchMock.mockResolvedValueOnce(jsonResponse({ ticket: credential, expiresAt: "2026-12-15T10:00:30Z" }));
    await requestConnectionTicket(sessionId, credential, undefined, cycleId);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(`/api/sessions/${sessionId}/connection-ticket?recoveryCycleId=${cycleId}`);
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
  });

  it("rejects noncanonical recovery counters and malformed authoritative recovery responses", async () => {
    expect(() => executeRecoveryCommand(sessionId, credential, { requestId: "44444444-4444-4444-8444-444444444444",
      operation: "startSignalROnly", expectedSessionRevision: 1, recoveryCycleId: null, negotiationEpoch: "01", readinessGeneration: "1" })).toThrow();
    fetchMock.mockResolvedValueOnce(jsonResponse({ requestId: "44444444-4444-4444-8444-444444444444", sessionId, status: "Connected", revision: 2,
      transport: { status: "Ready", negotiationEpoch: "01", readinessGeneration: "1", participantReady: true }, recovery: null, replay: false }));
    await expect(executeRecoveryCommand(sessionId, credential, { requestId: "44444444-4444-4444-8444-444444444444",
      operation: "startSignalROnly", expectedSessionRevision: 1, recoveryCycleId: null, negotiationEpoch: "1", readinessGeneration: "1" }))
      .rejects.toMatchObject({ kind: "unexpected_response" });
  });

  it.each([
    ["status", () => getSessionStatus(sessionId, credential), "GET", `/api/sessions/${sessionId}`, undefined, 200, initialWaitingStatusBody()],
    ["approval", () => approveParticipant(sessionId, credential, participantId), "POST", `/api/sessions/${sessionId}/approve`, { pendingParticipantId: participantId }, 200,
      statusBody({ status: "Connecting", permission: "Approved", revision: 2, pendingParticipantId: null,
        transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } })],
    ["rejection", () => rejectParticipant(sessionId, credential, participantId), "POST", `/api/sessions/${sessionId}/reject`, { pendingParticipantId: participantId }, 200,
      initialWaitingStatusBody()],
    ["withdrawal", () => withdrawJoinRequest(sessionId, credential), "POST", `/api/sessions/${sessionId}/withdraw`, undefined, 204, undefined],
    ["connected report", () => reportConnected(sessionId, credential), "POST", `/api/sessions/${sessionId}/connected`, undefined, 200,
      statusBody({ status: "Connecting", permission: "Approved", revision: 2, pendingParticipantId: null,
        transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } })],
    ["closure", () => closeSession(sessionId, credential), "POST", `/api/sessions/${sessionId}/close`, undefined, 200,
      statusBody({ status: "Closed", revision: 2, pendingParticipantId: null,
        transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } })],
    ["ticket issuance", () => requestConnectionTicket(sessionId, credential), "POST", `/api/sessions/${sessionId}/connection-ticket`, undefined, 200, undefined],
  ])("uses the exact %s endpoint and protected request contract", async (_name, invoke, method, path, body, expectedStatus, responseBody) => {
    fetchMock.mockResolvedValueOnce(expectedStatus === 204 ? new Response(null, { status: 204 }) : jsonResponse(
      path.endsWith("connection-ticket") ? { ticket: credential, expiresAt: "2026-12-15T10:00:30Z" } : responseBody,
      expectedStatus as number,
    ));
    await invoke();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(path);
    expect(init?.method).toBe(method);
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
    if (body) expect(init?.body).toBe(JSON.stringify(body));
    else expect(init?.body).toBeUndefined();
    expect(JSON.stringify(url)).not.toContain(credential);
  });

  it("validates response IDs, revisions, enums, credential and ticket formats", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusBody({ revision: -1 })));
    await expectSafeError(getSessionStatus(sessionId, credential), "unexpected_response", 200);
    fetchMock.mockResolvedValueOnce(jsonResponse(statusBody({ revision: Number.MAX_SAFE_INTEGER + 1 })));
    await expectSafeError(getSessionStatus(sessionId, credential), "unexpected_response", 200);
    fetchMock.mockResolvedValueOnce(jsonResponse(statusBody({ sessionId: "bad" })));
    await expectSafeError(getSessionStatus(sessionId, credential), "unexpected_response", 200);
    fetchMock.mockResolvedValueOnce(jsonResponse({ sessionId, participantId, credential: "bad", pairingCode: "123456", expiresAt: "2026-12-15T10:05:00Z", status: "WaitingForPeer" }, 201));
    await expectSafeError(createSession(), "unexpected_response", 201);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ticket: "bad", expiresAt: "2026-12-15T10:00:30Z" }));
    await expectSafeError(requestConnectionTicket(sessionId, credential), "unexpected_response", 200);
  });

  it("rejects invalid local identifiers, credentials, codes and pending participant IDs without fetching", async () => {
    expect(() => joinSession("１２３４５６")).toThrow(SessionApiError);
    expect(() => joinSession("01234")).toThrow(SessionApiError);
    expect(() => getSessionStatus("not-guid", credential)).toThrow(SessionApiError);
    expect(() => getSessionStatus(sessionId, "short")).toThrow(SessionApiError);
    expect(() => approveParticipant(sessionId, credential, "bad-id")).toThrow(SessionApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts nullable pending participant IDs and nonnegative safe revisions", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(initialWaitingStatusBody()));
    await expect(getSessionStatus(sessionId, credential)).resolves.toMatchObject({ pendingParticipantId: null, revision: 0 });
  });

  it.each([
    ["WaitingForPeer", initialWaitingStatusBody()],
    ["AwaitingApproval", statusBody()],
  ])("accepts the exact initial zero-counter transport sentinel for %s snapshots", async (_name, body) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(body, 200, { "Content-Type": "application/json", "Cache-Control": "no-store" }));
    await expect(getSessionStatus(sessionId, credential)).resolves.toMatchObject({
      status: body.status, revision: body.revision, transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
      recovery: null, recoveryRetryEligible: false,
    });
  });

  it.each([
    ["mixed zero and positive counters", { transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "1", participantReady: false } }],
    ["Negotiating zero counters", { transport: { status: "Negotiating", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } }],
    ["Ready zero counters", { transport: { status: "Ready", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } }],
    ["zero counters with participant readiness", { transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: true } }],
    ["Connected zero counters", { status: "Connected", transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } }],
    ["noncanonical counter strings", { transport: { status: "Unavailable", negotiationEpoch: "00", readinessGeneration: "0", participantReady: false } }],
    ["negative counter strings", { transport: { status: "Unavailable", negotiationEpoch: "-1", readinessGeneration: "0", participantReady: false } }],
    ["numeric counters", { transport: { status: "Unavailable", negotiationEpoch: 0, readinessGeneration: 0, participantReady: false } }],
  ])("rejects %s", async (_name, overrides) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(initialWaitingStatusBody(overrides)));
    await expectSafeError(getSessionStatus(sessionId, credential), "unexpected_response", 200);
  });

  it("continues to reject zero counters in recovery operation responses", async () => {
    const cycleId = "33333333-3333-4333-8333-333333333333";
    const requestId = "44444444-4444-4444-8444-444444444444";
    fetchMock.mockResolvedValueOnce(jsonResponse({ requestId, sessionId, status: "Connected", revision: 10,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
      recovery: { cycleId, purpose: "Transport", status: "Active", startedAt: "2026-12-15T10:00:00Z", deadlineAt: "2026-12-15T10:02:00Z",
        passiveDeadlineAt: "2026-12-15T10:00:30Z", replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false,
        participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null }, replay: false }));
    await expect(executeRecoveryCommand(sessionId, credential, { requestId, operation: "startTransport", expectedSessionRevision: 9,
      recoveryCycleId: cycleId, negotiationEpoch: "1", readinessGeneration: "1" })).rejects.toMatchObject({ kind: "unexpected_response" });
  });

  it("rejects the initial zero-counter sentinel in lifecycle operation responses", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(initialWaitingStatusBody()));
    await expectSafeError(approveParticipant(sessionId, credential, participantId), "unexpected_response", 200);
  });

  it.each([
    ["approval", () => approveParticipant(sessionId, credential, participantId)],
    ["connected report", () => reportConnected(sessionId, credential)],
  ])("rejects zero transport counters in a %s response because negotiation has begun", async (_name, invoke) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(initialWaitingStatusBody({
      status: "Connecting", permission: "Approved", revision: 2, pendingParticipantId: null,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
    })));
    await expectSafeError(invoke(), "unexpected_response", 200);
  });

  it("does not allow the initial snapshot sentinel in recovery command requests", () => {
    expect(() => executeRecoveryCommand(sessionId, credential, { requestId: "44444444-4444-4444-8444-444444444444",
      operation: "startTransport", expectedSessionRevision: 1, recoveryCycleId: null, negotiationEpoch: "0", readinessGeneration: "0" }))
      .toThrow(SessionApiError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("continues to accept positive canonical counters for active transport snapshots", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(statusBody({ status: "Connected", revision: 4,
      transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "2", participantReady: true } })));
    await expect(getSessionStatus(sessionId, credential)).resolves.toMatchObject({
      status: "Connected", transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "2", participantReady: true },
    });
  });

  it("does not parse a successful 204 response body", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(withdrawJoinRequest(sessionId, credential)).resolves.toBeUndefined();
  });

  it("rejects unexpected success status and malformed success JSON with typed errors", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 202));
    await expectSafeError(createSession(), "unexpected_response", 202);
    fetchMock.mockResolvedValueOnce(new Response("not-json", { status: 201 }));
    await expectSafeError(createSession(), "unexpected_response", 201);
  });

  it.each([
    [400, "invalid_pairing_code_format", "invalid_request"],
    [401, "authentication_required", "authentication_or_authorization"],
    [403, "unauthorized", "authentication_or_authorization"],
    [404, "pairing_code_unavailable", "session_unavailable"],
    [409, "invalidstate", "state_conflict"],
    [429, "rate_limit_exceeded", "rate_limited"],
    [503, "connection_unavailable", "service_unavailable"],
  ])("maps backend status %i and recognized code safely", async (status, code, kind) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status, code, detail: "secret server detail" }, status as number));
    const result = await createSession().catch((error: unknown) => error);
    expect(result).toBeInstanceOf(SessionApiError);
    expect(result).toMatchObject({ status, code, kind });
    expect((result as Error).message).not.toContain("secret server detail");
  });

  it("falls back safely for unknown codes and non-JSON errors", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: 409, code: "unknown_private_code", detail: "do not expose" }, 409));
    const unknown = await createSession().catch((error: unknown) => error);
    expect(unknown).toMatchObject({ kind: "state_conflict", code: null });
    expect((unknown as Error).message).not.toContain("do not expose");
    fetchMock.mockResolvedValueOnce(new Response("private html body", { status: 502 }));
    const html = await createSession().catch((error: unknown) => error);
    expect(html).toMatchObject({ kind: "service_unavailable", code: null });
    expect((html as Error).message).not.toContain("private html body");
  });

  it("parses Retry-After delta seconds and HTTP dates", () => {
    const now = Date.parse("2026-12-15T10:00:00Z");
    expect(parseRetryAfter("12", now)).toBe(12_000);
    expect(parseRetryAfter("Tue, 15 Dec 2026 10:00:20 GMT", now)).toBe(20_000);
    expect(parseRetryAfter("bad", now)).toBeNull();
    expect(parseRetryAfter("", now)).toBeNull();
  });

  it("preserves a valid 429 Retry-After value", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "rate_limit_exceeded" }, 429, { "Retry-After": "9" }));
    await expect(createSession()).rejects.toMatchObject({ retryAfterMs: 9000 });
  });

  it("distinguishes already-cancelled and active caller-cancelled requests", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expectSafeError(createSession({ signal: preAborted.signal }), "caller_cancelled");
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const controller = new AbortController();
    const request = createSession({ signal: controller.signal });
    controller.abort();
    await expectSafeError(request, "caller_cancelled");
  });

  it("times out while consuming the response body and cleans timer/listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, "addEventListener");
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
    fetchMock.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const request = createSession({ signal: controller.signal });
    const assertion = expectSafeError(request, "request_timeout");
    await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS);
    await assertion;
    expect(addSpy).toHaveBeenCalledOnce();
    expect(removeSpy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out during response body consumption", async () => {
    vi.useFakeTimers();
    let requestSignal: AbortSignal | null | undefined;
    const response = jsonResponse({});
    vi.spyOn(response, "text").mockImplementation(() => new Promise((_resolve, reject) => {
      requestSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    fetchMock.mockImplementation((_input, init) => { requestSignal = init?.signal; return Promise.resolve(response); });
    const request = createSession();
    const assertion = expectSafeError(request, "request_timeout");
    await vi.advanceTimersByTimeAsync(SESSION_REQUEST_TIMEOUT_MS);
    await assertion;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps concurrent requests independent", async () => {
    const first = new AbortController();
    const pending = new Map<AbortSignal, (response: Response) => void>();
    fetchMock.mockImplementation((_input, init) => new Promise((resolve, reject) => {
      const signal = init?.signal;
      if (!signal) throw new Error("request signal missing");
      pending.set(signal, resolve);
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const a = createSession({ signal: first.signal });
    const b = createSession();
    const cancelled = expectSafeError(a, "caller_cancelled");
    const signals = fetchMock.mock.calls.map(([, init]) => init?.signal).filter((value): value is AbortSignal => value !== undefined);
    expect(signals).toHaveLength(2);
    expect(signals[0]).not.toBe(signals[1]);
    first.abort();
    pending.get(signals[1]!)?.(jsonResponse({ sessionId, participantId, credential, pairingCode: "000001", expiresAt: "2026-12-15T10:05:00Z", status: "WaitingForPeer" }, 201));
    await cancelled;
    await expect(b).resolves.toMatchObject({ pairingCode: "000001" });
  });

  it("does not retry mutations after a network failure", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("private network detail"));
    const error = await createSession().catch((value: unknown) => value);
    expect(error).toMatchObject({ kind: "network_failure" });
    expect((error as Error).message).not.toContain("private network detail");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
