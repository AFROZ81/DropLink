import type { CreateSessionResponse, JoinSessionResponse, SessionStatusResponse } from "./sessionContracts";
import type { SessionApiErrorKind } from "../api/sessionApiErrors";
import { createInitialSessionState, isTerminalStatus, sameAuthoritativeSnapshot, type PendingOperation, type SessionOperation, type SessionOutcome, type SessionRealtimeFailure, type SessionRealtimeRecoveryResult, type SessionRealtimeStatus, type SessionState, type SessionWebRtcStatus } from "./sessionState";

export type SessionAction =
  | { type: "operationStarted"; generation: number; operation: PendingOperation }
  | { type: "operationFinished"; generation: number; operationId: number }
  | { type: "bootstrapped"; generation: number; operationId: number; source: "create"; response: CreateSessionResponse }
  | { type: "bootstrapped"; generation: number; operationId: number; source: "join"; response: JoinSessionResponse }
  | { type: "snapshotReceived"; generation: number; operationId: number; snapshot: SessionStatusResponse }
  | { type: "operationFailed"; generation: number; operationId: number; error: SessionApiErrorKind; status: number | null; retryAfterMs: number | null }
  | { type: "authorizationLost"; generation: number; operationId: number }
  | { type: "withdrawn"; generation: number; operationId: number }
  | { type: "realtimeSnapshotReceived"; generation: number; snapshot: SessionStatusResponse }
  | { type: "statusReadChanged"; generation: number; status: "checking" | "failed" | "completed" }
  | { type: "realtimeStatusChanged"; generation: number; sessionId: string; participantId: string; status: SessionRealtimeStatus; failure?: SessionRealtimeFailure | null; recoveryResult?: SessionRealtimeRecoveryResult | null }
  | { type: "webRtcStatusChanged"; generation: number; sessionId: string; participantId: string; status: SessionWebRtcStatus }
  | { type: "sessionInvalidated"; generation: number; error: SessionApiErrorKind | null; outcome?: SessionOutcome | null }
  | { type: "credentialsCleared"; generation: number; preserveTerminal: boolean; outcome?: SessionOutcome | null }
  | { type: "outcomeDismissed"; generation: number }
  | { type: "reset"; generation: number };

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  if (action.type === "reset") return action.generation > state.generation ? createInitialSessionState(action.generation) : state;
  if (action.generation !== state.generation) return state;

  switch (action.type) {
    case "operationStarted":
      if (state.pendingOperations.some((operation) => operation.id === action.operation.id)) return state;
      return { ...state, pendingOperations: [...state.pendingOperations, action.operation], error: null, errorStatus: null, retryAfterMs: null, errorOperation: null,
        outcome: action.operation.kind === "create" || action.operation.kind === "join" ? null : state.outcome };
    case "operationFinished":
      return { ...state, pendingOperations: state.pendingOperations.filter((operation) => operation.id !== action.operationId) };
    case "bootstrapped": {
      if (state.session !== null || !state.pendingOperations.some((item) => item.id === action.operationId)) return state;
      return {
        ...state,
        statusRead: "checking",
        session: {
          sessionId: action.response.sessionId,
          participantId: action.response.participantId,
          role: action.source === "create" ? "Creator" : "Joiner",
          permission: action.source === "create" ? "Approved" : action.response.permission,
          status: null,
          revision: null,
          pendingParticipantId: null,
          createdAt: null,
          pairingCode: action.source === "create" ? action.response.pairingCode : null,
          pairingCodeExpiresAt: action.source === "create" ? action.response.expiresAt : null,
          reconciliationRequired: true,
          terminalStatus: null,
          transport: null,
          recovery: null,
          recoveryRetryEligible: false,
        },
      };
    }
    case "snapshotReceived": {
      if (!state.pendingOperations.some((item) => item.id === action.operationId)) return state;
      return applySnapshot(state, action.snapshot);
    }
    case "realtimeSnapshotReceived":
      return applySnapshot(state, action.snapshot);
    case "statusReadChanged":
      return state.statusRead === action.status ? state : { ...state, statusRead: action.status };
    case "realtimeStatusChanged":
      if (state.session?.sessionId !== action.sessionId || state.session.participantId !== action.participantId || isTerminalStatus(state.session.status)) return state;
      return { ...state, signalR: action.status, signalRFailure: action.failure ?? null,
        signalRRecoveryResult: action.recoveryResult === undefined ? state.signalRRecoveryResult : action.recoveryResult };
    case "webRtcStatusChanged":
      if (state.session?.sessionId !== action.sessionId || state.session.participantId !== action.participantId || isTerminalStatus(state.session.status)) return state;
      return { ...state, webRtc: action.status };
    case "sessionInvalidated":
      return { ...state, session: null, pendingOperations: [], error: action.error, errorStatus: null, retryAfterMs: null, errorOperation: null,
        outcome: action.outcome ?? (action.error === "authentication_or_authorization" ? "authorization_lost" : action.error === "session_unavailable" ? "session_unavailable" : null),
        signalR: "not_started", signalRFailure: null, signalRRecoveryResult: null, statusRead: "idle", webRtc: "not_started" };
    case "authorizationLost":
      if (!state.pendingOperations.some((item) => item.id === action.operationId)) return state;
      return { ...state, session: null, pendingOperations: state.pendingOperations.filter((item) => item.id !== action.operationId), error: "authentication_or_authorization", errorStatus: 401, retryAfterMs: null, errorOperation: null, outcome: "authorization_lost", signalR: "not_started", signalRFailure: null, signalRRecoveryResult: null, webRtc: "not_started" };
    case "operationFailed": {
      const failedOperation = state.pendingOperations.find((item) => item.id === action.operationId);
      if (!failedOperation) return state;
      return { ...state, error: action.error, errorStatus: action.status, retryAfterMs: action.retryAfterMs, errorOperation: failedOperation.kind,
        session: state.session ? { ...state.session, reconciliationRequired: state.session.revision === null || state.session.reconciliationRequired } : null };
    }
    case "withdrawn":
      if (!state.pendingOperations.some((item) => item.id === action.operationId)) return state;
      return { ...state, session: null, pendingOperations: state.pendingOperations.filter((item) => item.id !== action.operationId), error: null, errorStatus: null, retryAfterMs: null, errorOperation: null, outcome: "request_withdrawn", signalR: "not_started", signalRFailure: null, signalRRecoveryResult: null, webRtc: "not_started" };
    case "credentialsCleared":
      return {
        ...state,
        session: action.preserveTerminal && isTerminalStatus(state.session?.status ?? null) && state.session
          ? { ...state.session, pairingCode: null, pairingCodeExpiresAt: null }
          : null,
        pendingOperations: [],
        error: null,
        errorStatus: null,
        retryAfterMs: null,
        errorOperation: null,
        outcome: action.outcome ?? state.outcome,
        signalR: "not_started",
        signalRFailure: null,
        signalRRecoveryResult: null,
        statusRead: "idle",
        webRtc: action.preserveTerminal ? "terminated" : "not_started",
      };
    case "outcomeDismissed":
      return { ...state, outcome: null };
  }
}

