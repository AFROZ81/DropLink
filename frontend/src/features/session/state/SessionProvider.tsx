import { useCallback, useEffect, useReducer, useRef, type ReactNode } from "react";
import {
  approveParticipant,
  closeSession,
  createSession,
  getSessionStatus,
  joinSession,
  rejectParticipant,
  requestConnectionTicket,
  withdrawJoinRequest,
} from "../api/sessionApi";
import { SessionApiError } from "../api/sessionApiErrors";
import { SessionCredentialOwner } from "../credentials/sessionCredentialOwner";
import { isMutationOperation, sessionReducer, type SessionAction } from "../model/sessionReducer";
import { createInitialSessionState, isTerminalStatus, type SessionOperation, type SessionOutcome } from "../model/sessionState";
import { SessionRealtimeClient } from "../realtime/sessionRealtimeClient";
import type { SessionRealtimeNotification } from "../realtime/sessionRealtimeContracts";
import type { SessionStatusResponse } from "../model/sessionContracts";
import { SessionContext, type SessionContextValue } from "./useSession";

interface ActiveOperation { id: number; generation: number; kind: SessionOperation; controller: AbortController; }
interface RealtimeWork { key: string; serial: number; controller: AbortController; promise: Promise<boolean>; }
interface ReconciliationQueue { revision: number | null; force: boolean; running: boolean; }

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

  const dispatch = useCallback((action: SessionAction) => {
    stateRef.current = sessionReducer(stateRef.current, action);
    if (mounted.current) reactDispatch(action);
  }, []);

  const cancelRealtimeAttempt = useCallback(() => {
    realtimeSerial.current += 1;
    realtimeController.current?.abort();
    realtimeController.current = null;
    realtimeReconciliationController.current?.abort();
    realtimeReconciliationController.current = null;
    void realtimeClient.current?.stop();
  }, []);

  const invalidateOperations = useCallback((newGeneration: number) => {
    for (const operation of active.current.values()) operation.controller.abort();
    active.current.clear();
    mutationId.current = null;
    cancelRealtimeAttempt();
    owner.current.clear();
    stateRef.current = sessionReducer(stateRef.current, { type: "reset", generation: newGeneration });
    realtimeSessionKey.current = null;
    lastRealtimeRevision.current = 0;
    latestRealtimeNotification.current = null;
    reconciliationQueue.current = { revision: null, force: false, running: false };
  }, [cancelRealtimeAttempt]);

  const clearSensitiveSession = useCallback((error: SessionApiError["kind"] | null, preserveTerminal = false, outcome?: SessionOutcome | null) => {
    cancelRealtimeAttempt();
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
  }, [cancelRealtimeAttempt, dispatch]);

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

  const isRealtimeAttemptCurrent = useCallback((generation: number, sessionId: string, participantId: string, serial: number, key: string) => {
    const current = stateRef.current.session;
    return mounted.current && generationRef.current === generation && realtimeSerial.current === serial &&
      realtimeSessionKey.current === key && current?.sessionId === sessionId && current.participantId === participantId;
  }, []);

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

  const handleRealtimeClosed = useCallback((generation: number, sessionId: string, participantId: string, serial: number, key: string) => {
    if (!isRealtimeAttemptCurrent(generation, sessionId, participantId, serial, key)) return;
    dispatch({ type: "realtimeStatusChanged", generation, sessionId, participantId, status: "disconnected" });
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
  }, [clearSensitiveSession, dispatch, handleRealtimeClosed, handleRealtimeNotification, isRealtimeAttemptCurrent, queueRealtimeReconciliation]);

  useEffect(() => { startRealtimeRef.current = startRealtime; }, [startRealtime]);

  const finish = useCallback((operation: ActiveOperation) => {
    if (active.current.get(operation.id) !== operation) return;
    active.current.delete(operation.id);
    if (mutationId.current === operation.id) mutationId.current = null;
    dispatch({ type: "operationFinished", generation: operation.generation, operationId: operation.id });
    if (reconciliationQueue.current.force || reconciliationQueue.current.revision !== null) void drainRealtimeReconciliation();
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

  useEffect(() => {
    if (!realtimeKeyForEffect) return;
    void startRealtime();
    return () => {
      if (realtimeSessionKey.current === realtimeKeyForEffect) cancelRealtimeAttempt();
    };
  }, [cancelRealtimeAttempt, realtimeKeyForEffect, startRealtime]);

  const value: SessionContextValue = {
    state,
    create,
    join,
    refreshStatus,
    approvePending: (expectedParticipantId: string) => pendingMutation("approve", expectedParticipantId),
    rejectPending: (expectedParticipantId: string) => pendingMutation("reject", expectedParticipantId),
    withdraw,
    close,
    reconnectRealtime,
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

