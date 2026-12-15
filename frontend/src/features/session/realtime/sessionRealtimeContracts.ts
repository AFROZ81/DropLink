import { sessionStatuses, type SessionStatus } from "../model/sessionContracts";

export type SessionRealtimeEventName =
  | "PairingRequested"
  | "PairingApproved"
  | "PairingRejected"
  | "PairingWithdrawn"
  | "SessionStateChanged"
  | "SessionTerminated";

interface RealtimeEnvelope { sessionId: string; revision: number; }

export type SessionRealtimeNotification =
  | (RealtimeEnvelope & { event: "PairingRequested"; pendingParticipantId: string })
  | (RealtimeEnvelope & { event: "PairingApproved"; participantId: string; state: SessionStatus })
  | (RealtimeEnvelope & { event: "PairingRejected"; participantId: string; reason: "creator_rejected" | "approval_expired"; state: SessionStatus })
  | (RealtimeEnvelope & { event: "PairingWithdrawn"; participantId: string; state: SessionStatus })
  | (RealtimeEnvelope & { event: "SessionStateChanged"; state: SessionStatus })
  | (RealtimeEnvelope & { event: "SessionTerminated"; state: "Closed" | "Expired" | "Failed" });

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Returns a normalized safe payload, or null for malformed, unrelated, or cross-session events. */
export function parseSessionRealtimeNotification(
  event: SessionRealtimeEventName,
  value: unknown,
  expectedSessionId: string,
): SessionRealtimeNotification | null {
  if (!isRecord(value) || !isGuid(value.sessionId) || value.sessionId !== expectedSessionId || !isRevision(value.revision)) return null;
  const envelope = { sessionId: value.sessionId, revision: value.revision };

  switch (event) {
    case "PairingRequested":
      return isGuid(value.pendingParticipantId)
        ? { event, ...envelope, pendingParticipantId: value.pendingParticipantId }
        : null;
    case "PairingApproved":
      return isGuid(value.participantId) && value.state === "Connecting"
        ? { event, ...envelope, participantId: value.participantId, state: value.state }
        : null;
    case "PairingRejected":
      return isGuid(value.participantId) && isStatus(value.state) &&
        (value.reason === "creator_rejected" || value.reason === "approval_expired")
        ? { event, ...envelope, participantId: value.participantId, reason: value.reason, state: value.state }
        : null;
    case "PairingWithdrawn":
      return isGuid(value.participantId) && isStatus(value.state)
        ? { event, ...envelope, participantId: value.participantId, state: value.state }
        : null;
    case "SessionStateChanged":
      return isStatus(value.state) ? { event, ...envelope, state: value.state } : null;
    case "SessionTerminated":
      return isTerminalStatus(value.state) ? { event, ...envelope, state: value.state } : null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGuid(value: unknown): value is string {
  return typeof value === "string" && guidPattern.test(value);
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isStatus(value: unknown): value is SessionStatus {
  return typeof value === "string" && (sessionStatuses as readonly string[]).includes(value);
}

function isTerminalStatus(value: unknown): value is "Closed" | "Expired" | "Failed" {
  return value === "Closed" || value === "Expired" || value === "Failed";
}
