import type { SessionApiErrorKind } from "../api/sessionApiErrors";
import type { ParticipantPermission, ParticipantRole, RecoveryCycleStatusResponse, SessionStatus, SessionStatusResponse, SessionTransportResponse } from "./sessionContracts";

export type SessionOperation = "create" | "join" | "refresh" | "approve" | "reject" | "withdraw" | "close" | "report_connected";
export type SessionWebRtcStatus = "not_started" | "waiting_for_approval" | "establishing" | "negotiating" | "opening_data_channel" | "local_ready" | "awaiting_peer_confirmation" | "connected" | "temporarily_interrupted" | "failed" | "terminated";
export type SessionTerminalStatus = Extract<SessionStatus, "Closed" | "Expired" | "Failed">;
export type SessionRealtimeStatus = "not_started" | "connecting" | "transport_connected" | "disconnected" | "recovery_in_progress" | "recovery_exhausted" | "failed";
export type SessionStatusReadState = "idle" | "checking" | "failed" | "completed";
export type SessionRealtimeFailure = "ticket_unavailable" | "connection_failed" | "connection_timeout" | "shutdown_timeout";
export type SessionRealtimeRecoveryResult =
  | { kind: "reconnected"; cycleId: string; attempts: number }
  | { kind: "exhausted"; reason: "attempt_limit" | "deadline" | "ticket_budget" | "cooldown" | "rate_limited" | "unauthorized" | "terminal" | "malformed" | "stale_revision" | "ambiguous_ticket" | "service_unavailable" | "cancelled" | "owner_changed" | "connection_failed"; cycleId: string | null; attempts: number };
export type SessionOutcome = "pairing_rejected" | "approval_expired" | "request_withdrawn" | "session_closed" | "session_expired" | "session_failed" | "authorization_lost" | "session_unavailable";

export interface SessionIdentity {
  sessionId: string;
  participantId: string;
  role: ParticipantRole;
  permission: ParticipantPermission;
}

export interface SessionProjection extends SessionIdentity {
  /** Null until the caller-scoped status endpoint supplies an authoritative snapshot. */
  status: SessionStatus | null;
  revision: number | null;
  pendingParticipantId: string | null;
  createdAt: string | null;
  pairingCode: string | null;
  pairingCodeExpiresAt: string | null;
  reconciliationRequired: boolean;
  terminalStatus: SessionTerminalStatus | null;
  transport?: SessionTransportResponse | null;
  recovery?: RecoveryCycleStatusResponse | null;
  recoveryRetryEligible?: boolean;
}

export interface PendingOperation {
  id: number;
  kind: SessionOperation;
}

export interface SessionState {
  generation: number;
  session: SessionProjection | null;
  pendingOperations: readonly PendingOperation[];
  error: SessionApiErrorKind | "conflicting_snapshot" | null;
  errorStatus: number | null;
  retryAfterMs: number | null;
  errorOperation: SessionOperation | null;
  outcome: SessionOutcome | null;
  signalR: SessionRealtimeStatus;
  signalRFailure: SessionRealtimeFailure | null;
  signalRRecoveryResult: SessionRealtimeRecoveryResult | null;
  statusRead: SessionStatusReadState;
  webRtc: SessionWebRtcStatus;
}

export function createInitialSessionState(generation = 0): SessionState {
  return { generation, session: null, pendingOperations: [], error: null, errorStatus: null, retryAfterMs: null, errorOperation: null,
    outcome: null, signalR: "not_started", signalRFailure: null, signalRRecoveryResult: null, statusRead: "idle", webRtc: "not_started" };
}

export function isTerminalStatus(status: SessionStatus | null): status is SessionTerminalStatus {
  return status === "Closed" || status === "Expired" || status === "Failed";
}

export function sameAuthoritativeSnapshot(left: SessionStatusResponse, right: SessionStatusResponse): boolean {
  return left.sessionId === right.sessionId && left.status === right.status &&
    left.participantId === right.participantId && left.role === right.role &&
    left.permission === right.permission && left.createdAt === right.createdAt &&
    left.revision === right.revision && left.pendingParticipantId === right.pendingParticipantId &&
    JSON.stringify(left.transport ?? null) === JSON.stringify(right.transport ?? null);
}
