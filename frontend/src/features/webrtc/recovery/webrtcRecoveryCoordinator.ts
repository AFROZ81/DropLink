import type { RecoveryCycleStatusResponse, RecoveryOperationResponse, SessionStatusResponse, SessionTransportResponse } from "../../session/model/sessionContracts";
import type { RecoveryCommandRequest, RecoveryReadinessRequest } from "../../session/api/sessionApi";

export type WebRtcRecoveryState = "idle" | "reconciling" | "passive_recovery" | "replacement_authorized" | "recovered" | "exhausted" | "terminal" | "cancelled" | "stale" | "command_failed";
export type WebRtcRecoveryResult =
  | { kind: "passive_recovery"; revision: number; cycle: RecoveryCycleStatusResponse; transport: SessionTransportResponse }
  | { kind: "recovered"; cycleId: string; epoch: string; readinessGeneration: string }
  | { kind: "replacement_authorized"; revision: number; cycle: RecoveryCycleStatusResponse; transport: SessionTransportResponse }
  | { kind: "exhausted"; reason: "invalid_owner" | "terminal" | "deadline" | "backend_exhausted" | "unauthorized" | "stale" | "command_failed" | "cancelled" };
export type WebRtcPeerlessRecoveryResult =
  | { kind: "replacement_authorized"; owner: WebRtcPeerlessRecoveryIdentity; revision: number; cycle: RecoveryCycleStatusResponse; transport: SessionTransportResponse }
  | { kind: "exhausted"; reason: "invalid_owner" | "terminal" | "deadline" | "backend_exhausted" | "ineligible" | "cooldown" | "stale" | "command_failed" | "cancelled" };

export interface WebRtcRecoveryIdentity { sessionId: string; sessionGeneration: number; peerGeneration: number; epoch: string; readinessGeneration: string; }
/** Logical-session-only ownership. It deliberately contains no peer generation or native-resource identity. */
export interface WebRtcPeerlessRecoveryIdentity {
  sessionId: string; sessionGeneration: number; epoch: string; readinessGeneration: string; nextPeerGeneration: number;
  /** Last binding held by a native peer, retained separately from the latest authoritative counters. */
  previousPeerBinding?: { epoch: string; readinessGeneration: string } | null;
}
export interface WebRtcRecoveryDependencies {
  isSessionOwnerCurrent(identity: WebRtcRecoveryIdentity): boolean;
  isPeerOwnerCurrent(identity: WebRtcRecoveryIdentity): boolean;
  isLogicalOwnerCurrent?(identity: WebRtcPeerlessRecoveryIdentity): boolean;
  reconcile(signal: AbortSignal): Promise<SessionStatusResponse>;
  command(request: RecoveryCommandRequest, signal: AbortSignal): Promise<RecoveryOperationResponse>;
  reportReadiness(request: RecoveryReadinessRequest, signal: AbortSignal): Promise<RecoveryOperationResponse>;
  onState(state: WebRtcRecoveryState, cycle?: RecoveryCycleStatusResponse): void;
  now?: () => number;
  requestId?: () => string;
}

/** Orchestrates authoritative state only; SessionProvider and the controller retain resource ownership. */
export class WebRtcRecoveryCoordinator {
  private active: { kind: "peer"; identity: WebRtcRecoveryIdentity; controller: AbortController; promise: Promise<WebRtcRecoveryResult> } |
    { kind: "peerless"; identity: WebRtcPeerlessRecoveryIdentity; controller: AbortController; promise: Promise<WebRtcPeerlessRecoveryResult> } | null = null;
  private readinessReports = new Set<string>();
  private readinessControllers = new Set<AbortController>();
  private pendingReadiness = new Map<string, { identity: WebRtcRecoveryIdentity; cycleId: string; epoch: string; readinessGeneration: string; deps: WebRtcRecoveryDependencies; revision: number; phase: "passive" | "replacement"; phaseDeadline: number; deadline: number }>();
  private replacementBindings = new Map<string, { cycleId: string; epoch: string; readinessGeneration: string; replacementDeadline: number; deadline: number }>();
  private replacementAttempts = new Set<string>();
  private peerlessAdoptions = new Set<string>();

  run(identity: WebRtcRecoveryIdentity, dependencies: WebRtcRecoveryDependencies): Promise<WebRtcRecoveryResult> {
    if (this.active?.kind === "peer" && sameIdentity(this.active.identity, identity)) return this.active.promise;
    this.cancel();
    const controller = new AbortController();
    const promise = this.execute(identity, dependencies, controller.signal).finally(() => {
      if (this.active?.controller === controller) this.active = null;
    });
    this.active = { kind: "peer", identity, controller, promise };
    return promise;
  }

  /** Explicit retry path for a valid logical owner whose failed native peer was already retired. */
  runPeerless(identity: WebRtcPeerlessRecoveryIdentity, dependencies: WebRtcRecoveryDependencies, options: { allowStart?: boolean } = {}): Promise<WebRtcPeerlessRecoveryResult> {
    if (this.active?.kind === "peerless" && samePeerlessIdentity(this.active.identity, identity)) return this.active.promise;
    this.cancel();
    const controller = new AbortController();
    const promise = this.executePeerless(identity, dependencies, controller.signal, options.allowStart !== false).finally(() => {
      if (this.active?.controller === controller) this.active = null;
    });
    this.active = { kind: "peerless", identity, controller, promise };
    return promise;
  }

