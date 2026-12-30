import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionApiError } from "../api/sessionApiErrors";
import type { SessionRealtimeNotification, SessionSignalingEvent } from "../realtime/sessionRealtimeContracts";
import { useSession } from "./useSession";
import { SessionProvider } from "./SessionProvider";
import { configureRuntimeDiagnostics, exportDiagnosticReport, getDiagnosticView } from "../../diagnostics/runtimeDiagnostics";

const realtimeMock = vi.hoisted(() => ({
  start: vi.fn<(options: unknown) => Promise<unknown>>(),
  confirmRecoveryConnection: vi.fn<() => Promise<boolean>>(),
  waitForReplacementPeerReadiness: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  reconcileReplacementPeerReadiness: vi.fn<() => void>(),
  stop: vi.fn<() => Promise<boolean>>(),
  sendOffer: vi.fn<(request: unknown, options: unknown) => Promise<unknown>>(),
  sendAnswer: vi.fn<(request: unknown, options: unknown) => Promise<unknown>>(),
  sendIceCandidate: vi.fn<(request: unknown, options: unknown) => Promise<unknown>>(),
  options: [] as unknown[],
}));
const webRtcMock = vi.hoisted(() => ({ create: vi.fn<(options: unknown) => unknown>(), options: [] as Array<Record<string, unknown>>,
  activateReadiness: [] as Array<(ready: boolean) => void>, setChannelStatus: [] as Array<(status: string) => void>,
  interrupt: [] as Array<(reason: string) => void>, controllers: [] as unknown[], lifecycle: [] as string[], failCreateAt: null as number | null,
  signalingBoundaries: [] as unknown[], signalingConsumers: [] as Array<{ onEvent(event: SessionSignalingEvent): void; onFailure(failure: string): void }> }));
const transferPortMock = vi.hoisted(() => ({ created: [] as Array<{ listeners: Set<(message: unknown) => void>; subscribeCount: number }> }));

vi.mock("../realtime/sessionRealtimeClient", () => ({
  SessionRealtimeClient: class {
    start(options: unknown) { realtimeMock.options.push(options); return realtimeMock.start(options); }
    confirmRecoveryConnection() { return realtimeMock.confirmRecoveryConnection(); }
    waitForReplacementPeerReadiness(...args: unknown[]) { return realtimeMock.waitForReplacementPeerReadiness(...args); }
    reconcileReplacementPeerReadiness() { realtimeMock.reconcileReplacementPeerReadiness(); }
    stop() { return realtimeMock.stop(); }
    sendOffer(request: unknown, options: unknown) { return realtimeMock.sendOffer(request, options); }
    sendAnswer(request: unknown, options: unknown) { return realtimeMock.sendAnswer(request, options); }
    sendIceCandidate(request: unknown, options: unknown) { return realtimeMock.sendIceCandidate(request, options); }
  },
}));

vi.mock("../../webrtc/connection/webrtcSessionController", () => ({
  WebRtcSessionController: {
    create: (options: Record<string, unknown>) => {
      webRtcMock.options.push(options);
      const callbacks = options.callbacks as { onStatus(status: string): void; onNegotiationStarted?(negotiationId: string, epoch: string): void; onDataChannelStatus?(status: string): void; onReadiness?(ready: boolean): void; onEstablishedInterruption?(reason: string): void };
      const identity = options.identity as { sessionId: string; participantId: string; generation: number; peerGeneration: number; role: "Creator" | "Joiner"; negotiationEpoch: string; ownershipScope: object };
      webRtcMock.lifecycle.push(`create:${identity.peerGeneration}:${identity.role}`);
      if (webRtcMock.failCreateAt === webRtcMock.options.length - 1) return { created: false, failure: "construction_failed" };
      const transferPort = { listeners: new Set<(message: unknown) => void>(), subscribeCount: 0, limit: 16_440,
        subscribe(listener: (message: unknown) => void) {
          this.subscribeCount += 1;
          this.listeners.add(listener);
          return () => { this.listeners.delete(listener); };
        },
        sendControl: async () => ({ sent: true as const }),
        sendFrame: async () => ({ sent: true as const }) };
      transferPortMock.created.push(transferPort);
      let locallyReady = false;
      const controller = {
        identity,
        get transferDataChannelPort() { return transferPort; },
        isDisposed: false,
        get isLocallyReady() { return locallyReady; },
        acknowledgeAuthoritativeRecovery: vi.fn(() => true),
        setTransferAuthorization: vi.fn(),
        startAuthorizedReplacementNegotiation: vi.fn(async (signaling: { subscribeSignaling(consumer: { onEvent(event: SessionSignalingEvent): void; onFailure(failure: string): void }): () => void }) => {
          webRtcMock.lifecycle.push(`start-replacement:${identity.peerGeneration}`);
          callbacks.onNegotiationStarted?.("33333333-3333-4333-8333-333333333333", identity.negotiationEpoch);
          webRtcMock.signalingBoundaries.push(signaling);
          const consumer = { onEvent: vi.fn(), onFailure: vi.fn() };
          webRtcMock.signalingConsumers.push(consumer);
          signaling.subscribeSignaling(consumer);
          return { succeeded: true, negotiationId: "33333333-3333-4333-8333-333333333333" };
        }),
        dispose: vi.fn(function (this: { isDisposed: boolean }) { if (this.isDisposed) return; this.isDisposed = true; webRtcMock.lifecycle.push(`dispose:${identity.peerGeneration}`); callbacks.onStatus("closed"); }),
        startInitialNegotiation: vi.fn(async (signaling: { subscribeSignaling(consumer: { onEvent(event: SessionSignalingEvent): void; onFailure(failure: string): void }): () => void }) => {
          callbacks.onNegotiationStarted?.("33333333-3333-4333-8333-333333333333", identity.negotiationEpoch);
          webRtcMock.signalingBoundaries.push(signaling);
          const consumer = { onEvent: vi.fn(), onFailure: vi.fn() };
          webRtcMock.signalingConsumers.push(consumer);
          signaling.subscribeSignaling(consumer);
          return { succeeded: true, negotiationId: "33333333-3333-4333-8333-333333333333" };
        }),
      };
      webRtcMock.controllers.push(controller);
      webRtcMock.activateReadiness.push((ready) => { locallyReady = ready; callbacks.onReadiness?.(ready); });
      webRtcMock.setChannelStatus.push((status) => callbacks.onDataChannelStatus?.(status));
      webRtcMock.interrupt.push((reason) => callbacks.onEstablishedInterruption?.(reason));
      return { created: true, controller };
    },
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
  createdAt: "2030-01-01T00:00:00Z", revision: 1, pendingParticipantId: null, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false }, recovery: null, recoveryRetryEligible: true, ...overrides,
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
  webRtcMock.options.length = 0;
  webRtcMock.activateReadiness.length = 0;
  webRtcMock.setChannelStatus.length = 0;
  webRtcMock.interrupt.length = 0;
  webRtcMock.controllers.length = 0;
  webRtcMock.lifecycle.length = 0;
  webRtcMock.signalingBoundaries.length = 0;
  webRtcMock.signalingConsumers.length = 0;
  webRtcMock.failCreateAt = null;
  transferPortMock.created.length = 0;
  realtimeMock.options.length = 0;
  realtimeMock.start.mockReset().mockResolvedValue({ connected: false, failure: "connection_failed" });
  realtimeMock.confirmRecoveryConnection.mockReset().mockResolvedValue(true);
  realtimeMock.waitForReplacementPeerReadiness.mockReset().mockResolvedValue({ ready: true, negotiationId: "33333333-3333-4333-8333-333333333333" });
  realtimeMock.reconcileReplacementPeerReadiness.mockReset();
  realtimeMock.stop.mockReset().mockResolvedValue(true);
  realtimeMock.sendOffer.mockReset().mockResolvedValue({ kind: "accepted" });
  realtimeMock.sendAnswer.mockReset().mockResolvedValue({ kind: "accepted" });
  realtimeMock.sendIceCandidate.mockReset().mockResolvedValue({ kind: "accepted" });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); vi.restoreAllMocks(); configureRuntimeDiagnostics(false); });

