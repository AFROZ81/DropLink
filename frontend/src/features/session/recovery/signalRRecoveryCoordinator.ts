import { SessionApiError } from "../api/sessionApiErrors";
import type { RecoveryCommandRequest } from "../api/sessionApi";
import type { RecoveryCycleStatusResponse, SessionStatusResponse } from "../model/sessionContracts";

export const SIGNALR_RECOVERY_MAX_ATTEMPTS = 6;
export const SIGNALR_RECOVERY_NOMINAL_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 16_000] as const;
export const SIGNALR_RECOVERY_JITTER_FRACTION = 0.2;
const MAX_RECOVERY_COMMAND_REPLAYS = 1;

export type SignalRRecoveryResult =
  | { kind: "reconnected"; cycleId: string; attempts: number }
  | { kind: "exhausted"; reason: "attempt_limit" | "deadline" | "ticket_budget" | "cooldown" | "rate_limited" | "unauthorized" | "terminal" | "malformed" | "stale_revision" | "ambiguous_ticket" | "service_unavailable" | "cancelled" | "owner_changed" | "connection_failed"; cycleId: string | null; attempts: number };

export interface SignalRRecoveryDependencies {
  getStatus(signal: AbortSignal): Promise<SessionStatusResponse>;
  executeCommand(request: RecoveryCommandRequest, signal: AbortSignal): Promise<import("../model/sessionContracts").RecoveryOperationResponse>;
  requestTicket(cycleId: string, signal: AbortSignal): Promise<string>;
  connect(ticket: string, signal: AbortSignal): Promise<boolean>;
  isOwnerCurrent(): boolean;
  now?: () => number;
  random?: () => number;
  delay?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  createRequestId?: () => string;
}

interface ActiveWorkflow {
  key: string;
  controller: AbortController;
  promise: Promise<SignalRRecoveryResult>;
}

/** Owns at most one bounded signaling-only reconnect workflow. It never mutates WebRTC or logical session state. */
export class SignalRRecoveryCoordinator {
  private active: ActiveWorkflow | null = null;
  private readonly attemptsByCycle = new Map<string, number>();

  run(key: string, dependencies: SignalRRecoveryDependencies): Promise<SignalRRecoveryResult> {
    if (this.active?.key === key) return this.active.promise;
    this.cancel();
    const controller = new AbortController();
    const promise = this.execute(dependencies, controller.signal).finally(() => {
      if (this.active?.controller === controller) this.active = null;
    });
    this.active = { key, controller, promise };
    return promise;
  }

  cancel(): void {
    this.active?.controller.abort();
    this.active = null;
  }