  cancel(): void { this.active?.controller.abort(); this.active = null; for (const controller of this.readinessControllers) controller.abort(); this.readinessControllers.clear(); this.pendingReadiness.clear(); this.replacementBindings.clear(); }
  invalidatePeer(identity: WebRtcRecoveryIdentity): void {
    if (this.active?.kind === "peer" && sameIdentity(this.active.identity, identity)) { this.active.controller.abort(); this.active = null; }
    for (const controller of this.readinessControllers) controller.abort();
    this.readinessControllers.clear();
    for (const [key, pending] of this.pendingReadiness) if (sameIdentity(pending.identity, identity)) this.pendingReadiness.delete(key);
    this.replacementBindings.delete(identityKey(identity));
    const prefix = `${identity.sessionId}:${identity.sessionGeneration}:${identity.peerGeneration}:`;
    for (const key of this.readinessReports) if (key.startsWith(prefix)) this.readinessReports.delete(key);
  }
  dispose(): void { this.cancel(); this.readinessReports.clear(); this.replacementAttempts.clear(); this.replacementBindings.clear(); this.peerlessAdoptions.clear(); }

  /** Adopts an authorized peerless replacement into a real, newly allocated peer generation. */
  adoptPeerlessReplacement(owner: WebRtcPeerlessRecoveryIdentity, next: WebRtcRecoveryIdentity,
    authorization: Extract<WebRtcPeerlessRecoveryResult, { kind: "replacement_authorized" }>, deps: WebRtcRecoveryDependencies): boolean {
    const now = (deps.now ?? Date.now)();
    const adoptionKey = `${owner.sessionId}:${owner.sessionGeneration}:${authorization.cycle.cycleId}`;
    const previousBinding = owner.previousPeerBinding;
    if (this.peerlessAdoptions.has(adoptionKey) || !samePeerlessIdentity(owner, authorization.owner) || next.sessionId !== owner.sessionId || next.sessionGeneration !== owner.sessionGeneration ||
        next.peerGeneration < owner.nextPeerGeneration || !previousBinding || !this.isCounterAdvanced(next.epoch, previousBinding.epoch) ||
        !this.isCounterAdvanced(next.readinessGeneration, previousBinding.readinessGeneration) || next.epoch !== authorization.transport.negotiationEpoch ||
        next.readinessGeneration !== authorization.transport.readinessGeneration || authorization.cycle.status !== "Active" ||
        authorization.cycle.purpose !== "Transport" || !authorization.cycle.replacementUsed ||
        authorization.cycle.authorizedNegotiationInitiator !== "Creator" || authorization.transport.status !== "Negotiating" ||
        !authorization.cycle.replacementDeadlineAt || Date.parse(authorization.cycle.replacementDeadlineAt) <= now ||
        Date.parse(authorization.cycle.deadlineAt) <= now || !deps.isSessionOwnerCurrent(next) || !deps.isPeerOwnerCurrent(next)) return false;
    const key = identityKey(next);
    this.readinessReports.delete(key);
    this.replacementBindings.set(key, { cycleId: authorization.cycle.cycleId, epoch: next.epoch, readinessGeneration: next.readinessGeneration,
      replacementDeadline: Date.parse(authorization.cycle.replacementDeadlineAt), deadline: Date.parse(authorization.cycle.deadlineAt) });
    this.peerlessAdoptions.add(adoptionKey);
    return true;
  }

