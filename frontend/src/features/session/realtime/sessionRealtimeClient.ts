import {
  HubConnectionBuilder,
  HubConnectionState,
  HttpTransportType,
  LogLevel,
  type HubConnection,
  type IHttpConnectionOptions,
} from "@microsoft/signalr";
import { parseSessionRealtimeNotification, type SessionRealtimeEventName, type SessionRealtimeNotification } from "./sessionRealtimeContracts";

export const SESSION_REALTIME_START_TIMEOUT_MS = 20_000;
export const SESSION_REALTIME_STOP_TIMEOUT_MS = 5_000;

export type SessionRealtimeFailure = "ticket_unavailable" | "connection_failed" | "connection_timeout" | "shutdown_timeout" | "cancelled";
export type SessionRealtimeStartResult = { connected: true } | { connected: false; failure: SessionRealtimeFailure };

export interface RealtimeHubConnection {
  readonly state: HubConnectionState;
  on(methodName: string, newMethod: (...args: unknown[]) => void): void;
  off(methodName: string, method?: (...args: unknown[]) => void): void;
  onclose(callback: (error?: Error) => void): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type RealtimeConnectionFactory = (url: string, options: IHttpConnectionOptions) => RealtimeHubConnection;

export interface SessionRealtimeStartOptions {
  sessionId: string;
  getFreshTicket(): Promise<string>;
  onNotification(notification: SessionRealtimeNotification): void;
  onClosed(): void;
  signal?: AbortSignal;
}

interface ConnectionAttempt {
  connection: RealtimeHubConnection;
  options: SessionRealtimeStartOptions;
  handlers: Map<SessionRealtimeEventName, (...args: unknown[]) => void>;
  obsolete: boolean;
  stopPromise: Promise<boolean> | null;
  startTask: Promise<void> | null;
  startSettled: boolean;
  stopCompleted: boolean;
}

type DeadlineResult<T> = { kind: "completed"; value: T } | { kind: "failed" } | { kind: "timeout" } | { kind: "cancelled" };

const eventNames: readonly SessionRealtimeEventName[] = [
  "PairingRequested", "PairingApproved", "PairingRejected", "PairingWithdrawn", "SessionStateChanged", "SessionTerminated",
];

export function createSignalRConnection(url: string, options: IHttpConnectionOptions): HubConnection {
  return new HubConnectionBuilder()
    .withUrl(url, options)
    .configureLogging(LogLevel.None)
    .build();
}

/** Owns one exact SignalR connection at a time and deliberately has no reconnect policy. */
export class SessionRealtimeClient {
  private current: ConnectionAttempt | null = null;
  private starting: Promise<SessionRealtimeStartResult> | null = null;
  private readonly createConnection: RealtimeConnectionFactory;

  constructor(createConnection: RealtimeConnectionFactory = createSignalRConnection) {
    this.createConnection = createConnection;
  }

  start(options: SessionRealtimeStartOptions): Promise<SessionRealtimeStartResult> {
    if (this.starting) return this.starting;
    const attempt = this.startNew(options);
    this.starting = attempt.finally(() => { this.starting = null; });
    return this.starting;
  }

  async stop(): Promise<boolean> {
    const attempt = this.current;
    if (!attempt) return true;
    attempt.obsolete = true;
    this.removeNotificationHandlers(attempt);
    return this.stopAttempt(attempt);
  }

