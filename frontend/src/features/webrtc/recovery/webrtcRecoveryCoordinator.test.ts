import { describe, expect, it, vi } from "vitest";
import type { RecoveryCycleStatusResponse, RecoveryOperationResponse, SessionStatusResponse } from "../../session/model/sessionContracts";
import type { WebRtcPeerlessRecoveryIdentity, WebRtcRecoveryDependencies, WebRtcRecoveryIdentity } from "./webrtcRecoveryCoordinator";
import { WebRtcRecoveryCoordinator } from "./webrtcRecoveryCoordinator";

const identity: WebRtcRecoveryIdentity = { sessionId: "11111111-1111-4111-8111-111111111111", sessionGeneration: 3, peerGeneration: 8, epoch: "4", readinessGeneration: "2" };
const peerless: WebRtcPeerlessRecoveryIdentity = { sessionId: identity.sessionId, sessionGeneration: identity.sessionGeneration, epoch: identity.epoch,
  readinessGeneration: identity.readinessGeneration, nextPeerGeneration: 9, previousPeerBinding: { epoch: identity.epoch, readinessGeneration: identity.readinessGeneration } };
const cycle: RecoveryCycleStatusResponse = { cycleId: "22222222-2222-4222-8222-222222222222", purpose: "Transport", status: "Active",
  startedAt: "2030-01-01T00:00:00Z", deadlineAt: "2030-01-01T00:02:00Z", passiveDeadlineAt: "2030-01-01T00:00:30Z",
  replacementDeadlineAt: "2030-01-01T00:01:00Z", replacementUsed: false, replacementEligible: true,
  participantTicketIssuancesRemaining: 6, cooldownUntil: null, retryEligible: true, authorizedNegotiationInitiator: "Creator" };
const requestId = "44444444-4444-4444-8444-444444444444";
function operation(request: { requestId: string }, recovery: RecoveryCycleStatusResponse = cycle, generation = "3"): RecoveryOperationResponse {
  return { requestId: request.requestId, sessionId: identity.sessionId, status: "Connected", revision: 5,
    transport: { status: "Negotiating", negotiationEpoch: identity.epoch, readinessGeneration: generation, participantReady: false }, recovery, replay: false };
}

function replacementOperation(request: { requestId: string }, overrides: Partial<RecoveryOperationResponse> = {}): RecoveryOperationResponse {
  const authorizedCycle: RecoveryCycleStatusResponse = { ...cycle, status: "Active", replacementEligible: false, replacementUsed: true,
    replacementDeadlineAt: "2030-01-01T00:01:00Z", authorizedNegotiationInitiator: "Creator" };
  return { ...operation(request, authorizedCycle), transport: { status: "Negotiating", negotiationEpoch: "5", readinessGeneration: "3", participantReady: false }, ...overrides };
}

function status(overrides: Partial<SessionStatusResponse> = {}): SessionStatusResponse {
  return { sessionId: identity.sessionId, status: "Connected", participantId: "33333333-3333-4333-8333-333333333333", role: "Creator", permission: "Approved",
    createdAt: "2030-01-01T00:00:00Z", revision: 4, pendingParticipantId: null,
    transport: { status: "Negotiating", negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: false },
    recovery: cycle, recoveryRetryEligible: true, ...overrides };
}

function fixture(overrides: Partial<WebRtcRecoveryDependencies> = {}) {
  const reconcile = vi.fn(async () => status());
  const onState = vi.fn();
  const deps: WebRtcRecoveryDependencies = { isSessionOwnerCurrent: () => true, isPeerOwnerCurrent: () => true, reconcile,
    command: vi.fn(async () => { throw new Error("not expected"); }), reportReadiness: vi.fn(async () => { throw new Error("not expected"); }),
    onState, now: () => Date.parse("2030-01-01T00:00:10Z"), ...overrides };
  return { deps, reconcile, onState };
}