  private async executePeerless(identity: WebRtcPeerlessRecoveryIdentity, deps: WebRtcRecoveryDependencies, signal: AbortSignal, allowStart: boolean): Promise<WebRtcPeerlessRecoveryResult> {
    const now = deps.now ?? Date.now;
    const current = () => !signal.aborted && !!deps.isLogicalOwnerCurrent?.(identity);
    const fail = (reason: Extract<WebRtcPeerlessRecoveryResult, { kind: "exhausted" }>['reason']): WebRtcPeerlessRecoveryResult =>
      ({ kind: "exhausted", reason });
    const waitUntil = (deadline: number): Promise<boolean> => new Promise((resolve) => {
      const remaining = deadline - now();
      if (remaining <= 0) { resolve(true); return; }
      const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(true); }, remaining);
      const abort = () => { clearTimeout(timer); resolve(false); };
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
      const firstReconcileStartedAt = now();
      let status = await deps.reconcile(signal);
      if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
      if (status.sessionId !== identity.sessionId || status.status !== "Connected" || status.permission !== "Approved" || !status.transport) {
        return status.sessionId === identity.sessionId && (status.status === "Closed" || status.status === "Expired" || status.status === "Failed")
          ? fail("terminal") : fail("stale");
      }
      let transport = status.transport;
      let cycle = status.recovery;
      // The provider can rebase its logical identity from this same fresh snapshot
      // before calling us. In that case the authorized counters already equal the
      // identity, so detect a replacement against the separately retained native
      // binding before the ordinary counter-mismatch path below.
      const previousBinding = identity.previousPeerBinding;
      if (cycle?.status === "Active" && cycle.purpose === "Transport" && cycle.replacementUsed &&
          transport.status === "Negotiating" && transport.negotiationEpoch === identity.epoch &&
          transport.readinessGeneration === identity.readinessGeneration && previousBinding &&
          this.isCounterAdvanced(transport.negotiationEpoch, previousBinding.epoch) &&
          this.isCounterAdvanced(transport.readinessGeneration, previousBinding.readinessGeneration) &&
          cycle.authorizedNegotiationInitiator === "Creator" && cycle.replacementDeadlineAt &&
          now() < Date.parse(cycle.replacementDeadlineAt) && now() < Date.parse(cycle.deadlineAt)) {
        return { kind: "replacement_authorized", owner: identity, revision: status.revision, cycle, transport };
      }
      if (transport.negotiationEpoch !== identity.epoch || transport.readinessGeneration !== identity.readinessGeneration) {
        if (cycle?.status === "Active" && cycle.purpose === "Transport" && cycle.replacementUsed && transport.status === "Negotiating" &&
            this.isCounterAdvanced(transport.negotiationEpoch, identity.epoch) && this.isCounterAdvanced(transport.readinessGeneration, identity.readinessGeneration) &&
            cycle.authorizedNegotiationInitiator === "Creator" && cycle.replacementDeadlineAt && now() < Date.parse(cycle.replacementDeadlineAt) && now() < Date.parse(cycle.deadlineAt))
          return { kind: "replacement_authorized", owner: identity, revision: status.revision, cycle, transport };
        return fail("stale");
      }
      // A reconciliation begun before the passive boundary may complete after
      // suspension/deadline passage; fetch a fresh backend snapshot before deciding eligibility.
      if (cycle?.status === "Active" && cycle.purpose === "Transport" && firstReconcileStartedAt < Date.parse(cycle.passiveDeadlineAt) &&
          now() >= Date.parse(cycle.passiveDeadlineAt)) {
        status = await deps.reconcile(signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        if (status.status === "Closed" || status.status === "Expired" || status.status === "Failed") return fail("terminal");
        if (status.sessionId !== identity.sessionId || status.status !== "Connected" || status.permission !== "Approved" ||
            status.recovery?.cycleId !== cycle.cycleId || !status.transport) return fail("stale");
        cycle = status.recovery;
        if (cycle.status === "Exhausted") return fail("backend_exhausted");
      }
      if (cycle?.status === "Exhausted" && !status.recoveryRetryEligible) return fail("backend_exhausted");
      if (cycle?.status === "Active" && cycle.purpose !== "Transport" && cycle.purpose !== "SignalROnly") return fail("ineligible");
      if (cycle?.status === "Active" && cycle.purpose === "SignalROnly" && transport.status !== "Ready") {
        const transition: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "startTransport",
          expectedSessionRevision: status.revision, recoveryCycleId: cycle.cycleId, negotiationEpoch: transport.negotiationEpoch,
          readinessGeneration: transport.readinessGeneration };
        const transitioned = await deps.command(transition, signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        if (transitioned.requestId !== transition.requestId || transitioned.sessionId !== identity.sessionId || !transitioned.transport ||
            transitioned.recovery?.cycleId !== cycle.cycleId || transitioned.recovery.status !== "Active" || transitioned.recovery.purpose !== "Transport" ||
            transitioned.transport.negotiationEpoch !== transport.negotiationEpoch || transitioned.revision <= status.revision) return fail("stale");
        status = { ...status, revision: transitioned.revision, transport: transitioned.transport, recovery: transitioned.recovery };
        transport = transitioned.transport;
        cycle = transitioned.recovery;
      }
      if (!cycle || cycle.status !== "Active") {
        if (!allowStart) return fail("ineligible");
        if (!status.recoveryRetryEligible)
          return fail(cycle?.cooldownUntil && Date.parse(cycle.cooldownUntil) > now() ? "cooldown" : cycle?.status === "Exhausted" ? "backend_exhausted" : "ineligible");
        const request: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "startTransport",
          expectedSessionRevision: status.revision, recoveryCycleId: cycle?.status === "Active" ? cycle.cycleId : null, negotiationEpoch: transport.negotiationEpoch,
          readinessGeneration: transport.readinessGeneration };
        const started = await deps.command(request, signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        if (started.sessionId === identity.sessionId && (started.status === "Closed" || started.status === "Expired" || started.status === "Failed")) return fail("terminal");
        if (started.requestId !== request.requestId || started.sessionId !== identity.sessionId || !started.transport || !started.recovery ||
            started.recovery.purpose !== "Transport" || started.recovery.status !== "Active" || started.revision <= status.revision) return fail("stale");
        cycle = started.recovery;
        transport = started.transport;
        status = { ...status, revision: started.revision, transport: started.transport, recovery: cycle };
      }
      if (!cycle || cycle.status !== "Active" || (cycle.purpose !== "Transport" && cycle.purpose !== "SignalROnly") || cycle.deadlineAt === null) return fail("stale");
      if (transport.status === "Ready") {
        const loss: RecoveryReadinessRequest = { requestId: (deps.requestId ?? newRequestId)(), report: "transportLost", expectedSessionRevision: status.revision,
          recoveryCycleId: cycle.cycleId, negotiationEpoch: transport.negotiationEpoch, readinessGeneration: transport.readinessGeneration };
        const lost = await deps.reportReadiness(loss, signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        if (lost.requestId !== loss.requestId || lost.sessionId !== identity.sessionId || lost.recovery?.cycleId !== cycle.cycleId ||
            lost.recovery.status !== "Active" || lost.recovery.purpose !== "Transport" || !lost.transport || lost.transport.status !== "Negotiating" ||
            lost.transport.negotiationEpoch !== transport.negotiationEpoch || !this.isCounterAdvanced(lost.transport.readinessGeneration, transport.readinessGeneration)) return fail("stale");
        status = { ...status, revision: lost.revision, transport: lost.transport, recovery: lost.recovery };
        transport = lost.transport;
        cycle = lost.recovery;
      }
      if (!cycle || cycle.status !== "Active") return fail(cycle?.status === "Exhausted" ? "backend_exhausted" : "stale");
      if (now() < Date.parse(cycle.passiveDeadlineAt)) {
        if (!await waitUntil(Math.min(Date.parse(cycle.passiveDeadlineAt), Date.parse(cycle.deadlineAt)))) return fail("cancelled");
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        status = await deps.reconcile(signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        if (status.status === "Closed" || status.status === "Expired" || status.status === "Failed") return fail("terminal");
        if (status.sessionId !== identity.sessionId || status.status !== "Connected" || status.permission !== "Approved" ||
            status.recovery?.cycleId !== cycle.cycleId || !status.transport) return fail("stale");
        if (status.recovery.status === "Exhausted") return fail("backend_exhausted");
        if (status.recovery.status !== "Active" || status.recovery.purpose !== "Transport") return fail("stale");
        cycle = status.recovery;
        transport = status.transport;
      }
      if (now() >= Date.parse(cycle.deadlineAt)) return fail("deadline");
      if (!cycle.replacementEligible || cycle.replacementUsed || transport.status === "Ready") return fail("ineligible");
      const key = `${identity.sessionId}:${identity.sessionGeneration}:${cycle.cycleId}`;
      if (this.replacementAttempts.has(key)) return fail("stale");
      this.replacementAttempts.add(key);
      const request: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "requestReplacementNegotiation",
        expectedSessionRevision: status.revision, recoveryCycleId: cycle.cycleId, negotiationEpoch: transport.negotiationEpoch,
        readinessGeneration: transport.readinessGeneration };
      let replacement: RecoveryOperationResponse;
      try { replacement = await deps.command(request, signal); }
      catch {
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        status = await deps.reconcile(signal);
        if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
        replacement = { requestId: request.requestId, sessionId: status.sessionId, status: status.status, revision: status.revision,
          transport: status.transport ?? null, recovery: status.recovery ?? null, replay: false };
      }
      if (!current()) return fail(signal.aborted ? "cancelled" : "invalid_owner");
      if (replacement.status === "Closed" || replacement.status === "Expired" || replacement.status === "Failed") return fail("terminal");
      if (replacement.sessionId !== identity.sessionId || !replacement.transport || !replacement.recovery ||
          replacement.revision <= status.revision ||
          replacement.recovery.cycleId !== cycle.cycleId || replacement.recovery.status !== "Active" || !replacement.recovery.replacementUsed ||
          replacement.recovery.authorizedNegotiationInitiator !== "Creator" || replacement.transport.status !== "Negotiating" ||
          !this.isCounterAdvanced(replacement.transport.negotiationEpoch, transport.negotiationEpoch) ||
          !this.isCounterAdvanced(replacement.transport.readinessGeneration, transport.readinessGeneration) ||
          !replacement.recovery.replacementDeadlineAt || now() >= Date.parse(replacement.recovery.replacementDeadlineAt) || now() >= Date.parse(replacement.recovery.deadlineAt)) return fail("stale");
      return { kind: "replacement_authorized", owner: identity, revision: replacement.revision, cycle: replacement.recovery, transport: replacement.transport };
    } catch { return fail(signal.aborted ? "cancelled" : "command_failed"); }
  }

  /** Transfers only the recovery authorization to a provider-owned replacement peer; it does not own either peer. */
  adoptAuthorizedReplacementPeer(prior: WebRtcRecoveryIdentity, next: WebRtcRecoveryIdentity,
    authorization: Extract<WebRtcRecoveryResult, { kind: "replacement_authorized" }>, deps: WebRtcRecoveryDependencies): boolean {
    const now = (deps.now ?? Date.now)();
    const { cycle, transport } = authorization;
    if (prior.sessionId !== next.sessionId || prior.sessionGeneration !== next.sessionGeneration || next.peerGeneration <= prior.peerGeneration ||
        next.epoch !== transport.negotiationEpoch || next.readinessGeneration !== transport.readinessGeneration ||
        authorization.kind !== "replacement_authorized" || cycle.status !== "Active" || cycle.purpose !== "Transport" || !cycle.replacementUsed ||
        cycle.authorizedNegotiationInitiator !== "Creator" || transport.status !== "Negotiating" || !cycle.replacementDeadlineAt ||
        Date.parse(cycle.replacementDeadlineAt) <= now || Date.parse(cycle.deadlineAt) <= now ||
        !deps.isSessionOwnerCurrent(next) || !deps.isPeerOwnerCurrent(next)) return false;
    for (const [key, pending] of this.pendingReadiness) if (sameIdentity(pending.identity, prior)) this.pendingReadiness.delete(key);
    const key = identityKey(next);
    this.readinessReports.delete(key);
    this.replacementBindings.set(key, { cycleId: cycle.cycleId, epoch: transport.negotiationEpoch, readinessGeneration: transport.readinessGeneration,
      replacementDeadline: Date.parse(cycle.replacementDeadlineAt), deadline: Date.parse(cycle.deadlineAt) });
    return true;
  }

  async reconcileAuthoritativeStatus(identity: WebRtcRecoveryIdentity, status: SessionStatusResponse): Promise<WebRtcRecoveryResult | null> {
    const entry = [...this.pendingReadiness.entries()].find(([, pending]) => sameIdentity(pending.identity, identity));
    if (!entry) return null;
    const [key, pending] = entry;
    if (!pending.deps.isSessionOwnerCurrent(identity) || !pending.deps.isPeerOwnerCurrent(identity)) {
      this.pendingReadiness.delete(key); this.replacementBindings.delete(identityKey(identity)); return null;
    }
    if (status.sessionId !== identity.sessionId) return null;
    if (status.status === "Closed" || status.status === "Expired" || status.status === "Failed") {
      this.pendingReadiness.delete(key); this.replacementBindings.delete(identityKey(identity)); pending.deps.onState("terminal"); return { kind: "exhausted", reason: "terminal" };
    }
    if (status.revision < pending.revision) return null;
    if (status.revision > pending.revision && status.recovery?.cycleId !== pending.cycleId) {
      this.pendingReadiness.delete(key); this.replacementBindings.delete(identityKey(identity)); return { kind: "exhausted", reason: "stale" };
    }
    const completedReady = status.recovery?.cycleId === pending.cycleId && status.recovery.status === "Completed" &&
      status.transport?.status === "Ready" && status.transport.negotiationEpoch === identity.epoch && status.transport.negotiationEpoch === pending.epoch &&
      status.transport.readinessGeneration === identity.readinessGeneration && status.transport.readinessGeneration === pending.readinessGeneration;
    if (completedReady) {
      this.pendingReadiness.delete(key); this.replacementBindings.delete(identityKey(identity)); pending.deps.onState("recovered", status.recovery!);
      return { kind: "recovered", cycleId: pending.cycleId, epoch: pending.epoch, readinessGeneration: pending.readinessGeneration };
    }
    if ((pending.deps.now ?? Date.now)() >= Math.min(pending.phaseDeadline, pending.deadline)) {
      this.pendingReadiness.delete(key); this.replacementBindings.delete(identityKey(identity)); pending.deps.onState("exhausted"); return { kind: "exhausted", reason: "deadline" };
    }
    if (status.sessionId !== identity.sessionId || status.recovery?.cycleId !== pending.cycleId ||
        status.transport?.status !== "Ready" || status.transport.negotiationEpoch !== pending.epoch ||
        status.transport.readinessGeneration !== pending.readinessGeneration || status.recovery.status !== "Completed") return null;
    this.pendingReadiness.delete(key);
    pending.deps.onState("recovered", status.recovery);
    return { kind: "recovered", cycleId: pending.cycleId, epoch: pending.epoch, readinessGeneration: pending.readinessGeneration };
  }

  async reportNativeReadiness(identity: WebRtcRecoveryIdentity, cycleId: string, deps: WebRtcRecoveryDependencies): Promise<boolean> {
    if (!deps.isSessionOwnerCurrent(identity) || !deps.isPeerOwnerCurrent(identity)) return false;
    const controller = new AbortController();
    this.readinessControllers.add(controller);
    const key = `${identity.sessionId}:${identity.sessionGeneration}:${identity.peerGeneration}:${cycleId}:${identity.epoch}:${identity.readinessGeneration}`;
    if (this.readinessReports.has(key)) { this.readinessControllers.delete(controller); return false; }
    this.readinessReports.add(key);
    let before: SessionStatusResponse;
    try { before = await deps.reconcile(controller.signal); }
    catch { this.readinessReports.delete(key); this.readinessControllers.delete(controller); return false; }
    if (controller.signal.aborted) { this.readinessReports.delete(key); this.readinessControllers.delete(controller); return false; }
    const replacement = this.replacementBindings.get(identityKey(identity));
    const phaseDeadline = replacement?.replacementDeadline ?? (before.recovery ? Date.parse(before.recovery.passiveDeadlineAt) : 0);
    const validPhase = replacement
      ? replacement.cycleId === cycleId && replacement.epoch === identity.epoch && replacement.readinessGeneration === identity.readinessGeneration &&
        before.transport?.status === "Negotiating" && before.recovery?.purpose === "Transport" && before.recovery.replacementUsed === true &&
        before.recovery.authorizedNegotiationInitiator === "Creator"
      : before.transport?.status === "Negotiating" && before.recovery?.purpose === "Transport" && before.recovery.replacementUsed === false;
    if (!deps.isSessionOwnerCurrent(identity) || !deps.isPeerOwnerCurrent(identity) || before.status !== "Connected" || before.sessionId !== identity.sessionId ||
        before.recovery?.cycleId !== cycleId || before.recovery.status !== "Active" || !validPhase ||
        before.transport?.negotiationEpoch !== identity.epoch || before.transport.readinessGeneration !== identity.readinessGeneration ||
        phaseDeadline <= (deps.now ?? Date.now)() || Date.parse(before.recovery.deadlineAt) <= (deps.now ?? Date.now)()) {
      this.readinessReports.delete(key); this.readinessControllers.delete(controller); return false;
    }
    const request: RecoveryReadinessRequest = { requestId: (deps.requestId ?? newRequestId)(), report: "participantReady", expectedSessionRevision: before.revision,
      recoveryCycleId: cycleId, negotiationEpoch: identity.epoch, readinessGeneration: identity.readinessGeneration };
    try {
      const response = await deps.reportReadiness(request, controller.signal);
      const valid = !controller.signal.aborted && deps.isSessionOwnerCurrent(identity) && deps.isPeerOwnerCurrent(identity) && response.sessionId === identity.sessionId &&
        response.requestId === request.requestId && response.recovery?.cycleId === cycleId && response.transport?.negotiationEpoch === identity.epoch &&
        response.transport.readinessGeneration === identity.readinessGeneration;
      if (!valid) this.readinessReports.delete(key);
      else {
        this.pendingReadiness.set(key, { identity: { ...identity }, cycleId, epoch: identity.epoch, readinessGeneration: identity.readinessGeneration, deps, revision: response.revision,
          phase: replacement ? "replacement" : "passive", phaseDeadline, deadline: Date.parse(before.recovery.deadlineAt) });
        const status = await deps.reconcile(controller.signal);
        if (!controller.signal.aborted) await this.reconcileAuthoritativeStatus(identity, status);
      }
      this.readinessControllers.delete(controller);
      return valid;
    } catch { this.readinessReports.delete(key); this.readinessControllers.delete(controller); return false; }
  }

  private async execute(identity: WebRtcRecoveryIdentity, deps: WebRtcRecoveryDependencies, signal: AbortSignal): Promise<WebRtcRecoveryResult> {
    const now = deps.now ?? Date.now;
    const finish = (state: WebRtcRecoveryState, reason: Extract<WebRtcRecoveryResult, { kind: "exhausted" }> ["reason"]): WebRtcRecoveryResult => {
      if (state === "terminal") for (const [key, value] of this.pendingReadiness) if (value.identity.sessionId === identity.sessionId && value.identity.sessionGeneration === identity.sessionGeneration) this.pendingReadiness.delete(key);
      if (this.isCurrent(identity, deps, signal)) deps.onState(state);
      return { kind: "exhausted", reason };
    };
    try {
      if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
      deps.onState("reconciling");
      let status = await deps.reconcile(signal);
      if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
      if (status.sessionId !== identity.sessionId) return finish("stale", "stale");
      if (status.status === "Closed" || status.status === "Expired" || status.status === "Failed") return finish("terminal", "terminal");
      if (status.status !== "Connected" || status.permission !== "Approved" || !status.transport) return finish("exhausted", "unauthorized");
      let cycle = status.recovery;
      if (cycle?.status === "Active" && cycle.purpose === "Transport" && status.transport.status !== "Ready" &&
          now() >= Date.parse(cycle.passiveDeadlineAt) && !cycle.replacementEligible) {
        if (now() >= Date.parse(cycle.deadlineAt)) return finish("exhausted", "deadline");
        const previousRevision = status.revision;
        status = await deps.reconcile(signal);
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
        if (status.sessionId === identity.sessionId && (status.status === "Closed" || status.status === "Expired" || status.status === "Failed"))
          return finish("terminal", "terminal");
        if (status.sessionId !== identity.sessionId || status.revision < previousRevision || status.status !== "Connected" ||
            status.permission !== "Approved" || !status.transport || status.recovery?.cycleId !== cycle.cycleId) return finish("stale", "stale");
        cycle = status.recovery;
        if (cycle.status === "Exhausted") return finish("exhausted", "backend_exhausted");
        if (cycle.status !== "Active") return finish("stale", "stale");
        if (now() >= Date.parse(cycle.deadlineAt)) return finish("exhausted", "deadline");
      }
      if (cycle?.status === "Exhausted") return finish("exhausted", "backend_exhausted");
      if (cycle?.status === "Completed" && cycle.purpose === "Transport") return finish("stale", "stale");
      if (cycle?.status === "Active" && cycle.purpose !== "Transport" && cycle.purpose !== "SignalROnly") return finish("stale", "stale");
      if (cycle?.status === "Active" && cycle.purpose === "SignalROnly" && status.transport.status !== "Ready") {
        const transition: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "startTransport",
          expectedSessionRevision: status.revision, recoveryCycleId: cycle.cycleId, negotiationEpoch: status.transport.negotiationEpoch,
          readinessGeneration: status.transport.readinessGeneration };
        const transitioned = await deps.command(transition, signal);
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
        if (transitioned.requestId !== transition.requestId || transitioned.sessionId !== identity.sessionId || transitioned.status !== "Connected" ||
            transitioned.recovery?.cycleId !== cycle.cycleId || transitioned.recovery.status !== "Active" || transitioned.recovery.purpose !== "Transport" ||
            !transitioned.transport || transitioned.transport.negotiationEpoch !== status.transport.negotiationEpoch || transitioned.revision <= status.revision)
          return finish("stale", "stale");
        status = { ...status, revision: transitioned.revision, transport: transitioned.transport, recovery: transitioned.recovery };
        cycle = transitioned.recovery;
      }
      if ((!cycle || cycle.status !== "Active") && !status.recoveryRetryEligible) return finish("exhausted", "backend_exhausted");
      const currentTransport = status.transport;
      if (cycle?.status === "Active" && (cycle.purpose === "Transport" || cycle.purpose === "SignalROnly") && currentTransport?.status === "Ready" &&
          currentTransport.negotiationEpoch === identity.epoch && currentTransport.readinessGeneration === identity.readinessGeneration) {
        const loss: RecoveryReadinessRequest = { requestId: (deps.requestId ?? newRequestId)(), report: "transportLost", expectedSessionRevision: status.revision,
          recoveryCycleId: cycle.cycleId, negotiationEpoch: currentTransport.negotiationEpoch, readinessGeneration: currentTransport.readinessGeneration };
        const reported = await deps.reportReadiness(loss, signal);
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
        if (reported.requestId !== loss.requestId || reported.sessionId !== identity.sessionId || reported.recovery?.cycleId !== cycle.cycleId ||
            reported.recovery.status !== "Active" || reported.recovery.purpose !== "Transport" || !reported.transport || reported.transport.status !== "Negotiating" ||
            reported.transport.negotiationEpoch !== identity.epoch || !this.isCounterAdvanced(reported.transport.readinessGeneration, identity.readinessGeneration)) return finish("exhausted", "stale");
        cycle = reported.recovery;
        status = { ...status, revision: reported.revision, transport: reported.transport, recovery: reported.recovery };
      }
      if (!cycle || cycle.status !== "Active" || cycle.purpose !== "Transport") {
        const transportBeforeStart = status.transport;
        if (!transportBeforeStart) return finish("stale", "stale");
        const command: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "startTransport",
          expectedSessionRevision: status.revision, recoveryCycleId: cycle?.status === "Active" ? cycle.cycleId : null,
          negotiationEpoch: transportBeforeStart.negotiationEpoch, readinessGeneration: transportBeforeStart.readinessGeneration };
        const started = await deps.command(command, signal);
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
        if (started.requestId !== command.requestId || started.sessionId !== identity.sessionId || started.status !== "Connected" || !started.transport || !started.recovery) return finish("exhausted", "stale");
        if (started.recovery.status === "Exhausted") return finish("exhausted", "backend_exhausted");
        if (started.recovery.status !== "Active") return finish("stale", "stale");
        if (now() >= Date.parse(started.recovery.deadlineAt)) return finish("exhausted", "deadline");
        cycle = started.recovery;
        if (cycle.purpose !== "Transport" || cycle.status !== "Active" || started.transport.negotiationEpoch !== transportBeforeStart.negotiationEpoch) return finish("exhausted", "stale");
        if (started.transport.status !== "Ready" || started.transport.negotiationEpoch !== identity.epoch || started.transport.readinessGeneration !== identity.readinessGeneration) {
          if (started.transport.status === "Unavailable" && started.transport.negotiationEpoch === identity.epoch) cycle = started.recovery;
          else return finish("exhausted", "stale");
        } else {
        const loss: RecoveryReadinessRequest = { requestId: (deps.requestId ?? newRequestId)(), report: "transportLost", expectedSessionRevision: started.revision,
          recoveryCycleId: cycle.cycleId, negotiationEpoch: started.transport.negotiationEpoch, readinessGeneration: started.transport.readinessGeneration };
        const reported = await deps.reportReadiness(loss, signal);
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "invalid_owner");
        if (reported.requestId !== loss.requestId || reported.sessionId !== identity.sessionId || !reported.recovery || reported.recovery.cycleId !== cycle.cycleId || !reported.transport) return finish("exhausted", "stale");
        cycle = reported.recovery;
        if (reported.transport.negotiationEpoch !== identity.epoch || reported.transport.readinessGeneration === identity.readinessGeneration) return finish("exhausted", "stale");
        status = { ...status, revision: reported.revision, transport: reported.transport, recovery: reported.recovery };
        }
      }
      if (cycle.status === "Exhausted") return finish("exhausted", "backend_exhausted");
      if (cycle.status !== "Active") return finish("stale", "stale");
      if (Date.parse(cycle.deadlineAt) <= now()) return finish("exhausted", "deadline");
      if (this.active?.identity !== identity && this.active !== null) return finish("cancelled", "cancelled");
      if (!status.transport) return finish("stale", "stale");
      if (cycle.purpose === "Transport" && !cycle.replacementUsed && Date.parse(cycle.passiveDeadlineAt) > now()) {
        deps.onState("passive_recovery", cycle);
        return { kind: "passive_recovery", revision: status.revision, cycle, transport: status.transport };
      }
      if (cycle.purpose !== "Transport" || !status.transport) return finish("stale", "stale");
      if (cycle.replacementUsed) {
        return this.authorizeReplacement(identity, deps, signal, identity.epoch, identity.readinessGeneration, status.revision, cycle, status.status, status.sessionId,
          status.transport.status, status.transport.negotiationEpoch, status.transport.readinessGeneration, status.transport)
          ?? finish(Date.parse(cycle.replacementDeadlineAt ?? "") <= now() ? "exhausted" : "stale",
            Date.parse(cycle.replacementDeadlineAt ?? "") <= now() ? "deadline" : "stale");
      }
      if (now() < Date.parse(cycle.passiveDeadlineAt)) {
        deps.onState("passive_recovery", cycle);
        return { kind: "passive_recovery", revision: status.revision, cycle, transport: status.transport };
      }
      if (now() >= Date.parse(cycle.deadlineAt)) return finish("exhausted", "deadline");
      if (!cycle.replacementEligible || status.transport.status === "Ready") return finish("stale", "stale");

