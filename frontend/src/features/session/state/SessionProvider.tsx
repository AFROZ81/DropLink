import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  approveParticipant,
  closeSession,
  createSession,
  getSessionStatus,
  joinSession,
  rejectParticipant,
  requestConnectionTicket,
  reportConnected,
  withdrawJoinRequest,
} from "../api/sessionApi";
import { SessionApiError } from "../api/sessionApiErrors";
import { SessionCredentialOwner } from "../credentials/sessionCredentialOwner";
import { isMutationOperation, sessionReducer, type SessionAction } from "../model/sessionReducer";
import { createInitialSessionState, isTerminalStatus, type SessionOperation, type SessionOutcome, type SessionState } from "../model/sessionState";
import { SessionRealtimeClient, type SessionSignalingInvokeOptions } from "../realtime/sessionRealtimeClient";
import type { IceCandidateRequest, SdpAnswerRequest, SdpOfferRequest, SessionRealtimeNotification, SessionSignalingEvent, SessionTransferNotification, SignalingInvocationOutcome } from "../realtime/sessionRealtimeContracts";
import type { SessionStatusResponse } from "../model/sessionContracts";
import { SessionContext, type SessionContextValue, type SessionSignalingConsumer, type SessionSignalingHandoffFailure } from "./useSession";
import { WebRtcSessionController } from "../../webrtc/connection/webrtcSessionController";
import type { WebRtcSessionIdentity } from "../../webrtc/model/webrtcContracts";
import { TransferCoordinator, type TransferAuthorizationCapability } from "../../transfer/state/transferCoordinator";
import { CompletedFileOwner } from "../../transfer/engine/completedFileOwner";
import { SequentialFileQueue } from "../../transfer/state/sequentialFileQueue";

