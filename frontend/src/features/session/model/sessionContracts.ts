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