      const replacementKey = `${identity.sessionId}:${identity.sessionGeneration}:${cycle.cycleId}`;
      if (this.replacementAttempts.has(replacementKey)) return finish("command_failed", "command_failed");
      this.replacementAttempts.add(replacementKey);
      const replacementRequest: RecoveryCommandRequest = { requestId: (deps.requestId ?? newRequestId)(), operation: "requestReplacementNegotiation",
        expectedSessionRevision: status.revision, recoveryCycleId: cycle.cycleId,
        negotiationEpoch: status.transport.negotiationEpoch, readinessGeneration: status.transport.readinessGeneration };
      let replacement: RecoveryOperationResponse;
      try {
        replacement = await deps.command(replacementRequest, signal);
      } catch {
        if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "stale", signal.aborted ? "cancelled" : "invalid_owner");
        try {
          const reconciled = await deps.reconcile(signal);
          if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "stale", signal.aborted ? "cancelled" : "invalid_owner");
          if (reconciled.sessionId === identity.sessionId && (reconciled.status === "Closed" || reconciled.status === "Expired" || reconciled.status === "Failed")) return finish("terminal", "terminal");
          if (reconciled.sessionId === identity.sessionId && reconciled.recovery?.cycleId === cycle.cycleId && reconciled.recovery.status === "Exhausted")
            return finish("exhausted", "backend_exhausted");
          if (reconciled.sessionId === identity.sessionId && reconciled.transport && reconciled.recovery?.cycleId === cycle.cycleId) {
            if (now() >= Date.parse(reconciled.recovery.deadlineAt) || (reconciled.recovery.replacementDeadlineAt !== null &&
                now() >= Date.parse(reconciled.recovery.replacementDeadlineAt))) return finish("exhausted", "deadline");
            const authorized = this.authorizeReplacement(identity, deps, signal, status.transport.negotiationEpoch, status.transport.readinessGeneration, reconciled.revision,
              reconciled.recovery, reconciled.status, reconciled.sessionId, reconciled.transport.status,
              reconciled.transport.negotiationEpoch, reconciled.transport.readinessGeneration, reconciled.transport);
            if (authorized) return authorized;
            if (reconciled.recovery.status !== "Active") return finish("stale", "stale");
          } else return finish("stale", "stale");
        } catch {
          if (signal.aborted) return finish("cancelled", "cancelled");
        }
        return finish("command_failed", "command_failed");
      }
      if (!this.isCurrent(identity, deps, signal)) return finish(signal.aborted ? "cancelled" : "stale", signal.aborted ? "cancelled" : "invalid_owner");
      if (replacement.sessionId === identity.sessionId && (replacement.status === "Closed" || replacement.status === "Expired" || replacement.status === "Failed"))
        return finish("terminal", "terminal");
      if (replacement.requestId !== replacementRequest.requestId || replacement.sessionId !== identity.sessionId || replacement.status !== "Connected" ||
          !replacement.transport || !replacement.recovery || replacement.revision <= status.revision || replacement.recovery.cycleId !== cycle.cycleId ||
          replacement.recovery.purpose !== "Transport" || replacement.recovery.status !== "Active" || !replacement.recovery.replacementUsed ||
          !this.isCounterAdvanced(replacement.transport.negotiationEpoch, replacementRequest.negotiationEpoch) ||
          !this.isCounterAdvanced(replacement.transport.readinessGeneration, replacementRequest.readinessGeneration)) return finish("stale", "stale");
      return this.authorizeReplacement(identity, deps, signal, replacementRequest.negotiationEpoch, replacementRequest.readinessGeneration, replacement.revision,
        replacement.recovery, replacement.status, replacement.sessionId, replacement.transport.status,
        replacement.transport.negotiationEpoch, replacement.transport.readinessGeneration, replacement.transport) ?? finish("stale", "stale");
    } catch {
      return finish(signal.aborted ? "cancelled" : "exhausted", signal.aborted ? "cancelled" : "stale");
    }
  }

  private isCurrent(identity: WebRtcRecoveryIdentity, deps: WebRtcRecoveryDependencies, signal: AbortSignal): boolean {
    return !signal.aborted && deps.isSessionOwnerCurrent(identity) && deps.isPeerOwnerCurrent(identity);
  }

  private authorizeReplacement(identity: WebRtcRecoveryIdentity, deps: WebRtcRecoveryDependencies, signal: AbortSignal,
    priorEpoch: string, priorReadinessGeneration: string, revision: number, cycle: RecoveryCycleStatusResponse, sessionStatus: string, sessionId: string,
    transportStatus?: string, epoch?: string, readinessGeneration?: string, transport?: SessionTransportResponse): WebRtcRecoveryResult | null {
    const now = (deps.now ?? Date.now)();
    if (!this.isCurrent(identity, deps, signal) || sessionId !== identity.sessionId || sessionStatus !== "Connected" || cycle.purpose !== "Transport" ||
        cycle.status !== "Active" || !cycle.replacementUsed || cycle.authorizedNegotiationInitiator !== "Creator" || !cycle.replacementDeadlineAt ||
        Date.parse(cycle.replacementDeadlineAt) <= now || Date.parse(cycle.deadlineAt) <= now || transportStatus !== "Negotiating" || !epoch || !readinessGeneration ||
        !Number.isSafeInteger(revision) || revision < 0 || !transport || transport.status !== "Negotiating" ||
        transport.negotiationEpoch !== epoch || transport.readinessGeneration !== readinessGeneration ||
        !this.isCounterAdvanced(epoch, priorEpoch) || !this.isCounterAdvanced(readinessGeneration, priorReadinessGeneration)) return null;
    const result: WebRtcRecoveryResult = { kind: "replacement_authorized", revision, cycle, transport };
    if (this.active?.identity === identity) deps.onState("replacement_authorized", cycle);
    return result;
  }

  private isCounterAdvanced(current: string, prior: string): boolean {
    try { return BigInt(current) > BigInt(prior); } catch { return false; }
  }
}

