import { afterEach, describe, expect, it, vi } from "vitest";
import { HubConnectionBuilder, HubConnectionState, HttpTransportType, LogLevel, type HubConnection, type IHttpConnectionOptions } from "@microsoft/signalr";
import { createSignalRConnection, SessionRealtimeClient, SESSION_REALTIME_START_TIMEOUT_MS, SESSION_REALTIME_STOP_TIMEOUT_MS, SESSION_SIGNALING_INVOKE_TIMEOUT_MS, type RealtimeHubConnection, type RealtimeConnectionFactory } from "./sessionRealtimeClient";
import { parseSessionRealtimeNotification, type SessionRealtimeEventName } from "./sessionRealtimeContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const pendingId = "33333333-3333-4333-8333-333333333333";
const negotiationId = "44444444-4444-4444-8444-444444444444";
const credential = "C".repeat(43);

class FakeConnection implements RealtimeHubConnection {
  state = HubConnectionState.Disconnected;
  readonly handlers = new Map<string, (...args: unknown[]) => void>();
  readonly startMock = vi.fn<() => Promise<void>>();
  readonly stopMock = vi.fn<() => Promise<void>>();
  readonly invokeMock = vi.fn<(methodName: string, ...args: unknown[]) => Promise<unknown>>();
  readonly offMock = vi.fn<(name: string, handler?: (...args: unknown[]) => void) => void>();
  readonly onClose: Array<(error?: Error) => void> = [];
  readonly url: string;
  readonly options: IHttpConnectionOptions;

  constructor(url: string, options: IHttpConnectionOptions) {
    this.url = url;
    this.options = options;
    this.startMock.mockImplementation(async () => {
      this.state = HubConnectionState.Connecting;
      await this.options.accessTokenFactory?.();
      this.state = HubConnectionState.Connected;
    });
    this.stopMock.mockImplementation(async () => { this.state = HubConnectionState.Disconnected; });
    this.invokeMock.mockResolvedValue({ succeeded: true, errorCode: null });
  }

  on(name: string, handler: (...args: unknown[]) => void): void { this.handlers.set(name, handler); }
  off(name: string, handler?: (...args: unknown[]) => void): void {
    this.offMock(name, handler);
    if (!handler || this.handlers.get(name) === handler) this.handlers.delete(name);
  }
  onclose(callback: (error?: Error) => void): void { this.onClose.push(callback); }
  start(): Promise<void> { return this.startMock(); }
  stop(): Promise<void> { return this.stopMock(); }
  invoke<T = unknown>(methodName: string, ...args: unknown[]): Promise<T> { return this.invokeMock(methodName, ...args) as Promise<T>; }
  emit(name: string, ...args: unknown[]): void { this.handlers.get(name)?.(...args); }
  closeRemotely(): void { this.state = HubConnectionState.Disconnected; for (const callback of this.onClose) callback(); }
}

function factoryFor(connections: FakeConnection[], configure?: (connection: FakeConnection) => void): RealtimeConnectionFactory {
  return (url, options) => {
    const connection = new FakeConnection(url, options);
    configure?.(connection);
    connections.push(connection);
    return connection;
  };
}

