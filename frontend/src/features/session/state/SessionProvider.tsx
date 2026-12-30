import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  approveParticipant,
  closeSession,
  createSession,
  executeRecoveryCommand,
  getSessionStatus,
  joinSession,
  rejectParticipant,
  requestConnectionTicket,
  reportConnected,
  reportRecoveryReadiness,
  withdrawJoinRequest,
} from "../api/sessionApi";
import { SessionApiError } from "../api/sessionApiErrors";
import { SessionCredentialOwner } from "../credentials/sessionCredentialOwner";
import { isMutationOperation, sessionReducer, type SessionAction } from "../model/sessionReducer";
import { createInitialSessionState, isTerminalStatus, type SessionOperation, type SessionOutcome, type SessionState } from "../model/sessionState";
import { SessionRealtimeClient, type SessionSignalingInvokeOptions } from "../realtime/sessionRealtimeClient";
import { SignalRRecoveryCoordinator, type SignalRRecoveryResult } from "../recovery/signalRRecoveryCoordinator";
import type { IceCandidateRequest, SdpAnswerRequest, SdpOfferRequest, SessionRealtimeNotification, SessionSignalingEvent, SessionTransferNotification, SignalingInvocationOutcome } from "../realtime/sessionRealtimeContracts";
import type { SessionStatusResponse } from "../model/sessionContracts";
import { SessionContext, type SessionContextValue, type SessionSignalingConsumer, type SessionSignalingHandoffFailure } from "./useSession";
import { WebRtcSessionController } from "../../webrtc/connection/webrtcSessionController";
import type { WebRtcSessionIdentity } from "../../webrtc/model/webrtcContracts";
import { WebRtcRecoveryCoordinator, type WebRtcPeerlessRecoveryIdentity, type WebRtcPeerlessRecoveryResult, type WebRtcRecoveryIdentity, type WebRtcRecoveryResult } from "../../webrtc/recovery/webrtcRecoveryCoordinator";
import { TransferCoordinator, type TransferAuthorizationCapability } from "../../transfer/state/transferCoordinator";
import { CompletedFileOwner } from "../../transfer/engine/completedFileOwner";
import { SequentialFileQueue } from "../../transfer/state/sequentialFileQueue";
import type { FileQueueBinding } from "../../transfer/model/fileQueueState";
import { createDiagnosticFlow, publishDiagnosticSnapshot, recordDiagnosticEvent, type DiagnosticSnapshot } from "../../diagnostics/runtimeDiagnostics";

interface ActiveOperation { id: number; generation: number; kind: SessionOperation; controller: AbortController; }
interface RealtimeWork { key: string; serial: number; controller: AbortController; promise: Promise<boolean>; }
interface ReconciliationQueue { revision: number | null; force: boolean; running: boolean; }
type ReconciliationOutcome = "completed" | "failed" | "cancelled";
interface SignalingConsumerRegistration { key: string; token: symbol; consumer: SessionSignalingConsumer; peerOwner?: WebRtcOwner; }
interface EarlySignalingHandoff {
  key: string;
  negotiationEpoch: string | null;
  recoveryCycleId: string | null;
  offer: Extract<SessionSignalingEvent, { event: "OfferReceived" }> | null;
  candidates: Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>[];
  candidateBytes: number;
  candidateIdentities: Set<string>;
  candidateIdentityOrder: string[];
  receivedAt: number;
  timer: ReturnType<typeof setTimeout>;
}
interface PendingHandoffFailure { key: string; failure: SessionSignalingHandoffFailure; }
interface WebRtcSessionOwner {
  key: string; sessionId: string; participantId: string; role: "Creator" | "Joiner"; generation: number;
  coordinator: WebRtcRecoveryCoordinator; nextPeerGeneration: number; currentPeerToken: object | null; negotiationEpoch: string; readinessGeneration: string;
  lastPeerBinding: { epoch: string; readinessGeneration: string } | null;
  recoveryCommandTail: Promise<void>;
  recoveryCycleId: string | null; pendingInterruption: WebRtcRecoveryIdentity | null; pendingReadinessPeerGeneration: number | null;
  recoveryWorkflow: Promise<void> | null;
  disposed: boolean;
}
interface WebRtcOwner { key: string; scope: object; token: object; peerGeneration: number; identity: WebRtcSessionIdentity; sessionOwner: WebRtcSessionOwner; controller: WebRtcSessionController; abort: AbortController; cleanupToken: symbol | null; replacementCycleId: string | null; negotiationId: string | null; }
interface WebRtcPeerReservation { sessionOwner: WebRtcSessionOwner; token: object; identity: WebRtcRecoveryIdentity; }
type SessionSignalingCall =
  | { method: "SendOffer"; request: SdpOfferRequest }
  | { method: "SendAnswer"; request: SdpAnswerRequest }
  | { method: "SendIceCandidate"; request: IceCandidateRequest };

