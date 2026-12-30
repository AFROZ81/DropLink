import { describe, expect, it, vi } from "vitest";
import type { RecoveryCommandRequest } from "../api/sessionApi";
import { SessionApiError } from "../api/sessionApiErrors";
import type { RecoveryCycleStatusResponse, RecoveryOperationResponse, SessionStatusResponse } from "../model/sessionContracts";
import { SIGNALR_RECOVERY_MAX_ATTEMPTS, SIGNALR_RECOVERY_NOMINAL_DELAYS_MS, SignalRRecoveryCoordinator, jitterDelay } from "./signalRRecoveryCoordinator";

const sessionId = "11111111-1111-4111-8111-111111111111";
const requestId = "22222222-2222-4222-8222-222222222222";
const cycleId = "33333333-3333-4333-8333-333333333333";
const epoch = "7";
const generation = "3";

function cycle(overrides: Partial<RecoveryCycleStatusResponse> = {}): RecoveryCycleStatusResponse {
  return { cycleId, purpose: "SignalROnly", status: "Active", startedAt: "2026-12-01T00:00:00Z", deadlineAt: "2100-01-01T00:02:00Z",
    passiveDeadlineAt: "2100-01-01T00:00:30Z", replacementDeadlineAt: null, replacementUsed: false, replacementEligible: false,
    participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: null, ...overrides };
}

function status(overrides: Partial<SessionStatusResponse> = {}): SessionStatusResponse {
  return { sessionId, status: "Connected", participantId: "44444444-4444-4444-8444-444444444444", role: "Creator", permission: "Approved",
    createdAt: "2100-01-01T00:00:00Z", revision: 12, pendingParticipantId: null,
    transport: { status: "Ready", negotiationEpoch: epoch, readinessGeneration: generation, participantReady: true }, recovery: null, recoveryRetryEligible: true, ...overrides };
}

function response(request: RecoveryCommandRequest, recovery: RecoveryCycleStatusResponse | null = cycle()): RecoveryOperationResponse {
  return { requestId: request.requestId, sessionId, status: "Connected", revision: 13,
    transport: { status: "Ready", negotiationEpoch: epoch, readinessGeneration: generation, participantReady: true }, recovery, replay: false };
}

function dependencies(overrides: Partial<Parameters<SignalRRecoveryCoordinator["run"]>[1]> = {}) {
  let currentCycle: RecoveryCycleStatusResponse | null = null;
  const getStatus = vi.fn(async () => status({ recovery: currentCycle }));
  const executeCommand = vi.fn(async (requestBody: RecoveryCommandRequest) => {
    currentCycle = cycle();
    return response(requestBody, currentCycle);
  });
  const requestTicket = vi.fn(async (requestedCycleId: string, signal: AbortSignal) => { void signal; return `${requestedCycleId}-ticket-${requestTicket.mock.calls.length}`; });
  const connect = vi.fn(async (ticket: string, signal: AbortSignal) => { void ticket; void signal; return true; });
  return { deps: { getStatus, executeCommand, requestTicket, connect, isOwnerCurrent: () => true, now: () => Date.parse("2100-01-01T00:00:01Z"), random: () => 0.5,
    delay: async () => undefined, createRequestId: () => requestId, ...overrides }, getStatus, executeCommand, requestTicket, connect };
}

