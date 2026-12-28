import { SessionApiError } from "../../session/api/sessionApiErrors";

export type TransferKind = "File" | "Text" | "Link";
export type TransferStatus = "Requested" | "Accepted" | "Transferring" | "Verifying" | "Completed" | "Rejected" | "Cancelled" | "Failed";
export interface TransferMetadata { kind: TransferKind; declaredBytes: number; fileName: string | null; mimeHint: string | null; utf16CodeUnits: number | null; utf8PayloadBytes: number | null; }
export interface TransferSnapshot {
  sessionId: string; transferId: string; senderParticipantId: string; receiverParticipantId: string;
  metadata: TransferMetadata; status: TransferStatus; createdAt: string; updatedAt: string; consentDeadline: string;
  acceptedAt: string | null; verificationDeadline: string | null; acknowledgementDeadline: string | null; reconciliationDeadline: string | null;
  receivedBytes: number; transferRevision: number; sessionRevision: number; terminalReason: string | null;
  receiverReportedSuccess: boolean; senderReportedSuccess: boolean;
  /** Backend counters are JSON integers; validated safe integers are retained as canonical decimal strings. */
  negotiationEpoch: string; readinessGeneration: string;
}
export interface TransferReconciliation { transfer: TransferSnapshot | null; nextAdmissionSequence: number | null; nextOperationSequence: number | null; sessionRevision: number | null; }
export interface TransferMutationResult extends TransferReconciliation { transfer: TransferSnapshot; replayed: boolean; }
export interface CreateTransferRequest { operationId: string; admissionSequence: number; expectedSessionRevision: number; kind: TransferKind; declaredBytes: number; fileName?: string; mimeHint?: string; utf16CodeUnits?: number; utf8PayloadBytes?: number; }
export interface TransferBinding { expectedNegotiationEpoch: string; expectedReadinessGeneration: string; }
interface TransferOperationIdentity { operationId: string; operationSequence: number; expectedRevision: number; }
export type TransferDecisionRequest = TransferOperationIdentity &
  ({ decision: "Accept" } & TransferBinding | { decision: "Reject" });
export type TransferOperationRequest = TransferOperationIdentity;
export type BoundTransferOperationRequest = TransferOperationIdentity & TransferBinding;
export interface TransferProgressRequest extends BoundTransferOperationRequest { receivedBytes: number; }
export type TransferOutcomeRequest = TransferOperationIdentity &
  ({ outcome: "Succeeded"; acknowledgementConfirmed: true } & TransferBinding | { outcome: "Failed"; reasonCode: string; acknowledgementConfirmed?: false; });

export type TransferErrorCategory = "busy" | "expired" | "rejected" | "unavailable" | "authorization" | "rate_limited" | "network" | "timeout" | "cancelled" | "unexpected";
export function transferErrorCategory(error: unknown): TransferErrorCategory {
  if (!(error instanceof SessionApiError)) return "network";
  const api = error;
  if (api.kind === "caller_cancelled") return "cancelled";
  if (api.kind === "request_timeout") return "timeout";
  if (api.kind === "network_failure") return "network";
  if (api.kind === "authentication_or_authorization") return "authorization";
  if (api.kind === "rate_limited") return "rate_limited";
  if (api.kind === "service_unavailable" || api.kind === "session_unavailable") return "unavailable";
  if (api.code === "transfer_busy" || api.code === "stale_admission_sequence" || api.code === "stale_transfer_revision") return "busy";
  if (api.code === "transfer_expired") return "expired";
  if (api.code === "invalid_transfer_state" || api.code === "transfer_conflict") return "rejected";
  return "unexpected";
}

