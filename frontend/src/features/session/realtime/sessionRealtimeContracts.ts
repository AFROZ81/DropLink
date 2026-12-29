import { sessionStatuses, type SessionStatus } from "../model/sessionContracts";
import { isCanonicalSessionCounter } from "../model/recoveryContracts";

export type SessionRealtimeEventName =
  | "PairingRequested"
  | "PairingApproved"
  | "PairingRejected"
  | "PairingWithdrawn"
  | "SessionStateChanged"
  | "SessionTerminated"
  | "TransportStateChanged"
  | "TransferRequested" | "TransferStateChanged" | "TransferProgress";

export type SessionSignalingEventName = "OfferReceived" | "AnswerReceived" | "IceCandidateReceived";
export type SessionRealtimeHubEventName = SessionRealtimeEventName | SessionSignalingEventName | "ReplacementPeerReady";

export interface ReplacementPeerReadyRequest {
  sessionId: string;
  recoveryCycleId: string;
  negotiationEpoch: string;
  readinessGeneration: string;
  negotiationId: string | null;
}

export type ReplacementPeerReadyNotification = Omit<ReplacementPeerReadyRequest, "negotiationId"> & { negotiationId: string };
export type ReplacementPeerReadinessResult = { ready: true; negotiationId: string } | { ready: false };

export interface SdpOfferRequest {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  sdp: string;
}

export interface SdpAnswerRequest {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  sdp: string;
}