const EARLY_SIGNALING_HANDOFF_TIMEOUT_MS = 10_000;
const EARLY_ICE_HANDOFF_MAX_COUNT = 16;
const EARLY_ICE_HANDOFF_MAX_BYTES = 32 * 1024;
const EARLY_ICE_HANDOFF_MAX_IDENTITIES = 16;

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, reactDispatch] = useReducer(sessionReducer, undefined, () => createInitialSessionState());
  const stateRef = useRef(state);
  const generationRef = useRef(0);
  const nextOperationId = useRef(0);
  const active = useRef(new Map<number, ActiveOperation>());
  const mutationId = useRef<number | null>(null);
  const owner = useRef(new SessionCredentialOwner());
  const mounted = useRef(false);
  const realtimeClient = useRef<SessionRealtimeClient | null>(null);
  if (realtimeClient.current === null) realtimeClient.current = new SessionRealtimeClient();
  const realtimeController = useRef<AbortController | null>(null);
  const realtimeReconciliationController = useRef<AbortController | null>(null);
  const realtimeWork = useRef<RealtimeWork | null>(null);
  const startRealtimeRef = useRef<(ticket?: string, signal?: AbortSignal) => Promise<boolean>>(() => Promise.resolve(false));
  const recoveryCoordinator = useRef<SignalRRecoveryCoordinator | null>(null);
  if (recoveryCoordinator.current === null) recoveryCoordinator.current = new SignalRRecoveryCoordinator();
  const recoveryRunner = useRef<(key: string) => Promise<SignalRRecoveryResult>>(() => Promise.resolve({ kind: "exhausted", reason: "owner_changed", cycleId: null, attempts: 0 }));
  const foregroundRecoveryRunner = useRef<(key: string) => void>(() => undefined);
  const realtimeSerial = useRef(0);
  const realtimeSessionKey = useRef<string | null>(null);
  const lastRealtimeRevision = useRef(0);
  const latestRealtimeNotification = useRef<SessionRealtimeNotification | null>(null);
  const reconciliationQueue = useRef<ReconciliationQueue>({ revision: null, force: false, running: false });
  const reconciliationWaiters = useRef(new Set<(outcome: ReconciliationOutcome) => void>());
  const foregroundDiagnosticFlow = useRef<number | null>(null);
  const lastDiagnosticSnapshot = useRef("");
  const signalingConsumer = useRef<SignalingConsumerRegistration | null>(null);
  const earlySignalingHandoff = useRef<EarlySignalingHandoff | null>(null);
  const pendingHandoffFailure = useRef<PendingHandoffFailure | null>(null);
  const webRtcOwner = useRef<WebRtcOwner | null>(null);
  const webRtcPeerReservation = useRef<WebRtcPeerReservation | null>(null);
  const webRtcSessionOwner = useRef<WebRtcSessionOwner | null>(null);
  const webRtcScope = useRef<{ key: string; scope: object } | null>(null);
  const connectingObservation = useRef<{ key: string; at: number } | null>(null);
  const connectivityReportAttempted = useRef<string | null>(null);
  const reportConnectivityRef = useRef<() => void>(() => undefined);
  const failWebRtcRef = useRef<(key: string) => void>(() => undefined);
  const startWebRtcRecoveryRef = useRef<(sessionOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner, identity: WebRtcRecoveryIdentity,
    explicitRetry?: boolean, foregroundAdoptionOnly?: boolean) => Promise<void>>(() => Promise.resolve());
  const reportWebRtcReadinessRef = useRef<(sessionOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner) => void>(() => undefined);
  const replaceAuthorizedPeerRef = useRef<(sessionOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner | null,
    authorization: Extract<WebRtcRecoveryResult, { kind: "replacement_authorized" }> | Extract<WebRtcPeerlessRecoveryResult, { kind: "replacement_authorized" }>) => void>(() => undefined);
  const resumeWebRtcRecoveryRef = useRef<(key: string) => void>(() => undefined);
  const manualWebRtcRecovery = useRef<{ key: string; promise: Promise<boolean> } | null>(null);
  const closeWebRtcRef = useRef<(key: string) => void>(() => undefined);
  const pendingWebRtcClose = useRef<string | null>(null);
  const suppressedWebRtcScopes = useRef(new WeakSet<object>());
  const transferRevisionCallback = useRef<(revision: number) => void>(() => undefined);
  const transferAuthorizationCallback = useRef<((authorization: TransferAuthorizationCapability | null) => void)>(() => undefined);
  const [transferCoordinator] = useState(() => new TransferCoordinator());
  const [completedFileOwner] = useState(() => new CompletedFileOwner());
  const completedOwnerLifecycle = useRef(0);
  const transferState = useSyncExternalStore(transferCoordinator.subscribe, transferCoordinator.getSnapshot, transferCoordinator.getSnapshot);
  const [sequentialFileQueue] = useState(() => new SequentialFileQueue(transferCoordinator));
  const fileQueue = useSyncExternalStore(sequentialFileQueue.subscribe, sequentialFileQueue.getSnapshot, sequentialFileQueue.getSnapshot);
  const fileQueueLifecycle = useRef(0);

  const clearSignalingHandoff = useCallback(() => {
    if (earlySignalingHandoff.current) clearTimeout(earlySignalingHandoff.current.timer);
    earlySignalingHandoff.current = null;
    pendingHandoffFailure.current = null;
    signalingConsumer.current = null;
  }, []);

  const dispatch = useCallback((action: SessionAction) => {
    stateRef.current = sessionReducer(stateRef.current, action);
    const current = stateRef.current.session;
    if (!current || action.type === "reset" || action.type === "sessionInvalidated" || action.type === "credentialsCleared") {
      connectingObservation.current = null;
    } else if (current.status === "Connecting") {
      const key = realtimeKey(stateRef.current.generation, current.sessionId, current.participantId);
      if (connectingObservation.current?.key !== key) connectingObservation.current = { key, at: monotonicNow() };
    }
    if (mounted.current) reactDispatch(action);
  }, []);

  const cancelRealtimeAttempt = useCallback(() => {
    recoveryCoordinator.current?.cancel();
    const logicalOwner = webRtcSessionOwner.current;
    webRtcSessionOwner.current = null;
    if (logicalOwner) {
      logicalOwner.disposed = true;
      logicalOwner.pendingInterruption = null;
      logicalOwner.pendingReadinessPeerGeneration = null;
      logicalOwner.coordinator.dispose();
    }
    realtimeSerial.current += 1;
    realtimeController.current?.abort();
    realtimeController.current = null;
    realtimeReconciliationController.current?.abort();
    realtimeReconciliationController.current = null;
    void realtimeClient.current?.stop();
    const existing = webRtcOwner.current;
    if (existing) {
      webRtcOwner.current = null;
      existing.sessionOwner.currentPeerToken = null;
      suppressedWebRtcScopes.current.add(existing.scope);
      existing.abort.abort();
      existing.controller.dispose();
    }
  }, []);

  const invalidateOperations = useCallback((newGeneration: number) => {
    sequentialFileQueue.invalidateCurrent();
    transferCoordinator.reset();
    for (const operation of active.current.values()) operation.controller.abort();
    active.current.clear();
    mutationId.current = null;
    cancelRealtimeAttempt();
    clearSignalingHandoff();
    webRtcScope.current = null;
    connectingObservation.current = null;
    connectivityReportAttempted.current = null;
    pendingWebRtcClose.current = null;
    owner.current.clear();
    stateRef.current = sessionReducer(stateRef.current, { type: "reset", generation: newGeneration });
    realtimeSessionKey.current = null;
    lastRealtimeRevision.current = 0;
    latestRealtimeNotification.current = null;
    reconciliationQueue.current = { revision: null, force: false, running: false };
    settleReconciliationWaiters(reconciliationWaiters.current, "cancelled");
  }, [cancelRealtimeAttempt, clearSignalingHandoff, sequentialFileQueue, transferCoordinator]);

  const clearSensitiveSession = useCallback((error: SessionApiError["kind"] | null, preserveTerminal = false, outcome?: SessionOutcome | null) => {
    sequentialFileQueue.invalidateCurrent();
    transferCoordinator.reset();
    cancelRealtimeAttempt();
    clearSignalingHandoff();
    webRtcScope.current = null;
    connectingObservation.current = null;
    connectivityReportAttempted.current = null;
    pendingWebRtcClose.current = null;
    for (const operation of active.current.values()) operation.controller.abort();
    active.current.clear();
    mutationId.current = null;
    owner.current.clear();
    realtimeSessionKey.current = null;
    lastRealtimeRevision.current = 0;
    latestRealtimeNotification.current = null;
    reconciliationQueue.current = { revision: null, force: false, running: false };
    settleReconciliationWaiters(reconciliationWaiters.current, "cancelled");
    if (preserveTerminal) dispatch({ type: "credentialsCleared", generation: generationRef.current, preserveTerminal: true, outcome });
    else dispatch({ type: "sessionInvalidated", generation: generationRef.current, error, outcome });
  }, [cancelRealtimeAttempt, clearSignalingHandoff, dispatch, sequentialFileQueue, transferCoordinator]);

  useEffect(() => {
    mounted.current = true;
    // Synchronize React's reducer even when the preceding StrictMode cleanup already
    // advanced the private stateRef to the new generation.
    const generation = generationRef.current;
    reactDispatch({ type: "reset", generation });
    stateRef.current = createInitialSessionState(generation);
    return () => {
      mounted.current = false;
      generationRef.current += 1;
      invalidateOperations(generationRef.current);
    };
  }, [invalidateOperations]);

  const begin = useCallback((kind: SessionOperation): ActiveOperation | null => {
    const current = stateRef.current;
    if (!mounted.current || active.current.size > 0 || (isMutationOperation(kind) && mutationId.current !== null)) return null;
    if (kind !== "create" && kind !== "join" && kind !== "refresh" && !current.session) return null;
    if ((kind === "create" || kind === "join") && current.session) return null;
    if (["approve", "reject", "withdraw", "close"].includes(kind) && current.session?.reconciliationRequired) return null;
    const operation: ActiveOperation = {
      id: ++nextOperationId.current,
      generation: generationRef.current,
      kind,
      controller: new AbortController(),
    };
    active.current.set(operation.id, operation);
    if (isMutationOperation(kind)) mutationId.current = operation.id;
    dispatch({ type: "operationStarted", generation: operation.generation, operation: { id: operation.id, kind } });
    return operation;
  }, [dispatch]);

  const isCurrent = useCallback((operation: ActiveOperation) => mounted.current &&
    generationRef.current === operation.generation && active.current.get(operation.id) === operation &&
    !operation.controller.signal.aborted, []);

  const handleFailure = useCallback(async (operation: ActiveOperation, error: unknown, shouldReconcile: boolean) => {
    if (!isCurrent(operation)) return;
    if (isDefinitiveSessionLoss(error)) {
      clearSensitiveSession(error instanceof SessionApiError ? error.kind : null);
      return;
    }
    if (shouldReconcile && stateRef.current.session && isAmbiguous(error)) {
      const binding = stateRef.current.session;
      try {
        const snapshot = await owner.current.use(binding.sessionId, binding.participantId,
          (secret) => getSessionStatus(binding.sessionId, secret, { signal: operation.controller.signal }));
        if (snapshot && isCurrent(operation)) {
          dispatch({ type: "snapshotReceived", generation: operation.generation, operationId: operation.id, snapshot });
          if (isTerminalStatus(snapshot.status)) {
            clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status));
          }
        }
      } catch (reconcileError) {
        if (isDefinitiveSessionLoss(reconcileError) && isCurrent(operation)) {
          clearSensitiveSession(reconcileError instanceof SessionApiError ? reconcileError.kind : null);
          return;
        }
      }
    }
    if (isCurrent(operation)) dispatch({
      type: "operationFailed", generation: operation.generation, operationId: operation.id,
      error: error instanceof SessionApiError ? error.kind : "network_failure",
      status: error instanceof SessionApiError ? error.status : null,
      retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null,
    });
  }, [clearSensitiveSession, dispatch, isCurrent]);

  const reconcile = useCallback(async (operation: ActiveOperation, sessionId: string, participantId: string): Promise<boolean> => {
    const snapshot = await owner.current.use(sessionId, participantId,
      (secret) => getSessionStatus(sessionId, secret, { signal: operation.controller.signal }));
    if (!snapshot || !isCurrent(operation)) return false;
    if (snapshot.sessionId !== sessionId || snapshot.participantId !== participantId) throw new SessionApiError("unexpected_response");
    dispatch({ type: "snapshotReceived", generation: operation.generation, operationId: operation.id, snapshot });
    if (isTerminalStatus(snapshot.status)) {
      clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status));
    }
    return true;
  }, [clearSensitiveSession, dispatch, isCurrent]);

  const drainRealtimeReconciliation = useCallback(async () => {
    const queue = reconciliationQueue.current;
    if (queue.running || active.current.size > 0 || !mounted.current) return;
    queue.running = true;
    const retriedRevisions = new Set<number>();
    let reconciliationOutcome: "completed" | "failed" | "cancelled" = "failed";
    const startingSession = stateRef.current.session;
    if (startingSession) dispatch({ type: "statusReadChanged", generation: generationRef.current, status: "checking" });
    try {
      while (mounted.current && active.current.size === 0) {
        const current = stateRef.current.session;
        if (!current) break;
        const force = queue.force;
        const requestedRevision = queue.revision;
        queue.force = false;
        queue.revision = null;
        if (!force && requestedRevision === null) break;
        if (!force && requestedRevision !== null && current.revision !== null && current.revision >= requestedRevision) continue;

        const generation = generationRef.current;
        const controller = new AbortController();
        realtimeReconciliationController.current = controller;
        let snapshot;
        try {
          snapshot = await owner.current.use(current.sessionId, current.participantId,
            (secret) => getSessionStatus(current.sessionId, secret, { signal: controller.signal }));
        } catch (error) {
          if (realtimeReconciliationController.current === controller) realtimeReconciliationController.current = null;
          reconciliationOutcome = controller.signal.aborted ? "cancelled" : "failed";
          if (generation === generationRef.current && !controller.signal.aborted)
            dispatch({ type: "statusReadChanged", generation, status: "failed" });
          recordDiagnosticEvent("status_read_finished", { operation: "reconcile", result: reconciliationOutcome,
            errorCode: diagnosticErrorCode(error), httpStatus: error instanceof SessionApiError ? error.status : null });
          if (generation === generationRef.current && isDefinitiveSessionLoss(error)) {
            clearSensitiveSession(error instanceof SessionApiError ? error.kind : null);
            break;
          }
          // A failed read is not retried by itself. A distinct newer notification arriving
          // during the read remains queued and can request one separate reconciliation.
          if (queue.force || queue.revision !== null) continue;
          break;
        }
        if (realtimeReconciliationController.current === controller) realtimeReconciliationController.current = null;
        if (generation !== generationRef.current || controller.signal.aborted || !mounted.current) break;
        const latest = stateRef.current.session;
        if (!snapshot || !latest || latest.sessionId !== current.sessionId || latest.participantId !== current.participantId ||
            snapshot.sessionId !== current.sessionId || snapshot.participantId !== current.participantId) continue;

        dispatch({ type: "realtimeSnapshotReceived", generation, snapshot });
        dispatch({ type: "statusReadChanged", generation, status: "completed" });
        reconciliationOutcome = "completed";
        recordDiagnosticEvent("status_read_finished", { operation: "reconcile", result: "completed", httpStatus: 200 });
        const activeWebRtc = webRtcOwner.current;
        const logicalWebRtc = webRtcSessionOwner.current;
        if (logicalWebRtc && activeWebRtc?.sessionOwner === logicalWebRtc && activeWebRtc.controller.identity.generation === generation) {
          void logicalWebRtc.coordinator.reconcileAuthoritativeStatus(recoveryIdentityFor(activeWebRtc), snapshot);
          const obsoletePeerEpoch = activeWebRtc?.sessionOwner === logicalWebRtc && !!snapshot.transport &&
            snapshot.transport.negotiationEpoch !== activeWebRtc.identity.negotiationEpoch;
          if ((logicalWebRtc.pendingInterruption || obsoletePeerEpoch) && stateRef.current.signalR !== "recovery_in_progress" &&
              !(snapshot.recovery?.status === "Active" && snapshot.recovery.purpose === "SignalROnly"))
            resumeWebRtcRecoveryRef.current(logicalWebRtc.key);
        }
        if (snapshot.status === "Connected" && activeWebRtc?.key === realtimeKey(generation, current.sessionId, current.participantId) &&
            activeWebRtc.controller.isLocallyReady && connectivityReportAttempted.current === activeWebRtc.key &&
            (logicalWebRtc?.recoveryCycleId === null || snapshot.transport?.status === "Ready")) {
          dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "connected" });
        }
        lastRealtimeRevision.current = Math.max(lastRealtimeRevision.current, snapshot.revision);
        if (isTerminalStatus(snapshot.status)) {
          clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status));
          break;
        }
        if (requestedRevision !== null && snapshot.revision < requestedRevision &&
            (queue.revision === null || queue.revision <= requestedRevision) && !retriedRevisions.has(requestedRevision)) {
          retriedRevisions.add(requestedRevision);
          queue.revision = requestedRevision;
        }
      }
    } finally {
      if (realtimeReconciliationController.current?.signal.aborted) realtimeReconciliationController.current = null;
      queue.running = false;
      const diagnosticFlow = foregroundDiagnosticFlow.current;
      if (diagnosticFlow !== null) {
        recordDiagnosticEvent("foreground_reconciliation_finished", { result: mounted.current ? reconciliationOutcome : "cancelled", operation: "read" }, diagnosticFlow);
        foregroundDiagnosticFlow.current = null;
      }
      settleReconciliationWaiters(reconciliationWaiters.current, mounted.current ? reconciliationOutcome : "cancelled");
    }
  }, [clearSensitiveSession, dispatch]);

  const queueRealtimeReconciliation = useCallback((revision: number | null, force = false) => {
    const queue = reconciliationQueue.current;
    queue.force ||= force;
    if (revision !== null) queue.revision = Math.max(queue.revision ?? 0, revision);
    if (active.current.size === 0) void drainRealtimeReconciliation();
  }, [drainRealtimeReconciliation]);

  const reconcileAndWait = useCallback((): Promise<ReconciliationOutcome> => new Promise((resolve) => {
    reconciliationWaiters.current.add(resolve);
    queueRealtimeReconciliation(null, true);
  }), [queueRealtimeReconciliation]);

  // Foreground lifecycle events only reconcile already-owned state. They never
  // create a recovery cycle or close a session merely because it was backgrounded.
  const lifecycleSessionKey = state.session && state.session.status === "Connected" && state.session.permission === "Approved" &&
    !state.session.reconciliationRequired ? realtimeKey(state.generation, state.session.sessionId, state.session.participantId) : null;
  useEffect(() => {
    if (!lifecycleSessionKey) return;
    let activeListener = true;
    let wasBackgrounded = document.visibilityState !== "visible";
    let lastObservedAt = monotonicNow();
    const observeExecutionGap = () => {
      const now = monotonicNow();
      const gap = Math.max(0, Math.trunc(now - lastObservedAt));
      lastObservedAt = now;
      if (gap >= 1_500) recordDiagnosticEvent("execution_gap_observed", { executionGapMs: gap, reason: "unknown" });
    };
    const markBackgrounded = (source: "blur" | "pagehide") => {
      if (!activeListener) return;
      observeExecutionGap();
      wasBackgrounded = true;
      recordDiagnosticEvent(source === "pagehide" ? "page_hidden" : "window_blurred", { reason: source });
    };
    const reconcileForeground = (source: "visibility" | "pageshow" | "focus") => {
      if (!activeListener) return;
      observeExecutionGap();
      if (source === "visibility") recordDiagnosticEvent("visibility_changed", { reason: document.visibilityState === "visible" ? "visible" : "hidden" });
      if (document.visibilityState !== "visible") { wasBackgrounded = true; return; }
      if (source === "pageshow") recordDiagnosticEvent("page_shown", { reason: source });
      if (source === "focus") recordDiagnosticEvent("window_focused", { reason: source });
      const resumedFromBackground = wasBackgrounded;
      wasBackgrounded = false;
      const current = stateRef.current;
      if (!current.session || realtimeKey(current.generation, current.session.sessionId, current.session.participantId) !== lifecycleSessionKey ||
          current.session.status !== "Connected" || current.session.permission !== "Approved") return;
      if (resumedFromBackground) {
        const flow = createDiagnosticFlow();
        foregroundDiagnosticFlow.current = flow;
        recordDiagnosticEvent("foreground_reconciliation_started", { reason: source }, flow);
      }
      realtimeClient.current?.reconcileReplacementPeerReadiness();
      if (current.signalR === "recovery_in_progress") void recoveryRunner.current(lifecycleSessionKey);
      // One real background-to-foreground transition may request recovery. The
      // existing retry path reconciles backend eligibility and owns all limits.
      if (resumedFromBackground) foregroundRecoveryRunner.current(lifecycleSessionKey);
      else queueRealtimeReconciliation(null, true);
    };
    const visibility = () => reconcileForeground("visibility");
    const pageshow = () => reconcileForeground("pageshow");
    const focus = () => reconcileForeground("focus");
    const blur = () => markBackgrounded("blur");
    const pagehide = () => markBackgrounded("pagehide");
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pageshow", pageshow);
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    window.addEventListener("pagehide", pagehide);
    return () => {
      activeListener = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pageshow", pageshow);
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      window.removeEventListener("pagehide", pagehide);
    };
  }, [lifecycleSessionKey, queueRealtimeReconciliation]);

  useEffect(() => {
    transferCoordinator.setOptions({
      useCredential: (sessionId, participantId, action) => owner.current.use(sessionId, participantId, action),
      getSession: () => {
        const current = stateRef.current;
        const session = current.session;
        if (!session || !session.status || session.revision === null || !session.createdAt || session.reconciliationRequired) return null;
        return { generation: current.generation, session: { sessionId: session.sessionId, participantId: session.participantId,
          role: session.role, permission: session.permission, status: session.status, createdAt: session.createdAt,
          revision: session.revision, pendingParticipantId: session.pendingParticipantId, transport: session.transport ?? null },
          peerGeneration: webRtcOwner.current?.peerGeneration ?? null, localTransportReady: current.webRtc === "connected",
          controlPlaneReady: current.signalR === "transport_connected" };
      },
      onSessionRevision: (revision) => transferRevisionCallback.current(revision),
      onAuthorization: (authorization) => transferAuthorizationCallback.current(authorization),
      getDataChannel: () => webRtcOwner.current?.controller.transferDataChannelPort ?? null,
      completedFiles: completedFileOwner,
    });
    transferRevisionCallback.current = (revision) => queueRealtimeReconciliation(revision);
    transferAuthorizationCallback.current = (authorization) => webRtcOwner.current?.controller.setTransferAuthorization(authorization);
  }, [completedFileOwner, queueRealtimeReconciliation, transferCoordinator]);

  useEffect(() => {
    completedOwnerLifecycle.current += 1;
    return () => {
      const token = ++completedOwnerLifecycle.current;
      queueMicrotask(() => { if (completedOwnerLifecycle.current === token) completedFileOwner.dispose(); });
    };
  }, [completedFileOwner]);

  useEffect(() => {
    fileQueueLifecycle.current += 1;
    return () => {
      const token = ++fileQueueLifecycle.current;
      queueMicrotask(() => { if (fileQueueLifecycle.current === token) sequentialFileQueue.dispose(); });
    };
  }, [sequentialFileQueue]);

  const isRealtimeAttemptCurrent = useCallback((generation: number, sessionId: string, participantId: string, serial: number, key: string) => {
    const current = stateRef.current.session;
    return mounted.current && generationRef.current === generation && realtimeSerial.current === serial &&
      realtimeSessionKey.current === key && current?.sessionId === sessionId && current.participantId === participantId;
  }, []);

  const handleHandoffFailure = useCallback((key: string, failure: SessionSignalingHandoffFailure) => {
    const consumer = signalingConsumer.current;
    if (consumer?.key === key) {
      try { consumer.consumer.onFailure(failure); } catch { /* Consumer errors do not escape the realtime callback. */ }
    } else {
      pendingHandoffFailure.current = { key, failure };
    }
  }, []);

  const deliverHandoff = useCallback((handoff: EarlySignalingHandoff, consumer: SessionSignalingConsumer, role: "Creator" | "Joiner") => {
    if (role === "Joiner" && !handoff.offer) return;
    if (earlySignalingHandoff.current === handoff) earlySignalingHandoff.current = null;
    clearTimeout(handoff.timer);
    const age = monotonicNow() - handoff.receivedAt;
    if (age >= EARLY_SIGNALING_HANDOFF_TIMEOUT_MS) {
      handleHandoffFailure(handoff.key,
        handoff.offer && handoff.candidates.length === 0 ? "early_offer_expired" : "early_signaling_expired");
      return;
    }
    const candidates = handoff.candidates;
    if (role === "Joiner" && handoff.offer) {
      if (candidates.some((candidate) => candidate.negotiationId !== handoff.offer?.negotiationId || candidate.negotiationEpoch !== handoff.offer?.negotiationEpoch ||
          candidate.senderParticipantId !== handoff.offer.senderParticipantId)) {
        handleHandoffFailure(handoff.key, "early_signaling_conflict");
        return;
      }
      try { consumer.onEvent(handoff.offer); }
      catch {
        handleHandoffFailure(handoff.key, "early_signaling_conflict");
        return;
      }
    }
    for (const candidate of candidates) {
      try { consumer.onEvent(candidate); }
      catch {
        handleHandoffFailure(handoff.key, "early_signaling_conflict");
        return;
      }
    }
  }, [handleHandoffFailure]);

  const handleRealtimeSignaling = useCallback((event: SessionSignalingEvent, generation: number, participantId: string, serial: number, key: string) => {
    if (!isRealtimeAttemptCurrent(generation, event.sessionId, participantId, serial, key)) return;
    const current = stateRef.current.session;
    if (!current || isTerminalStatus(current.status)) return;
    if (current.transport && event.negotiationEpoch !== current.transport.negotiationEpoch) return;
    const consumer = signalingConsumer.current;
    const cycle = current.recovery;
    const replacementSnapshot = current.status === "Connected" && current.permission === "Approved" && !current.reconciliationRequired &&
      cycle?.status === "Active" && cycle.purpose === "Transport" && cycle.replacementUsed && cycle.authorizedNegotiationInitiator === "Creator" &&
      current.transport?.status === "Negotiating" && cycle.replacementDeadlineAt !== null && Date.now() < Date.parse(cycle.replacementDeadlineAt) &&
      Date.now() < Date.parse(cycle.deadlineAt) && event.negotiationEpoch === current.transport.negotiationEpoch;
    const isApprovedSnapshot = current.status === "Connecting" && current.permission === "Approved" && !current.reconciliationRequired;
    const consumerOwnsCurrentPeer = !!consumer?.peerOwner && webRtcOwner.current === consumer.peerOwner &&
      consumer.peerOwner.sessionOwner === webRtcSessionOwner.current && consumer.peerOwner.sessionOwner.currentPeerToken === consumer.peerOwner.token &&
      !consumer.peerOwner.abort.signal.aborted && !consumer.peerOwner.controller.isDisposed && event.negotiationEpoch === consumer.peerOwner.identity.negotiationEpoch &&
      (consumer.peerOwner.negotiationId === null || event.negotiationId === consumer.peerOwner.negotiationId);
    const replacementConsumerMatches = replacementSnapshot && consumerOwnsCurrentPeer && consumer?.peerOwner?.replacementCycleId === cycle?.cycleId &&
      consumer.peerOwner.identity.readinessGeneration === current.transport?.readinessGeneration;
    const initialConsumerMatches = isApprovedSnapshot && (!consumer?.peerOwner || (consumerOwnsCurrentPeer && consumer.peerOwner.replacementCycleId === null));
    const existing = earlySignalingHandoff.current;
    if (current.status === "Connecting" && current.permission !== "Approved") {
      if (existing?.key === key) {
        clearTimeout(existing.timer);
        earlySignalingHandoff.current = null;
      }
      handleHandoffFailure(key, "early_signaling_not_applicable");
      return;
    }
    if (consumer?.key === key && (initialConsumerMatches || replacementConsumerMatches) && existing?.key !== key) {
      try { consumer.consumer.onEvent(event); } catch { /* Consumer errors do not escape the realtime callback. */ }
      return;
    }
    if (current.status !== "AwaitingApproval" && current.status !== "Connecting" && !replacementSnapshot) {
      if (event.event === "OfferReceived" || event.event === "IceCandidateReceived") handleHandoffFailure(key, "early_offer_not_applicable");
      return;
    }
    if (pendingHandoffFailure.current?.key === key) return;
    if (event.event !== "OfferReceived" && event.event !== "IceCandidateReceived") return;
    if (event.event === "OfferReceived" && current.role !== "Joiner") {
      handleHandoffFailure(key, "early_signaling_conflict");
      return;
    }

    let handoff = existing?.key === key ? existing : null;
    if (existing && existing.key !== key) {
      clearTimeout(existing.timer);
      earlySignalingHandoff.current = null;
      handoff = null;
    }
    if (!handoff) {
      handoff = {
        key,
        negotiationEpoch: replacementSnapshot ? current.transport?.negotiationEpoch ?? null : null,
        recoveryCycleId: replacementSnapshot ? cycle?.cycleId ?? null : null,
        offer: null,
        candidates: [],
        candidateBytes: 0,
        candidateIdentities: new Set(),
        candidateIdentityOrder: [],
        receivedAt: monotonicNow(),
        timer: setTimeout(() => {
          if (earlySignalingHandoff.current !== handoff) return;
          earlySignalingHandoff.current = null;
          handleHandoffFailure(key,
            handoff?.offer && handoff.candidates.length === 0 ? "early_offer_expired" : "early_signaling_expired");
        }, EARLY_SIGNALING_HANDOFF_TIMEOUT_MS),
      };
      earlySignalingHandoff.current = handoff;
    }

    if (event.event === "OfferReceived") {
      if (handoff.offer) {
        if (sameOffer(handoff.offer, event)) return;
        clearTimeout(handoff.timer);
        earlySignalingHandoff.current = null;
        handleHandoffFailure(key, "early_offer_conflict");
        return;
      }
      if (handoff.candidates.some((candidate) => candidate.negotiationId !== event.negotiationId || candidate.negotiationEpoch !== event.negotiationEpoch ||
          candidate.senderParticipantId !== event.senderParticipantId)) {
        clearTimeout(handoff.timer);
        earlySignalingHandoff.current = null;
        handleHandoffFailure(key, "early_signaling_conflict");
        return;
      }
      handoff.offer = event;
    } else {
      if ((handoff.offer && (handoff.offer.negotiationId !== event.negotiationId || handoff.offer.negotiationEpoch !== event.negotiationEpoch ||
          handoff.offer.senderParticipantId !== event.senderParticipantId)) ||
          (handoff.candidates.length > 0 && (handoff.candidates[0]?.negotiationId !== event.negotiationId || handoff.candidates[0]?.negotiationEpoch !== event.negotiationEpoch ||
            handoff.candidates[0]?.senderParticipantId !== event.senderParticipantId))) {
        clearTimeout(handoff.timer);
        earlySignalingHandoff.current = null;
        handleHandoffFailure(key, "early_signaling_conflict");
        return;
      }
      const identity = candidateIdentity(event);
      if (handoff.candidateIdentities.has(identity)) return;
      const bytes = candidatePayloadBytes(event);
      if (handoff.candidates.length >= EARLY_ICE_HANDOFF_MAX_COUNT ||
          handoff.candidateBytes + bytes > EARLY_ICE_HANDOFF_MAX_BYTES) {
        clearTimeout(handoff.timer);
        earlySignalingHandoff.current = null;
        handleHandoffFailure(key, "early_signaling_overflow");
        return;
      }
      handoff.candidates.push(event);
      handoff.candidateBytes += bytes;
      handoff.candidateIdentities.add(identity);
      handoff.candidateIdentityOrder.push(identity);
      while (handoff.candidateIdentityOrder.length > EARLY_ICE_HANDOFF_MAX_IDENTITIES) {
        const oldest = handoff.candidateIdentityOrder.shift();
        if (oldest !== undefined) handoff.candidateIdentities.delete(oldest);
      }
    }
    if (consumer?.key === key && ((isApprovedSnapshot && initialConsumerMatches) || replacementConsumerMatches))
      deliverHandoff(handoff, consumer.consumer, current.role);
  }, [deliverHandoff, handleHandoffFailure, isRealtimeAttemptCurrent]);

  const subscribeSignaling = useCallback((consumer: SessionSignalingConsumer, peerOwner?: WebRtcOwner): (() => void) => {
    const currentState = stateRef.current;
    const current = currentState.session;
    if (!mounted.current || !current || isTerminalStatus(current.status) ||
        !owner.current.hasBinding(current.sessionId, current.participantId)) return () => undefined;
    const key = realtimeKey(generationRef.current, current.sessionId, current.participantId);
    if (peerOwner && (webRtcOwner.current !== peerOwner || peerOwner.sessionOwner !== webRtcSessionOwner.current ||
        peerOwner.sessionOwner.currentPeerToken !== peerOwner.token || peerOwner.abort.signal.aborted || peerOwner.controller.isDisposed)) return () => undefined;
    const registration: SignalingConsumerRegistration = { key, token: Symbol("signaling-consumer"), consumer, ...(peerOwner ? { peerOwner } : {}) };
    signalingConsumer.current = registration;

    const pendingFailure = pendingHandoffFailure.current;
    if (pendingFailure?.key === key) {
      pendingHandoffFailure.current = null;
      try { consumer.onFailure(pendingFailure.failure); } catch { /* Consumer errors are isolated. */ }
    }

    const handoff = earlySignalingHandoff.current;
    if (handoff?.key === key) {
      const sameAuthorization = handoff.recoveryCycleId === (current.recovery?.cycleId ?? null) &&
        (handoff.recoveryCycleId === null || handoff.negotiationEpoch === (current.transport?.negotiationEpoch ?? null));
      const replacementActive = !handoff.recoveryCycleId || (current.status === "Connected" && current.recovery?.status === "Active" &&
        current.recovery.replacementUsed && current.recovery.cycleId === handoff.recoveryCycleId && current.transport?.status === "Negotiating" &&
        current.transport.negotiationEpoch === handoff.negotiationEpoch && current.recovery.authorizedNegotiationInitiator === "Creator" &&
        !!current.recovery.replacementDeadlineAt && Date.now() < Date.parse(current.recovery.replacementDeadlineAt) && Date.now() < Date.parse(current.recovery.deadlineAt));
      if (sameAuthorization && replacementActive && ((current.status === "Connecting" && current.permission === "Approved" && !current.reconciliationRequired) ||
          (current.status === "Connected" && registration.peerOwner?.replacementCycleId === handoff.recoveryCycleId))) {
        deliverHandoff(handoff, consumer, current.role);
      }
    } else if (handoff) {
      clearTimeout(handoff.timer);
      earlySignalingHandoff.current = null;
    }

    return () => {
      if (signalingConsumer.current?.token === registration.token) signalingConsumer.current = null;
    };
  }, [deliverHandoff]);

  const isCurrentReplacementPeer = useCallback((peerOwner: WebRtcOwner): boolean => {
    const current = stateRef.current.session;
    const logicalOwner = peerOwner.sessionOwner;
    const cycle = current?.recovery;
    const transport = current?.transport;
    return webRtcSessionOwner.current === logicalOwner && webRtcOwner.current === peerOwner && logicalOwner.currentPeerToken === peerOwner.token &&
      !logicalOwner.disposed && !peerOwner.abort.signal.aborted && !peerOwner.controller.isDisposed && current?.sessionId === logicalOwner.sessionId &&
      current.participantId === logicalOwner.participantId && current.status === "Connected" && current.permission === "Approved" &&
      peerOwner.replacementCycleId !== null && cycle?.status === "Active" && cycle.purpose === "Transport" && cycle.replacementUsed &&
      cycle.cycleId === peerOwner.replacementCycleId && cycle.authorizedNegotiationInitiator === "Creator" && transport?.status === "Negotiating" &&
      transport.negotiationEpoch === peerOwner.identity.negotiationEpoch && transport.readinessGeneration === peerOwner.identity.readinessGeneration &&
      !!cycle.replacementDeadlineAt && Date.now() < Date.parse(cycle.replacementDeadlineAt) && Date.now() < Date.parse(cycle.deadlineAt);
  }, []);

  const sendSignaling = useCallback((
    call: SessionSignalingCall,
    options: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs"> = {},
    peerOwner?: WebRtcOwner,
  ): Promise<SignalingInvocationOutcome> => {
    const current = stateRef.current.session;
    const peerCurrent = !peerOwner || (webRtcOwner.current === peerOwner && peerOwner.sessionOwner === webRtcSessionOwner.current &&
      peerOwner.sessionOwner.currentPeerToken === peerOwner.token && !peerOwner.abort.signal.aborted && !peerOwner.controller.isDisposed &&
      call.request.sessionId === peerOwner.identity.sessionId && call.request.negotiationEpoch === peerOwner.identity.negotiationEpoch &&
      peerOwner.negotiationId !== null && call.request.negotiationId === peerOwner.negotiationId);
    const replacementAllowed = peerOwner?.replacementCycleId ? isCurrentReplacementPeer(peerOwner) : false;
    const lifecycleAllowsCall = current?.status === "Connecting"
      ? call.method === "SendIceCandidate" || call.method === "SendOffer" || call.method === "SendAnswer"
      : current?.status === "Connected" && (call.method === "SendIceCandidate" || replacementAllowed);
    if (!current || !lifecycleAllowsCall || current.permission !== "Approved" || current.reconciliationRequired ||
        stateRef.current.signalR !== "transport_connected" || isTerminalStatus(current.status) ||
        !owner.current.hasBinding(current.sessionId, current.participantId) || !peerCurrent ||
        (peerOwner && (call.request.sessionId !== current.sessionId || (call.method !== "SendIceCandidate" && current.status === "Connected" && !replacementAllowed))))
      return Promise.resolve({ kind: "failed", reason: "obsolete", ambiguous: false });
    const invocationOptions = { ...options, generation: generationRef.current };
    if (call.method === "SendOffer") return realtimeClient.current!.sendOffer(call.request, invocationOptions);
    if (call.method === "SendAnswer") return realtimeClient.current!.sendAnswer(call.request, invocationOptions);
    return realtimeClient.current!.sendIceCandidate(call.request, invocationOptions);
  }, [isCurrentReplacementPeer]);

  const sendSignalingOffer = useCallback((request: SdpOfferRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendOffer", request }, options), [sendSignaling]);
  const sendSignalingAnswer = useCallback((request: SdpAnswerRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendAnswer", request }, options), [sendSignaling]);
  const sendSignalingIceCandidate = useCallback((request: IceCandidateRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendIceCandidate", request }, options), [sendSignaling]);

  const createPeerSignalingBoundary = useCallback((peerOwner: WebRtcOwner) => ({
    subscribeSignaling: (consumer: SessionSignalingConsumer) => subscribeSignaling(consumer, peerOwner),
    sendSignalingOffer: (request: SdpOfferRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
      sendSignaling({ method: "SendOffer", request }, options, peerOwner),
    sendSignalingAnswer: (request: SdpAnswerRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
      sendSignaling({ method: "SendAnswer", request }, options, peerOwner),
    sendSignalingIceCandidate: (request: IceCandidateRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
      sendSignaling({ method: "SendIceCandidate", request }, options, peerOwner),
    awaitReplacementPeerReadiness: (request: { sessionId: string; recoveryCycleId: string; negotiationEpoch: string; readinessGeneration: string; negotiationId: string | null },
      deadlineAt: string, options: { signal?: AbortSignal }) => {
      if (!isCurrentReplacementPeer(peerOwner) || request.sessionId !== peerOwner.identity.sessionId ||
          request.negotiationEpoch !== peerOwner.identity.negotiationEpoch ||
          request.readinessGeneration !== peerOwner.identity.readinessGeneration ||
          request.recoveryCycleId !== peerOwner.replacementCycleId) return Promise.resolve({ ready: false as const });
      return realtimeClient.current?.waitForReplacementPeerReadiness(request, deadlineAt,
        { generation: generationRef.current, signal: options.signal }) ?? Promise.resolve({ ready: false as const });
    },
  }), [isCurrentReplacementPeer, sendSignaling, subscribeSignaling]);

  const handleRealtimeNotification = useCallback((notification: SessionRealtimeNotification, generation: number, participantId: string, serial: number, key: string) => {
    if (!isRealtimeAttemptCurrent(generation, notification.sessionId, participantId, serial, key)) return;
    const current = stateRef.current.session;
    if (!current) return;
    const knownRevision = Math.max(current.revision ?? -1, lastRealtimeRevision.current);
    if (notification.revision <= knownRevision) return;
    latestRealtimeNotification.current = notification;

    switch (notification.event) {
      case "PairingRequested":
        if (current.role !== "Creator" || notification.pendingParticipantId === current.participantId) return;
        break;
      case "PairingApproved":
        if (current.role !== "Joiner" || notification.participantId !== current.participantId || notification.state !== "Connecting") return;
        break;
      case "PairingRejected":
        if (current.role !== "Joiner" || notification.participantId !== current.participantId) return;
        lastRealtimeRevision.current = notification.revision;
        clearSensitiveSession(null, false, notification.reason === "approval_expired" ? "approval_expired" : "pairing_rejected");
        return;
      case "PairingWithdrawn":
        if (notification.participantId === current.participantId) {
          lastRealtimeRevision.current = notification.revision;
          clearSensitiveSession(null, false, "request_withdrawn");
          return;
        }
        if (current.role !== "Creator") return;
        break;
      case "SessionTerminated":
        lastRealtimeRevision.current = notification.revision;
        clearSensitiveSession(null, false, outcomeForTerminalStatus(notification.state));
        return;
      case "SessionStateChanged":
      case "TransportStateChanged":
        break;
    }

    lastRealtimeRevision.current = notification.revision;
    queueRealtimeReconciliation(notification.revision);
  }, [clearSensitiveSession, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  const handleRealtimeTransferNotification = useCallback((notification: SessionTransferNotification, generation: number, participantId: string, serial: number, key: string) => {
    if (!isRealtimeAttemptCurrent(generation, notification.sessionId, participantId, serial, key)) return;
    transferCoordinator.onNotification(notification.sessionRevision, notification.transferId, notification.event !== "TransferProgress");
  }, [isRealtimeAttemptCurrent, transferCoordinator]);

  const handleRealtimeClosed = useCallback((generation: number, sessionId: string, participantId: string, serial: number, key: string) => {
    if (!isRealtimeAttemptCurrent(generation, sessionId, participantId, serial, key)) return;
    const established = stateRef.current.session?.status === "Connected";
    dispatch({ type: "realtimeStatusChanged", generation, sessionId, participantId,
      status: established ? "recovery_in_progress" : "disconnected" });
    // SignalR loss does not imply WebRTC loss or logical session termination.
    if (!established && webRtcOwner.current?.key === key) failWebRtcRef.current(key);
    queueRealtimeReconciliation(null, true);
    if (established) void recoveryRunner.current(key).finally(() => resumeWebRtcRecoveryRef.current(key));
  }, [dispatch, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  const startRealtime = useCallback(async (providedTicket?: string, externalSignal?: AbortSignal): Promise<boolean> => {
    const current = stateRef.current.session;
    if (!current || current.reconciliationRequired || current.revision === null || isTerminalStatus(current.status) ||
        !owner.current.hasBinding(current.sessionId, current.participantId) || active.current.size > 0) return false;
    const generation = generationRef.current;
    const key = realtimeKey(generation, current.sessionId, current.participantId);
    const existingWork = realtimeWork.current;
    if (existingWork) {
      if (existingWork.key === key) return existingWork.promise;
      await existingWork.promise;
      if (realtimeWork.current === existingWork) return false;
      return startRealtimeRef.current();
    }
    if (stateRef.current.signalR === "transport_connected") return true;

    const serial = ++realtimeSerial.current;
    const controller = new AbortController();
    const cancelFromCaller = () => controller.abort();
    externalSignal?.addEventListener("abort", cancelFromCaller, { once: true });
    if (externalSignal?.aborted) controller.abort();
    realtimeController.current = controller;
    realtimeSessionKey.current = key;
    lastRealtimeRevision.current = current.revision;
    latestRealtimeNotification.current = null;
    dispatch({ type: "realtimeStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "connecting" });
    let closedDuringStart = false;
    let providedTicketUsed = false;
    const attempt = (async () => {
      const result = await realtimeClient.current!.start({
        sessionId: current.sessionId,
        generation,
        signal: controller.signal,
        getFreshTicket: async () => {
          if (providedTicket !== undefined) {
            if (providedTicketUsed) throw new SessionApiError("unexpected_response");
            providedTicketUsed = true;
            return providedTicket;
          }
          try {
            const ticketResponse = await owner.current.use(current.sessionId, current.participantId,
              (secret) => requestConnectionTicket(current.sessionId, secret, { signal: controller.signal }));
            if (!ticketResponse) throw new SessionApiError("authentication_or_authorization", 401);
            return ticketResponse.ticket;
          } catch (error) {
            if (isDefinitiveSessionLoss(error) && isRealtimeAttemptCurrent(generation, current.sessionId, current.participantId, serial, key))
              clearSensitiveSession(error instanceof SessionApiError ? error.kind : null);
            throw error;
          }
        },
        onNotification: (notification) => handleRealtimeNotification(notification, generation, current.participantId, serial, key),
        onTransferNotification: (notification) => handleRealtimeTransferNotification(notification, generation, current.participantId, serial, key),
        onSignaling: (event) => handleRealtimeSignaling(event, generation, current.participantId, serial, key),
        onClosed: () => {
          closedDuringStart = true;
          handleRealtimeClosed(generation, current.sessionId, current.participantId, serial, key);
        },
      });
      if (!isRealtimeAttemptCurrent(generation, current.sessionId, current.participantId, serial, key)) return false;
      if (!result.connected || closedDuringStart) {
        if (!result.connected && result.failure !== "cancelled") dispatch({
          type: "realtimeStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId,
          status: providedTicket === undefined ? "failed" : "recovery_in_progress",
          failure: result.failure,
        });
        else if (closedDuringStart) dispatch({
          type: "realtimeStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "disconnected",
        });
        return false;
      }
      dispatch({ type: "realtimeStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "transport_connected" });
      queueRealtimeReconciliation(null, true);
      return true;
    })();
    const promise = attempt.finally(() => {
      externalSignal?.removeEventListener("abort", cancelFromCaller);
      if (realtimeWork.current?.serial === serial) realtimeWork.current = null;
      if (realtimeController.current === controller) realtimeController.current = null;
    });
    const work: RealtimeWork = { key, serial, controller, promise };
    realtimeWork.current = work;
    return promise;
  }, [clearSensitiveSession, dispatch, handleRealtimeClosed, handleRealtimeNotification, handleRealtimeSignaling, handleRealtimeTransferNotification, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  useEffect(() => { startRealtimeRef.current = startRealtime; }, [startRealtime]);

  const runSignalRRecovery = useCallback((key: string): Promise<SignalRRecoveryResult> => {
    const current = stateRef.current.session;
    const generation = generationRef.current;
    if (!current || current.status !== "Connected" || current.permission !== "Approved" ||
        realtimeKey(generation, current.sessionId, current.participantId) !== key || !owner.current.hasBinding(current.sessionId, current.participantId))
      return Promise.resolve({ kind: "exhausted", reason: "owner_changed", cycleId: null, attempts: 0 });
    const sessionId = current.sessionId;
    const participantId = current.participantId;
    recordDiagnosticEvent("recovery_operation_started", { operation: "signalr_recovery", recoveryPurpose: "SignalROnly", recoveryPhase: "reconciling",
      eligibilitySource: "fresh", result: "started" });
    const isOwnerCurrent = () => mounted.current && generationRef.current === generation &&
      stateRef.current.session?.sessionId === sessionId && stateRef.current.session.participantId === participantId &&
      stateRef.current.session.status === "Connected" && owner.current.hasBinding(sessionId, participantId);
    dispatch({ type: "realtimeStatusChanged", generation, sessionId, participantId, status: "recovery_in_progress" });
    return recoveryCoordinator.current!.run(key, {
      isOwnerCurrent,
      getStatus: async (signal) => {
        try {
          const snapshot = await owner.current.use(sessionId, participantId,
            (secret) => getSessionStatus(sessionId, secret, { signal }));
          if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
          recordDiagnosticEvent("status_read_finished", { operation: "read", result: "completed", httpStatus: 200 });
          if (isOwnerCurrent()) dispatch({ type: "realtimeSnapshotReceived", generation, snapshot });
          const peer = webRtcOwner.current;
          const webRtcSession = webRtcSessionOwner.current;
          if (isOwnerCurrent() && peer && peer.sessionOwner === webRtcSession) {
            void peer.sessionOwner.coordinator.reconcileAuthoritativeStatus(recoveryIdentityFor(peer), snapshot);
          }
          if (isTerminalStatus(snapshot.status) && isOwnerCurrent()) clearSensitiveSession(null, false, outcomeForTerminalStatus(snapshot.status));
          return snapshot;
        } catch (error) {
          recordDiagnosticEvent("status_read_finished", { operation: "read", result: "failed", errorCode: diagnosticErrorCode(error),
            httpStatus: error instanceof SessionApiError ? error.status : null });
          if (isOwnerCurrent() && error instanceof SessionApiError && error.kind === "authentication_or_authorization")
            clearSensitiveSession(error.kind);
          throw error;
        }
      },
      executeCommand: async (request, signal) => {
        const logicalWebRtc = webRtcSessionOwner.current;
        const execute = async () => {
          recordDiagnosticEvent("recovery_operation_started", { operation: request.operation, recoveryPurpose: "SignalROnly",
            recoveryPhase: "reconciling", eligibilitySource: "fresh", result: "started" });
          try {
            const response = await owner.current.use(sessionId, participantId,
              (secret) => executeRecoveryCommand(sessionId, secret, request, { signal }));
            if (!response) throw new SessionApiError("authentication_or_authorization", 401);
            recordDiagnosticEvent("recovery_operation_finished", { operation: request.operation, recoveryPurpose: "SignalROnly", result: "accepted" });
            return response;
          } catch (error) {
            recordDiagnosticEvent("recovery_operation_finished", { operation: request.operation, recoveryPurpose: "SignalROnly", result: "failed",
              errorCode: diagnosticErrorCode(error), httpStatus: error instanceof SessionApiError ? error.status : null });
            throw error;
          }
        };
        if (logicalWebRtc?.sessionId !== sessionId || logicalWebRtc.participantId !== participantId) return execute();
        return withRecoveryCommand(logicalWebRtc, request.operation, async () => owner.current.use(sessionId, participantId,
          (secret) => getSessionStatus(sessionId, secret, { signal })).then((snapshot) => {
            if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
            return snapshot;
          }), execute);
      },
      requestTicket: async (cycleId, signal) => {
        recordDiagnosticEvent("recovery_operation_started", { operation: "ticket", recoveryPurpose: "SignalROnly", result: "started" });
        try {
          const response = await owner.current.use(sessionId, participantId,
            (secret) => requestConnectionTicket(sessionId, secret, { signal }, cycleId));
          if (!response) throw new SessionApiError("authentication_or_authorization", 401);
          recordDiagnosticEvent("recovery_operation_finished", { operation: "ticket", recoveryPurpose: "SignalROnly", result: "accepted" });
          return response.ticket;
        } catch (error) {
          recordDiagnosticEvent("recovery_operation_finished", { operation: "ticket", recoveryPurpose: "SignalROnly", result: "failed",
            errorCode: diagnosticErrorCode(error), httpStatus: error instanceof SessionApiError ? error.status : null });
          throw error;
        }
      },
      connect: async (ticket, signal) => {
        const connected = await startRealtimeRef.current(ticket, signal);
        if (!connected || signal.aborted) return false;
        return realtimeClient.current?.confirmRecoveryConnection(signal) ?? false;
      },
    }).then((result) => {
      recordDiagnosticEvent("recovery_operation_finished", { operation: "signalr_recovery", recoveryPurpose: "SignalROnly",
        recoveryPhase: result.kind === "reconnected" ? "recovered" : "exhausted", result: result.kind,
        reason: result.kind === "exhausted" ? result.reason : null, authoritativeReady: false });
      if (isOwnerCurrent() && (result.kind === "reconnected" || result.reason !== "cancelled" && result.reason !== "owner_changed")) {
        dispatch({ type: "realtimeStatusChanged", generation, sessionId, participantId,
          status: result.kind === "reconnected" ? "transport_connected" : "recovery_exhausted", recoveryResult: result });
      }
      return result;
    });
  }, [clearSensitiveSession, dispatch]);
  useEffect(() => { recoveryRunner.current = runSignalRRecovery; }, [runSignalRRecovery]);

  useEffect(() => {
    if ((state.session?.status === "Connecting" || state.session?.status === "Connected") && state.session.permission === "Approved") {
      sequentialFileQueue.bind({ sessionId: state.session.sessionId, participantId: state.session.participantId, generation: state.generation });
      transferCoordinator.bind();
    } else {
      sequentialFileQueue.bind(null);
      transferCoordinator.reset();
    }
  }, [state.generation, state.session?.sessionId, state.session?.participantId, state.session?.status,
    state.session?.permission, state.webRtc, state.signalR, sequentialFileQueue, transferCoordinator]);

  useEffect(() => {
    const handoff = earlySignalingHandoff.current;
    if (!handoff) return;
    const current = state.session;
    const key = current ? realtimeKey(state.generation, current.sessionId, current.participantId) : null;
    if (!current || key !== handoff.key || isTerminalStatus(current.status)) {
      clearTimeout(handoff.timer);
      earlySignalingHandoff.current = null;
      return;
    }
    const sameAuthorization = handoff.recoveryCycleId === (current.recovery?.cycleId ?? null) &&
      (handoff.recoveryCycleId === null || handoff.negotiationEpoch === (current.transport?.negotiationEpoch ?? null));
    const consumer = signalingConsumer.current;
    const replacementStateApplicable = handoff.recoveryCycleId !== null && current.status === "Connected" && current.permission === "Approved" &&
      !current.reconciliationRequired && current.recovery?.status === "Active" && current.recovery.replacementUsed &&
      current.recovery.authorizedNegotiationInitiator === "Creator" && current.recovery.cycleId === handoff.recoveryCycleId &&
      current.transport?.status === "Negotiating" && current.transport.negotiationEpoch === handoff.negotiationEpoch &&
      !!current.recovery.replacementDeadlineAt && Date.now() < Date.parse(current.recovery.replacementDeadlineAt) && Date.now() < Date.parse(current.recovery.deadlineAt);
    const replacementApplicable = replacementStateApplicable &&
      consumer?.peerOwner?.replacementCycleId === handoff.recoveryCycleId && webRtcOwner.current === consumer.peerOwner &&
      consumer.peerOwner.identity.negotiationEpoch === handoff.negotiationEpoch && consumer.peerOwner.identity.readinessGeneration === current.transport?.readinessGeneration;
    const initialApplicable = handoff.recoveryCycleId === null && current.status === "Connecting" && current.permission === "Approved" &&
      !current.reconciliationRequired && (!consumer?.peerOwner || (consumer.peerOwner.replacementCycleId === null && webRtcOwner.current === consumer.peerOwner));
    if (sameAuthorization && (replacementApplicable || initialApplicable)) {
      if (consumer?.key !== handoff.key) return;
      deliverHandoff(handoff, consumer.consumer, current.role);
      return;
    }
    if (current.status === "Connecting" && current.permission !== "Approved") {
      clearTimeout(handoff.timer);
      earlySignalingHandoff.current = null;
      handleHandoffFailure(handoff.key, "early_signaling_not_applicable");
      return;
    }
    if (current.status !== "AwaitingApproval" && current.status !== "Connecting" && !replacementStateApplicable) {
      clearTimeout(handoff.timer);
      earlySignalingHandoff.current = null;
      handleHandoffFailure(handoff.key, "early_offer_not_applicable");
    }
  }, [handleHandoffFailure, state.generation, state.session?.participantId,
    state.session, state.session?.reconciliationRequired, state.session?.sessionId, state.session?.status, deliverHandoff]);

  const finish = useCallback((operation: ActiveOperation) => {
    if (active.current.get(operation.id) !== operation) return;
    active.current.delete(operation.id);
    if (mutationId.current === operation.id) mutationId.current = null;
    dispatch({ type: "operationFinished", generation: operation.generation, operationId: operation.id });
    if (reconciliationQueue.current.force || reconciliationQueue.current.revision !== null) void drainRealtimeReconciliation();
    const pendingClose = pendingWebRtcClose.current;
    if (pendingClose && active.current.size === 0) {
      pendingWebRtcClose.current = null;
      queueMicrotask(() => closeWebRtcRef.current(pendingClose));
    }
  }, [dispatch, drainRealtimeReconciliation]);

  const bootstrap = useCallback(async (kind: "create" | "join", pairingCode?: string): Promise<boolean> => {
    const operation = begin(kind);
    if (!operation) return false;
    try {
      if (kind === "create") {
        const created = await createSession({ signal: operation.controller.signal });
        if (!isCurrent(operation)) return false;
        owner.current.set({ sessionId: created.sessionId, participantId: created.participantId, credential: created.credential });
        dispatch({ type: "bootstrapped", generation: operation.generation, operationId: operation.id, source: "create", response: created });
        await reconcile(operation, created.sessionId, created.participantId);
      } else {
        const joined = await joinSession(pairingCode ?? "", { signal: operation.controller.signal });
        if (!isCurrent(operation)) return false;
        owner.current.set({ sessionId: joined.sessionId, participantId: joined.participantId, credential: joined.credential });
        dispatch({ type: "bootstrapped", generation: operation.generation, operationId: operation.id, source: "join", response: joined });
        await reconcile(operation, joined.sessionId, joined.participantId);
      }
      return isCurrent(operation);
    } catch (error) {
      await handleFailure(operation, error, false);
      return false;
    } finally { finish(operation); }
  }, [begin, dispatch, finish, handleFailure, isCurrent, reconcile]);

  const create = useCallback(() => bootstrap("create"), [bootstrap]);
  const join = useCallback((pairingCode: string) => bootstrap("join", pairingCode), [bootstrap]);

  const refreshStatus = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current.session;
    if (!current) return false;
    const operation = begin("refresh");
    if (!operation) return false;
    try { return await reconcile(operation, current.sessionId, current.participantId); }
    catch (error) { await handleFailure(operation, error, false); return false; }
    finally { finish(operation); }
  }, [begin, finish, handleFailure, reconcile]);

  const pendingMutation = useCallback(async (kind: "approve" | "reject", expectedParticipantId: string): Promise<boolean> => {
    const current = stateRef.current.session;
    if (!current || current.role !== "Creator" || current.status !== "AwaitingApproval" ||
        current.reconciliationRequired || current.pendingParticipantId !== expectedParticipantId) return false;
    const pendingId = expectedParticipantId;
    const operation = begin(kind);
    if (!operation) return false;
    try {
      const result = await owner.current.use(current.sessionId, current.participantId, (secret) =>
        kind === "approve"
          ? approveParticipant(current.sessionId, secret, pendingId, { signal: operation.controller.signal })
          : rejectParticipant(current.sessionId, secret, pendingId, { signal: operation.controller.signal }));
      if (!result || !isCurrent(operation)) return false;
      const latest = stateRef.current.session;
      if (!latest || latest.sessionId !== current.sessionId || latest.participantId !== current.participantId ||
          latest.pendingParticipantId !== expectedParticipantId ||
          (latest.revision !== null && lastRealtimeRevision.current > latest.revision &&
            !resultMatchesLatestNotification(result, latestRealtimeNotification.current, expectedParticipantId))) {
        if (lastRealtimeRevision.current >= 0) queueRealtimeReconciliation(lastRealtimeRevision.current);
        return false;
      }
      dispatch({ type: "snapshotReceived", generation: operation.generation, operationId: operation.id, snapshot: result });
      return true;
    } catch (error) { await handleFailure(operation, error, true); return false; }
    finally { finish(operation); }
  }, [begin, dispatch, finish, handleFailure, isCurrent, queueRealtimeReconciliation]);

  const withdraw = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current.session;
    if (!current) return false;
    const operation = begin("withdraw");
    if (!operation) return false;
    try {
      const result = await owner.current.use(current.sessionId, current.participantId,
        (secret) => withdrawJoinRequest(current.sessionId, secret, { signal: operation.controller.signal }));
      if (result !== undefined || !isCurrent(operation)) return false;
      clearSensitiveSession(null, false, "request_withdrawn");
      return true;
    } catch (error) { await handleFailure(operation, error, true); return false; }
    finally { finish(operation); }
  }, [begin, clearSensitiveSession, finish, handleFailure, isCurrent]);

  const close = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current.session;
    if (!current) return false;
    recoveryCoordinator.current?.cancel();
    const operation = begin("close");
    if (!operation) return false;
    const key = realtimeKey(operation.generation, current.sessionId, current.participantId);
    const activeOwner = webRtcOwner.current;
    if (activeOwner?.key === key) {
      webRtcOwner.current = null;
      activeOwner.sessionOwner.currentPeerToken = null;
      suppressedWebRtcScopes.current.add(activeOwner.scope);
      activeOwner.abort.abort();
      activeOwner.controller.dispose("closed");
      dispatch({ type: "webRtcStatusChanged", generation: operation.generation, sessionId: current.sessionId, participantId: current.participantId, status: "terminated" });
    }
    try {
      const result = await owner.current.use(current.sessionId, current.participantId,
        (secret) => closeSession(current.sessionId, secret, { signal: operation.controller.signal }));
      if (!result || !isCurrent(operation)) return false;
      dispatch({ type: "snapshotReceived", generation: operation.generation, operationId: operation.id, snapshot: result });
      clearSensitiveSession(null, true, "session_closed");
      return true;
    } catch (error) { await handleFailure(operation, error, true); return false; }
    finally { finish(operation); }
  }, [begin, clearSensitiveSession, dispatch, finish, handleFailure, isCurrent]);

  const closeAfterWebRtcFailure = useCallback(async (key: string) => {
    const current = stateRef.current.session;
    if (!current || realtimeKey(generationRef.current, current.sessionId, current.participantId) !== key ||
        connectivityReportAttempted.current === `closing:${key}`) return;
    const operation = begin("close");
    if (!operation) { pendingWebRtcClose.current = key; return; }
    connectivityReportAttempted.current = `closing:${key}`;
    try {
      const closed = await owner.current.use(current.sessionId, current.participantId,
        (secret) => closeSession(current.sessionId, secret, { signal: operation.controller.signal }));
      if (!closed || !isCurrent(operation)) return;
      dispatch({ type: "snapshotReceived", generation: operation.generation, operationId: operation.id, snapshot: closed });
      clearSensitiveSession(null, true, "session_closed");
    } catch {
      // Local peer resources are already disposed. Backend closure is best-effort and cannot restore readiness.
    } finally { finish(operation); }
  }, [begin, clearSensitiveSession, dispatch, finish, isCurrent]);
  useEffect(() => { closeWebRtcRef.current = (key) => { void closeAfterWebRtcFailure(key); }; }, [closeAfterWebRtcFailure]);

  const reportConnectivity = useCallback(() => {
    const current = stateRef.current.session;
    const generation = generationRef.current;
    if (!current || current.status !== "Connecting" || current.permission !== "Approved" || current.reconciliationRequired ||
        stateRef.current.signalR !== "transport_connected") return;
    const key = realtimeKey(generation, current.sessionId, current.participantId);
    const activeOwner = webRtcOwner.current;
    if (!activeOwner || activeOwner.key !== key || !activeOwner.controller.isLocallyReady ||
        connectivityReportAttempted.current === key) return;
    // Claim the sole attempt before any asynchronous work begins.
    connectivityReportAttempted.current = key;
    const operation = begin("report_connected");
    if (!operation) {
      dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
      activeOwner.controller.dispose("failed");
      void closeAfterWebRtcFailure(key);
      return;
    }
    dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "awaiting_peer_confirmation" });
    void (async () => {
      try {
        const snapshot = await owner.current.use(current.sessionId, current.participantId,
          (secret) => reportConnected(current.sessionId, secret, { signal: operation.controller.signal }));
        if (!snapshot || !isCurrent(operation)) return;
        dispatch({ type: "snapshotReceived", generation, operationId: operation.id, snapshot });
        if (snapshot.status === "Connected" && activeOwner.controller.isLocallyReady && webRtcOwner.current === activeOwner) {
          dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "connected" });
        } else if (snapshot.status === "Connecting" && activeOwner.controller.isLocallyReady && webRtcOwner.current === activeOwner) {
          dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "awaiting_peer_confirmation" });
        } else {
          activeOwner.controller.dispose("failed");
          dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
          void closeAfterWebRtcFailure(key);
        }
      } catch (error) {
        if (!isCurrent(operation)) return;
        if (isDefinitiveSessionLoss(error)) {
          clearSensitiveSession(error instanceof SessionApiError ? error.kind : null);
          return;
        }
        // The mutation is never retried. One authenticated read can establish only an authoritative Connected state.
        if (isAmbiguous(error) && generationRef.current === generation && stateRef.current.session?.sessionId === current.sessionId &&
            stateRef.current.session.participantId === current.participantId && owner.current.hasBinding(current.sessionId, current.participantId)) {
          // This one status read also satisfies notifications queued while the mutation was active.
          const queuedRevision = reconciliationQueue.current.revision;
          reconciliationQueue.current.revision = null;
          reconciliationQueue.current.force = false;
          try {
            const snapshot = await owner.current.use(current.sessionId, current.participantId,
              (secret) => getSessionStatus(current.sessionId, secret, { signal: operation.controller.signal }));
            if (!snapshot || !isCurrent(operation)) return;
            dispatch({ type: "snapshotReceived", generation, operationId: operation.id, snapshot });
            if (queuedRevision !== null && snapshot.revision < queuedRevision) reconciliationQueue.current.revision = queuedRevision;
            if (snapshot.status === "Connected" && activeOwner.controller.isLocallyReady && webRtcOwner.current === activeOwner) {
              dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "connected" });
              return;
            }
          } catch (readError) {
            if (isDefinitiveSessionLoss(readError) && isCurrent(operation)) {
              clearSensitiveSession(readError instanceof SessionApiError ? readError.kind : null);
              return;
            }
          }
        }
        if (isCurrent(operation)) {
          activeOwner.controller.dispose("failed");
          dispatch({ type: "webRtcStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
          void closeAfterWebRtcFailure(key);
          dispatch({ type: "operationFailed", generation, operationId: operation.id,
            error: error instanceof SessionApiError ? error.kind : "network_failure",
            status: error instanceof SessionApiError ? error.status : null,
            retryAfterMs: error instanceof SessionApiError ? error.retryAfterMs : null });
        }
      } finally { finish(operation); }
    })();
  }, [begin, clearSensitiveSession, closeAfterWebRtcFailure, dispatch, finish, isCurrent]);
  useEffect(() => { reportConnectivityRef.current = reportConnectivity; }, [reportConnectivity]);

  const failWebRtc = useCallback((key: string) => {
    const current = stateRef.current.session;
    if (!current || realtimeKey(generationRef.current, current.sessionId, current.participantId) !== key) return;
    const activeOwner = webRtcOwner.current;
    if (activeOwner?.key === key) {
      webRtcOwner.current = null;
      activeOwner.sessionOwner.currentPeerToken = null;
      suppressedWebRtcScopes.current.add(activeOwner.scope);
      activeOwner.abort.abort();
      activeOwner.controller.dispose("failed");
    }
    for (const operation of active.current.values()) {
      if (operation.kind === "report_connected" && operation.generation === generationRef.current) operation.controller.abort();
    }
    dispatch({ type: "webRtcStatusChanged", generation: generationRef.current, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
    void closeAfterWebRtcFailure(key);
  }, [closeAfterWebRtcFailure, dispatch]);
  useEffect(() => { failWebRtcRef.current = failWebRtc; }, [failWebRtc]);

  const retireUnusablePeer = useCallback((logicalOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner) => {
    if (webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner) return;
    recordDiagnosticEvent("peer_retired", { peerGeneration: peerOwner.peerGeneration, epoch: peerOwner.identity.negotiationEpoch,
      readinessGeneration: peerOwner.identity.readinessGeneration, result: "failed" });
    logicalOwner.coordinator.invalidatePeer(recoveryIdentityFor(peerOwner));
    logicalOwner.currentPeerToken = null;
    logicalOwner.pendingReadinessPeerGeneration = null;
    logicalOwner.pendingInterruption = null;
    webRtcOwner.current = null;
    suppressedWebRtcScopes.current.add(peerOwner.scope);
    clearSignalingHandoff();
    peerOwner.abort.abort();
    peerOwner.controller.dispose("failed");
    transferCoordinator.bind({ reconcile: false });
    transferCoordinator.interruptTransport();
    sequentialFileQueue.pauseForTransportInterruption();
    transferAuthorizationCallback.current(null);
    dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation, sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "temporarily_interrupted" });
  }, [clearSignalingHandoff, dispatch, sequentialFileQueue, transferCoordinator]);

  const createWebRtcRecoveryDependencies = useCallback((logicalOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner) => {
    const identity = recoveryIdentityFor(peerOwner);
    const isSessionOwnerCurrent = (candidate: WebRtcRecoveryIdentity) => mounted.current && !logicalOwner.disposed &&
      webRtcSessionOwner.current === logicalOwner && candidate.sessionId === logicalOwner.sessionId && candidate.sessionGeneration === logicalOwner.generation &&
      generationRef.current === logicalOwner.generation && stateRef.current.session?.sessionId === logicalOwner.sessionId &&
      stateRef.current.session.participantId === logicalOwner.participantId && stateRef.current.session.permission === "Approved" &&
      stateRef.current.session.status === "Connected" && owner.current.hasBinding(logicalOwner.sessionId, logicalOwner.participantId);
    const isPeerOwnerCurrent = (candidate: WebRtcRecoveryIdentity) => isSessionOwnerCurrent(candidate) && webRtcOwner.current === peerOwner &&
      logicalOwner.currentPeerToken === peerOwner.token && candidate.peerGeneration === peerOwner.peerGeneration &&
      candidate.epoch === peerOwner.identity.negotiationEpoch && candidate.readinessGeneration === logicalOwner.readinessGeneration &&
      !peerOwner.controller.isDisposed;
    const reconcile = async (signal: AbortSignal): Promise<SessionStatusResponse> => {
      const snapshot = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => getSessionStatus(logicalOwner.sessionId, secret, { signal }));
      if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
      if (isSessionOwnerCurrent(identity) && snapshot.sessionId === logicalOwner.sessionId) {
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot });
        if (isTerminalStatus(snapshot.status)) clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status));
      }
      return snapshot;
    };
    return {
      isSessionOwnerCurrent,
      isPeerOwnerCurrent,
      reconcile,
      command: (request: Parameters<typeof executeRecoveryCommand>[2], signal: AbortSignal) => {
        const execute = () => owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => executeRecoveryCommand(logicalOwner.sessionId, secret, request, { signal })).then((response) => {
            if (!response) throw new SessionApiError("authentication_or_authorization", 401);
            return response;
          });
        return withRecoveryCommand(logicalOwner, request.operation,
          () => owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
            (secret) => getSessionStatus(logicalOwner.sessionId, secret, { signal })).then((snapshot) => {
              if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
              return snapshot;
            }), execute);
      },
      reportReadiness: (request: Parameters<typeof reportRecoveryReadiness>[2], signal: AbortSignal) => owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => reportRecoveryReadiness(logicalOwner.sessionId, secret, request, { signal })).then((response) => {
          if (!response) throw new SessionApiError("authentication_or_authorization", 401);
          return response;
        }),
      onState: (recoveryState: string, cycle?: SessionStatusResponse["recovery"]) => {
        if (!isPeerOwnerCurrent(recoveryIdentityFor(peerOwner))) return;
        if (cycle) logicalOwner.recoveryCycleId = cycle.cycleId;
        recordDiagnosticEvent("recovery_state_changed", { recoveryPhase: recoveryState, recoveryPurpose: cycle?.purpose ?? "none",
          recoveryEligible: cycle?.retryEligible ?? false,
          deadlineRemainingMs: cycle ? Math.max(0, Date.parse(cycle.deadlineAt) - Date.now()) : null,
          passiveRemainingMs: cycle ? Math.max(0, Date.parse(cycle.passiveDeadlineAt) - Date.now()) : null,
          replacementRemainingMs: cycle?.replacementDeadlineAt ? Math.max(0, Date.parse(cycle.replacementDeadlineAt) - Date.now()) : null,
          epoch: cycle ? logicalOwner.negotiationEpoch : null, readinessGeneration: cycle ? logicalOwner.readinessGeneration : null,
          peerGeneration: peerOwner.peerGeneration });
        if (recoveryState === "recovered") recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery",
          recoveryPurpose: "Transport", recoveryPhase: "recovered", result: "completed", authoritativeReady: true, eligibilitySource: "fresh",
          bindingSource: "authoritative", epoch: logicalOwner.negotiationEpoch, readinessGeneration: logicalOwner.readinessGeneration,
          peerGeneration: peerOwner.peerGeneration });
        if (recoveryState === "passive_recovery") {
          if (cycle) logicalOwner.recoveryCycleId = cycle.cycleId;
          dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation, sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "temporarily_interrupted" });
        } else if (recoveryState === "recovered") {
          const currentIdentity = recoveryIdentityFor(peerOwner);
          if (peerOwner.controller.acknowledgeAuthoritativeRecovery(currentIdentity.epoch, currentIdentity.readinessGeneration)) {
            logicalOwner.recoveryCycleId = null;
            logicalOwner.pendingInterruption = null;
            logicalOwner.pendingReadinessPeerGeneration = null;
            dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation, sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "connected" });
          }
        } else if (recoveryState === "terminal") clearSensitiveSession(null, true, "session_closed");
      },
    };
  }, [clearSensitiveSession, dispatch]);

  const createPeerlessRecoveryDependencies = useCallback((logicalOwner: WebRtcSessionOwner) => {
    const isLogicalOwnerCurrent = (candidate: WebRtcPeerlessRecoveryIdentity) => mounted.current && !logicalOwner.disposed &&
      webRtcSessionOwner.current === logicalOwner && candidate.sessionId === logicalOwner.sessionId && candidate.sessionGeneration === logicalOwner.generation &&
      candidate.epoch === logicalOwner.negotiationEpoch && candidate.readinessGeneration === logicalOwner.readinessGeneration &&
      candidate.nextPeerGeneration === logicalOwner.nextPeerGeneration + 1 &&
      generationRef.current === logicalOwner.generation && stateRef.current.session?.sessionId === logicalOwner.sessionId &&
      stateRef.current.session.participantId === logicalOwner.participantId && stateRef.current.session.status === "Connected" &&
      stateRef.current.session.permission === "Approved" && owner.current.hasBinding(logicalOwner.sessionId, logicalOwner.participantId);
    const reconcile = async (signal: AbortSignal): Promise<SessionStatusResponse> => {
      const snapshot = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => getSessionStatus(logicalOwner.sessionId, secret, { signal }));
      if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
      if (isLogicalOwnerCurrent({ sessionId: logicalOwner.sessionId, sessionGeneration: logicalOwner.generation,
        epoch: snapshot.transport?.negotiationEpoch ?? logicalOwner.readinessGeneration, readinessGeneration: snapshot.transport?.readinessGeneration ?? logicalOwner.readinessGeneration,
        nextPeerGeneration: logicalOwner.nextPeerGeneration + 1 })) {
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot });
        if (isTerminalStatus(snapshot.status)) clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status));
      }
      return snapshot;
    };
    return {
      isLogicalOwnerCurrent,
      isSessionOwnerCurrent: () => false,
      isPeerOwnerCurrent: () => false,
      reconcile,
      command: (request: Parameters<typeof executeRecoveryCommand>[2], signal: AbortSignal) => withRecoveryCommand(logicalOwner, request.operation,
        async () => {
          const snapshot = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
            (secret) => getSessionStatus(logicalOwner.sessionId, secret, { signal }));
          if (!snapshot) throw new SessionApiError("authentication_or_authorization", 401);
          return snapshot;
        },
        async () => {
          const response = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
            (secret) => executeRecoveryCommand(logicalOwner.sessionId, secret, request, { signal }));
          if (!response) throw new SessionApiError("authentication_or_authorization", 401);
          return response;
        }),
      reportReadiness: (request: Parameters<typeof reportRecoveryReadiness>[2], signal: AbortSignal) => owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => reportRecoveryReadiness(logicalOwner.sessionId, secret, request, { signal })).then((response) => {
          if (!response) throw new SessionApiError("authentication_or_authorization", 401);
          return response;
        }),
      onState: (recoveryState: string) => {
        if (!isLogicalOwnerCurrent({ sessionId: logicalOwner.sessionId, sessionGeneration: logicalOwner.generation,
          epoch: logicalOwner.readinessGeneration, readinessGeneration: logicalOwner.readinessGeneration, nextPeerGeneration: logicalOwner.nextPeerGeneration + 1 })) return;
        recordDiagnosticEvent("recovery_state_changed", { recoveryPhase: recoveryState, recoveryPurpose: "Transport", peerGeneration: null,
          epoch: logicalOwner.negotiationEpoch, readinessGeneration: logicalOwner.readinessGeneration });
        if (recoveryState === "passive_recovery") dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation,
          sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "temporarily_interrupted" });
      },
    };
  }, [clearSensitiveSession, dispatch]);

  const startWebRtcRecovery = useCallback((logicalOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner, _identity: WebRtcRecoveryIdentity,
    explicitRetry = false, foregroundAdoptionOnly = false) => {
    if (logicalOwner.recoveryWorkflow) return logicalOwner.recoveryWorkflow;
    recordDiagnosticEvent("recovery_operation_started", { operation: "transport_recovery", recoveryPurpose: "Transport", recoveryPhase: "reconciling",
      eligibilitySource: "fresh", bindingSource: "previous_peer", epoch: peerOwner.identity.negotiationEpoch,
      readinessGeneration: peerOwner.identity.readinessGeneration, peerGeneration: peerOwner.peerGeneration, result: "started" });
    const work = (async () => {
      if (webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner || logicalOwner.disposed) return;
      try {
        const snapshot = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => getSessionStatus(logicalOwner.sessionId, secret));
        if (!snapshot || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner || logicalOwner.disposed) return;
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot });
        if (isTerminalStatus(snapshot.status)) { clearSensitiveSession(null, true, outcomeForTerminalStatus(snapshot.status)); return; }
        const currentSession = stateRef.current.session;
        const replacementAlreadyAuthorized = !!currentSession && currentSession.sessionId === logicalOwner.sessionId &&
          currentSession.participantId === logicalOwner.participantId && !currentSession.reconciliationRequired &&
          snapshot.revision >= (currentSession.revision ?? 0) && snapshot.status === "Connected" && snapshot.permission === "Approved" && !!snapshot.transport &&
          snapshot.transport.status === "Negotiating" && snapshot.recovery?.status === "Active" && snapshot.recovery.purpose === "Transport" &&
          snapshot.recovery.replacementUsed && snapshot.recovery.authorizedNegotiationInitiator === "Creator" && !!snapshot.recovery.replacementDeadlineAt &&
          Date.now() < Date.parse(snapshot.recovery.replacementDeadlineAt) && Date.now() < Date.parse(snapshot.recovery.deadlineAt) &&
          (!logicalOwner.recoveryCycleId || logicalOwner.recoveryCycleId === snapshot.recovery.cycleId) &&
          isCounterAdvanced(snapshot.transport.negotiationEpoch, peerOwner.identity.negotiationEpoch) &&
          isCounterAdvanced(snapshot.transport.readinessGeneration, peerOwner.identity.readinessGeneration);
        if (!snapshot.transport || (snapshot.transport.negotiationEpoch !== peerOwner.identity.negotiationEpoch && !replacementAlreadyAuthorized) ||
            (foregroundAdoptionOnly && !replacementAlreadyAuthorized)) return;
        if (!replacementAlreadyAuthorized) {
          logicalOwner.readinessGeneration = snapshot.transport.readinessGeneration;
          logicalOwner.negotiationEpoch = snapshot.transport.negotiationEpoch;
        }
        if (snapshot.recovery?.status === "Exhausted" && !explicitRetry) {
          retireUnusablePeer(logicalOwner, peerOwner);
          return;
        }
        if (snapshot.recovery?.status === "Exhausted" && !snapshot.recoveryRetryEligible) {
          retireUnusablePeer(logicalOwner, peerOwner);
          return;
        }
        const dependencies = createWebRtcRecoveryDependencies(logicalOwner, peerOwner);
        const runIdentity = recoveryIdentityFor(peerOwner);
        const result = await logicalOwner.coordinator.run(runIdentity, dependencies);
        recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport",
          recoveryPhase: result.kind === "exhausted" ? "exhausted" : result.kind, result: result.kind,
          reason: result.kind === "exhausted" ? result.reason : null, eligibilitySource: "fresh", bindingSource: "previous_peer",
          epoch: result.kind === "replacement_authorized" ? result.transport.negotiationEpoch : runIdentity.epoch,
          readinessGeneration: result.kind === "replacement_authorized" ? result.transport.readinessGeneration : runIdentity.readinessGeneration,
          peerGeneration: peerOwner.peerGeneration, authoritativeReady: result.kind === "recovered" });
        if (webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner || logicalOwner.disposed) return;
        if (result.kind === "passive_recovery") {
          logicalOwner.recoveryCycleId = result.cycle.cycleId;
          logicalOwner.readinessGeneration = result.transport.readinessGeneration;
          if (logicalOwner.pendingReadinessPeerGeneration === peerOwner.peerGeneration && peerOwner.controller.isLocallyReady)
            void logicalOwner.coordinator.reportNativeReadiness(recoveryIdentityFor(peerOwner), result.cycle.cycleId, dependencies);
        } else if (result.kind === "replacement_authorized") {
          const fresh = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
            (secret) => getSessionStatus(logicalOwner.sessionId, secret));
          if (fresh && isTerminalStatus(fresh.status) && webRtcSessionOwner.current === logicalOwner && logicalOwner.generation === generationRef.current) {
            clearSensitiveSession(null, true, outcomeForTerminalStatus(fresh.status));
            return;
          }
          if (!fresh || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner || logicalOwner.disposed ||
              fresh.status !== "Connected" || fresh.permission !== "Approved" || fresh.revision < result.revision ||
              fresh.recovery?.cycleId !== result.cycle.cycleId || fresh.recovery.status !== "Active" || fresh.recovery.purpose !== "Transport" ||
              !fresh.recovery.replacementUsed || fresh.recovery.authorizedNegotiationInitiator !== "Creator" ||
              fresh.transport?.status !== "Negotiating" || fresh.transport.negotiationEpoch !== result.transport.negotiationEpoch ||
              fresh.transport.readinessGeneration !== result.transport.readinessGeneration ||
              !fresh.recovery.replacementDeadlineAt || Date.now() >= Date.parse(fresh.recovery.replacementDeadlineAt) ||
              Date.now() >= Date.parse(fresh.recovery.deadlineAt) || Date.now() >= Date.parse(result.cycle.replacementDeadlineAt ?? "") ||
              Date.now() >= Date.parse(result.cycle.deadlineAt)) {
            if (fresh && webRtcSessionOwner.current === logicalOwner && webRtcOwner.current === peerOwner && !logicalOwner.disposed &&
                fresh.status === "Connected" && fresh.transport?.negotiationEpoch !== peerOwner.identity.negotiationEpoch)
              retireUnusablePeer(logicalOwner, peerOwner);
            return;
          }
          dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: fresh });
          replaceAuthorizedPeerRef.current(logicalOwner, peerOwner, result);
        } else if (result.kind === "exhausted" && (result.reason === "deadline" || result.reason === "backend_exhausted")) {
          logicalOwner.recoveryCycleId = null;
          logicalOwner.pendingInterruption = null;
          if (stateRef.current.session?.transport?.status !== "Ready") retireUnusablePeer(logicalOwner, peerOwner);
        }
      } catch (error) {
        recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport", recoveryPhase: "command_failed",
          result: "failed", errorCode: diagnosticErrorCode(error), httpStatus: error instanceof SessionApiError ? error.status : null,
          bindingSource: "previous_peer", peerGeneration: peerOwner.peerGeneration });
        if (error instanceof SessionApiError && isDefinitiveSessionLoss(error) && webRtcSessionOwner.current === logicalOwner)
          clearSensitiveSession(error.kind);
      }
    })();
    logicalOwner.recoveryWorkflow = work;
    void work.then(() => {
      if (logicalOwner.recoveryWorkflow === work) logicalOwner.recoveryWorkflow = null;
    }, () => {
      if (logicalOwner.recoveryWorkflow === work) logicalOwner.recoveryWorkflow = null;
    });
    return work;
  }, [clearSensitiveSession, createWebRtcRecoveryDependencies, dispatch, retireUnusablePeer]);

  const reportWebRtcReadiness = useCallback((logicalOwner: WebRtcSessionOwner, peerOwner: WebRtcOwner) => {
    const cycleId = logicalOwner.recoveryCycleId;
    if (!cycleId || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== peerOwner || logicalOwner.disposed) return;
    const identity = recoveryIdentityFor(peerOwner);
    void logicalOwner.coordinator.reportNativeReadiness(identity, cycleId, createWebRtcRecoveryDependencies(logicalOwner, peerOwner));
  }, [createWebRtcRecoveryDependencies]);

  const replaceAuthorizedPeer = useCallback((logicalOwner: WebRtcSessionOwner, oldPeer: WebRtcOwner | null,
    authorization: Extract<WebRtcRecoveryResult, { kind: "replacement_authorized" }> | Extract<WebRtcPeerlessRecoveryResult, { kind: "replacement_authorized" }>) => {
    const current = stateRef.current.session;
    const now = Date.now();
    if (webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== oldPeer || logicalOwner.disposed || !current ||
        current.sessionId !== logicalOwner.sessionId || current.participantId !== logicalOwner.participantId || current.status !== "Connected" ||
        current.permission !== "Approved" || current.revision === null || current.revision < authorization.revision ||
        current.recovery?.cycleId !== authorization.cycle.cycleId || current.recovery.status !== "Active" ||
        current.recovery.purpose !== "Transport" || !current.recovery.replacementUsed ||
        current.recovery.authorizedNegotiationInitiator !== "Creator" || !current.recovery.replacementDeadlineAt ||
        now >= Date.parse(current.recovery.replacementDeadlineAt) || now >= Date.parse(current.recovery.deadlineAt) ||
        authorization.cycle.status !== "Active" || !authorization.cycle.replacementUsed ||
        authorization.cycle.authorizedNegotiationInitiator !== "Creator" || authorization.transport.status !== "Negotiating" ||
        current.recovery?.cycleId !== authorization.cycle.cycleId || current.transport?.negotiationEpoch !== authorization.transport.negotiationEpoch ||
        current.transport?.readinessGeneration !== authorization.transport.readinessGeneration || now >= Date.parse(authorization.cycle.deadlineAt) ||
        !authorization.cycle.replacementDeadlineAt || now >= Date.parse(authorization.cycle.replacementDeadlineAt)) return;

    const peerlessAuthorization = "owner" in authorization;
    const priorIdentity = oldPeer ? recoveryIdentityFor(oldPeer) : null;
    recordDiagnosticEvent("peer_replacement_started", { peerGeneration: oldPeer?.peerGeneration ?? null, epoch: authorization.transport.negotiationEpoch,
      readinessGeneration: authorization.transport.readinessGeneration, recoveryPurpose: authorization.cycle.purpose, result: "started" });
    if (priorIdentity) logicalOwner.coordinator.invalidatePeer(priorIdentity);
    // Invalidate ownership before abort, handler cleanup or native disposal.
    logicalOwner.currentPeerToken = null;
    webRtcOwner.current = null;
    logicalOwner.pendingReadinessPeerGeneration = null;
    if (oldPeer) {
      recordDiagnosticEvent("peer_retired", { peerGeneration: oldPeer.peerGeneration, epoch: oldPeer.identity.negotiationEpoch,
        readinessGeneration: oldPeer.identity.readinessGeneration, result: "completed" });
      suppressedWebRtcScopes.current.add(oldPeer.scope);
      clearSignalingHandoff();
      oldPeer.abort.abort();
      oldPeer.controller.dispose("closed");
    }
    // Retire the old DataChannel subscription before any replacement work can publish messages.
    transferCoordinator.bind({ reconcile: false });

    const peerGeneration = ++logicalOwner.nextPeerGeneration;
    const token = {};
    const scope = {};
    const abort = new AbortController();
    const identity: WebRtcSessionIdentity = { sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, role: logicalOwner.role,
      generation: logicalOwner.generation, peerGeneration, negotiationEpoch: authorization.transport.negotiationEpoch,
      readinessGeneration: authorization.transport.readinessGeneration, ownershipScope: scope };
    const newIdentity: WebRtcRecoveryIdentity = { sessionId: identity.sessionId, sessionGeneration: identity.generation, peerGeneration,
      epoch: identity.negotiationEpoch, readinessGeneration: identity.readinessGeneration };
    logicalOwner.readinessGeneration = authorization.transport.readinessGeneration;
    logicalOwner.negotiationEpoch = authorization.transport.negotiationEpoch;
    logicalOwner.currentPeerToken = token;
    let peerlessAdopted = false;
    if (peerlessAuthorization && "owner" in authorization) {
      webRtcPeerReservation.current = { sessionOwner: logicalOwner, token, identity: newIdentity };
      const logicalDependencies = createPeerlessRecoveryDependencies(logicalOwner);
      peerlessAdopted = logicalOwner.coordinator.adoptPeerlessReplacement(authorization.owner, newIdentity, authorization, {
        ...logicalDependencies,
        isSessionOwnerCurrent: (candidate) => webRtcSessionOwner.current === logicalOwner && !logicalOwner.disposed &&
          candidate.sessionId === logicalOwner.sessionId && candidate.sessionGeneration === logicalOwner.generation &&
          generationRef.current === logicalOwner.generation && stateRef.current.session?.status === "Connected" &&
          stateRef.current.session.permission === "Approved" && owner.current.hasBinding(logicalOwner.sessionId, logicalOwner.participantId),
        isPeerOwnerCurrent: (candidate) => webRtcPeerReservation.current?.sessionOwner === logicalOwner &&
          webRtcPeerReservation.current.token === token && sameWebRtcRecoveryOwner(webRtcPeerReservation.current.identity, candidate),
      });
      if (!peerlessAdopted) {
        webRtcPeerReservation.current = null;
        logicalOwner.currentPeerToken = null;
        return;
      }
    }
    const replacementAuth = { status: "Connected", permission: "Approved", signalRReady: stateRef.current.signalR === "transport_connected",
      replacement: { cycleId: authorization.cycle.cycleId, revision: authorization.revision, epoch: authorization.transport.negotiationEpoch,
        readinessGeneration: authorization.transport.readinessGeneration, replacementDeadlineAt: authorization.cycle.replacementDeadlineAt,
        overallDeadlineAt: authorization.cycle.deadlineAt } };
    const created = WebRtcSessionController.create({ identity, authorization: replacementAuth, callbacks: {
      onNegotiationStarted: (negotiationId, epoch) => {
        const activePeer = webRtcOwner.current;
        if (epoch === identity.negotiationEpoch && activePeer?.token === token && activePeer.identity === identity) activePeer.negotiationId = negotiationId;
      },
      onStatus: (status) => {
        if (webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== token || suppressedWebRtcScopes.current.has(scope)) return;
        if ((status === "failed" || status === "closed") && webRtcOwner.current?.token === token) retireUnusablePeer(logicalOwner, webRtcOwner.current);
      },
      onDataChannelStatus: (status) => {
        if (webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== token || suppressedWebRtcScopes.current.has(scope)) return;
        if (status === "closing" || status === "closed" || status === "error") {
          transferCoordinator.interruptTransport();
          sequentialFileQueue.pauseForTransportInterruption();
          dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation,
            sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "temporarily_interrupted" });
        }
      },
      onReadiness: (ready) => {
        if (webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== token || suppressedWebRtcScopes.current.has(scope)) return;
        if (ready && webRtcOwner.current?.token === token && logicalOwner.recoveryCycleId) reportWebRtcReadiness(logicalOwner, webRtcOwner.current);
      },
      onEstablishedInterruption: (reason) => {
        if (webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== token || suppressedWebRtcScopes.current.has(scope)) return;
        recordDiagnosticEvent("transport_interrupted", { reason, peerGeneration });
        transferCoordinator.interruptTransport();
        sequentialFileQueue.pauseForTransportInterruption();
        const activePeer = webRtcOwner.current;
        if (activePeer?.token === token) startWebRtcRecoveryRef.current(logicalOwner, activePeer, recoveryIdentityFor(activePeer));
      },
    }, signal: abort.signal },);
    if (!created.created) {
      if (peerlessAdopted) logicalOwner.coordinator.invalidatePeer(newIdentity);
      if (webRtcPeerReservation.current?.token === token) webRtcPeerReservation.current = null;
      logicalOwner.currentPeerToken = null;
      logicalOwner.recoveryCycleId = authorization.cycle.cycleId;
      dispatch({ type: "webRtcStatusChanged", generation: logicalOwner.generation, sessionId: logicalOwner.sessionId, participantId: logicalOwner.participantId, status: "temporarily_interrupted" });
      return;
    }
    const newPeer: WebRtcOwner = { key: logicalOwner.key, scope, token, peerGeneration, identity, sessionOwner: logicalOwner,
      controller: created.controller, abort, cleanupToken: null, replacementCycleId: authorization.cycle.cycleId, negotiationId: null };
    if (webRtcPeerReservation.current?.token === token) webRtcPeerReservation.current = null;
    webRtcOwner.current = newPeer;
    logicalOwner.lastPeerBinding = { epoch: identity.negotiationEpoch, readinessGeneration: identity.readinessGeneration };
    recordDiagnosticEvent("peer_created", { peerGeneration, epoch: identity.negotiationEpoch, readinessGeneration: identity.readinessGeneration,
      result: peerlessAdopted ? "started" : "accepted" });
    if (oldPeer) recordDiagnosticEvent("peer_replacement_finished", { peerGeneration, epoch: identity.negotiationEpoch, result: "completed" });
    // Peer ownership is ref-backed, so the state effect may not run when only the peer generation changes.
    // Rebind explicitly to the new port; bind() is idempotent when the state effect later observes readiness.
    transferCoordinator.bind({ reconcile: false });
    logicalOwner.recoveryCycleId = authorization.cycle.cycleId;
    logicalOwner.pendingInterruption = null;
    const actualIdentity = recoveryIdentityFor(newPeer);
    const dependencies = createWebRtcRecoveryDependencies(logicalOwner, newPeer);
    const adopted = peerlessAuthorization && "owner" in authorization
      ? peerlessAdopted && sameWebRtcRecoveryOwner(newIdentity, actualIdentity)
      : !!priorIdentity && !peerlessAuthorization && logicalOwner.coordinator.adoptAuthorizedReplacementPeer(priorIdentity, newIdentity,
        authorization as Extract<WebRtcRecoveryResult, { kind: "replacement_authorized" }>, dependencies);
    if (!adopted) {
      retireUnusablePeer(logicalOwner, newPeer);
      return;
    }
    void (async () => {
      if (stateRef.current.signalR !== "transport_connected") {
        const signalingRecovery = await recoveryRunner.current(logicalOwner.key);
        if (signalingRecovery.kind !== "reconnected") { retireUnusablePeer(logicalOwner, newPeer); return; }
      }
      if (webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== newPeer || logicalOwner.disposed) return;
      const fresh = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => getSessionStatus(logicalOwner.sessionId, secret, { signal: abort.signal }));
      if (!fresh || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current !== newPeer || logicalOwner.disposed) return;
      if (isTerminalStatus(fresh.status)) { clearSensitiveSession(null, true, outcomeForTerminalStatus(fresh.status)); return; }
      if (fresh.status !== "Connected" || fresh.permission !== "Approved" || fresh.recovery?.status !== "Active" ||
          fresh.recovery.cycleId !== authorization.cycle.cycleId || !fresh.recovery.replacementUsed ||
          fresh.transport?.status !== "Negotiating" || fresh.transport.negotiationEpoch !== identity.negotiationEpoch ||
          fresh.transport.readinessGeneration !== identity.readinessGeneration || !fresh.recovery.replacementDeadlineAt ||
          Date.now() >= Date.parse(fresh.recovery.replacementDeadlineAt) || Date.now() >= Date.parse(fresh.recovery.deadlineAt)) {
        retireUnusablePeer(logicalOwner, newPeer);
        return;
      }
      dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: fresh });
      if (!isCurrentReplacementPeer(newPeer) || stateRef.current.signalR !== "transport_connected") {
        retireUnusablePeer(logicalOwner, newPeer);
        return;
      }
      const result = await newPeer.controller.startAuthorizedReplacementNegotiation(createPeerSignalingBoundary(newPeer));
      if (!result.succeeded && webRtcSessionOwner.current === logicalOwner && webRtcOwner.current === newPeer && !abort.signal.aborted)
        retireUnusablePeer(logicalOwner, newPeer);
    })().then(() => {
      recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport",
        recoveryPhase: "replacement_negotiation_started", result: "accepted", authoritativeReady: false, eligibilitySource: "fresh" });
    }).catch((error: unknown) => {
      recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport",
        recoveryPhase: "command_failed", result: "failed", errorCode: diagnosticErrorCode(error),
        httpStatus: error instanceof SessionApiError ? error.status : null, eligibilitySource: "fresh" });
      if (error instanceof SessionApiError && isDefinitiveSessionLoss(error) && webRtcSessionOwner.current === logicalOwner)
        clearSensitiveSession(error.kind);
      else if (webRtcSessionOwner.current === logicalOwner && webRtcOwner.current === newPeer) retireUnusablePeer(logicalOwner, newPeer);
    });
  }, [clearSensitiveSession, clearSignalingHandoff, createPeerlessRecoveryDependencies, createPeerSignalingBoundary, createWebRtcRecoveryDependencies, dispatch, isCurrentReplacementPeer,
    reportWebRtcReadiness, retireUnusablePeer, sequentialFileQueue, transferCoordinator]);

  useEffect(() => { startWebRtcRecoveryRef.current = startWebRtcRecovery; }, [startWebRtcRecovery]);
  useEffect(() => { reportWebRtcReadinessRef.current = reportWebRtcReadiness; }, [reportWebRtcReadiness]);
  useEffect(() => { replaceAuthorizedPeerRef.current = replaceAuthorizedPeer; }, [replaceAuthorizedPeer]);
  useEffect(() => {
    resumeWebRtcRecoveryRef.current = (key) => {
      const logicalOwner = webRtcSessionOwner.current;
      const peerOwner = webRtcOwner.current;
      if (!logicalOwner || logicalOwner.key !== key || logicalOwner.disposed || logicalOwner.recoveryWorkflow) return;
      const work = (async () => {
        if (peerOwner && peerOwner.sessionOwner === logicalOwner) {
          await startWebRtcRecoveryRef.current(logicalOwner, peerOwner, logicalOwner.pendingInterruption ?? recoveryIdentityFor(peerOwner), false,
            logicalOwner.pendingInterruption === null);
          return;
        }
        const current = stateRef.current.session;
        if (!current || current.recovery?.status !== "Active" || current.recovery.purpose !== "Transport" || !current.transport) return;
        const fresh = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => getSessionStatus(logicalOwner.sessionId, secret));
        if (!fresh || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current || logicalOwner.disposed) return;
        if (isTerminalStatus(fresh.status)) { clearSensitiveSession(null, true, outcomeForTerminalStatus(fresh.status)); return; }
        if (fresh.status !== "Connected" || fresh.permission !== "Approved" || fresh.recovery?.status !== "Active" ||
            fresh.recovery.purpose !== "Transport" || !fresh.transport) return;
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: fresh });
        logicalOwner.negotiationEpoch = fresh.transport.negotiationEpoch;
        logicalOwner.readinessGeneration = fresh.transport.readinessGeneration;
        const identity: WebRtcPeerlessRecoveryIdentity = { sessionId: logicalOwner.sessionId, sessionGeneration: logicalOwner.generation,
          epoch: logicalOwner.negotiationEpoch, readinessGeneration: logicalOwner.readinessGeneration, nextPeerGeneration: logicalOwner.nextPeerGeneration + 1,
          previousPeerBinding: logicalOwner.lastPeerBinding };
        recordDiagnosticEvent("recovery_operation_started", { operation: "transport_recovery", recoveryPurpose: "Transport", recoveryPhase: "reconciling",
          eligibilitySource: "fresh", bindingSource: logicalOwner.lastPeerBinding ? "previous_peer" : "authoritative",
          previousEpoch: logicalOwner.lastPeerBinding?.epoch, previousReadinessGeneration: logicalOwner.lastPeerBinding?.readinessGeneration,
          epoch: identity.epoch, readinessGeneration: identity.readinessGeneration, result: "started" });
        const result = await logicalOwner.coordinator.runPeerless(identity, createPeerlessRecoveryDependencies(logicalOwner), { allowStart: false });
        recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport",
          recoveryPhase: result.kind === "exhausted" ? "exhausted" : result.kind, result: result.kind,
          reason: result.kind === "exhausted" ? result.reason : null, eligibilitySource: "fresh", bindingSource: logicalOwner.lastPeerBinding ? "previous_peer" : "authoritative",
          previousEpoch: logicalOwner.lastPeerBinding?.epoch, previousReadinessGeneration: logicalOwner.lastPeerBinding?.readinessGeneration,
          epoch: result.kind === "replacement_authorized" ? result.transport.negotiationEpoch : identity.epoch,
          readinessGeneration: result.kind === "replacement_authorized" ? result.transport.readinessGeneration : identity.readinessGeneration,
          authoritativeReady: false });
        if (result.kind !== "replacement_authorized" || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current || logicalOwner.disposed) return;
        const confirmed = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => getSessionStatus(logicalOwner.sessionId, secret));
        if (confirmed && isTerminalStatus(confirmed.status) && webRtcSessionOwner.current === logicalOwner && logicalOwner.generation === generationRef.current) {
          clearSensitiveSession(null, true, outcomeForTerminalStatus(confirmed.status));
          return;
        }
        if (!confirmed || webRtcSessionOwner.current !== logicalOwner || webRtcOwner.current || logicalOwner.disposed ||
            confirmed.status !== "Connected" || confirmed.permission !== "Approved" || confirmed.recovery?.cycleId !== result.cycle.cycleId ||
            confirmed.recovery.status !== "Active" || confirmed.recovery.purpose !== "Transport" || !confirmed.recovery.replacementUsed ||
            confirmed.recovery.authorizedNegotiationInitiator !== "Creator" || !confirmed.recovery.replacementDeadlineAt ||
            Date.now() >= Date.parse(confirmed.recovery.replacementDeadlineAt) || Date.now() >= Date.parse(confirmed.recovery.deadlineAt) ||
            confirmed.transport?.status !== "Negotiating" || confirmed.transport.negotiationEpoch !== result.transport.negotiationEpoch ||
            confirmed.transport.readinessGeneration !== result.transport.readinessGeneration) return;
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: confirmed });
        replaceAuthorizedPeerRef.current(logicalOwner, null, result);
      })();
      logicalOwner.recoveryWorkflow = work;
      void work.then(() => {
        if (logicalOwner.recoveryWorkflow === work) logicalOwner.recoveryWorkflow = null;
      }, () => {
        if (logicalOwner.recoveryWorkflow === work) logicalOwner.recoveryWorkflow = null;
      });
    };
  }, [clearSensitiveSession, createPeerlessRecoveryDependencies, dispatch]);

  const peerlessTransportCycleKey = state.session?.status === "Connected" && state.session.recovery?.status === "Active" &&
    state.session.recovery.purpose === "Transport" ? realtimeKey(state.generation, state.session.sessionId, state.session.participantId) : null;
  const peerlessSessionNeedsReconciliation = state.session?.reconciliationRequired ?? false;
  useEffect(() => {
    if (!peerlessTransportCycleKey || peerlessSessionNeedsReconciliation || webRtcOwner.current) return;
    resumeWebRtcRecoveryRef.current(peerlessTransportCycleKey);
  }, [peerlessSessionNeedsReconciliation, peerlessTransportCycleKey, state.webRtc]);

  const reset = useCallback(() => {
    const generation = ++generationRef.current;
    invalidateOperations(generation);
    dispatch({ type: "reset", generation });
  }, [dispatch, invalidateOperations]);

  const reconnectRealtime = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (current.signalR === "transport_connected" || current.signalR === "connecting") return false;
    if (current.session?.status === "Connected" && current.session.permission === "Approved") {
      const key = realtimeKey(generationRef.current, current.session.sessionId, current.session.participantId);
      return (await runSignalRRecovery(key)).kind === "reconnected";
    }
    return startRealtime();
  }, [runSignalRRecovery, startRealtime]);

  const retryConnection = useCallback((): Promise<boolean> => {
    const current = stateRef.current.session;
    const logicalOwner = webRtcSessionOwner.current;
    if (!current || !logicalOwner || current.status !== "Connected" || current.permission !== "Approved" ||
        logicalOwner.disposed || logicalOwner.sessionId !== current.sessionId || logicalOwner.participantId !== current.participantId ||
        !owner.current.hasBinding(current.sessionId, current.participantId)) return Promise.resolve(false);
    if (manualWebRtcRecovery.current?.key === logicalOwner.key) return manualWebRtcRecovery.current.promise;
    const promise = (async () => {
      recordDiagnosticEvent("recovery_operation_started", { operation: "transport_recovery", recoveryPurpose: "Transport", recoveryPhase: "reconciling",
        eligibilitySource: "fresh", bindingSource: webRtcOwner.current ? "previous_peer" : logicalOwner.lastPeerBinding ? "previous_peer" : "authoritative",
        result: "started" });
      dispatch({ type: "statusReadChanged", generation: logicalOwner.generation, status: "checking" });
      let fresh: SessionStatusResponse | null;
      try {
        fresh = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => getSessionStatus(logicalOwner.sessionId, secret));
      } catch (error) {
        if (webRtcSessionOwner.current === logicalOwner && !logicalOwner.disposed)
          dispatch({ type: "statusReadChanged", generation: logicalOwner.generation, status: "failed" });
        recordDiagnosticEvent("status_read_finished", { operation: "manual_retry", result: "failed", errorCode: diagnosticErrorCode(error),
          httpStatus: error instanceof SessionApiError ? error.status : null });
        throw error;
      }
      if (!fresh || webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed) return false;
      dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: fresh });
      dispatch({ type: "statusReadChanged", generation: logicalOwner.generation, status: "completed" });
      recordDiagnosticEvent("status_read_finished", { operation: "manual_retry", result: "completed", httpStatus: 200 });
      if (isTerminalStatus(fresh.status)) { clearSensitiveSession(null, true, outcomeForTerminalStatus(fresh.status)); return false; }
      if (fresh.status !== "Connected" || fresh.permission !== "Approved" || !fresh.transport) return false;
      if (stateRef.current.signalR !== "transport_connected") {
        const signalR = await recoveryRunner.current(logicalOwner.key);
        if (signalR.kind !== "reconnected" || webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed) return false;
        fresh = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
          (secret) => getSessionStatus(logicalOwner.sessionId, secret));
        if (!fresh || webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed) return false;
        dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: fresh });
        if (isTerminalStatus(fresh.status)) { clearSensitiveSession(null, true, outcomeForTerminalStatus(fresh.status)); return false; }
        if (fresh.status !== "Connected" || fresh.permission !== "Approved" || !fresh.transport) return false;
      }
      const peer = webRtcOwner.current;
      if (peer?.sessionOwner === logicalOwner && logicalOwner.currentPeerToken === peer.token && !peer.controller.isDisposed) {
        if (peer.replacementCycleId !== null && fresh.recovery?.status === "Active" && fresh.recovery.purpose === "Transport" &&
            fresh.recovery.cycleId === peer.replacementCycleId && fresh.recovery.replacementUsed &&
            fresh.recovery.authorizedNegotiationInitiator === "Creator" && fresh.transport.status === "Negotiating" &&
            fresh.transport.negotiationEpoch === peer.identity.negotiationEpoch &&
            fresh.transport.readinessGeneration === peer.identity.readinessGeneration && fresh.recovery.replacementDeadlineAt &&
            Date.now() < Date.parse(fresh.recovery.replacementDeadlineAt) && Date.now() < Date.parse(fresh.recovery.deadlineAt))
          return true;
        if (fresh.transport.status === "Ready" && peer.controller.isLocallyReady && stateRef.current.signalR === "transport_connected") return true;
        await startWebRtcRecoveryRef.current(logicalOwner, peer, recoveryIdentityFor(peer), true);
        return stateRef.current.session?.transport?.status === "Ready" && stateRef.current.webRtc === "connected" &&
          stateRef.current.signalR === "transport_connected";
      }
      // The logical owner can outlive a retired native peer. Rebase its counters
      // from this fresh authoritative snapshot before asking for peerless recovery.
      logicalOwner.negotiationEpoch = fresh.transport.negotiationEpoch;
      logicalOwner.readinessGeneration = fresh.transport.readinessGeneration;
      const peerlessIdentity: WebRtcPeerlessRecoveryIdentity = { sessionId: logicalOwner.sessionId, sessionGeneration: logicalOwner.generation,
        epoch: logicalOwner.negotiationEpoch, readinessGeneration: logicalOwner.readinessGeneration,
        nextPeerGeneration: logicalOwner.nextPeerGeneration + 1, previousPeerBinding: logicalOwner.lastPeerBinding };
      recordDiagnosticEvent("recovery_operation_started", { operation: "transport_recovery", recoveryPurpose: "Transport", recoveryPhase: "reconciling",
        eligibilitySource: "fresh", bindingSource: logicalOwner.lastPeerBinding ? "previous_peer" : "authoritative",
        previousEpoch: logicalOwner.lastPeerBinding?.epoch, previousReadinessGeneration: logicalOwner.lastPeerBinding?.readinessGeneration,
        epoch: peerlessIdentity.epoch, readinessGeneration: peerlessIdentity.readinessGeneration, result: "started" });
      const result = await logicalOwner.coordinator.runPeerless(peerlessIdentity, createPeerlessRecoveryDependencies(logicalOwner));
      recordDiagnosticEvent("recovery_operation_finished", { operation: "transport_recovery", recoveryPurpose: "Transport",
        recoveryPhase: result.kind === "exhausted" ? "exhausted" : result.kind, result: result.kind,
        reason: result.kind === "exhausted" ? result.reason : null, eligibilitySource: "fresh", bindingSource: logicalOwner.lastPeerBinding ? "previous_peer" : "authoritative",
        previousEpoch: logicalOwner.lastPeerBinding?.epoch, previousReadinessGeneration: logicalOwner.lastPeerBinding?.readinessGeneration,
        epoch: result.kind === "replacement_authorized" ? result.transport.negotiationEpoch : peerlessIdentity.epoch,
        readinessGeneration: result.kind === "replacement_authorized" ? result.transport.readinessGeneration : peerlessIdentity.readinessGeneration,
        authoritativeReady: false });
      if (webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed) return false;
      if (result.kind !== "replacement_authorized") return false;
      const confirmed = await owner.current.use(logicalOwner.sessionId, logicalOwner.participantId,
        (secret) => getSessionStatus(logicalOwner.sessionId, secret));
      if (!confirmed || webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed || confirmed.status !== "Connected" ||
          confirmed.permission !== "Approved" || confirmed.recovery?.cycleId !== result.cycle.cycleId || confirmed.recovery.status !== "Active" ||
          !confirmed.recovery.replacementUsed || confirmed.transport?.status !== "Negotiating" ||
          confirmed.transport.negotiationEpoch !== result.transport.negotiationEpoch || confirmed.transport.readinessGeneration !== result.transport.readinessGeneration ||
          Date.now() >= Date.parse(result.cycle.replacementDeadlineAt ?? "") || Date.now() >= Date.parse(result.cycle.deadlineAt)) return false;
      dispatch({ type: "realtimeSnapshotReceived", generation: logicalOwner.generation, snapshot: confirmed });
      replaceAuthorizedPeerRef.current(logicalOwner, null, result);
      return stateRef.current.session?.transport?.status === "Ready" && stateRef.current.webRtc === "connected" &&
        stateRef.current.signalR === "transport_connected";
    })().catch((error: unknown) => {
      if (error instanceof SessionApiError && isDefinitiveSessionLoss(error) && webRtcSessionOwner.current === logicalOwner)
        clearSensitiveSession(error.kind);
      return false;
    }).finally(() => { if (manualWebRtcRecovery.current?.promise === promise) manualWebRtcRecovery.current = null; });
    manualWebRtcRecovery.current = { key: logicalOwner.key, promise };
    return promise;
  }, [clearSensitiveSession, createPeerlessRecoveryDependencies, dispatch]);

  useEffect(() => {
    foregroundRecoveryRunner.current = (key) => {
      const logicalOwner = webRtcSessionOwner.current;
      if (!logicalOwner || logicalOwner.key !== key || logicalOwner.disposed) return;
      const peerBeforeResume = webRtcOwner.current;
      void reconcileAndWait().then((outcome) => {
        if (outcome !== "completed" || webRtcSessionOwner.current !== logicalOwner || logicalOwner.disposed) return;
        // retryConnection performs its own fresh authenticated read before any
        // recovery command, so a completed queue read cannot become stale authority.
        void retryConnection().then(() => {
          // If the workflow already in flight during suspension retires this peer,
          // allow one fresh backend-gated peerless attempt on this same transition.
          if (peerBeforeResume && webRtcSessionOwner.current === logicalOwner && !logicalOwner.disposed && !webRtcOwner.current)
            void retryConnection();
        });
      });
    };
  }, [reconcileAndWait, retryConnection]);

  const dismissOutcome = useCallback(() => {
    dispatch({ type: "outcomeDismissed", generation: generationRef.current });
  }, [dispatch]);

  const realtimeKeyForEffect = state.session && state.session.revision !== null && !state.session.reconciliationRequired &&
    !isTerminalStatus(state.session.status)
    ? realtimeKey(state.generation, state.session.sessionId, state.session.participantId)
    : null;

  const webRtcActivationKey = state.session && state.session.permission === "Approved" &&
    (state.session.status === "Connecting" || state.session.status === "Connected") && !state.session.reconciliationRequired
    ? realtimeKey(state.generation, state.session.sessionId, state.session.participantId)
    : null;

  useEffect(() => {
    if (!webRtcActivationKey || state.signalR !== "transport_connected") return;
    const scheduleCleanup = (activeOwner: WebRtcOwner, identity: Pick<WebRtcSessionIdentity, "sessionId" | "participantId" | "generation">) => () => {
      const token = Symbol("webrtc-cleanup");
      activeOwner.cleanupToken = token;
      queueMicrotask(() => {
        if (activeOwner.cleanupToken !== token || webRtcOwner.current !== activeOwner) return;
        const latest = stateRef.current.session;
        if (latest && latest.sessionId === identity.sessionId && latest.participantId === identity.participantId &&
            latest.status === "Connected" && mounted.current) return;
        if (latest?.sessionId === identity.sessionId && latest.participantId === identity.participantId) {
          dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "terminated" });
        }
        suppressedWebRtcScopes.current.add(activeOwner.scope);
        activeOwner.sessionOwner.currentPeerToken = null;
        activeOwner.abort.abort();
        activeOwner.controller.dispose();
        webRtcOwner.current = null;
      });
    };
    const current = stateRef.current.session;
    if (!current || realtimeKey(generationRef.current, current.sessionId, current.participantId) !== webRtcActivationKey ||
        current.permission !== "Approved" || current.status !== "Connecting") return;
    if (!current.transport?.negotiationEpoch) {
      dispatch({ type: "webRtcStatusChanged", generation: stateRef.current.generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
      failWebRtcRef.current(webRtcActivationKey);
      return;
    }
    const alreadyOwned = webRtcOwner.current;
    if (alreadyOwned?.key === webRtcActivationKey && !alreadyOwned.controller.isDisposed) {
      alreadyOwned.cleanupToken = null;
      return scheduleCleanup(alreadyOwned, alreadyOwned.controller.identity);
    }
    let logicalOwner = webRtcSessionOwner.current;
    if (!logicalOwner || logicalOwner.key !== webRtcActivationKey || logicalOwner.disposed) {
      if (logicalOwner) { logicalOwner.disposed = true; logicalOwner.coordinator.dispose(); }
      logicalOwner = { key: webRtcActivationKey, sessionId: current.sessionId, participantId: current.participantId, role: current.role,
        generation: stateRef.current.generation, coordinator: new WebRtcRecoveryCoordinator(), nextPeerGeneration: 0, currentPeerToken: null,
        negotiationEpoch: current.transport?.negotiationEpoch ?? "1", readinessGeneration: current.transport?.readinessGeneration ?? "1", recoveryCommandTail: Promise.resolve(),
        lastPeerBinding: null,
        recoveryCycleId: null, pendingInterruption: null, pendingReadinessPeerGeneration: null, recoveryWorkflow: null, disposed: false };
      webRtcSessionOwner.current = logicalOwner;
    }
    const observed = connectingObservation.current;
    if (!observed || observed.key !== webRtcActivationKey) {
      dispatch({ type: "webRtcStatusChanged", generation: stateRef.current.generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
      failWebRtcRef.current(webRtcActivationKey);
      return;
    }
    const scoped = { key: webRtcActivationKey, scope: {} };
    webRtcScope.current = scoped;
    const peerGeneration = ++logicalOwner.nextPeerGeneration;
    const peerToken = {};
    logicalOwner.currentPeerToken = peerToken;
    const abort = new AbortController();
    const identity: WebRtcSessionIdentity = {
      sessionId: current.sessionId,
      participantId: current.participantId,
      role: current.role,
      generation: stateRef.current.generation,
      peerGeneration,
      negotiationEpoch: current.transport.negotiationEpoch,
      readinessGeneration: current.transport.readinessGeneration,
      ownershipScope: scoped.scope,
    };
    dispatch({ type: "webRtcStatusChanged", generation: stateRef.current.generation, sessionId: current.sessionId, participantId: current.participantId, status: "establishing" });
    const created = WebRtcSessionController.create({
      identity,
      authorization: { status: current.status, permission: current.permission, signalRReady: true },
      connectingObservedAt: observed.at,
      signal: abort.signal,
      callbacks: {
        onNegotiationStarted: (negotiationId, epoch) => {
          const activePeer = webRtcOwner.current;
          if (epoch === identity.negotiationEpoch && activePeer?.token === peerToken && activePeer.identity === identity) activePeer.negotiationId = negotiationId;
        },
        onStatus: (status) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope) || webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== peerToken) return;
          const latest = stateRef.current.session;
          if (generationRef.current !== identity.generation || !latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId) return;
          if (status === "failed" || status === "closed") {
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: status === "failed" ? "failed" : "terminated" });
            failWebRtcRef.current(webRtcActivationKey);
          } else if (status === "temporarily_disconnected") {
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "temporarily_interrupted" });
          } else if (status === "connecting") {
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "establishing" });
          }
        },
        onDataChannelStatus: (status) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope) || webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== peerToken) return;
          const latest = stateRef.current.session;
          if (generationRef.current !== identity.generation || !latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId) return;
          if (status === "connecting") dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "opening_data_channel" });
          else if (status === "closing" || status === "closed" || status === "error") {
            if (latest.status === "Connected") dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "temporarily_interrupted" });
            else failWebRtcRef.current(webRtcActivationKey);
          }
        },
        onReadiness: (ready) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope) || webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== peerToken) return;
          const latest = stateRef.current.session;
          if (generationRef.current !== identity.generation || !latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId) return;
          if (ready) {
            const status: SessionState["webRtc"] = connectivityReportAttempted.current === webRtcActivationKey
              ? latest.status === "Connected" ? "connected" : "awaiting_peer_confirmation"
              : "local_ready";
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status });
            if (connectivityReportAttempted.current !== webRtcActivationKey) reportConnectivityRef.current();
            else if (latest.status === "Connected" && logicalOwner.recoveryCycleId) {
              logicalOwner.pendingReadinessPeerGeneration = peerGeneration;
              const active = webRtcOwner.current;
              if (active?.token === peerToken) reportWebRtcReadinessRef.current(logicalOwner, active);
            } else if (latest.status === "Connected" && latest.transport?.status === "Ready") {
              dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "connected" });
            }
          } else if (stateRef.current.webRtc === "local_ready" || stateRef.current.webRtc === "awaiting_peer_confirmation" || stateRef.current.webRtc === "connected") {
            transferCoordinator.interruptTransport();
            sequentialFileQueue.pauseForTransportInterruption();
            transferAuthorizationCallback.current(null);
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "temporarily_interrupted" });
          }
        },
        onEstablishedInterruption: (reason) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope) || webRtcSessionOwner.current !== logicalOwner || logicalOwner.currentPeerToken !== peerToken) return;
          const latest = stateRef.current.session;
          if (!latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId || generationRef.current !== identity.generation) return;
          if (latest.status !== "Connected") { failWebRtcRef.current(webRtcActivationKey); return; }
          recordDiagnosticEvent("transport_interrupted", { reason, peerGeneration }, null);
          transferCoordinator.interruptTransport();
          sequentialFileQueue.pauseForTransportInterruption();
          dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "temporarily_interrupted" });
          const active = webRtcOwner.current;
          if (!active || active.token !== peerToken) return;
          const recoveryIdentity = recoveryIdentityFor(active);
          if (logicalOwner.pendingInterruption && sameWebRtcRecoveryOwner(logicalOwner.pendingInterruption, recoveryIdentity)) return;
          logicalOwner.pendingInterruption = recoveryIdentity;
          startWebRtcRecoveryRef.current(logicalOwner, active, recoveryIdentity);
        },
      },
    });
    if (!created.created) {
      dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "failed" });
      failWebRtcRef.current(webRtcActivationKey);
      return;
    }
    const activeOwner: WebRtcOwner = { key: webRtcActivationKey, scope: scoped.scope, token: peerToken, peerGeneration, identity, sessionOwner: logicalOwner,
      controller: created.controller, abort, cleanupToken: null, replacementCycleId: null, negotiationId: null };
    webRtcOwner.current = activeOwner;
    logicalOwner.lastPeerBinding = { epoch: identity.negotiationEpoch, readinessGeneration: identity.readinessGeneration };
    recordDiagnosticEvent("peer_created", { peerGeneration, epoch: identity.negotiationEpoch, readinessGeneration: identity.readinessGeneration, result: "started" });
    dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "negotiating" });
    const signaling = createPeerSignalingBoundary(activeOwner);
    void created.controller.startInitialNegotiation(signaling).then((result) => {
      if (!result.succeeded && webRtcOwner.current === activeOwner && !abort.signal.aborted) failWebRtcRef.current(webRtcActivationKey);
    });

    return scheduleCleanup(activeOwner, identity);
  }, [createPeerSignalingBoundary, dispatch, sequentialFileQueue, state.signalR, transferCoordinator, webRtcActivationKey]);

  useEffect(() => {
    if (!realtimeKeyForEffect) return;
    void startRealtime();
    return () => {
      if (realtimeSessionKey.current === realtimeKeyForEffect) cancelRealtimeAttempt();
    };
  }, [cancelRealtimeAttempt, realtimeKeyForEffect, startRealtime]);

  const isOutgoingAdmissionAvailable = () => {
    const current = stateRef.current;
    const logicalOwner = webRtcSessionOwner.current;
    const peerOwner = webRtcOwner.current;
    return !!current.session && current.session.status === "Connected" && current.session.permission === "Approved" &&
      !current.session.reconciliationRequired && current.session.transport?.status === "Ready" &&
      current.signalR === "transport_connected" && current.webRtc === "connected" && !!logicalOwner && !!peerOwner &&
      peerOwner.sessionOwner === logicalOwner && logicalOwner.currentPeerToken === peerOwner.token &&
      peerOwner.identity.readinessGeneration === logicalOwner.readinessGeneration && !logicalOwner.disposed &&
      !peerOwner.abort.signal.aborted && !peerOwner.controller.isDisposed && peerOwner.controller.isLocallyReady;
  };

  const preparationBinding = (): FileQueueBinding | null => {
    const current = stateRef.current;
    const session = current.session;
    if (!session || (session.status !== "Connecting" && session.status !== "Connected") || session.permission !== "Approved") return null;
    return Object.freeze({ sessionId: session.sessionId, participantId: session.participantId, generation: current.generation });
  };

  const localPreparationAvailable = !!state.session && (state.session.status === "Connecting" || state.session.status === "Connected") &&
    state.session.permission === "Approved";
  const outgoingSharingAvailable = !!state.session && state.session.status === "Connected" && state.session.permission === "Approved" &&
    !state.session.reconciliationRequired && state.session.transport?.status === "Ready" && state.signalR === "transport_connected" &&
    state.webRtc === "connected";
  const readDiagnosticSnapshot = useCallback((): DiagnosticSnapshot => {
    const current = stateRef.current;
    const session = current.session;
    const transport = session?.transport ?? null;
    const recovery = session?.recovery ?? null;
    const native = (() => {
      try { return webRtcOwner.current?.controller.getDiagnosticStatus() ?? null; }
      catch { return null; }
    })();
    const remaining = (deadline: string | null | undefined) => deadline ? Math.max(0, Date.parse(deadline) - Date.now()) : null;
    return {
      sessionState: session?.status ?? null, role: session?.role ?? null, transport: transport?.status ?? null,
      epoch: transport?.negotiationEpoch ?? null, readinessGeneration: transport?.readinessGeneration ?? null,
      peerGeneration: webRtcOwner.current?.peerGeneration ?? null, connection: native?.connection ?? null,
      ice: native?.ice ?? null, signaling: native?.signaling ?? null, dataChannel: native?.dataChannel ?? null,
      signalR: current.signalR, recoveryPurpose: recovery?.purpose ?? "none",
      recoveryPhase: recovery ? recovery.status === "Active" ? current.webRtc === "temporarily_interrupted" ? "passive_recovery" : "reconciling"
        : recovery.status.toLowerCase() : "idle",
      recoveryEligible: recovery?.retryEligible ?? session?.recoveryRetryEligible ?? false,
      deadlineRemainingMs: remaining(recovery?.deadlineAt), passiveRemainingMs: remaining(recovery?.passiveDeadlineAt),
      replacementRemainingMs: remaining(recovery?.replacementDeadlineAt), localReady: native?.localReady ?? false,
      authoritativeReady: transport?.status === "Ready" && transport.participantReady,
    };
  }, []);
  useEffect(() => {
    const snapshot = readDiagnosticSnapshot();
    publishDiagnosticSnapshot(snapshot);
    const serialized = JSON.stringify(snapshot);
    if (serialized !== lastDiagnosticSnapshot.current) {
      lastDiagnosticSnapshot.current = serialized;
      recordDiagnosticEvent("session_snapshot_changed", snapshot);
    }
  }, [readDiagnosticSnapshot, state, transferState]);
  const previousSignalRDiagnostic = useRef(state.signalR);
  useEffect(() => {
    if (previousSignalRDiagnostic.current === state.signalR) return;
    previousSignalRDiagnostic.current = state.signalR;
    recordDiagnosticEvent("signalr_state_changed", { signalR: state.signalR });
  }, [state.signalR]);
  const value: SessionContextValue = {
    state,
    localPreparationAvailable,
    outgoingSharingAvailable,
    getDiagnosticSnapshot: readDiagnosticSnapshot,
    transferState,
    completedFileOwner,
    fileQueue,
    beginFileSelection: preparationBinding,
    addFilesToQueue: (files, expectedOwner) => {
      const currentOwner = preparationBinding();
      if (!expectedOwner || !currentOwner || expectedOwner.sessionId !== currentOwner.sessionId ||
          expectedOwner.participantId !== currentOwner.participantId || expectedOwner.generation !== currentOwner.generation)
        return { kind: "rejected", reason: "stale_binding" };
      return sequentialFileQueue.add(files);
    },
    removeQueuedFile: (itemId) => sequentialFileQueue.remove(itemId),
    startFileQueue: () => {
      const current = stateRef.current;
      const logicalOwner = webRtcSessionOwner.current;
      const peerOwner = webRtcOwner.current;
      const reason = !current.session ? "no_session" : current.session.status !== "Connected" ? "session_not_connected" :
        current.session.permission !== "Approved" ? "permission_not_approved" : current.session.reconciliationRequired ? "reconciliation_required" :
          current.session.transport?.status !== "Ready" ? "transport_not_ready" : current.signalR !== "transport_connected" ? "signalr_unavailable" :
            current.webRtc !== "connected" || !logicalOwner || !peerOwner || peerOwner.sessionOwner !== logicalOwner ||
              logicalOwner.currentPeerToken !== peerOwner.token || peerOwner.identity.readinessGeneration !== logicalOwner.readinessGeneration ||
              logicalOwner.disposed || peerOwner.abort.signal.aborted || peerOwner.controller.isDisposed || !peerOwner.controller.isLocallyReady ? "peer_not_ready" : null;
      const allowed = reason === null && isOutgoingAdmissionAvailable();
      const flow = createDiagnosticFlow();
      recordDiagnosticEvent("admission_guard_evaluated", { result: allowed ? "accepted" : "rejected", reason: reason ?? "unknown" }, flow);
      if (!allowed) return Promise.resolve(false);
      recordDiagnosticEvent("admission_request_started", {}, flow);
      return sequentialFileQueue.start().then((result) => {
        recordDiagnosticEvent("admission_result", { result: result ? "started" : "not_started" }, flow);
        return result;
      }, (error: unknown) => {
        recordDiagnosticEvent("admission_result", { result: "failed", errorCode: "unknown" }, flow);
        throw error;
      });
    },
    continueFileQueue: () => isOutgoingAdmissionAvailable() ? sequentialFileQueue.continue() : Promise.resolve(false),
    cancelRemainingFiles: () => sequentialFileQueue.cancelRemaining(),
    discardFileQueue: () => sequentialFileQueue.discard(),
    clearFileQueue: () => sequentialFileQueue.clearResolved(),
    reconcileFileQueue: () => sequentialFileQueue.reconcile(),
    selectTransferFile: (file) => isOutgoingAdmissionAvailable() && !sequentialFileQueue.ownsOutgoingWorkflow() && transferCoordinator.selectFile(file),
    selectTransferText: (kind, value) => isOutgoingAdmissionAvailable() && !sequentialFileQueue.ownsOutgoingWorkflow() && transferCoordinator.selectText(kind, value),
    requestTransfer: () => !isOutgoingAdmissionAvailable() || sequentialFileQueue.ownsOutgoingWorkflow()
      ? Promise.resolve(false) : transferCoordinator.requestTransfer(),
    acceptTransfer: () => transferCoordinator.accept(),
    rejectTransfer: () => transferCoordinator.reject(),
    cancelTransfer: () => transferCoordinator.cancel(),
    refreshTransfer: () => transferCoordinator.reconcileCurrent(false, true),
    create,
    join,
    refreshStatus,
    approvePending: (expectedParticipantId: string) => pendingMutation("approve", expectedParticipantId),
    rejectPending: (expectedParticipantId: string) => pendingMutation("reject", expectedParticipantId),
    withdraw,
    close,
    reconnectRealtime,
    retryConnection,
    subscribeSignaling,
    sendSignalingOffer,
    sendSignalingAnswer,
    sendSignalingIceCandidate,
    dismissOutcome,
    reset,
  };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