interface RealtimeOptionsForTest {
  sessionId: string;
  generation?: number;
  getFreshTicket(): Promise<string>;
  onNotification(notification: SessionRealtimeNotification): void;
  onSignaling?(event: SessionSignalingEvent): void;
  onClosed(): void;
  signal: AbortSignal;
}

describe("SessionProvider", () => {
  it("exposes a render-safe queue contract and rejects queue files before an approved connected generation", async () => {
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    expect(result.current.fileQueue).toMatchObject({ status: "Empty", itemCount: 0 });
    expect(result.current.addFilesToQueue?.([new File([], "queued.bin")], null)).toEqual({ kind: "rejected", reason: "stale_binding" });
    expect(result.current.selectTransferFile?.(new File([], "selected.bin"))).toBe(false);
    expect(result.current.selectTransferText?.("Text", "draft")).toBe(false);
    await act(async () => { expect(await result.current.requestTransfer?.()).toBe(false); });
    expect(JSON.stringify(result.current.fileQueue)).not.toContain("File");
  });

  it("reconciles create before publishing authoritative state and never exposes the primary credential", async () => {
    const requests: Array<{ input: RequestInfo | URL; init?: RequestInit }> = [];
    const initialStatus = status({ status: "WaitingForPeer", revision: 0, pendingParticipantId: null,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false },
      recovery: null, recoveryRetryEligible: false });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ input, init });
      return String(input) === "/api/sessions" ? json(created, 201) : json(initialStatus);
    }));
    const { result } = renderHook(() => useSession(), { wrapper });
    let success = false;
    await act(async () => { success = await result.current.create(); });
    expect(success).toBe(true);
    expect(result.current.state.session).toMatchObject({ status: "WaitingForPeer", revision: 0, reconciliationRequired: false, pairingCode: "001234",
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false }, recovery: null });
    expect(result.current.state.error).toBeNull();
    expect(JSON.stringify(result.current.state)).not.toContain(credential);
    expect(requests.map(({ input }) => String(input))).toEqual(["/api/sessions", `/api/sessions/${sessionId}`]);
    expect(requests[1]?.init?.headers).toBeInstanceOf(Headers);
    expect(new Headers(requests[1]?.init?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
  });

  it("accepts a picker result for the same logical session after local transport interruption", async () => {
    let authoritativeStatus: "WaitingForPeer" | "Connecting" | "Connected" = "WaitingForPeer";
    let revision = 0;
    const pendingReport = deferred<Response>();
    const authoritativeSnapshot = () => status({ status: authoritativeStatus, revision,
      transport: authoritativeStatus === "WaitingForPeer"
        ? { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false }
        : { status: authoritativeStatus === "Connected" ? "Ready" : "Negotiating", negotiationEpoch: "1", readinessGeneration: "1",
          participantReady: authoritativeStatus === "Connected" } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) return pendingReport.promise;
      if (init?.method === "GET") return json(authoritativeSnapshot());
      return json(authoritativeSnapshot());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      const options = rawOptions as RealtimeOptionsForTest;
      await options.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    expect(result.current.state.session).toMatchObject({ status: "WaitingForPeer", revision: 0,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const realtime = realtimeMock.options.at(-1) as RealtimeOptionsForTest;
    authoritativeStatus = "Connecting";
    revision = 2;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision }));
    await waitFor(() => expect(webRtcMock.options.length).toBe(1));
    expect(result.current.state.session?.status).toBe("Connecting");
    expect(result.current.state.session?.transport).toMatchObject({ status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1" });

    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/connected"))).toHaveLength(1));
    const reportCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/connected"));
    expect(new Headers(reportCall?.[1]?.headers).get("Authorization")).toBe(`Bearer ${credential}`);
    act(() => webRtcMock.activateReadiness[0]?.(true));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/connected"))).toHaveLength(1);

    authoritativeStatus = "Connected";
    revision = 4;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision }));
    pendingReport.resolve(json(status({ status: "Connecting", revision: 3 })));
    await waitFor(() => expect(result.current.state.session?.status).toBe("Connected"));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    const pickerOwner = result.current.beginFileSelection?.();
    expect(pickerOwner).toEqual({ sessionId, participantId, generation: result.current.state.generation });

    // Model the native picker returning after Android suspended the peer. The
    // logical session owner is still current, but transport admission is not.
    act(() => webRtcMock.activateReadiness[0]?.(false));
    await waitFor(() => expect(result.current.state.webRtc).toBe("temporarily_interrupted"));
    expect(result.current.state.session?.status).toBe("Connected");

    let addResult: ReturnType<NonNullable<typeof result.current.addFilesToQueue>> | undefined;
    act(() => { addResult = result.current.addFilesToQueue?.([new File(["x"], "queued.bin")], pickerOwner ?? null); });
    expect(addResult?.kind).toBe("added");
    expect(result.current.selectTransferFile?.(new File(["y"], "other.bin"))).toBe(false);
    await act(async () => { expect(await result.current.requestTransfer?.()).toBe(false); });
    expect(fetchMock.mock.calls.filter(([url, init]) => init?.method === "POST" && String(url).includes("/transfers"))).toHaveLength(0);

    const disconnectedPickerOwner = result.current.beginFileSelection?.();
    expect(disconnectedPickerOwner).toEqual(pickerOwner);
    let disconnectedAdd: ReturnType<NonNullable<typeof result.current.addFilesToQueue>> | undefined;
    act(() => { disconnectedAdd = result.current.addFilesToQueue?.([new File(["z"], "while-disconnected.bin")], disconnectedPickerOwner ?? null); });
    expect(disconnectedAdd?.kind).toBe("added");

    act(() => result.current.reset());
    let lateAdd: ReturnType<NonNullable<typeof result.current.addFilesToQueue>> | undefined;
    act(() => { lateAdd = result.current.addFilesToQueue?.([new File(["q"], "late-result.bin")], pickerOwner ?? null); });
    expect(lateAdd).toEqual({ kind: "rejected", reason: "stale_binding" });
  });

  it("reconnects signaling with a fresh cycle-bound ticket while preserving a healthy WebRTC owner", async () => {
    let authoritativeStatus: "WaitingForPeer" | "Connecting" | "Connected" = "WaitingForPeer";
    let revision = 1;
    const cycleId = "66666666-6666-4666-8666-666666666666";
    const cycleStartedAt = Date.now();
    let recovery: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "I".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.includes("/connection-ticket?recoveryCycleId=")) return json({ ticket: "R".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) return json(status({ status: "Connected", revision: 4 }));
      if (url.endsWith("/recovery") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string };
        recovery = { cycleId, purpose: "SignalROnly", status: "Active", startedAt: new Date(cycleStartedAt).toISOString(), deadlineAt: new Date(cycleStartedAt + 120_000).toISOString(),
          passiveDeadlineAt: new Date(cycleStartedAt + 30_000).toISOString(), replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false,
          participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null };
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 5,
          transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true },
          recovery, replay: false });
      }
      if (init?.method === "GET") return json(status({ status: authoritativeStatus, revision,
        transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery, recoveryRetryEligible: true }));
      return json(status({ status: authoritativeStatus, revision }));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const initialRealtime = realtimeMock.options.at(-1) as RealtimeOptionsForTest;
    authoritativeStatus = "Connecting";
    revision = 2;
    act(() => initialRealtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritativeStatus = "Connected";
    revision = 4;
    act(() => initialRealtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision }));
    await waitFor(() => expect(result.current.state.session?.status).toBe("Connected"));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));

    act(() => initialRealtime.onClosed());
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    expect(realtimeMock.start).toHaveBeenCalledTimes(2);
    expect(realtimeMock.confirmRecoveryConnection).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.some(([url, init]) => String(url) === `/api/sessions/${sessionId}/recovery` && init?.method === "POST")).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes(`recoveryCycleId=${cycleId}`))).toBe(true);
    expect(result.current.state.webRtc).toBe("connected");
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled();
    expect(result.current.state.session?.status).toBe("Connected");
  });

  it("routes an established interruption through one passive recovery workflow and requires authoritative bilateral Ready", async () => {
    configureRuntimeDiagnostics(true);
    const cycleId = "77777777-7777-4777-8777-777777777777";
    const startedAt = Date.now();
    const cycle = { cycleId, purpose: "Transport", status: "Active", startedAt: new Date(startedAt).toISOString(),
      deadlineAt: new Date(startedAt + 120_000).toISOString(), passiveDeadlineAt: new Date(startedAt + 30_000).toISOString(),
      replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false, participantTicketIssuancesRemaining: 6,
      cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null };
    let authoritative = status({ status: "WaitingForPeer", revision: 1 });
    let realtime!: RealtimeOptionsForTest;
    let recoveryStarts = 0;
    let lossReports = 0;
    let readinessReports = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (url.endsWith("/recovery") && init?.method === "POST") {
        recoveryStarts += 1;
        const request = JSON.parse(String(init.body)) as { requestId: string };
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 5,
          transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery: cycle, replay: false });
      }
      if (url.endsWith("/recovery/readiness") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; report: string };
        if (request.report === "transportLost") {
          lossReports += 1;
          authoritative = status({ status: "Connected", revision: 6, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false }, recovery: cycle });
          return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 6, transport: authoritative.transport, recovery: cycle, replay: false });
        }
        readinessReports += 1;
        const completedCycle = { ...cycle, status: "Completed" };
        authoritative = status({ status: "Connected", revision: 8, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "2", participantReady: true }, recovery: completedCycle });
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 8, transport: authoritative.transport, recovery: completedCycle, replay: false });
      }
      if (init?.method === "GET") return json(authoritative);
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => {
      realtime = options as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 4 }));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    act(() => { window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("pagehide")); });
    expect(getDiagnosticView().events.some((event) => event.name === "window_blurred")).toBe(true);
    expect(getDiagnosticView().events.some((event) => event.name === "page_hidden")).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    expect(recoveryStarts).toBe(0);
    act(() => window.dispatchEvent(new Event("pageshow")));
    await waitFor(() => expect(getDiagnosticView().events.some((event) => event.name === "foreground_reconciliation_finished")).toBe(true));
    expect(getDiagnosticView().events.some((event) => event.name === "page_shown")).toBe(true);
    expect(recoveryStarts).toBe(0);

    act(() => { webRtcMock.activateReadiness[0]?.(false); webRtcMock.interrupt[0]?.("connection_failed"); webRtcMock.interrupt[0]?.("grace_expired"); });
    await waitFor(() => expect(lossReports).toBe(1));
    expect(recoveryStarts).toBe(1);
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled();
    expect(result.current.state.session?.status).toBe("Connected");
    expect(result.current.state.webRtc).toBe("temporarily_interrupted");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);

    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(readinessReports).toBe(1));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    expect(getDiagnosticView().events.some((event) => event.name === "transport_interrupted")).toBe(true);
    expect(getDiagnosticView().events.some((event) => event.name === "recovery_state_changed")).toBe(true);
    expect(exportDiagnosticReport()).not.toContain(sessionId);
    expect(exportDiagnosticReport()).not.toContain(participantId);
    expect((webRtcMock.controllers[0] as { acknowledgeAuthoritativeRecovery: ReturnType<typeof vi.fn> }).acknowledgeAuthoritativeRecovery)
      .toHaveBeenCalledWith("1", "2");
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled();
  });

  it.each([
    { factoryFailure: false, supersededAtConfirmation: false },
    { factoryFailure: true, supersededAtConfirmation: false },
    { factoryFailure: false, supersededAtConfirmation: true },
  ])("invalidates and disposes the old peer before authorized replacement creation (%s)", async ({ factoryFailure, supersededAtConfirmation }) => {
    if (factoryFailure) webRtcMock.failCreateAt = 1;
    const cycleId = "88888888-8888-4888-8888-888888888888";
    const now = Date.now();
    const cycle = { cycleId, purpose: "Transport", status: "Active", startedAt: new Date(now - 1_000).toISOString(),
      deadlineAt: new Date(now + 119_000).toISOString(), passiveDeadlineAt: new Date(now - 1).toISOString(), replacementDeadlineAt: null,
      replacementUsed: false, replacementEligible: true, participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true,
      authorizedNegotiationInitiator: "Creator" };
    const authorizedCycle = { ...cycle, replacementUsed: true, replacementEligible: false,
      replacementDeadlineAt: new Date(now + 30_000).toISOString() };
    let authoritative = status({ status: "WaitingForPeer", revision: 1 });
    let realtime!: RealtimeOptionsForTest;
    const pendingReplacementStatus = deferred<Response>();
    let replacementStatusReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (url.endsWith("/recovery") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; operation: string };
        authoritative = status({ status: "Connected", revision: 7, transport: { status: "Negotiating", negotiationEpoch: "2", readinessGeneration: "3", participantReady: false }, recovery: authorizedCycle });
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 7, transport: authoritative.transport,
          recovery: authorizedCycle, replay: false });
      }
      if (init?.method === "GET") {
        if ((authoritative.recovery as { replacementUsed?: boolean } | null)?.replacementUsed) {
          replacementStatusReads += 1;
          if (replacementStatusReads === (supersededAtConfirmation ? 1 : 2)) return pendingReplacementStatus.promise;
        }
        return json(authoritative);
      }
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => { realtime = options as RealtimeOptionsForTest; await realtime.getFreshTicket(); return { connected: true }; });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 4 }));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    authoritative = status({ status: "Connected", revision: 5, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false }, recovery: cycle });

    act(() => { webRtcMock.activateReadiness[0]?.(false); webRtcMock.interrupt[0]?.("connection_failed"); webRtcMock.interrupt[0]?.("grace_expired"); });
    if (factoryFailure) {
      await waitFor(() => expect(webRtcMock.options).toHaveLength(2));
      expect(webRtcMock.lifecycle.slice(-2)).toEqual(["dispose:1", "create:2:Creator"]);
    }
    else {
      const earlyReplacementCandidate: SessionSignalingEvent = { event: "IceCandidateReceived", sessionId, negotiationId: "33333333-3333-4333-8333-333333333333",
        negotiationEpoch: "2", senderParticipantId: joinerId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
      await waitFor(() => expect(replacementStatusReads).toBe(supersededAtConfirmation ? 1 : 2));
      if (supersededAtConfirmation) {
        const completedCycle = { ...authorizedCycle, status: "Completed" };
        const completed = status({ status: "Connected", revision: 8,
          transport: { status: "Ready", negotiationEpoch: "2", readinessGeneration: "3", participantReady: true }, recovery: completedCycle });
        pendingReplacementStatus.resolve(json(completed));
        await waitFor(() => expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).toHaveBeenCalledOnce());
        expect(webRtcMock.controllers).toHaveLength(1);
        expect(webRtcMock.lifecycle).not.toContain("start-replacement:2");
      } else {
        act(() => realtime.onSignaling?.(earlyReplacementCandidate));
        pendingReplacementStatus.resolve(json(authoritative));
        await waitFor(() => expect(webRtcMock.lifecycle).toContain("start-replacement:2"));
        expect(webRtcMock.lifecycle.slice(-3)).toEqual(["dispose:1", "create:2:Creator", "start-replacement:2"]);
        expect(webRtcMock.signalingConsumers[1]?.onEvent).toHaveBeenCalledWith(earlyReplacementCandidate);
        const oldBoundary = webRtcMock.signalingBoundaries[0] as { sendSignalingOffer(request: unknown): Promise<{ kind: string }> };
        const replacementBoundary = webRtcMock.signalingBoundaries[1] as {
          sendSignalingOffer(request: unknown): Promise<{ kind: string }>;
          awaitReplacementPeerReadiness(request: unknown, deadlineAt: string, options: unknown): Promise<unknown>;
        };
        await expect(replacementBoundary.awaitReplacementPeerReadiness({ sessionId, recoveryCycleId: cycleId,
          negotiationEpoch: "2", readinessGeneration: "3", negotiationId: "33333333-3333-4333-8333-333333333333" },
        authorizedCycle.replacementDeadlineAt, { signal: expect.anything() })).resolves.toMatchObject({ ready: true });
        expect(realtimeMock.waitForReplacementPeerReadiness).toHaveBeenCalledOnce();
        await expect(oldBoundary.sendSignalingOffer({ sessionId, negotiationId: "33333333-3333-4333-8333-333333333333", negotiationEpoch: "1", sdp: "v=0\r\n" }))
          .resolves.toMatchObject({ kind: "failed", reason: "obsolete" });
        await expect(replacementBoundary.sendSignalingOffer({ sessionId, negotiationId: "33333333-3333-4333-8333-333333333333", negotiationEpoch: "2", sdp: "v=0\r\n" }))
          .resolves.toEqual({ kind: "accepted" });
        expect(realtimeMock.sendOffer).toHaveBeenCalledOnce();
        const replacementCandidate: SessionSignalingEvent = { event: "IceCandidateReceived", sessionId, negotiationId: "33333333-3333-4333-8333-333333333333",
          negotiationEpoch: "2", senderParticipantId: joinerId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
        act(() => realtime.onSignaling?.(replacementCandidate));
        expect(webRtcMock.signalingConsumers[1]?.onEvent).toHaveBeenCalledWith(replacementCandidate);
      }
    }
    if (!supersededAtConfirmation) expect(webRtcMock.options[1]?.authorization).toMatchObject({ status: "Connected", replacement: { cycleId, revision: 7, epoch: "2", readinessGeneration: "3" } });
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    expect(result.current.state.session?.status).toBe("Connected");
    if (factoryFailure || supersededAtConfirmation) expect(webRtcMock.controllers).toHaveLength(1);
    else {
      expect(webRtcMock.controllers).toHaveLength(2);
      expect((webRtcMock.controllers[1] as { startInitialNegotiation: ReturnType<typeof vi.fn> }).startInitialNegotiation).not.toHaveBeenCalled();
      expect((webRtcMock.controllers[1] as { startAuthorizedReplacementNegotiation: ReturnType<typeof vi.fn> }).startAuthorizedReplacementNegotiation).toHaveBeenCalledOnce();
    }
    await waitFor(() => expect(transferPortMock.created[0]?.listeners.size).toBe(0));
    if (!factoryFailure && !supersededAtConfirmation) {
      await waitFor(() => expect(transferPortMock.created[1]?.listeners.size).toBe(1));
      expect(transferPortMock.created[1]?.subscribeCount).toBe(1);
    }
  });

  it.each([
    ["Creator", false, false], ["Joiner", false, false], ["Creator", true, false], ["Joiner", true, false],
    ["Creator", false, true], ["Joiner", false, true], ["Creator", true, true], ["Joiner", true, true],
  ] as const)("adopts counterpart-authorized replacement on foreground as %s (pending interruption: %s, notification received: %s)",
  async (role, hasPendingInterruption, hasTransportNotification) => {
    const now = Date.now();
    const cycleId = "abababab-abab-4bab-8bab-abababababab";
    const authorizedCycle = { cycleId, purpose: "Transport", status: "Active", startedAt: new Date(now - 20_000).toISOString(),
      deadlineAt: new Date(now + 100_000).toISOString(), passiveDeadlineAt: new Date(now - 1_000).toISOString(),
      replacementDeadlineAt: new Date(now + 30_000).toISOString(), replacementUsed: true, replacementEligible: false,
      participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: "Creator" };
    const actorId = role === "Creator" ? participantId : joinerId;
    const initial = status({ status: role === "Creator" ? "WaitingForPeer" : "AwaitingApproval", role, participantId: actorId,
      permission: role === "Creator" ? "Approved" : "Pending", revision: 1,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } });
    let authoritative = initial;
    let realtime!: RealtimeOptionsForTest;
    const makeStatus = (overrides: Record<string, unknown>) => status({ role, participantId: actorId, ...overrides });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions" && role === "Creator") return json(created, 201);
      if (url === "/api/sessions/join" && role === "Joiner") return json({ sessionId, participantId: actorId, credential: joinerCredential,
        status: "AwaitingApproval", permission: "Pending" });
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = makeStatus({ status: "Connected", permission: "Approved", revision: 4,
          transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (init?.method === "GET") return json(authoritative);
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => { realtime = options as RealtimeOptionsForTest; await realtime.getFreshTicket(); return { connected: true }; });
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => {
      expect(role === "Creator" ? await result.current.create() : await result.current.join("001234")).toBe(true);
    });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = makeStatus({ status: "Connecting", permission: "Approved", revision: 2,
      transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));

    authoritative = makeStatus({ status: "Connected", permission: "Approved", revision: 8,
      transport: { status: "Negotiating", negotiationEpoch: "2", readinessGeneration: "3", participantReady: false }, recovery: authorizedCycle });
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    if (hasPendingInterruption) act(() => webRtcMock.interrupt[0]?.("connection_failed"));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      if (hasTransportNotification) realtime.onNotification({ event: "TransportStateChanged", sessionId, state: "Negotiating", revision: 8,
        negotiationEpoch: "2", readinessGeneration: "3", authorizedNegotiationInitiator: "Creator" });
    });
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(2));
    visibility.mockRestore();

    expect(webRtcMock.lifecycle.filter((event) => event === "dispose:1")).toHaveLength(1);
    expect(webRtcMock.lifecycle.filter((event) => event === "create:2:Creator" || event === "create:2:Joiner")).toHaveLength(1);
    expect(webRtcMock.options[1]?.identity).toMatchObject({ role, peerGeneration: 2, negotiationEpoch: "2", readinessGeneration: "3" });
    expect(webRtcMock.lifecycle).toContain("start-replacement:2");
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).toHaveBeenCalledOnce();
    expect(result.current.state.session?.status).toBe("Connected");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    act(() => { webRtcMock.interrupt[0]?.("connection_failed"); webRtcMock.activateReadiness[0]?.(true); });
    expect(webRtcMock.controllers).toHaveLength(2);
    expect(webRtcMock.lifecycle.filter((event) => event === "dispose:1")).toHaveLength(1);
  });

  it("adopts a replacement already authorized before foreground reconciliation rebases peerless identity", async () => {
    const now = Date.now();
    const cycleId = "abababab-abab-4bab-8bab-abababababab";
    const exhausted = { cycleId, purpose: "Transport", status: "Exhausted", startedAt: new Date(now - 30_000).toISOString(),
      deadlineAt: new Date(now).toISOString(), passiveDeadlineAt: new Date(now - 1_000).toISOString(), replacementDeadlineAt: null,
      replacementUsed: false, replacementEligible: false, participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: false,
      authorizedNegotiationInitiator: "Creator" };
    const authorized = { ...exhausted, status: "Active", deadlineAt: new Date(now + 90_000).toISOString(),
      replacementDeadlineAt: new Date(now + 30_000).toISOString(), replacementUsed: true, authorizedNegotiationInitiator: "Creator" };
    let authoritative = status({ status: "WaitingForPeer", revision: 1,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false } });
    let realtime!: RealtimeOptionsForTest;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4,
          transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (init?.method === "GET") return json(authoritative);
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => { realtime = options as RealtimeOptionsForTest; await realtime.getFreshTicket(); return { connected: true }; });
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2,
      transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));

    authoritative = status({ status: "Connected", revision: 5,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false }, recovery: exhausted });
    act(() => webRtcMock.interrupt[0]?.("connection_failed"));
    await waitFor(() => expect((webRtcMock.controllers[0] as { isDisposed: boolean }).isDisposed).toBe(true));
    expect(result.current.state.session?.status).toBe("Connected");

    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    authoritative = status({ status: "Connected", revision: 8,
      transport: { status: "Negotiating", negotiationEpoch: "2", readinessGeneration: "3", participantReady: false }, recovery: authorized });
    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(2));
    visibility.mockRestore();

    expect(webRtcMock.options[1]?.identity).toMatchObject({ peerGeneration: 2, negotiationEpoch: "2", readinessGeneration: "3" });
    expect(webRtcMock.lifecycle.filter((event) => event === "dispose:1")).toHaveLength(1);
    expect(webRtcMock.lifecycle.filter((event) => event === "start-replacement:2")).toHaveLength(1);
    expect(result.current.state.session?.status).toBe("Connected");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
  });

  it("does not recover after failed foreground reconciliation and permits a later explicit fresh retry", async () => {
    let authoritative = status({ status: "WaitingForPeer", revision: 1,
      transport: { status: "Unavailable", negotiationEpoch: "0", readinessGeneration: "0", participantReady: false }, recovery: null });
    let realtime!: RealtimeOptionsForTest;
    let failNextStatusRead = false;
    let recoveryCommands = 0;
    let statusReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4,
          transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (url.endsWith("/recovery") && init?.method === "POST") {
        recoveryCommands += 1;
        return new Response(null, { status: 409 });
      }
      if (init?.method === "GET") {
        statusReads += 1;
        if (failNextStatusRead) { failNextStatusRead = false; throw new Error("synthetic status read failure"); }
        return json(authoritative);
      }
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => {
      realtime = options as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2,
      transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritative = status({ status: "Connected", revision: 4,
      transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 4 }));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));

    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    failNextStatusRead = true;
    visibility.mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(result.current.state.statusRead).toBe("failed"));
    expect(recoveryCommands).toBe(0);
    expect(result.current.state.session?.status).toBe("Connected");

    const readsBeforeExplicitRetry = statusReads;
    let retried = false;
    await act(async () => { retried = await (result.current.retryConnection?.() ?? Promise.resolve(false)); });
    expect(retried).toBe(true);
    expect(statusReads).toBe(readsBeforeExplicitRetry + 1);
    expect(recoveryCommands).toBe(0);
    visibility.mockRestore();
  });

  it("retires an exhausted peer on foreground, then uses one eligible retry and coalesces explicit Retry", async () => {
    const documentAdd = vi.spyOn(document, "addEventListener");
    const documentRemove = vi.spyOn(document, "removeEventListener");
    const windowAdd = vi.spyOn(window, "addEventListener");
    const windowRemove = vi.spyOn(window, "removeEventListener");
    const now = Date.now();
    const cycleId = "abababab-abab-4bab-8bab-abababababab";
    const cycle = { cycleId, purpose: "Transport", status: "Active", startedAt: new Date(now - 40_000).toISOString(),
      deadlineAt: new Date(now + 80_000).toISOString(), passiveDeadlineAt: new Date(now - 10_000).toISOString(), replacementDeadlineAt: null,
      replacementUsed: false, replacementEligible: true, participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true,
      authorizedNegotiationInitiator: "Creator" };
    const exhaustedCycle = { ...cycle, status: "Exhausted" };
    const retryCycle = { ...cycle, cycleId: "cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd" };
    const authorizedCycle = { ...cycle, replacementUsed: true, replacementEligible: false,
      replacementDeadlineAt: new Date(now + 30_000).toISOString() };
    let authoritative = status({ status: "WaitingForPeer", revision: 1 });
    let realtime!: RealtimeOptionsForTest;
    let replacementRequests = 0;
    let transportStarts = 0;
    let holdForegroundSnapshot = false;
    const foregroundSnapshot = deferred<Response>();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (url.endsWith("/recovery") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; operation: string };
        if (request.operation === "startTransport") {
          transportStarts += 1;
          authoritative = status({ status: "Connected", revision: 6,
            transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false }, recovery: retryCycle });
          return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 6, transport: authoritative.transport,
            recovery: retryCycle, replay: false });
        }
        expect(request.operation).toBe("requestReplacementNegotiation");
        replacementRequests += 1;
        const authorized = { ...authorizedCycle, cycleId: retryCycle.cycleId };
        authoritative = status({ status: "Connected", revision: 7,
          transport: { status: "Negotiating", negotiationEpoch: "2", readinessGeneration: "3", participantReady: false }, recovery: authorized });
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 7, transport: authoritative.transport,
          recovery: authorized, replay: false });
      }
      if (url.endsWith("/recovery/readiness") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; report: string };
        expect(request.report).toBe("participantReady");
        const completed = { ...authorizedCycle, cycleId: retryCycle.cycleId, status: "Completed" };
        authoritative = status({ status: "Connected", revision: 8,
          transport: { status: "Ready", negotiationEpoch: "2", readinessGeneration: "3", participantReady: true }, recovery: completed });
        return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 8, transport: authoritative.transport,
          recovery: completed, replay: false });
      }
      if (init?.method === "GET") {
        if (holdForegroundSnapshot) { holdForegroundSnapshot = false; return foregroundSnapshot.promise; }
        return json(authoritative);
      }
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => { realtime = options as RealtimeOptionsForTest; await realtime.getFreshTicket(); return { connected: true }; });
    const { result, unmount } = renderHook(() => useSession(), { wrapper: strictWrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 4 }));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    const pickerOwner = result.current.beginFileSelection?.();
    expect(pickerOwner).toMatchObject({ sessionId, participantId, generation: result.current.state.generation });

    const statusReadsBeforeForeground = fetchMock.mock.calls.filter(([url, init]) => init?.method === "GET" && String(url).endsWith(`/api/sessions/${sessionId}`)).length;
    holdForegroundSnapshot = true;
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("pageshow"));
    window.dispatchEvent(new Event("pageshow"));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => init?.method === "GET" && String(url).endsWith(`/api/sessions/${sessionId}`)).length)
      .toBe(statusReadsBeforeForeground + 1));
    expect(transportStarts).toBe(0);
    expect(replacementRequests).toBe(0);
    foregroundSnapshot.resolve(json(authoritative));
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => init?.method === "GET" && String(url).endsWith(`/api/sessions/${sessionId}`)).length)
      .toBe(statusReadsBeforeForeground + 2));
    expect(realtimeMock.reconcileReplacementPeerReadiness).toHaveBeenCalledTimes(3);
    expect(webRtcMock.controllers).toHaveLength(1);
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const statusReadsBeforeHidden = fetchMock.mock.calls.filter(([url, init]) => init?.method === "GET" && String(url).endsWith(`/api/sessions/${sessionId}`)).length;
    document.dispatchEvent(new Event("visibilitychange"));
    expect(fetchMock.mock.calls.filter(([url, init]) => init?.method === "GET" && String(url).endsWith(`/api/sessions/${sessionId}`)).length)
      .toBe(statusReadsBeforeHidden);
    visibility.mockRestore();
    window.dispatchEvent(new Event("pagehide"));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    expect(result.current.state.session?.status).toBe("Connected");

    authoritative = status({ status: "Connected", revision: 5,
      transport: { status: "Unavailable", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false },
      recovery: exhaustedCycle, recoveryRetryEligible: false });
    act(() => window.dispatchEvent(new Event("pageshow")));
    await waitFor(() => expect((webRtcMock.controllers[0] as { isDisposed: boolean }).isDisposed).toBe(true));
    expect(result.current.state.webRtc).toBe("temporarily_interrupted");
    expect(result.current.state.session?.status).toBe("Connected");
    expect(replacementRequests).toBe(0);
    expect(transportStarts).toBe(0);
    expect(webRtcMock.lifecycle.filter((event) => event === "dispose:1")).toHaveLength(1);
    let preparedAfterExhaustion: ReturnType<NonNullable<typeof result.current.addFilesToQueue>> | undefined;
    act(() => { preparedAfterExhaustion = result.current.addFilesToQueue?.([new File(["offline"], "after-exhaustion.bin")], pickerOwner ?? null); });
    expect(preparedAfterExhaustion?.kind).toBe("added");

    let firstRetry = false;
    let secondRetry = false;
    authoritative = { ...authoritative, recoveryRetryEligible: true };
    act(() => window.dispatchEvent(new Event("blur")));
    act(() => window.dispatchEvent(new Event("pageshow")));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(2));
    expect(transportStarts).toBe(1);
    expect(replacementRequests).toBe(1);
    await act(async () => {
      const first = result.current.retryConnection?.() ?? Promise.resolve(false);
      const second = result.current.retryConnection?.() ?? Promise.resolve(false);
      [firstRetry, secondRetry] = await Promise.all([first, second]);
    });
    expect(firstRetry).toBe(true);
    expect(secondRetry).toBe(true);
    expect(transportStarts).toBe(1);
    expect(replacementRequests).toBe(1);
    expect(webRtcMock.lifecycle).toContain("start-replacement:2");
    expect(webRtcMock.options[1]?.identity).toMatchObject({ peerGeneration: 2, negotiationEpoch: "2", readinessGeneration: "3" });
    act(() => webRtcMock.activateReadiness[1]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));
    let preparedAfterReplacement: ReturnType<NonNullable<typeof result.current.addFilesToQueue>> | undefined;
    act(() => { preparedAfterReplacement = result.current.addFilesToQueue?.([new File(["replacement"], "after-replacement.bin")], pickerOwner ?? null); });
    expect(preparedAfterReplacement?.kind).toBe("added");
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith("/recovery/readiness") && init?.method === "POST" &&
      JSON.parse(String(init.body)).report === "participantReady")).toBe(true);
    expect(result.current.state.session?.status).toBe("Connected");
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/close"))).toBe(false);
    unmount();
    expect(documentAdd.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
    expect(documentRemove.mock.calls.filter(([type]) => type === "visibilitychange")).toHaveLength(1);
    expect(windowAdd.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
    expect(windowRemove.mock.calls.filter(([type]) => type === "pageshow")).toHaveLength(1);
    expect(windowAdd.mock.calls.filter(([type]) => type === "focus")).toHaveLength(1);
    expect(windowRemove.mock.calls.filter(([type]) => type === "focus")).toHaveLength(1);
  });

  it("reports transport loss into the active SignalROnly cycle without starting a second cycle", async () => {
    const signalCycleId = "99999999-9999-4999-8999-999999999999";
    const now = Date.now();
    const signalCycle = { cycleId: signalCycleId, purpose: "SignalROnly", status: "Active", startedAt: new Date(now - 1_000).toISOString(),
      deadlineAt: new Date(now + 119_000).toISOString(), passiveDeadlineAt: new Date(now + 30_000).toISOString(), replacementDeadlineAt: null,
      replacementUsed: false, replacementEligible: false, participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true,
      authorizedNegotiationInitiator: null };
    const transportCycle = { ...signalCycle, purpose: "Transport" };
    let authoritative = status({ status: "WaitingForPeer", revision: 1 });
    let realtime!: RealtimeOptionsForTest;
    let transportStarts = 0;
    let transportLossReports = 0;
    let transportLossRequest: { requestId: string; report: string; recoveryCycleId: string } | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) {
        authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
        return json(authoritative);
      }
      if (url.endsWith("/recovery") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; operation: string };
        if (request.operation === "startTransport") {
          transportStarts += 1;
          return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 7,
            transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery: transportCycle, replay: false });
        }
      }
      if (url.endsWith("/recovery/readiness") && init?.method === "POST") {
        const request = JSON.parse(String(init.body)) as { requestId: string; report: string; recoveryCycleId: string };
        if (request.report === "transportLost") {
          transportLossReports += 1;
          transportLossRequest = request;
          authoritative = status({ status: "Connected", revision: 8, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "2", participantReady: false }, recovery: transportCycle });
          return json({ requestId: request.requestId, sessionId, status: "Connected", revision: 8, transport: authoritative.transport, recovery: transportCycle, replay: false });
        }
      }
      if (init?.method === "GET") return json(authoritative);
      return json(authoritative);
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (options) => { realtime = options as RealtimeOptionsForTest; await realtime.getFreshTicket(); return { connected: true }; });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritative = status({ status: "Connecting", revision: 2, transport: { status: "Negotiating", negotiationEpoch: "1", readinessGeneration: "1", participantReady: false } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(result.current.state.webRtc).toBe("awaiting_peer_confirmation"));
    authoritative = status({ status: "Connected", revision: 4, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true } });
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connected", revision: 4 }));
    await waitFor(() => expect(result.current.state.webRtc).toBe("connected"));

    authoritative = status({ status: "Connected", revision: 5, transport: { status: "Ready", negotiationEpoch: "1", readinessGeneration: "1", participantReady: true }, recovery: signalCycle });
    act(() => { webRtcMock.activateReadiness[0]?.(false); webRtcMock.interrupt[0]?.("connection_failed"); });
    await waitFor(() => expect(transportLossReports).toBe(1));
    expect(transportLossRequest).toMatchObject({ report: "transportLost", recoveryCycleId: signalCycleId });
    expect(transportStarts).toBe(0);
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/recovery") && init?.method === "POST")).toHaveLength(0);
    expect((webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> }).dispose).not.toHaveBeenCalled();
    expect(result.current.state.session?.status).toBe("Connected");
  });

  it("reconciles an ambiguous readiness report once and closes instead of retrying", async () => {
    let authoritativeStatus: "WaitingForPeer" | "Connecting" = "WaitingForPeer";
    let revision = 1;
    let realtime!: RealtimeOptionsForTest;
    let statusReads = 0;
    let reports = 0;
    let closes = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) { reports += 1; throw new TypeError("network"); }
      if (url.endsWith("/close")) { closes += 1; return json(status({ status: "Closed", revision: 4 })); }
      if (init?.method === "GET") { statusReads += 1; return json(status({ status: authoritativeStatus, revision })); }
      return json(status({ status: authoritativeStatus, revision }));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtime = rawOptions as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritativeStatus = "Connecting";
    revision = 2;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision }));
    await waitFor(() => expect(webRtcMock.options.length).toBe(1));
    await act(async () => { webRtcMock.activateReadiness[0]?.(true); });
    await waitFor(() => expect(closes).toBe(1));
    expect(reports).toBe(1);
    expect(statusReads).toBe(4); // Bootstrap, SignalR startup reconciliation, Connecting reconciliation, one ambiguous-outcome read.
    await waitFor(() => expect(result.current.state.session?.terminalStatus).toBe("Closed"));
    expect(result.current.state.outcome).toBe("session_closed");
  });

  it("aborts an in-flight readiness report when the DataChannel closes and still attempts session closure", async () => {
    let authoritativeStatus: "WaitingForPeer" | "Connecting" = "WaitingForPeer";
    let revision = 1;
    let realtime!: RealtimeOptionsForTest;
    const reportSignals: AbortSignal[] = [];
    let closes = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/connected")) return new Promise<Response>((_resolve, reject) => {
        if (init?.signal) reportSignals.push(init.signal);
        init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
      });
      if (url.endsWith("/close")) { closes += 1; return json(status({ status: "Closed", revision: 4 })); }
      if (init?.method === "GET") return json(status({ status: authoritativeStatus, revision }));
      return json(status({ status: authoritativeStatus, revision }));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtime = rawOptions as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritativeStatus = "Connecting";
    revision = 2;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision }));
    await waitFor(() => expect(webRtcMock.options.length).toBe(1));
    act(() => webRtcMock.activateReadiness[0]?.(true));
    await waitFor(() => expect(reportSignals).toHaveLength(1));
    act(() => webRtcMock.setChannelStatus[0]?.("closed"));
    await waitFor(() => expect(closes).toBe(1));
    expect(reportSignals[0]?.aborted).toBe(true);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/connected"))).toHaveLength(1);
  });

  it("disposes local peer resources before explicit closure and keeps a sanitized reset path if closure fails", async () => {
    let realtime!: RealtimeOptionsForTest;
    let localPeerDisposed = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/close")) {
        expect(localPeerDisposed).toBe(true);
        return json({ code: "internal_error", detail: "must not be rendered" }, 503);
      }
      if (init?.method === "GET") return json(status({ status: "Connecting", revision: 2 }));
      return json(status());
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtime = rawOptions as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    const controller = webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> };
    controller.dispose.mockImplementation(() => { localPeerDisposed = true; });

    await act(async () => { expect(await result.current.close()).toBe(false); });
    expect(controller.dispose).toHaveBeenCalledOnce();
    expect(result.current.state.webRtc).toBe("terminated");
    expect(result.current.state.error).toBe("service_unavailable");
    expect(JSON.stringify(result.current.state)).not.toContain("must not be rendered");
  });

  it("withdraws healthy peer state when SignalR loss disposes the owned controller and closure is unavailable", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/close")) throw new TypeError("network");
      return json(status({ status: "Connecting", revision: 2 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      const options = rawOptions as RealtimeOptionsForTest;
      await options.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const realtime = realtimeMock.options.at(-1) as RealtimeOptionsForTest;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(webRtcMock.controllers).toHaveLength(1));
    const controller = webRtcMock.controllers[0] as { dispose: ReturnType<typeof vi.fn> };

    act(() => realtime.onClosed());
    await waitFor(() => expect(result.current.state.webRtc).toBe("failed"));
    expect(result.current.state.signalR).toBe("disconnected");
    expect(controller.dispose).toHaveBeenCalledOnce();
    expect(realtimeMock.start).toHaveBeenCalledOnce();
  });

  it("disposes peer ownership on a terminal notification without issuing a redundant close", async () => {
    let authoritativeStatus: "WaitingForPeer" | "Connecting" = "WaitingForPeer";
    let revision = 1;
    let realtime!: RealtimeOptionsForTest;
    let closes = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (url.endsWith("/close")) { closes += 1; return json(status({ status: "Closed", revision: 4 })); }
      if (init?.method === "GET") return json(status({ status: authoritativeStatus, revision }));
      return json(status({ status: authoritativeStatus, revision }));
    }));
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtime = rawOptions as RealtimeOptionsForTest;
      await realtime.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    authoritativeStatus = "Connecting";
    revision = 2;
    act(() => realtime.onNotification({ event: "SessionStateChanged", sessionId, state: "Connecting", revision }));
    await waitFor(() => expect(webRtcMock.options.length).toBe(1));
    act(() => realtime.onNotification({ event: "SessionTerminated", sessionId, state: "Closed", revision: 3 }));
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.webRtc).toBe("not_started");
    await Promise.resolve();
    expect(closes).toBe(0);
  });

  it("never writes credentials or other session secrets to browser storage", async () => {
    const localWrite = vi.spyOn(Storage.prototype, "setItem");
    const storageRead = vi.spyOn(Storage.prototype, "getItem");
    const storageKey = vi.spyOn(Storage.prototype, "key");
    const indexedDbOpen = typeof indexedDB === "undefined" ? null : vi.spyOn(indexedDB, "open");
    const ticketMarker = "T".repeat(43);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/sessions") return json(created, 201);
      if (url.endsWith("/connection-ticket")) return json({ ticket: ticketMarker, expiresAt: "2030-01-01T00:00:30Z" });
      return json(status());
    });
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      await (rawOptions as RealtimeOptionsForTest).getFreshTicket();
      return { connected: false, failure: "connection_failed" };
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.create(); });
    expect(localWrite).not.toHaveBeenCalled();
    expect(storageRead).not.toHaveBeenCalled();
    expect(storageKey).not.toHaveBeenCalled();
    if (indexedDbOpen) expect(indexedDbOpen).not.toHaveBeenCalled();
    expect(result.current.state).not.toHaveProperty("credential");
    expect(result.current.state).not.toHaveProperty("ticket");
    const serializedState = JSON.stringify(result.current.state);
    const credentialMarker = credential;
    const containsSecret = (value: unknown) => JSON.stringify(value).includes(credentialMarker) || JSON.stringify(value).includes(ticketMarker);
    expect(containsSecret({ credential: credentialMarker })).toBe(true);
    expect(containsSecret({ ticket: ticketMarker })).toBe(true);
    expect(serializedState).not.toContain(credentialMarker);
    expect(serializedState).not.toContain(ticketMarker);
    expect(serializedState).not.toContain("sessionStorage");
    expect(serializedState).not.toContain("localStorage");
    expect(result.current.state.session).toMatchObject({ pairingCode: "001234" });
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

  it("retains one early offer for ten seconds and delivers it once to the matching session consumer", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    let approved = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sessions/join") return json(joinResponse);
      if (String(input).endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      return json({ ...status({ role: "Joiner", permission: approved ? "Approved" : "Pending", status: approved ? "Connecting" : "AwaitingApproval", revision: approved ? 2 : 1 }), participantId: joinerId });
    }));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { expect(await result.current.join("001234")).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const outgoing = { sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" };
    await act(async () => { await result.current.sendSignalingOffer?.(outgoing); });
    expect(realtimeMock.sendOffer).not.toHaveBeenCalled();
    const offer: SessionSignalingEvent = { event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\r\n" };
    const ice: SessionSignalingEvent = { event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
    act(() => realtimeOptions.onSignaling?.(ice));
    act(() => realtimeOptions.onSignaling?.(ice));
    act(() => realtimeOptions.onSignaling?.(offer));
    expect(result.current.state.session?.status).toBe("AwaitingApproval");
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    let unsubscribe!: () => void;
    act(() => { unsubscribe = result.current.subscribeSignaling!({ onEvent, onFailure }); });
    expect(onEvent).not.toHaveBeenCalled();
    approved = true;
    act(() => realtimeOptions.onNotification({ event: "PairingApproved", sessionId, participantId: joinerId, state: "Connecting", revision: 2 }));
    await waitFor(() => expect(result.current.state.session?.status).toBe("Connecting"));
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent.mock.calls.map(([event]) => event.event)).toEqual(["OfferReceived", "IceCandidateReceived"]);
    expect(onEvent).toHaveBeenNthCalledWith(1, offer);
    expect(onEvent).toHaveBeenNthCalledWith(2, ice);
    expect(onFailure).not.toHaveBeenCalled();
    act(() => unsubscribe());
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("reports an early-offer handoff expiry without retaining or delivering the offer", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    vi.useFakeTimers();
    const offer: SessionSignalingEvent = { event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" };
    act(() => realtimeOptions.onSignaling?.(offer));
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    act(() => realtimeOptions.onSignaling?.(offer));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(onFailure).toHaveBeenCalledWith("early_offer_expired");
  });

  it("fails a conflicting early offer without overwriting the first offer", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
    act(() => realtimeOptions.onSignaling?.({ event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" }));
    act(() => realtimeOptions.onSignaling?.({ event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\r\na=conflict\r\n" }));
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("early_offer_conflict");
  });

  it("reports early ICE count overflow even when no consumer has subscribed yet", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    for (let index = 1; index <= 17; index += 1) {
      act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
        senderParticipantId: participantId, candidate: `candidate:${index} 1 UDP 2122260223 192.0.2.1 5000 typ host`, sdpMid: "0", sdpMLineIndex: 0 }));
    }
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("early_signaling_overflow");
  });

  it("enforces the provider handoff UTF-8 byte cap before retaining the overflowing candidate", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    for (let index = 1; index <= 16; index += 1) {
      const prefix = `candidate:${index} 1 UDP 2122260223 192.0.2.1 5000 typ host x `;
      const candidate = `${prefix}${"a".repeat(2_040 - prefix.length)}`;
      act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
        senderParticipantId: participantId, candidate, sdpMid: "0", sdpMLineIndex: 0 }));
    }
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("early_signaling_overflow");
  });

  it("keeps early ICE retention fixed from the first candidate despite duplicates", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    vi.useFakeTimers();
    const candidate: SessionSignalingEvent = { event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 };
    act(() => realtimeOptions.onSignaling?.(candidate));
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    act(() => realtimeOptions.onSignaling?.(candidate));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("early_signaling_expired");
  });

  it("rejects candidate identity conflicts in the early provider handoff", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => String(input) === "/api/sessions/join"
      ? json(joinResponse)
      : String(input).endsWith("/connection-ticket")
        ? json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" })
        : json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId })));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
    act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: "77777777-7777-4777-8777-777777777777", negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).toHaveBeenCalledWith("early_signaling_conflict");
  });

  it("clears the early-offer handoff when the session generation is reset", async () => {
    const joinResponse = { sessionId, participantId: joinerId, credential: joinerCredential, status: "AwaitingApproval", permission: "Pending" };
    let creatingReplacement = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/sessions") return json(created, 201);
      if (String(input) === "/api/sessions/join") return json(joinResponse);
      if (String(input).endsWith("/connection-ticket")) return json({ ticket: "T".repeat(43), expiresAt: "2030-01-01T00:00:30Z" });
      if (creatingReplacement) return json(status());
      return json({ ...status({ role: "Joiner", permission: "Pending", status: "AwaitingApproval", revision: 1 }), participantId: joinerId });
    }));
    let realtimeOptions!: RealtimeOptionsForTest;
    realtimeMock.start.mockImplementation(async (rawOptions) => {
      realtimeOptions = rawOptions as RealtimeOptionsForTest;
      await realtimeOptions.getFreshTicket();
      return { connected: true };
    });
    const { result } = renderHook(() => useSession(), { wrapper });
    await act(async () => { await result.current.join("001234"); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    act(() => realtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:1 1 UDP 2122260223 192.0.2.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
    act(() => realtimeOptions.onSignaling?.({ event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" }));
    const oldRealtimeOptions = realtimeOptions;
    act(() => result.current.reset());
    expect(result.current.state.session).toBeNull();
    expect(result.current.state).not.toHaveProperty("signalingBuffer");
    creatingReplacement = true;
    await act(async () => { expect(await result.current.create()).toBe(true); });
    await waitFor(() => expect(result.current.state.signalR).toBe("transport_connected"));
    const onEvent = vi.fn();
    const onFailure = vi.fn();
    act(() => result.current.subscribeSignaling!({ onEvent, onFailure }));
    act(() => oldRealtimeOptions.onSignaling?.({ event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" }));
    act(() => oldRealtimeOptions.onSignaling?.({ event: "IceCandidateReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1",
      senderParticipantId: participantId, candidate: "candidate:2 1 UDP 2122260223 192.0.2.2 5001 typ host", sdpMid: "0", sdpMLineIndex: 0 }));
    expect(onEvent).not.toHaveBeenCalled();
    expect(onFailure).not.toHaveBeenCalled();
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
