import {
  HubConnectionBuilder,
  HubConnectionState,
  HttpTransportType,
  LogLevel,
  type HubConnection,
  type IHttpConnectionOptions,
} from "@microsoft/signalr";
import {
  parseSessionRealtimeNotification,
  parseSessionTransferNotification,
  parseSessionSignalingEvent,
  parseSignalingInvocationResult,
  parseReplacementPeerReadyNotification,
  validateSessionSignalingRequest,
  type IceCandidateRequest,
  type SessionRealtimeEventName,
  type SessionRealtimeHubEventName,
  type SessionRealtimeNotification,
  type SessionTransferNotification,
  type SessionSignalingEvent,
  type SessionSignalingEventName,
  type SdpAnswerRequest,
  type SdpOfferRequest,
  type SignalingInvocationOutcome,
  type ReplacementPeerReadyRequest,
  type ReplacementPeerReadinessResult,
} from "./sessionRealtimeContracts";
import { recordDiagnosticEvent } from "../../diagnostics/runtimeDiagnostics";

export const SESSION_REALTIME_START_TIMEOUT_MS = 20_000;
export const SESSION_REALTIME_STOP_TIMEOUT_MS = 5_000;
export const SESSION_SIGNALING_INVOKE_TIMEOUT_MS = 10_000;

export type SessionRealtimeFailure = "ticket_unavailable" | "connection_failed" | "connection_timeout" | "shutdown_timeout" | "cancelled";
export type SessionRealtimeStartResult = { connected: true } | { connected: false; failure: SessionRealtimeFailure };