interface ActiveOperation { id: number; generation: number; kind: SessionOperation; controller: AbortController; }
interface RealtimeWork { key: string; serial: number; controller: AbortController; promise: Promise<boolean>; }
interface ReconciliationQueue { revision: number | null; force: boolean; running: boolean; }
interface SignalingConsumerRegistration { key: string; token: symbol; consumer: SessionSignalingConsumer; }
interface EarlySignalingHandoff {
  key: string;
  offer: Extract<SessionSignalingEvent, { event: "OfferReceived" }> | null;
  candidates: Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>[];
  candidateBytes: number;
  candidateIdentities: Set<string>;
  candidateIdentityOrder: string[];
  receivedAt: number;
  timer: ReturnType<typeof setTimeout>;
}
interface PendingHandoffFailure { key: string; failure: SessionSignalingHandoffFailure; }
interface WebRtcOwner { key: string; scope: object; controller: WebRtcSessionController; abort: AbortController; cleanupToken: symbol | null; }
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
  const startRealtimeRef = useRef<() => Promise<boolean>>(() => Promise.resolve(false));
  const realtimeSerial = useRef(0);
  const realtimeSessionKey = useRef<string | null>(null);
  const lastRealtimeRevision = useRef(0);
  const latestRealtimeNotification = useRef<SessionRealtimeNotification | null>(null);
  const reconciliationQueue = useRef<ReconciliationQueue>({ revision: null, force: false, running: false });
  const signalingConsumer = useRef<SignalingConsumerRegistration | null>(null);
  const earlySignalingHandoff = useRef<EarlySignalingHandoff | null>(null);
  const pendingHandoffFailure = useRef<PendingHandoffFailure | null>(null);
  const webRtcOwner = useRef<WebRtcOwner | null>(null);
  const webRtcScope = useRef<{ key: string; scope: object } | null>(null);
  const connectingObservation = useRef<{ key: string; at: number } | null>(null);
  const connectivityReportAttempted = useRef<string | null>(null);
  const reportConnectivityRef = useRef<() => void>(() => undefined);
  const failWebRtcRef = useRef<(key: string) => void>(() => undefined);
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
    realtimeSerial.current += 1;
    realtimeController.current?.abort();
    realtimeController.current = null;
    realtimeReconciliationController.current?.abort();
    realtimeReconciliationController.current = null;
    void realtimeClient.current?.stop();
    const existing = webRtcOwner.current;
    if (existing) {
      webRtcOwner.current = null;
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
        const activeWebRtc = webRtcOwner.current;
        if (snapshot.status === "Connected" && activeWebRtc?.key === realtimeKey(generation, current.sessionId, current.participantId) &&
            activeWebRtc.controller.isLocallyReady && connectivityReportAttempted.current === activeWebRtc.key) {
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
    }
  }, [clearSensitiveSession, dispatch]);

  const queueRealtimeReconciliation = useCallback((revision: number | null, force = false) => {
    const queue = reconciliationQueue.current;
    queue.force ||= force;
    if (revision !== null) queue.revision = Math.max(queue.revision ?? 0, revision);
    if (active.current.size === 0) void drainRealtimeReconciliation();
  }, [drainRealtimeReconciliation]);
  useEffect(() => {
    transferCoordinator.setOptions({
      useCredential: (sessionId, participantId, action) => owner.current.use(sessionId, participantId, action),
      getSession: () => {
        const current = stateRef.current;
        const session = current.session;
        if (!session || !session.status || session.revision === null || !session.createdAt || session.reconciliationRequired) return null;
        return { generation: current.generation, session: { sessionId: session.sessionId, participantId: session.participantId,
          role: session.role, permission: session.permission, status: session.status, createdAt: session.createdAt,
          revision: session.revision, pendingParticipantId: session.pendingParticipantId }, localTransportReady: current.webRtc === "connected" };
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
      if (candidates.some((candidate) => candidate.negotiationId !== handoff.offer?.negotiationId ||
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
    const consumer = signalingConsumer.current;
    const isApprovedSnapshot = current.status === "Connecting" && current.permission === "Approved" && !current.reconciliationRequired;
    const existing = earlySignalingHandoff.current;
    if (current.status === "Connecting" && current.permission !== "Approved") {
      if (existing?.key === key) {
        clearTimeout(existing.timer);
        earlySignalingHandoff.current = null;
      }
      handleHandoffFailure(key, "early_signaling_not_applicable");
      return;
    }
    if (consumer?.key === key && isApprovedSnapshot && existing?.key !== key) {
      try { consumer.consumer.onEvent(event); } catch { /* Consumer errors do not escape the realtime callback. */ }
      return;
    }
    if (current.status !== "AwaitingApproval" && current.status !== "Connecting") {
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
      if (handoff.candidates.some((candidate) => candidate.negotiationId !== event.negotiationId ||
          candidate.senderParticipantId !== event.senderParticipantId)) {
        clearTimeout(handoff.timer);
        earlySignalingHandoff.current = null;
        handleHandoffFailure(key, "early_signaling_conflict");
        return;
      }
      handoff.offer = event;
    } else {
      if ((handoff.offer && (handoff.offer.negotiationId !== event.negotiationId ||
          handoff.offer.senderParticipantId !== event.senderParticipantId)) ||
          (handoff.candidates.length > 0 && (handoff.candidates[0]?.negotiationId !== event.negotiationId ||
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
    if (consumer?.key === key && isApprovedSnapshot)
      deliverHandoff(handoff, consumer.consumer, current.role);
  }, [deliverHandoff, handleHandoffFailure, isRealtimeAttemptCurrent]);

  const subscribeSignaling = useCallback((consumer: SessionSignalingConsumer): (() => void) => {
    const currentState = stateRef.current;
    const current = currentState.session;
    if (!mounted.current || !current || isTerminalStatus(current.status) ||
        !owner.current.hasBinding(current.sessionId, current.participantId)) return () => undefined;
    const key = realtimeKey(generationRef.current, current.sessionId, current.participantId);
    const registration: SignalingConsumerRegistration = { key, token: Symbol("signaling-consumer"), consumer };
    signalingConsumer.current = registration;

    const pendingFailure = pendingHandoffFailure.current;
    if (pendingFailure?.key === key) {
      pendingHandoffFailure.current = null;
      try { consumer.onFailure(pendingFailure.failure); } catch { /* Consumer errors are isolated. */ }
    }

    const handoff = earlySignalingHandoff.current;
    if (handoff?.key === key) {
      if (current.status === "Connecting" && current.permission === "Approved" && !current.reconciliationRequired) {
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

  const sendSignaling = useCallback((
    call: SessionSignalingCall,
    options: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs"> = {},
  ): Promise<SignalingInvocationOutcome> => {
    const current = stateRef.current.session;
    const lifecycleAllowsCall = call.method === "SendIceCandidate"
      ? current?.status === "Connecting" || current?.status === "Connected"
      : current?.status === "Connecting";
    if (!current || !lifecycleAllowsCall || current.permission !== "Approved" || current.reconciliationRequired ||
        stateRef.current.signalR !== "transport_connected" || isTerminalStatus(current.status) ||
        !owner.current.hasBinding(current.sessionId, current.participantId))
      return Promise.resolve({ kind: "failed", reason: "obsolete", ambiguous: false });
    const invocationOptions = { ...options, generation: generationRef.current };
    if (call.method === "SendOffer") return realtimeClient.current!.sendOffer(call.request, invocationOptions);
    if (call.method === "SendAnswer") return realtimeClient.current!.sendAnswer(call.request, invocationOptions);
    return realtimeClient.current!.sendIceCandidate(call.request, invocationOptions);
  }, []);

  const sendSignalingOffer = useCallback((request: SdpOfferRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendOffer", request }, options), [sendSignaling]);
  const sendSignalingAnswer = useCallback((request: SdpAnswerRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendAnswer", request }, options), [sendSignaling]);
  const sendSignalingIceCandidate = useCallback((request: IceCandidateRequest, options?: Pick<SessionSignalingInvokeOptions, "signal" | "timeoutMs">) =>
    sendSignaling({ method: "SendIceCandidate", request }, options), [sendSignaling]);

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
    dispatch({ type: "realtimeStatusChanged", generation, sessionId, participantId, status: "disconnected" });
    if (webRtcOwner.current?.key === key) failWebRtcRef.current(key);
    // Socket loss alone does not prove revocation or session termination.
    queueRealtimeReconciliation(null, true);
  }, [dispatch, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  const startRealtime = useCallback(async (): Promise<boolean> => {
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
    realtimeController.current = controller;
    realtimeSessionKey.current = key;
    lastRealtimeRevision.current = current.revision;
    latestRealtimeNotification.current = null;
    dispatch({ type: "realtimeStatusChanged", generation, sessionId: current.sessionId, participantId: current.participantId, status: "connecting" });
    let closedDuringStart = false;
    const attempt = (async () => {
      const result = await realtimeClient.current!.start({
        sessionId: current.sessionId,
        generation,
        signal: controller.signal,
        getFreshTicket: async () => {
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
          status: "failed",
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
      if (realtimeWork.current?.serial === serial) realtimeWork.current = null;
      if (realtimeController.current === controller) realtimeController.current = null;
    });
    const work: RealtimeWork = { key, serial, controller, promise };
    realtimeWork.current = work;
    return promise;
  }, [clearSensitiveSession, dispatch, handleRealtimeClosed, handleRealtimeNotification, handleRealtimeSignaling, handleRealtimeTransferNotification, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  useEffect(() => { startRealtimeRef.current = startRealtime; }, [startRealtime]);

  useEffect(() => {
    if (state.session?.status === "Connected" && state.session.permission === "Approved" && !state.session.reconciliationRequired) {
      sequentialFileQueue.bind({ sessionId: state.session.sessionId, participantId: state.session.participantId, generation: state.generation });
      transferCoordinator.bind();
    } else {
      sequentialFileQueue.bind(null);
      transferCoordinator.reset();
    }
  }, [state.generation, state.session?.sessionId, state.session?.participantId, state.session?.status,
    state.session?.permission, state.session?.reconciliationRequired, state.webRtc, state.signalR, sequentialFileQueue, transferCoordinator]);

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
    if (current.status === "Connecting" && current.permission === "Approved" && !current.reconciliationRequired) {
      const consumer = signalingConsumer.current;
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
    if (current.status !== "AwaitingApproval" && current.status !== "Connecting") {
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
    const operation = begin("close");
    if (!operation) return false;
    const key = realtimeKey(operation.generation, current.sessionId, current.participantId);
    const activeOwner = webRtcOwner.current;
    if (activeOwner?.key === key) {
      webRtcOwner.current = null;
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

  const reset = useCallback(() => {
    const generation = ++generationRef.current;
    invalidateOperations(generation);
    dispatch({ type: "reset", generation });
  }, [dispatch, invalidateOperations]);

  const reconnectRealtime = useCallback(async (): Promise<boolean> => {
    const current = stateRef.current;
    if (current.signalR === "transport_connected" || current.signalR === "connecting") return false;
    return startRealtime();
  }, [startRealtime]);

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
            latest.status === "Connected" && stateRef.current.signalR === "transport_connected" && mounted.current) return;
        if (latest?.sessionId === identity.sessionId && latest.participantId === identity.participantId) {
          dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "terminated" });
        }
        suppressedWebRtcScopes.current.add(activeOwner.scope);
        activeOwner.abort.abort();
        activeOwner.controller.dispose();
        webRtcOwner.current = null;
      });
    };
    const current = stateRef.current.session;
    if (!current || realtimeKey(generationRef.current, current.sessionId, current.participantId) !== webRtcActivationKey ||
        current.permission !== "Approved" || current.status !== "Connecting") return;
    const alreadyOwned = webRtcOwner.current;
    if (alreadyOwned?.key === webRtcActivationKey && !alreadyOwned.controller.isDisposed) {
      alreadyOwned.cleanupToken = null;
      return scheduleCleanup(alreadyOwned, alreadyOwned.controller.identity);
    }
    const observed = connectingObservation.current;
    if (!observed || observed.key !== webRtcActivationKey) {
      dispatch({ type: "webRtcStatusChanged", generation: stateRef.current.generation, sessionId: current.sessionId, participantId: current.participantId, status: "failed" });
      failWebRtcRef.current(webRtcActivationKey);
      return;
    }
    let scoped = webRtcScope.current;
    if (!scoped || scoped.key !== webRtcActivationKey) {
      scoped = { key: webRtcActivationKey, scope: {} };
      webRtcScope.current = scoped;
    }
    const abort = new AbortController();
    const identity: WebRtcSessionIdentity = {
      sessionId: current.sessionId,
      participantId: current.participantId,
      role: current.role,
      generation: stateRef.current.generation,
      ownershipScope: scoped.scope,
    };
    dispatch({ type: "webRtcStatusChanged", generation: stateRef.current.generation, sessionId: current.sessionId, participantId: current.participantId, status: "establishing" });
    const created = WebRtcSessionController.create({
      identity,
      authorization: { status: current.status, permission: current.permission, signalRReady: true },
      connectingObservedAt: observed.at,
      signal: abort.signal,
      callbacks: {
        onStatus: (status) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope)) return;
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
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope)) return;
          const latest = stateRef.current.session;
          if (generationRef.current !== identity.generation || !latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId) return;
          if (status === "connecting") dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "opening_data_channel" });
          else if (status === "closing" || status === "closed" || status === "error") failWebRtcRef.current(webRtcActivationKey);
        },
        onReadiness: (ready) => {
          if (suppressedWebRtcScopes.current.has(identity.ownershipScope)) return;
          const latest = stateRef.current.session;
          if (generationRef.current !== identity.generation || !latest || latest.sessionId !== identity.sessionId || latest.participantId !== identity.participantId) return;
          if (ready) {
            const status: SessionState["webRtc"] = connectivityReportAttempted.current === webRtcActivationKey
              ? latest.status === "Connected" ? "connected" : "awaiting_peer_confirmation"
              : "local_ready";
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status });
            if (connectivityReportAttempted.current !== webRtcActivationKey) reportConnectivityRef.current();
          } else if (stateRef.current.webRtc === "local_ready" || stateRef.current.webRtc === "awaiting_peer_confirmation" || stateRef.current.webRtc === "connected") {
            dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "temporarily_interrupted" });
          }
        },
      },
    });
    if (!created.created) {
      dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "failed" });
      failWebRtcRef.current(webRtcActivationKey);
      return;
    }
    const activeOwner: WebRtcOwner = { key: webRtcActivationKey, scope: scoped.scope, controller: created.controller, abort, cleanupToken: null };
    webRtcOwner.current = activeOwner;
    dispatch({ type: "webRtcStatusChanged", generation: identity.generation, sessionId: identity.sessionId, participantId: identity.participantId, status: "negotiating" });
    const signaling = {
      subscribeSignaling,
      sendSignalingOffer,
      sendSignalingAnswer,
      sendSignalingIceCandidate,
    };
    void created.controller.startInitialNegotiation(signaling).then((result) => {
      if (!result.succeeded && webRtcOwner.current === activeOwner && !abort.signal.aborted) failWebRtcRef.current(webRtcActivationKey);
    });

    return scheduleCleanup(activeOwner, identity);
  }, [dispatch, sendSignalingAnswer, sendSignalingIceCandidate, sendSignalingOffer, state.signalR, subscribeSignaling, webRtcActivationKey]);

  useEffect(() => {
    if (!realtimeKeyForEffect) return;
    void startRealtime();
    return () => {
      if (realtimeSessionKey.current === realtimeKeyForEffect) cancelRealtimeAttempt();
    };
  }, [cancelRealtimeAttempt, realtimeKeyForEffect, startRealtime]);

  const value: SessionContextValue = {
    state,
    transferState,
    completedFileOwner,
    fileQueue,
    addFilesToQueue: (files) => sequentialFileQueue.add(files),
    removeQueuedFile: (itemId) => sequentialFileQueue.remove(itemId),
    startFileQueue: () => sequentialFileQueue.start(),
    continueFileQueue: () => sequentialFileQueue.continue(),
    cancelRemainingFiles: () => sequentialFileQueue.cancelRemaining(),
    discardFileQueue: () => sequentialFileQueue.discard(),
    clearFileQueue: () => sequentialFileQueue.clearResolved(),
    reconcileFileQueue: () => sequentialFileQueue.reconcile(),
    selectTransferFile: (file) => !sequentialFileQueue.ownsOutgoingWorkflow() && transferCoordinator.selectFile(file),
    selectTransferText: (kind, value) => !sequentialFileQueue.ownsOutgoingWorkflow() && transferCoordinator.selectText(kind, value),
    requestTransfer: () => sequentialFileQueue.ownsOutgoingWorkflow() ? Promise.resolve(false) : transferCoordinator.requestTransfer(),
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

function monotonicNow(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function sameOffer(
  left: Extract<SessionSignalingEvent, { event: "OfferReceived" }>,
  right: Extract<SessionSignalingEvent, { event: "OfferReceived" }>,
): boolean {
  return left.sessionId === right.sessionId && left.negotiationId === right.negotiationId &&
    left.senderParticipantId === right.senderParticipantId && left.sdp === right.sdp;
}

function candidateIdentity(candidate: Extract<SessionSignalingEvent, { event: "IceCandidateReceived" }>): string {
  return JSON.stringify([candidate.sessionId, candidate.negotiationId, candidate.senderParticipantId,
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
  }
}

