import { afterEach, describe, expect, it, vi } from "vitest";
import { HubConnectionBuilder, HubConnectionState, HttpTransportType, LogLevel, type HubConnection, type IHttpConnectionOptions } from "@microsoft/signalr";
import { createSignalRConnection, SessionRealtimeClient, SESSION_REALTIME_START_TIMEOUT_MS, SESSION_REALTIME_STOP_TIMEOUT_MS, type RealtimeHubConnection, type RealtimeConnectionFactory } from "./sessionRealtimeClient";
import { parseSessionRealtimeNotification, type SessionRealtimeEventName } from "./sessionRealtimeContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const participantId = "22222222-2222-4222-8222-222222222222";
const pendingId = "33333333-3333-4333-8333-333333333333";
const credential = "C".repeat(43);

class FakeConnection implements RealtimeHubConnection {
  state = HubConnectionState.Disconnected;
  readonly handlers = new Map<string, (...args: unknown[]) => void>();
  readonly startMock = vi.fn<() => Promise<void>>();
  readonly stopMock = vi.fn<() => Promise<void>>();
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
  }

  on(name: string, handler: (...args: unknown[]) => void): void { this.handlers.set(name, handler); }
  off(name: string, handler?: (...args: unknown[]) => void): void {
    this.offMock(name, handler);
    if (!handler || this.handlers.get(name) === handler) this.handlers.delete(name);
  }
  onclose(callback: (error?: Error) => void): void { this.onClose.push(callback); }
  start(): Promise<void> { return this.startMock(); }
  stop(): Promise<void> { return this.stopMock(); }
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
        handlersPresentAtStart = ["PairingRequested", "PairingApproved", "PairingRejected", "PairingWithdrawn", "SessionStateChanged", "SessionTerminated"].every((name) => connection.handlers.has(name));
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
    await client.start({ sessionId, getFreshTicket: async () => "ticket", onNotification: (event) => received.push(event), onClosed: () => undefined });
    const connection = connections[0]!;
    connection.emit("SessionStateChanged", notification("SessionStateChanged"));
    connection.emit("SessionStateChanged", notification("SessionStateChanged", { sessionId: "44444444-4444-4444-8444-444444444444" }));
    connection.emit("PairingRequested", notification("PairingRequested"), {});
    expect(received).toHaveLength(1);
    const staleHandler = connection.handlers.get("SessionStateChanged")!;
    expect(await client.stop()).toBe(true);
    expect(connection.handlers.size).toBe(0);
    expect(connection.offMock).toHaveBeenCalledTimes(6);
    await client.start({ sessionId, getFreshTicket: async () => "fresh-ticket", onNotification: (event) => received.push(event), onClosed: () => undefined });
    staleHandler(notification("SessionStateChanged", { revision: 9 }));
    connection.emit("SessionStateChanged", notification("SessionStateChanged"));
    expect(received).toHaveLength(1);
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
});