describe("SignalRRecoveryCoordinator", () => {
  it("starts one authoritative SignalR-only cycle, issues a cycle-bound fresh ticket and reconciles after connecting", async () => {
    const fixture = dependencies();
    const coordinator = new SignalRRecoveryCoordinator();
    const result = await coordinator.run("owner-1", fixture.deps);
    expect(result).toEqual({ kind: "reconnected", cycleId, attempts: 1 });
    expect(fixture.executeCommand).toHaveBeenCalledOnce();
    expect(fixture.executeCommand).toHaveBeenCalledWith(expect.objectContaining({ operation: "startSignalROnly", requestId,
      expectedSessionRevision: 12, negotiationEpoch: epoch, readinessGeneration: generation }), expect.any(AbortSignal));
    expect(fixture.requestTicket).toHaveBeenCalledWith(cycleId, expect.any(AbortSignal));
    expect(fixture.connect).toHaveBeenCalledWith(expect.stringContaining("ticket"), expect.any(AbortSignal));
    expect(fixture.getStatus).toHaveBeenCalledTimes(3);
  });

  it("joins an already active transport recovery cycle without resetting it", async () => {
    const active = cycle({ purpose: "Transport", participantTicketIssuancesRemaining: 4 });
    const fixture = dependencies({ getStatus: vi.fn(async () => status({ recovery: active })) });
    const result = await new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
    expect(result.kind).toBe("reconnected");
    expect(fixture.executeCommand).not.toHaveBeenCalled();
    expect(fixture.requestTicket).toHaveBeenCalledWith(cycleId, expect.any(AbortSignal));
  });

  it("joins a Transport cycle discovered by one authoritative reconciliation after startSignalROnly conflicts", async () => {
    const transportCycle = cycle({ purpose: "Transport", participantTicketIssuancesRemaining: 5 });
    const fixture = dependencies();
    let reads = 0;
    fixture.getStatus.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return status({ recovery: null });
      if (reads === 2 || reads === 3) return status({ recovery: transportCycle });
      return status({ recovery: { ...transportCycle, status: "Completed" } });
    });
    fixture.executeCommand.mockRejectedValueOnce(new SessionApiError("state_conflict", 409));

    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps))
      .resolves.toEqual({ kind: "reconnected", cycleId, attempts: 1 });
    expect(fixture.executeCommand).toHaveBeenCalledOnce();
    expect(fixture.executeCommand).toHaveBeenCalledWith(expect.objectContaining({ operation: "startSignalROnly" }), expect.any(AbortSignal));
    expect(fixture.getStatus).toHaveBeenCalledTimes(4);
    expect(fixture.requestTicket).toHaveBeenCalledWith(cycleId, expect.any(AbortSignal));
  });

  it("accepts server-confirmed SignalR cycle completion after the registered connection returns", async () => {
    const fixture = dependencies();
    let statusCalls = 0;
    fixture.getStatus.mockImplementation(async () => {
      statusCalls += 1;
      return status({ recovery: statusCalls < 3 ? cycle() : cycle({ status: "Completed" }) });
    });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps))
      .resolves.toEqual({ kind: "reconnected", cycleId, attempts: 1 });
  });

  it("recognizes matching server completion when the client observes it after the original deadline", async () => {
    const fixture = dependencies();
    const deadline = Date.parse("2100-01-01T00:02:00Z");
    let clock = Date.parse("2100-01-01T00:00:01Z");
    let statusCalls = 0;
    fixture.deps.now = () => clock;
    fixture.getStatus.mockImplementation(async () => {
      statusCalls += 1;
      return status({ recovery: statusCalls < 3 ? cycle({ deadlineAt: new Date(deadline).toISOString() }) :
        cycle({ status: "Completed", deadlineAt: new Date(deadline).toISOString() }) });
    });
    fixture.connect.mockImplementation(async () => { clock = deadline + 1; return true; });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps))
      .resolves.toEqual({ kind: "reconnected", cycleId, attempts: 1 });
  });

  it("does not report a reconnected result when the authoritative cycle identity changed", async () => {
    const fixture = dependencies();
    let statusCalls = 0;
    fixture.getStatus.mockImplementation(async () => {
      statusCalls += 1;
      return status({ recovery: statusCalls < 3 ? cycle() : cycle({ cycleId: "55555555-5555-4555-8555-555555555555" }) });
    });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps))
      .resolves.toMatchObject({ kind: "exhausted", reason: "stale_revision", cycleId });
  });

  it("does not report SignalR reconnection as successful when the same cycle is exhausted", async () => {
    const fixture = dependencies();
    fixture.getStatus.mockImplementation(async () => status({ recovery: cycle({ status: "Exhausted" }) }));
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps))
      .resolves.toMatchObject({ kind: "exhausted", reason: "deadline", cycleId });
  });

  it("reuses a recovery-operation request ID only for the exact same command after an ambiguous response", async () => {
    const fixture = dependencies();
    fixture.executeCommand.mockRejectedValueOnce(new SessionApiError("network_failure"));
    const result = await new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
    expect(result.kind).toBe("reconnected");
    expect(fixture.executeCommand).toHaveBeenCalledTimes(2);
    expect(fixture.executeCommand.mock.calls[0]?.[0]).toEqual(fixture.executeCommand.mock.calls[1]?.[0]);
  });

  it("never retries an ambiguous ticket value and reconciles the authoritative budget before requesting another", async () => {
    const fixture = dependencies();
    let statusCalls = 0;
    fixture.getStatus.mockImplementation(async () => {
      statusCalls += 1;
      const remaining = statusCalls >= 4 ? 5 : 6;
      return status({ recovery: fixture.executeCommand.mock.calls.length ? cycle({ participantTicketIssuancesRemaining: remaining }) : null });
    });
    fixture.requestTicket.mockRejectedValueOnce(new SessionApiError("network_failure"));
    const result = await new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
    expect(result.kind).toBe("reconnected");
    expect(fixture.requestTicket).toHaveBeenCalledTimes(2);
    expect(fixture.connect).toHaveBeenCalledOnce();
  });

  it("uses the approved retry sequence with bounded deterministic plus-or-minus twenty-percent jitter", async () => {
    expect(SIGNALR_RECOVERY_NOMINAL_DELAYS_MS).toEqual([0, 1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(jitterDelay(1_000, 0)).toBe(800);
    expect(jitterDelay(1_000, 0.5)).toBe(1_000);
    expect(jitterDelay(1_000, 1)).toBe(1_200);
    const delays: number[] = [];
    const fixture = dependencies({ delay: async (ms) => { delays.push(ms); } });
    fixture.connect.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const result = await new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
    expect(result).toMatchObject({ kind: "reconnected", attempts: 3 });
    expect(delays).toEqual([1_000, 2_000]);
    expect(new Set(fixture.connect.mock.calls.map((call) => call[0])).size).toBe(3);
  });

  it("caps actual automatic connection attempts at six and preserves the count across a later status refresh", async () => {
    const fixture = dependencies();
    fixture.connect.mockResolvedValue(false);
    const coordinator = new SignalRRecoveryCoordinator();
    await expect(coordinator.run("owner-1", fixture.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "attempt_limit", attempts: SIGNALR_RECOVERY_MAX_ATTEMPTS });
    const connectionsBefore = fixture.connect.mock.calls.length;
    await expect(coordinator.run("owner-1", fixture.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "attempt_limit", attempts: 6 });
    expect(fixture.connect).toHaveBeenCalledTimes(connectionsBefore);
  });

  it("stops before issuing a ticket when the authoritative budget is exhausted", async () => {
    const fixture = dependencies({ getStatus: vi.fn(async () => status({ recovery: cycle({ participantTicketIssuancesRemaining: 0 }) })) });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "ticket_budget" });
    expect(fixture.requestTicket).not.toHaveBeenCalled();
  });

  it("distinguishes backend ticket-budget exhaustion from a generic ticket service failure", async () => {
    const fixture = dependencies();
    fixture.requestTicket.mockRejectedValue(new SessionApiError("service_unavailable", 503, "connection_unavailable"));
    fixture.getStatus.mockResolvedValueOnce(status({ recovery: cycle() }))
      .mockResolvedValueOnce(status({ recovery: cycle() }))
      .mockResolvedValueOnce(status({ recovery: cycle({ participantTicketIssuancesRemaining: 0 }) }));
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "ticket_budget" });
    expect(fixture.requestTicket).toHaveBeenCalledOnce();
  });

  it("does not request a ticket at or beyond the authoritative cycle deadline", async () => {
    const fixture = dependencies({ now: () => Date.parse("2100-01-01T00:02:00Z"),
      getStatus: vi.fn(async () => status({ recovery: cycle() })) });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", fixture.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "deadline" });
    expect(fixture.requestTicket).not.toHaveBeenCalled();
  });

  it("aborts an in-flight ticket request at the authoritative recovery deadline", async () => {
    vi.useFakeTimers();
    const startedAt = Date.parse("2100-01-01T00:00:00Z");
    vi.setSystemTime(startedAt);
    const active = cycle({ startedAt: new Date(startedAt).toISOString(), deadlineAt: new Date(startedAt + 1_000).toISOString(),
      passiveDeadlineAt: new Date(startedAt + 500).toISOString() });
    const fixture = dependencies({ now: () => Date.now(), getStatus: vi.fn(async () => status({ recovery: active })) });
    fixture.requestTicket.mockImplementation(async (_cycleId, signal) => new Promise<string>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      if (signal.aborted) reject(new DOMException("Aborted", "AbortError"));
    }));
    try {
      const pending = new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.requestTicket).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toMatchObject({ kind: "exhausted", reason: "deadline", attempts: 0 });
      expect(fixture.connect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops on rate limiting, terminal state and malformed command responses", async () => {
    const limited = dependencies();
    limited.requestTicket.mockRejectedValue(new SessionApiError("rate_limited", 429, "rate_limit_exceeded", 2_000));
    await expect(new SignalRRecoveryCoordinator().run("owner-1", limited.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "rate_limited" });

    const terminal = dependencies({ getStatus: vi.fn(async () => status({ status: "Expired" })) });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", terminal.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "terminal" });

    const malformed = dependencies({ executeCommand: vi.fn(async (requestBody) => response({ ...requestBody, requestId: "55555555-5555-4555-8555-555555555555" })) });
    await expect(new SignalRRecoveryCoordinator().run("owner-1", malformed.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "malformed" });
  });

  it("coalesces concurrent disconnect workflows and cancellation prevents a late connect", async () => {
    let resolveStatus!: (value: SessionStatusResponse) => void;
    const firstStatus = new Promise<SessionStatusResponse>((resolve) => { resolveStatus = resolve; });
    const fixture = dependencies({ getStatus: vi.fn(() => firstStatus) });
    const coordinator = new SignalRRecoveryCoordinator();
    const one = coordinator.run("owner-1", fixture.deps);
    const two = coordinator.run("owner-1", fixture.deps);
    expect(one).toBe(two);
    coordinator.cancel();
    resolveStatus(status());
    await expect(one).resolves.toMatchObject({ kind: "exhausted", reason: "cancelled" });
    expect(fixture.executeCommand).not.toHaveBeenCalled();
    expect(fixture.connect).not.toHaveBeenCalled();
  });

  it("cancels when ownership changes and never closes a logical session or replaces WebRTC", async () => {
    let current = true;
    const fixture = dependencies({ isOwnerCurrent: () => current });
    fixture.connect.mockImplementation(async () => { current = false; return false; });
    const result = await new SignalRRecoveryCoordinator().run("owner-1", fixture.deps);
    expect(result).toMatchObject({ kind: "exhausted", reason: "owner_changed" });
    expect(fixture.connect).toHaveBeenCalledOnce();
    expect(fixture.deps).not.toHaveProperty("closeSession");
    expect(fixture.deps).not.toHaveProperty("replaceWebRtc");
  });
});
