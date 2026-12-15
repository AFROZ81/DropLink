import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionApiError } from "../api/sessionApiErrors";
import type { SessionRealtimeNotification } from "../realtime/sessionRealtimeContracts";
import { useSession } from "./useSession";
import { SessionProvider } from "./SessionProvider";

const realtimeMock = vi.hoisted(() => ({
  start: vi.fn<(options: unknown) => Promise<unknown>>(),
  stop: vi.fn<() => Promise<boolean>>(),
  options: [] as unknown[],
}));

vi.mock("../realtime/sessionRealtimeClient", () => ({
  SessionRealtimeClient: class {
    start(options: unknown) { realtimeMock.options.push(options); return realtimeMock.start(options); }
    stop() { return realtimeMock.stop(); }
  },
}));

const sessionId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const pendingId = "33333333-3333-4333-8333-333333333333";
const joinerId = "55555555-5555-4555-8555-555555555555";
const credential = "A".repeat(43);
const joinerCredential = "B".repeat(43);
const created = { sessionId, participantId, credential, pairingCode: "001234", expiresAt: "2030-01-01T00:05:00Z", status: "WaitingForPeer" };
const status = (overrides: Record<string, unknown> = {}) => ({
  sessionId, participantId, role: "Creator", permission: "Approved", status: "WaitingForPeer",
  createdAt: "2030-01-01T00:00:00Z", revision: 1, pendingParticipantId: null, ...overrides,
});
const json = (value: unknown, statusCode = 200) => new Response(JSON.stringify(value), { status: statusCode, headers: { "Content-Type": "application/json" } });
const wrapper = ({ children }: { children: ReactNode }) => <SessionProvider>{children}</SessionProvider>;
const strictWrapper = ({ children }: { children: ReactNode }) => <StrictMode><SessionProvider>{children}</SessionProvider></StrictMode>;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  realtimeMock.options.length = 0;
  realtimeMock.start.mockReset().mockResolvedValue({ connected: false, failure: "connection_failed" });
  realtimeMock.stop.mockReset().mockResolvedValue(true);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

interface RealtimeOptionsForTest {
  sessionId: string;
  getFreshTicket(): Promise<string>;
  onNotification(notification: SessionRealtimeNotification): void;
  onClosed(): void;
  signal: AbortSignal;
}