function isAmbiguous(error: unknown): boolean {
  return error instanceof SessionApiError && ["network_failure", "request_timeout", "service_unavailable"].includes(error.kind);
}

function isDefinitiveSessionLoss(error: unknown): boolean {
  return error instanceof SessionApiError && (error.status === 401 || (error.status === 404 && error.kind === "session_unavailable"));
}

function realtimeKey(generation: number, sessionId: string, participantId: string): string {
  return `${generation}:${sessionId}:${participantId}`;
}

function settleReconciliationWaiters(waiters: Set<(outcome: ReconciliationOutcome) => void>, outcome: ReconciliationOutcome): void {
  for (const resolve of waiters) resolve(outcome);
  waiters.clear();
}

function isCounterAdvanced(current: string, previous: string): boolean {
  try { return BigInt(current) > BigInt(previous); } catch { return false; }
}

function diagnosticErrorCode(error: unknown): string {
  if (!(error instanceof SessionApiError)) return "network";
  switch (error.kind) {
    case "authentication_or_authorization": return "unauthorized";
    case "state_conflict": return "conflict";
    case "rate_limited": return "rate_limited";
    case "service_unavailable": return "service_unavailable";
    case "request_timeout": return "timeout";
    case "network_failure": return "network";
    case "unexpected_response": return "unexpected_response";
    default: return "unknown";
  }
}

