import type {
  RecoveryCycleStatusResponse,
  RecoveryOperationResponse,
  SessionStatus,
  SessionTransportResponse,
} from "./sessionContracts";

const canonicalGuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const canonicalCounterPattern = /^[1-9][0-9]*$/u;
export const MAX_SAFE_SESSION_COUNTER = Number.MAX_SAFE_INTEGER;

export function isCanonicalGuid(value: unknown, allowEmpty = false): value is string {
  return typeof value === "string" && canonicalGuidPattern.test(value) && (allowEmpty || value !== "00000000-0000-0000-0000-000000000000");
}

export function isCanonicalSessionCounter(value: unknown): value is string {
  if (typeof value !== "string" || !canonicalCounterPattern.test(value)) return false;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && String(parsed) === value;
}

export function isSessionTransport(value: unknown): value is SessionTransportResponse {
  if (!isRecord(value)) return false;
  return (value.status === "Unavailable" || value.status === "Negotiating" || value.status === "Ready") &&
    isCanonicalSessionCounter(value.negotiationEpoch) && isCanonicalSessionCounter(value.readinessGeneration) &&
    typeof value.participantReady === "boolean";
}

export function isRecoveryCycle(value: unknown): value is RecoveryCycleStatusResponse {
  if (!isRecord(value)) return false;
  const startedAt = isDate(value.startedAt) ? Date.parse(value.startedAt) : Number.NaN;
  const deadlineAt = isDate(value.deadlineAt) ? Date.parse(value.deadlineAt) : Number.NaN;
  const passiveDeadlineAt = isDate(value.passiveDeadlineAt) ? Date.parse(value.passiveDeadlineAt) : Number.NaN;
  const replacementDeadlineAt = value.replacementDeadlineAt === null ? null : isDate(value.replacementDeadlineAt) ? Date.parse(value.replacementDeadlineAt) : Number.NaN;
  return isCanonicalGuid(value.cycleId) && (value.purpose === "SignalROnly" || value.purpose === "Transport") &&
    (value.status === "Active" || value.status === "Completed" || value.status === "Exhausted") &&
    Number.isFinite(startedAt) && Number.isFinite(deadlineAt) && Number.isFinite(passiveDeadlineAt) &&
    deadlineAt > startedAt && deadlineAt - startedAt <= 120_000 && passiveDeadlineAt >= startedAt && passiveDeadlineAt <= deadlineAt &&
    (replacementDeadlineAt === null || Number.isFinite(replacementDeadlineAt) && replacementDeadlineAt >= startedAt && replacementDeadlineAt <= deadlineAt) &&
    typeof value.replacementUsed === "boolean" && typeof value.replacementEligible === "boolean" &&
    typeof value.participantTicketIssuancesRemaining === "number" && Number.isInteger(value.participantTicketIssuancesRemaining) && value.participantTicketIssuancesRemaining >= 0 &&
    value.participantTicketIssuancesRemaining <= 6 && (value.cooldownUntil === null || isDate(value.cooldownUntil)) &&
    typeof value.retryEligible === "boolean" &&
    (value.authorizedNegotiationInitiator === null || value.authorizedNegotiationInitiator === "Creator");
}

export function isRecoveryOperationResponse(value: unknown): value is RecoveryOperationResponse {
  if (!isRecord(value)) return false;
  return isCanonicalGuid(value.requestId) && isCanonicalGuid(value.sessionId) && isSessionStatus(value.status) &&
    isSafeRevision(value.revision) && isSessionTransport(value.transport) && isRecoveryCycle(value.recovery) && typeof value.replay === "boolean";
}

export function isSafeRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function isSessionStatus(value: unknown): value is SessionStatus {
  return value === "WaitingForPeer" || value === "AwaitingApproval" || value === "Connecting" || value === "Connected" ||
    value === "Closed" || value === "Expired" || value === "Failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