describe("SessionProvider", () => {
  it("reconciles create before publishing authoritative state and never exposes the primary credential", async () => {
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ input, init });
      return String(input) === "/api/sessions" ? json(created, 201) : json(status());
    }));
    const { result } = renderHook(() => useSession(), { wrapper });
    let success = false;
    await act(async () => { success = await result.current.create(); });
    expect(success).toBe(true);
    expect(result.current.state.session).toMatchObject({ status: "WaitingForPeer", revision: 1, reconciliationRequired: false, pairingCode: "001234" });
    expect(JSON.stringify(result.current.state)).not.toContain(credential);
    expect(requests.map(({ input }) => String(input))).toEqual(["/api/sessions", `/api/sessions/${sessionId}`]);
    expect(requests[1]?.init?.headers).toBeInstanceOf(Headers);
    expect(new Headers(requests[1]?.init?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
  });

  it("never writes credentials or other session secrets to browser storage", async () => {
    const localWrite = vi.spyOn(Storage.prototype, "setItem");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions" ? json(created, 201) : json(status()));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    expect(localWrite).not.toHaveBeenCalled();
    expect(result.current.state).not.toHaveProperty("credential");
    expect(result.current.state).not.toHaveProperty("ticket");
  });

  it("retains successful bootstrap privately after status failure and supports explicit recovery", async () => {
    let statusCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sessions") return json(created, 201);
      statusCalls += 1;
      if (statusCalls === 1) throw new TypeError("network");
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(false); });
    expect(result.current.state.session).toMatchObject({ status: null, revision: null, reconciliationRequired: true, pairingCode: "001234" });
    await act(async () => { expect(await result.current.refreshStatus()).toBe(true); });
    expect(result.current.state.session).toMatchObject({ status: "WaitingForPeer", revision: 1, reconciliationRequired: false });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry an ambiguous create mutation", async () => {
    const fetchMock = vi.fn(async () => { throw new TypeError("network"); });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(false); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.state.session).toBeNull();
  });

  it("preserves a valid Retry-After value from the API through provider state", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "rate_limit_exceeded" }), {
      status: 429, headers: { "Content-Type": "application/problem+json", "Retry-After": "2" },
    })));
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(false); });
    expect(result.current.state).toMatchObject({ error: "rate_limited", errorStatus: 429, retryAfterMs: 2000, errorOperation: "create" });
  });

  it("prevents duplicate mutation calls synchronously before React renders", async () => {
    const pending = deferred<Response>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => { first = result.current.create(); second = result.current.create(); });
    expect(await second).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    pending.resolve(json(created, 201));
    // The second fetch is the status reconciliation.
    fetchMock.mockResolvedValueOnce(json(status()));
    await act(async () => { expect(await first).toBe(true); });
  });

  it("reset invalidates outstanding credential issuance and ignores its late response", async () => {
    const pending = deferred<Response>();
    const fetchMock = vi.fn(() => pending.promise);
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    let request!: Promise<boolean>;
    act(() => { request = result.current.create(); });
    act(() => result.current.reset());
    pending.resolve(json(created, 201));
    await act(async () => { expect(await request).toBe(false); });
    expect(result.current.state.session).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not let an earlier generation completion clear a newer operation", async () => {
    const oldCreate = deferred<Response>();
    const newCreate = deferred<Response>();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => oldCreate.promise)
      .mockImplementationOnce(() => newCreate.promise)
      .mockResolvedValueOnce(json(status()));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    let oldOperation!: Promise<boolean>;
    act(() => { oldOperation = result.current.create(); });
    act(() => result.current.reset());
    let newOperation!: Promise<boolean>;
    act(() => { newOperation = result.current.create(); });
    oldCreate.resolve(json(created, 201));
    await act(async () => { expect(await oldOperation).toBe(false); });
    expect(result.current.state.pendingOperations).toEqual([{ id: 2, kind: "create" }]);
    newCreate.resolve(json(created, 201));
    await act(async () => { expect(await newOperation).toBe(true); });
    expect(result.current.state.pendingOperations).toEqual([]);
    expect(result.current.state.session?.revision).toBe(1);
  });

  it("clears credentials after definitive authorization loss but preserves them after operation-specific forbidden", async () => {
    let statusMode: "forbidden" | "unauthorized" = "forbidden";
    const authorizationHeaders: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      authorizationHeaders.push(new Headers(init?.headers).get("Authorization") ?? "");
      if (String(input) === "/api/sessions") return json(created, 201);
      if (String(input).endsWith("/approve")) return json({ code: "invalidstate" }, statusMode === "forbidden" ? 403 : 401);
      return json(status({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    statusMode = "forbidden";
    await act(async () => { expect(await result.current.approvePending(pendingId)).toBe(false); });
    await act(async () => { expect(await result.current.refreshStatus()).toBe(true); });
    expect(authorizationHeaders.at(-1)).toBe(`Bearer ${credential}`);
    statusMode = "unauthorized";
    await act(async () => { expect(await result.current.approvePending(pendingId)).toBe(false); });
    expect(result.current.state.session).toBeNull();
  });

  it("binds approval to the current pending participant and reconciles an ambiguous mutation without retry", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let approvalCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); calls.push({ url, init });
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/approve")) { approvalCalls += 1; throw new TypeError("network"); }
      if (init?.method === "GET") return json(status({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await act(async () => { await result.current.refreshStatus(); });
    await act(async () => { expect(await result.current.approvePending(pendingId)).toBe(false); });
    expect(approvalCalls).toBe(1);
    const approval = calls.find((call) => call.url.endsWith("/approve"));
    expect(JSON.parse(String(approval?.init?.body))).toEqual({ pendingParticipantId: pendingId });
    expect(result.current.state.session).toMatchObject({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 });
  });

  it("refuses mismatched pending participant IDs before any approval or rejection request", async () => {
    const otherParticipantId = "44444444-4444-4444-8444-444444444444";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/sessions") return json(created, 201);
      if (String(input).endsWith("/approve") || String(input).endsWith("/reject")) return json(status(), 200);
      if (init?.method === "GET") return json(status({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await act(async () => { expect(await result.current.approvePending(otherParticipantId)).toBe(false); });
    await act(async () => { expect(await result.current.rejectPending(otherParticipantId)).toBe(false); });
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/approve") || String(url).endsWith("/reject"))).toBe(false);
    expect(result.current.state.session?.pendingParticipantId).toBe(pendingId);
  });

  it("reconciles a participant replacement that arrives while the captured approval is in flight", async () => {
    const replacementId = "44444444-4444-4444-8444-444444444444";
    const approvalResponse = deferred<Response>();
    const bodies: unknown[] = [];
    let pendingParticipantId = pendingId;
    let statusRevision = 2;
    let realtimeOptions!: RealtimeOptionsForTest;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/approve")) { bodies.push(JSON.parse(String(init?.body))); return approvalResponse.promise; }
      if (init?.method === "GET") return json(status({ status: "AwaitingApproval", pendingParticipantId, revision: statusRevision }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(result.current.state.session?.pendingParticipantId).toBe(pendingId));

    let approval!: Promise<boolean>;
    act(() => { approval = result.current.approvePending(pendingId); });
    pendingParticipantId = replacementId;
    statusRevision = 4;
    act(() => realtimeOptions.onNotification({ event: "PairingRequested", sessionId, pendingParticipantId: replacementId, revision: 3 }));
    approvalResponse.resolve(json(status({ status: "Connecting", pendingParticipantId: null, revision: 3 }), 200));
    await act(async () => { expect(await approval).toBe(false); });
    await waitFor(() => expect(result.current.state.session?.pendingParticipantId).toBe(replacementId));
    expect(bodies).toEqual([{ pendingParticipantId: pendingId }]);
    expect(result.current.state.session?.status).toBe("AwaitingApproval");
  });

  it("keeps the terminal outcome when session termination cancels an approval request", async () => {
    let realtimeOptions!: RealtimeOptionsForTest;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/approve")) return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
      });
      if (init?.method === "GET") return json(status({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    let approval!: Promise<boolean>;
    act(() => { approval = result.current.approvePending(pendingId); });
    act(() => realtimeOptions.onNotification({ event: "SessionTerminated", sessionId, state: "Closed", revision: 3 }));
    await act(async () => { expect(await approval).toBe(false); });
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.outcome).toBe("session_closed");
    expect(JSON.stringify(result.current.state)).not.toContain(credential);
  });

  it.each([
    ["approve", "Connecting", 3],
    ["reject", "WaitingForPeer", 3],
  ] as const)("applies successful %s result for the exact pending participant", async (operation, finalStatus, revision) => {
    const requestBodies: Array<{ url: string; body: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/approve") || url.endsWith("/reject")) {
        requestBodies.push({ url, body: JSON.parse(String(init?.body)) as unknown });
        return json(status({ status: finalStatus, revision, pendingParticipantId: finalStatus === "WaitingForPeer" ? null : pendingId }));
      }
      if (init?.method === "GET") return json(status({ status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await act(async () => { await result.current.refreshStatus(); });
    const succeeded = operation === "approve"
      ? await act(async () => result.current.approvePending(pendingId))
      : await act(async () => result.current.rejectPending(pendingId));
    expect(succeeded).toBe(true);
    expect(requestBodies).toEqual([{ url: `/api/sessions/${sessionId}/${operation}`, body: { pendingParticipantId: pendingId } }]);
    expect(result.current.state.session).toMatchObject({ status: finalStatus, revision, pairingCode: finalStatus === "Connecting" ? null : "001234" });
  });

  it("clears credentials after successful withdrawal and closure and preserves only terminal status on closure", async () => {
    let sessionStatus: Record<string, unknown> = status({ status: "AwaitingApproval", role: "Joiner", permission: "Pending", pendingParticipantId: pendingId });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url === "/api/sessions/join") return json({ sessionId, participantId, credential, status: "AwaitingApproval", permission: "Pending" });
      if (url === `/api/sessions/${sessionId}`) return json(sessionStatus);
      if (url.endsWith("/withdraw")) return new Response(null, { status: 204 });
      if (url.endsWith("/close")) { sessionStatus = status({ status: "Closed", revision: 3 }); return json(sessionStatus); }
      if (init?.method === "POST") return json(sessionStatus);
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.join("001234")).toBe(true); });
    await act(async () => { expect(await result.current.withdraw()).toBe(true); });
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.outcome).toBe("request_withdrawn");
    // A fresh creator session exercises successful close cleanup.
    sessionStatus = status();
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await act(async () => { expect(await result.current.close()).toBe(true); });
    expect(result.current.state.session).toMatchObject({ status: "Closed", terminalStatus: "Closed", pairingCode: null });
    expect(result.current.state.outcome).toBe("session_closed");
    const before = fetchMock.mock.calls.length;
    await act(async () => { expect(await result.current.refreshStatus()).toBe(false); });
    expect(fetchMock.mock.calls.length).toBe(before);
  });

  it("does not automatically report connectivity confirmation", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions" ? json(created, 201) : json(status()));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/connected"))).toBe(false);
  });

  it("keeps ticket delivery out of Context and obtains a ticket inside explicit connection recovery", async () => {
    const ticket = "T".repeat(43);
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    let statusReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); requests.push({ url, init });
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket, expiresAt: "2030-01-01T00:01:00Z" });
      statusReads += 1;
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    expect(requests.some(({ url }) => url.endsWith("/connection-ticket"))).toBe(false);
    let consumed = "";
    realtimeMock.start.mockImplementationOnce(async (rawOptions) => {
      const options = rawOptions as RealtimeOptionsForTest;
      consumed = await options.getFreshTicket();
      return { connected: true };
    });
    await act(async () => { expect(await result.current.reconnectRealtime()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(statusReads).toBe(2));
    expect(consumed).toBe(ticket);
    expect(JSON.stringify(result.current.state)).not.toContain(ticket);
    expect(result.current).not.toHaveProperty("withConnectionTicket");
    const ticketRequest = requests.find(({ url }) => url.endsWith("/connection-ticket"));
    expect(ticketRequest).toBeDefined();
    expect(new Headers(ticketRequest?.init?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
  });

  it("reconciles notifications, ignores duplicates and cross-session events, and never applies event state directly", async () => {
    let statusReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      statusReads += 1;
      return json(status(statusReads >= 3 ? { status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 } : {}));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(statusReads).toBe(2));
    const options = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "SessionStateChanged", sessionId, state: "AwaitingApproval", revision: 2 }));
    await waitFor(() => expect(result.current.state.session?.revision).toBe(2));
    expect(result.current.state.session?.pendingParticipantId).toBe(pendingId);
    expect(statusReads).toBe(3);
    act(() => options.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 2 }));
    act(() => options.onNotification({ event: "SessionStateChanged", sessionId: "44444444-4444-4444-8444-444444444444", state: "Connected", revision: 3 }));
    await Promise.resolve();
    expect(statusReads).toBe(3);
    expect(result.current.state.session?.status).toBe("AwaitingApproval");
  });

  it("connects a pending joiner and reconciles approval without treating the notification as authoritative", async () => {
    let statusReads = 0;
    const pendingSnapshot = {
      ...status({ status: "AwaitingApproval", permission: "Pending", revision: 1, pendingParticipantId: null }),
      participantId: joinerId, role: "Joiner",
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions/join") return json({ sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" });
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      statusReads += 1;
      return json(statusReads >= 3
        ? { ...pendingSnapshot, status: "Connecting", permission: "Approved", revision: 3 }
        : pendingSnapshot);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.join("001234")).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(statusReads).toBe(2));
    expect(result.current.state.session).toMatchObject({ role: "Joiner", permission: "Pending", status: "AwaitingApproval" });
    const options = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "PairingApproved", sessionId, participantId: joinerId, state: "Connecting", revision: 3 }));
    await waitFor(() => expect(result.current.state.session).toMatchObject({ permission: "Approved", status: "Connecting", revision: 3 }));
    expect(statusReads).toBe(3);
  });

  it("does not lose a newer notification arriving during an in-flight status reconciliation", async () => {
    let statusReads = 0;
    const delayed = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      statusReads += 1;
      if (statusReads === 2) return delayed.promise;
      return json(status(statusReads >= 3 ? { status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 3 } : {}));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(statusReads).toBe(2));
    const options = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "SessionStateChanged", sessionId, state: "AwaitingApproval", revision: 3 }));
    delayed.resolve(json(status({ revision: 2 })));
    await waitFor(() => expect(result.current.state.session?.revision).toBe(3));
    expect(statusReads).toBe(3);
  });

  it("defers notification reconciliation during a mutation and uses its newer response without a redundant read", async () => {
    let statusReads = 0;
    const approval = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/approve")) return approval.promise;
      if (init?.method === "GET") {
        statusReads += 1;
        return json(status(statusReads >= 3 ? { status: "AwaitingApproval", pendingParticipantId: pendingId, revision: 2 } : {}));
      }
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(statusReads).toBe(2));
    await act(async () => { await result.current.refreshStatus(); });
    expect(result.current.state.session?.pendingParticipantId).toBe(pendingId);
    let approve!: Promise<boolean>;
    act(() => { approve = result.current.approvePending(pendingId); });
    const options = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 3 }));
    expect(statusReads).toBe(3);
    approval.resolve(json(status({ status: "Connecting", pendingParticipantId: null, revision: 3 })));
    await act(async () => { expect(await approve).toBe(true); });
    expect(result.current.state.session).toMatchObject({ status: "Connecting", revision: 3 });
    expect(statusReads).toBe(3);
  });

  it("does not loop after failed reconciliation and retains credentials after an unexpected disconnect", async () => {
    let statusReads = 0;
    const tickets = ["A".repeat(43), "B".repeat(43)];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: tickets.shift(), expiresAt: "2030-01-01T00:00:30Z" });
      if (init?.method === "GET") {
        statusReads += 1;
        if (statusReads === 2) throw new TypeError("temporarily unavailable");
        return json(status({ revision: statusReads >= 3 ? 2 : 1 }));
      }
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(statusReads).toBe(2));
    await Promise.resolve();
    expect(statusReads).toBe(2);
    const firstOptions = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => firstOptions.onClosed());
    await waitFor(() => expect(result.current.state.signalR).toBe("disconnected"));
    await waitFor(() => expect(statusReads).toBe(3));
    expect(result.current.state.session?.sessionId).toBe(sessionId);
    expect(realtimeMock.start).toHaveBeenCalledTimes(1);
    const authorizationHeader = fetchMock.mock.calls.filter(([url]) => String(url) === `/api/sessions/${sessionId}`).at(-1)?.[1]?.headers;
    expect(new Headers(authorizationHeader).get("Authorization")).toBe(`Bearer ${credential}`);
    await act(async () => { expect(await result.current.reconnectRealtime()).toBe(true); });
    expect(realtimeMock.start).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/connection-ticket"))).toHaveLength(2);
  });

  it("preserves the creator credential on peer withdrawal and clears a removed joiner on its revocation event", async () => {
    let statusReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url === "/api/sessions/join") return json({ sessionId, participantId, credential, status: "AwaitingApproval", permission: "Pending" });
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (init?.method === "GET") {
        statusReads += 1;
        return json(status({ status: statusReads >= 2 ? "AwaitingApproval" : "WaitingForPeer", pendingParticipantId: statusReads >= 2 ? pendingId : null, revision: statusReads >= 3 ? 3 : statusReads >= 2 ? 2 : 1 }));
      }
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const creator = renderHook(() => useSession(), { wrapper });
    await act(async () => { await creator.result.current.create(); });
    await waitFor(() => expect(creator.result.current.state.signalR).toBe("transport_connected"));
    await waitFor(() => expect(statusReads).toBe(2));
    const creatorOptions = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => creatorOptions.onNotification({ event: "PairingWithdrawn", sessionId, participantId: pendingId, state: "WaitingForPeer", revision: 3 }));
    await waitFor(() => expect(statusReads).toBe(3));
    await waitFor(() => expect(creator.result.current.state.session?.revision).toBe(3));
    expect(creator.result.current.state.session?.participantId).toBe(participantId);
    expect(creator.result.current.state.session?.revision).toBe(3);
    const creatorAuth = fetchMock.mock.calls.filter(([url]) => String(url) === `/api/sessions/${sessionId}`).at(-1)?.[1]?.headers;
    expect(new Headers(creatorAuth).get("Authorization")).toBe(`Bearer ${credential}`);

    const joinerFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions/join") return json({ sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" });
      if (url.endsWith("/connection-ticket")) return json({ ticket: "U".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      const joinerSnapshot = { ...status({ status: "AwaitingApproval", revision: 2, pendingParticipantId: null }), participantId: joinerId, role: "Joiner", permission: "Pending" };
      return json(joinerSnapshot);
    });
    vi.stubGlobal("fetch", joinerFetchMock);
    const joiner = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await joiner.result.current.join("001234")).toBe(true); });
    await waitFor(() => expect(joiner.result.current.state.signalR).toBe("transport_connected"));
    const joinerOptions = realtimeMock.options.at(-1) as RealtimeOptionsForTest;
    act(() => joinerOptions.onNotification({ event: "PairingRejected", sessionId, participantId: joinerId, reason: "creator_rejected", state: "WaitingForPeer", revision: 3 }));
    expect(joiner.result.current.state.session).toBeNull();
    expect(joiner.result.current.state.outcome).toBe("pairing_rejected");
    expect(realtimeMock.stop).toHaveBeenCalled();
  });

  it("clears state on terminal notification and does not expose event details", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sessions") return json(created, 201);
      if (String(input).endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const options = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "SessionTerminated", sessionId, state: "Closed", revision: 2 }));
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.outcome).toBe("session_closed");
    expect(JSON.stringify(result.current.state)).not.toContain("ticket");
    expect(realtimeMock.stop).toHaveBeenCalled();
  });

  it("retains only a safe approval-expired outcome from a validated joiner notification", async () => {
    const joinedResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions/join") return json(joinedResponse, 200);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      return json({ ...status({ status: "AwaitingApproval", role: "Joiner", permission: "Pending", pendingParticipantId: null, revision: 2 }), participantId: joinerId });
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.join("001234")).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const options = realtimeMock.options.at(-1) as RealtimeOptionsForTest;
    act(() => options.onNotification({ event: "PairingRejected", sessionId, participantId: joinerId, reason: "approval_expired", state: "Expired", revision: 3 }));
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.outcome).toBe("approval_expired");
    expect(JSON.stringify(result.current.state)).not.toContain(joinerCredential);
    expect(JSON.stringify(result.current.state)).not.toContain("ticket");
  });

  it("aborts ticket issuance on reset and does not restore the obsolete session", async () => {
    const ticketStarted = deferred<void>();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return Promise.resolve(json(created, 201));
      if (url.endsWith("/connection-ticket")) {
        ticketStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
        });
      }
      return Promise.resolve(json(status()));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      try { await (rawOptions as RealtimeOptionsForTest).getFreshTicket(); return { connected: true }; }
      catch { return { connected: false, failure: "cancelled" }; }
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await ticketStarted.promise;
    expect(result.current.state.signalR).toBe("connecting");
    act(() => result.current.reset());
    await waitFor(() => expect(result.current.state.session).toBeNull());
    await Promise.resolve();
    expect(result.current.state.signalR).toBe("not_started");
    expect(realtimeMock.stop).toHaveBeenCalled();
  });

  it("handles a terminal event during connection startup and ignores callbacks after reset", async () => {
    const ticketStarted = deferred<void>();
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return Promise.resolve(json(created, 201));
      if (url.endsWith("/connection-ticket")) {
        ticketStarted.resolve();
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
        });
      }
      return Promise.resolve(json(status()));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      try { await (rawOptions as RealtimeOptionsForTest).getFreshTicket(); return { connected: true }; }
      catch { return { connected: false, failure: "cancelled" }; }
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await ticketStarted.promise;
    const oldOptions = realtimeMock.options[0] as RealtimeOptionsForTest;
    act(() => oldOptions.onNotification({ event: "SessionTerminated", sessionId, state: "Expired", revision: 2 }));
    await waitFor(() => expect(result.current.state.session).toBeNull());
    expect(result.current.state.outcome).toBe("session_expired");
    act(() => result.current.reset());
    oldOptions.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 3 });
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.outcome).toBeNull();
    expect(result.current.state.signalR).toBe("not_started");
  });

  it("clears the session when ticket issuance confirms authorization loss", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ code: "authentication_required" }, 401);
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      try { await (rawOptions as RealtimeOptionsForTest).getFreshTicket(); return { connected: true }; }
      catch { return { connected: false, failure: "cancelled" }; }
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(result.current.state.session).toBeNull());
    expect(result.current.state.error).toBe("authentication_or_authorization");
    expect(result.current.state.signalR).toBe("not_started");
  });

  it("stops the active realtime client on provider unmount", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sessions") return json(created, 201);
      if (String(input).endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result, unmount } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    unmount();
    expect(realtimeMock.stop).toHaveBeenCalled();
  });

  it("survives StrictMode setup and cleanup and can still create once", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions" ? json(created, 201) : json(status()));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    expect(fetchMock.mock.calls.filter(([input]) => String(input) === "/api/sessions")).toHaveLength(1);
    expect(result.current.state.session?.revision).toBe(1);
  });

  it("cancels outstanding fetches and invalidates operations when provider unmounts", async () => {
    const pending = deferred<Response>();
    const requestSignals: AbortSignal[] = [];
    const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal) requestSignals.push(init.signal as AbortSignal);
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result, unmount } = renderHook(() => useSession(), { wrapper });
    let operation!: Promise<boolean>;
    act(() => { operation = result.current.create(); });
    unmount();
    expect(requestSignals[0]?.aborted).toBe(true);
    pending.resolve(json(created, 201));
    await expect(operation).resolves.toBe(false);
  });

  it("uses the safe typed failure message without leaking response details", () => {
    const error = new SessionApiError("network_failure");
    expect(error.message).not.toContain(credential);
  });
});