export interface IceCandidateRequest {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type SessionSignalingRequest = SdpOfferRequest | SdpAnswerRequest | IceCandidateRequest;

export interface OfferReceived {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  senderParticipantId: string;
  sdp: string;
}

export interface AnswerReceived {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  senderParticipantId: string;
  sdp: string;
}

export interface IceCandidateReceived {
  sessionId: string;
  negotiationId: string;
  negotiationEpoch: string;
  senderParticipantId: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type SessionSignalingEvent =
  | ({ event: "OfferReceived" } & OfferReceived)
  | ({ event: "AnswerReceived" } & AnswerReceived)
  | ({ event: "IceCandidateReceived" } & IceCandidateReceived);

export interface TransportStateChangedNotification {
  sessionId: string;
  revision: number;
  negotiationEpoch: string;
  readinessGeneration: string;
  state: "Unavailable" | "Negotiating" | "Ready";
  authorizedNegotiationInitiator: "Creator" | null;
}

export function parseReplacementPeerReadyNotification(value: unknown, expectedSessionId: string): ReplacementPeerReadyNotification | null {
  if (!isRecord(value) || value.sessionId !== expectedSessionId || !isGuid(value.sessionId) || !isGuid(value.recoveryCycleId) ||
      !isCanonicalSessionCounter(value.negotiationEpoch) || value.negotiationEpoch === "0" ||
      !isCanonicalSessionCounter(value.readinessGeneration) || value.readinessGeneration === "0" || !isGuid(value.negotiationId)) return null;
  return { sessionId: value.sessionId, recoveryCycleId: value.recoveryCycleId,
    negotiationEpoch: value.negotiationEpoch, readinessGeneration: value.readinessGeneration, negotiationId: value.negotiationId };
}

export const signalingErrorCodes = [
  "signaling_unauthorized",
  "signaling_invalid_state",
  "invalid_signaling_payload",
  "signaling_payload_too_large",
  "signaling_rate_limited",
  "negotiation_conflict",
  "stale_negotiation",
  "duplicate_offer",
  "duplicate_answer",
  "signaling_peer_unavailable",
  "signaling_capacity_reached",
] as const;

export type SignalingErrorCode = (typeof signalingErrorCodes)[number];
/** `accepted` means relay acceptance only; it is not a remote browser receipt acknowledgement. */
export type SignalingInvocationOutcome =
  | { kind: "accepted" }
  | { kind: "rejected"; errorCode: SignalingErrorCode }
  | { kind: "failed"; reason: "local_validation" | "disconnected" | "busy" | "malformed_result" | "timeout" | "cancelled" | "obsolete" | "transport_error"; ambiguous: boolean };

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const zeroGuid = "00000000-0000-0000-0000-000000000000";
let encoder: TextEncoder | null = null;

export function parseSessionSignalingEvent(
  event: SessionSignalingEventName,
  value: unknown,
  expectedSessionId: string,
): SessionSignalingEvent | null {
  if (!isRecord(value) || !isGuid(value.sessionId) || !isGuid(value.negotiationId) || !isGuid(value.senderParticipantId) || !isCanonicalSessionCounter(value.negotiationEpoch)) return null;
  if (value.sessionId !== expectedSessionId) return null;

  if (event === "OfferReceived" || event === "AnswerReceived") {
    if (typeof value.sdp !== "string" || !isValidSdp(value.sdp)) return null;
    const common = { sessionId: value.sessionId, negotiationId: value.negotiationId, negotiationEpoch: value.negotiationEpoch, senderParticipantId: value.senderParticipantId, sdp: value.sdp };
    const normalized = event === "OfferReceived" ? { event, ...common } : { event, ...common };
    return isWithinSignalRFrameLimit(event === "OfferReceived" ? "SendOffer" : "SendAnswer", common) ? normalized : null;
  }

  if (typeof value.candidate !== "string" || !isValidCandidatePayload(value.candidate) ||
      !isNullableString(value.sdpMid) || !isNullableMLineIndex(value.sdpMLineIndex) ||
      (value.sdpMid === null && value.sdpMLineIndex === null) ||
      (value.candidate === "" && value.sdpMid === null && value.sdpMLineIndex === null)) return null;
  return {
    event,
    sessionId: value.sessionId,
    negotiationId: value.negotiationId,
    negotiationEpoch: value.negotiationEpoch,
    senderParticipantId: value.senderParticipantId,
    candidate: value.candidate,
    sdpMid: value.sdpMid,
    sdpMLineIndex: value.sdpMLineIndex,
  };
}

export function validateSessionSignalingRequest(
  method: "SendOffer" | "SendAnswer",
  value: unknown,
  expectedSessionId: string,
): SdpOfferRequest | SdpAnswerRequest | null;
export function validateSessionSignalingRequest(
  method: "SendIceCandidate",
  value: unknown,
  expectedSessionId: string,
): IceCandidateRequest | null;
export function validateSessionSignalingRequest(
  method: "SendOffer" | "SendAnswer" | "SendIceCandidate",
  value: unknown,
  expectedSessionId: string,
): SessionSignalingRequest | null;
export function validateSessionSignalingRequest(
  method: "SendOffer" | "SendAnswer" | "SendIceCandidate",
  value: unknown,
  expectedSessionId: string,
): SessionSignalingRequest | null {
  if (!isRecord(value) || value.sessionId !== expectedSessionId || !isGuid(value.sessionId) || !isGuid(value.negotiationId) || !isCanonicalSessionCounter(value.negotiationEpoch)) return null;
  if (method === "SendOffer" || method === "SendAnswer") {
    if (typeof value.sdp !== "string" || !isValidSdp(value.sdp)) return null;
    const normalized = { sessionId: value.sessionId, negotiationId: value.negotiationId, negotiationEpoch: value.negotiationEpoch, sdp: value.sdp };
    return isWithinSignalRFrameLimit(method, normalized) ? normalized : null;
  }
  if (typeof value.candidate !== "string" || !isValidCandidatePayload(value.candidate) ||
      !isNullableString(value.sdpMid) || !isNullableMLineIndex(value.sdpMLineIndex) ||
      (value.sdpMid === null && value.sdpMLineIndex === null)) return null;
  const normalized = {
    sessionId: value.sessionId,
    negotiationId: value.negotiationId,
    negotiationEpoch: value.negotiationEpoch,
    candidate: value.candidate,
    sdpMid: value.sdpMid,
    sdpMLineIndex: value.sdpMLineIndex,
  };
  return isWithinSignalRFrameLimit(method, normalized) ? normalized : null;
}

export function parseSignalingInvocationResult(value: unknown): SignalingInvocationOutcome {
  if (!isRecord(value) || typeof value.succeeded !== "boolean" || !(value.errorCode === null || typeof value.errorCode === "string"))
    return { kind: "failed", reason: "malformed_result", ambiguous: true };
  if (value.succeeded && value.errorCode === null) return { kind: "accepted" };
  if (!value.succeeded && typeof value.errorCode === "string" && isSignalingErrorCode(value.errorCode))
    return { kind: "rejected", errorCode: value.errorCode };
  return { kind: "failed", reason: "malformed_result", ambiguous: true };
}

export function isSignalingErrorCode(value: string): value is SignalingErrorCode {
  return (signalingErrorCodes as readonly string[]).includes(value);
}

function isValidSdp(value: string): boolean {
  const bytes = strictUtf8Length(value);
  return bytes !== null && bytes <= 16_384 && (value.startsWith("v=0\r\n") || value.startsWith("v=0\n")) &&
    !hasControlCharacter(value, true);
}

function isValidCandidatePayload(value: string): boolean {
  const bytes = strictUtf8Length(value);
  if (bytes === null || bytes > 2_048) return false;
  if (value === "") return true;
  if (!value.startsWith("candidate:") || /[^\x20-\x7E]/u.test(value)) return false;
  const fields = value.split(" ").filter((field) => field.length > 0);
  if (fields.length < 8 || fields[0]?.length === "candidate:".length ||
      !/^[0-9]+$/u.test(fields[1] ?? "") || Number(fields[1]) < 1 || Number(fields[1]) > 256 ||
      !/^(UDP|TCP)$/iu.test(fields[2] ?? "") || !/^[0-9]+$/u.test(fields[3] ?? "") ||
      !Number.isInteger(Number(fields[3])) || Number(fields[3]) < 1 || Number(fields[3]) > 4_294_967_295 ||
      !fields[4] || !/^[0-9]+$/u.test(fields[5] ?? "") || Number(fields[5]) < 1 || Number(fields[5]) > 65_535 ||
      fields[6] !== "typ" || !["host", "srflx", "prflx", "relay"].includes(fields[7] ?? "") ||
      fields.slice(8).some((field) => field.length === 0) || (fields.length - 8) % 2 !== 0) return false;
  return true;
}

function strictUtf8Length(value: string): number | null {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return null;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return null;
  }
  try {
    const Encoder = globalThis.TextEncoder;
    if (typeof Encoder !== "function") return null;
    encoder ??= new Encoder();
    return encoder.encode(value).byteLength;
  } catch {
    return null;
  }
}

function isWithinSignalRFrameLimit(target: string, request: Record<string, unknown>): boolean {
  const frame = JSON.stringify({ type: 1, invocationId: "0".repeat(64), target, arguments: [request] }) + "\u001e";
  const bytes = strictUtf8Length(frame);
  return bytes !== null && bytes <= 32_768;
}

function isNullableString(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const bytes = strictUtf8Length(value);
  return bytes !== null && value.length > 0 && bytes <= 256 && !hasControlCharacter(value, false);
}

function hasControlCharacter(value: string, allowSdpLineControls: boolean): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1f && !(allowSdpLineControls && (code === 9 || code === 10 || code === 13))) return true;
    if (code >= 0x7f && code <= 0x9f) return true;
  }
  return false;
}