  private async execute(dependencies: SignalRRecoveryDependencies, signal: AbortSignal): Promise<SignalRRecoveryResult> {
    const attempts = { value: 0 };
    let cycleId: string | null = null;
    let cycle: RecoveryCycleStatusResponse | null;
    const now = dependencies.now ?? Date.now;
    const result = (kind: Extract<SignalRRecoveryResult, { kind: "exhausted" }> ["reason"]): SignalRRecoveryResult =>
      ({ kind: "exhausted", reason: kind, cycleId, attempts: attempts.value });

    try {
      let status = await dependencies.getStatus(signal);
      if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
      if (isTerminal(status.status)) return result("terminal");
      if (status.status !== "Connected" || status.permission !== "Approved" || !status.transport)
        return result("unauthorized");

      if (status.recovery?.status === "Active") {
        cycle = status.recovery;
      } else {
        if (status.recovery && !status.recoveryRetryEligible) {
          return result(status.recovery.cooldownUntil !== null && Date.parse(status.recovery.cooldownUntil) > now() ? "cooldown" : "ticket_budget");
        }
        const command: RecoveryCommandRequest = {
          requestId: (dependencies.createRequestId ?? randomGuid)(),
          operation: "startSignalROnly",
          expectedSessionRevision: status.revision,
          recoveryCycleId: null,
          negotiationEpoch: status.transport.negotiationEpoch,
          readinessGeneration: status.transport.readinessGeneration,
        };
        let response: Awaited<ReturnType<SignalRRecoveryDependencies["executeCommand"]>> | null = null;
        let commandError: unknown = null;
        for (let replay = 0; replay <= MAX_RECOVERY_COMMAND_REPLAYS; replay += 1) {
          try {
            response = await dependencies.executeCommand(command, signal);
            break;
          } catch (error) {
            commandError = error;
            if (!isAmbiguous(error) || replay === MAX_RECOVERY_COMMAND_REPLAYS) break;
          }
        }
        if (!response) {
          if (signal.aborted || !dependencies.isOwnerCurrent()) return result(signal.aborted ? "cancelled" : "owner_changed");
          if (status.recovery !== null) return result("service_unavailable");
          try { status = await dependencies.getStatus(signal); } catch { return result("service_unavailable"); }
          if (status.recovery?.status === "Active") cycle = status.recovery;
          else if (status.recovery && !status.recoveryRetryEligible) {
            return result(status.recovery.cooldownUntil !== null && Date.parse(status.recovery.cooldownUntil) > now()
              ? "cooldown" : status.recovery.participantTicketIssuancesRemaining === 0 ? "ticket_budget" : "stale_revision");
          } else return result(classifyApiErrorForResult(commandError));
        } else {
          if (!validResponseFor(response, command.requestId, status.sessionId)) return result("malformed");
          if (isTerminal(response.status)) return result("terminal");
          cycle = response.recovery;
          status = { ...status, revision: response.revision, transport: response.transport, recovery: response.recovery,
            recoveryRetryEligible: response.recovery?.retryEligible ?? false, status: response.status };
        }
        if (!cycle) return result("malformed");
      }

      cycleId = cycle.cycleId;
      attempts.value = this.attemptsByCycle.get(cycleId) ?? 0;
      if (cycle.status !== "Active") return result(cycle.status === "Completed" ? "connection_failed" : "ticket_budget");
      if (attempts.value >= SIGNALR_RECOVERY_MAX_ATTEMPTS) return result("attempt_limit");
      let ticketRequests = 0;
      while (attempts.value < SIGNALR_RECOVERY_MAX_ATTEMPTS && ticketRequests < SIGNALR_RECOVERY_MAX_ATTEMPTS) {
        if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
        if (now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
        const statusScope = deadlineScope(signal, Date.parse(cycle.deadlineAt), now);
        try { status = await dependencies.getStatus(statusScope.signal); }
        catch { return now() >= Date.parse(cycle.deadlineAt) ? result("deadline") : result("service_unavailable"); }
        finally { statusScope.dispose(); }
        if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
        if (isTerminal(status.status)) return result("terminal");
        if (status.status !== "Connected" || status.permission !== "Approved") return result("unauthorized");
        if (status.recovery?.cycleId !== cycle.cycleId || status.recovery.status !== "Active") return result("deadline");
        cycle = status.recovery;
        if (now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
        if (cycle.participantTicketIssuancesRemaining <= 0) return result("ticket_budget");

        const nominal = SIGNALR_RECOVERY_NOMINAL_DELAYS_MS[attempts.value];
        if (nominal > 0) {
          const jittered = jitterDelay(nominal, (dependencies.random ?? Math.random)());
          const remaining = Date.parse(cycle.deadlineAt) - now();
          if (remaining <= 0) return result("deadline");
          await (dependencies.delay ?? abortableDelay)(Math.min(jittered, remaining), signal);
          if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
          if (now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
        }

        ticketRequests += 1;
        let ticket: string;
        const ticketScope = deadlineScope(signal, Date.parse(cycle.deadlineAt), now);
        try {
          ticket = await dependencies.requestTicket(cycle.cycleId, ticketScope.signal);
        } catch (error) {
          if (now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
          if (signal.aborted || !dependencies.isOwnerCurrent()) return result(signal.aborted ? "cancelled" : "owner_changed");
          if (error instanceof SessionApiError && error.kind === "rate_limited") return result("rate_limited");
          if (error instanceof SessionApiError && error.kind === "authentication_or_authorization") return result("unauthorized");
          if (error instanceof SessionApiError && error.status === 503) {
            try { status = await dependencies.getStatus(signal); } catch { return result("service_unavailable"); }
            if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
            if (isTerminal(status.status)) return result("terminal");
            if (status.recovery?.cycleId !== cycle.cycleId || status.recovery.status !== "Active") return result("deadline");
            cycle = status.recovery;
            return cycle.participantTicketIssuancesRemaining <= 0 ? result("ticket_budget") : result("service_unavailable");
          }
          if (!isAmbiguous(error)) return result("service_unavailable");
          try { status = await dependencies.getStatus(signal); } catch { return result("ambiguous_ticket"); }
          if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
          if (isTerminal(status.status)) return result("terminal");
          if (status.recovery?.cycleId !== cycle.cycleId || status.recovery.status !== "Active") return result("deadline");
          cycle = status.recovery;
          if (cycle.participantTicketIssuancesRemaining <= 0) return result("ticket_budget");
          // The ticket response is ambiguous: never reuse it. Reconcile the budget, then request a new ticket.
          continue;
        } finally {
          ticketScope.dispose();
        }

        if (!ticket || now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
        attempts.value += 1;
        this.attemptsByCycle.set(cycle.cycleId, attempts.value);
        if (this.attemptsByCycle.size > 16) {
          const oldest = this.attemptsByCycle.keys().next().value;
          if (oldest !== undefined && oldest !== cycle.cycleId) this.attemptsByCycle.delete(oldest);
        }
        const attemptController = new AbortController();
        const abortAttempt = () => attemptController.abort();
        signal.addEventListener("abort", abortAttempt, { once: true });
        const deadlineTimer = setTimeout(abortAttempt, Math.max(0, Date.parse(cycle.deadlineAt) - now()));
        let connected: boolean;
        try { connected = await dependencies.connect(ticket, attemptController.signal); }
        finally {
          clearTimeout(deadlineTimer);
          signal.removeEventListener("abort", abortAttempt);
        }
        if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
        if (connected) {
          const finalStatus = await dependencies.getStatus(signal);
          if (!current(dependencies, signal)) return result(signal.aborted ? "cancelled" : "owner_changed");
          if (isTerminal(finalStatus.status)) return result("terminal");
          if (finalStatus.status !== "Connected" || finalStatus.permission !== "Approved") return result("unauthorized");
          const finalCycle = finalStatus.recovery;
          if (!finalCycle || finalCycle.cycleId !== cycle.cycleId) return result("stale_revision");
          if (Date.parse(finalCycle.deadlineAt) !== Date.parse(cycle.deadlineAt)) return result("malformed");
          if (finalCycle.status === "Exhausted") return result("deadline");
          if (finalCycle.status === "Completed" && finalStatus.transport?.status !== "Ready") return result("malformed");
          if (finalCycle.status !== "Active" && finalCycle.status !== "Completed") return result("malformed");
          if (finalCycle.purpose !== "SignalROnly" && finalCycle.purpose !== "Transport") return result("malformed");
          if (finalCycle.status === "Active" && finalCycle.purpose === "SignalROnly" && finalStatus.transport?.status !== "Ready")
            return result("malformed");
          // The server may have settled the exact cycle before its deadline while this
          // response was delayed. A completed authoritative result remains valid; an active
          // cycle past its deadline does not authorize a successful client result.
          if (finalCycle.status === "Active" && now() >= Date.parse(finalCycle.deadlineAt)) return result("deadline");
          return { kind: "reconnected", cycleId: cycle.cycleId, attempts: attempts.value };
        }
        if (now() >= Date.parse(cycle.deadlineAt)) return result("deadline");
      }
      return attempts.value >= SIGNALR_RECOVERY_MAX_ATTEMPTS ? result("attempt_limit") : result("ticket_budget");
    } catch (error) {
      if (signal.aborted) return result("cancelled");
      if (!dependencies.isOwnerCurrent()) return result("owner_changed");
      if (error instanceof SessionApiError && error.kind === "rate_limited") return result("rate_limited");
      if (error instanceof SessionApiError && error.kind === "authentication_or_authorization") return result("unauthorized");
      return result("service_unavailable");
    }
  }
}

export function jitterDelay(nominalMilliseconds: number, randomValue: number): number {
  const normalizedRandom = Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5;
  const factor = 1 - SIGNALR_RECOVERY_JITTER_FRACTION + normalizedRandom * SIGNALR_RECOVERY_JITTER_FRACTION * 2;
  return Math.max(0, Math.round(nominalMilliseconds * factor));
}

async function abortableDelay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, milliseconds);
    const cancel = () => { clearTimeout(timer); signal.removeEventListener("abort", cancel); reject(new DOMException("Aborted", "AbortError")); };
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
  });
}

function deadlineScope(parent: AbortSignal, deadline: number, now: () => number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort();
  parent.addEventListener("abort", abortFromParent, { once: true });
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - now()));
  if (parent.aborted || now() >= deadline) controller.abort();
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", abortFromParent);
    },
  };
}