  private async startNew(options: SessionRealtimeStartOptions): Promise<SessionRealtimeStartResult> {
    const previous = this.current;
    if (previous) {
      previous.obsolete = true;
      this.removeNotificationHandlers(previous);
      if (!await this.stopAttempt(previous)) return { connected: false, failure: "shutdown_timeout" };
      if (previous.startTask && !previous.startSettled) {
        const settled = await withDeadline(previous.startTask, SESSION_REALTIME_STOP_TIMEOUT_MS);
        if (settled.kind === "timeout") return { connected: false, failure: "shutdown_timeout" };
        // A late success may complete after the first stop attempt. Stop that exact connection
        // again before allowing a replacement to be created.
        previous.stopCompleted = false;
        if (!await this.stopAttempt(previous)) return { connected: false, failure: "shutdown_timeout" };
      }
    }
    if (options.signal?.aborted) return { connected: false, failure: "cancelled" };

    let accessTokenRequested = false;
    let ticketFailed = false;
    const connectionOptions: IHttpConnectionOptions = {
      transport: HttpTransportType.WebSockets,
      skipNegotiation: true,
      accessTokenFactory: async () => {
        if (accessTokenRequested) throw new Error("A fresh connection ticket is required.");
        accessTokenRequested = true;
        try { return await options.getFreshTicket(); }
        catch { ticketFailed = true; throw new Error("Connection ticket unavailable."); }
      },
    };
    const url = `/hubs/session?sessionId=${encodeURIComponent(options.sessionId)}`;
    let connection: RealtimeHubConnection;
    try {
      connection = this.createConnection(url, connectionOptions);
    } catch {
      return { connected: false, failure: "connection_failed" };
    }

    const attempt: ConnectionAttempt = {
      connection, options, handlers: new Map(), obsolete: false, stopPromise: null,
      startTask: null, startSettled: false, stopCompleted: false,
    };
    this.current = attempt;
    this.registerNotificationHandlers(attempt);
    connection.onclose(() => {
      if (!attempt.obsolete && this.current === attempt) options.onClosed();
    });

    let startTask: Promise<void>;
    try { startTask = connection.start(); }
    catch {
      attempt.startSettled = true;
      attempt.obsolete = true;
      return await this.cleanupAfterStartFailure(attempt, "connection_failed");
    }
    // A WebSocket may complete after our bounded start deadline; in that case the exact obsolete
    // connection is stopped as soon as the library reports completion.
    attempt.startTask = startTask;
    void startTask.then(() => {
      attempt.startSettled = true;
      if (attempt.obsolete || this.current !== attempt) {
        if (!attempt.stopPromise) attempt.stopCompleted = false;
        void this.stopAttempt(attempt);
      }
    }, () => {
      attempt.startSettled = true;
      if (attempt.obsolete || this.current !== attempt) {
        if (!attempt.stopPromise) attempt.stopCompleted = false;
        void this.stopAttempt(attempt);
      }
    });

    const outcome = await withDeadline(startTask, SESSION_REALTIME_START_TIMEOUT_MS, options.signal);
    if (outcome.kind === "completed") {
      if (attempt.obsolete || this.current !== attempt || options.signal?.aborted) {
        attempt.obsolete = true;
        const stopped = await this.stopAttempt(attempt);
        return { connected: false, failure: stopped ? "cancelled" : "shutdown_timeout" };
      }
      return { connected: true };
    }

    attempt.obsolete = true;
    const failure: SessionRealtimeFailure = outcome.kind === "timeout" ? "connection_timeout"
      : outcome.kind === "cancelled" ? "cancelled"
      : ticketFailed ? "ticket_unavailable" : "connection_failed";
    const stopped = await this.stopAttempt(attempt);
    return { connected: false, failure: stopped ? failure : "shutdown_timeout" };
  }

  private async cleanupAfterStartFailure(attempt: ConnectionAttempt, failure: SessionRealtimeFailure): Promise<SessionRealtimeStartResult> {
    const stopped = await this.stopAttempt(attempt);
    return { connected: false, failure: stopped ? failure : "shutdown_timeout" };
  }

  private stopAttempt(attempt: ConnectionAttempt): Promise<boolean> {
    if (attempt.stopPromise) return attempt.stopPromise;
    const stopTask = Promise.resolve().then(() => attempt.connection.stop());
    // Observe eventual completion even when the bounded wait expires.
    void stopTask.then(() => {
      attempt.stopCompleted = true;
      this.clearIfStopped(attempt);
    }, () => undefined);
    const bounded = withDeadline(stopTask, SESSION_REALTIME_STOP_TIMEOUT_MS).then((outcome) => {
      const stopped = outcome.kind === "completed";
      if (stopped) {
        attempt.stopCompleted = true;
        this.clearIfStopped(attempt);
      }
      return stopped;
    });
    attempt.stopPromise = bounded;
    void bounded.then(() => { if (attempt.stopPromise === bounded) attempt.stopPromise = null; });
    return bounded;
  }

  private clearIfStopped(attempt: ConnectionAttempt): void {
    if (attempt.stopCompleted && attempt.startSettled && this.current === attempt) this.current = null;
  }

  private registerNotificationHandlers(attempt: ConnectionAttempt): void {
    for (const event of eventNames) {
      const handler = (...args: unknown[]) => {
        if (attempt.obsolete || this.current !== attempt || args.length !== 1) return;
        const notification = parseSessionRealtimeNotification(event, args[0], attempt.options.sessionId);
        if (!notification) return;
        try { attempt.options.onNotification(notification); } catch { /* Untrusted event callbacks cannot escape the transport handler. */ }
      };
      attempt.handlers.set(event, handler);
      attempt.connection.on(event, handler);
    }
  }

  private removeNotificationHandlers(attempt: ConnectionAttempt): void {
    for (const [event, handler] of attempt.handlers) attempt.connection.off(event, handler);
    attempt.handlers.clear();
  }
}

function withDeadline<T>(task: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<DeadlineResult<T>> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: DeadlineResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      resolve(result);
    };
    const cancel = () => finish({ kind: "cancelled" });
    const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    if (signal?.aborted) {
      cancel();
      return;
    }
    signal?.addEventListener("abort", cancel, { once: true });
    void task.then((value) => finish({ kind: "completed", value }), () => finish({ kind: "failed" }));
  });
}