describe("WebRtcRecoveryCoordinator ownership foundation", () => {
  it("authorizes a peerless retry only from fresh backend replacement eligibility", async () => {
    const command = vi.fn(async (request: { requestId: string }) => replacementOperation(request));
    const peerCheck = vi.fn(() => true);
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), isLogicalOwnerCurrent: () => true, isPeerOwnerCurrent: peerCheck, command });
    const result = await new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps);
    expect(result).toMatchObject({ kind: "replacement_authorized", owner: peerless, cycle: { replacementUsed: true },
      transport: { status: "Negotiating", negotiationEpoch: "5", readinessGeneration: "3" } });
    expect(peerCheck).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledOnce();
  });

  it("discovers replacement authorization already present when peerless identity uses refreshed authoritative counters", async () => {
    const authorizedCycle = { ...cycle, replacementUsed: true, replacementEligible: false,
      replacementDeadlineAt: "2030-01-01T00:01:00Z", authorizedNegotiationInitiator: "Creator" as const };
    const currentBinding: WebRtcPeerlessRecoveryIdentity = { ...peerless, epoch: "5", readinessGeneration: "3",
      previousPeerBinding: { epoch: "4", readinessGeneration: "2" } };
    const command = vi.fn();
    const f = fixture({ isLogicalOwnerCurrent: () => true, command,
      reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "5", readinessGeneration: "3", participantReady: false },
        recovery: authorizedCycle })) });

    await expect(new WebRtcRecoveryCoordinator().runPeerless(currentBinding, f.deps)).resolves.toMatchObject({
      kind: "replacement_authorized", owner: currentBinding, transport: { negotiationEpoch: "5", readinessGeneration: "3" },
    });
    expect(command).not.toHaveBeenCalled();
  });

  it("rejects peerless retry when the backend denies replacement eligibility", async () => {
    const command = vi.fn();
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), isLogicalOwnerCurrent: () => true, command,
      reconcile: vi.fn(async () => status({ recovery: { ...cycle, replacementEligible: false } })) });
    await expect(new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "ineligible" });
    expect(command).not.toHaveBeenCalled();
  });

  it("refuses to start a new cycle through peer-bound or peerless recovery when backend retry eligibility is false", async () => {
    const command = vi.fn();
    const f = fixture({ isLogicalOwnerCurrent: () => true, command,
      reconcile: vi.fn(async () => status({ recovery: null, recoveryRetryEligible: false,
        transport: { status: "Unavailable", negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: false } })) });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toMatchObject({ kind: "exhausted", reason: "backend_exhausted" });
    await expect(new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "ineligible" });
    expect(command).not.toHaveBeenCalled();
  });

  it("coalesces concurrent peerless retries into one replacement request", async () => {
    let resolve!: (value: RecoveryOperationResponse) => void;
    let request!: { requestId: string };
    const command = vi.fn((value: { requestId: string }) => { request = value; return new Promise<RecoveryOperationResponse>((done) => { resolve = done; }); });
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), isLogicalOwnerCurrent: () => true, command });
    const coordinator = new WebRtcRecoveryCoordinator();
    const first = coordinator.runPeerless(peerless, f.deps);
    const second = coordinator.runPeerless(peerless, f.deps);
    expect(second).toBe(first);
    await vi.waitFor(() => expect(command).toHaveBeenCalledOnce());
    resolve(replacementOperation(request));
    await expect(first).resolves.toMatchObject({ kind: "replacement_authorized" });
  });

  it("adopts peerless authorization only into a fresh actual peer identity", () => {
    const now = Date.parse("2030-01-01T00:00:40Z");
    const coordinator = new WebRtcRecoveryCoordinator();
    const f = fixture({ now: () => now });
    const authorization = { kind: "replacement_authorized" as const, owner: peerless, revision: 5,
      cycle: { ...cycle, replacementUsed: true, replacementDeadlineAt: "2030-01-01T00:01:00Z" },
      transport: { status: "Negotiating" as const, negotiationEpoch: "5", readinessGeneration: "3", participantReady: false } };
    const next = { ...identity, peerGeneration: 9, epoch: "5", readinessGeneration: "3" };
    expect(coordinator.adoptPeerlessReplacement(peerless, next, authorization, f.deps)).toBe(true);
    expect(coordinator.adoptPeerlessReplacement(peerless, { ...next, peerGeneration: 8 }, authorization, f.deps)).toBe(false);
    expect(coordinator.adoptPeerlessReplacement(peerless, { ...next, peerGeneration: 0 }, authorization, f.deps)).toBe(false);
    expect(coordinator.adoptPeerlessReplacement(peerless, next, authorization, f.deps)).toBe(false);
  });

  it("waits through the passive deadline and reconciles backend replacement eligibility", async () => {
    vi.useFakeTimers();
    try {
      let now = Date.parse("2030-01-01T00:00:10Z");
      const replacementCycle = { ...cycle, replacementEligible: true };
      const reconcile = vi.fn().mockResolvedValueOnce(status({ recovery: cycle })).mockResolvedValueOnce(status({ recovery: replacementCycle }));
      const command = vi.fn(async (request: { requestId: string }) => replacementOperation(request));
      const f = fixture({ now: () => now, isLogicalOwnerCurrent: () => true, reconcile, command });
      const pending = new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps);
      now = Date.parse("2030-01-01T00:00:30Z");
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(pending).resolves.toMatchObject({ kind: "replacement_authorized" });
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(command).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("cancels peerless work at the passive deadline without issuing replacement", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ now: () => Date.parse("2030-01-01T00:00:10Z"), isLogicalOwnerCurrent: () => true });
      const coordinator = new WebRtcRecoveryCoordinator();
      const pending = coordinator.runPeerless(peerless, f.deps);
      coordinator.cancel();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
      expect(f.deps.command).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("does not start a new peerless cycle when an exhausted cycle is backend authoritative", async () => {
    const command = vi.fn();
    const f = fixture({ isLogicalOwnerCurrent: () => true, command,
      reconcile: vi.fn(async () => status({ recovery: { ...cycle, status: "Exhausted" }, recoveryRetryEligible: false })) });
    await expect(new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "backend_exhausted" });
    expect(command).not.toHaveBeenCalled();
  });

  it("starts a new Transport cycle only after explicit retry eligibility is confirmed", async () => {
    const startedCycle = { ...cycle, cycleId: "88888888-8888-4888-8888-888888888888", replacementEligible: true, replacementUsed: false };
    const command = vi.fn()
      .mockImplementationOnce(async (request: { requestId: string }) => ({ requestId: request.requestId, sessionId: identity.sessionId, status: "Connected", revision: 5,
        transport: { status: "Negotiating" as const, negotiationEpoch: "4", readinessGeneration: "2", participantReady: false }, recovery: startedCycle, replay: false }))
      .mockImplementationOnce(async (request: { requestId: string }) => replacementOperation(request, { revision: 6, recovery: { ...cycle,
        cycleId: startedCycle.cycleId, replacementUsed: true, replacementDeadlineAt: "2030-01-01T00:01:00Z" } }));
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), isLogicalOwnerCurrent: () => true, command,
      reconcile: vi.fn(async () => status({ recovery: { ...cycle, status: "Exhausted" }, recoveryRetryEligible: true })) });
    await expect(new WebRtcRecoveryCoordinator().runPeerless(peerless, f.deps)).resolves.toMatchObject({ kind: "replacement_authorized" });
    expect(command).toHaveBeenCalledTimes(2);
    expect(command.mock.calls[0][0]).toMatchObject({ operation: "startTransport", recoveryCycleId: null });
    expect(command.mock.calls[1][0]).toMatchObject({ operation: "requestReplacementNegotiation", recoveryCycleId: startedCycle.cycleId });
  });

  it("transfers an authorized replacement cycle to the newer peer generation and accepts replacement readiness", async () => {
    const coordinator = new WebRtcRecoveryCoordinator();
    const replacementCycle = { ...cycle, replacementUsed: true, replacementEligible: false, replacementDeadlineAt: "2030-01-01T00:01:00Z" };
    const replacementTransport = { status: "Negotiating" as const, negotiationEpoch: "5", readinessGeneration: "3", participantReady: false };
    const authorization: Extract<import("./webrtcRecoveryCoordinator").WebRtcRecoveryResult, { kind: "replacement_authorized" }> = {
      kind: "replacement_authorized", revision: 9, cycle: replacementCycle, transport: replacementTransport,
    };
    const nextIdentity = { ...identity, peerGeneration: 9, epoch: "5", readinessGeneration: "3" };
    const readinessResponse = (request: { requestId: string }): RecoveryOperationResponse => ({ requestId: request.requestId, sessionId: identity.sessionId,
      status: "Connected", revision: 10, transport: replacementTransport, recovery: replacementCycle, replay: false });
    const reconcile = vi.fn(async () => status({ revision: 10, recovery: replacementCycle, transport: replacementTransport }));
    const reportReadiness = vi.fn(async (request: { requestId: string }) => readinessResponse(request));
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), reconcile, reportReadiness });
    expect(coordinator.adoptAuthorizedReplacementPeer(identity, nextIdentity, authorization, f.deps)).toBe(true);
    await expect(coordinator.reportNativeReadiness(nextIdentity, replacementCycle.cycleId, f.deps)).resolves.toBe(true);
    expect(reportReadiness).toHaveBeenCalledOnce();
    expect(reportReadiness).toHaveBeenCalledWith(expect.objectContaining({ report: "participantReady", recoveryCycleId: replacementCycle.cycleId,
      negotiationEpoch: "5", readinessGeneration: "3" }), expect.any(AbortSignal));
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    const completed = { ...replacementCycle, status: "Completed" as const };
    await expect(coordinator.reconcileAuthoritativeStatus(nextIdentity, status({ revision: 11, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "5", readinessGeneration: "3", participantReady: true } })))
      .resolves.toEqual({ kind: "recovered", cycleId: replacementCycle.cycleId, epoch: "5", readinessGeneration: "3" });
  });

  it("rejects replacement readiness before explicit ownership transition or after its deadline", async () => {
    const replacementCycle = { ...cycle, replacementUsed: true, replacementEligible: false, replacementDeadlineAt: "2030-01-01T00:01:00Z" };
    const authorization = { kind: "replacement_authorized" as const, revision: 9, cycle: replacementCycle,
      transport: { status: "Negotiating" as const, negotiationEpoch: "5", readinessGeneration: "3", participantReady: false } };
    const nextIdentity = { ...identity, peerGeneration: 9, epoch: "5", readinessGeneration: "3" };
    const f = fixture({ now: () => Date.parse("2030-01-01T00:01:01Z"), reportReadiness: vi.fn() });
    const coordinator = new WebRtcRecoveryCoordinator();
    expect(coordinator.adoptAuthorizedReplacementPeer(identity, nextIdentity, authorization, f.deps)).toBe(false);
    await expect(coordinator.reportNativeReadiness(nextIdentity, replacementCycle.cycleId, f.deps)).resolves.toBe(false);
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });

  it("starts transport recovery after a completed SignalR-only cycle and records transport loss", async () => {
    const signalCycle: RecoveryCycleStatusResponse = { ...cycle, cycleId: "66666666-6666-4666-8666-666666666666", purpose: "SignalROnly", status: "Completed" };
    const transportCycle: RecoveryCycleStatusResponse = { ...cycle, cycleId: "77777777-7777-4777-8777-777777777777", status: "Active" };
    const reconcile = vi.fn(async () => status({ recovery: signalCycle,
      transport: { status: "Ready", negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: true } }));
    const command = vi.fn(async (request: { requestId: string }) => ({ requestId: request.requestId, sessionId: identity.sessionId, status: "Connected" as const,
      revision: 5, transport: { status: "Ready" as const, negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: true },
      recovery: transportCycle, replay: false }));
    const reportReadiness = vi.fn(async (request: { requestId: string }) => ({ requestId: request.requestId, sessionId: identity.sessionId, status: "Connected" as const,
      revision: 6, transport: { status: "Negotiating" as const, negotiationEpoch: identity.epoch, readinessGeneration: "3", participantReady: false },
      recovery: transportCycle, replay: false }));
    const f = fixture({ reconcile, command, reportReadiness });

    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toMatchObject({ kind: "passive_recovery", cycle: transportCycle,
      transport: { status: "Negotiating", readinessGeneration: "3" } });
    expect(command).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ operation: "startTransport", recoveryCycleId: null }), expect.any(AbortSignal));
    expect(reportReadiness).toHaveBeenCalledOnce();
    expect(reportReadiness).toHaveBeenCalledWith(expect.objectContaining({ report: "transportLost", recoveryCycleId: transportCycle.cycleId }), expect.any(AbortSignal));
  });

  it.each(["peer", "peerless"] as const)("transitions an active SignalR-only cycle to Transport when %s observes transport loss", async (ownerKind) => {
    const signalCycle: RecoveryCycleStatusResponse = { ...cycle, cycleId: "66666666-6666-4666-8666-666666666666", purpose: "SignalROnly", status: "Active" };
    const transportCycle: RecoveryCycleStatusResponse = { ...signalCycle, purpose: "Transport" };
    const reconcile = vi.fn(async () => status({ recovery: signalCycle,
      transport: { status: "Ready", negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: true } }));
    const command = vi.fn(async () => { throw new Error("existing cycle must be joined"); });
    const reportReadiness = vi.fn(async (request: { requestId: string; recoveryCycleId: string }) => ({ requestId: request.requestId,
      sessionId: identity.sessionId, status: "Connected" as const, revision: 5,
      transport: { status: "Negotiating" as const, negotiationEpoch: identity.epoch, readinessGeneration: "3", participantReady: false },
      recovery: transportCycle, replay: false }));
    const f = fixture({ reconcile, command, reportReadiness, isLogicalOwnerCurrent: () => true });
    const coordinator = new WebRtcRecoveryCoordinator();
    const pending = ownerKind === "peer" ? coordinator.run(identity, f.deps) : coordinator.runPeerless(peerless, f.deps);

    await vi.waitFor(() => expect(reportReadiness).toHaveBeenCalledOnce());
    expect(reportReadiness).toHaveBeenCalledWith(expect.objectContaining({ report: "transportLost", recoveryCycleId: signalCycle.cycleId }), expect.any(AbortSignal));
    expect(command).not.toHaveBeenCalled();
    if (ownerKind === "peer") await expect(pending).resolves.toMatchObject({ kind: "passive_recovery", cycle: transportCycle,
      transport: { status: "Negotiating", readinessGeneration: "3" } });
    else {
      coordinator.cancel();
      await expect(pending).resolves.toMatchObject({ kind: "exhausted", reason: "cancelled" });
    }
  });

  it("starts one passive recovery workflow for a valid established interruption", async () => {
    const f = fixture();
    const result = await new WebRtcRecoveryCoordinator().run(identity, f.deps);
    expect(result).toEqual({ kind: "passive_recovery", revision: 4, cycle,
      transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "2", participantReady: false } });
    expect(f.deps.reconcile).toHaveBeenCalledOnce();
    expect(f.onState).toHaveBeenLastCalledWith("passive_recovery", cycle);
  });

  it.each(["Creator", "Joiner"] as const)("allows the %s participant to consume Creator-authorized replacement", async (role) => {
    const command = vi.fn(async (request: { requestId: string }) => replacementOperation(request));
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), reconcile: vi.fn(async () => status({ role })), command });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = await coordinator.run(identity, f.deps);
    expect(command).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ operation: "requestReplacementNegotiation", expectedSessionRevision: 4,
      recoveryCycleId: cycle.cycleId, negotiationEpoch: "4", readinessGeneration: "2" }), expect.any(AbortSignal));
    expect(result).toMatchObject({ kind: "replacement_authorized", cycle: { replacementUsed: true, authorizedNegotiationInitiator: "Creator" } });
    expect(f.onState).toHaveBeenLastCalledWith("replacement_authorized", expect.objectContaining({ authorizedNegotiationInitiator: "Creator" }));
  });

  it("does not request replacement before the passive deadline or without backend eligibility", async () => {
    const earlyCommand = vi.fn();
    const early = fixture({ now: () => Date.parse("2030-01-01T00:00:20Z"), command: earlyCommand });
    await expect(new WebRtcRecoveryCoordinator().run(identity, early.deps)).resolves.toMatchObject({ kind: "passive_recovery" });
    expect(earlyCommand).not.toHaveBeenCalled();

    const ineligibleCommand = vi.fn();
    const ineligible = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), command: ineligibleCommand,
      reconcile: vi.fn(async () => status({ recovery: { ...cycle, replacementEligible: false } })) });
    await expect(new WebRtcRecoveryCoordinator().run(identity, ineligible.deps)).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(ineligibleCommand).not.toHaveBeenCalled();
  });

  it("coalesces concurrent replacement attempts into one authoritative command", async () => {
    let resolve!: (value: RecoveryOperationResponse) => void;
    let replacementRequest!: { requestId: string };
    const response = new Promise<RecoveryOperationResponse>((complete) => { resolve = complete; });
    const command = vi.fn((request: { requestId: string }) => { replacementRequest = request; return response; });
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), command });
    const coordinator = new WebRtcRecoveryCoordinator();
    const first = coordinator.run(identity, f.deps);
    const second = coordinator.run(identity, f.deps);
    expect(second).toBe(first);
    await Promise.resolve();
    expect(command).toHaveBeenCalledOnce();
    resolve(replacementOperation(replacementRequest));
    await expect(first).resolves.toMatchObject({ kind: "replacement_authorized" });
    expect(command).toHaveBeenCalledOnce();
  });

  it.each([
    ["unchanged epoch", (request: { requestId: string }) => replacementOperation(request, { transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })],
    ["mismatched cycle", (request: { requestId: string }) => replacementOperation(request, { recovery: { ...cycle, cycleId: "55555555-5555-4555-8555-555555555555", replacementUsed: true,
      replacementEligible: false, replacementDeadlineAt: "2030-01-01T00:01:00Z" } })],
    ["invalid initiator authorization", (request: { requestId: string }) => replacementOperation(request, { recovery: { ...cycle, replacementUsed: true,
      replacementEligible: false, replacementDeadlineAt: "2030-01-01T00:01:00Z", authorizedNegotiationInitiator: null } })],
  ] as const)("rejects replacement authorization with %s", async (_name, response) => {
    const command = vi.fn(async (request: { requestId: string }) => response(request));
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), command });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it("does not start another cycle or authorize replacement after backend-confirmed exhaustion", async () => {
    const command = vi.fn();
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), command,
      reconcile: vi.fn(async () => status({ recovery: { ...cycle, status: "Exhausted" } })) });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "backend_exhausted" });
    expect(command).not.toHaveBeenCalled();
    expect(f.onState).toHaveBeenLastCalledWith("exhausted");
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it("reconciles an ambiguous replacement command failure without issuing a duplicate", async () => {
    const replacementStatus = replacementOperation({ requestId }).recovery!;
    const reconcile = vi.fn()
      .mockResolvedValueOnce(status())
      .mockResolvedValueOnce(status({ revision: 5, recovery: replacementStatus,
        transport: { status: "Negotiating", negotiationEpoch: "5", readinessGeneration: "3", participantReady: false } }));
    const command = vi.fn(async () => { throw new Error("response was lost"); });
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), reconcile, command });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toMatchObject({ kind: "replacement_authorized" });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenCalledOnce();
  });

  it("reconciles again when a delayed passive-deadline snapshot predates replacement eligibility", async () => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let resolveFirst!: (value: SessionStatusResponse) => void;
    let resolveSecond!: (value: SessionStatusResponse) => void;
    let markSecondReached!: () => void;
    const first = new Promise<SessionStatusResponse>((complete) => { resolveFirst = complete; });
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    const secondReached = new Promise<void>((complete) => { markSecondReached = complete; });
    let count = 0;
    const reconcile = vi.fn(() => { count++; if (count === 1) return first; markSecondReached(); return second; });
    const command = vi.fn(async (request: { requestId: string }) => replacementOperation(request));
    const f = fixture({ now: () => now, reconcile, command });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    now = Date.parse("2030-01-01T00:00:31Z");
    resolveFirst(status({ recovery: { ...cycle, replacementEligible: false } }));
    await secondReached;
    resolveSecond(status({ recovery: { ...cycle, replacementEligible: true } }));
    await expect(result).resolves.toMatchObject({ kind: "replacement_authorized" });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenCalledOnce();
  });

  it("does not infer replacement eligibility when fresh reconciliation still denies it", async () => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let resolveFirst!: (value: SessionStatusResponse) => void;
    let resolveSecond!: (value: SessionStatusResponse) => void;
    let markSecondReached!: () => void;
    const first = new Promise<SessionStatusResponse>((complete) => { resolveFirst = complete; });
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    const secondReached = new Promise<void>((complete) => { markSecondReached = complete; });
    let count = 0;
    const reconcile = vi.fn(() => { count++; if (count === 1) return first; markSecondReached(); return second; });
    const command = vi.fn();
    const f = fixture({ now: () => now, reconcile, command });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    now = Date.parse("2030-01-01T00:00:31Z");
    resolveFirst(status({ recovery: { ...cycle, replacementEligible: false } }));
    await secondReached;
    resolveSecond(status({ recovery: { ...cycle, replacementEligible: false } }));
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(command).not.toHaveBeenCalled();
  });

  it("stops passive-boundary reconciliation when the overall deadline expires", async () => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let resolveFirst!: (value: SessionStatusResponse) => void;
    let resolveSecond!: (value: SessionStatusResponse) => void;
    let markSecondReached!: () => void;
    const first = new Promise<SessionStatusResponse>((complete) => { resolveFirst = complete; });
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    const secondReached = new Promise<void>((complete) => { markSecondReached = complete; });
    let count = 0;
    const reconcile = vi.fn(() => { count++; if (count === 1) return first; markSecondReached(); return second; });
    const command = vi.fn();
    const f = fixture({ now: () => now, reconcile, command });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    now = Date.parse("2030-01-01T00:00:31Z");
    resolveFirst(status({ recovery: { ...cycle, replacementEligible: false } }));
    await secondReached;
    now = Date.parse("2030-01-01T00:02:01Z");
    resolveSecond(status({ recovery: { ...cycle, replacementEligible: true } }));
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "deadline" });
    expect(command).not.toHaveBeenCalled();
  });

  it.each(["cancelled", "superseded"] as const)("stops passive-boundary work when it is %s during fresh reconciliation", async (ending) => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let resolveFirst!: (value: SessionStatusResponse) => void;
    let resolveSecond!: (value: SessionStatusResponse) => void;
    let markSecondReached!: () => void;
    const first = new Promise<SessionStatusResponse>((complete) => { resolveFirst = complete; });
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    const secondReached = new Promise<void>((complete) => { markSecondReached = complete; });
    let count = 0;
    const reconcile = vi.fn(() => { count++; if (count === 1) return first; markSecondReached(); return second; });
    const command = vi.fn();
    const f = fixture({ now: () => now, reconcile, command });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = coordinator.run(identity, f.deps);
    now = Date.parse("2030-01-01T00:00:31Z");
    resolveFirst(status({ recovery: { ...cycle, replacementEligible: false } }));
    await secondReached;
    if (ending === "cancelled") coordinator.cancel();
    resolveSecond(ending === "cancelled"
      ? status({ recovery: { ...cycle, replacementEligible: true } })
      : status({ revision: 5, recovery: { ...cycle, cycleId: "55555555-5555-4555-8555-555555555555", replacementEligible: true } }));
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: ending === "cancelled" ? "cancelled" : "stale" });
    expect(command).not.toHaveBeenCalled();
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it("does not let readiness reconciliation for another generation consume pending authorization", async () => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    const currentIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(currentIdentity, cycle.cycleId, f.deps);
    const ready = status({ revision: 6, recovery: completed, transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus({ ...currentIdentity, readinessGeneration: "4" }, ready)).resolves.toBeNull();
    await expect(coordinator.reconcileAuthoritativeStatus(identity, ready)).resolves.toBeNull();
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    await expect(coordinator.reconcileAuthoritativeStatus(currentIdentity, ready)).resolves.toMatchObject({ kind: "recovered", readinessGeneration: "3" });
    expect(f.onState).toHaveBeenCalledTimes(1);
  });

  it("does not coalesce recovery workflows with different readiness generations", async () => {
    let resolveFirst!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolveFirst = complete; });
    const firstFixture = fixture({ reconcile: vi.fn(() => pending) });
    const secondFixture = fixture();
    const coordinator = new WebRtcRecoveryCoordinator();
    const first = coordinator.run(identity, firstFixture.deps);
    const secondIdentity = { ...identity, readinessGeneration: "3" };
    const second = coordinator.run(secondIdentity, secondFixture.deps);
    expect(second).not.toBe(first);
    await expect(second).resolves.toMatchObject({ kind: "passive_recovery" });
    resolveFirst(status());
    await expect(first).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
  });

  it("does not report participant readiness when the passive deadline expires during reconciliation", async () => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const reportReadiness = vi.fn();
    const f = fixture({ now: () => now, reconcile: vi.fn(() => pending), reportReadiness });
    const result = new WebRtcRecoveryCoordinator().reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, f.deps);
    now = Date.parse("2030-01-01T00:00:31Z");
    resolve(status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } }));
    await expect(result).resolves.toBe(false);
    expect(reportReadiness).not.toHaveBeenCalled();
  });

  it("does not issue a recovery command when overall deadline expires during reconciliation", async () => {
    let now = Date.parse("2030-01-01T00:00:10Z");
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const command = vi.fn();
    const f = fixture({ now: () => now, reconcile: vi.fn(() => pending), command });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    now = Date.parse("2030-01-01T00:03:00Z");
    resolve(status());
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "deadline" });
    expect(command).not.toHaveBeenCalled();
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });

  it("rejects work resumed after simulated browser suspension expired a started cycle", async () => {
    let now = Date.parse("2030-01-01T00:00:10Z");
    let resolve!: (value: RecoveryOperationResponse) => void;
    let startRequest!: { requestId: string };
    const pending = new Promise<RecoveryOperationResponse>((complete) => { resolve = complete; });
    const command = vi.fn((request: { requestId: string }) => { startRequest = request; return pending; });
    const reportReadiness = vi.fn();
    const f = fixture({ now: () => now, reconcile: vi.fn(async () => status({ recovery: null })), command, reportReadiness });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    await Promise.resolve();
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ operation: "startTransport" }), expect.any(AbortSignal));
    now = Date.parse("2030-01-01T00:03:00Z");
    resolve({ ...operation(startRequest), transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "2", participantReady: true } });
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "deadline" });
    expect(reportReadiness).not.toHaveBeenCalled();
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it.each([
    ["replacement", Date.parse("2030-01-01T00:01:05Z")],
    ["overall", Date.parse("2030-01-01T00:02:05Z")],
  ] as const)("does not publish replacement authorization delivered after the %s deadline", async (_deadline, expiredAt) => {
    let now = Date.parse("2030-01-01T00:00:40Z");
    let resolve!: (value: RecoveryOperationResponse) => void;
    let replacementRequest!: { requestId: string };
    const pending = new Promise<RecoveryOperationResponse>((complete) => { resolve = complete; });
    const command = vi.fn((request: { requestId: string }) => { replacementRequest = request; return pending; });
    const f = fixture({ now: () => now, command });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    await Promise.resolve();
    expect(command).toHaveBeenCalledOnce();
    now = expiredAt;
    resolve(replacementOperation(replacementRequest));
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it("does not publish late replacement authorization after cancellation", async () => {
    let resolve!: (value: RecoveryOperationResponse) => void;
    let replacementRequest!: { requestId: string };
    const pending = new Promise<RecoveryOperationResponse>((complete) => { resolve = complete; });
    const command = vi.fn((request: { requestId: string }) => { replacementRequest = request; return pending; });
    const f = fixture({ now: () => Date.parse("2030-01-01T00:00:40Z"), command });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = coordinator.run(identity, f.deps);
    await Promise.resolve();
    expect(command).toHaveBeenCalledOnce();
    coordinator.cancel();
    resolve(replacementOperation(replacementRequest));
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
    expect(f.onState).not.toHaveBeenCalledWith("replacement_authorized", expect.anything());
  });

  it.each(["cancelled", "terminal"] as const)("prevents late bilateral recovery success after local readiness and %s state", async (ending) => {
    let releaseSecond!: () => void;
    const secondReached = new Promise<void>((complete) => { releaseSecond = complete; });
    let resolveSecond!: (value: SessionStatusResponse) => void;
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    let reconciliations = 0;
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => {
      reconciliations++;
      if (reconciliations === 1) return status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } });
      releaseSecond();
      return ending === "cancelled" ? second : status({ status: "Expired", revision: 6 });
    }), reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    const ready = coordinator.reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, f.deps);
    await secondReached;
    if (ending === "cancelled") {
      coordinator.cancel();
      resolveSecond(status({ revision: 6, recovery: completed,
        transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }));
    }
    await expect(ready).resolves.toBe(true);
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
  });

  it("recognizes authoritative Completed/Ready established before expiry after delayed reconciliation", async () => {
    let now = Date.parse("2030-01-01T00:00:29Z");
    let releaseSecond!: () => void;
    const secondReached = new Promise<void>((complete) => { releaseSecond = complete; });
    let resolveSecond!: (value: SessionStatusResponse) => void;
    const second = new Promise<SessionStatusResponse>((complete) => { resolveSecond = complete; });
    let reconciliations = 0;
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ now: () => now, reconcile: vi.fn(async () => {
      reconciliations++;
      if (reconciliations === 1) return status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } });
      releaseSecond();
      return second;
    }), reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const ready = new WebRtcRecoveryCoordinator().reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, f.deps);
    await secondReached;
    now = Date.parse("2030-01-01T00:03:00Z");
    resolveSecond(status({ revision: 6, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }));
    await expect(ready).resolves.toBe(true);
    expect(f.onState).toHaveBeenCalledWith("recovered", completed);
  });

  it("reports transport loss and starts a cycle using authoritative epoch and generation", async () => {
    const requestIds = [requestId, "55555555-5555-4555-8555-555555555555"];
    const command = vi.fn(async (request: { requestId: string }) => ({ ...operation(request, cycle, identity.readinessGeneration),
      transport: { status: "Ready" as const, negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration, participantReady: true } }));
    const reportReadiness = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const f = fixture({ reconcile: vi.fn(async () => status({ recovery: null })), command, reportReadiness, requestId: () => requestIds.shift()! });
    const result = await new WebRtcRecoveryCoordinator().run(identity, f.deps);
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ operation: "startTransport", negotiationEpoch: "4", readinessGeneration: "2" }), expect.any(AbortSignal));
    expect(reportReadiness).toHaveBeenCalledWith(expect.objectContaining({ report: "transportLost", recoveryCycleId: cycle.cycleId, negotiationEpoch: "4" }), expect.any(AbortSignal));
    expect(result).toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
  });

  it("joins an existing applicable transport cycle without duplicate loss reporting", async () => {
    const command = vi.fn(); const reportReadiness = vi.fn();
    const f = fixture({ command, reportReadiness });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
    expect(command).not.toHaveBeenCalled(); expect(reportReadiness).not.toHaveBeenCalled();
  });

  it("reports loss for an existing cycle when authoritative transport is still Ready at the captured counters", async () => {
    const reportReadiness = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "2", participantReady: true } })), reportReadiness });
    const result = await new WebRtcRecoveryCoordinator().run(identity, f.deps);
    expect(reportReadiness).toHaveBeenCalledWith(expect.objectContaining({ report: "transportLost", recoveryCycleId: cycle.cycleId,
      negotiationEpoch: "4", readinessGeneration: "2" }), expect.any(AbortSignal));
    expect(result).toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
  });

  it("reports valid fresh native readiness once without declaring recovery successful", async () => {
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await expect(coordinator.run(identity, f.deps)).resolves.toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    const report = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const readyDeps = { ...f.deps, reportReadiness: report };
    await expect(coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, readyDeps)).resolves.toBe(true);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ report: "participantReady", recoveryCycleId: cycle.cycleId, readinessGeneration: "3" }), expect.any(AbortSignal));
  });

  it.each(["Creator", "Joiner"] as const)("reports locally recovered readiness for backend passive Negotiating as %s", async (role) => {
    const passive = status({ role, revision: 5, transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } });
    const localReady = status({ role, revision: 6, transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    const reconcile = vi.fn().mockResolvedValueOnce(passive).mockResolvedValueOnce(passive).mockResolvedValue(localReady);
    const report = vi.fn(async (request: { requestId: string }) => ({ ...operation(request, cycle, "3"),
      transport: { status: "Negotiating" as const, negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }));
    const f = fixture({ reconcile, reportReadiness: report });
    const coordinator = new WebRtcRecoveryCoordinator();
    await expect(coordinator.run(identity, f.deps)).resolves.toMatchObject({ kind: "passive_recovery", transport: passive.transport });
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await expect(coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps)).resolves.toBe(true);
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ report: "participantReady", recoveryCycleId: cycle.cycleId,
      negotiationEpoch: "4", readinessGeneration: "3" }), expect.any(AbortSignal));
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
  });

  it("keeps accepted participantReady pending until the backend confirms both participants", async () => {
    const before = status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } });
    const afterOneParticipant = status({ revision: 6, transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    const reconcile = vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValue(afterOneParticipant);
    const f = fixture({ reconcile,
      reportReadiness: vi.fn(async (request: { requestId: string }) => ({ ...operation(request, cycle, "3"),
        transport: { status: "Negotiating" as const, negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } })) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    const result = await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    expect(result).toBe(true);
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 6, recovery: { ...cycle, status: "Completed" },
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }))).resolves.toMatchObject({ kind: "recovered" });
  });

  it("does not treat replacement negotiation as passive readiness without an ownership transition", async () => {
    const replacementCycle = { ...cycle, replacementUsed: true, replacementEligible: false,
      replacementDeadlineAt: "2030-01-01T00:01:00Z" };
    const nextIdentity = { ...identity, peerGeneration: 9, epoch: "5", readinessGeneration: "3" };
    const report = vi.fn();
    const f = fixture({ reconcile: vi.fn(async () => status({ recovery: replacementCycle,
      transport: { status: "Negotiating", negotiationEpoch: "5", readinessGeneration: "3", participantReady: false } })), reportReadiness: report });
    await expect(new WebRtcRecoveryCoordinator().reportNativeReadiness(nextIdentity, cycle.cycleId, f.deps)).resolves.toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it("publishes passive recovery after matching Completed cycle and authoritative Ready transport", async () => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const result = await coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 6, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }));
    expect(result).toEqual({ kind: "recovered", cycleId: cycle.cycleId, epoch: "4", readinessGeneration: "3" });
    expect(f.onState).toHaveBeenLastCalledWith("recovered", completed);
  });

  it("publishes matching Ready snapshots only once", async () => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const ready = status({ revision: 6, recovery: completed, transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, ready)).resolves.toMatchObject({ kind: "recovered" });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, ready)).resolves.toBeNull();
    expect(f.onState.mock.calls.filter(([state]) => state === "recovered")).toHaveLength(1);
  });

  it("invalidates old authorization when a newer snapshot supersedes its recovery cycle", async () => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    expect(await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps)).toBe(true);
    const wrongCycle = status({ revision: 6, recovery: { ...completed, cycleId: "55555555-5555-4555-8555-555555555555" },
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, wrongCycle)).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 7, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }))).resolves.toBeNull();
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    expect(f.onState).not.toHaveBeenCalledWith("exhausted", expect.anything());
    expect(f.deps.command).not.toHaveBeenCalled();
  });

  it("ignores an older mismatched-cycle snapshot without invalidating current pending authorization", async () => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const old = status({ revision: 4, recovery: { ...completed, cycleId: "55555555-5555-4555-8555-555555555555" },
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, old)).resolves.toBeNull();
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 7, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }))).resolves.toMatchObject({ kind: "recovered" });
  });

  it("does not publish or label the superseding cycle exhausted when old authorization is invalidated", async () => {
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const superseding = status({ revision: 6, recovery: { ...cycle, cycleId: "55555555-5555-4555-8555-555555555555" },
      transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "4", participantReady: false } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, superseding)).resolves.toEqual({ kind: "exhausted", reason: "stale" });
    expect(f.onState).not.toHaveBeenCalledWith("exhausted");
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 7, recovery: { ...cycle, status: "Completed" },
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }))).resolves.toBeNull();
    expect(f.deps.command).not.toHaveBeenCalled();
  });

  it.each([
    ["epoch", { negotiationEpoch: "5", readinessGeneration: "3" }],
    ["readiness generation", { negotiationEpoch: "4", readinessGeneration: "4" }],
  ] as const)("rejects a mismatched %s without consuming pending authorization", async (_label, counters) => {
    const completed = { ...cycle, status: "Completed" as const };
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const mismatch = status({ revision: 6, recovery: completed, transport: { status: "Ready", ...counters, participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, mismatch)).resolves.toBeNull();
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 7, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }))).resolves.toMatchObject({ kind: "recovered" });
  });

  it.each(["session", "peer"] as const)("rejects completion after %s owner becomes obsolete", async (owner) => {
    const completed = { ...cycle, status: "Completed" as const };
    let current = true;
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")),
      isSessionOwnerCurrent: () => owner === "session" ? current : true, isPeerOwnerCurrent: () => owner === "peer" ? current : true });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    current = false;
    const result = await coordinator.reconcileAuthoritativeStatus(readyIdentity, status({ revision: 6, recovery: completed,
      transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } }));
    expect(result).toBeNull();
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
  });

  it("does not let an older revision override pending readiness or publish success", async () => {
    const f = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } })),
      reportReadiness: vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3")) });
    const coordinator = new WebRtcRecoveryCoordinator();
    await coordinator.run(identity, f.deps);
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    await coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const older = status({ revision: 4, recovery: { ...cycle, status: "Completed" }, transport: { status: "Ready", negotiationEpoch: "4", readinessGeneration: "3", participantReady: true } });
    await expect(coordinator.reconcileAuthoritativeStatus(readyIdentity, older)).resolves.toBeNull();
    expect(f.onState).not.toHaveBeenCalledWith("recovered", expect.anything());
  });

  it("coalesces concurrent duplicate native readiness notifications", async () => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const report = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const f = fixture({ reconcile: vi.fn(() => pending), reportReadiness: report });
    const coordinator = new WebRtcRecoveryCoordinator();
    const readyIdentity = { ...identity, readinessGeneration: "3" };
    const one = coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    const two = coordinator.reportNativeReadiness(readyIdentity, cycle.cycleId, f.deps);
    resolve(status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } }));
    expect(await one).toBe(true); expect(await two).toBe(false); expect(report).toHaveBeenCalledOnce();
  });

  it("rejects obsolete peer and readiness-generation notifications", async () => {
    const report = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const f = fixture({ isPeerOwnerCurrent: () => false, reportReadiness: report });
    const coordinator = new WebRtcRecoveryCoordinator();
    await expect(coordinator.reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, f.deps)).resolves.toBe(false);
    const stale = fixture({ reconcile: vi.fn(async () => status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "4", participantReady: false } })), reportReadiness: report });
    await expect(coordinator.reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, stale.deps)).resolves.toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it("cancellation while reconciling native readiness prevents a readiness report", async () => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const report = vi.fn(async (request: { requestId: string }) => operation(request, cycle, "3"));
    const f = fixture({ reconcile: vi.fn(() => pending), reportReadiness: report });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = coordinator.reportNativeReadiness({ ...identity, readinessGeneration: "3" }, cycle.cycleId, f.deps);
    coordinator.cancel(); resolve(status({ transport: { status: "Negotiating", negotiationEpoch: "4", readinessGeneration: "3", participantReady: false } }));
    await expect(result).resolves.toBe(false); expect(report).not.toHaveBeenCalled();
  });

  it("coalesces concurrent interruption events into one workflow", async () => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const f = fixture({ reconcile: vi.fn(() => pending) });
    const coordinator = new WebRtcRecoveryCoordinator();
    const first = coordinator.run(identity, f.deps);
    const second = coordinator.run(identity, f.deps);
    expect(second).toBe(first);
    expect(f.deps.reconcile).toHaveBeenCalledOnce();
    resolve(status());
    await expect(first).resolves.toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
  });

  it("rejects recovery when session ownership is invalid", async () => {
    const f = fixture({ isSessionOwnerCurrent: () => false });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "invalid_owner" });
    expect(f.reconcile).not.toHaveBeenCalled();
  });

  it("rejects recovery when local peer ownership is obsolete", async () => {
    const f = fixture({ isPeerOwnerCurrent: () => false });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "invalid_owner" });
    expect(f.reconcile).not.toHaveBeenCalled();
  });

  it("gives terminal logical session state precedence over recovery", async () => {
    const f = fixture({ reconcile: vi.fn(async () => status({ status: "Expired", recovery: cycle })) });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "terminal" });
    expect(f.onState).toHaveBeenLastCalledWith("terminal");
    expect(f.deps.command).not.toHaveBeenCalled();
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });

  it("cancellation during status reconciliation suppresses late state publication and commands", async () => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const f = fixture({ reconcile: vi.fn(() => pending) });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = coordinator.run(identity, f.deps);
    coordinator.cancel();
    resolve(status());
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
    expect(f.onState).toHaveBeenCalledTimes(1);
    expect(f.deps.command).not.toHaveBeenCalled();
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });

  it.each(["session owner", "local peer"] as const)("rejects a pending response after %s replacement", async (owner) => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    let current = true;
    const f = fixture({ reconcile: vi.fn(() => pending),
      isSessionOwnerCurrent: () => owner === "session owner" ? current : true,
      isPeerOwnerCurrent: () => owner === "local peer" ? current : true });
    const result = new WebRtcRecoveryCoordinator().run(identity, f.deps);
    current = false;
    resolve(status());
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "invalid_owner" });
    expect(f.onState).toHaveBeenCalledTimes(1);
    expect(f.deps.command).not.toHaveBeenCalled();
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });

  it("does not let an older workflow publish after a newer peer workflow replaces it", async () => {
    let resolveOld!: (value: SessionStatusResponse) => void;
    const oldPending = new Promise<SessionStatusResponse>((complete) => { resolveOld = complete; });
    let oldOwner = true;
    const old = fixture({ reconcile: vi.fn(() => oldPending), isPeerOwnerCurrent: () => oldOwner });
    const coordinator = new WebRtcRecoveryCoordinator();
    const oldResult = coordinator.run(identity, old.deps);
    oldOwner = false;
    const newerIdentity = { ...identity, peerGeneration: identity.peerGeneration + 1 };
    const newer = fixture();
    const newResult = coordinator.run(newerIdentity, newer.deps);
    resolveOld(status());
    await expect(oldResult).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
    await expect(newResult).resolves.toMatchObject({ kind: "passive_recovery", cycle: { cycleId: cycle.cycleId } });
    expect(old.onState).toHaveBeenCalledTimes(1);
    expect(newer.onState).toHaveBeenLastCalledWith("passive_recovery", cycle);
  });

  it("rejects expired recovery cycles before publishing passive or replacement authorization", async () => {
    const f = fixture({ now: () => Date.parse("2030-01-01T00:03:00Z") });
    await expect(new WebRtcRecoveryCoordinator().run(identity, f.deps)).resolves.toEqual({ kind: "exhausted", reason: "deadline" });
    expect(f.onState).toHaveBeenLastCalledWith("exhausted");
  });

  it("disposal cancels pending work and is safe to repeat", async () => {
    let resolve!: (value: SessionStatusResponse) => void;
    const pending = new Promise<SessionStatusResponse>((complete) => { resolve = complete; });
    const f = fixture({ reconcile: vi.fn(() => pending) });
    const coordinator = new WebRtcRecoveryCoordinator();
    const result = coordinator.run(identity, f.deps);
    coordinator.dispose();
    coordinator.dispose();
    resolve(status());
    await expect(result).resolves.toEqual({ kind: "exhausted", reason: "cancelled" });
    expect(f.onState).toHaveBeenCalledTimes(1);
    expect(f.deps.command).not.toHaveBeenCalled();
    expect(f.deps.reportReadiness).not.toHaveBeenCalled();
  });
});