const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const statuses: readonly string[] = ["Requested", "Accepted", "Transferring", "Verifying", "Completed", "Rejected", "Cancelled", "Failed"];
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function safeInt(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0; }
function safeTransportCounter(value: unknown): value is number { return typeof value === "number" && Number.isSafeInteger(value) && value > 0; }
function date(value: unknown): value is string { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function nullableDate(value: unknown): value is string | null { return value === null || date(value); }
function nullableString(value: unknown): value is string | null { return value === null || typeof value === "string"; }
function isGuid(value: unknown): value is string { return typeof value === "string" && guid.test(value) && value !== "00000000-0000-0000-0000-000000000000"; }
function isTransferStatus(value: unknown): value is TransferStatus { return typeof value === "string" && statuses.includes(value); }

/** Runtime validator for backend REST responses. The numeric kind is the actual ASP.NET JSON contract. */
export function parseTransferSnapshot(value: unknown, expectedSessionId: string, expectedTransferId?: string): TransferSnapshot | null {
  if (!record(value) || !isGuid(value.sessionId) || value.sessionId !== expectedSessionId || !isGuid(value.transferId) ||
      (expectedTransferId !== undefined && value.transferId !== expectedTransferId) || !isGuid(value.senderParticipantId) || !isGuid(value.receiverParticipantId) ||
      !record(value.metadata) || !(value.metadata.kind === 0 || value.metadata.kind === 1 || value.metadata.kind === 2) || !safeInt(value.metadata.declaredBytes) ||
      !isTransferStatus(value.status) || !date(value.createdAt) || !date(value.updatedAt) || !date(value.consentDeadline) ||
      !nullableDate(value.acceptedAt) || !nullableDate(value.verificationDeadline) || !nullableDate(value.acknowledgementDeadline) || !nullableDate(value.reconciliationDeadline) ||
      !safeInt(value.receivedBytes) || !safeInt(value.transferRevision) || !safeInt(value.sessionRevision) || !nullableString(value.terminalReason) ||
      !safeTransportCounter(value.negotiationEpoch) || !safeTransportCounter(value.readinessGeneration) ||
      typeof value.receiverReportedSuccess !== "boolean" || typeof value.senderReportedSuccess !== "boolean") return null;
  const kind: TransferKind | null = value.metadata.kind === 0 ? "File" : value.metadata.kind === 1 ? "Text" : value.metadata.kind === 2 ? "Link" : null;
  if (!kind || !nullableString(value.metadata.fileName) || !nullableString(value.metadata.mimeHint) ||
      !(value.metadata.utf16CodeUnits === null || safeInt(value.metadata.utf16CodeUnits)) ||
      !(value.metadata.utf8PayloadBytes === null || safeInt(value.metadata.utf8PayloadBytes))) return null;
  if (kind === "File" && (typeof value.metadata.fileName !== "string" || !isValidFileName(value.metadata.fileName) || value.metadata.fileName !== value.metadata.fileName.normalize("NFC") || value.metadata.utf16CodeUnits !== null || value.metadata.utf8PayloadBytes !== null ||
      value.metadata.declaredBytes > 104_857_600 || (value.metadata.mimeHint !== null && !/^[\x20-\x7e]{1,127}$/u.test(value.metadata.mimeHint)))) return null;
  if (kind !== "File" && (value.metadata.fileName !== null || value.metadata.mimeHint !== null || value.metadata.utf16CodeUnits === null || value.metadata.utf8PayloadBytes === null ||
      value.metadata.utf16CodeUnits > 10_000 || value.metadata.utf8PayloadBytes > 30_000 || value.metadata.declaredBytes !== value.metadata.utf8PayloadBytes ||
      value.metadata.utf8PayloadBytes < value.metadata.utf16CodeUnits || value.metadata.utf8PayloadBytes > value.metadata.utf16CodeUnits * 3)) return null;
  return {
    sessionId: value.sessionId, transferId: value.transferId, senderParticipantId: value.senderParticipantId,
    receiverParticipantId: value.receiverParticipantId as string,
    metadata: { kind, declaredBytes: value.metadata.declaredBytes, fileName: value.metadata.fileName, mimeHint: value.metadata.mimeHint,
      utf16CodeUnits: value.metadata.utf16CodeUnits, utf8PayloadBytes: value.metadata.utf8PayloadBytes },
    status: value.status, createdAt: value.createdAt, updatedAt: value.updatedAt, consentDeadline: value.consentDeadline,
    acceptedAt: value.acceptedAt, verificationDeadline: value.verificationDeadline, acknowledgementDeadline: value.acknowledgementDeadline,
    reconciliationDeadline: value.reconciliationDeadline, receivedBytes: value.receivedBytes, transferRevision: value.transferRevision,
    sessionRevision: value.sessionRevision, terminalReason: value.terminalReason, receiverReportedSuccess: value.receiverReportedSuccess,
    senderReportedSuccess: value.senderReportedSuccess, negotiationEpoch: String(value.negotiationEpoch), readinessGeneration: String(value.readinessGeneration),
  };
}

/** Canonical counters are safe for the numeric JSON fields declared by the current backend DTOs. */
export function transportCounterToWireNumber(value: string): number | null {
  if (!/^[1-9][0-9]*$/u.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && String(number) === value ? number : null;
}

export function parseTransferReconciliation(value: unknown, sessionId: string, transferId?: string): TransferReconciliation | null {
  if (!record(value)) return null;
  const transfer = value.transfer === null ? null : parseTransferSnapshot(value.transfer, sessionId, transferId);
  if (value.transfer !== null && !transfer) return null;
  const cursor = (v: unknown): number | null | "invalid" => v === null ? null :
    typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v >= 0 ? Number.isSafeInteger(v) ? v : null : "invalid";
  const admission = cursor(value.nextAdmissionSequence);
  const operation = cursor(value.nextOperationSequence);
  if (admission === "invalid" || operation === "invalid" || !(value.sessionRevision === null || safeInt(value.sessionRevision))) return null;
  return { transfer, nextAdmissionSequence: admission, nextOperationSequence: operation, sessionRevision: value.sessionRevision };
}

export function parseTransferMutation(value: unknown, sessionId: string, transferId?: string): TransferMutationResult | null {
  if (!record(value) || typeof value.replayed !== "boolean") return null;
  const reconciliation = parseTransferReconciliation(value, sessionId, transferId);
  if (!reconciliation?.transfer) return null;
  return { ...reconciliation, transfer: reconciliation.transfer, replayed: value.replayed };
}

export function isValidFileName(input: string): boolean {
  if (!input || input.length === 0 || hasFilenameControl(input) || /[/\\:]/u.test(input) || input === "." || input === ".." || /[ .]$/u.test(input)) return false;
  const normalized = input.normalize("NFC");
  const stem = normalized.split(".", 1)[0] ?? "";
  return new TextEncoder().encode(normalized).length <= 255 && !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(stem);
}

function hasFilenameControl(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || (code >= 127 && code <= 159)) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}