function current(dependencies: SignalRRecoveryDependencies, signal: AbortSignal): boolean {
  return !signal.aborted && dependencies.isOwnerCurrent();
}

function randomGuid(): string {
  const value = globalThis.crypto?.randomUUID?.();
  if (!value) throw new Error("Secure request ID generation is unavailable.");
  return value.toLowerCase();
}

function isAmbiguous(error: unknown): boolean {
  return error instanceof SessionApiError && (error.kind === "network_failure" || error.kind === "request_timeout" ||
    error.kind === "service_unavailable" && error.status === null);
}

function isTerminal(status: string): boolean { return status === "Closed" || status === "Expired" || status === "Failed"; }

function validResponseFor(value: import("../model/sessionContracts").RecoveryOperationResponse, requestId: string, sessionId: string): boolean {
  return value.requestId === requestId && value.sessionId === sessionId;
}

function classifyApiErrorForResult(error: unknown): Extract<SignalRRecoveryResult, { kind: "exhausted" }> ["reason"] {
  if (error instanceof SessionApiError && error.kind === "rate_limited") return "rate_limited";
  if (error instanceof SessionApiError && error.kind === "authentication_or_authorization") return "unauthorized";
  if (error instanceof SessionApiError && error.kind === "state_conflict") return "stale_revision";
  if (error instanceof SessionApiError && error.kind === "unexpected_response") return "malformed";
  return "service_unavailable";
}