export interface RealtimeHubConnection {
  readonly state: HubConnectionState;
  on(methodName: string, newMethod: (...args: unknown[]) => void): void;
  off(methodName: string, method?: (...args: unknown[]) => void): void;
  onclose(callback: (error?: Error) => void): void;
  invoke<T = unknown>(methodName: string, ...args: unknown[]): Promise<T>;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export type RealtimeConnectionFactory = (url: string, options: IHttpConnectionOptions) => RealtimeHubConnection;

export interface SessionRealtimeStartOptions {
  sessionId: string;
  getFreshTicket(): Promise<string>;
  onNotification(notification: SessionRealtimeNotification): void;
  onTransferNotification?(notification: SessionTransferNotification): void;
  onSignaling?(event: SessionSignalingEvent): void;
  onClosed(): void;
  signal?: AbortSignal;
  generation?: number;
}

export interface SessionSignalingInvokeOptions {
  generation: number;
  signal?: AbortSignal;
  timeoutMs?: number;
}

interface ConnectionAttempt {
  connection: RealtimeHubConnection;
  options: SessionRealtimeStartOptions;
  handlers: Map<SessionRealtimeHubEventName, (...args: unknown[]) => void>;
  obsolete: boolean;
  stopPromise: Promise<boolean> | null;
  startTask: Promise<void> | null;
  startSettled: boolean;
  stopCompleted: boolean;
  signalingInFlight: boolean;
  signalingFaulted: boolean;
  obsoleteController: AbortController;
  replacementReadinessWaiters: Map<string, ReplacementReadinessWaiter>;
}

interface ReplacementReadinessWaiter {
  promise: Promise<ReplacementPeerReadinessResult>;
  deadlineAt: number;
  expectedNegotiationId: string | null;
  version: number;
  active: boolean;
  timer: ReturnType<typeof setTimeout>;
  reannouncements: number;
  resolve(value: ReplacementPeerReadinessResult): void;
  wake(): void;
  waitForChange(version: number, timeoutMs: number): Promise<void>;
}

type DeadlineResult<T> = { kind: "completed"; value: T } | { kind: "failed" } | { kind: "timeout" } | { kind: "cancelled" };

const lifecycleEventNames: readonly SessionRealtimeEventName[] = [
  "PairingRequested", "PairingApproved", "PairingRejected", "PairingWithdrawn", "SessionStateChanged", "SessionTerminated", "TransportStateChanged",
  "TransferRequested", "TransferStateChanged", "TransferProgress",
];
const signalingEventNames: readonly SessionSignalingEventName[] = ["OfferReceived", "AnswerReceived", "IceCandidateReceived"];
const REPLACEMENT_READINESS_REANNOUNCE_MS = 2_000;
const MAX_REPLACEMENT_READINESS_REANNOUNCEMENTS = 3;
const eventNames: readonly SessionRealtimeHubEventName[] = [...lifecycleEventNames, ...signalingEventNames, "ReplacementPeerReady"];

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
    this.markObsolete(attempt);
    this.removeNotificationHandlers(attempt);
    return this.stopAttempt(attempt);
  }

  sendOffer(request: SdpOfferRequest, options: SessionSignalingInvokeOptions): Promise<SignalingInvocationOutcome> {
    return this.invokeSignaling("SendOffer", request, options);
  }

  sendAnswer(request: SdpAnswerRequest, options: SessionSignalingInvokeOptions): Promise<SignalingInvocationOutcome> {
    return this.invokeSignaling("SendAnswer", request, options);
  }

  sendIceCandidate(request: IceCandidateRequest, options: SessionSignalingInvokeOptions): Promise<SignalingInvocationOutcome> {
    return this.invokeSignaling("SendIceCandidate", request, options);
  }

  async confirmRecoveryConnection(signal?: AbortSignal): Promise<boolean> {
    const attempt = this.current;
    if (!attempt || attempt.obsolete || this.current !== attempt || attempt.connection.state !== HubConnectionState.Connected || signal?.aborted)
      return false;
    let invocation: Promise<unknown>;
    try { invocation = Promise.resolve(attempt.connection.invoke<unknown>("ConfirmRecoveryConnection")); }
    catch { return false; }
    const outcome = await withDeadline(invocation, SESSION_SIGNALING_INVOKE_TIMEOUT_MS, signal);
    return outcome.kind === "completed" && outcome.value === true && !attempt.obsolete && this.current === attempt && !signal?.aborted;
  }

  waitForReplacementPeerReadiness(request: ReplacementPeerReadyRequest, deadlineAt: string,
    options: SessionSignalingInvokeOptions): Promise<ReplacementPeerReadinessResult> {
    const attempt = this.current;
    const deadline = Date.parse(deadlineAt);
    if (!attempt || attempt.obsolete || this.current !== attempt || attempt.options.generation !== options.generation ||
        attempt.options.sessionId !== request.sessionId || attempt.connection.state !== HubConnectionState.Connected ||
        !isGuid(request.recoveryCycleId) || !isCanonicalPositiveCounter(request.negotiationEpoch) ||
        !isCanonicalPositiveCounter(request.readinessGeneration) ||
        !(request.negotiationId === null || isGuid(request.negotiationId)) || !Number.isFinite(deadline) || deadline <= Date.now() || options.signal?.aborted)
      return Promise.resolve({ ready: false });

    const key = replacementReadinessKey(request);
    const existing = attempt.replacementReadinessWaiters.get(key);
    if (existing) return existing.expectedNegotiationId === request.negotiationId ? existing.promise : Promise.resolve({ ready: false });
    recordDiagnosticEvent("replacement_rendezvous", { operation: "rendezvous", result: "started", bindingSource: "authoritative",
      epoch: request.negotiationEpoch, readinessGeneration: request.readinessGeneration, authoritativeReady: false });

    let finish!: (value: ReplacementPeerReadinessResult) => void;
    let wakeVersion = 0;
    const waiters = new Set<() => void>();
    const promise = new Promise<ReplacementPeerReadinessResult>((resolve) => {
      finish = (value) => {
        const waiter = attempt.replacementReadinessWaiters.get(key);
        if (!waiter?.active) return;
        waiter.active = false;
        clearTimeout(waiter.timer);
        options.signal?.removeEventListener("abort", onAbort);
        attempt.replacementReadinessWaiters.delete(key);
        for (const wake of waiters) wake();
        waiters.clear();
        recordDiagnosticEvent("replacement_rendezvous", { operation: "rendezvous", result: value.ready ? "accepted" : "failed",
          bindingSource: "authoritative", epoch: request.negotiationEpoch, readinessGeneration: request.readinessGeneration, authoritativeReady: false });
        resolve(value);
      };
    });
    const timer = setTimeout(() => finish({ ready: false }), Math.max(1, deadline - Date.now()));
    const onAbort = () => finish({ ready: false });
    const waiter: ReplacementReadinessWaiter = {
      promise, deadlineAt: deadline, expectedNegotiationId: request.negotiationId, version: wakeVersion, active: true, timer, reannouncements: 0, resolve: finish,
      wake: () => {
        wakeVersion += 1;
        waiter.version = wakeVersion;
        for (const wake of waiters) wake();
        waiters.clear();
      },
      waitForChange: (version, timeoutMs) => waiter.version !== version || !waiter.active
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
          let wake = () => {};
          const complete = () => { clearTimeout(delay); waiters.delete(wake); resolve(); };
          const delay = setTimeout(complete, Math.max(1, timeoutMs));
          wake = complete;
          waiters.add(wake);
        }),
    };
    attempt.replacementReadinessWaiters.set(key, waiter);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) finish({ ready: false });

    void (async () => {
      while (waiter.active && !attempt.obsolete && this.current === attempt && Date.now() < deadline) {
        const version = waiter.version;
        recordDiagnosticEvent("replacement_rendezvous", { operation: "rendezvous", result: "started", bindingSource: "authoritative",
          epoch: request.negotiationEpoch, readinessGeneration: request.readinessGeneration, reannouncementCount: waiter.reannouncements, authoritativeReady: false });
        let invocation: Promise<unknown>;
        try { invocation = Promise.resolve(attempt.connection.invoke<unknown>("AnnounceReplacementPeerReady", request)); }
        catch { finish({ ready: false }); return; }
        const outcome = await withDeadline(invocation, Math.min(SESSION_SIGNALING_INVOKE_TIMEOUT_MS,
          Math.max(1, deadline - Date.now())), options.signal);
        if (!waiter.active) return;
        if (attempt.obsolete || this.current !== attempt || attempt.options.generation !== options.generation || options.signal?.aborted ||
            outcome.kind !== "completed") { finish({ ready: false }); return; }
        const result = parseReplacementReadinessResult(outcome.value);
        if (!result) { finish({ ready: false }); return; }
        if (result.ready) {
          if (waiter.expectedNegotiationId !== null && result.negotiationId !== waiter.expectedNegotiationId) { finish({ ready: false }); return; }
          finish(result);
          return;
        }
        recordDiagnosticEvent("replacement_rendezvous", { operation: "rendezvous", result: "waiting", bindingSource: "authoritative",
          epoch: request.negotiationEpoch, readinessGeneration: request.readinessGeneration, authoritativeReady: false });
        // Notifications are best effort. Perform only a few idempotent, current-connection
        // announcements while the original backend deadline remains in force; foreground
        // reconciliation can wake the same single waiter immediately.
        const remaining = deadline - Date.now();
        if (remaining <= 0) { finish({ ready: false }); return; }
        if (waiter.reannouncements < MAX_REPLACEMENT_READINESS_REANNOUNCEMENTS) {
          waiter.reannouncements += 1;
          await waiter.waitForChange(version, Math.min(REPLACEMENT_READINESS_REANNOUNCE_MS, remaining));
        } else {
          await waiter.waitForChange(version, remaining);
        }
      }
      finish({ ready: false });
    })().catch(() => finish({ ready: false }));
    return promise;
  }

  /** Re-announces only active replacement readiness while the existing replacement deadline runs. */
  reconcileReplacementPeerReadiness(): void {
    const attempt = this.current;
    if (!attempt || attempt.obsolete || this.current !== attempt) return;
    for (const waiter of attempt.replacementReadinessWaiters.values()) waiter.wake();
  }

  private async invokeSignaling(
    method: "SendOffer" | "SendAnswer" | "SendIceCandidate",
    request: SdpOfferRequest | SdpAnswerRequest | IceCandidateRequest,
    options: SessionSignalingInvokeOptions,
  ): Promise<SignalingInvocationOutcome> {
    const attempt = this.current;
    if (!attempt || attempt.obsolete || this.current !== attempt || attempt.options.generation !== options.generation)
      return { kind: "failed", reason: "obsolete", ambiguous: false };
    const normalized = validateSessionSignalingRequest(method, request, attempt.options.sessionId);
    if (!normalized) return { kind: "failed", reason: "local_validation", ambiguous: false };
    if (options.signal?.aborted) return { kind: "failed", reason: "cancelled", ambiguous: false };
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0))
      return { kind: "failed", reason: "local_validation", ambiguous: false };
    if (options.timeoutMs === 0) return { kind: "failed", reason: "timeout", ambiguous: false };
    if (attempt.connection.state !== HubConnectionState.Connected) return { kind: "failed", reason: "disconnected", ambiguous: false };
    if (attempt.signalingInFlight || attempt.signalingFaulted) return { kind: "failed", reason: "busy", ambiguous: attempt.signalingFaulted };

    const requestedTimeout = options.timeoutMs;
    const timeoutMs = Math.max(1, Math.min(SESSION_SIGNALING_INVOKE_TIMEOUT_MS,
      requestedTimeout !== undefined && Number.isFinite(requestedTimeout) ? requestedTimeout : SESSION_SIGNALING_INVOKE_TIMEOUT_MS));
    attempt.signalingInFlight = true;
    let timedOutOrCancelled = false;
    let invocation: Promise<unknown>;
    try { invocation = Promise.resolve(attempt.connection.invoke<unknown>(method, normalized)); }
    catch { invocation = Promise.reject(new Error("SignalR invocation failed.")); }
    const outcome = await new Promise<SignalingInvocationOutcome>((resolve) => {
      let settled = false;
      const obsolete = () => finish({ kind: "failed", reason: "obsolete", ambiguous: true });
      const finish = (result: SignalingInvocationOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", cancel);
        attempt.obsoleteController.signal.removeEventListener("abort", obsolete);
        resolve(result);
      };
      const cancel = () => {
        timedOutOrCancelled = true;
        finish({ kind: "failed", reason: "cancelled", ambiguous: true });
      };
      const timer = setTimeout(() => {
        timedOutOrCancelled = true;
        finish({ kind: "failed", reason: "timeout", ambiguous: true });
      }, timeoutMs);
      options.signal?.addEventListener("abort", cancel, { once: true });
      attempt.obsoleteController.signal.addEventListener("abort", obsolete, { once: true });
      if (options.signal?.aborted) cancel();
      if (attempt.obsoleteController.signal.aborted) obsolete();
      void invocation.then((value) => {
        if (attempt.obsolete || this.current !== attempt || attempt.options.generation !== options.generation) {
          finish({ kind: "failed", reason: "obsolete", ambiguous: true });
          return;
        }
        finish(parseSignalingInvocationResult(value));
      }, () => finish({ kind: "failed", reason: "transport_error", ambiguous: true }));
    });
    attempt.signalingInFlight = false;
    if (timedOutOrCancelled || outcome.kind === "failed" && (outcome.reason === "transport_error" || outcome.reason === "malformed_result"))
      attempt.signalingFaulted = true;
    return outcome;
  }

  private async startNew(options: SessionRealtimeStartOptions): Promise<SessionRealtimeStartResult> {
    const previous = this.current;
    if (previous) {
      this.markObsolete(previous);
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
      connection, options: { ...options, generation: options.generation ?? 0 }, handlers: new Map(), obsolete: false, stopPromise: null,
      startTask: null, startSettled: false, stopCompleted: false, signalingInFlight: false, signalingFaulted: false,
      obsoleteController: new AbortController(), replacementReadinessWaiters: new Map(),
    };
    this.current = attempt;
    this.registerNotificationHandlers(attempt);
    connection.onclose(() => {
      this.finishReplacementReadinessWaiters(attempt);
      if (!attempt.obsolete && this.current === attempt) options.onClosed();
    });

    let startTask: Promise<void>;
    try { startTask = connection.start(); }
    catch {
      attempt.startSettled = true;
      this.markObsolete(attempt);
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
        this.markObsolete(attempt);
        const stopped = await this.stopAttempt(attempt);
        return { connected: false, failure: stopped ? "cancelled" : "shutdown_timeout" };
      }
      return { connected: true };
    }

    this.markObsolete(attempt);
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

  private markObsolete(attempt: ConnectionAttempt): void {
    if (attempt.obsolete) return;
    attempt.obsolete = true;
    attempt.obsoleteController.abort();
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
        if ((signalingEventNames as readonly string[]).includes(event)) {
          const signalingEvent = parseSessionSignalingEvent(event as SessionSignalingEventName, args[0], attempt.options.sessionId);
          if (!signalingEvent || !attempt.options.onSignaling) return;
          try { attempt.options.onSignaling(signalingEvent); } catch { /* Consumer failures do not escape the transport handler. */ }
          return;
        }
        if (event === "ReplacementPeerReady") {
          const notification = parseReplacementPeerReadyNotification(args[0], attempt.options.sessionId);
          if (!notification) return;
          const waiter = attempt.replacementReadinessWaiters.get(replacementReadinessKey(notification));
          if (waiter && (waiter.expectedNegotiationId === null || waiter.expectedNegotiationId === notification.negotiationId)) waiter.wake();
          return;
        }
        if (event === "TransferRequested" || event === "TransferStateChanged" || event === "TransferProgress") {
          const transferNotification = parseSessionTransferNotification(event, args[0], attempt.options.sessionId);
          if (transferNotification && attempt.options.onTransferNotification) {
            try { attempt.options.onTransferNotification(transferNotification); } catch { /* Notification callbacks cannot escape the transport handler. */ }
          }
          return;
        }
        const notification = parseSessionRealtimeNotification(event as SessionRealtimeEventName, args[0], attempt.options.sessionId);
        if (!notification) return;
        try { attempt.options.onNotification(notification); } catch { /* Untrusted event callbacks cannot escape the transport handler. */ }
      };
      attempt.handlers.set(event, handler);
      attempt.connection.on(event, handler);
    }
  }

  private removeNotificationHandlers(attempt: ConnectionAttempt): void {
    this.finishReplacementReadinessWaiters(attempt);
    for (const [event, handler] of attempt.handlers) attempt.connection.off(event, handler);
    attempt.handlers.clear();
  }

  private finishReplacementReadinessWaiters(attempt: ConnectionAttempt): void {
    for (const waiter of [...attempt.replacementReadinessWaiters.values()]) waiter.resolve({ ready: false });
  }
}

function replacementReadinessKey(request: ReplacementPeerReadyRequest): string {
  return `${request.sessionId}:${request.recoveryCycleId}:${request.negotiationEpoch}:${request.readinessGeneration}`;
}

function isCanonicalPositiveCounter(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]*$/u.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

function parseReplacementReadinessResult(value: unknown): ReplacementPeerReadinessResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (result.bothParticipantsReady === false && result.negotiationId === null) return { ready: false };
  if (result.bothParticipantsReady === true && isGuid(result.negotiationId)) return { ready: true, negotiationId: result.negotiationId };
  return null;
}

function isGuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value) &&
    value !== "00000000-0000-0000-0000-000000000000";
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
