import { sessionStatuses, type SessionStatus } from "../model/sessionContracts";

export type SessionRealtimeEventName =
  | "PairingRequested"
  | "PairingApproved"
  | "PairingRejected"
  | "PairingWithdrawn"
  | "SessionStateChanged"
  | "SessionTerminated";

export type SessionSignalingEventName = "OfferReceived" | "AnswerReceived" | "IceCandidateReceived";
export type SessionRealtimeHubEventName = SessionRealtimeEventName | SessionSignalingEventName;

export interface SdpOfferRequest {
  sessionId: string;
  negotiationId: string;
  sdp: string;
}

export interface SdpAnswerRequest {
  sessionId: string;
  negotiationId: string;
  sdp: string;
}

export interface IceCandidateRequest {
  sessionId: string;
  negotiationId: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type SessionSignalingRequest = SdpOfferRequest | SdpAnswerRequest | IceCandidateRequest;

export interface OfferReceived {
  sessionId: string;
  negotiationId: string;
  senderParticipantId: string;
  sdp: string;
}

export interface AnswerReceived {
  sessionId: string;
  negotiationId: string;
  senderParticipantId: string;
  sdp: string;
}

export interface IceCandidateReceived {
  sessionId: string;
  negotiationId: string;
  senderParticipantId: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export type SessionSignalingEvent =
  | ({ event: "OfferReceived" } & OfferReceived)
  | ({ event: "AnswerReceived" } & AnswerReceived)
  | ({ event: "IceCandidateReceived" } & IceCandidateReceived);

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
const encoder = new TextEncoder();

export function parseSessionSignalingEvent(
  event: SessionSignalingEventName,
  value: unknown,
  expectedSessionId: string,
): SessionSignalingEvent | null {
  if (!isRecord(value) || !isGuid(value.sessionId) || !isGuid(value.negotiationId) || !isGuid(value.senderParticipantId)) return null;
  if (value.sessionId !== expectedSessionId) return null;

  if (event === "OfferReceived" || event === "AnswerReceived") {
    if (typeof value.sdp !== "string" || !isValidSdp(value.sdp)) return null;
    const common = { sessionId: value.sessionId, negotiationId: value.negotiationId, senderParticipantId: value.senderParticipantId, sdp: value.sdp };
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
  if (!isRecord(value) || value.sessionId !== expectedSessionId || !isGuid(value.sessionId) || !isGuid(value.negotiationId)) return null;
  if (method === "SendOffer" || method === "SendAnswer") {
    if (typeof value.sdp !== "string" || !isValidSdp(value.sdp)) return null;
    const normalized = { sessionId: value.sessionId, negotiationId: value.negotiationId, sdp: value.sdp };
    return isWithinSignalRFrameLimit(method, normalized) ? normalized : null;
  }
  if (typeof value.candidate !== "string" || !isValidCandidatePayload(value.candidate) ||
      !isNullableString(value.sdpMid) || !isNullableMLineIndex(value.sdpMLineIndex) ||
      (value.sdpMid === null && value.sdpMLineIndex === null)) return null;
  const normalized = {
    sessionId: value.sessionId,
    negotiationId: value.negotiationId,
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
  return encoder.encode(value).byteLength;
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
  | (RealtimeEnvelope & { event: "SessionTerminated"; state: "Closed" | "Expired" | "Failed" });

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