function applySnapshot(state: SessionState, incoming: SessionStatusResponse): SessionState {
  const current = state.session;
  if (!current || current.sessionId !== incoming.sessionId || current.participantId !== incoming.participantId || isTerminalStatus(current.status)) return state;
  if (current.revision !== null && incoming.revision < current.revision) return state;
  if (current.revision !== null && incoming.revision === current.revision) {
    const existing = projectionAsSnapshot(current);
    if (existing && !sameAuthoritativeSnapshot(existing, incoming)) return { ...state, error: "conflicting_snapshot", statusRead: "failed" };
    // Ticket issuance accounting and retry eligibility can change without a session revision.
    const recovery = incoming.recovery ?? null;
    const recoveryRetryEligible = incoming.recoveryRetryEligible ?? false;
    if (JSON.stringify(current.recovery ?? null) === JSON.stringify(recovery) && current.recoveryRetryEligible === recoveryRetryEligible)
      return state.statusRead === "completed" ? state : { ...state, statusRead: "completed" };
    return { ...state, statusRead: "completed", session: { ...current, recovery, recoveryRetryEligible } };
  }
  const terminal = isTerminalStatus(incoming.status) ? incoming.status : null;
  const codeIsValid = incoming.status === "WaitingForPeer" || incoming.status === "AwaitingApproval";
  return {
    ...state,
    statusRead: "completed",
    error: null,
    errorStatus: null,
    retryAfterMs: null,
    errorOperation: null,
    session: {
      ...current,
      role: incoming.role,
      permission: incoming.permission,
      status: incoming.status,
      revision: incoming.revision,
      pendingParticipantId: incoming.pendingParticipantId,
      createdAt: incoming.createdAt,
      transport: incoming.transport ?? null,
      recovery: incoming.recovery ?? null,
      recoveryRetryEligible: incoming.recoveryRetryEligible ?? false,
      pairingCode: codeIsValid ? current.pairingCode : null,
      pairingCodeExpiresAt: codeIsValid ? current.pairingCodeExpiresAt : null,
      reconciliationRequired: false,
      terminalStatus: terminal,
    },
    webRtc: terminal ? "terminated"
      : incoming.status === "AwaitingApproval" ? "waiting_for_approval"
        : incoming.status === "Connecting" && state.webRtc === "waiting_for_approval" ? "establishing"
          : state.webRtc,
  };
}

function projectionAsSnapshot(session: NonNullable<SessionState["session"]>): SessionStatusResponse | null {
  if (session.status === null || session.revision === null || session.createdAt === null) return null;
  return {
    sessionId: session.sessionId,
    participantId: session.participantId,
    role: session.role,
    permission: session.permission,
    status: session.status,
    createdAt: session.createdAt,
    revision: session.revision,
    pendingParticipantId: session.pendingParticipantId,
    transport: session.transport ?? null,
    recovery: session.recovery ?? null,
    recoveryRetryEligible: session.recoveryRetryEligible ?? false,
  };
}

export function isMutationOperation(operation: SessionOperation): boolean {
  return operation !== "refresh";
}