function notification(event: SessionRealtimeEventName, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = { sessionId, revision: 4 };
  switch (event) {
    case "PairingRequested": return { ...base, pendingParticipantId: pendingId, ...overrides };
    case "PairingApproved": return { ...base, participantId, state: "Connecting", ...overrides };
    case "PairingRejected": return { ...base, participantId, reason: "creator_rejected", state: "WaitingForPeer", ...overrides };
    case "PairingWithdrawn": return { ...base, participantId, state: "WaitingForPeer", ...overrides };
    case "SessionStateChanged": return { ...base, state: "Connected", ...overrides };
    case "SessionTerminated": return { ...base, state: "Closed", ...overrides };
    default: return { ...base, state: "Connected", ...overrides };
  }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("session realtime notification contracts", () => {
  it.each([
    "PairingRequested", "PairingApproved", "PairingRejected", "PairingWithdrawn", "SessionStateChanged", "SessionTerminated",
  ] as const)("validates the documented %s contract and normalizes only known fields", (event) => {
    const result = parseSessionRealtimeNotification(event, { ...notification(event), secret: credential }, sessionId);
    expect(result?.event).toBe(event);
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(result).not.toHaveProperty("secret");
  });

  it.each([
    ["cross-session", { sessionId: "44444444-4444-4444-8444-444444444444" }],
    ["bad identifier", { sessionId: "not-a-guid" }],
    ["negative revision", { revision: -1 }],
    ["unsafe revision", { revision: Number.MAX_SAFE_INTEGER + 1 }],
    ["unknown state", { state: "Unconfirmed" }],
  ])("rejects malformed or unrelated notification (%s)", (_label, override) => {
    expect(parseSessionRealtimeNotification("SessionStateChanged", notification("SessionStateChanged", override), sessionId)).toBeNull();
  });

  it("accepts only documented pairing rejection reasons and terminal states", () => {
    expect(parseSessionRealtimeNotification("PairingRejected", notification("PairingRejected", { reason: "internal details" }), sessionId)).toBeNull();
    expect(parseSessionRealtimeNotification("SessionTerminated", notification("SessionTerminated", { state: "Connected" }), sessionId)).toBeNull();
  });
});

describe("SessionRealtimeClient", () => {
  it("returns a typed startup failure without exposing marker-bearing exception details", async () => {
    const connections: FakeConnection[] = [];
    const marker = `${credential}:synthetic-ticket-marker:synthetic-sdp-marker`;
    const rawError = new Error(marker);
    expect(rawError.message).toContain(credential);
    const client = new SessionRealtimeClient(factoryFor(connections, (connection) => {
      connection.startMock.mockRejectedValue(rawError);
    }));
    const result = await client.start({ sessionId, getFreshTicket: async () => "T".repeat(43), onNotification: vi.fn(), onClosed: vi.fn() });
    expect(result).toEqual({ connected: false, failure: "connection_failed" });
    expect(JSON.stringify(result)).not.toContain(credential);
    expect(JSON.stringify(result)).not.toContain("synthetic-ticket-marker");
    expect(JSON.stringify(result)).not.toContain("synthetic-sdp-marker");
    expect(connections[0]?.stopMock).toHaveBeenCalledOnce();
  });

  it("configures the official builder with silent logging and no reconnect configuration", () => {
    const connection = {} as HubConnection;
    const withUrl = vi.spyOn(HubConnectionBuilder.prototype, "withUrl").mockReturnThis();
    const configureLogging = vi.spyOn(HubConnectionBuilder.prototype, "configureLogging").mockReturnThis();
    const automaticReconnect = vi.spyOn(HubConnectionBuilder.prototype, "withAutomaticReconnect");
    const statefulReconnect = vi.spyOn(HubConnectionBuilder.prototype, "withStatefulReconnect");
    const build = vi.spyOn(HubConnectionBuilder.prototype, "build").mockReturnValue(connection);
    const options: IHttpConnectionOptions = { transport: HttpTransportType.WebSockets, skipNegotiation: true, accessTokenFactory: async () => "ticket" };
    expect(createSignalRConnection(`/hubs/session?sessionId=${sessionId}`, options)).toBe(connection);
    expect(withUrl).toHaveBeenCalledWith(`/hubs/session?sessionId=${sessionId}`, options);
    expect(configureLogging).toHaveBeenCalledWith(LogLevel.None);
    expect(automaticReconnect).not.toHaveBeenCalled();
    expect(statefulReconnect).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledOnce();
  });

  it("uses the same-origin hub, WebSockets only, skip negotiation, one fresh ticket, and handlers before start", async () => {
    const connections: FakeConnection[] = [];
    let handlersPresentAtStart = false;
    const client = new SessionRealtimeClient(factoryFor(connections, (connection) => {
      connection.startMock.mockImplementation(async () => {
        handlersPresentAtStart = ["PairingRequested", "PairingApproved", "PairingRejected", "PairingWithdrawn", "SessionStateChanged", "SessionTerminated", "TransferRequested", "TransferStateChanged", "TransferProgress", "OfferReceived", "AnswerReceived", "IceCandidateReceived", "ReplacementPeerReady"].every((name) => connection.handlers.has(name));
        await connection.options.accessTokenFactory?.();
        connection.state = HubConnectionState.Connected;
      });
    }));
    const ticketFactory = vi.fn(async () => "T".repeat(43));
    const resultPromise = client.start({ sessionId, getFreshTicket: ticketFactory, onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    const result = await resultPromise;
    expect(result).toEqual({ connected: true });
    expect(connection.url).toBe(`/hubs/session?sessionId=${sessionId}`);
    expect(connection.options.transport).toBe(HttpTransportType.WebSockets);
    expect(connection.options.skipNegotiation).toBe(true);
    expect(ticketFactory).toHaveBeenCalledTimes(1);
    expect(connection.url).not.toContain(credential);
    expect(handlersPresentAtStart).toBe(true);
  });

  it("confirms an authenticated recovery connection through the current Hub after startup", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn() });
    connections[0]!.invokeMock.mockResolvedValue(true);

    await expect(client.confirmRecoveryConnection()).resolves.toBe(true);

    expect(connections[0]!.invokeMock).toHaveBeenCalledOnce();
    expect(connections[0]!.invokeMock).toHaveBeenCalledWith("ConfirmRecoveryConnection");
  });

  it("rejects a false or stale server confirmation and does not invoke an obsolete connection", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn() });
    connections[0]!.invokeMock.mockResolvedValue(false);
    await expect(client.confirmRecoveryConnection()).resolves.toBe(false);
    expect(await client.stop()).toBe(true);
    await expect(client.confirmRecoveryConnection()).resolves.toBe(false);
    expect(connections[0]!.invokeMock).toHaveBeenCalledOnce();
  });

  it("waits for a matching counterpart notification and rechecks authoritative replacement readiness", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn(), generation: 7 });
    const connection = connections[0]!;
    connection.invokeMock.mockReset().mockResolvedValueOnce({ bothParticipantsReady: false, negotiationId: null })
      .mockResolvedValueOnce({ bothParticipantsReady: true, negotiationId });
    const request = { sessionId, recoveryCycleId: pendingId, negotiationEpoch: "2", readinessGeneration: "3", negotiationId };
    const waiting = client.waitForReplacementPeerReadiness(request, new Date(Date.now() + 60_000).toISOString(), { generation: 7 });
    await vi.waitFor(() => expect(connection.invokeMock).toHaveBeenCalledOnce());
    connection.emit("ReplacementPeerReady", { ...request, negotiationId, unrelated: "ignored" });
    await expect(waiting).resolves.toEqual({ ready: true, negotiationId });
    expect(connection.invokeMock).toHaveBeenNthCalledWith(1, "AnnounceReplacementPeerReady", request);
    expect(connection.invokeMock).toHaveBeenNthCalledWith(2, "AnnounceReplacementPeerReady", request);
  });

  it("reconciles a missed replacement readiness notification after foreground return", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn(), generation: 8 });
    const connection = connections[0]!;
    connection.invokeMock.mockReset().mockResolvedValueOnce({ bothParticipantsReady: false, negotiationId: null })
      .mockResolvedValueOnce({ bothParticipantsReady: true, negotiationId });
    const request = { sessionId, recoveryCycleId: pendingId, negotiationEpoch: "2", readinessGeneration: "3", negotiationId };
    const waiting = client.waitForReplacementPeerReadiness(request, new Date(Date.now() + 60_000).toISOString(), { generation: 8 });
    await vi.waitFor(() => expect(connection.invokeMock).toHaveBeenCalledOnce());
    client.reconcileReplacementPeerReadiness();
    await expect(waiting).resolves.toEqual({ ready: true, negotiationId });
    expect(connection.invokeMock).toHaveBeenCalledTimes(2);
  });

  it("uses only a bounded number of idempotent rendezvous reannouncements when notifications are lost", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn(), generation: 81 });
    const connection = connections[0]!;
    connection.invokeMock.mockReset().mockResolvedValue({ bothParticipantsReady: false, negotiationId: null });
    const request = { sessionId, recoveryCycleId: pendingId, negotiationEpoch: "2", readinessGeneration: "3", negotiationId };
    const waiting = client.waitForReplacementPeerReadiness(request, new Date(Date.now() + 20_000).toISOString(), { generation: 81 });
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.invokeMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(connection.invokeMock).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(waiting).resolves.toEqual({ ready: false });
    expect(connection.invokeMock).toHaveBeenCalledTimes(4);
    await client.stop();
  });

  it("rejects stale readiness notices and cancels an outstanding rendezvous with its owner", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "recovery-ticket", onNotification: vi.fn(), onClosed: vi.fn(), generation: 9 });
    const connection = connections[0]!;
    connection.invokeMock.mockReset().mockResolvedValue({ bothParticipantsReady: false, negotiationId: null });
    const controller = new AbortController();
    const request = { sessionId, recoveryCycleId: pendingId, negotiationEpoch: "2", readinessGeneration: "3", negotiationId: null };
    const waiting = client.waitForReplacementPeerReadiness(request, new Date(Date.now() + 60_000).toISOString(),
      { generation: 9, signal: controller.signal });
    await vi.waitFor(() => expect(connection.invokeMock).toHaveBeenCalledOnce());
    connection.emit("ReplacementPeerReady", { ...request, negotiationId, readinessGeneration: "4" });
    await Promise.resolve();
    expect(connection.invokeMock).toHaveBeenCalledOnce();
    controller.abort();
    await expect(waiting).resolves.toEqual({ ready: false });
  });

  it("prevents duplicate starts and rejects repeated token-factory use instead of reusing a ticket", async () => {
    const connections: FakeConnection[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = new SessionRealtimeClient(factoryFor(connections, (connection) => {
      connection.startMock.mockImplementation(async () => { await connection.options.accessTokenFactory?.(); await gate; });
    }));
    const ticketFactory = vi.fn(async () => "T".repeat(43));
    const options = { sessionId, getFreshTicket: ticketFactory, onNotification: () => undefined, onClosed: () => undefined };
    const first = client.start(options);
    const second = client.start(options);
    expect(second).toBe(first);
    const connection = connections[0]!;
    // The first attempt's token factory is guarded even if the transport calls it again.
    await vi.waitFor(() => expect(ticketFactory).toHaveBeenCalledTimes(1));
    await expect(connection.options.accessTokenFactory?.()).rejects.toThrow("fresh connection ticket");
    release();
    await expect(first).resolves.toEqual({ connected: true });
    expect(ticketFactory).toHaveBeenCalledTimes(1);
  });

  it("registers safe event delivery and removes notification handlers during stop", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const received: unknown[] = [];
    const signalingReceived: unknown[] = [];
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: (event) => received.push(event),
      onSignaling: (event) => signalingReceived.push(event), onClosed: () => undefined });
    const connection = connections[0]!;
    connection.emit("SessionStateChanged", notification("SessionStateChanged"));
    connection.emit("OfferReceived", { sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" });
    connection.emit("SessionStateChanged", notification("SessionStateChanged", { sessionId: "44444444-4444-4444-8444-444444444444" }));
    connection.emit("PairingRequested", notification("PairingRequested"), {});
    expect(received).toHaveLength(1);
    expect(signalingReceived).toHaveLength(1);
    const staleHandler = connection.handlers.get("SessionStateChanged")!;
    const staleSignalingHandler = connection.handlers.get("OfferReceived")!;
    expect(await client.stop()).toBe(true);
    expect(connection.handlers.size).toBe(0);
    expect(connection.offMock).toHaveBeenCalledTimes(14);
    await client.start({ sessionId, getFreshTicket: async () => "fresh-ticket", onNotification: (event) => received.push(event), onClosed: () => undefined });
    staleHandler(notification("SessionStateChanged", { revision: 9 }));
    staleSignalingHandler({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\n" });
    connection.emit("SessionStateChanged", notification("SessionStateChanged"));
    expect(received).toHaveLength(1);
    expect(signalingReceived).toHaveLength(1);
  });

  it("routes validated transfer events to the transfer reconciliation callback", async () => {
    const connections: FakeConnection[] = [];
    const onNotification = vi.fn(); const onTransferNotification = vi.fn();
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification, onTransferNotification, onClosed: () => undefined });
    const connection = connections[0]!;
    connection.emit("TransferRequested", { sessionId, transferId: pendingId, sessionRevision: 4, transferRevision: 1, kind: "File", declaredBytes: 0, fileName: "empty.bin" });
    connection.emit("TransferRequested", { sessionId, transferId: pendingId, sessionRevision: 4, transferRevision: 1, kind: 0, declaredBytes: 0, fileName: "empty.bin" });
    expect(onTransferNotification).toHaveBeenCalledOnce();
    expect(onTransferNotification.mock.calls[0]?.[0]).toMatchObject({ event: "TransferRequested", transferId: pendingId });
    expect(onNotification).not.toHaveBeenCalled();
    await client.stop();
  });

  it("forwards the complete backend transfer reason allowlist while rejecting unknown or malformed reasons", async () => {
    const reasonCodes = [
      "receiver_validation_failed", "byte_count_mismatch", "assembly_failed", "channel_interrupted",
      "local_transfer_failed", "completion_acknowledgement_missing", "receiver_rejected", "participant_cancelled",
      "consent_expired", "maximum_transfer_duration", "transfer_inactivity", "verification_timeout",
      "acknowledgement_timeout", "outcome_reconciliation_timeout", "session_terminated",
    ];
    const connections: FakeConnection[] = [];
    const onTransferNotification = vi.fn();
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: vi.fn(), onTransferNotification, onClosed: () => undefined });
    const connection = connections[0]!;
    for (const reasonCode of reasonCodes) {
      connection.emit("TransferStateChanged", {
        sessionId, transferId: pendingId, sessionRevision: 12, transferRevision: 3,
        state: reasonCode === "receiver_rejected" || reasonCode === "consent_expired" ? "Rejected" :
          reasonCode === "participant_cancelled" ? "Cancelled" : "Failed",
        reasonCode, receiverReportedSuccess: false, senderReportedSuccess: false,
        reconciliationRequired: false, coalescedTransitionCount: 0,
      });
    }
    connection.emit("TransferStateChanged", {
      sessionId, transferId: pendingId, sessionRevision: 12, transferRevision: 3, state: "Cancelled",
      reasonCode: "unrecognized_reason", receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    });
    connection.emit("TransferStateChanged", {
      sessionId, transferId: pendingId, sessionRevision: -1, transferRevision: 3, state: "Cancelled",
      reasonCode: "participant_cancelled", receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    });
    connection.emit("TransferStateChanged", {
      sessionId, transferId: pendingId, sessionRevision: 12, transferRevision: 3, state: "Cancelled",
      reasonCode: 42, receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    });
    connection.emit("TransferStateChanged", {
      sessionId, transferId: "not-a-guid", sessionRevision: 12, transferRevision: 3, state: "Cancelled",
      reasonCode: "participant_cancelled", receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    });
    connection.emit("TransferStateChanged", {
      sessionId, transferId: pendingId, sessionRevision: 12, transferRevision: 3, state: "Cancelled",
      reasonCode: null, receiverReportedSuccess: false, senderReportedSuccess: false,
      reconciliationRequired: false, coalescedTransitionCount: 0,
    });

    expect(onTransferNotification).toHaveBeenCalledTimes(reasonCodes.length + 1);
    expect(onTransferNotification.mock.calls.map(([event]) => event.event === "TransferStateChanged" ? event.reasonCode : "unexpected"))
      .toEqual([...reasonCodes, null]);
    await client.stop();
  });

  it("bounds startup, actively stops, and stops again if the obsolete start completes late", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    let finishStart!: () => void;
    const lateStart = new Promise<void>((resolve) => { finishStart = resolve; });
    const client = new SessionRealtimeClient(factoryFor(connections, (connection) => connection.startMock.mockImplementation(() => lateStart)));
    const pending = client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    await vi.advanceTimersByTimeAsync(SESSION_REALTIME_START_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(SESSION_REALTIME_STOP_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({ connected: false, failure: "connection_timeout" });
    expect(connection.stopMock).toHaveBeenCalledTimes(1);
    finishStart();
    await Promise.resolve();
    await Promise.resolve();
    expect(connection.stopMock).toHaveBeenCalledTimes(2);
    expect(await client.start({ sessionId, getFreshTicket: async () => "new-ticket", onNotification: () => undefined, onClosed: () => undefined })).toMatchObject({ connected: true });
    expect(connections).toHaveLength(2);
  });

  it("does not replace a connection while shutdown remains unresolved, then allows recovery", async () => {
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const old = connections[0]!;
    let finishStop!: () => void;
    old.stopMock.mockImplementation(() => new Promise<void>((resolve) => { finishStop = resolve; }));
    const shutdown = client.stop();
    await vi.advanceTimersByTimeAsync(SESSION_REALTIME_STOP_TIMEOUT_MS);
    await expect(shutdown).resolves.toBe(false);
    const recovery = client.start({ sessionId, getFreshTicket: async () => "fresh", onNotification: () => undefined, onClosed: () => undefined });
    await vi.advanceTimersByTimeAsync(SESSION_REALTIME_STOP_TIMEOUT_MS);
    await expect(recovery).resolves.toEqual({ connected: false, failure: "shutdown_timeout" });
    expect(connections).toHaveLength(1);
    finishStop();
    await Promise.resolve();
    await Promise.resolve();
    const recovered = await client.start({ sessionId, getFreshTicket: async () => "fresh", onNotification: () => undefined, onClosed: () => undefined });
    expect(recovered).toEqual({ connected: true });
    expect(connections).toHaveLength(2);
  });

  it("uses a fresh ticket and a new connection for explicit recovery after remote close", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const tickets = ["one", "two"];
    const getFreshTicket = vi.fn(async () => tickets.shift()!);
    const closed = vi.fn();
    const options = { sessionId, getFreshTicket, onNotification: () => undefined, onClosed: closed };
    await client.start(options);
    connections[0]!.closeRemotely();
    expect(closed).toHaveBeenCalledTimes(1);
    await expect(client.start(options)).resolves.toEqual({ connected: true });
    expect(connections).toHaveLength(2);
    expect(getFreshTicket).toHaveBeenCalledTimes(2);
  });

  it("maps ticket issuance errors to a safe failure category", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const result = await client.start({
      sessionId,
      getFreshTicket: async () => { throw new Error(credential); },
      onNotification: () => undefined,
      onClosed: () => undefined,
    });
    expect(result).toEqual({ connected: false, failure: "ticket_unavailable" });
    expect(JSON.stringify(result)).not.toContain(credential);
  });

  it("cancels ticket issuance on reset and exposes only safe result categories", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const controller = new AbortController();
    const pending = client.start({
      sessionId,
      getFreshTicket: () => new Promise<string>((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new Error(credential)), { once: true })),
      onNotification: () => undefined,
      onClosed: () => undefined,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).resolves.toEqual({ connected: false, failure: "cancelled" });
    expect(JSON.stringify(await pending)).not.toContain(credential);
  });

  it("does not automatically reconnect after unexpected close", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const closed = vi.fn();
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: closed });
    connections[0]!.closeRemotely();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(connections).toHaveLength(1);
  });

  it("invokes the exact signaling methods with normalized payloads and accepts only relay acceptance", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, generation: 7, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    const offer = { sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\r\n" };
    await expect(client.sendOffer(offer, { generation: 7 })).resolves.toEqual({ kind: "accepted" });
    expect(connection.invokeMock).toHaveBeenLastCalledWith("SendOffer", offer);
    await expect(client.sendAnswer({ ...offer }, { generation: 7 })).resolves.toEqual({ kind: "accepted" });
    expect(connection.invokeMock).toHaveBeenLastCalledWith("SendAnswer", offer);
    const candidate = { sessionId, negotiationId: pendingId, negotiationEpoch: "1", candidate: "", sdpMid: "0", sdpMLineIndex: null };
    await expect(client.sendIceCandidate(candidate, { generation: 7 })).resolves.toEqual({ kind: "accepted" });
    expect(connection.invokeMock).toHaveBeenLastCalledWith("SendIceCandidate", candidate);
  });

  it("rejects invalid local requests without sending and preserves only known backend error codes", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, generation: 1, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    await expect(client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "secret" }, { generation: 1 }))
      .resolves.toEqual({ kind: "failed", reason: "local_validation", ambiguous: false });
    expect(connection.invokeMock).not.toHaveBeenCalled();
    connection.invokeMock.mockResolvedValueOnce({ succeeded: false, errorCode: "signaling_rate_limited" });
    await expect(client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 1 }))
      .resolves.toEqual({ kind: "rejected", errorCode: "signaling_rate_limited" });
    connection.invokeMock.mockResolvedValueOnce({ succeeded: false, errorCode: "secret from server" });
    await expect(client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 1 }))
      .resolves.toEqual({ kind: "failed", reason: "malformed_result", ambiguous: true });
  });

  it("delivers validated signaling events before and after lifecycle events without exposing malformed or cross-session data", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    const notifications: unknown[] = [];
    const signaling: unknown[] = [];
    await client.start({ sessionId, generation: 2, getFreshTicket: async () => "ticket", onNotification: (event) => notifications.push(event), onSignaling: (event) => signaling.push(event), onClosed: () => undefined });
    const connection = connections[0]!;
    expect([...connection.handlers.keys()]).toContain("OfferReceived");
    connection.emit("OfferReceived", { sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\r\n" });
    connection.emit("OfferReceived", { sessionId: "44444444-4444-4444-8444-444444444444", negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, sdp: "v=0\r\n" });
    connection.emit("IceCandidateReceived", { sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId, candidate: "", sdpMid: null, sdpMLineIndex: null });
    connection.emit("SessionStateChanged", notification("SessionStateChanged"));
    expect(signaling).toHaveLength(1);
    expect(signaling[0]).toMatchObject({ event: "OfferReceived", sessionId, negotiationId: pendingId, negotiationEpoch: "1", senderParticipantId: participantId });
    expect(notifications).toHaveLength(1);
  });

  it("bounds invocation waiting, distinguishes cancellation, and ignores late completions without retry", async () => {
    expect(SESSION_SIGNALING_INVOKE_TIMEOUT_MS).toBe(10_000);
    vi.useFakeTimers();
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, generation: 3, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    let finish!: (value: unknown) => void;
    connection.invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const timed = client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 3, timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    await expect(timed).resolves.toEqual({ kind: "failed", reason: "timeout", ambiguous: true });
    expect(vi.getTimerCount()).toBe(0);
    finish({ succeeded: true, errorCode: null });
    await Promise.resolve();
    expect(connection.invokeMock).toHaveBeenCalledTimes(1);
    await expect(client.sendAnswer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 3 }))
      .resolves.toEqual({ kind: "failed", reason: "busy", ambiguous: true });
  });

  it("does not send when already cancelled and suppresses a late result from an obsolete generation", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, generation: 4, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    const cancelled = new AbortController();
    cancelled.abort();
    await expect(client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 4, signal: cancelled.signal }))
      .resolves.toEqual({ kind: "failed", reason: "cancelled", ambiguous: false });
    expect(connection.invokeMock).not.toHaveBeenCalled();
    let finish!: (value: unknown) => void;
    connection.invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const obsolete = client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 4 });
    await vi.waitFor(() => expect(connection.invokeMock).toHaveBeenCalledOnce());
    await client.stop();
    finish({ succeeded: true, errorCode: null });
    await expect(obsolete).resolves.toEqual({ kind: "failed", reason: "obsolete", ambiguous: true });
  });

  it("distinguishes a disconnected transport and cancellation after send begins", async () => {
    const connections: FakeConnection[] = [];
    const client = new SessionRealtimeClient(factoryFor(connections));
    await client.start({ sessionId, generation: 6, getFreshTicket: async () => "ticket", onNotification: () => undefined, onClosed: () => undefined });
    const connection = connections[0]!;
    connection.state = HubConnectionState.Disconnected;
    await expect(client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 6 }))
      .resolves.toEqual({ kind: "failed", reason: "disconnected", ambiguous: false });
    expect(connection.invokeMock).not.toHaveBeenCalled();
    connection.state = HubConnectionState.Connected;
    let rejectInvocation!: (reason?: unknown) => void;
    connection.invokeMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectInvocation = reject; }));
    const controller = new AbortController();
    const pending = client.sendOffer({ sessionId, negotiationId: pendingId, negotiationEpoch: "1", sdp: "v=0\n" }, { generation: 6, signal: controller.signal });
    await vi.waitFor(() => expect(connection.invokeMock).toHaveBeenCalledOnce());
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: "failed", reason: "cancelled", ambiguous: true });
    rejectInvocation(new Error("synthetic private transport detail"));
    await Promise.resolve();
    await Promise.resolve();
    expect(connection.invokeMock).toHaveBeenCalledOnce();
  });
});