function newRequestId(): string {
  const id = globalThis.crypto?.randomUUID?.();
  if (!id) throw new Error("Secure recovery request ID generation is unavailable.");
  return id.toLowerCase();
}

export type WebRtcRecoveryOperationAdapter = (request: RecoveryCommandRequest | RecoveryReadinessRequest, signal: AbortSignal) => Promise<RecoveryOperationResponse>;
function sameIdentity(a: WebRtcRecoveryIdentity, b: WebRtcRecoveryIdentity): boolean {
  return a.sessionId === b.sessionId && a.sessionGeneration === b.sessionGeneration && a.peerGeneration === b.peerGeneration &&
    a.epoch === b.epoch && a.readinessGeneration === b.readinessGeneration;
}
function samePeerlessIdentity(a: WebRtcRecoveryIdentity | WebRtcPeerlessRecoveryIdentity, b: WebRtcPeerlessRecoveryIdentity): boolean {
  return !('peerGeneration' in a) && a.sessionId === b.sessionId && a.sessionGeneration === b.sessionGeneration && a.epoch === b.epoch &&
    a.readinessGeneration === b.readinessGeneration && a.nextPeerGeneration === b.nextPeerGeneration &&
    a.previousPeerBinding?.epoch === b.previousPeerBinding?.epoch && a.previousPeerBinding?.readinessGeneration === b.previousPeerBinding?.readinessGeneration;
}
function identityKey(identity: WebRtcRecoveryIdentity): string {
  return `${identity.sessionId}:${identity.sessionGeneration}:${identity.peerGeneration}:${identity.epoch}:${identity.readinessGeneration}`;
}