function isNullableMLineIndex(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647);
}

interface RealtimeEnvelope { sessionId: string; revision: number; }

export type SessionRealtimeNotification =
  | (RealtimeEnvelope & { event: "PairingRequested"; pendingParticipantId: string })
  | (RealtimeEnvelope & { event: "PairingApproved"; participantId: string; state: SessionStatus })
  | (RealtimeEnvelope & { event: "PairingRejected"; participantId: string; reason: "creator_rejected" | "approval_expired"; state: SessionStatus })
  | (RealtimeEnvelope & { event: "PairingWithdrawn"; participantId: string; state: SessionStatus })
  | (RealtimeEnvelope & { event: "SessionStateChanged"; state: SessionStatus })
  | (RealtimeEnvelope & { event: "SessionTerminated"; state: "Closed" | "Expired" | "Failed" })
  | ({ event: "TransportStateChanged" } & TransportStateChangedNotification);

export type SessionTransferNotification =
  | { event: "TransferRequested"; sessionId: string; transferId: string; sessionRevision: number; transferRevision: number; kind: "File" | "Text" | "Link"; declaredBytes: number; fileName?: string | null; mimeHint?: string | null; utf16CodeUnits?: number | null; utf8PayloadBytes?: number | null }
  | { event: "TransferStateChanged"; sessionId: string; transferId: string; sessionRevision: number; transferRevision: number; state: string; reasonCode: string | null; receiverReportedSuccess: boolean; senderReportedSuccess: boolean; reconciliationRequired: boolean; coalescedTransitionCount: number }
  | { event: "TransferProgress"; sessionId: string; transferId: string; sessionRevision: number; transferRevision: number; receivedBytes: number; declaredBytes: number };

const transferStates: readonly string[] = ["Requested", "Accepted", "Transferring", "Verifying", "Completed", "Rejected", "Cancelled", "Failed"];
// Closed allowlist of reasons emitted by the backend transfer lifecycle. Keep this
// separate from REST errors, session termination reasons, and DataChannel errors.
const transferReasonCodes: readonly string[] = [
  "receiver_validation_failed", "byte_count_mismatch", "assembly_failed", "channel_interrupted",
  "local_transfer_failed", "completion_acknowledgement_missing", "receiver_rejected", "participant_cancelled",
  "consent_expired", "maximum_transfer_duration", "transfer_inactivity", "verification_timeout",
  "acknowledgement_timeout", "outcome_reconciliation_timeout", "session_terminated",
];

