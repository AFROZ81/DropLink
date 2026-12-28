import { describe, expect, it } from "vitest";
import { isValidFileName, parseTransferReconciliation, parseTransferSnapshot } from "./transferContracts";

const sessionId = "11111111-1111-4111-8111-111111111111";
const transferId = "22222222-2222-4222-8222-222222222222";
const participantId = "33333333-3333-4333-8333-333333333333";
const snapshot = { sessionId, transferId, senderParticipantId: participantId, receiverParticipantId: "44444444-4444-4444-8444-444444444444",
  metadata: { kind: 0, declaredBytes: 0, fileName: "empty.bin", mimeHint: null, utf16CodeUnits: null, utf8PayloadBytes: null }, status: "Requested",
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", consentDeadline: "2026-01-01T00:01:00Z", acceptedAt: null,
  verificationDeadline: null, acknowledgementDeadline: null, reconciliationDeadline: null, receivedBytes: 0, transferRevision: 1, sessionRevision: 7,
  terminalReason: null, negotiationEpoch: 1, readinessGeneration: 1, receiverReportedSuccess: false, senderReportedSuccess: false };

describe("transfer response contracts", () => {
  it("normalizes only defined numeric REST kinds and validates identity and revision", () => {
    expect(parseTransferSnapshot(snapshot, sessionId)?.metadata.kind).toBe("File");
    expect(parseTransferSnapshot(snapshot, sessionId)).toMatchObject({ negotiationEpoch: "1", readinessGeneration: "1" });
    expect(parseTransferSnapshot({ ...snapshot, metadata: { ...snapshot.metadata, kind: 3 } }, sessionId)).toBeNull();
    expect(parseTransferSnapshot({ ...snapshot, sessionRevision: Number.MAX_SAFE_INTEGER + 1 }, sessionId)).toBeNull();
    expect(parseTransferSnapshot(snapshot, "55555555-5555-4555-8555-555555555555")).toBeNull();
  });
  it("rejects missing, non-positive, fractional, and unsafe transport counters", () => {
    expect(parseTransferSnapshot({ ...snapshot, negotiationEpoch: undefined }, sessionId)).toBeNull();
    expect(parseTransferSnapshot({ ...snapshot, readinessGeneration: 0 }, sessionId)).toBeNull();
    expect(parseTransferSnapshot({ ...snapshot, negotiationEpoch: 1.5 }, sessionId)).toBeNull();
    expect(parseTransferSnapshot({ ...snapshot, readinessGeneration: Number.MAX_SAFE_INTEGER + 1 }, sessionId)).toBeNull();
    expect(parseTransferSnapshot({ ...snapshot, negotiationEpoch: "9007199254740993" }, sessionId)).toBeNull();
  });
  it("treats unsafe .NET sequence cursors as exhausted without rounding", () => {
    expect(parseTransferReconciliation({ transfer: null, nextAdmissionSequence: Number("9223372036854775807"), nextOperationSequence: null, sessionRevision: 7 }, sessionId))
      .toMatchObject({ transfer: null, nextAdmissionSequence: null, nextOperationSequence: null, sessionRevision: 7 });
  });
  it("enforces backend filename restrictions while allowing normalized safe names", () => {
    expect(isValidFileName("report.pdf")).toBe(true);
    expect(isValidFileName("CON.txt")).toBe(false);
    expect(isValidFileName("../report.pdf")).toBe(false);
    expect(isValidFileName("trailing. ")).toBe(false);
  });
});
