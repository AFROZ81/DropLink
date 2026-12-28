export const sessionStatuses = [
  "WaitingForPeer",
  "AwaitingApproval",
  "Connecting",
  "Connected",
  "Closed",
  "Expired",
  "Failed",
] as const;

export type SessionStatus = (typeof sessionStatuses)[number];
export type ParticipantRole = "Creator" | "Joiner";
export type ParticipantPermission = "Pending" | "Approved";
export type SessionTransportStatus = "Unavailable" | "Negotiating" | "Ready";
export type RecoveryPurpose = "SignalROnly" | "Transport";
export type RecoveryCycleStatus = "Active" | "Completed" | "Exhausted";

export interface SessionTransportResponse {
  status: SessionTransportStatus;
  negotiationEpoch: string;
  readinessGeneration: string;
  participantReady: boolean;
}

export interface RecoveryCycleStatusResponse {
  cycleId: string;
  purpose: RecoveryPurpose;
  status: RecoveryCycleStatus;
  startedAt: string;
  deadlineAt: string;
  passiveDeadlineAt: string;
  replacementDeadlineAt: string | null;
  replacementUsed: boolean;
  replacementEligible: boolean;
  participantTicketIssuancesRemaining: number;
  cooldownUntil: string | null;
  retryEligible: boolean;
  authorizedNegotiationInitiator: "Creator" | null;
}

export interface RecoveryOperationResponse {
  requestId: string;
  sessionId: string;
  status: SessionStatus;
  revision: number;
  transport: SessionTransportResponse | null;
  recovery: RecoveryCycleStatusResponse | null;
  replay: boolean;
}

export interface CreateSessionResponse {
  sessionId: string;
  participantId: string;
  credential: string;
  pairingCode: string;
  expiresAt: string;
  status: SessionStatus;
}

export interface JoinSessionResponse {
  sessionId: string;
  participantId: string;
  credential: string;
  status: "AwaitingApproval";
  permission: "Pending";
}

export interface SessionStatusResponse {
  sessionId: string;
  status: SessionStatus;
  participantId: string;
  role: ParticipantRole;
  permission: ParticipantPermission;
  createdAt: string;
  revision: number;
  pendingParticipantId: string | null;
  transport?: SessionTransportResponse | null;
  recovery?: RecoveryCycleStatusResponse | null;
  recoveryRetryEligible?: boolean;
}

export interface ConnectionTicketResponse {
  ticket: string;
  expiresAt: string;
}

export interface JoinSessionRequest {
  pairingCode: string;
}

export interface PendingParticipantRequest {
  pendingParticipantId: string;
}