function recoveryIdentityFor(peerOwner: WebRtcOwner): WebRtcRecoveryIdentity {
  return { sessionId: peerOwner.identity.sessionId, sessionGeneration: peerOwner.identity.generation, peerGeneration: peerOwner.peerGeneration,
    epoch: peerOwner.identity.negotiationEpoch, readinessGeneration: peerOwner.sessionOwner.readinessGeneration };
}

function sameWebRtcRecoveryOwner(left: WebRtcRecoveryIdentity, right: WebRtcRecoveryIdentity): boolean {
  return left.sessionId === right.sessionId && left.sessionGeneration === right.sessionGeneration && left.peerGeneration === right.peerGeneration &&
    left.epoch === right.epoch && left.readinessGeneration === right.readinessGeneration;
}

async function withRecoveryCommand<T>(logicalOwner: WebRtcSessionOwner, operation: Parameters<typeof executeRecoveryCommand>[2]["operation"],
  readStatus: () => Promise<SessionStatusResponse>, execute: () => Promise<T>): Promise<T> {
  const previous = logicalOwner.recoveryCommandTail;
  let release!: () => void;
  logicalOwner.recoveryCommandTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    if (logicalOwner.disposed) throw new SessionApiError("caller_cancelled");
    const snapshot = await readStatus();
    const activeCycle = snapshot.recovery?.status === "Active" ? snapshot.recovery : null;
    if (operation === "startSignalROnly" && activeCycle?.purpose === "Transport")
      throw new SessionApiError("state_conflict", 409);
    return await execute();
  } finally { release(); }
}