export function parseSessionTransferNotification(event: SessionRealtimeEventName, value: unknown, expectedSessionId: string): SessionTransferNotification | null {
  if (!isRecord(value) || value.sessionId !== expectedSessionId || !isGuid(value.transferId) ||
      !isRevision(value.sessionRevision) || !isRevision(value.transferRevision)) return null;
  if (event === "TransferRequested") {
    if (!(value.kind === "File" || value.kind === "Text" || value.kind === "Link") || !isRevision(value.declaredBytes) || value.declaredBytes > 104_857_600) return null;
    if (!(value.fileName === undefined || value.fileName === null || typeof value.fileName === "string") ||
        !(value.mimeHint === undefined || value.mimeHint === null || typeof value.mimeHint === "string") ||
        !(value.utf16CodeUnits === undefined || value.utf16CodeUnits === null || isRevision(value.utf16CodeUnits)) ||
        !(value.utf8PayloadBytes === undefined || value.utf8PayloadBytes === null || isRevision(value.utf8PayloadBytes))) return null;
    if (value.kind === "File" && (typeof value.fileName !== "string" || value.fileName.length < 1 || value.fileName.length > 255 ||
        value.utf16CodeUnits != null || value.utf8PayloadBytes != null || value.declaredBytes > 104_857_600 ||
        (typeof value.mimeHint === "string" && value.mimeHint.length > 127))) return null;
    if (value.kind !== "File" && (value.fileName != null || value.mimeHint != null || !isRevision(value.utf16CodeUnits) ||
        !isRevision(value.utf8PayloadBytes) || value.utf16CodeUnits > 10_000 || value.utf8PayloadBytes > 30_000 ||
        value.declaredBytes !== value.utf8PayloadBytes || value.utf8PayloadBytes < value.utf16CodeUnits || value.utf8PayloadBytes > value.utf16CodeUnits * 3)) return null;
    return { event, sessionId: expectedSessionId, transferId: value.transferId, sessionRevision: value.sessionRevision,
      transferRevision: value.transferRevision, kind: value.kind, declaredBytes: value.declaredBytes,
      ...(typeof value.fileName === "string" || value.fileName === null ? { fileName: value.fileName } : {}),
      ...(typeof value.mimeHint === "string" || value.mimeHint === null ? { mimeHint: value.mimeHint } : {}),
      ...(typeof value.utf16CodeUnits === "number" || value.utf16CodeUnits === null ? { utf16CodeUnits: value.utf16CodeUnits } : {}),
      ...(typeof value.utf8PayloadBytes === "number" || value.utf8PayloadBytes === null ? { utf8PayloadBytes: value.utf8PayloadBytes } : {}) };
  }
  if (event === "TransferProgress") {
    if (!isRevision(value.receivedBytes) || !isRevision(value.declaredBytes) || value.receivedBytes > value.declaredBytes) return null;
    return { event, sessionId: expectedSessionId, transferId: value.transferId, sessionRevision: value.sessionRevision,
      transferRevision: value.transferRevision, receivedBytes: value.receivedBytes, declaredBytes: value.declaredBytes };
  }
  if (event === "TransferStateChanged" && typeof value.state === "string" && transferStates.includes(value.state) &&
      (value.reasonCode === null || (typeof value.reasonCode === "string" && transferReasonCodes.includes(value.reasonCode))) && typeof value.receiverReportedSuccess === "boolean" &&
      typeof value.senderReportedSuccess === "boolean" && typeof value.reconciliationRequired === "boolean" && isRevision(value.coalescedTransitionCount))
    return { event, sessionId: expectedSessionId, transferId: value.transferId, sessionRevision: value.sessionRevision,
      transferRevision: value.transferRevision, state: value.state, reasonCode: value.reasonCode,
      receiverReportedSuccess: value.receiverReportedSuccess, senderReportedSuccess: value.senderReportedSuccess,
      reconciliationRequired: value.reconciliationRequired, coalescedTransitionCount: value.coalescedTransitionCount };
  return null;
}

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
    case "TransportStateChanged":
      return isCanonicalSessionCounter(value.negotiationEpoch) && isCanonicalSessionCounter(value.readinessGeneration) &&
        (value.state === "Unavailable" || value.state === "Negotiating" || value.state === "Ready") &&
        (value.authorizedNegotiationInitiator === null || value.authorizedNegotiationInitiator === "Creator")
        ? { event, ...envelope, negotiationEpoch: value.negotiationEpoch, readinessGeneration: value.readinessGeneration,
            state: value.state, authorizedNegotiationInitiator: value.authorizedNegotiationInitiator }
        : null;
    case "TransferRequested": case "TransferStateChanged": case "TransferProgress":
      return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isGuid(value: unknown): value is string {
  return typeof value === "string" && value !== zeroGuid && guidPattern.test(value);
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