function monotonicNow(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function sameOffer(
  left: Extract<SessionSignalingEvent, { event: "OfferReceived" }>,
  right: Extract<SessionSignalingEvent, { event: "OfferReceived" }>,
): boolean {
  return left.sessionId === right.sessionId && left.negotiationId === right.negotiationId && left.negotiationEpoch === right.negotiationEpoch &&
    left.senderParticipantId === right.senderParticipantId && left.sdp === right.sdp;
}

function candidateIdentity(candidate: Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>): string {
  return JSON.stringify([candidate.sessionId, candidate.negotiationId, candidate.negotiationEpoch, candidate.senderParticipantId,
    candidate.candidate, candidate.sdpMid, candidate.sdpMLineIndex]);
}

function candidatePayloadBytes(candidate: Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>): number {
  return new TextEncoder().encode(JSON.stringify({
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
  })).byteLength;
}

function outcomeForTerminalStatus(status: "Closed" | "Expired" | "Failed"): SessionOutcome {
  switch (status) {
    case "Closed": return "session_closed";
    case "Expired": return "session_expired";
    case "Failed": return "session_failed";
  }
}

function resultMatchesLatestNotification(
  result: SessionStatusResponse,
  notification: SessionRealtimeNotification | null,
  expectedParticipantId: string,
): boolean {
  if (!notification || result.revision < notification.revision) return false;
  if (result.revision > notification.revision) return true;

  switch (notification.event) {
    case "SessionStateChanged":
      return result.status === notification.state;
    case "PairingRequested":
      return notification.pendingParticipantId === expectedParticipantId &&
        result.status === "AwaitingApproval" && result.pendingParticipantId === expectedParticipantId;
    case "PairingWithdrawn":
      return notification.participantId === expectedParticipantId &&
        result.status === notification.state && result.pendingParticipantId === null;
    case "PairingApproved":
    case "PairingRejected":
    case "SessionTerminated":
      return false;
    case "TransportStateChanged":
      return result.transport?.status === notification.state && result.transport.negotiationEpoch === notification.negotiationEpoch &&
        result.transport.readinessGeneration === notification.readinessGeneration;
  }
}

